// `graphify update` / `cluster-only` pipelines: detect → extract → merge preserved semantic layer →
// build → cluster → label → analyze → GRAPH_REPORT.md + graph.json + graph.html + sidecars.
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { godNodes, suggestQuestions, surprisingConnections } from "./analyze.ts";
import { buildFromJson, graphFromJson } from "./build.ts";
import { cachePathFor } from "./cache.ts";
import { settings } from "./config.ts";
import {
  cluster,
  communityMemberSigs,
  labelCommunitiesByHub,
  nodeCommunityMap,
  remapToPrevious,
  scoreAll,
  type Communities,
} from "./cluster.ts";
import { detect, type Detection } from "./detect.ts";
import { gitHead, toJson, writeAtomic } from "./export.ts";
import { extractCorpus, type ExtractStats } from "./extract/index.ts";
import type { Graph } from "./graph.ts";
import { toHtml } from "./html.ts";
import { generateReport } from "./report.ts";
import type { Extraction, GEdge, GNode, GraphJson } from "./types.ts";

export const outDirFor = (root: string) => {
  const out = settings().out;
  if (out) return isAbsolute(out) ? out : join(root, out);
  return join(root, "graphify-out");
};

export interface UpdateOptions {
  force?: boolean;
  noCluster?: boolean;
  noViz?: boolean;
  gitignore?: boolean;
  excludes?: string[];
  workers?: number;
  quiet?: boolean;
  /** Restrict to code files (skip markdown quick-scan). */
  codeOnly?: boolean;
}

export interface UpdateResult {
  nodes: number;
  edges: number;
  communities: number;
  written: boolean;
  stats: ExtractStats;
  detection: Detection;
  outDir: string;
}

function readJson<T>(p: string): T | null {
  try {
    return JSON.parse(readFileSync(p, "utf8")) as T;
  } catch {
    return null;
  }
}

function md5File(p: string): string {
  return new Bun.CryptoHasher("md5").update(readFileSync(p)).digest("hex");
}

/** Semantic (LLM) nodes and their edges from an existing graph.json survive an AST-only update. */
function preservedSemantic(existing: GraphJson | null, astSources: Set<string>): Extraction {
  if (!existing) return { nodes: [], edges: [] };
  const nodes = (existing.nodes ?? []).filter((n) => n._origin && n._origin !== "ast" && !n.external);
  const keep = new Set(nodes.map((n) => n.id));
  const edges = (existing.links ?? []).filter(
    (e) => e._origin && e._origin !== "ast" && (keep.has(e.source) || keep.has(e.target)),
  );
  for (const n of nodes) {
    delete n.community;
    delete n.community_name;
    delete n.norm_label;
  }
  void astSources;
  return { nodes, edges };
}

export function loadLabels(
  out: string,
  communities: Communities,
  G: Graph,
  previous: Map<string, number>,
): { labels: Map<number, string>; pending: Set<number> } {
  const curated = new Map<number, string>();
  const raw = readJson<Record<string, string>>(join(out, ".graphify_labels.json")) ?? {};
  const pendingRaw = readJson<Record<string, string>>(join(out, ".graphify_labels.pending.json")) ?? {};
  const sigs = readJson<Record<string, string>>(join(out, ".graphify_labels.json.sig"));
  const cur = communityMemberSigs(communities);
  for (const [k, v] of Object.entries(raw)) {
    const cid = Number(k);
    if (!communities.has(cid) || !v || v === `Community ${cid}`) continue;
    let ok = false;
    if (sigs?.[k] && sigs[k] === cur[k]) ok = true;
    else {
      const prevMembers = [...previous].filter(([, c]) => c === cid).map(([n]) => n);
      const now = communities.get(cid)!;
      const overlap = prevMembers.filter((m) => now.includes(m)).length;
      ok = sigs ? overlap * 2 > prevMembers.length && overlap * 2 > now.length : true;
    }
    if (ok) curated.set(cid, v);
  }
  const hub = labelCommunitiesByHub(G, communities);
  const labels = new Map<number, string>();
  const pending = new Set<number>();
  for (const cid of communities.keys()) {
    const c = curated.get(cid);
    if (c) labels.set(cid, c);
    else {
      void pendingRaw;
      labels.set(cid, hub.get(cid)!);
      pending.add(cid);
    }
  }
  return { labels, pending };
}

