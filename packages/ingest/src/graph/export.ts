// graph.json writer (graphify/export.py `to_json`): node-link data with community fields,
// canonical key order, deterministic sort, shrink guard, atomic write.
import { existsSync, readFileSync, renameSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { nodeCommunityMap, type Communities } from "./cluster.ts";
import { Graph } from "./graph.ts";
import {
  CONFIDENCE_SCORE,
  GRAPH_SCHEMA_VERSION,
  GRAPHIFY_VERSION,
  type GEdge,
  type GNode,
  type GraphJson,
  type Hyperedge,
} from "./types.ts";

/** JSON text with object keys sorted at every level: the key that sorts nodes, links and hyperedges stably. */
export const sortedJson = (v: unknown) =>
  JSON.stringify(v, (_, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );
const bySortedJson = <T>(items: T[]) =>
  items
    .map((x) => [sortedJson(x), x] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map((x) => x[1]);

export const stripDiacritics = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "");

function canonical<T extends object>(item: T, lead: string[]): T {
  const o = item as Record<string, unknown>;
  const leading = lead.filter((k) => k in o);
  const rest = Object.keys(o)
    .filter((k) => !leading.includes(k))
    .sort();
  const out: Record<string, unknown> = {};
  for (const k of [...leading, ...rest]) if (o[k] !== undefined) out[k] = o[k];
  return out as T;
}

export function gitHead(cwd: string): string | null {
  try {
    const r = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
      cwd,
      stdout: "pipe",
      stderr: "ignore",
    });
    return r.exitCode === 0 ? r.stdout.toString().trim() || null : null;
  } catch {
    return null;
  }
}

export interface ToJsonOptions {
  force?: boolean;
  builtAtCommit?: string | null;
  labels?: Map<number, string>;
  /** Links to write verbatim instead of deriving them from G (keeps parallel edges). */
  originalLinks?: GEdge[];
}

export function graphData(G: Graph, communities: Communities, opts: ToJsonOptions = {}): GraphJson {
  const nc = nodeCommunityMap(communities);
  const labels = opts.labels ?? new Map();
  const nodes: GNode[] = [];
  for (const [id, a] of G.nodes) {
    const n: Record<string, unknown> = { ...a, id };
    const cid = nc.get(id);
    n.community = cid ?? null;
    if (cid !== undefined && labels.size) n.community_name = labels.get(cid) ?? `Community ${cid}`;
    n.norm_label = stripDiacritics(String(a.label ?? "")).toLowerCase();
    nodes.push(canonical(n as GNode, ["id", "label"]));
  }
  let links: GEdge[];
  let multigraph = false;
  if (opts.originalLinks) {
    const ids = new Set(G.nodes.keys());
    links = opts.originalLinks.filter((l) => ids.has(l.source) && ids.has(l.target)).map((l) => ({ ...l }));
    const seen = new Set<string>();
    for (const l of links) {
      const k = G.directed ? `${l.source}\0${l.target}` : [l.source, l.target].sort().join("\0");
      if (seen.has(k)) multigraph = true;
      seen.add(k);
    }
  } else
    links = [...G.edges()].map(([u, v, d]) => {
      const { _src, _tgt, ...rest } = d as Record<string, unknown>;
      return {
        ...rest,
        source: (_src as string) ?? u,
        target: (_tgt as string) ?? v,
      } as GEdge;
    });
  for (const l of links) {
    delete (l as Record<string, unknown>)._src;
    delete (l as Record<string, unknown>)._tgt;
    if (l.confidence_score === undefined)
      l.confidence_score = CONFIDENCE_SCORE[String(l.confidence ?? "EXTRACTED")] ?? 1.0;
  }
  const sortedNodes = bySortedJson(nodes);
  const sortedLinks = bySortedJson(links.map((l) => canonical(l, ["source", "target", "relation"])));
  const hyper = bySortedJson((G.meta.hyperedges as Hyperedge[] | undefined) ?? []);
  const data: GraphJson = {
    directed: G.directed,
    multigraph,
    graph: {
      schema_version: GRAPH_SCHEMA_VERSION,
      graphify_version: GRAPHIFY_VERSION,
    },
    nodes: sortedNodes,
    links: sortedLinks,
    hyperedges: hyper,
  };
  if (opts.builtAtCommit) data.built_at_commit = opts.builtAtCommit;
  return data;
}

export function writeAtomic(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/** Write graph.json; refuses to shrink an existing graph unless `force`. Returns false when refused. */
export function toJson(G: Graph, communities: Communities, outPath: string, opts: ToJsonOptions = {}): boolean {
  if (!opts.force && existsSync(outPath)) {
    const raw = readFileSync(outPath, "utf8");
    if (raw.trim()) {
      let existing: GNode[];
      try {
        existing = JSON.parse(raw).nodes ?? [];
      } catch (e) {
        console.error(
          `[graphify] WARNING: existing ${outPath} could not be read to verify the new graph is not smaller (${e}). Refusing to overwrite; pass force=True to override.`,
        );
        return false;
      }
      const semanticLost = existing.filter(
        (n) => n._origin && n._origin !== "ast" && !n.external && !G.nodes.has(n.id),
      );
      if (semanticLost.length) {
        console.error(
          `[graphify] WARNING: Refusing to overwrite — saved semantic node(s) are missing from the new graph: ${semanticLost.map((n) => n.id).join(", ")}.`,
        );
        return false;
      }
      const merged = Object.keys((G.meta._dedup_remap as Record<string, string>) ?? {}).length;
      if (G.nodeCount < existing.length - merged) {
        console.error(
          `[graphify] WARNING: new graph has ${G.nodeCount} nodes but existing graph.json has ${existing.length} (net -${existing.length - G.nodeCount}). Refusing to overwrite. Possible causes: missing chunk files from a previous session, or fuzzy dedup collapsed same-named symbols across files during an --update on an already-current graph. Run a full rebuild (/graphify .) to be safe, or pass force=True only if you have verified the reduction is legitimate.`,
        );
        return false;
      }
    }
  }
  const commit = opts.builtAtCommit !== undefined ? opts.builtAtCommit : gitHead(dirname(dirname(outPath)));
  writeAtomic(outPath, JSON.stringify(graphData(G, communities, { ...opts, builtAtCommit: commit })));
  return true;
}
