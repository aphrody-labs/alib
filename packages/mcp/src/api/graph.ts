// graphify code graphs (packages/ingest/src/graph): build graphify-out/graph.json for a repo, then query it the way graphify's MCP tools do. Every query takes `project` (a directory with graphify-out/graph.json) or `graph` (a graph.json path); the default is the current directory.
import { join, resolve } from "node:path";

const GRAPH = join(import.meta.dir, "../../../ingest/src/graph");
const lib = async () => {
  const [pipeline, tools] = await Promise.all([import(`${GRAPH}/pipeline.ts`), import(`${GRAPH}/mcp/tools.ts`)]);
  return { pipeline, tools };
};

type Where = { project?: string; graph?: string };
const ctx = (w: Where = {}) => ({
  graphPath: w.graph ? resolve(w.graph) : join(resolve(w.project ?? "."), "graphify-out", "graph.json"),
});
const call = async (name: string, args: Record<string, unknown>, w?: Where): Promise<string> =>
  (await lib()).tools.callTool(name, args, ctx(w));

/** Build or incrementally update a repo's code graph (graphify update): returns node/edge/community counts. */
export async function build(
  project = ".",
  opts: { force?: boolean; noCluster?: boolean } = {},
): Promise<{
  nodes: number;
  edges: number;
  communities: number;
  written: boolean;
  cached: number;
  extracted: number;
  ms: number;
}> {
  const r = await (await lib()).pipeline.update(project, opts);
  return {
    nodes: r.nodes,
    edges: r.edges,
    communities: r.communities,
    written: r.written,
    cached: r.stats.cached,
    extracted: r.stats.extracted,
    ms: Math.round(r.stats.ms),
  };
}

/** Keyword/BFS search of the graph for a question; returns NODE/EDGE text context (graphify query_graph). */
export const query = (
  question: string,
  opts: Where & {
    mode?: "bfs" | "dfs";
    depth?: number;
    token_budget?: number;
    context_filter?: string[];
    seeds?: string[];
  } = {},
) => call("query_graph", { question, ...opts }, opts);
/** Full details of one node by label, id or path::symbol (graphify get_node). */
export const node = (label: string, w?: Where) => call("get_node", { label }, w);
/** Direct neighbors of a node with relation and confidence, optionally filtered by relation (graphify get_neighbors). */
export const neighbors = (label: string, opts: Where & { relation_filter?: string; token_budget?: number } = {}) =>
  call("get_neighbors", { label, ...opts }, opts);
/** Nodes impacted by changing a node: callers, importers, subclasses (graphify affected). */
export const affected = (target: string, opts: Where & { depth?: number; relations?: string[] } = {}) =>
  call("affected", { target, ...opts }, opts);
/** Shortest path between two nodes, with the weakest hop's confidence (graphify shortest_path). */
export const path = (source: string, target: string, opts: Where & { max_hops?: number; undirected?: boolean } = {}) =>
  call("shortest_path", { source, target, ...opts }, opts);
/** Members of one community by id (graphify get_community). */
export const community = (community_id: number, w?: Where) => call("get_community", { community_id }, w);
/** The most connected nodes, the codebase's core abstractions (graphify god_nodes). */
export const godNodes = (top_n = 10, w?: Where) => call("god_nodes", { top_n }, w);
/** Node, edge and community counts with the confidence breakdown (graphify graph_stats). */
export const stats = (w?: Where) => call("graph_stats", {}, w);
/** Text of a Markdown section or page node, read from its source file (graphify get_section). */
export const section = (label: string, opts: Where & { max_chars?: number } = {}) =>
  call("get_section", { label, ...opts }, opts);
/** Run any graphify MCP tool by name with its own arguments (query_graph, list_prs, get_pr_impact, …). */
export const tool = (name: string, args: Record<string, unknown> = {}, w?: Where) => call(name, args, w);
