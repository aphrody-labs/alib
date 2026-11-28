#!/usr/bin/env bun
// Wires the goal loop into a Claude config dir (default ~/.claude, override with CLAUDE_CONFIG_DIR):
// symlinks the /goal skill and registers src/hook.ts for Stop + SessionStart. Idempotent.
import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const pkg = resolve(import.meta.dir, "..");
export const hookCommand = `bun ${join(pkg, "src/hook.ts")}`;
const EVENTS = ["Stop", "SessionStart"] as const;
const LEGACY = ["goal-loop.sh", "packages/goal/src/hook.ts"];

type Hook = { type: string; command?: string; timeout?: number };
type Group = { matcher?: string; hooks: Hook[] };
type Settings = { hooks?: Record<string, Group[]> } & Record<string, unknown>;

function replaceWithLink(target: string, path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) unlinkSync(path);
  else if (stat?.isDirectory()) {
    for (const f of readdirSync(path)) unlinkSync(join(path, f));
    rmdirSync(path);
  }
  symlinkSync(target, path, "dir");
}

export async function link(configDir: string): Promise<Settings> {
  mkdirSync(join(configDir, "skills"), { recursive: true });
  replaceWithLink(join(pkg, "skills/goal"), join(configDir, "skills/goal"));

  const file = Bun.file(join(configDir, "settings.json"));
  const settings: Settings = (await file.exists()) ? await file.json() : {};
  const hooks = (settings.hooks ??= {});
  for (const [event, groups] of Object.entries(hooks)) {
    const kept = groups
      .map((g) => ({
        ...g,
        hooks: g.hooks.filter((h) => !LEGACY.some((l) => h.command?.includes(l))),
      }))
      .filter((g) => g.hooks.length > 0);
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  for (const event of EVENTS) {
    (hooks[event] ??= []).push({
      hooks: [{ type: "command", command: hookCommand, timeout: 10 }],
    });
  }
  await Bun.write(file, `${JSON.stringify(settings, null, 2)}\n`);

  const legacy = join(configDir, "hooks/goal-loop.sh");
  if (existsSync(legacy)) unlinkSync(legacy);
  return settings;
}

if (import.meta.main) {
  const dir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  await link(dir);
  console.log(`goal: linked into ${dir} (${EVENTS.join(", ")} → ${hookCommand})`);
}
