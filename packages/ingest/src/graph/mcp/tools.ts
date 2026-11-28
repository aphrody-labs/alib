// graphify's MCP tools as a mountable library: `tools` is an array of {name, description,
// inputSchema, run}. `run(args)` returns the tool's text; a host MCP server wraps it as TextContent.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { settings } from "../config.ts";
import { outDirFor } from "../pipeline.ts";
import * as q from "../query.ts";

export interface ToolContext {
  /** Default graph.json (else $GRAPHIFY_GRAPH, else ./graphify-out/graph.json). */
  graphPath?: string;
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
  run(args: Record<string, unknown>, ctx?: ToolContext): string | Promise<string>;
}

const PROJECT_PATH = {
  type: "string",
  description:
    "Absolute path to a project directory containing graphify-out/graph.json. Optional — defaults to the graph this server was started with.",
};

export function defaultGraphPath(ctx?: ToolContext): string {
  return ctx?.graphPath ?? settings().graph ?? join(outDirFor(process.cwd()), "graph.json");
}

function graphFor(args: Record<string, unknown>, ctx?: ToolContext): q.Loaded {
  const p =
    typeof args.project_path === "string" && args.project_path
      ? join(outDirFor(resolve(args.project_path)), "graph.json")
      : defaultGraphPath(ctx);
  return q.loadGraph(p);
}

const str = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
const int = (v: unknown, d: number) => (v === undefined || v === null || v === "" ? d : Math.trunc(Number(v)));
const strList = (v: unknown): string[] | null | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string") return [v];
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null;
};

const defs: Tool[] = [];
const def = (t: Tool) =>
  defs.push({
    ...t,
    inputSchema: {
      ...t.inputSchema,
      properties: { ...t.inputSchema.properties, project_path: PROJECT_PATH },
    },
  });

def({
  name: "query_graph",
  description: "Search the knowledge graph using BFS or DFS. Returns relevant nodes and edges as text context.",
  inputSchema: {
    type: "object",
    properties: {
      question: {
        type: "string",
        description: "Natural language question or keyword search",
      },
      mode: {
        type: "string",
        enum: ["bfs", "dfs"],
        default: "bfs",
        description: "bfs=broad context, dfs=trace a specific path",
      },
      depth: {
        type: "integer",
        default: 3,
        description: "Traversal depth (1-6)",
      },
      token_budget: {
        type: "integer",
        default: 2000,
        description: "Max output tokens",
      },
      context_filter: {
        type: "array",
        items: { type: "string" },
        description: "Optional explicit edge-context filter, e.g. ['call', 'field']",
      },
      demote_docs: {
        type: "boolean",
        default: true,
        description:
          "Rank source code above docs/config (default). Set false for a docs-first corpus so documents are not soft-demoted.",
      },
      seeds: {
        type: "array",
        items: { type: "string" },
        description:
          "Optional explicit start nodes (node id, unique label, or file path), like `graphify query --seed`. Skips keyword matching; a value that does not resolve to exactly one node is reported, never guessed.",
      },
    },
    required: ["question"],
  },
  run(a, ctx) {
    const seeds = strList(a.seeds);
    if (seeds === null || seeds?.some((s) => !s))
      return "error: seeds must be a list of non-empty strings (node id, label or file path)";
    const demote =
      typeof a.demote_docs === "string"
        ? !["false", "0", "no"].includes(a.demote_docs.toLowerCase())
        : a.demote_docs !== false;
    return q.queryGraph(graphFor(a, ctx), str(a.question), {
      mode: a.mode === "dfs" ? "dfs" : "bfs",
      depth: int(a.depth, 3) || 3,
      budget: int(a.token_budget, 2000),
      contextFilter: strList(a.context_filter) ?? undefined,
      seeds: seeds ?? undefined,
      demoteDocs: demote,
    });
  },
});

