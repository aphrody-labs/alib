// Graph queries shared by the CLI and the MCP tools (graphify/serve.py): node resolution tiers,
// keyword scoring, BFS/DFS traversal with token-budgeted rendering, neighbors, communities,
// stats, shortest path, reverse impact (affected) and Markdown section reads.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { godNodes, surprisingConnections } from "./analyze.ts";
import { gitHead, stripDiacritics } from "./export.ts";
import { Graph, type Attrs } from "./graph.ts";
import type { GEdge, GNode, GraphJson } from "./types.ts";

// ── loading ──────────────────────────────────────────────────────────────────
export interface Loaded {
  path: string;
  data: GraphJson;
  /** Directed view keyed by stored direction, parallel edges kept. */
  out: Map<string, { nb: string; d: GEdge }[]>;
  inn: Map<string, { nb: string; d: GEdge }[]>;
  nodes: Map<string, GNode>;
  communities: Map<number, string[]>;
  idx: NodeIndex[];
}

interface NodeIndex {
  id: string;
  norm: string;
  bare: string;
  tokens: string;
  source: string;
  sourceTokens: string;
  nidLower: string;
  len: number;
}

const cache = new Map<string, { key: string; g: Loaded }>();

export const searchTokens = (s: string) =>
  stripDiacritics(String(s ?? ""))
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];

export function loadGraph(path: string): Loaded {
  const abs = resolve(path);
  if (!abs.endsWith(".json")) throw new Error(`Graph path must be a .json file, got: '${path}'`);
  if (!existsSync(abs)) throw new Error(`Graph file not found: ${abs}`);
  const st = statSync(abs);
  const key = `${st.mtimeMs}:${st.size}`;
  const hit = cache.get(abs);
  if (hit && hit.key === key) return hit.g;
  let data: GraphJson;
  try {
    data = JSON.parse(readFileSync(abs, "utf8"));
  } catch (e) {
    throw new Error(`graph.json is corrupted (${(e as Error).message}). Re-run /graphify to rebuild.`);
  }
  const links = data.links ?? (data as unknown as { edges: GEdge[] }).edges ?? [];
  const nodes = new Map(data.nodes.map((n) => [n.id, n]));
  const out = new Map<string, { nb: string; d: GEdge }[]>();
  const inn = new Map<string, { nb: string; d: GEdge }[]>();
  for (const id of nodes.keys()) {
    out.set(id, []);
    inn.set(id, []);
  }
  for (const e of links) {
    if (!nodes.has(e.source) || !nodes.has(e.target)) continue;
    out.get(e.source)!.push({ nb: e.target, d: e });
    inn.get(e.target)!.push({ nb: e.source, d: e });
  }
  const communities = new Map<number, string[]>();
  for (const n of data.nodes)
    if (typeof n.community === "number") {
      let a = communities.get(n.community);
      if (!a) communities.set(n.community, (a = []));
      a.push(n.id);
    }
  const idx = data.nodes.map((n) => {
    const label = String(n.label ?? n.id);
    const norm = n.norm_label ?? stripDiacritics(label).toLowerCase();
    return {
      id: n.id,
      norm,
      bare: norm.replace(/\(\)$/, ""),
      tokens: searchTokens(label).join(" "),
      source: String(n.source_file ?? "").toLowerCase(),
      sourceTokens: searchTokens(String(n.source_file ?? "")).join(" "),
      nidLower: n.id.toLowerCase(),
      len: label.length,
    };
  });
  const g: Loaded = {
    path: abs,
    data: { ...data, links },
    out,
    inn,
    nodes,
    communities,
    idx,
  };
  cache.set(abs, { key, g });
  return g;
}

export const degree = (g: Loaded, id: string) => (g.out.get(id)?.length ?? 0) + (g.inn.get(id)?.length ?? 0);
const label = (g: Loaded, id: string) => String(g.nodes.get(id)?.label ?? id);
export const sanitize = (x: unknown) =>
  x === null || x === undefined
    ? ""
    : String(x)
        .replace(/[\x00-\x1f\x7f]/g, "")
        .slice(0, 256);

/** Undirected view (for BFS/DFS and communities); each neighbor keeps the edge datas between the pair. */
function undirected(g: Loaded): Map<string, Map<string, GEdge[]>> {
  const u = new Map<string, Map<string, GEdge[]>>();
  for (const id of g.nodes.keys()) u.set(id, new Map());
  for (const [src, list] of g.out)
    for (const { nb, d } of list) {
      for (const [a, b] of [
        [src, nb],
        [nb, src],
      ] as const) {
        const m = u.get(a)!;
        let arr = m.get(b);
        if (!arr) m.set(b, (arr = []));
        if (!arr.includes(d)) arr.push(d);
      }
    }
  return u;
}

// ── resolution tiers ─────────────────────────────────────────────────────────
export function findTiers(g: Loaded, query: string): [string[], string[], string[], string[]] {
  const term = searchTokens(query).join(" ");
  const nq = stripDiacritics(query).toLowerCase().trim();
  const se: string[] = [];
  const ex: string[] = [];
  const pre: string[] = [];
  const sub: string[] = [];
  if (query.includes("::")) {
    const i = query.indexOf("::");
    const p = query.slice(0, i);
    const sym = query.slice(i + 2);
    const pt = searchTokens(p).join(" ");
    const np = stripDiacritics(p).toLowerCase();
    const st = searchTokens(sym).join(" ");
    const ns = stripDiacritics(sym).toLowerCase();
    const hits = g.idx.filter(
      (x) =>
        (x.sourceTokens === pt ||
          x.source === np ||
          x.source.endsWith(`/${np}`) ||
          x.sourceTokens.endsWith(` ${pt}`)) &&
        ([x.norm, x.bare, x.tokens, x.nidLower].includes(st) || [x.norm, x.bare].includes(ns)),
    );
    if (hits.length) return [hits.map((h) => h.id), [], [], []];
  }
  if (!term) return [se, ex, pre, sub];
  for (const x of g.idx) {
    if (term === x.sourceTokens) se.push(x.id);
    else if ([x.norm, x.bare, x.tokens, x.nidLower].includes(term) || [x.norm, x.bare, x.nidLower].includes(nq))
      ex.push(x.id);
    else if (
      [x.norm, x.bare, x.tokens, x.nidLower].some((s) => s.startsWith(term)) ||
      x.norm.startsWith(nq) ||
      x.bare.startsWith(nq)
    )
      pre.push(x.id);
    else if (x.norm.includes(term) || x.tokens.includes(term) || x.norm.includes(nq)) sub.push(x.id);
  }
  if (se.length > 1) {
    const base = query.split("/").pop()!;
    const files = se.filter(
      (id) => g.nodes.get(id)?.source_location === "L1" && (label(g, id) === base || label(g, id).endsWith(`/${base}`)),
    );
    if (files.length === 1) (se.splice(se.indexOf(files[0]!), 1), se.unshift(files[0]!));
  }
  if (ex.length > 1) {
    const bareQ = query.replace(/^\./, "").replace(/\(\)$/, "");
    const exact = ex.filter((id) => label(g, id).replace(/^\./, "").replace(/\(\)$/, "") === bareQ);
    if (exact.length === 1) {
      pre.unshift(...ex.filter((id) => id !== exact[0]));
      ex.splice(0, ex.length, exact[0]!);
    }
  }
  return [se, ex, pre, sub];
}

