#!/usr/bin/env bun
// Claude Code hook for the autonomous goal loop.
// Stop: keeps Claude working while `.claude/GOAL.md` exists and no DONE/PAUSE marker does.
// SessionStart: re-injects the active goal so the loop survives compaction, resume and /clear.
import { existsSync } from "node:fs";
import { join } from "node:path";

export type HookInput = {
  hook_event_name?: string;
  cwd?: string;
  source?: string;
  stop_hook_active?: boolean;
  transcript_path?: string;
};

/**
 * Background shells and agents launched in the transcript that have no completion notification yet. While any is
 * pending, Claude is idle on purpose: the notification wakes it, so the loop must not.
 */
export function pendingTasks(transcript: string): string[] {
  const launched = new Set<string>();
  for (const m of transcript.matchAll(/running in background with ID: (\w+)|agentId: (\w+)/g))
    launched.add((m[1] ?? m[2])!);
  for (const m of transcript.matchAll(
    /<task-id>(\w+)<\/task-id>(?:(?!<task-id>)[\s\S])*?<status>(?:completed|failed|killed)/g,
  ))
    launched.delete(m[1]!);
  return [...launched];
}

export type HookOutput =
  | { decision: "block"; reason: string }
  | {
      hookSpecificOutput: {
        hookEventName: "SessionStart";
        additionalContext: string;
      };
    };

/** Markers that end the loop: DONE (agent, verified) and PAUSE (user). No "blocked" escape hatch: obstacles get solved. */
export const STOP_MARKERS = ["DONE", "PAUSE"] as const;

export function goalDir(input: HookInput, env: Record<string, string | undefined> = process.env): string {
  return join(env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd(), ".claude");
}

export function activeGoal(dir: string): boolean {
  return existsSync(join(dir, "GOAL.md")) && !STOP_MARKERS.some((m) => existsSync(join(dir, m)));
}

export async function onStop(dir: string, max: number): Promise<HookOutput | null> {
  if (!activeGoal(dir)) return null;
  const iterFile = Bun.file(join(dir, ".loop_iter"));
  const n = (Number.parseInt(await iterFile.text().catch(() => "0"), 10) || 0) + 1;
  await Bun.write(iterFile, `${n}\n`);
  if (max > 0 && n > max) return null;
  return {
    decision: "block",
    reason:
      `Goal loop iteration ${n}. Do not stop and do not ask the user. Re-read ${join(dir, "GOAL.md")}, ` +
      "check progress against each acceptance criterion (build, tests, git diff, run it), " +
      "pick the next highest-value unfinished step, do it, verify it, commit it. " +
      `When every criterion is verified, write ${join(dir, "DONE")} with a summary. ` +
      "An obstacle is a task, not a stop condition: research it, build the missing piece, or route around it.",
  };
}

/** The parts of `<dir>/state.json` (a link to the handoff state) that a session needs after compaction. */
export const STATE_KEYS = ["lessons", "plan", "fleet", "needs_human", "rule"] as const;

export async function stateContext(dir: string): Promise<string> {
  const state = await Bun.file(join(dir, "state.json"))
    .json()
    .catch(() => null);
  if (!state) return "";
  const kept = Object.fromEntries(
    STATE_KEYS.filter((k) => k in state).map((k) => [
      k,
      k === "plan"
        ? state.plan.map(({ id, host, after, verify }: Record<string, unknown>) => ({
            id,
            host,
            after,
            verify,
          }))
        : state[k],
    ]),
  );
  return `\n\n# State (${join(dir, "state.json")}; plan runs via \`bun run plan\`, status: \`bun run plan status\`)\n${JSON.stringify(kept, null, 1)}`;
}

export async function onSessionStart(dir: string, source = "startup"): Promise<HookOutput | null> {
  if (!activeGoal(dir)) return null;
  const goal = await Bun.file(join(dir, "GOAL.md")).text();
  return {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext:
        `Autonomous goal loop is active (session ${source}). Keep working on this goal without asking questions; ` +
        `write ${join(dir, "DONE")} only once every acceptance criterion is verified.\n\n${goal}${await stateContext(dir)}`,
    },
  };
}

export async function handle(
  input: HookInput,
  env: Record<string, string | undefined> = process.env,
): Promise<HookOutput | null> {
  const dir = goalDir(input, env);
  switch (input.hook_event_name) {
    case "Stop": {
      const transcript = input.transcript_path
        ? await Bun.file(input.transcript_path)
            .text()
            .catch(() => "")
        : "";
      if (pendingTasks(transcript).length) return null;
      return onStop(dir, Number.parseInt(env.CLAUDE_LOOP_MAX ?? "0", 10) || 0);
    }
    case "SessionStart":
      return onSessionStart(dir, input.source);
    default:
      return null;
  }
}

if (import.meta.main) {
  const raw = await Bun.stdin.text();
  const out = await handle(raw.trim() ? (JSON.parse(raw) as HookInput) : {});
  if (out) console.log(JSON.stringify(out));
}
