// claude-mem (packages/mem): persistent cross-session memory and tree-sitter code reading. Calls the local claude-mem worker's HTTP API (port, host and token from the mem settings) and starts the worker when it is down. Smart search: search → timeline → observations(ids). Smart explore: smartSearch → smartOutline → smartUnfold.
// claude-mem's own MCP server is gone: these functions are its tools (search, timeline, get_observations,
// get_tool_uses, dumb_search, save_memory, work_state_read/write, *_corpus, smart_*).

// packages/mem/src/client.ts, loaded on first use so `execute` stays light for everything else
const mem = () => import("../../../mem/src/client.ts");

type Text = { text: string; isError?: boolean };

export type SearchOptions = {
  limit?: number;
  offset?: number;
  project?: string;
  platformSource?: string;
  /** "observations", "sessions" or "prompts"; anything else filters by observation type. */
  type?: string;
  /** Observation types, comma-separated: bugfix, feature, decision, discovery, change. */
  obs_type?: string;
  dateStart?: string;
  dateEnd?: string;
  orderBy?: "date_desc" | "date_asc" | "relevance";
  /** Also search raw tool I/O when observations have no match (CLAUDE_MEM_TOOL_USES_SEARCH_ENABLED). */
  deep?: boolean;
};

/** Smart search step 1: an index of past observations, sessions and prompts with IDs (~50-100 tokens per row). */
export async function search(query: string, opts: SearchOptions = {}): Promise<Text> {
  const m = await mem();
  return m.request("/api/search", { query: m.scoped({ query, ...opts }), purpose: "search" });
}

/** Smart search step 2: what happened around an observation ID (or the best match for `query`). */
export async function timeline(
  anchor: number | { query: string },
  opts: { depth_before?: number; depth_after?: number; project?: string } = {},
): Promise<Text> {
  const m = await mem();
  const at = typeof anchor === "number" ? { anchor } : { query: anchor.query };
  return m.request("/api/timeline", { query: m.scoped({ ...at, ...opts }) });
}

/** Smart search step 3: full details of selected observation IDs (at most 100). */
export async function observations(
  ids: number[],
  opts: { orderBy?: string; limit?: number; project?: string } = {},
): Promise<Text> {
  const m = await mem();
  return m.request("/api/observations/batch", { body: m.scoped({ ids, ...opts }), purpose: "observations" });
}

/** Raw tool_input/tool_response of selected tool uses (last resort: unsummarized, often large). */
export async function toolUses(
  ids: (number | string)[],
  opts: { limit?: number; project?: string; contentSessionId?: string } = {},
): Promise<Text> {
  const m = await mem();
  return m.request("/api/tool-uses/batch", { body: m.scoped({ ids, ...opts }), purpose: "tool-uses" });
}

/** One-call shallow lookup by title word overlap, with nearby context and up to `maxDetails` full records. */
export async function dumbSearch(
  query: string,
  opts: { project?: string; limit?: number; maxDetails?: number; depthBefore?: number; depthAfter?: number } = {},
): Promise<Text> {
  const m = await mem();
  return m.request("/api/dumb-search", { body: m.scoped({ query, ...opts }), purpose: "search" });
}

/** Save a durable note, decision or handoff (defaults to the current checkout's project). */
export async function save(
  text: string,
  opts: { title?: string; project?: string; metadata?: Record<string, unknown> } = {},
): Promise<Text> {
  const m = await mem();
  return m.request("/api/memory/save", {
    body: { text, ...opts, project: opts.project || m.project().primary, cwd: process.cwd() },
    purpose: "save",
  });
}

/** The context claude-mem injects at SessionStart for one or more projects. */
export async function context(
  projects: string | string[],
  opts: { platformSource?: string; full?: boolean; colors?: boolean } = {},
): Promise<Text> {
  const m = await mem();
  return m.request("/api/context/inject", { query: { projects: [projects].flat().join(","), ...opts }, raw: true });
}

/** This project's to-do lists and working state (open items; closed ones with includeClosed). */
export async function workState(opts: { list?: string; includeClosed?: boolean } = {}): Promise<Text> {
  const m = await mem();
  return m.request("/api/work-state", { query: { cwd: process.cwd(), ...opts }, raw: true });
}

/** Append one entry to a work-state list, e.g. writeWorkState("release", { task: "tag", status: "done" }). */
export async function writeWorkState(
  list: string,
  fields: Record<string, string | number | boolean | null>,
): Promise<Text> {
  const m = await mem();
  return m.request("/api/work-state/entries", { body: { cwd: process.cwd(), list, fields }, raw: true });
}

/** Knowledge-agent corpora built from observations. */
export async function corpora(): Promise<Text> {
  return (await mem()).request("/api/corpus", { purpose: "corpus-list" });
}

/** Build a knowledge corpus from filtered observations (types, concepts and files are comma-separated). */
export async function buildCorpus(
  name: string,
  filter: {
    description?: string;
    project?: string;
    types?: string;
    concepts?: string;
    files?: string;
    query?: string;
    dateStart?: string;
    dateEnd?: string;
    limit?: number;
  } = {},
): Promise<Text> {
  return (await mem()).request("/api/corpus", { body: { name, ...filter }, purpose: "corpus-build", stream: true });
}

/** Rebuild a corpus from its stored filter (new observations included); reprime it afterwards. */
export async function rebuildCorpus(name: string): Promise<Text> {
  return (await mem()).request(`/api/corpus/${encodeURIComponent(name)}/rebuild`, {
    body: {},
    purpose: "corpus-build",
    stream: true,
  });
}

/** Load a corpus into a knowledge-agent session so it can answer questions. */
export async function primeCorpus(name: string): Promise<Text> {
  return (await mem()).request(`/api/corpus/${encodeURIComponent(name)}/prime`, {
    body: {},
    purpose: "corpus-prime",
    stream: true,
  });
}

/** Start a fresh knowledge-agent session for a corpus, clearing prior Q&A context. */
export async function reprimeCorpus(name: string): Promise<Text> {
  return (await mem()).request(`/api/corpus/${encodeURIComponent(name)}/reprime`, {
    body: {},
    purpose: "corpus-prime",
    stream: true,
  });
}

/** Ask a primed corpus (knowledge agent) a question. */
export async function queryCorpus(name: string, question: string): Promise<Text> {
  return (await mem()).request(`/api/corpus/${encodeURIComponent(name)}/query`, {
    body: { question },
    purpose: "corpus-query",
    stream: true,
  });
}

/** Smart explore step 1: symbols and folded file views matching `query` under `path` (tree-sitter, no worker). */
export async function smartSearch(
  query: string,
  opts: { path?: string; maxResults?: number; filePattern?: string } = {},
): Promise<Text> {
  return (await mem()).smartSearch(query, opts);
}

/** Smart explore step 2: one file's structure, every symbol's signature with bodies folded. */
export async function smartOutline(file: string): Promise<Text> {
  return (await mem()).smartOutline(file);
}

/** Smart explore step 3: the full source of one symbol (function, class, method) of a file. */
export async function smartUnfold(file: string, symbol: string): Promise<Text> {
  return (await mem()).smartUnfold(file, symbol);
}

/** Worker health: version, pid, uptime, queue. Does not start the worker. */
export async function health(): Promise<unknown> {
  return (await mem()).health();
}