function ambiguity(g: Loaded, q: string, tier: string[], fileQuery: boolean): string | null {
  const files = new Map<string, string>();
  for (const id of tier) {
    const sf = String(g.nodes.get(id)?.source_file ?? "");
    if (!files.has(sf)) files.set(sf, id);
  }
  if (files.size > 1) {
    const lines = [`Ambiguous: '${q}' matches ${files.size} nodes in different files.`];
    for (const [sf, id] of files) lines.push(`  ${sf || id}`, `    id: ${id}`);
    lines.push(
      `Retry with path::symbol using one of the paths above (e.g. <path>::${label(g, [...files.values()][0]!)}) or the full node id.`,
    );
    return lines.join("\n");
  }
  if (tier.length > 1 && !fileQuery) {
    const sf = String(g.nodes.get(tier[0]!)?.source_file ?? "");
    const lines = [`Ambiguous: '${q}' matches ${tier.length} nodes ${sf ? `in ${sf}` : "with no source file"}.`];
    for (const id of tier) lines.push(`  ${g.nodes.get(id)?.source_location || label(g, id)}`, `    id: ${id}`);
    lines.push("Retry with the full node id.");
    return lines.join("\n");
  }
  return null;
}

/** One node for a label / id / path::symbol, or an explanatory message. */
export function resolveNode(g: Loaded, q: string): { id: string } | { error: string } {
  if (g.nodes.has(q)) return { id: q };
  const [se, ex, pre, sub] = findTiers(g, q);
  if (!se.length && !ex.length && !pre.length) {
    if (!sub.length) return { error: `No node matching '${q}' found.` };
    const lines = [`No exact match for '${q}'. These names contain it, but none is called that:`];
    for (const id of sub.slice(0, 5))
      lines.push(`  ${label(g, id)}  ${g.nodes.get(id)?.source_file ?? ""} ${g.nodes.get(id)?.source_location ?? ""}`);
    if (sub.length > 5) lines.push(`  ... and ${sub.length - 5} more`);
    const s0 = g.nodes.get(sub[0]!);
    lines.push(
      `Retry with the exact label, a path::symbol form (e.g. ${s0?.source_file}::${label(g, sub[0]!)} or ${label(g, sub[0]!)}), or the full node id.`,
    );
    return { error: lines.join("\n") };
  }
  const tier = se.length ? se : ex.length ? ex : pre;
  const msg = ambiguity(g, q, tier, !!se.length && !q.includes("::"));
  return msg ? { error: msg } : { id: tier[0]! };
}

// ── scoring ──────────────────────────────────────────────────────────────────
const STOPWORDS = new Set(
  "how what why when where which who whom whose does did is are was were be been being can could should would will shall may might must has have had the and but not for from with without into onto off that this these those there here its their them they about any all some work works working get gets got getting der die das den dem ein eine und oder nicht wie wer wann wo warum wieso welche welcher welches ist sind wird wurde hat haben kann koennen können soll muss sich bei mit von fuer für ueber über nach aus gibt es funktioniert pourquoi quand quel quelle quels quelles quoi qui que est sont fonctionne cette dans avec où cómo como qué cuál cuáles cuándo dónde donde porque por para funciona está están hay qual quais quando onde são estão tem uma não perché cosa quale quali dove sono che della".split(
    " ",
  ),
);
const INTENT = new Set(
  "call calls called caller callers invoke invokes invoked use uses used using import imports imported export exports exported extend extends extended implement implements implemented depend depends reference references referenced".split(
    " ",
  ),
);

export function queryTerms(q: string): string[] {
  const terms: string[] = [];
  for (const raw of q.split(/\s+/)) {
    if (/[一-鿿]/.test(raw)) {
      for (let i = 0; i < raw.length - 1; i++) terms.push(raw.slice(i, i + 2));
      if (raw.length > 1) terms.push(raw);
      continue;
    }
    for (const t of raw.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])
      if (!/^[a-z]+$/.test(t) || t.length > 2) terms.push(t);
  }
  const kept = terms.filter((t) => !STOPWORDS.has(t));
  return kept.length ? kept : terms;
}

function pathWeight(terms: string[], demoteDocs: boolean) {
  const words = new Set(terms.flatMap(searchTokens));
  const keepTests = ["test", "tests", "testing", "testcase", "unittest"].some((w) => words.has(w));
  const keepDocs = !demoteDocs || ["doc", "docs", "documentation", "readme"].some((w) => words.has(w));
  return (n: GNode) => {
    const p = String(n.source_file ?? "").replace(/\\/g, "/");
    const parts = p.toLowerCase().split("/");
    const file = parts.at(-1)!;
    const test =
      parts.slice(0, -1).some((s) => ["tests", "test", "spec", "specs", "__tests__", "testing"].includes(s)) ||
      /^test_|_test\.|\.test\.|\.spec\.|^conftest\.py$/.test(file);
    const doc =
      !p ||
      ["document", "paper", "image"].includes(String(n.file_type)) ||
      /\.(md|rst|txt|ya?ml|toml|cfg|ini|json)$/.test(file) ||
      parts.slice(0, -1).some((s) => ["doc", "docs", "example", "examples"].includes(s));
    return (test && !keepTests) || (doc && !keepDocs) ? 0.3 : 1.0;
  };
}

