// Community detection (graphify/cluster.py): deterministic Louvain (graphify falls back to
// networkx Louvain when graspologic is absent), oversized/low-cohesion splitting, size-ordered ids,
// hub labels, member signatures, and a topology-keyed partition cache.
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { settings } from "./config.ts";
import { Graph } from "./graph.ts";

export type Communities = Map<number, string[]>;

const MAX_COMMUNITY_FRACTION = 0.25;
const MIN_SPLIT_SIZE = 10;
const COHESION_SPLIT_THRESHOLD = 0.05;
const COHESION_SPLIT_MIN_SIZE = 50;
const CACHE_NAME = ".graphify_partition_cache.json";

/** Mulberry32: tiny seeded PRNG so node visiting order is shuffled reproducibly (networkx seeds with 42). */
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface WG {
  n: number;
  adj: Map<number, number>[];
  selfW: number[];
  deg: number[];
  m2: number;
}

function louvainLevel(g: WG, resolution: number, rand: () => number): { comm: number[]; improved: boolean } {
  const comm = Array.from({ length: g.n }, (_, i) => i);
  const tot = g.deg.slice();
  const order = Array.from({ length: g.n }, (_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  let improved = false;
  let moved = true;
  let passes = 0;
  while (moved && passes++ < 100) {
    moved = false;
    for (const u of order) {
      const cu = comm[u]!;
      const ku = g.deg[u]!;
      const links = new Map<number, number>();
      for (const [v, w] of g.adj[u]!) if (v !== u) links.set(comm[v]!, (links.get(comm[v]!) ?? 0) + w);
      tot[cu]! -= ku;
      const removeCost = -(links.get(cu) ?? 0) + (resolution * tot[cu]! * ku) / g.m2;
      let best = cu;
      let bestGain = 0;
      for (const [c, w] of links) {
        const gain = removeCost + w - (resolution * tot[c]! * ku) / g.m2;
        if (gain > bestGain + 1e-12 || (Math.abs(gain - bestGain) <= 1e-12 && gain > 0 && c < best)) {
          bestGain = gain;
          best = c;
        }
      }
      tot[best]! += ku;
      if (best !== cu) {
        comm[u] = best;
        moved = true;
        improved = true;
      }
    }
  }
  return { comm, improved };
}

function modularity(g: WG, comm: number[], resolution: number): number {
  const inW = new Map<number, number>();
  const tot = new Map<number, number>();
  for (let u = 0; u < g.n; u++) {
    const c = comm[u]!;
    tot.set(c, (tot.get(c) ?? 0) + g.deg[u]!);
    for (const [v, w] of g.adj[u]!) if (comm[v] === c) inW.set(c, (inW.get(c) ?? 0) + (u === v ? 2 * w : w));
  }
  let q = 0;
  for (const [c, t] of tot) q += (inW.get(c) ?? 0) / g.m2 - resolution * (t / g.m2) ** 2;
  return q;
}

/** Louvain on an undirected weighted graph; returns node → community (contiguous ids). */
export function louvain(G: Graph, resolution = 1.0, seed = 42, threshold = 1e-4): Map<string, number> {
  const ids = [...G.nodes.keys()].sort();
  const index = new Map(ids.map((id, i) => [id, i]));
  let g: WG = {
    n: ids.length,
    adj: ids.map(() => new Map()),
    selfW: ids.map(() => 0),
    deg: ids.map(() => 0),
    m2: 0,
  };
  const rows = [...G.edges()].map(([u, v, d]) => {
    const [a, b] = u < v ? [u, v] : [v, u];
    return { a, b, w: Number(d.weight ?? 1) || 1 };
  });
  rows.sort((x, y) => (x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : x.b > y.b ? 1 : 0));
  for (const { a, b, w } of rows) {
    const i = index.get(a)!;
    const j = index.get(b)!;
    g.adj[i]!.set(j, (g.adj[i]!.get(j) ?? 0) + w);
    if (i !== j) g.adj[j]!.set(i, (g.adj[j]!.get(i) ?? 0) + w);
    g.deg[i]! += w;
    g.deg[j]! += w;
    g.m2 += 2 * w;
  }
  let membership = ids.map((_, i) => i);
  if (g.m2 === 0) return new Map(ids.map((id, i) => [id, i]));
  const rand = rng(seed);
  let q = modularity(g, membership, resolution);
  for (let level = 0; level < 10; level++) {
    const { comm, improved } = louvainLevel(g, resolution, rand);
    if (!improved) break;
    const remap = new Map<number, number>();
    for (const c of comm) if (!remap.has(c)) remap.set(c, remap.size);
    const next = comm.map((c) => remap.get(c)!);
    const newMembership = membership.map((m) => next[m]!);
    // aggregate
    const n2 = remap.size;
    const agg: WG = {
      n: n2,
      adj: Array.from({ length: n2 }, () => new Map()),
      selfW: new Array(n2).fill(0),
      deg: new Array(n2).fill(0),
      m2: g.m2,
    };
    for (let u = 0; u < g.n; u++) {
      const cu = next[u]!;
      agg.deg[cu]! += g.deg[u]!;
      for (const [v, w] of g.adj[u]!) {
        const cv = next[v]!;
        if (u > v) continue;
        agg.adj[cu]!.set(cv, (agg.adj[cu]!.get(cv) ?? 0) + w);
        if (cu !== cv) agg.adj[cv]!.set(cu, (agg.adj[cv]!.get(cu) ?? 0) + w);
      }
    }
    const nq = modularity(
      agg,
      Array.from({ length: n2 }, (_, i) => i),
      resolution,
    );
    membership = newMembership;
    g = agg;
    if (nq - q <= threshold) break;
    q = nq;
  }
  return new Map(ids.map((id, i) => [id, membership[i]!]));
}

export function cohesionScore(G: Graph, members: string[]): number {
  const n = members.length;
  if (n <= 1) return 1.0;
  const set = new Set(members);
  let actual = 0;
  for (const u of members) for (const v of G.adj.get(u)?.keys() ?? []) if (u < v && set.has(v)) actual++;
  if (G.directed)
    for (const u of members)
      for (const v of G.pred.get(u)?.keys() ?? []) if (u < v && set.has(v) && !G.hasEdge(u, v)) actual++;
  const possible = (n * (n - 1)) / 2;
  return Math.min(1.0, actual / possible);
}

export const scoreAll = (G: Graph, c: Communities) => new Map([...c].map(([cid, m]) => [cid, cohesionScore(G, m)]));

function splitCommunity(G: Graph, members: string[]): string[][] {
  const sub = G.subgraph(members);
  if (sub.edgeCount === 0) return [...members].sort().map((m) => [m]);
  const part = louvain(sub);
  const groups = new Map<number, string[]>();
  for (const [n, c] of part) {
    let g = groups.get(c);
    if (!g) groups.set(c, (g = []));
    g.push(n);
  }
  if (groups.size <= 1) return [[...members].sort()];
  return [...groups.values()].map((g) => g.sort());
}

function topologyHash(G: Graph, resolution: number, ambiguousScale: number): string {
  const h = new Bun.CryptoHasher("sha256");
  h.update(`topology-bun-v1\0${resolution}\0${ambiguousScale}\0${G.nodeCount}\0${G.edgeCount}\0`);
  for (const id of [...G.nodes.keys()].sort()) h.update(`n\0${id}\0`);
  const rows = [...G.edges()].map(([u, v, d]) => {
    const [a, b] = u < v ? [u, v] : [v, u];
    return `e\0${a}\x01${b}\x01${Number(d.weight ?? 1)}\x01${d.confidence ?? ""}`;
  });
  rows.sort();
  for (const r of rows) h.update(r);
  return `bun1:${h.digest("hex")}`;
}

export interface ClusterOptions {
  resolution?: number;
  ambiguousScale?: number;
  excludeHubsPercentile?: number;
  cacheDir?: string;
}

export function cluster(Gin: Graph, opts: ClusterOptions = {}): Communities {
  const resolution = opts.resolution ?? 1.0;
  let ambiguousScale = opts.ambiguousScale ?? 0.5;
  const env = settings().ambiguousScale;
  if (env !== undefined && Number.isFinite(Number(env))) ambiguousScale = Number(env);
  if (Gin.nodeCount === 0) return new Map();
  const G = Gin;
  if (G.edgeCount === 0) return new Map([...G.nodes.keys()].sort().map((n, i) => [i, [n]]));
  let cachePath: string | undefined;
  let topo: string | undefined;
  if (opts.cacheDir) {
    cachePath = join(opts.cacheDir, CACHE_NAME);
    topo = topologyHash(G, resolution, ambiguousScale);
    try {
      if (existsSync(cachePath)) {
        const raw = JSON.parse(readFileSync(cachePath, "utf8"));
        if (raw?.topology_hash === topo && raw.communities)
          return new Map(Object.entries(raw.communities as Record<string, string[]>).map(([k, v]) => [Number(k), v]));
      }
    } catch {}
  }
  // Effective graph for partitioning: AMBIGUOUS edges scaled, directed folded to undirected.
  const W = new Graph(false);
  for (const id of G.nodes.keys()) W.addNode(id);
  for (const [u, v, d] of G.edges()) {
    let w = Number(d.weight ?? 1);
    if (!Number.isFinite(w)) w = 1;
    if (d.confidence === "AMBIGUOUS") w *= ambiguousScale;
    if (w <= 0) continue;
    const cur = W.edge(u, v);
    if (cur) cur.weight = Number(cur.weight) + w;
    else W.addEdge(u, v, { weight: w, confidence: d.confidence });
  }
  let hubs = new Set<string>();
  if (opts.excludeHubsPercentile !== undefined) {
    const degs = [...W.nodes.keys()].map((n) => W.degree(n)).sort((a, b) => a - b);
    const idx = Math.max(0, Math.floor((degs.length * opts.excludeHubsPercentile) / 100) - 1);
    const thr = degs[idx]!;
    hubs = new Set([...W.nodes.keys()].filter((n) => W.degree(n) > thr));
  }
  const isolates = [...W.nodes.keys()].filter((n) => W.degree(n) === 0 && !hubs.has(n));
  let connected = [...W.nodes.keys()].filter((n) => W.degree(n) > 0 && !hubs.has(n));
  let stranded: string[] = [];
  if (hubs.size) {
    stranded = connected.filter((n) => {
      const nbs = W.neighbors(n).filter((x) => x !== n);
      return nbs.length && nbs.every((x) => hubs.has(x));
    });
    const s = new Set(stranded);
    connected = connected.filter((n) => !s.has(n));
  }
  const raw = new Map<number, string[]>();
  if (connected.length) {
    for (const [n, c] of louvain(W.subgraph(connected), resolution)) {
      let g = raw.get(c);
      if (!g) raw.set(c, (g = []));
      g.push(n);
    }
  }
  let next = Math.max(-1, ...raw.keys()) + 1;
  for (const n of isolates) raw.set(next++, [n]);
  if (hubs.size) {
    const nc = new Map<string, number>();
    for (const [c, ms] of raw) for (const m of ms) nc.set(m, c);
    const vote = (n: string) => {
      const votes = new Map<number, number>();
      for (const nb of W.neighbors(n))
        if (nb !== n && nc.has(nb)) votes.set(nc.get(nb)!, (votes.get(nc.get(nb)!) ?? 0) + 1);
      let best: number | undefined;
      for (const [c, k] of votes)
        if (best === undefined || k > votes.get(best)! || (k === votes.get(best)! && c < best)) best = c;
      return best;
    };
    for (const h of [...hubs].sort()) {
      const b = vote(h);
      if (b === undefined) {
        raw.set(next, [h]);
        nc.set(h, next++);
      } else {
        raw.get(b)!.push(h);
        nc.set(h, b);
      }
    }
    for (const s of [...stranded].sort()) {
      const b = vote(s)!;
      raw.get(b)!.push(s);
      nc.set(s, b);
    }
  }
  const maxSize = Math.max(MIN_SPLIT_SIZE, Math.floor(G.nodeCount * MAX_COMMUNITY_FRACTION));
  let finals: string[][] = [];
  for (const ms of raw.values()) finals.push(...(ms.length > maxSize ? splitCommunity(W, ms) : [ms]));
  const second: string[][] = [];
  for (const ms of finals) {
    if (ms.length >= COHESION_SPLIT_MIN_SIZE && cohesionScore(W, ms) < COHESION_SPLIT_THRESHOLD) {
      const s = splitCommunity(W, ms);
      second.push(...(s.length > 1 ? s : [ms]));
    } else second.push(ms);
  }
  finals = second.map((ms) => [...ms].sort());
  finals.sort((a, b) => b.length - a.length || cmpLists(a, b));
  const result: Communities = new Map(finals.map((ms, i) => [i, ms]));
  if (cachePath && topo) {
    try {
      const tmp = `${cachePath}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify({
          version: 1,
          topology_hash: topo,
          communities: Object.fromEntries(result),
        }),
      );
      renameSync(tmp, cachePath);
    } catch {}
  }
  return result;
}

function cmpLists(a: string[], b: string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return a.length - b.length;
}

/** Hub labels: each community named after its highest-degree member (ties by id), `()` stripped. */
export function labelCommunitiesByHub(G: Graph, communities: Communities): Map<number, string> {
  const out = new Map<number, string>();
  for (const [cid, ms] of communities) {
    const present = ms.filter((m) => G.nodes.has(m));
    if (!present.length) {
      out.set(cid, `Community ${cid}`);
      continue;
    }
    let hub = present[0]!;
    for (const m of present) {
      const dm = G.degree(m);
      const dh = G.degree(hub);
      if (dm > dh || (dm === dh && m < hub)) hub = m;
    }
    let name = String(G.nodes.get(hub)!.label ?? hub).trim();
    if (name.endsWith("()")) name = name.slice(0, -2);
    out.set(cid, name || `Community ${cid}`);
  }
  return out;
}

/** `{cid: sha256(sorted member ids each + "\0")[:16]}` (graphify `community_member_sigs`). */
export function communityMemberSigs(communities: Communities): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [cid, ms] of communities) {
    const h = new Bun.CryptoHasher("sha256");
    for (const id of [...ms].map(String).sort()) h.update(id).update("\0");
    out[String(cid)] = h.digest("hex").slice(0, 16);
  }
  return out;
}

/** Greedy max-overlap remap of new community ids onto a previous assignment (stable ids across runs). */
export function remapToPrevious(communities: Communities, previous: Map<string, number>): Communities {
  if (!previous.size) return communities;
  const overlaps: { cid: number; old: number; n: number }[] = [];
  for (const [cid, ms] of communities) {
    const counts = new Map<number, number>();
    for (const m of ms) {
      const o = previous.get(m);
      if (o !== undefined) counts.set(o, (counts.get(o) ?? 0) + 1);
    }
    for (const [old, n] of counts) overlaps.push({ cid, old, n });
  }
  overlaps.sort((a, b) => b.n - a.n || a.cid - b.cid || a.old - b.old);
  const assigned = new Map<number, number>();
  const used = new Set<number>();
  for (const o of overlaps) {
    if (assigned.has(o.cid) || used.has(o.old)) continue;
    assigned.set(o.cid, o.old);
    used.add(o.old);
  }
  let next = Math.max(-1, ...used, ...previous.values()) + 1;
  const rest = [...communities.keys()].filter((c) => !assigned.has(c));
  rest.sort(
    (a, b) =>
      communities.get(b)!.length - communities.get(a)!.length || cmpLists(communities.get(a)!, communities.get(b)!),
  );
  for (const c of rest) assigned.set(c, next++);
  const out: Communities = new Map();
  for (const [cid, ms] of communities) out.set(assigned.get(cid)!, ms);
  return new Map([...out].sort((a, b) => a[0] - b[0]));
}

export function nodeCommunityMap(c: Communities): Map<string, number> {
  const m = new Map<string, number>();
  for (const [cid, ms] of c) for (const n of ms) m.set(n, cid);
  return m;
}
