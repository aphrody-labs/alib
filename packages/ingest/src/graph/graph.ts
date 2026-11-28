// Minimal NetworkX-compatible simple graph: insertion-ordered nodes, one attribute dict per
// node pair (shared by both directions when undirected), `add_edge` merges attributes.

export type Attrs = Record<string, unknown>;

export class Graph {
  nodes = new Map<string, Attrs>();
  adj = new Map<string, Map<string, Attrs>>();
  /** For directed graphs: predecessors. */
  pred = new Map<string, Map<string, Attrs>>();
  meta: Attrs = {};

  constructor(readonly directed = false) {}

  addNode(id: string, attrs: Attrs = {}): void {
    const cur = this.nodes.get(id);
    if (cur) Object.assign(cur, attrs);
    else {
      this.nodes.set(id, { ...attrs });
      this.adj.set(id, new Map());
      if (this.directed) this.pred.set(id, new Map());
    }
  }

  hasNode(id: string) {
    return this.nodes.has(id);
  }

  removeNode(id: string): void {
    for (const nb of this.adj.get(id)?.keys() ?? []) {
      this.adj.get(nb)?.delete(id);
      this.pred.get(nb)?.delete(id);
    }
    for (const nb of this.pred.get(id)?.keys() ?? []) this.adj.get(nb)?.delete(id);
    this.adj.delete(id);
    this.pred.delete(id);
    this.nodes.delete(id);
  }

  edge(u: string, v: string): Attrs | undefined {
    return this.adj.get(u)?.get(v);
  }

  hasEdge(u: string, v: string) {
    return !!this.adj.get(u)?.has(v);
  }

  /** nx semantics: merge into an existing edge's dict, else create. */
  addEdge(u: string, v: string, attrs: Attrs = {}): void {
    if (!this.nodes.has(u)) this.addNode(u);
    if (!this.nodes.has(v)) this.addNode(v);
    const cur = this.adj.get(u)!.get(v);
    if (cur) {
      Object.assign(cur, attrs);
      return;
    }
    const d = { ...attrs };
    this.adj.get(u)!.set(v, d);
    if (this.directed) this.pred.get(v)!.set(u, d);
    else this.adj.get(v)!.set(u, d);
  }

  removeEdge(u: string, v: string) {
    this.adj.get(u)?.delete(v);
    if (this.directed) this.pred.get(v)?.delete(u);
    else this.adj.get(v)?.delete(u);
  }

  neighbors(id: string): string[] {
    if (!this.directed) return [...(this.adj.get(id)?.keys() ?? [])];
    const out = new Set([...(this.adj.get(id)?.keys() ?? []), ...(this.pred.get(id)?.keys() ?? [])]);
    return [...out];
  }

  /** Undirected degree counts a self-loop twice, like NetworkX. */
  degree(id: string): number {
    const a = this.adj.get(id);
    if (!a) return 0;
    let d = a.size + (a.has(id) && !this.directed ? 1 : 0);
    if (this.directed) d += this.pred.get(id)?.size ?? 0;
    return d;
  }

  *edges(): Generator<[string, string, Attrs]> {
    const done = new Set<string>();
    for (const [u, nbrs] of this.adj) {
      for (const [v, d] of nbrs) {
        if (!this.directed && done.has(v)) continue;
        yield [u, v, d];
      }
      done.add(u);
    }
  }

  get nodeCount() {
    return this.nodes.size;
  }

  get edgeCount() {
    let n = 0;
    for (const _ of this.edges()) n++;
    return n;
  }

  subgraph(ids: Iterable<string>): Graph {
    const keep = new Set(ids);
    const g = new Graph(this.directed);
    for (const id of this.nodes.keys()) if (keep.has(id)) g.addNode(id, this.nodes.get(id));
    for (const [u, v, d] of this.edges())
      if (keep.has(u) && keep.has(v)) {
        g.adj.get(u)!.set(v, d);
        if (this.directed) g.pred.get(v)!.set(u, d);
        else g.adj.get(v)!.set(u, d);
      }
    return g;
  }
}
