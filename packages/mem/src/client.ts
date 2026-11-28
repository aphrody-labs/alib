// The client side of claude-mem that agentkit calls (packages/mcp `agentkit.mem`): worker HTTP requests with the
// worker started on demand, answers formatted the way claude-mem's MCP tools formatted them, the checkout's project
// scope, and the local tree-sitter code reader (smart search/outline/unfold). claude-mem's own MCP server is gone:
// this module is its only client surface.
import { readFile } from "node:fs/promises";
import { workerHttpRequest, getWorkerPort } from "./shared/worker-utils.ts";
import { ensureWorkerStarted, getLastWorkerBootFailure } from "./services/worker-spawner.ts";
import { formatWorkerMcpResponse } from "./servers/mcp-text-format.ts";
import { withCheckoutProjects } from "./servers/checkout-search-scope.ts";
import { postCorpusRequestOverSse } from "./servers/corpus-worker-stream.ts";
import { getProjectContext } from "./utils/project-name.ts";
import { searchCodebase, formatSearchResults } from "./services/smart-file-read/search.ts";
import {
  parseFile,
  formatFoldedView,
  unfoldSymbol,
  formatAvailableSymbols,
} from "./services/smart-file-read/parser.ts";
import { treeSitterCliUnavailableMessage } from "./services/smart-file-read/tree-sitter-bin-path.ts";
import { resolveWithinWorkspace } from "./services/smart-file-read/workspace-path.ts";

/** The worker entry: claude-mem under Bun from source (sets its version, spawns itself as the worker). */
export const WORKER = Bun.fileURLToPath(import.meta.resolve("./main.ts"));
process.env.CLAUDE_MEM_WORKER_SCRIPT_PATH ||= WORKER;

export type Text = { text: string; isError?: boolean };
export type Purpose =
  | "search"
  | "context"
  | "observations"
  | "tool-uses"
  | "save"
  | "corpus-list"
  | "corpus-build"
  | "corpus-prime"
  | "corpus-query";
export type Query = Record<string, string | number | boolean | (string | number)[] | undefined>;

const text = (r: { content: { text: string }[]; isError?: boolean }): Text => ({
  text: r.content.map((c) => c.text).join("\n\n"),
  ...(r.isError ? { isError: true } : {}),
});

async function start() {
  if ((await ensureWorkerStarted(getWorkerPort(), WORKER)) === "dead")
    throw new Error(`claude-mem worker did not start (${getLastWorkerBootFailure() ?? "see ~/.claude-mem/logs"})`);
}

/** The current checkout's project, and `args` with `project` extended to every key the checkout reads. */
export const project = (cwd = process.cwd()) => getProjectContext(cwd);
export const scoped = <T extends { project?: string }>(args: T, cwd = process.cwd()): T =>
  withCheckoutProjects(args, getProjectContext(cwd));

/** One worker request (GET with `query`, POST with `body`), starting the worker when it is down. */
export async function request(
  path: string,
  opts: { query?: Query; body?: Record<string, unknown>; purpose?: Purpose; raw?: boolean; stream?: boolean } = {},
): Promise<Text> {
  if (opts.stream) {
    // corpus build/prime/query answer over SSE with progress events; the helper returns the final payload
    const up = await workerHttpRequest("/api/health", { timeoutMs: 3000 }).then(
      (r) => r.ok,
      () => false,
    );
    if (!up) await start();
    return text(
      formatWorkerMcpResponse(opts.purpose ?? "context", await postCorpusRequestOverSse(path, opts.body ?? {})),
    );
  }
  const send = () => {
    if (opts.body !== undefined)
      return workerHttpRequest(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(opts.body),
      });
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query ?? {}))
      if (v !== undefined) for (const e of Array.isArray(v) ? v : [v]) qs.append(k, String(e));
    return workerHttpRequest(`${path}?${qs}`);
  };
  let res: Response;
  try {
    res = await send();
  } catch {
    await start();
    res = await send();
  }
  if (!res.ok) throw new Error(`claude-mem worker ${path} → ${res.status}: ${(await res.text()).slice(0, 500)}`);
  if (opts.raw) return { text: await res.text() };
  return text(formatWorkerMcpResponse(opts.purpose ?? "context", await res.json()));
}

/** Worker health without starting it. */
export async function health(): Promise<Record<string, unknown>> {
  try {
    const res = await workerHttpRequest("/api/health", { timeoutMs: 3000 });
    return { running: res.ok, ...((await res.json()) as object) };
  } catch (e) {
    return { running: false, port: getWorkerPort(), error: String(e) };
  }
}

// tree-sitter code reading: local, no worker
const noCli = (path: string) => {
  const why = treeSitterCliUnavailableMessage();
  return why ? `Could not parse ${path}: ${why}.` : null;
};

export async function smartSearch(
  query: string,
  opts: { path?: string; maxResults?: number; filePattern?: string } = {},
): Promise<Text> {
  const root = await resolveWithinWorkspace(opts.path || process.cwd(), process.cwd());
  // A broken tree-sitter CLI only degrades symbol extraction: path matches need none.
  const why = treeSitterCliUnavailableMessage();
  const result = await searchCodebase(root, query, {
    maxResults: opts.maxResults || 20,
    filePattern: opts.filePattern,
    skipSymbolExtraction: why !== null,
  });
  const out = formatSearchResults(result, query);
  return {
    text: why ? `Note: symbol extraction is unavailable (${why}); path matches below are unaffected.\n\n${out}` : out,
  };
}

export async function smartOutline(filePath: string): Promise<Text> {
  const path = await resolveWithinWorkspace(filePath, process.cwd());
  const content = await readFile(path, "utf-8");
  const why = noCli(filePath);
  if (why) return { text: why };
  const parsed = parseFile(content, path);
  return {
    text: parsed.symbols.length
      ? formatFoldedView(parsed)
      : `Could not parse ${filePath}. File may use an unsupported language or be empty.`,
  };
}

export async function smartUnfold(filePath: string, symbol: string): Promise<Text> {
  const path = await resolveWithinWorkspace(filePath, process.cwd());
  const content = await readFile(path, "utf-8");
  const why = noCli(filePath);
  if (why) return { text: why };
  const unfolded = unfoldSymbol(content, path, symbol);
  if (unfolded) return { text: unfolded };
  const parsed = parseFile(content, path);
  return {
    text: parsed.symbols.length
      ? `Symbol "${symbol}" not found in ${filePath}.\n\nAvailable symbols:\n${formatAvailableSymbols(parsed, symbol)}`
      : `Could not parse ${filePath}. File may be unsupported or empty.`,
  };
}
