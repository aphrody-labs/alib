// Extraction → Graph (graphify `build_from_json`): endpoint normalization, external stubs for
// unresolved imports, cross-language phantom drops, one edge per node pair with graphify's
// collision rules, AST/semantic ghost merge, colliding file-label disambiguation.
import { Graph, type Attrs } from "./graph.ts";
import { extname, makeId, normalizeId } from "./ids.ts";
import type { Extraction, GEdge, GNode, Hyperedge } from "./types.ts";

const FILE_TYPES = new Set(["code", "document", "paper", "image", "rationale", "concept"]);
const FILE_TYPE_SYNONYMS: Record<string, string> = {
  doc: "document",
  docs: "document",
  markdown: "document",
  pdf: "paper",
  img: "image",
  picture: "image",
  source: "code",
};
const EXTERNAL_STUB_RELATIONS = new Set(["imports", "imports_from", "re_exports"]);
const GENERIC_RELATIONS = new Set(["references", "uses", "mentions"]);
const STRUCTURAL = new Set(["method", "contains"]);
const MEMBER_USAGE = new Set(["calls", "indirect_call", "instantiates", "uses_static_prop", "references_constant"]);
const CONF_RANK: Record<string, number> = {
  EXTRACTED: 3,
  INFERRED: 2,
  AMBIGUOUS: 1,
};
const EDGE_FAMILY: Record<string, string> = {};
for (const [fam, exts] of Object.entries({
  py: ".py .pyi",
  js: ".js .mjs .cjs .jsx .ts .tsx .mts .cts",
  go: ".go",
  rs: ".rs",
  jvm: ".java .kt .scala .groovy",
  c: ".c .h .cc .cpp .hpp .cxx .hh .hxx .cu .cuh .metal .m .mm",
  rb: ".rb",
  php: ".php",
  cs: ".cs",
  swift: ".swift",
}))
  for (const e of exts.split(" ")) EDGE_FAMILY[e] = fam;

export function isFileNodeLabel(label: string | undefined, sf: string | undefined): boolean {
  if (!label || !sf) return false;
  const s = sf.replace(/\\/g, "/");
  if (label === s.slice(s.lastIndexOf("/") + 1)) return true;
  return label.includes("/") && (s === label || s.endsWith(`/${label}`));
}

