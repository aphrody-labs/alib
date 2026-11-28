// Graph analysis (graphify/analyze.py): god nodes, surprising connections, suggested questions,
// import cycles, betweenness centrality.
import { isFileNodeLabel } from "./build.ts";
import { cohesionScore, nodeCommunityMap, type Communities } from "./cluster.ts";
import { CODE_EXTENSIONS } from "./detect.ts";
import { Graph } from "./graph.ts";
import { extname } from "./ids.ts";

const BUILTIN_NOISE = new Set(
  "str int float bool bytes bytearray complex object True False MagicMock Mock AsyncMock NonCallableMock NonCallableMagicMock PropertyMock patch sentinel Path Any Optional List Dict Set Tuple Union Callable Type ClassVar Final Literal Protocol Counter defaultdict OrderedDict datetime Enum os sys re json io abc typing Foundation SwiftUI UIKit AppKit Combine String Int Double Float Bool Data URL Date UUID Sendable Codable Decodable Encodable Equatable Hashable Identifiable Comparable AnyObject Error LocalizedError NSObject NSString NSError NSLock View Color Font DispatchQueue".split(
    " ",
  ),
);
const JSON_NOISE = new Set(
  "start end name id type properties value key data items title description version dependencies devdependencies peerdependencies optionaldependencies bundleddependencies bundledependencies".split(
    " ",
  ),
);
const LANG_FAMILY: Record<string, string> = {};
for (const [f, exts] of Object.entries({
  python: ".py .pyw",
  js: ".js .jsx .mjs .cjs .ejs .ts .tsx .mts .cts .vue .svelte",
  go: ".go",
  rust: ".rs",
  jvm: ".java .kt .kts .scala",
  c: ".c .h .cpp .cc .cxx .hpp",
  ruby: ".rb .rake",
  swift: ".swift",
  dotnet: ".cs .vb",
  php: ".php",
}))
  for (const e of exts.split(" ")) LANG_FAMILY[e] = f;

const attr = (G: Graph, id: string) => G.nodes.get(id) ?? {};
const label = (G: Graph, id: string) => String(attr(G, id).label ?? id);
const sf = (G: Graph, id: string) => String(attr(G, id).source_file ?? "");

export function isFileNode(G: Graph, id: string): boolean {
  const l = String(attr(G, id).label ?? "");
  if (!l) return false;
  const s = sf(G, id);
  if (s && isFileNodeLabel(l, s)) return true;
  if (l.startsWith(".") && l.endsWith("()")) return true;
  if (l.endsWith("()") && G.degree(id) <= 1) return true;
  return false;
}

export function isConceptNode(G: Graph, id: string): boolean {
  const s = sf(G, id);
  if (!s) return true;
  return !s.split("/").pop()!.includes(".");
}

function isJsonKeyNode(G: Graph, id: string) {
  return sf(G, id).toLowerCase().endsWith(".json") && JSON_NOISE.has(label(G, id).trim().toLowerCase());
}

export interface GodNode {
  id: string;
  label: string;
  degree: number;
}

export function godNodes(G: Graph, topN = 10, excludeHubsPercentile?: number): GodNode[] {
  const deg = [...G.nodes.keys()].map((id) => [id, G.degree(id)] as const);
  let thr: number | undefined;
  if (excludeHubsPercentile !== undefined) {
    const ds = deg.map((d) => d[1]).sort((a, b) => a - b);
    if (ds.length) thr = ds[Math.max(0, Math.floor((ds.length * excludeHubsPercentile) / 100) - 1)];
  }
  const sorted = [...deg].sort((a, b) => b[1] - a[1]); // stable: ties keep node order
  const out: GodNode[] = [];
  for (const [id, d] of sorted) {
    if (thr !== undefined && d > thr) continue;
    if (isFileNode(G, id) || isConceptNode(G, id) || isJsonKeyNode(G, id)) continue;
    if (BUILTIN_NOISE.has(label(G, id))) continue;
    out.push({ id, label: label(G, id), degree: d });
    if (out.length >= topN) break;
  }
  return out;
}

const fileCategory = (p: string) => {
  const e = extname(p).toLowerCase();
  if (CODE_EXTENSIONS.has(e)) return "code";
  if (e === ".pdf") return "paper";
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"].includes(e)) return "image";
  return "doc";
};
const topDir = (p: string) => {
  p = p.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  return p.includes("/") ? p.split("/")[0]! : ".";
};
const crossLanguage = (a: string, b: string) => {
  const fa = LANG_FAMILY[extname(a).toLowerCase()];
  const fb = LANG_FAMILY[extname(b).toLowerCase()];
  return !!fa && !!fb && fa !== fb;
};