export function scoreQuery(g: Loaded, terms: string[], weight?: (n: GNode) => number) {
  const norm = [...new Set(terms.flatMap(searchTokens))];
  const N = g.idx.length;
  const idf = new Map(norm.map((t) => [t, Math.log(1 + N / (1 + g.idx.filter((x) => x.norm.includes(t)).length))]));
  const joined = norm.join(" ");
  const jw = Math.max(1, ...idf.values());
  const scored: { id: string; score: number; len: number }[] = [];
  const bestByTerm = new Map<string, { id: string; key: [number, number, number, string] }>();
  for (const x of g.idx) {
    let score = 0;
    let tiered = 0;
    let matched = 0;
    if (joined) {
      if ([x.norm, x.bare, x.tokens, x.nidLower].includes(joined)) tiered += 10000 * jw;
      else if ([x.norm, x.bare, x.tokens].some((s) => s.startsWith(joined))) tiered += 1000 * jw;
    }
    const w0 = weight ? weight(g.nodes.get(x.id)!) : 1;
    for (const t of norm) {
      const w = idf.get(t)!;
      let tier = 0;
      let sub = 0;
      if (t === x.norm || t === x.bare) ((tier = 1000 * w), matched++);
      else if (x.norm.startsWith(t) || x.bare.startsWith(t)) ((tier = 100 * w), matched++);
      else if (x.norm.includes(t)) ((sub = w), matched++);
      if (x.source.includes(t)) sub += 0.5 * w;
      tiered += tier;
      score += sub;
      const base = [x.norm, x.bare, x.tokens, x.nidLower].includes(t)
        ? 10000 * w
        : [x.norm, x.bare, x.tokens].some((s) => s.startsWith(t))
          ? 1000 * w
          : 0;
      const single = (base + tier + sub) * w0;
      if (single > 0) {
        const key: [number, number, number, string] = [-single, -degree(g, x.id), x.len, x.id];
        const prev = bestByTerm.get(t);
        if (!prev || cmpKey(key, prev.key) < 0) bestByTerm.set(t, { id: x.id, key });
      }
    }
    if (norm.length) score += tiered * (matched / norm.length) ** 2;
    score *= w0;
    if (score > 0) scored.push({ id: x.id, score, len: x.len });
  }
  scored.sort((a, b) => b.score - a.score || a.len - b.len || (a.id < b.id ? -1 : 1));
  return { scored, bestByTerm };
}

function cmpKey(a: (number | string)[], b: (number | string)[]) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return 0;
}

function pickSeeds(
  g: Loaded,
  scored: { id: string; score: number }[],
  best: Map<string, { id: string }>,
  maxK = 3,
  gap = 0.2,
): string[] {
  const seeds: string[] = [];
  const seenLabels = new Set<string>();
  const lk = (id: string) => g.idx.find((x) => x.id === id)?.norm ?? id;
  const top = scored[0]?.score ?? 0;
  for (const s of scored) {
    if (seeds.length >= maxK || (seeds.length && s.score < top * gap)) break;
    if (seenLabels.has(lk(s.id))) continue;
    seenLabels.add(lk(s.id));
    seeds.push(s.id);
  }
  for (const [t, { id }] of [...best].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (seeds.includes(id)) continue;
    if (!seenLabels.has(lk(id)) || !lk(id).includes(t)) {
      seeds.push(id);
      seenLabels.add(lk(id));
    }
  }
  return seeds;
}

// ── traversal + rendering ────────────────────────────────────────────────────
function traverse(g: Loaded, seeds: string[], depth: number, mode: "bfs" | "dfs", filter?: (d: GEdge) => boolean) {
  const u = undirected(g);
  const nbrs = (n: string) => [...u.get(n)!].filter(([, ds]) => !filter || ds.some(filter)).map(([nb]) => nb);
  const degs = [...u.keys()].map((id) => u.get(id)!.size).sort((a, b) => a - b);
  const hub = Math.max(50, degs[Math.floor(degs.length * 0.99)] ?? 0);
  const seedSet = new Set(seeds);
  const visited = new Set(seeds);
  const edges: [string, string][] = [];
  if (mode === "bfs") {
    let frontier = [...seeds];
    for (let i = 0; i < depth; i++) {
      const next = new Set<string>();
      for (const n of frontier) {
        if (!seedSet.has(n) && u.get(n)!.size >= hub) continue;
        for (const nb of nbrs(n))
          if (!visited.has(nb)) {
            next.add(nb);
            edges.push([n, nb]);
          }
      }
      for (const n of next) visited.add(n);
      frontier = [...next];
    }
  } else {
    visited.clear();
    const stack: [string, number][] = [...seeds].reverse().map((s) => [s, 0]);
    while (stack.length) {
      const [n, d] = stack.pop()!;
      if (visited.has(n) || d > depth) continue;
      visited.add(n);
      if (!seedSet.has(n) && u.get(n)!.size >= hub) continue;
      for (const nb of nbrs(n))
        if (!visited.has(nb)) {
          stack.push([nb, d + 1]);
          edges.push([n, nb]);
        }
    }
  }
  const seenPairs = new Set(edges.map(([a, b]) => [a, b].sort().join("\0")));
  for (const a of [...visited].sort())
    for (const b of nbrs(a)) {
      if (!visited.has(b) || a === b) continue;
      const k = [a, b].sort().join("\0");
      if (seenPairs.has(k)) continue;
      seenPairs.add(k);
      edges.push([a, b]);
    }
  return { nodes: visited, edges, u };
}

function attrSummary(attrs: unknown): string {
  if (!attrs || typeof attrs !== "object") return "";
  const fmt = (v: unknown) => {
    let s =
      typeof v === "string" ? `"${v}"` : v === null ? "null" : typeof v === "object" ? JSON.stringify(v) : String(v);
    if (s.length > 60) s = `${s.slice(0, 57)}...`;
    return s;
  };
  const ks = Object.keys(attrs).sort();
  let out = ks
    .slice(0, 10)
    .map((k) => `${k}=${fmt((attrs as Record<string, unknown>)[k])}`)
    .join(", ");
  if (ks.length > 10) out += ", ...";
  if (out.length > 200) out = `${out.slice(0, 197)}...`;
  return sanitize(out);
}