function normSourceFile(p: unknown, root?: string): string {
  if (typeof p !== "string") return "";
  let s = p.replace(/\\/g, "/");
  if (root && s.startsWith(`${root}/`)) s = s.slice(root.length + 1);
  return s.replace(/^\.\//, "");
}

function foldConfidence(o: Record<string, unknown>) {
  const c = o.confidence;
  if (typeof c === "number") {
    o.confidence = "INFERRED";
    o.confidence_score ??= c;
  } else if (typeof c === "string") {
    const up = c.toUpperCase();
    o.confidence = CONF_RANK[up] ? up : "INFERRED";
  } else if (c === undefined || c === null || c === "") {
    if (o.confidence_score !== undefined) o.confidence = "INFERRED";
  } else o.confidence = "INFERRED";
}

/** Fold legacy aliases: name→label, path/source→source_file, type→relation, from/to. */
function foldNode(n: Record<string, unknown>) {
  if (n.label === undefined && typeof n.name === "string") n.label = n.name;
  if (n.source_file === undefined && typeof n.source === "string") n.source_file = n.source;
  if (n.source_file === undefined && typeof n.path === "string") n.source_file = n.path;
  if (n.file_type === undefined || n.file_type === null || n.file_type === "" || typeof n.file_type !== "string")
    n.file_type = "concept";
  else if (!FILE_TYPES.has(n.file_type as string)) n.file_type = FILE_TYPE_SYNONYMS[n.file_type as string] ?? "concept";
  if (typeof n.id === "number") n.id = String(n.id);
}

function foldEdge(e: Record<string, unknown>) {
  if (e.relation === undefined && typeof e.type === "string") e.relation = e.type;
  if (e.source === undefined && e.from !== undefined) e.source = e.from;
  if (e.target === undefined && e.to !== undefined) e.target = e.to;
  if (typeof e.source === "number") e.source = String(e.source);
  if (typeof e.target === "number") e.target = String(e.target);
  foldConfidence(e);
}

/** Directory-qualified labels for file nodes whose basenames collide. */
export function fileLabelReassignments(items: [string, string | undefined, string | undefined][]): Map<string, string> {
  const groups = new Map<string, [string, string][]>();
  for (const [key, label, sf] of items) {
    if (!sf || !label || !isFileNodeLabel(label, sf)) continue;
    const b = sf.slice(sf.lastIndexOf("/") + 1);
    let g = groups.get(b);
    if (!g) groups.set(b, (g = []));
    g.push([key, sf]);
  }
  const out = new Map<string, string>();
  for (const members of groups.values()) {
    const distinct = [...new Set(members.map((m) => m[1]))];
    if (distinct.length < 2) continue;
    const parts = new Map(distinct.map((sf) => [sf, sf.split("/").filter(Boolean)]));
    const counts = new Map<string, number>();
    for (const p of parts.values())
      for (let k = 1; k <= p.length; k++) {
        const s = p.slice(-k).join("/");
        counts.set(s, (counts.get(s) ?? 0) + 1);
      }
    const bySf = new Map<string, string>();
    for (const [sf, p] of parts) {
      let resolved: string | undefined;
      for (let k = 1; k <= p.length; k++)
        if (counts.get(p.slice(-k).join("/")) === 1) {
          resolved = p.slice(-k).join("/");
          break;
        }
      bySf.set(sf, resolved ?? p.join("/"));
    }
    for (const [key, sf] of members) out.set(key, bySf.get(sf)!);
  }
  return out;
}

export interface BuildOptions {
  directed?: boolean;
  root?: string;
}

export function buildFromJson(
  extraction: Extraction & { links?: GEdge[]; hyperedges?: Hyperedge[] },
  opts: BuildOptions = {},
): Graph {
  const G = new Graph(!!opts.directed);
  const rawEdges = (extraction.edges ?? extraction.links ?? []) as unknown as Record<string, unknown>[];
  const rawNodes = (extraction.nodes ?? []) as unknown as Record<string, unknown>[];
  for (const n of rawNodes) if (n && typeof n === "object") foldNode(n);
  for (const e of rawEdges) if (e && typeof e === "object") foldEdge(e);
  for (const h of extraction.hyperedges ?? []) {
    const hh = h as Record<string, unknown>;
    if (!Array.isArray(hh.nodes)) hh.nodes = (hh.members ?? hh.node_ids ?? []) as string[];
    foldConfidence(hh);
  }

  for (const n of rawNodes) {
    if (!n || typeof n !== "object" || typeof n.id !== "string") continue;
    const { id, ...rest } = n as GNode;
    if ("source_file" in rest) rest.source_file = normSourceFile(rest.source_file, opts.root);
    G.addNode(id, rest);
  }

  // Ghost merge: non-AST nodes sharing (source_file, label) with exactly one AST node fold into it.
  const loc = new Map<string, string>();
  const collisions = new Set<string>();
  const ids = [...G.nodes.keys()].sort();
  for (const id of ids) {
    const a = G.nodes.get(id)!;
    const label = String(a.label ?? "").trim();
    const sf = String(a.source_file ?? "");
    if (!label || !sf) continue;
    const isAst = a._origin === "ast";
    if (!a.source_location && !isAst) continue;
    const key = `${sf}\0${label}`;
    if (isAst) {
      if (loc.has(key) && G.nodes.get(loc.get(key)!)?._origin === "ast") collisions.add(key);
      loc.set(key, id);
    } else if (!loc.has(key)) loc.set(key, id);
  }
  const ghost = new Map<string, string>();
  for (const id of ids) {
    const a = G.nodes.get(id)!;
    if (a._origin === "ast") continue;
    const label = String(a.label ?? "").trim();
    const sf = String(a.source_file ?? "");
    const key = `${sf}\0${label}`;
    if (!label || !sf || collisions.has(key)) continue;
    const canon = loc.get(key);
    if (canon && canon !== id && G.nodes.get(canon)?._origin === "ast" && !a.rationale) ghost.set(id, canon);
  }
  for (const g of ghost.keys()) G.removeNode(g);
  if (ghost.size) G.meta._dedup_remap = Object.fromEntries(ghost);

  const normToId = new Map<string, string>();
  for (const id of G.nodes.keys()) normToId.set(normalizeId(id), id);
  for (const [g, c] of ghost) {
    normToId.set(normalizeId(g), c);
    normToId.set(g, c);
  }
  const resolve = (raw: string) => (G.nodes.has(raw) ? raw : (normToId.get(normalizeId(raw)) ?? raw));

  const sorted = [...rawEdges]
    .filter((e) => e && typeof e === "object")
    .sort((a, b) => {
      const ka = [String(a.source ?? ""), String(a.target ?? ""), String(a.relation ?? "")];
      const kb = [String(b.source ?? ""), String(b.target ?? ""), String(b.relation ?? "")];
      for (let i = 0; i < 3; i++) if (ka[i] !== kb[i]) return ka[i]! < kb[i]! ? -1 : 1;
      return 0;
    });
  for (const edge of sorted) {
    if (typeof edge.source !== "string" || typeof edge.target !== "string") continue;
    const src = resolve(edge.source);
    const tgt = resolve(edge.target);
    const rel = edge.relation as string | undefined;
    if (!rel) continue;
    if (!G.nodes.has(src) || !G.nodes.has(tgt)) {
      if (EXTERNAL_STUB_RELATIONS.has(rel) && G.nodes.has(src) && !G.nodes.has(tgt))
        G.addNode(tgt, {
          label: tgt,
          file_type: "concept",
          type: "external",
          external: true,
          source_file: "",
        });
      else continue;
    }
    const attrs: Attrs = {};
    for (const [k, v] of Object.entries(edge))
      if (k !== "source" && k !== "target" && k !== "target_file" && k !== "local_alias") attrs[k] = v;
    for (const k of ["weight", "confidence_score"])
      if (k in attrs) {
        const v = Number(attrs[k]);
        attrs[k] = Number.isFinite(v) && v >= 0 ? v : 1.0;
      }
    if (!attrs.source_file) attrs.source_file = G.nodes.get(src)!.source_file || G.nodes.get(tgt)!.source_file || "";
    attrs.source_file = normSourceFile(attrs.source_file, opts.root);
    if (rel === "calls" || rel === "imports" || rel === "imports_from" || rel === "references") {
      const se = extname(String(G.nodes.get(src)!.source_file ?? "")).toLowerCase();
      const te = extname(String(G.nodes.get(tgt)!.source_file ?? "")).toLowerCase();
      const sf = EDGE_FAMILY[se];
      const tf = EDGE_FAMILY[te];
      if (rel === "calls") {
        if (attrs.confidence === "INFERRED" && se && te && sf !== tf) continue;
      } else if (sf && tf && sf !== tf) continue;
    }
    if (src === tgt && (rel === "imports" || rel === "imports_from" || rel === "re_exports")) continue;
    attrs._src = src;
    attrs._tgt = tgt;
    const existing = G.edge(src, tgt);
    if (existing && !G.directed) {
      const reverse = existing._src === tgt && existing._tgt === src;
      if (reverse && existing.relation === rel) {
        if ((rel === "imports_from" || rel === "re_exports") && !attrs.type_only && !attrs.deferred)
          existing.reverse_import = true;
        continue;
      }
      if (reverse && STRUCTURAL.has(String(existing.relation)) && MEMBER_USAGE.has(rel)) continue;
    }
    if (existing) {
      const exRel = existing.relation as string | undefined;
      if (GENERIC_RELATIONS.has(rel) && exRel && !GENERIC_RELATIONS.has(exRel)) continue;
      if (exRel === rel) {
        const er = CONF_RANK[String(existing.confidence)] ?? 0;
        const ir = CONF_RANK[String(attrs.confidence)] ?? 0;
        if (er > ir) continue;
        if (er === ir) {
          const ea = existing._origin === "ast";
          const ia = attrs._origin === "ast";
          if (ea !== ia) {
            if (ea) continue;
          } else if (existing.source_location && !attrs.source_location) continue;
          else if (
            typeof existing.confidence_score === "number" &&
            typeof attrs.confidence_score === "number" &&
            existing.confidence_score > attrs.confidence_score
          )
            continue;
        }
        for (const k of ["confidence", "confidence_score", "source_file", "source_location"])
          if (!(k in attrs)) delete existing[k];
      }
    }
    G.addEdge(src, tgt, attrs);
  }

  const hyper = extraction.hyperedges;
  if (hyper?.length) {
    const kept: Hyperedge[] = [];
    for (const h of hyper) {
      if (h.source_file) h.source_file = normSourceFile(h.source_file, opts.root);
      const members = (h.nodes ?? [])
        .map((m) => (typeof m === "string" ? (G.nodes.has(m) ? m : (normToId.get(normalizeId(m)) ?? m)) : m))
        .filter((m) => typeof m === "string" && G.nodes.has(m));
      if (!members.length) continue;
      h.nodes = members as string[];
      kept.push(h);
    }
    G.meta.hyperedges = kept;
  }

  for (const [id, label] of fileLabelReassignments(
    [...G.nodes].map(([id, a]) => [id, a.label as string, a.source_file as string]),
  ))
    G.nodes.get(id)!.label = label;
  return G;
}

/** Node-link JSON → Graph without re-running extraction rules (graph.json loaders). */
export function graphFromJson(
  data: {
    nodes: GNode[];
    links?: GEdge[];
    edges?: GEdge[];
    directed?: boolean;
    hyperedges?: Hyperedge[];
  },
  directed = !!data.directed,
): Graph {
  const G = new Graph(directed);
  for (const n of data.nodes ?? []) {
    const { id, ...rest } = n;
    G.addNode(id, rest);
  }
  for (const e of data.links ?? data.edges ?? []) {
    const { source, target, ...rest } = e;
    if (!G.nodes.has(source) || !G.nodes.has(target)) continue;
    G.addEdge(source, target, {
      ...rest,
      _src: rest._src ?? source,
      _tgt: rest._tgt ?? target,
    });
  }
  if (data.hyperedges) G.meta.hyperedges = data.hyperedges;
  return G;
}

export { makeId };