export interface Surprise {
  source: string;
  target: string;
  source_files: [string, string];
  confidence: string;
  relation: string;
  why?: string;
  note?: string;
}

export function surprisingConnections(G: Graph, communities: Communities, topN = 5): Surprise[] {
  const files = new Set([...G.nodes.values()].map((a) => String(a.source_file ?? "")).filter(Boolean));
  if (files.size > 1) {
    const nc = nodeCommunityMap(communities);
    const cands: (Surprise & { _score: number })[] = [];
    for (const [u, v, d] of G.edges()) {
      const rel = String(d.relation ?? "");
      if (["imports", "imports_from", "contains", "method"].includes(rel)) continue;
      if (isConceptNode(G, u) || isConceptNode(G, v) || isFileNode(G, u) || isFileNode(G, v)) continue;
      const us = sf(G, u);
      const vs = sf(G, v);
      if (!us || !vs || us === vs) continue;
      const conf = String(d.confidence ?? "EXTRACTED");
      let score = 0;
      const reasons: string[] = [];
      let bonus = ({ AMBIGUOUS: 3, INFERRED: 2, EXTRACTED: 1 } as Record<string, number>)[conf] ?? 1;
      const cu = fileCategory(us);
      const cv = fileCategory(vs);
      const suppress =
        conf === "INFERRED" &&
        (rel === "calls" || rel === "uses") &&
        (crossLanguage(us, vs) || (new Set([cu, cv]).has("code") && new Set([cu, cv]).has("doc") && cu !== cv));
      if (suppress) bonus = 0;
      score += bonus;
      if (conf === "AMBIGUOUS" || conf === "INFERRED")
        reasons.push(`${conf.toLowerCase()} connection - not explicitly stated in source`);
      if (cu !== cv && !suppress) {
        score += 2;
        reasons.push(`crosses file types (${cu} ↔ ${cv})`);
      }
      if ((attr(G, u).repo ?? null) !== (attr(G, v).repo ?? null) || (topDir(us) !== topDir(vs) && !suppress)) {
        if (!suppress) {
          score += 2;
          reasons.push("connects across different repos/directories");
        }
      }
      const a = nc.get(u);
      const b = nc.get(v);
      if (a !== undefined && b !== undefined && a !== b && !suppress) {
        score += 1;
        reasons.push("bridges separate communities");
      }
      if (rel === "semantically_similar_to") {
        score = Math.floor(score * 1.5);
        reasons.push("semantically similar concepts with no structural link");
      }
      const du = G.degree(u);
      const dv = G.degree(v);
      if (Math.min(du, dv) <= 2 && Math.max(du, dv) >= 5) {
        score += 1;
        reasons.push(
          `peripheral node \`${du <= 2 ? label(G, u) : label(G, v)}\` unexpectedly reaches hub \`${du <= 2 ? label(G, v) : label(G, u)}\``,
        );
      }
      const s = G.nodes.has(String(d._src)) ? String(d._src) : u;
      const t = G.nodes.has(String(d._tgt)) ? String(d._tgt) : v;
      cands.push({
        _score: score,
        source: label(G, s),
        target: label(G, t),
        source_files: [sf(G, s), sf(G, t)],
        confidence: conf,
        relation: rel,
        why: reasons.length ? reasons.join("; ") : "cross-file semantic connection",
      });
    }
    cands.sort((x, y) => y._score - x._score);
    if (cands.length) return cands.slice(0, topN).map(({ _score, ...rest }) => rest);
  }
  const nc = nodeCommunityMap(communities);
  const out: (Surprise & { _pair: string })[] = [];
  for (const [u, v, d] of G.edges()) {
    const a = nc.get(u);
    const b = nc.get(v);
    if (a === undefined || b === undefined || a === b) continue;
    if (isFileNode(G, u) || isFileNode(G, v)) continue;
    const rel = String(d.relation ?? "");
    if (["imports", "imports_from", "contains", "method"].includes(rel)) continue;
    const s = G.nodes.has(String(d._src)) ? String(d._src) : u;
    const t = G.nodes.has(String(d._tgt)) ? String(d._tgt) : v;
    out.push({
      source: label(G, s),
      target: label(G, t),
      source_files: [sf(G, s), sf(G, t)],
      confidence: String(d.confidence ?? "EXTRACTED"),
      relation: rel,
      note: `Bridges community ${a} → community ${b}`,
      _pair: [a, b].sort((x, y) => x - y).join(","),
    });
  }
  const order: Record<string, number> = {
    AMBIGUOUS: 0,
    INFERRED: 1,
    EXTRACTED: 2,
  };
  out.sort((x, y) => (order[x.confidence] ?? 3) - (order[y.confidence] ?? 3));
  const seen = new Set<string>();
  const res: Surprise[] = [];
  for (const { _pair, ...s } of out) {
    if (seen.has(_pair)) continue;
    seen.add(_pair);
    res.push(s);
  }
  return res.slice(0, topN);
}

