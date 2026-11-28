#!/usr/bin/env bun
// claude-mem from source under Bun, the way agentkit's plugin runs it (no build step, no Node):
//   bun --cwd packages/mem src/main.ts hook claude-code <event>   one hook (the hook-only entry)
//   bun --cwd packages/mem src/main.ts start|stop|status|…        any worker-service command
//   bun --cwd packages/mem src/main.ts --daemon                   the worker itself
// The worker script path points back at this file, so every worker anything spawns (hooks' lazy spawn, `start`,
// the restart handoff, agentkit.mem) runs here with Bun too, with the same version as the hooks that check it.
import pkg from "../package.json" with { type: "json" };

// what claude-mem's build defines (scripts/build-hooks.js); without it the CLI says 0.0.0-dev and the worker development
(globalThis as Record<string, unknown>).__DEFAULT_PACKAGE_VERSION__ ??= pkg.version;
process.env.CLAUDE_MEM_WORKER_SCRIPT_PATH ||= import.meta.path;

if (process.argv[2] === "hook") await import("./cli/hook-entry.ts");
else {
  // worker-service.ts runs main() itself only when it is the entry script; make it the entry.
  process.argv[1] = Bun.fileURLToPath(import.meta.resolve("./services/worker-service.ts"));
  await import("./services/worker-service.ts");
}