export function subgraphText(
  g: Loaded,
  nodes: Set<string>,
  edges: [string, string][],
  u: Map<string, Map<string, GEdge[]>>,
  budget: number,
  seeds: string[],
  scores?: Map<string, number>,
): string {
  const charBudget = budget * 3;
  const seedHits = seeds.filter((s) => nodes.has(s));
  const dist = new Map<string, number>(seedHits.map((s) => [s, 0]));
  const q = [...seedHits];
  for (let i = 0; i < q.length; i++)
    for (const nb of u.get(q[i]!)!.keys())
      if (nodes.has(nb) && !dist.has(nb)) (dist.set(nb, dist.get(q[i]!)! + 1), q.push(nb));
  const big = 2 ** 30;
  let order: string[];
  if (!scores)
    order = [
      ...seedHits,
      ...[...nodes]
        .filter((n) => !seedHits.includes(n))
        .sort((a, b) => (dist.get(a) ?? big) - (dist.get(b) ?? big) || degree(g, b) - degree(g, a) || (a < b ? -1 : 1)),
    ];
  else {
    const fileBest = new Map<string, number>();
    for (const [id, s] of scores)
      if (s > 0) {
        const f = String(g.nodes.get(id)?.source_file ?? "");
        fileBest.set(f, Math.max(fileBest.get(f) ?? 0, s));
      }
    const rank = new Map([...fileBest].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([f], i) => [f, i]));
    const key = (id: string): (number | string)[] => {
      const s = scores.get(id) ?? 0;
      return [
        s > 0 ? (rank.get(String(g.nodes.get(id)?.source_file ?? "")) ?? rank.size) : rank.size,
        -s,
        dist.get(id) ?? big,
        -degree(g, id),
        id,
      ];
    };
    const sorter = (a: string, b: string) => cmpKey(key(a), key(b));
    order = [...[...seedHits].sort(sorter), ...[...nodes].filter((n) => !seedHits.includes(n)).sort(sorter)];
  }
  const nodeLines = order.map((id) => {
    const n = g.nodes.get(id)!;
    const attrs = attrSummary(n.attributes);
    return `NODE ${sanitize(n.label ?? id)} [src=${sanitize(n.source_file ?? "")} loc=${sanitize(n.source_location ?? "")} community=${sanitize(n.community_name ?? n.community ?? "")}${attrs ? ` attrs={${attrs}}` : ""}]`;
  });
  const edgeLines: string[] = [];
  for (const [a, b] of edges) {
    if (!nodes.has(a) || !nodes.has(b)) continue;
    for (const d of u.get(a)?.get(b) ?? []) {
      const [s, t] =
        new Set([d.source, d.target]).has(a) && new Set([d.source, d.target]).has(b) ? [d.source, d.target] : [a, b];
      edgeLines.push(
        `EDGE ${sanitize(label(g, s))} --${d.relation} [${d.confidence ?? ""}${d.context ? ` context=${d.context}` : ""}]--> ${sanitize(label(g, t))}${d.source_location ? ` at=${d.source_file}:${d.source_location}` : ""}`,
      );
    }
  }
  const total = nodeLines.length;
  const nodeBlock = nodeLines.join("\n");
  const nodeChars = nodeLines.reduce((a, l) => a + l.length + 1, 0);
  const seedEnd = nodeLines.slice(0, seedHits.length).reduce((a, l) => a + l.length + 1, 0) - 1;
  const notice = (shown: number, cut: number, full: number) =>
    `[!] TRUNCATED: showing ${shown} of ${total} nodes (~${budget}-token budget). The answer may be among the ${cut} cut nodes — raise the token budget to ${full} to get all ${total} (CLI: --budget ${full}, MCP: token_budget=${full}) or narrow the query (e.g. context_filter=['call'], or get_node for a specific symbol).\n\n`;
  const trailer = (cut: number) =>
    `\n... (truncated — ${cut} more nodes cut by ~${budget}-token budget. Narrow with context_filter=['call'] or use get_node for a specific symbol)`;
  const cutAtFor = (text: string) => {
    let c = text.slice(0, charBudget).lastIndexOf("\n");
    if (c <= 0) c = charBudget;
    return Math.min(Math.max(c, seedEnd), text.length);
  };
  if (nodeChars - 1 > charBudget) {
    const c = cutAtFor(nodeBlock);
    const shown = nodeBlock.slice(0, c).split("\nNODE ").length;
    const cut = total - shown;
    if (cut > 0)
      return (
        notice(shown, cut, Math.floor((Math.min(nodeChars, edgeLines.length ? nodeChars : nodeChars - 1) + 2) / 3)) +
        nodeBlock.slice(0, c) +
        trailer(cut)
      );
  }
  const output = [...nodeLines, ...edgeLines].join("\n");
  if (output.length > charBudget) {
    const c = cutAtFor(output);
    const shown = output.slice(0, c).split("\nNODE ").length;
    const cut = total - shown;
    if (cut === 0)
      return `[i] Complete answer over budget: all ${total} nodes and ${edgeLines.length} edges shown (~${Math.floor(output.length / 3)} tokens vs the requested ~${budget}-token budget). Edges are never dropped once every node fits, so this is already the full answer — raising --budget further will not shrink it. Narrow with context_filter=['call'] or use get_node for a specific symbol to reduce size instead.\n\n${output}`;
    return (
      notice(shown, cut, Math.floor((Math.min(nodeChars, output.length) + 2) / 3)) + output.slice(0, c) + trailer(cut)
    );
  }
  return output;
}

const CONTEXT_ALIASES: Record<string, string> = {};
for (const [canon, words] of Object.entries({
  parameter_type: "param params parameter parameters argument arguments arg args",
  return_type: "return returns returned",
  generic_arg: "generic generics template templates",
  attribute: "annotation annotations decorator decorators",
  call: "calls called invoke invocation",
  field: "fields property properties member members",
  import: "imports imported module modules",
  export: "exports exported",
  inherits: "inherit inherited inheritance subclass subclasses superclass",
  implements: "implements implemented interface interfaces",
  extends: "extends",
}))
  for (const w of words.split(" ")) CONTEXT_ALIASES[w] = canon;
const HINTS: Record<string, string[]> = {
  call: "call calls called caller callers invoke invokes invoked".split(" "),
  import: "import imports imported module modules".split(" "),
  field: "field fields member members property properties".split(" "),
  parameter_type: "parameter parameters param params argument arguments".split(" "),
  return_type: "return returns returned".split(" "),
  generic_arg: "generic generics template templates".split(" "),
};

export interface QueryOptions {
  mode?: "bfs" | "dfs";
  depth?: number;
  budget?: number;
  contextFilter?: string[];
  seeds?: string[];
  demoteDocs?: boolean;
}