/** Brandes betweenness (unweighted, normalized, endpoints excluded); `k` samples sources deterministically. */
export function betweenness(G: Graph, k?: number): Map<string, number> {
  const ids = [...G.nodes.keys()];
  const idx = new Map(ids.map((id, i) => [id, i]));
  const nbrs = ids.map((id) =>
    G.neighbors(id)
      .map((n) => idx.get(n)!)
      .filter((n) => n !== idx.get(id)),
  );
  const n = ids.length;
  const bc = new Float64Array(n);
  let sources = ids.map((_, i) => i);
  if (k !== undefined && k < n) {
    const step = n / k;
    sources = Array.from({ length: k }, (_, i) => Math.floor(i * step));
  }
  const sigma = new Float64Array(n);
  const dist = new Int32Array(n);
  const delta = new Float64Array(n);
  const preds: number[][] = ids.map(() => []);
  for (const s of sources) {
    sigma.fill(0);
    dist.fill(-1);
    delta.fill(0);
    for (const p of preds) p.length = 0;
    const stack: number[] = [];
    sigma[s] = 1;
    dist[s] = 0;
    const q = [s];
    for (let qi = 0; qi < q.length; qi++) {
      const v = q[qi]!;
      stack.push(v);
      for (const w of nbrs[v]!) {
        if (dist[w]! < 0) {
          dist[w] = dist[v]! + 1;
          q.push(w);
        }
        if (dist[w] === dist[v]! + 1) {
          sigma[w]! += sigma[v]!;
          preds[w]!.push(v);
        }
      }
    }
    while (stack.length) {
      const w = stack.pop()!;
      for (const v of preds[w]!) delta[v]! += (sigma[v]! / sigma[w]!) * (1 + delta[w]!);
      if (w !== s) bc[w]! += delta[w]!;
    }
  }
  const scale = n > 2 ? 1 / ((n - 1) * (n - 2)) : 1;
  const sampleScale = k !== undefined && k < n ? n / k : 1;
  // undirected: each pair counted twice → (n-1)(n-2)/2 normalization ×1/2 cancels
  return new Map(ids.map((id, i) => [id, bc[i]! * scale * sampleScale]));
}

export interface Question {
  type: string;
  question: string | null;
  why: string;
  low_confidence?: boolean;
}

function isContainsOnlyAst(G: Graph, id: string) {
  const a = attr(G, id);
  const ast = a._origin !== undefined ? a._origin === "ast" : /^L\d/.test(String(a.source_location ?? ""));
  if (!ast || G.degree(id) !== 1) return false;
  const [nb] = G.neighbors(id);
  return G.edge(id, nb!)?.relation === "contains" || G.edge(nb!, id)?.relation === "contains";
}