export function writeLabelFiles(
  out: string,
  communities: Communities,
  labels: Map<number, string>,
  pending: Set<number>,
) {
  const curated: Record<string, string> = {};
  const pend: Record<string, string> = {};
  for (const [cid, l] of [...labels].sort((a, b) => a[0] - b[0])) (pending.has(cid) ? pend : curated)[String(cid)] = l;
  writeAtomic(join(out, ".graphify_labels.json"), `${JSON.stringify(curated, null, 2)}\n`);
  const pp = join(out, ".graphify_labels.pending.json");
  if (Object.keys(pend).length) writeAtomic(pp, `${JSON.stringify(pend, null, 2)}\n`);
  else if (existsSync(pp)) unlinkSync(pp);
  writeAtomic(join(out, ".graphify_labels.json.sig"), JSON.stringify(communityMemberSigs(communities)));
}

export function finishGraph(
  G: Graph,
  out: string,
  root: string,
  detection: Pick<Detection, "total_files" | "total_words" | "unclassified">,
  opts: {
    previous?: GraphJson | null;
    noViz?: boolean;
    force?: boolean;
    originalLinks?: GEdge[];
  },
) {
  const prevMap = new Map<string, number>();
  for (const n of opts.previous?.nodes ?? []) if (typeof n.community === "number") prevMap.set(n.id, n.community);
  let communities = cluster(G, { cacheDir: out });
  communities = remapToPrevious(communities, prevMap);
  const cohesion = scoreAll(G, communities);
  const gods = godNodes(G);
  const surprises = surprisingConnections(G, communities);
  const { labels, pending } = loadLabels(out, communities, G, prevMap);
  const questions = suggestQuestions(G, communities, labels);
  const commit = gitHead(root);
  const report = generateReport({
    G,
    communities,
    cohesion,
    labels,
    gods,
    surprises,
    detection,
    root,
    questions,
    builtAtCommit: commit,
  });
  const ok = toJson(G, communities, join(out, "graph.json"), {
    force: opts.force ?? true,
    builtAtCommit: commit,
    labels,
    originalLinks: opts.originalLinks,
  });
  if (!ok) return { ok, communities, labels };
  writeAtomic(join(out, "GRAPH_REPORT.md"), report);
  writeLabelFiles(out, communities, labels, pending);
  writeAtomic(
    join(out, ".graphify_analysis.json"),
    JSON.stringify({
      communities: Object.fromEntries(communities),
      cohesion: Object.fromEntries([...cohesion].map(([k, v]) => [k, Math.round(v * 100) / 100])),
      gods,
      surprises,
      questions,
    }),
  );
  const html = join(out, "graph.html");
  const limit = settings().vizNodeLimit;
  if (opts.noViz || limit <= 0) {
    if (existsSync(html)) unlinkSync(html);
  } else writeAtomic(html, toHtml(G, communities, labels, limit));
  return { ok, communities, labels };
}