export function queryGraph(g: Loaded, question: string, opts: QueryOptions = {}): string {
  const depth = Math.min(opts.depth ?? 3, 6);
  const budget = opts.budget ?? 2000;
  const mode = opts.mode === "dfs" ? "dfs" : "bfs";
  let start: string[];
  let given = false;
  let unresolved: string[] = [];
  let scores: Map<string, number> | undefined;
  if (opts.seeds?.length) {
    start = [];
    const refusals: string[] = [];
    for (const s of opts.seeds) {
      const r = resolveSeed(g, s);
      if (r) start.push(r);
      else {
        const [se, ex] = findTiers(g, s);
        const msg = ambiguity(g, s, se.length ? se : ex, !!se.length);
        if (msg?.startsWith("Ambiguous: ")) refusals.push(msg);
        else unresolved.push(s);
      }
    }
    if (!start.length)
      return refusals.length ? refusals.join("\n") : `No unique node match for --seed: ${opts.seeds.join(", ")}`;
    given = true;
  } else {
    const [se, ex] = findTiers(g, question);
    const refusal = ambiguity(g, question, se.length ? se : ex, !!se.length && !question.includes("::"));
    if (refusal?.startsWith("Ambiguous: ")) return refusal;
    const terms = queryTerms(question);
    const { scored, bestByTerm } = scoreQuery(g, terms, pathWeight(terms, opts.demoteDocs ?? true));
    if (terms.some((t) => !INTENT.has(t)))
      for (const t of [...bestByTerm.keys()]) if (INTENT.has(t)) bestByTerm.delete(t);
    start = pickSeeds(g, scored, bestByTerm);
    if (!start.length) return "No matching nodes found.";
    scores = new Map(scored.map((s) => [s.id, s.score]));
  }
  // context filter: explicit, else inferred from the question
  let filters: string[] = [];
  let explicit = false;
  if (opts.contextFilter?.length) {
    explicit = true;
    filters = opts.contextFilter.map(
      (c) => CONTEXT_ALIASES[stripDiacritics(c).toLowerCase()] ?? stripDiacritics(c).toLowerCase(),
    );
  } else {
    const toks = new Set(stripDiacritics(question.replace(/[?,]/g, " ")).toLowerCase().split(/\s+/));
    for (const [ctx, hints] of Object.entries(HINTS)) if (hints.some((h) => toks.has(h))) filters.push(ctx);
  }
  const fset = new Set(filters);
  const filter = filters.length
    ? (d: GEdge) =>
        fset.has(String(d.context)) ||
        (fset.has(d.relation) && ["inherits", "implements", "extends"].includes(d.relation)) ||
        (fset.has("call") && d.relation === "calls")
    : undefined;
  const { nodes, edges, u } = traverse(g, start, depth, mode, filter);
  const parts: string[] = [];
  const rel = relative(process.cwd(), g.path);
  parts.push(`Graph: ${!rel.startsWith("..") && !isAbsolute(rel) ? rel : g.path} (${g.nodes.size} nodes)`);
  parts.push(`Traversal: ${mode.toUpperCase()} depth=${depth}`);
  parts.push(`${given ? "Start (given)" : "Start"}: ${pyList(start.map((s) => label(g, s)))}`);
  if (unresolved.length) parts.push(`Unresolved seeds (skipped): ${pyList(unresolved)}`);
  if (filters.length) parts.push(`Context: ${filters.join(", ")} (${explicit ? "explicit" : "heuristic"})`);
  parts.push(`${nodes.size} nodes found`);
  return `${parts.join(" | ")}\n\n${subgraphText(g, nodes, edges, u, budget, start, scores)}`;
}

const pyList = (xs: string[]) => `[${xs.map((x) => `'${x.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`).join(", ")}]`;

/** Without trailing / or \ (a loop: the regex form is quadratic on long runs of slashes). */
function trimSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && (s[end - 1] === "/" || s[end - 1] === "\\")) end--;
  return s.slice(0, end);
}

/** graphify `affected.resolve_seed`: id, unique exact tier, unique label, unique source file, unique substring. */
export function resolveSeed(g: Loaded, q: string, root?: string): string | null {
  q = trimSlashes(q);
  if (g.nodes.has(q)) return q;
  const [se, ex] = findTiers(g, q);
  if (se.length === 1) return se[0]!;
  if (!se.length && ex.length === 1) return ex[0]!;
  const fold = (s: string) => s.normalize("NFC").toLowerCase();
  const fq = fold(q);
  const byLabel = g.data.nodes.filter((n) => fold(String(n.label ?? "")) === fq);
  if (byLabel.length === 1) return byLabel[0]!.id;
  const bare = fq.replace(/\(\)$/, "");
  const byBare = g.data.nodes.filter((n) => fold(String(n.label ?? "")).replace(/\(\)$/, "") === bare);
  if (byBare.length === 1) return byBare[0]!.id;
  let relQ = fq;
  if (root && isAbsolute(q)) {
    const r = relative(root, q);
    if (!r.startsWith("..")) relQ = fold(r);
  }
  const bySf = g.data.nodes.filter((n) => fold(String(n.source_file ?? "")) === relQ);
  if (bySf.length === 1) return bySf[0]!.id;
  if (bySf.length > 1) {
    const base = relQ.split("/").pop()!;
    for (const pick of [
      (n: GNode) => n.source_location === "L1" && fold(n.label) === base,
      (n: GNode) => n.source_location === "L1",
      (n: GNode) => fold(n.label) === base,
    ]) {
      const hits = bySf.filter(pick);
      if (hits.length === 1) return hits[0]!.id;
    }
  }
  const subs = g.data.nodes.filter((n) => fold(String(n.label ?? "")).includes(fq));
  return subs.length === 1 ? subs[0]!.id : null;
}

// ── simple tools ─────────────────────────────────────────────────────────────
export function getNode(g: Loaded, q: string): string {
  if (!q) return "Provide a node label or id (accepted keys: label, node_id, id).";
  const r = resolveNode(g, q);
  if ("error" in r) return r.error;
  const n = g.nodes.get(r.id)!;
  const lines = [
    `Node: ${sanitize(n.label)}`,
    `  ID: ${sanitize(r.id)}`,
    `  Source: ${sanitize(n.source_file)} ${sanitize(n.source_location)}`,
  ];
  if (n.definition_file) lines.push(`  Defined in: ${sanitize(n.definition_file)} ${sanitize(n.definition_location)}`);
  if (isSection(n)) lines.push("  Section: get_section returns this Markdown section's text");
  lines.push(
    `  Type: ${sanitize(n.file_type)}`,
    `  Community: ${sanitize(n.community_name ?? n.community)}`,
    `  Degree: ${degree(g, r.id)}`,
  );
  if (n.attributes && typeof n.attributes === "object" && Object.keys(n.attributes).length) {
    let a = JSON.stringify(sortKeys(n.attributes));
    if (a.length > 1000) a = `${a.slice(0, 997)}...`;
    lines.push(`  Attributes: ${a.replace(/[\x00-\x1f\x7f]/g, "")}`);
  }
  return lines.join("\n");
}

const sortKeys = (o: unknown): unknown =>
  o && typeof o === "object" && !Array.isArray(o)
    ? Object.fromEntries(
        Object.keys(o)
          .sort()
          .map((k) => [k, sortKeys((o as Record<string, unknown>)[k])]),
      )
    : o;
const isSection = (n: GNode) =>
  (n.node_kind === "heading" || n.node_kind === "page") &&
  /\.(md|mdx|qmd|markdown)$/i.test(String(n.source_file ?? ""));

const confTag = (d: GEdge) => {
  const c = String(d.confidence ?? "");
  const s = d.confidence_score;
  return c && c !== "EXTRACTED" && typeof s === "number" && Number.isFinite(s) ? `${c} ${s.toFixed(2)}` : c;
};