export function suggestQuestions(
  G: Graph,
  communities: Communities,
  labels: Map<number, string>,
  topN = 7,
): Question[] {
  const qs: Question[] = [];
  const nc = nodeCommunityMap(communities);
  for (const [u, v, d] of G.edges())
    if (d.confidence === "AMBIGUOUS")
      qs.push({
        type: "ambiguous_edge",
        question: `What is the exact relationship between \`${label(G, u)}\` and \`${label(G, v)}\`?`,
        why: `Edge tagged AMBIGUOUS (relation: ${d.relation ?? "related to"}) - confidence is low.`,
        low_confidence: true,
      });
  if (G.edgeCount > 0) {
    const k = G.nodeCount > 1000 ? Math.min(100, G.nodeCount) : undefined;
    const bc = betweenness(G, k);
    const bridges = [...bc]
      .filter(([id, s]) => !isFileNode(G, id) && !isConceptNode(G, id) && s > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3);
    for (const [id, score] of bridges) {
      const cid = nc.get(id);
      const cl = cid !== undefined ? (labels.get(cid) ?? `Community ${cid}`) : "unknown";
      const others = new Set<number | undefined>();
      for (const nb of G.neighbors(id)) if (nc.get(nb) !== cid) others.add(nc.get(nb));
      if (others.size)
        qs.push({
          type: "bridge_node",
          question: `Why does \`${label(G, id)}\` connect \`${cl}\` to ${[...others].map((c) => `\`${labels.get(c as number) ?? `Community ${c}`}\``).join(", ")}?`,
          why: `High betweenness centrality (${score.toFixed(3)}) - this node is a cross-community bridge.`,
        });
    }
  }
  const top = [...G.nodes.keys()]
    .filter((id) => !isFileNode(G, id))
    .map((id) => [id, G.degree(id)] as const)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5);
  for (const [id] of top) {
    const inferred = G.neighbors(id).filter((nb) => (G.edge(id, nb) ?? G.edge(nb, id))?.confidence === "INFERRED");
    if (inferred.length >= 2)
      qs.push({
        type: "verify_inferred",
        question: `Are the ${inferred.length} inferred relationships involving \`${label(G, id)}\` (e.g. with \`${label(G, inferred[0]!)}\` and \`${label(G, inferred[1]!)}\`) actually correct?`,
        why: `\`${label(G, id)}\` has ${inferred.length} INFERRED edges - model-reasoned connections that need verification.`,
      });
  }
  const isolated = [...G.nodes.keys()].filter(
    (id) =>
      G.degree(id) <= 1 &&
      !isFileNode(G, id) &&
      !isConceptNode(G, id) &&
      !isContainsOnlyAst(G, id) &&
      attr(G, id).file_type !== "rationale",
  );
  if (isolated.length) {
    const sem = [...G.nodes.values()].some((a) => ["document", "paper", "image"].includes(String(a.file_type)));
    qs.push({
      type: "isolated_nodes",
      question: `What connects ${isolated
        .slice(0, 3)
        .map((id) => `\`${label(G, id)}\``)
        .join(", ")} to the rest of the system?`,
      why: `${isolated.length} weakly-connected nodes found - ${sem ? "possible documentation gaps or missing edges" : "possible missing edges"}.`,
    });
  }
  for (const [cid, ms] of communities) {
    const s = cohesionScore(G, ms);
    if (s < 0.15 && ms.length >= 5)
      qs.push({
        type: "low_cohesion",
        question: `Should \`${labels.get(cid) ?? `Community ${cid}`}\` be split into smaller, more focused modules?`,
        why: `Cohesion score ${pyFloat(s)} - nodes in this community are weakly interconnected.`,
      });
  }
  if (!qs.length)
    return [
      {
        type: "no_signal",
        question: null,
        why: "Not enough signal to generate questions. This usually means the corpus has no AMBIGUOUS edges, no bridge nodes, no INFERRED relationships, and all communities are tightly cohesive. Add more files or run with --mode deep to extract richer edges.",
      },
    ];
  const byType = new Map<string, Question[]>();
  for (const q of qs) {
    let a = byType.get(q.type);
    if (!a) byType.set(q.type, (a = []));
    a.push(q);
  }
  const lists = [...byType.values()];
  const out: Question[] = [];
  for (let i = 0; out.length < topN && lists.some((l) => i < l.length); i++)
    for (const l of lists) if (i < l.length) out.push(l[i]!);
  return out.slice(0, topN);
}

export const pyFloat = (x: number) => (Number.isInteger(x) ? x.toFixed(1) : String(x));

export function findImportCycles(G: Graph, maxLen = 5, topN = 20): { cycle: string[]; length: number; why: string }[] {
  const adj = new Map<string, Set<string>>();
  const add = (a: string, b: string) => {
    let s = adj.get(a);
    if (!s) adj.set(a, (s = new Set()));
    s.add(b);
  };
  for (const [u, v, d] of G.edges()) {
    const rel = d.relation;
    if (rel !== "imports_from" && rel !== "re_exports") continue;
    const fwd = !d.deferred && !d.type_only;
    const rev = !!d.reverse_import;
    if (!fwd && !rev) continue;
    const s = String(d.source_file ?? "");
    if (!s) continue;
    const uf = sf(G, u);
    const vf = sf(G, v);
    const t = uf === s ? vf : vf === s ? uf : vf && vf !== s ? vf : uf;
    if (!t || t === s) continue;
    if (fwd) add(s, t);
    if (rev) add(t, s);
  }
  const cycles: string[][] = [];
  const nodes = [...adj.keys()].sort();
  // bounded DFS for simple cycles starting at their minimum node
  for (const start of nodes) {
    const path = [start];
    const on = new Set(path);
    const dfs = (v: string) => {
      if (cycles.length >= topN * 10) return;
      for (const w of adj.get(v) ?? []) {
        if (w === start && path.length >= 2) cycles.push([...path]);
        else if (!on.has(w) && w > start && path.length < maxLen) {
          path.push(w);
          on.add(w);
          dfs(w);
          path.pop();
          on.delete(w);
        }
      }
    };
    dfs(start);
  }
  cycles.sort((a, b) => a.length - b.length);
  return cycles.slice(0, topN).map((c) => ({ cycle: c, length: c.length, why: "circular dependency" }));
}