def({
  name: "affected",
  description:
    "Reverse traversal: list the nodes that would be impacted by changing a node (callers, importers, referencing files). Like `graphify affected`.",
  inputSchema: {
    type: "object",
    properties: {
      target: {
        type: "string",
        description: "Node id, unique label, or file path",
      },
      depth: {
        type: "integer",
        default: 2,
        description: "Reverse traversal depth",
      },
      relations: {
        type: "array",
        items: { type: "string" },
        description: "Optional relation filter; defaults to the same set as the CLI",
      },
    },
    required: ["target"],
  },
  run(a, ctx) {
    if (a.depth !== undefined && !Number.isInteger(Number(a.depth))) return "error: depth must be an integer";
    const rels = strList(a.relations);
    if (rels === null) return "error: relations must be a list of strings";
    const g = graphFor(a, ctx);
    return q.affected(g, str(a.target), int(a.depth, 2), rels ?? q.DEFAULT_AFFECTED_RELATIONS, q.graphRoot(g.path));
  },
});

def({
  name: "get_node",
  description: "Get full details for a specific node by label or ID.",
  inputSchema: {
    type: "object",
    properties: {
      label: { type: "string", description: "Node label or ID to look up" },
      node_id: { type: "string", description: "Alias for label (node id)" },
    },
  },
  run: (a, ctx) => q.getNode(graphFor(a, ctx), str(a.label || a.node_id || a.id)),
});

def({
  name: "get_section",
  description:
    "Return the text of a Markdown section (a heading node, with its subsections) or a whole Markdown page, read from the source file. Use it instead of opening the .md file after query_graph or get_node lands on a heading.",
  inputSchema: {
    type: "object",
    properties: {
      label: {
        type: "string",
        description: "Heading label, node ID, or 'path/file.md::Heading' when several files share the heading",
      },
      node_id: { type: "string", description: "Alias for label (node id)" },
      max_chars: {
        type: "integer",
        default: 8000,
        description: "Cap on returned characters",
      },
    },
  },
  run: (a, ctx) =>
    q.getSection(graphFor(a, ctx), str(a.label || a.node_id || a.id), Math.max(1, int(a.max_chars, 8000) || 8000)),
});

def({
  name: "get_neighbors",
  description: "Get all direct neighbors of a node with edge details.",
  inputSchema: {
    type: "object",
    properties: {
      label: { type: "string" },
      node_id: { type: "string", description: "Alias for label (node id)" },
      relation_filter: {
        type: "string",
        description: "Optional: filter by relation type",
      },
      token_budget: {
        type: "integer",
        default: 2000,
        description: "Max output tokens",
      },
    },
  },
  run: (a, ctx) =>
    q.getNeighbors(
      graphFor(a, ctx),
      str(a.label || a.node_id || a.id),
      str(a.relation_filter),
      int(a.token_budget, 2000),
    ),
});

def({
  name: "get_community",
  description: "Get all nodes in a community by community ID.",
  inputSchema: {
    type: "object",
    properties: {
      community_id: {
        type: "integer",
        description: "Community ID (0-indexed by size)",
      },
      token_budget: {
        type: "integer",
        default: 2000,
        description: "Max output tokens",
      },
    },
    required: ["community_id"],
  },
  run: (a, ctx) => q.getCommunity(graphFor(a, ctx), int(a.community_id, 0), int(a.token_budget, 2000)),
});

def({
  name: "god_nodes",
  description: "Return the most connected nodes - the core abstractions of the knowledge graph.",
  inputSchema: {
    type: "object",
    properties: {
      top_n: { type: "integer", default: 10 },
      exclude_hubs_percentile: {
        type: "number",
        description:
          "Suppress nodes whose degree exceeds this percentile (0-100) of the degree distribution, matching cluster()'s hub exclusion",
      },
    },
  },
  run: (a, ctx) =>
    q.godNodesText(
      graphFor(a, ctx),
      int(a.top_n, 10),
      a.exclude_hubs_percentile === undefined ? undefined : Number(a.exclude_hubs_percentile),
    ),
});

def({
  name: "graph_stats",
  description: "Return summary statistics: node count, edge count, communities, confidence breakdown.",
  inputSchema: { type: "object", properties: {} },
  run: (a, ctx) => q.graphStats(graphFor(a, ctx)),
});

