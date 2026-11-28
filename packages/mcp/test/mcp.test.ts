import { expect, test } from "bun:test";
import { join } from "node:path";
import { execute } from "../src/sandbox.ts";
import { rank, render, surface } from "../src/surface.ts";

const api = await surface();
/** Every `export * as x` of src/api/index.ts: the namespaces `execute` code sees (derived, never listed by hand). */
const NAMESPACES = Object.keys(await import("../src/api/index.ts")).sort();

test("surface: every api module and its functions, with docs", () => {
  expect(Object.keys(api.modules).sort()).toEqual(NAMESPACES);
  expect(NAMESPACES).toContain("a2a");
  const search = api.entries.find((e) => e.namespace === "news" && e.name === "search")!;
  expect(search.doc).toContain("Full-text search Bun's GitHub history");
  expect(search.signature).toStartWith("function search(query: string");
  expect(search.signature).not.toContain("open()");
});

test("search ranks by namespace, name and doc", () => {
  expect(rank(api.entries, "bun pull request search")[0]).toMatchObject({
    namespace: "news",
    name: "search",
  });
  expect(rank(api.entries, "crawl page markdown")[0]).toMatchObject({
    namespace: "crawl",
    name: "page",
  });
  expect(render(rank(api.entries, "fleet exec", 1))).toStartWith(
    "// agentkit.fleet.exec — Run a shell command on a host",
  );
});

test("mem: claude-mem's smart search steps are agentkit.mem, and health never starts the worker", async () => {
  expect(rank(api.entries, "memory search past sessions observations")[0]).toMatchObject({
    namespace: "mem",
    name: "search",
  });
  for (const name of [
    "search",
    "timeline",
    "observations",
    "toolUses",
    "save",
    "context",
    "workState",
    "buildCorpus",
    "primeCorpus",
    "queryCorpus",
    "smartSearch",
    "smartOutline",
    "smartUnfold",
  ])
    expect(api.entries.find((e) => e.namespace === "mem" && e.name === name)?.doc).toBeTruthy();
  // smart explore reads code locally (tree-sitter), no worker
  const outline = await execute(
    `async () => (await agentkit.mem.smartOutline(${JSON.stringify(import.meta.path)})).text`,
  );
  expect(outline.ok).toBe(true);
  expect(outline.result).toContain("📦 Imports");
  expect(outline.result).toContain("ƒ send");
  const health = await execute("async () => agentkit.mem.health()");
  expect(health.ok).toBe(true);
  expect(typeof JSON.parse(health.result!).running).toBe("boolean");
}, 30_000); // first use loads packages/mem/src/client.ts; CI VMs are slow

test("execute: result, console, errors, timeout", async () => {
  const ok = await execute("async () => { console.log('hi', { a: 1 }); return Object.keys(agentkit).sort(); }");
  expect(ok.ok).toBe(true);
  expect(JSON.parse(ok.result!)).toEqual(NAMESPACES);
  expect(ok.logs).toEqual(['hi {"a":1}']);
  expect(await execute("async () => { throw new RangeError('nope') }")).toMatchObject({
    ok: false,
    error: "RangeError: nope",
  });
  expect(await execute("42")).toMatchObject({
    ok: false,
    error: expect.stringContaining("async arrow function"),
  });
  expect(await execute("async () => new Promise(() => {})", { timeoutMs: 300 })).toMatchObject({
    ok: false,
    error: "timed out after 300 ms",
  });
  const big = await execute("async () => 'x'.repeat(50)", { maxChars: 10 });
  expect(big.result).toStartWith("xxxxxxxxxx\n… (40 more characters");
});

test("stdio: initialize, tools/list, tools/call search and execute", async () => {
  await using p = Bun.spawn(["bun", join(import.meta.dir, "../src/server.ts")], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const send = (m: object) => p.stdin.write(`${JSON.stringify(m)}\n`);
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    },
  });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  send({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "search", arguments: { query: "github graphql" } },
  });
  send({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "execute", arguments: { code: "async () => 1 + 1" } },
  });
  send({ jsonrpc: "2.0", id: 5, method: "nope" });
  await p.stdin.end();
  const lines = (await new Response(p.stdout).text())
    .trim()
    .split("\n")
    .map((l: string) => JSON.parse(l));
  const byId = Object.fromEntries(lines.map((l) => [l.id, l]));
  expect(byId[1].result.serverInfo.name).toBe("agentkit");
  expect(byId[2].result.tools.map((t: any) => t.name)).toEqual(["search", "execute"]);
  expect(byId[3].result.content[0].text).toContain("agentkit.github.graphql");
  expect(byId[4].result.content[0].text).toBe("2");
  expect(byId[5].error.code).toBe(-32601);
});

test("ingest: agentkit.ingest digests a local path like gitingest", async () => {
  for (const name of ["ingest", "digest"])
    expect(api.entries.find((e) => e.namespace === "ingest" && e.name === name)?.doc).toBeTruthy();
  const r = await execute(
    `async () => (await agentkit.ingest.ingest(${JSON.stringify(join(import.meta.dir, "../../ingest/src"))}, { includePatterns: "digest.ts" })).tree`,
  );
  expect(r.ok).toBe(true);
  expect(r.result).toBe("Directory structure:\n└── src/\n    └── digest.ts\n");
}, 30_000); // first use loads the ingest package; CI runs it next to cargo

test("graph: graphify tools mounted as agentkit.graph", () => {
  for (const name of [
    "build",
    "query",
    "node",
    "neighbors",
    "affected",
    "path",
    "community",
    "godNodes",
    "stats",
    "section",
    "tool",
  ])
    expect(api.entries.find((e) => e.namespace === "graph" && e.name === name)?.doc).toBeTruthy();
  expect(rank(api.entries, "code graph callers affected by change")[0]).toMatchObject({ namespace: "graph" });
});

test("github: toolsets and tools derived from github-mcp-server", async () => {
  const { toolsets, tools } = await import("../src/api/github.ts");
  const { source, toolsets: sets } = toolsets();
  expect(source).toStartWith("github/github-mcp-server@");
  expect(sets.repos!.default).toBe(true);
  for (const [id, s] of Object.entries(sets))
    for (const name of s.tools) expect(tools(id).map((t) => t.name)).toContain(name);
  expect(tools("context", true).map((t) => t.name)).toContain("get_me");
  expect(rank(api.entries, "github mcp toolsets")[0]).toMatchObject({
    namespace: "github",
  });
});
