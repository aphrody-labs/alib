import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { server } from "../../src/graph/mcp.ts";
import { callTool, tools } from "../../src/graph/mcp/tools.ts";
import { update } from "../../src/graph/pipeline.ts";

let tmp: string;
let graphPath: string;
beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "graph-q-"));
  cpSync(join(import.meta.dir, "fixtures", "ts"), join(tmp, "ts"), {
    recursive: true,
  });
  cpSync(join(import.meta.dir, "fixtures", "md"), join(tmp, "ts", "docs"), {
    recursive: true,
  });
  await update(join(tmp, "ts"), {});
  graphPath = join(tmp, "ts", "graphify-out", "graph.json");
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test("tools have graphify's names and schemas", () => {
  expect(tools.map((t) => t.name)).toEqual([
    "query_graph",
    "affected",
    "get_node",
    "get_section",
    "get_neighbors",
    "get_community",
    "god_nodes",
    "graph_stats",
    "shortest_path",
    "list_prs",
    "get_pr_impact",
  ]);
  for (const t of tools) {
    expect(t.inputSchema.type).toBe("object");
    expect(t.inputSchema.properties).toHaveProperty("project_path");
    expect(t.description.length).toBeGreaterThan(10);
  }
});

test("query, node, neighbors, path, affected, stats", async () => {
  const ctx = { graphPath };
  const q = await callTool("query_graph", { question: "makePath helper" }, ctx);
  expect(q).toContain("Traversal: BFS depth=3");
  expect(q).toContain("NODE makePath()");
  expect(await callTool("get_node", { label: "Circle" }, ctx)).toContain("ID: util_circle");
  expect(await callTool("get_neighbors", { label: "makePath" }, ctx)).toContain("--> helper() [calls]");
  expect(await callTool("shortest_path", { source: "run", target: "helper" }, ctx)).toContain("Shortest path (2 hops)");
  expect(await callTool("affected", { target: "helper" }, ctx)).toContain("- makePath() [calls]");
  expect(await callTool("graph_stats", {}, ctx)).toMatch(/^Nodes: \d+\nEdges: \d+/);
  expect(await callTool("get_section", { label: "Details" }, ctx)).toContain("## Details");
  expect(await callTool("get_node", { label: "nope_zzz" }, ctx)).toBe("No node matching 'nope_zzz' found.");
  expect(await callTool("nope", {}, ctx)).toBe("Unknown tool: nope");
});

test("stdio JSON-RPC: initialize, tools/list, tools/call", async () => {
  const handle = server({ graphPath });
  const init = (await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })) as any;
  expect(init.result.serverInfo.name).toBe("graphify");
  const list = (await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" })) as any;
  expect(list.result.tools.length).toBe(tools.length);
  const call = (await handle({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "god_nodes", arguments: { top_n: 3 } },
  })) as any;
  expect(call.result.content[0].text).toStartWith("God nodes (most connected):");
  expect(await handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
});