export function cutLines(lines: string[], budget: number, hint: string): string {
  const output = lines.join("\n");
  if (output.length <= budget * 3) return output;
  let c = output.slice(0, budget * 3).lastIndexOf("\n");
  if (c <= 0) c = budget * 3;
  const kept = output.slice(0, c);
  const shown = kept.split("\n").length;
  const cut = lines.length - shown;
  const full = Math.floor((output.length + 2) / 3);
  return `[!] TRUNCATED: showing ${shown} of ${lines.length} lines (~${budget}-token budget). Raise the token budget to ${full} to get all ${lines.length} (token_budget=${full}). ${hint}\n\n${kept}\n... (truncated — ${cut} more lines cut by ~${budget}-token budget. ${hint})`;
}

export function getNeighbors(g: Loaded, q: string, relationFilter = "", budget = 2000): string {
  const r = resolveNode(g, q);
  if ("error" in r) return r.error;
  const rf = relationFilter.toLowerCase();
  const lines = [`Neighbors of ${sanitize(label(g, r.id))}:`];
  const at = (d: GEdge) => (d.source_location ? ` at=${d.source_file}:${d.source_location}` : "");
  for (const { nb, d } of g.out.get(r.id)!)
    if (!rf || d.relation.toLowerCase().includes(rf))
      lines.push(`  --> ${sanitize(label(g, nb))} [${d.relation}] [${confTag(d)}]${at(d)}`);
  for (const { nb, d } of g.inn.get(r.id)!)
    if (!rf || d.relation.toLowerCase().includes(rf))
      lines.push(`  <-- ${sanitize(label(g, nb))} [${d.relation}] [${confTag(d)}]${at(d)}`);
  return cutLines(lines, budget, "Narrow with relation_filter or use get_node for a specific symbol");
}

export function getCommunity(g: Loaded, cid: number, budget = 2000): string {
  const ms = g.communities.get(cid);
  if (!ms?.length) return `Community ${cid} not found.`;
  const name = sanitize(g.nodes.get(ms[0]!)?.community_name ?? "");
  const header = `Community ${cid}${name && name !== `Community ${cid}` ? ` — ${name}` : ""}`;
  return cutLines(
    [
      `${header} (${ms.length} nodes):`,
      ...ms.map((id) => `  ${sanitize(label(g, id))} [${sanitize(g.nodes.get(id)?.source_file)}]`),
    ],
    budget,
    "Raise token_budget or use get_node for specific members",
  );
}

/** Undirected Graph built from the loaded node-link data (analysis helpers). */
export function toGraph(g: Loaded): Graph {
  const G = new Graph(false);
  for (const n of g.data.nodes) {
    const { id, ...rest } = n;
    G.addNode(id, rest as Attrs);
  }
  for (const e of g.data.links)
    if (G.hasNode(e.source) && G.hasNode(e.target))
      G.addEdge(e.source, e.target, { ...e, _src: e.source, _tgt: e.target });
  return G;
}

export function godNodesText(g: Loaded, topN = 10, pct?: number): string {
  const gods = godNodes(toGraph(g), topN, pct);
  return ["God nodes (most connected):", ...gods.map((n, i) => `  ${i + 1}. ${n.label} - ${n.degree} edges`)].join(
    "\n",
  );
}

const pyRound = (x: number) => {
  const f = Math.floor(x);
  return Math.abs(x - f - 0.5) < 1e-9 ? (f % 2 === 0 ? f : f + 1) : Math.round(x);
};

export function graphStats(g: Loaded): string {
  const links = g.data.links;
  const total = links.length || 1;
  const count = (c: string) => links.filter((l) => (l.confidence ?? "EXTRACTED") === c).length;
  let commit = "";
  const built = g.data.built_at_commit?.trim();
  if (built) {
    const head = gitHead(dirname(g.path));
    commit = !head
      ? `Built at commit: ${built}\n`
      : head === built
        ? `Built at commit: ${built} (matches HEAD)\n`
        : `Built at commit: ${built}\nHEAD is ${head.slice(0, 7)}, graph built at ${built.slice(0, 7)}: graph may be stale\n`;
  }
  return `Nodes: ${g.nodes.size}\nEdges: ${links.length}\nCommunities: ${g.communities.size}\nEXTRACTED: ${pyRound((count("EXTRACTED") / total) * 100)}%\nINFERRED: ${pyRound((count("INFERRED") / total) * 100)}%\nAMBIGUOUS: ${pyRound((count("AMBIGUOUS") / total) * 100)}%\n${commit}`;
}

const RANK: Record<string, number> = {
  EXTRACTED: 3,
  INFERRED: 2,
  AMBIGUOUS: 1,
};

function pathEndpoint(g: Loaded, q: string): { id?: string; error?: string; warn?: string } {
  if (g.nodes.has(q)) return { id: q };
  const [se, ex] = findTiers(g, q);
  const tier = se.length ? se : ex;
  if (tier.length) {
    const msg = ambiguity(g, q, tier, !!se.length && !q.includes("::"));
    return msg ? { error: msg } : { id: tier[0] };
  }
  if (q.includes("::")) {
    const [p, sym] = [q.slice(0, q.indexOf("::")), q.slice(q.indexOf("::") + 2)];
    if (p && sym) {
      const defs = [
        ...new Set(
          g.data.nodes.filter((n) => n.label.replace(/\(\)$/, "").replace(/^\./, "") === sym).map((n) => n.source_file),
        ),
      ].sort();
      return {
        error: `No node matching '${q}' found; ${p} defines no '${sym}'.${defs.map((d) => `\n  defined in ${d}`).join("")}`,
      };
    }
  }
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const { scored } = scoreQuery(g, terms);
  if (!scored.length) return {};
  const qt = searchTokens(q);
  const pick =
    scored.find((s) => qt.every((t) => (g.idx.find((x) => x.id === s.id)?.tokens ?? "").split(" ").includes(t))) ??
    scored[0]!;
  let warn: string | undefined;
  if (scored.length > 1 && (scored[0]!.score - scored[1]!.score) / scored[0]!.score < 0.1)
    warn = `match was ambiguous (top score ${fmtG(scored[0]!.score)}, runner-up ${fmtG(scored[1]!.score)})`;
  return { id: pick.id, warn };
}

const fmtG = (x: number) => String(Number(x.toPrecision(6)));

