import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hookCommand, link } from "../scripts/link.ts";

const HOOK = resolve(import.meta.dir, "../src/hook.ts");
let root: string;
let dir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "goal-"));
  dir = join(root, ".claude");
  mkdirSync(dir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function run(payload: object, env: Record<string, string> = {}) {
  const proc = Bun.spawn(["bun", HOOK], {
    stdin: new TextEncoder().encode(JSON.stringify(payload)),
    stdout: "pipe",
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: root,
      CLAUDE_LOOP_MAX: "",
      ...env,
    },
  });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  return out.trim() ? JSON.parse(out) : null;
}

describe("Stop", () => {
  test("no goal → allows stop", async () => {
    expect(await run({ hook_event_name: "Stop" })).toBeNull();
  });

  test("active goal → blocks and counts iterations", async () => {
    writeFileSync(join(dir, "GOAL.md"), "# Goal\nship it");
    const a = await run({ hook_event_name: "Stop" });
    expect(a.decision).toBe("block");
    expect(a.reason).toContain("iteration 1");
    expect((await run({ hook_event_name: "Stop" })).reason).toContain("iteration 2");
    expect((await Bun.file(join(dir, ".loop_iter")).text()).trim()).toBe("2");
  });

  test("pending background work → allows stop, finished work → blocks", async () => {
    writeFileSync(join(dir, "GOAL.md"), "x");
    const transcript = join(root, "t.jsonl");
    writeFileSync(transcript, `"Command running in background with ID: bab12c. Output"\n"agentId: a9f3e (internal"\n`);
    expect(await run({ hook_event_name: "Stop", transcript_path: transcript })).toBeNull();
    writeFileSync(
      transcript,
      `"running in background with ID: bab12c."\n"agentId: a9f3e"\n` +
        `"<task-id>bab12c</task-id> <status>completed</status>"\n"<task-id>a9f3e</task-id>\\n<status>killed</status>"\n`,
    );
    expect((await run({ hook_event_name: "Stop", transcript_path: transcript })).decision).toBe("block");
  });

  test("BLOCKED is not an exit", async () => {
    writeFileSync(join(dir, "GOAL.md"), "x");
    writeFileSync(join(dir, "BLOCKED"), "");
    expect((await run({ hook_event_name: "Stop" })).decision).toBe("block");
  });

  for (const marker of ["DONE", "PAUSE"]) {
    test(`${marker} → allows stop`, async () => {
      writeFileSync(join(dir, "GOAL.md"), "x");
      writeFileSync(join(dir, marker), "");
      expect(await run({ hook_event_name: "Stop" })).toBeNull();
    });
  }

  test("CLAUDE_LOOP_MAX caps iterations", async () => {
    writeFileSync(join(dir, "GOAL.md"), "x");
    expect(await run({ hook_event_name: "Stop" }, { CLAUDE_LOOP_MAX: "1" })).not.toBeNull();
    expect(await run({ hook_event_name: "Stop" }, { CLAUDE_LOOP_MAX: "1" })).toBeNull();
  });

  test("falls back to payload cwd without CLAUDE_PROJECT_DIR", async () => {
    writeFileSync(join(dir, "GOAL.md"), "x");
    expect((await run({ hook_event_name: "Stop", cwd: root }, { CLAUDE_PROJECT_DIR: "" })).decision).toBe("block");
  });
});

describe("SessionStart", () => {
  test("injects active goal", async () => {
    writeFileSync(join(dir, "GOAL.md"), "# Goal\nship it");
    const out = await run({
      hook_event_name: "SessionStart",
      source: "compact",
    });
    expect(out.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(out.hookSpecificOutput.additionalContext).toContain("ship it");
    expect(out.hookSpecificOutput.additionalContext).toContain("compact");
  });

  test("silent when done", async () => {
    writeFileSync(join(dir, "GOAL.md"), "x");
    writeFileSync(join(dir, "DONE"), "");
    expect(await run({ hook_event_name: "SessionStart" })).toBeNull();
  });
});

describe("link", () => {
  test("wires hooks idempotently, keeps foreign hooks, drops legacy script", async () => {
    const cfg = join(root, "cfg");
    mkdirSync(join(cfg, "skills/goal"), { recursive: true });
    mkdirSync(join(cfg, "hooks"));
    writeFileSync(join(cfg, "skills/goal/SKILL.md"), "old");
    writeFileSync(join(cfg, "hooks/goal-loop.sh"), "");
    const other = { type: "command", command: "echo other" };
    writeFileSync(
      join(cfg, "settings.json"),
      JSON.stringify({
        model: "opus",
        hooks: {
          Stop: [
            {
              hooks: [{ type: "command", command: "~/.claude/hooks/goal-loop.sh" }],
            },
            { hooks: [other] },
          ],
        },
      }),
    );

    await link(cfg);
    const s = await link(cfg);
    const saved = await Bun.file(join(cfg, "settings.json")).json();
    expect(saved).toEqual(s);
    expect(saved.model).toBe("opus");
    const commands = (e: string) => saved.hooks[e].flatMap((g: any) => g.hooks.map((h: any) => h.command));
    expect(commands("Stop")).toEqual(["echo other", hookCommand]);
    expect(commands("SessionStart")).toEqual([hookCommand]);
    expect(lstatSync(join(cfg, "skills/goal")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(cfg, "skills/goal"))).toBe(resolve(import.meta.dir, "../skills/goal"));
    expect(existsSync(join(cfg, "hooks/goal-loop.sh"))).toBe(false);
  });
});

test("SessionStart re-injects the lessons and plan of state.json", async () => {
  const { onSessionStart } = await import("../src/hook.ts");
  writeFileSync(join(dir, "GOAL.md"), "# Goal\n");
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      lessons: ["search Windows files too"],
      plan: [{ id: "s1", host: "n1", run: "long", verify: "true" }],
      ideas: ["not injected"],
    }),
  );
  const ctx = (
    (await onSessionStart(dir, "compact")) as {
      hookSpecificOutput: { additionalContext: string };
    }
  ).hookSpecificOutput.additionalContext;
  expect(ctx).toContain("search Windows files too");
  expect(ctx).toContain('"id": "s1"');
  expect(ctx).not.toContain("long");
  expect(ctx).not.toContain("not injected");
});