def({
  name: "shortest_path",
  description:
    "Find the shortest path between two concepts in the knowledge graph. Follows stored edge direction by default; set undirected=true to ignore it. Ends with the path's confidence, which is that of its weakest hop.",
  inputSchema: {
    type: "object",
    properties: {
      source: {
        type: "string",
        description: "Source concept label or keyword",
      },
      target: {
        type: "string",
        description: "Target concept label or keyword",
      },
      max_hops: {
        type: "integer",
        default: 8,
        description: "Maximum hops to consider",
      },
      undirected: {
        type: "boolean",
        default: false,
        description: "Ignore stored edge direction when searching",
      },
    },
    required: ["source", "target"],
  },
  run: (a, ctx) =>
    q.shortestPath(
      graphFor(a, ctx),
      str(a.source),
      str(a.target),
      int(a.max_hops, 8),
      a.undirected === true || a.undirected === "true",
    ),
});

async function gh(args: string[]): Promise<string> {
  const p = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(err.trim() || `gh exited ${code}`);
  return out;
}

/** Communities and node count a set of changed files touches. */
function prImpact(g: q.Loaded, files: string[]) {
  const set = new Set(files);
  const touched = g.data.nodes.filter((n) => set.has(String(n.source_file)));
  const comms = [...new Set(touched.map((n) => n.community).filter((c): c is number => typeof c === "number"))].sort(
    (a, b) => a - b,
  );
  return { nodes: touched.length, comms };
}

