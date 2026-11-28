#!/usr/bin/env bun
// One-shot, idempotent move to the single agentkit plugin: install it from the agentkit marketplace, remove what it
// replaces (plugins, marketplaces, user-level goal hooks and skill link), and point brain.md imports at it.
//   bun run --filter @aphrody/plugin migrate [--dry-run]
import { $ } from "bun";
import { lstat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { ROOT } from "./gen.ts";

const dry = Bun.argv.includes("--dry-run");
const HOME = Bun.env.HOME!;
const CLAUDE = join(HOME, ".claude");

/** Plugins and marketplaces whose content now ships inside agentkit. */
export const REPLACED = {
  plugins: [
    "bun@bun",
    "design-google@sites",
    "cloudflare@anthropic-plugin-directory",
    "github@anthropic-plugin-directory",
    "figma@claude-plugins-official",
  ],
  marketplaces: ["bun", "sites"],
  // context7's docs API needs CONTEXT7_API_KEY (anonymous quota is exhausted); keep the plugin until a key is set
  ifSecret: {
    "context7@anthropic-plugin-directory": "CONTEXT7_API_KEY",
  } as Record<string, string>,
};

const log = (s: string) => console.log(`${dry ? "[dry-run] " : ""}${s}`);
const claude = async (...args: string[]) => {
  log(`claude ${args.join(" ")}`);
  if (dry) return "";
  const r = await $`claude ${args}`.quiet().nothrow();
  return `${r.stdout}${r.stderr}`.trim();
};

const installed = async () =>
  (await $`claude plugin list`.quiet().nothrow().text()).match(/❯ (\S+)/g)?.map((s) => s.slice(2)) ?? [];

// 1. the plugin
const marketplaces = await $`claude plugin marketplace list`.quiet().nothrow().text();
if (!/❯ agentkit\b/.test(marketplaces)) await claude("plugin", "marketplace", "add", ROOT);
if (!(await installed()).includes("agentkit@agentkit")) await claude("plugin", "install", "agentkit@agentkit");
else await claude("plugin", "marketplace", "update", "agentkit");

// 2. what it replaces
const { secret } = await import("../../mcp/src/env.ts");
const have = await installed();
for (const p of REPLACED.plugins) if (have.includes(p)) await claude("plugin", "uninstall", p);
for (const [p, key] of Object.entries(REPLACED.ifSecret))
  if (have.includes(p) && (await secret(key))) await claude("plugin", "uninstall", p);
for (const m of REPLACED.marketplaces)
  if (new RegExp(`❯ ${m}\\b`).test(marketplaces)) await claude("plugin", "marketplace", "remove", m);

// 3. user-level goal hooks and skill link (the plugin carries both now)
const settingsFile = Bun.file(join(CLAUDE, "settings.json"));
const settings = (await settingsFile.json()) as {
  hooks?: Record<string, { hooks: { command?: string }[] }[]>;
};
let dropped = 0;
for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
  const kept = groups
    .map((g) => ({
      ...g,
      hooks: g.hooks.filter((h) => !h.command?.includes("packages/goal/src/hook.ts")),
    }))
    .filter((g) => g.hooks.length);
  dropped += groups.length - kept.length;
  if (kept.length) settings.hooks![event] = kept;
  else delete settings.hooks![event];
}
if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
if (dropped) {
  log(`settings.json: removed ${dropped} goal hook group(s)`);
  if (!dry) await Bun.write(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
}
const goalLink = join(CLAUDE, "skills/goal");
if ((await lstat(goalLink).catch(() => null))?.isSymbolicLink()) {
  log(`remove ${goalLink}`);
  if (!dry) await unlink(goalLink);
}

// 4. brain.md import in the user CLAUDE.md
const md = Bun.file(join(CLAUDE, "CLAUDE.md"));
const text = await md.text();
if (text.includes("@src/bun/plugin/brain.md")) {
  log("CLAUDE.md: @src/bun/plugin/brain.md → @src/agentkit/plugin/brain.md");
  if (!dry) await Bun.write(md, text.replace("@src/bun/plugin/brain.md", "@src/agentkit/plugin/brain.md"));
}

console.log(
  (await $`claude plugin list`.quiet().nothrow().text())
    .split("\n")
    .filter((l) => /❯|Status/.test(l))
    .join("\n"),
);
