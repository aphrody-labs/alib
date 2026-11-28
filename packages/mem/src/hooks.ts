// claude-mem's Claude Code hooks: which `main.ts` command each event runs. packages/plugin generates the plugin's
// hooks.json from this table (each entry becomes `bun --cwd packages/mem src/main.ts <args>`), and its hooks module
// from src/mods/hooks-module.ts. The table is the only place the events are listed.

export type MemHook = {
  /** Claude Code's matcher for the event (tool name or SessionStart source). */
  matcher?: string;
  /** Arguments to src/main.ts: a worker-service command, or `hook claude-code <handler>`. */
  args: string[];
  /** Seconds. */
  timeout?: number;
  async?: boolean;
};

const hook = (handler: string, o: Omit<MemHook, "args"> = {}): MemHook => ({
  args: ["hook", "claude-code", handler],
  ...o,
});

export const HOOKS: Record<string, MemHook[]> = {
  SessionStart: [
    { matcher: "startup|resume|clear|compact", args: ["start"], timeout: 60, async: true },
    hook("context", { matcher: "startup|clear|compact", timeout: 60 }),
  ],
  UserPromptSubmit: [hook("session-init", { timeout: 15 })],
  PreToolUse: [
    hook("file-context", {
      matcher: "Read|^Bash$|^Grep$|^Glob$|^memory_search$|^memory$|^mcp__.+__memory_search$",
      timeout: 15,
    }),
  ],
  PostToolUse: [hook("observation", { matcher: "*", timeout: 120, async: true })],
  PostToolUseFailure: [hook("observation", { matcher: "*", timeout: 120, async: true })],
  Stop: [hook("summarize", { timeout: 120, async: true })],
  SubagentStop: [hook("subagent-stop", { timeout: 30, async: true })],
  SessionEnd: [hook("session-end", { async: true })],
};