const ciState = (rollup: { conclusion?: string; state?: string; status?: string }[] = []) => {
  const states = rollup.map((r) => (r.conclusion || r.state || r.status || "").toUpperCase());
  if (!states.length) return "none";
  if (states.some((s) => ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT"].includes(s))) return "failing";
  if (states.some((s) => ["PENDING", "IN_PROGRESS", "QUEUED", "EXPECTED"].includes(s))) return "pending";
  return "passing";
};

def({
  name: "list_prs",
  description:
    "List open GitHub PRs with CI status, review state, and graph impact (which communities each PR touches, blast radius). Use this before starting work to check if a PR already covers the area you're about to change.",
  inputSchema: {
    type: "object",
    properties: {
      base: {
        type: "string",
        description: "Base branch to filter PRs by (auto-detected if omitted)",
      },
      repo: {
        type: "string",
        description: "GitHub repo (owner/repo). Defaults to current repo.",
      },
    },
  },
  async run(a, ctx) {
    const g = graphFor(a, ctx);
    const repo = a.repo ? ["--repo", str(a.repo)] : [];
    const prs = JSON.parse(
      await gh([
        "pr",
        "list",
        "--state",
        "open",
        "--limit",
        "50",
        "--json",
        "number,title,baseRefName,headRefName,author,isDraft,reviewDecision,statusCheckRollup,updatedAt,files",
        ...(a.base ? ["--base", str(a.base)] : []),
        ...repo,
      ]),
    ) as any[];
    if (!prs.length) return `No open PRs${a.base ? ` targeting ${a.base}` : ""}.`;
    return prs
      .map((p) => {
        const { nodes, comms } = prImpact(
          g,
          (p.files ?? []).map((f: { path: string }) => f.path),
        );
        return `PR #${p.number} ${p.isDraft ? "[draft] " : ""}${p.title}\n  base=${p.baseRefName} head=${p.headRefName} author=${p.author?.login ?? "?"} CI=${ciState(p.statusCheckRollup)} review=${p.reviewDecision || "none"}\n  graph impact: ${nodes} nodes across ${comms.length} communities ${JSON.stringify(comms)}`;
      })
      .join("\n\n");
  },
});

def({
  name: "get_pr_impact",
  description:
    "Get detailed graph impact for a specific PR: which files it changes, which knowledge-graph communities are affected, and how many nodes are touched. Use this to assess merge risk or check for overlap with your current work.",
  inputSchema: {
    type: "object",
    properties: {
      pr_number: { type: "integer", description: "PR number to analyse" },
      repo: {
        type: "string",
        description: "GitHub repo (owner/repo). Defaults to current repo.",
      },
    },
    required: ["pr_number"],
  },
  async run(a, ctx) {
    const n = int(a.pr_number, 0);
    const repo = a.repo ? ["--repo", str(a.repo)] : [];
    let pr: any;
    try {
      pr = JSON.parse(
        await gh([
          "pr",
          "view",
          String(n),
          "--json",
          "title,headRefName,baseRefName,author,isDraft,reviewDecision,statusCheckRollup,updatedAt,files",
          ...repo,
        ]),
      );
    } catch {
      return `PR #${n} not found or gh not authenticated.`;
    }
    const files: string[] = (pr.files ?? []).map((f: { path: string }) => f.path);
    if (!files.length) return `PR #${n}: no changed files found (may require gh auth).`;
    const { nodes, comms } = prImpact(graphFor(a, ctx), files);
    return [
      `PR #${n}: ${pr.title}`,
      `CI: ${ciState(pr.statusCheckRollup)}  Review: ${pr.reviewDecision || "none"}`,
      `Base: ${pr.baseRefName}  Author: ${pr.author?.login ?? "?"}`,
      "",
      `Graph impact: ${nodes} nodes across ${comms.length} communities`,
      `Communities touched: [${comms.join(", ")}]`,
      `Files changed (${files.length}):`,
      ...files.slice(0, 20).map((f) => `  ${f}`),
      ...(files.length > 20 ? [`  … and ${files.length - 20} more`] : []),
    ].join("\n");
  },
});

/** The MCP tools graphify-mcp exposes, ready to mount in another server. */
export const tools: Tool[] = defs;

/** Look a tool up by name and run it; unknown tools and exceptions come back as text like graphify. */
export async function callTool(name: string, args: Record<string, unknown> = {}, ctx?: ToolContext): Promise<string> {
  const t = tools.find((x) => x.name === name);
  if (!t) return `Unknown tool: ${name}`;
  try {
    return await t.run(args, ctx);
  } catch (e) {
    return `Error executing ${name}: ${(e as Error).message}`;
  }
}

/** MCP resources (graphify://report, stats, god-nodes, surprises, audit). */
export const resources = [
  {
    uri: "graphify://report",
    name: "Graph Report",
    description: "Full GRAPH_REPORT.md",
    mimeType: "text/markdown",
  },
  {
    uri: "graphify://stats",
    name: "Graph Stats",
    description: "Node/edge/community counts and confidence breakdown",
    mimeType: "text/plain",
  },
  {
    uri: "graphify://god-nodes",
    name: "God Nodes",
    description: "Top 10 most-connected nodes",
    mimeType: "text/plain",
  },
  {
    uri: "graphify://surprises",
    name: "Surprising Connections",
    description: "Cross-community surprising connections",
    mimeType: "text/plain",
  },
  {
    uri: "graphify://audit",
    name: "Confidence Audit",
    description: "EXTRACTED/INFERRED/AMBIGUOUS edge breakdown",
    mimeType: "text/plain",
  },
];

export function readResource(uri: string, ctx?: ToolContext): string {
  const path = defaultGraphPath(ctx);
  if (uri === "graphify://report") {
    const r = join(dirname(path), "GRAPH_REPORT.md");
    return existsSync(r) ? readFileSync(r, "utf8") : "GRAPH_REPORT.md not found. Run graphify extract first.";
  }
  const g = q.loadGraph(path);
  if (uri === "graphify://stats") return q.graphStats(g);
  if (uri === "graphify://god-nodes") return q.godNodesText(g, 10);
  if (uri === "graphify://surprises") return q.surprisesText(g);
  if (uri === "graphify://audit") {
    const total = g.data.links.length || 1;
    const lines = [`Total edges: ${g.data.links.length}\n`];
    for (const c of ["EXTRACTED", "INFERRED", "AMBIGUOUS"]) {
      const n = g.data.links.filter((l) => (l.confidence ?? "EXTRACTED") === c).length;
      lines.push(`${c}: ${n} (${Math.round((n / total) * 1000) / 10}%)\n`);
    }
    return lines.join("");
  }
  throw new Error(`Unknown resource: ${uri}`);
}