export function shortestPath(g: Loaded, source: string, target: string, maxHops = 8, undirectedMode = false): string {
  const s = pathEndpoint(g, source);
  if (s.error) return s.error;
  if (!s.id) return `No node matching source '${source}' found.`;
  const t = pathEndpoint(g, target);
  if (t.error) return t.error;
  if (!t.id) return `No node matching target '${target}' found.`;
  if (s.id === t.id)
    return `'${source}' and '${target}' both resolved to the same node '${s.id}'. Use a more specific label or the exact node ID.`;
  // adjacency: stored direction (+ reverse for contains), or undirected
  const adj = new Map<string, Set<string>>();
  const add = (a: string, b: string) => {
    let x = adj.get(a);
    if (!x) adj.set(a, (x = new Set()));
    x.add(b);
  };
  for (const e of g.data.links) {
    if (!g.nodes.has(e.source) || !g.nodes.has(e.target)) continue;
    add(e.source, e.target);
    if (undirectedMode || e.relation === "contains") add(e.target, e.source);
  }
  // BFS with all shortest-path predecessors
  const dist = new Map([[s.id, 0]]);
  const preds = new Map<string, string[]>();
  const q = [s.id];
  for (let i = 0; i < q.length; i++) {
    const v = q[i]!;
    if (v === t.id) break;
    for (const w of [...(adj.get(v) ?? [])].sort()) {
      if (!dist.has(w)) {
        dist.set(w, dist.get(v)! + 1);
        q.push(w);
      }
      if (dist.get(w) === dist.get(v)! + 1) {
        let p = preds.get(w);
        if (!p) preds.set(w, (p = []));
        p.push(v);
      }
    }
  }
  if (!dist.has(t.id))
    return undirectedMode
      ? `No path found between '${label(g, s.id)}' and '${label(g, t.id)}'.`
      : `No directed path found between '${label(g, s.id)}' and '${label(g, t.id)}'. Retry with undirected=true to search ignoring edge direction.`;
  const hops = dist.get(t.id)!;
  if (hops > maxHops) return `Path exceeds max_hops=${maxHops} (${hops} hops found).`;
  const paths: string[][] = [];
  const build = (v: string, acc: string[]) => {
    if (paths.length >= 256) return;
    if (v === s.id) return void paths.push([s.id, ...acc]);
    for (const p of preds.get(v) ?? []) build(p, [v, ...acc]);
  };
  build(t.id, []);
  const hopDatas = (a: string, b: string) => {
    const fwd = g.out
      .get(a)!
      .filter((x) => x.nb === b)
      .map((x) => x.d);
    const back = g.out
      .get(b)!
      .filter((x) => x.nb === a)
      .map((x) => x.d);
    return { ds: fwd.length ? fwd : back, forward: fwd.length > 0 };
  };
  const weakest = (p: string[]) => {
    let best: [number, number, number, number] | null = null;
    for (let i = 0; i < p.length - 1; i++)
      for (const d of hopDatas(p[i]!, p[i + 1]!).ds) {
        const score =
          d.confidence === "EXTRACTED" || typeof d.confidence_score !== "number" ? null : d.confidence_score;
        const key: [number, number, number, number] = [
          RANK[String(d.confidence)] ?? 0,
          score === null ? 1 : 0,
          score ?? 0,
          i + 1,
        ];
        if (!best || cmpKey(key, best) < 0) best = key;
      }
    return best ?? [-1, 1, 0, 0];
  };
  const hubPenalty = (p: string[]) => p.slice(1, -1).filter((id) => !g.nodes.get(id)?.source_file).length;
  const reverseHops = (p: string[]) => p.slice(0, -1).filter((v, i) => !hopDatas(v, p[i + 1]!).forward).length;
  paths.sort(
    (a, b) => hubPenalty(a) - hubPenalty(b) || cmpKey(weakest(a), weakest(b)) || reverseHops(a) - reverseHops(b),
  );
  const path = paths[0]!;
  const segs = [label(g, path[0]!)];
  for (let i = 0; i < path.length - 1; i++) {
    const { ds, forward } = hopDatas(path[i]!, path[i + 1]!);
    const rel = [...new Set(ds.map((d) => d.relation))].sort().join("/") || "related";
    const confs = [...new Set(ds.filter((d) => d.confidence).map(confTag))].sort();
    const c = confs.length ? ` [${confs.join("/")}]` : "";
    segs.push(forward ? `--${rel}${c}--> ${label(g, path[i + 1]!)}` : `<--${rel}${c}-- ${label(g, path[i + 1]!)}`);
  }
  const w = weakest(path);
  const names = ["", "AMBIGUOUS", "INFERRED", "EXTRACTED"];
  const hopIdx = w[3];
  const hopRel = hopIdx
    ? [...new Set(hopDatas(path[hopIdx - 1]!, path[hopIdx]!).ds.map((d) => d.relation))].sort().join("/")
    : "";
  let conf =
    w[0] > 0
      ? `Path confidence: ${names[w[0]]} (weakest hop ${hopIdx}: ${hopRel}${w[1] === 0 ? `, score ${fmtG(w[2])}` : ""})`
      : `Path confidence: unknown (hop ${hopIdx || 1}: ${hopRel || "related"} has no confidence tag)`;
  if (paths.length > 1) conf += ` (weakest of ${paths.length >= 256 ? "256+" : paths.length} equal-length routes)`;
  const warns = [s.warn && `warning: source ${s.warn}`, t.warn && `warning: target ${t.warn}`]
    .filter(Boolean)
    .join("\n");
  return `${warns ? `${warns}\n` : ""}Shortest path (${hops} hops):\n  ${segs.join(" ")}\n${conf}`;
}

export const DEFAULT_AFFECTED_RELATIONS = [
  "calls",
  "indirect_call",
  "references",
  "imports",
  "imports_from",
  "dynamic_import",
  "re_exports",
  "inherits",
  "extends",
  "implements",
  "uses",
  "mixes_in",
  "embeds",
  "defines",
  "requires",
];

