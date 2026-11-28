#!/usr/bin/env bun
// agentkit's single MCP server, in code mode (like Cloudflare's): instead of one tool per operation, the model
// `search`es a typed API and `execute`s TypeScript against it, so one call can chain, filter and join many operations.
// Transport: stdio, JSON-RPC 2.0, one message per line (packages/core mcp).
import { mcp } from "../../core/src/index.ts";
import { execute } from "./sandbox.ts";
import { rank, render, surface } from "./surface.ts";

const api = await surface();
const namespaces = Object.entries(api.modules)
  .map(([n, d]) => `- agentkit.${n}: ${d}`)
  .join("\n");

export const TOOLS: mcp.Tool[] = [
  {
    name: "search",
    description: `Search the agentkit API that \`execute\` code can call. Returns matching TypeScript declarations with their docs. Namespaces:\n${namespaces}`,
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Words describing the operation, e.g. 'bun pull requests merged', 'crawl page markdown'. Empty lists everything.",
        },
        limit: { type: "number", default: 12 },
      },
    },
    run: async ({ query = "", limit = 12 }: { query?: string; limit?: number }) => {
      const hits = rank(api.entries, query, limit);
      return hits.length ? render(hits) : `No match for "${query}". Namespaces:\n${namespaces}`;
    },
  },
  {
    name: "execute",
    description:
      "Run an async arrow function with `agentkit` in scope and return its result (JSON, capped). Use `search` first for signatures. " +
      "Chain several calls in one function and return only what is needed. Bun APIs (fetch, Bun.$, Bun.file, bun:sqlite) are available too. " +
      "Example: async () => (await agentkit.news.search('\"Bun.serve\" AND websocket', { kind: 'pr', limit: 5 })).map(p => p.url)",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "An async arrow function, e.g. async () => { ... return value }",
        },
        timeoutMs: { type: "number", default: 120000 },
      },
      required: ["code"],
    },
    run: async ({ code, timeoutMs }: { code: string; timeoutMs?: number }) => {
      const o = await execute(code, { timeoutMs });
      const logs = o.logs.length ? `\n\nconsole:\n${o.logs.join("\n")}` : "";
      if (!o.ok) throw new Error(`${o.error}${logs}`);
      return `${o.result}${logs}`;
    },
  },
];

export const handle = mcp.server({
  name: "agentkit",
  version: "1.0.0",
  instructions: `Code mode: call \`search\` to find agentkit API signatures, then \`execute\` an async function using them.\n${namespaces}`,
  tools: TOOLS,
});

if (import.meta.main) await mcp.serveStdio(handle);