export async function update(rootIn: string, opts: UpdateOptions = {}): Promise<UpdateResult> {
  const root = resolve(rootIn);
  const out = outDirFor(root);
  const t0 = performance.now();
  const detection = detect(root, {
    gitignore: opts.gitignore,
    excludes: opts.excludes,
  });
  const docsWithExtractor = opts.codeOnly
    ? []
    : detection.files.document.filter((f) => /\.(md|mdx|qmd|markdown)$/i.test(f));
  const files = [...detection.files.code, ...docsWithExtractor];
  const { extraction, stats } = await extractCorpus({
    root,
    files,
    cachePath: cachePathFor(out),
    workers: opts.workers,
  });
  const existing = readJson<GraphJson>(join(out, "graph.json"));
  const sem = preservedSemantic(existing, new Set(files));
  const merged: Extraction = {
    nodes: [...extraction.nodes, ...sem.nodes],
    edges: [...extraction.edges, ...sem.edges],
  };
  let written = true;
  let nodes = 0;
  let edges = 0;
  let ncomm = 0;
  if (opts.noCluster) {
    const G = buildFromJson(merged, { directed: !!existing?.directed });
    const ok = toJson(G, new Map(), join(out, "graph.json"), {
      force: opts.force ?? existing === null,
    });
    written = ok;
    nodes = G.nodeCount;
    edges = G.edgeCount;
  } else {
    const G = buildFromJson(merged, { directed: !!existing?.directed });
    nodes = G.nodeCount;
    edges = G.edgeCount;
    // AST-only update: shrinking is legitimate when code was deleted; semantic loss is still refused.
    const lostSemantic = (existing?.nodes ?? []).filter(
      (n) => n._origin && n._origin !== "ast" && !n.external && !G.nodes.has(n.id),
    );
    if (lostSemantic.length && !opts.force) {
      console.error(
        `[graphify] WARNING: new graph would drop ${lostSemantic.length} semantic node(s); refusing to overwrite. Pass --force to override.`,
      );
      written = false;
    } else {
      const r = finishGraph(G, out, rootIn, detection, {
        previous: existing,
        noViz: opts.noViz,
        force: true,
      });
      written = r.ok;
      ncomm = r.communities.size;
    }
  }
  writeAtomic(join(out, ".graphify_root"), rootIn);
  saveManifest(out, root, files);
  writeAtomic(
    join(out, ".graphify_build_state.json"),
    JSON.stringify({
      epoch: "bun-1",
      scan_root: root,
      gitignore: opts.gitignore ?? true,
      excludes: [...(opts.excludes ?? [])].sort(),
      no_cluster: !!opts.noCluster,
      code_only: !!opts.codeOnly,
      ms: Math.round(performance.now() - t0),
    }),
  );
  return {
    nodes,
    edges,
    communities: ncomm,
    written,
    stats,
    detection,
    outDir: out,
  };
}

export function saveManifest(out: string, root: string, files: string[]) {
  const path = join(out, "manifest.json");
  const prev =
    readJson<Record<string, { mtime: number; seen: number; ast_hash: string; semantic_hash: string }>>(path) ?? {};
  const now = Date.now() / 1000;
  const m: Record<string, unknown> = {};
  for (const f of files) {
    const abs = join(root, f);
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    const mtime = st.mtimeMs / 1000;
    const p = prev[f];
    const hash = p && p.mtime === mtime ? p.ast_hash : md5File(abs);
    m[f] = {
      mtime,
      seen: p && p.ast_hash === hash ? p.seen : now,
      ast_hash: hash,
      semantic_hash: p && p.ast_hash === hash ? p.semantic_hash : "",
    };
  }
  writeAtomic(path, JSON.stringify(m, null, 2));
}

/** Re-cluster an existing graph.json and regenerate the report (`graphify cluster-only`). */
export function clusterOnly(rootIn: string, opts: { graph?: string; noViz?: boolean } = {}) {
  const root = resolve(rootIn);
  const out = outDirFor(root);
  const graphPath = opts.graph ?? join(out, "graph.json");
  const data = JSON.parse(readFileSync(graphPath, "utf8")) as GraphJson;
  const G = graphFromJson(data);
  const files = new Set(data.nodes.map((n) => n.source_file).filter(Boolean));
  const det = { total_files: files.size, total_words: 0, unclassified: [] };
  return finishGraph(
    G,
    graphPath.endsWith("graph.json") ? graphPath.slice(0, -"/graph.json".length) : out,
    rootIn,
    det,
    {
      previous: data,
      noViz: opts.noViz,
      force: false,
      originalLinks: data.links,
    },
  );
}

export type { GNode };