export function affected(
  g: Loaded,
  target: string,
  depth = 2,
  relations = DEFAULT_AFFECTED_RELATIONS,
  root?: string,
): string {
  if (typeof target !== "string" || !target.trim()) return "Provide a target (node id, label or file path).";
  depth = Math.max(1, Math.min(6, depth));
  const seed = resolveSeed(g, target, root);
  if (!seed) {
    const [se, ex, pre] = findTiers(g, trimSlashes(target));
    const tier = se.length ? se : ex.length ? ex : pre;
    const msg = tier.length ? ambiguity(g, target, tier, false) : null;
    return msg ?? `No unique node match for ${target}`;
  }
  const rels = new Set(relations);
  const seen = new Set([seed]);
  const queue: [string, number][] = [[seed, 0]];
  // members of the seed (methods / contained symbols) are depth-0 stepping stones
  for (let i = 0; i < queue.length; i++) {
    const [n] = queue[i]!;
    for (const { nb, d } of g.out.get(n)!)
      if ((d.relation === "method" || d.relation === "contains") && !seen.has(nb)) {
        seen.add(nb);
        queue.push([nb, 0]);
      }
  }
  const hits: {
    id: string;
    rel: string;
    file?: string;
    loc?: string | null;
  }[] = [];
  for (let i = 0; i < queue.length; i++) {
    const [n, d] = queue[i]!;
    if (d >= depth) continue;
    for (const { nb, d: e } of g.inn.get(n)!) {
      if (!rels.has(e.relation) || seen.has(nb)) continue;
      seen.add(nb);
      hits.push({
        id: nb,
        rel: e.relation,
        file: e.source_file,
        loc: e.source_location,
      });
      queue.push([nb, d + 1]);
    }
  }
  const lines = [`Affected nodes for ${label(g, seed)}`, `Relations: ${relations.join(", ")}`, `Depth: ${depth}`];
  for (const h of hits) {
    const n = g.nodes.get(h.id)!;
    const where = h.loc
      ? `${h.file || n.source_file || "-"}:${h.loc}`
      : n.source_location
        ? `${n.source_file || "-"}:${n.source_location}`
        : `${n.source_file || "-"}`;
    lines.push(`- ${label(g, h.id)} [${h.rel}] ${where}`);
  }
  if (!hits.length) lines.push("No affected nodes found.");
  return lines.join("\n");
}

/** Project root for a graph at <root>/graphify-out/graph.json (honours .graphify_root). */
export function graphRoot(graphPath: string): string {
  const dir = dirname(resolve(graphPath));
  const marker = join(dir, ".graphify_root");
  if (existsSync(marker)) {
    const r = readFileSync(marker, "utf8").replace(/^﻿/, "").trim();
    if (r) return isAbsolute(r) ? r : resolve(dirname(dir), r === "." ? "" : r).replace(/\/$/, "") || dirname(dir);
  }
  return dirname(dir);
}

export function getSection(g: Loaded, q: string, maxChars = 8000): string {
  if (!q) return "Provide a node label or id (accepted keys: label, node_id, id).";
  let r = resolveNode(g, q);
  if (!("error" in r) && !isSection(g.nodes.get(r.id)!)) {
    const sec = g.idx.filter((x) => isSection(g.nodes.get(x.id)!));
    const alt = sec.filter((x) => x.norm === stripDiacritics(q).toLowerCase() || x.id === q);
    if (alt.length === 1) r = { id: alt[0]!.id };
  }
  if ("error" in r) return r.error;
  const n = g.nodes.get(r.id)!;
  if (!isSection(n))
    return sanitize(`'${n.label}' is not a Markdown heading or page. get_section reads Markdown sections only.`);
  const root = graphRoot(g.path);
  const abs = resolve(root, n.source_file);
  if (relative(root, abs).startsWith(".."))
    return sanitize(`Refusing to read '${n.source_file}': it is outside the project.`);
  let text: string;
  try {
    text = readFileSync(abs, "utf8");
  } catch (e) {
    return sanitize(`Could not read ${n.source_file}: ${(e as Error).message}`);
  }
  const lines = text.split(/\r?\n/);
  let start: number;
  let end = lines.length;
  let moved = false;
  if (n.node_kind === "page") {
    start = 0;
    if (lines[0]?.trim() === "---") {
      const close = lines.findIndex((l, i) => i > 0 && (l.trim() === "---" || l.trim() === "..."));
      if (close > 0) start = close + 1;
    }
  } else {
    const heads: { i: number; level: number; title: string }[] = [];
    let fence = false;
    lines.forEach((l, i) => {
      if (/^\s*(```|~~~)/.test(l)) fence = !fence;
      const m = !fence && l.match(/^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/);
      if (m) heads.push({ i, level: m[1]!.length, title: m[2]!.trim() });
    });
    const recorded = Number(String(n.source_location ?? "L0").slice(1)) - 1;
    let h = heads.find((x) => x.i === recorded && x.title === n.label);
    if (!h) {
      const same = heads.filter((x) => x.title === n.label);
      if (same.length !== 1)
        return sanitize(
          `'${n.label}' is no longer at line ${recorded + 1} of ${n.source_file}. Run \`graphify update .\` to refresh the graph.`,
        );
      h = same[0]!;
      moved = true;
    }
    start = h.i;
    const next = heads.find((x) => x.i > h!.i && x.level <= h!.level);
    if (next) end = next.i;
  }
  while (end > start && !lines[end - 1]!.trim()) end--;
  let body = lines
    .slice(start, end)
    .join("\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
  if (!body.trim()) return sanitize(`${n.source_file} has no text for '${n.label}'.`);
  const truncated = body.length > maxChars;
  if (truncated) body = body.slice(0, maxChars);
  const head = [`Section: ${sanitize(n.label)}  [${n.source_file}:L${start + 1}-L${end}]`];
  if (moved) head.push("Note: The heading moved since indexing; run `graphify update .` to refresh the graph.");
  if (truncated) head.push(`Note: Truncated; read ${n.source_file} lines ${start + 1}-${end} for the rest.`);
  return `${head.join("\n")}\n\n${body}`;
}

export function surprisesText(g: Loaded): string {
  try {
    const s = surprisingConnections(toGraph(g), g.communities, 10);
    return s.length
      ? [
          "Surprising cross-community connections:",
          ...s.map((x) => `  ${x.source} <-> ${x.target} [${x.relation}]`),
        ].join("\n")
      : "No surprising connections found.";
  } catch (e) {
    return `Could not compute surprising connections: ${(e as Error).message}`;
  }
}

export function explain(g: Loaded, q: string, all = false): string {
  const r = resolveNode(g, q);
  if ("error" in r) return r.error;
  const n = g.nodes.get(r.id)!;
  const conns = [
    ...g.out.get(r.id)!.map((x) => ({ ...x, dir: "-->" })),
    ...g.inn.get(r.id)!.map((x) => ({ ...x, dir: "<--" })),
  ].sort((a, b) => degree(g, b.nb) - degree(g, a.nb));
  const shown = all ? conns : conns.slice(0, 20);
  const lines = [
    `Node: ${n.label}`,
    `  ID:        ${r.id}`,
    `  Source:    ${n.source_file || "-"} ${n.source_location ?? ""}`.trimEnd(),
    `  Type:      ${n.file_type}`,
    `  Community: ${n.community_name ?? n.community ?? "-"}`,
    `  Degree:    ${degree(g, r.id)}`,
    "",
    `Connections (${conns.length}${!all && conns.length > 20 ? `, showing 20; --all for every connection` : ""}):`,
    ...shown.map(
      (c) =>
        `  ${c.dir} ${label(g, c.nb)} [${c.d.relation}] [${confTag(c.d)}]${c.d.source_location ? ` ${c.d.source_file}:${c.d.source_location}` : ""}`,
    ),
  ];
  return lines.join("\n");
}
