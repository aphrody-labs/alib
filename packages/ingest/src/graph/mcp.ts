#!/usr/bin/env bun
// graphify-mcp: ./mcp/tools.ts served over stdio by the agentkit MCP layer (packages/core mcp).
//   graphify-mcp [graph.json] [--graph PATH]
import { resolve } from "node:path";
import { mcp } from "@aphrody/core";
import { readResource, resources, tools, type ToolContext } from "./mcp/tools.ts";
import { GRAPHIFY_VERSION } from "./types.ts";

/** The graphify MCP server over the graph `ctx` names. */
export const server = (ctx: ToolContext = {}) =>
  mcp.server({
    name: "graphify",
    version: GRAPHIFY_VERSION,
    tools: tools.map((t) => ({ ...t, run: (args) => t.run(args, ctx) })),
    resources: { list: resources, read: (uri) => readResource(uri, ctx) },
  });

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log(
      "usage: graphify-mcp [graph_path] [--graph PATH]\n\nServe a graphify knowledge graph over MCP (stdio).\n\npositional arguments:\n  graph_path    Path to graph.json (default: graphify-out/graph.json)",
    );
    process.exit(0);
  }
  let graph: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--graph") graph = argv[++i];
    else if (argv[i]?.startsWith("--graph=")) graph = argv[i]!.slice(8);
    else if (argv[i] === "--transport") {
      if (argv[++i] !== "stdio") {
        console.error("graphify-mcp: only --transport stdio is supported");
        process.exit(2);
      }
    } else if (!argv[i]!.startsWith("-")) graph = argv[i];
  }
  await mcp.serveStdio(server({ graphPath: graph ? resolve(graph) : undefined }));
}
