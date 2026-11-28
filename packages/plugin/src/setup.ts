#!/usr/bin/env bun
// The whole Claude setup from this repo, reproducible and idempotent:
//   bun run setup [--login] [--no-timers]
// workspace deps → generated plugin → marketplace + plugin install + migration of what it replaces → user settings
// (output style, status line) → systemd timers (Bun news, upstream sync) → credentials → end-to-end checks.
// Fresh machine: curl -fsSL https://bun.sh/install | bash && gh repo clone aphrody-labs/agentkit ~/.claude/src/agentkit && bun --cwd ~/.claude/src/agentkit run setup
import { $ } from "bun";
import { join } from "node:path";
import { ROOT } from "./gen.ts";

const args = new Set(Bun.argv.slice(2));
const HOME = Bun.env.HOME!;
const SETTINGS = join(HOME, ".claude/settings.json");
const results: { step: string; ok: boolean; detail: string }[] = [];

async function step(name: string, fn: () => Promise<string | void>) {
  const t = performance.now();
  try {
    const detail = (await fn()) ?? "";
    results.push({
      step: name,
      ok: true,
      detail: `${detail} (${Math.round(performance.now() - t)} ms)`.trim(),
    });
  } catch (e) {
    results.push({
      step: name,
      ok: false,
      detail: (e as Error).message.split("\n")[0]!,
    });
  }
}

await step("tools", async () => {
  const want = ["bun", "git", "gh", "claude", "rg"];
  const missing = want.filter((t) => !Bun.which(t));
  if (missing.includes("claude") || missing.includes("git")) throw new Error(`missing: ${missing.join(", ")}`);
  return `bun ${Bun.version}${missing.length ? `; optional missing: ${missing.join(", ")}` : ""}`;
});

await step("dependencies", async () => {
  await $`bun install --silent`.cwd(ROOT).quiet();
});

await step("plugin", async () =>
  (await $`bun ${join(ROOT, "packages/plugin/src/gen.ts")}`.quiet().text()).trim().split("\n").at(-1),
);

await step("install + migrate", async () => {
  const out = await $`bun ${join(ROOT, "packages/plugin/src/migrate.ts")}`.quiet().nothrow().text();
  if (!/agentkit@agentkit/.test(out)) throw new Error("agentkit@agentkit not installed");
  return "agentkit@agentkit enabled";
});

await step("settings", async () => {
  const s = (await Bun.file(SETTINGS)
    .json()
    .catch(() => ({}))) as Record<string, unknown>;
  const before = JSON.stringify(s);
  s.outputStyle ??= "Concise";
  // agentkit's claude-mem has no telemetry: drop the opt-out older setups wrote
  if (s.env && typeof s.env === "object") {
    const { CLAUDE_MEM_TELEMETRY: _, ...env } = s.env as Record<string, string>;
    s.env = env;
  }
  s.statusLine = {
    type: "command",
    command: `bun ${join(ROOT, "packages/plugin/src/statusline.ts")}`,
    padding: 0,
  };
  if (JSON.stringify(s) !== before) await Bun.write(SETTINGS, `${JSON.stringify(s, null, 2)}\n`);
  return `outputStyle ${s.outputStyle}, statusLine → statusline.ts`;
});

// `agentkit <command>` runs every package CLI; the Bun ports also replace the Python tools on PATH under their own
// names (uv-installed copies are removed so ~/.local/bin points at agentkit)
const BINS: [string, string, string?][] = [
  ["agentkit", "packages/cli/src/main.ts"],
  ["gitingest", "packages/ingest/src/cli.ts", "gitingest"],
  ["graphify", "packages/ingest/src/graph/cli.ts", "graphifyy"],
  ["graphify-mcp", "packages/ingest/src/graph/mcp.ts"],
];
/** Links of earlier setups, now `agentkit auth` and `agentkit crawl`. */
const RETIRED = ["agentkit-auth", "agentkit-crawl"];
await step("bins", async () => {
  const { chmod, lstat, mkdir, symlink, unlink } = await import("node:fs/promises");
  const dir = join(HOME, ".local/bin");
  await mkdir(dir, { recursive: true });
  for (const name of RETIRED)
    if ((await lstat(join(dir, name)).catch(() => null))?.isSymbolicLink()) await unlink(join(dir, name));
  const linked: string[] = [];
  for (const [name, rel, uvTool] of BINS) {
    const target = join(ROOT, rel);
    if (!(await Bun.file(target).exists())) continue;
    if (uvTool && Bun.which("uv")) await $`uv tool uninstall ${uvTool}`.quiet().nothrow();
    const link = join(dir, name);
    if (await lstat(link).catch(() => null)) await unlink(link);
    await chmod(target, 0o755);
    await symlink(target, link);
    linked.push(name);
  }
  return linked.join(", ");
});

await step("git", async () => {
  // this repo: Bun pre-commit guard; every repo under ~/.claude/src: background maintenance (prefetch, commit-graph,
  // loose objects, incremental repack) via systemd user timers
  await $`git -C ${ROOT} config core.hooksPath .githooks`.quiet();
  const repos = (
    await Array.fromAsync(
      new Bun.Glob("*/.git").scan({
        cwd: join(HOME, ".claude/src"),
        onlyFiles: false,
        dot: true,
      }),
    )
  ).map((g) => join(HOME, ".claude/src", g.split("/")[0]!));
  for (const r of repos) await $`git -C ${r} maintenance register`.quiet().nothrow();
  await $`git -C ${ROOT} maintenance start`.quiet().nothrow();
  // GitHub: squash-only merges, delete merged branches, Dependabot alerts (best effort: some need a paid plan)
  const gh =
    await $`gh api -X PATCH repos/aphrody-labs/agentkit -F allow_squash_merge=true -F allow_merge_commit=false -F allow_rebase_merge=false -F delete_branch_on_merge=true -F has_wiki=false -F has_projects=false -F allow_auto_merge=true`
      .quiet()
      .nothrow();
  await $`gh api -X PUT repos/aphrody-labs/agentkit/vulnerability-alerts`.quiet().nothrow();
  return `hooksPath .githooks; maintenance on ${repos.length} repos; GitHub settings ${gh.exitCode ? "skipped" : "applied"}`;
});

if (!args.has("--no-timers"))
  await step("timers", async () =>
    (await $`bun ${join(ROOT, "packages/bun/src/timers.ts")}`.quiet().nothrow().text()).trim().split("\n").at(-1),
  );

await step("credentials", async () => {
  if (args.has("--login")) await $`bun ${join(ROOT, "packages/auth/src/cli.ts")} login`;
  const { status } = await import("../../auth/src/index.ts");
  const s = await status();
  const bad = s.filter((x) => !x.ok).map((x) => x.title);
  if (bad.length) throw new Error(`not set or rejected: ${bad.join(", ")} — run: bun run setup --login`);
  return s.map((x) => `${x.id}:${x.source}`).join(" ");
});

await step("check: MCP server", async () => {
  await using p = Bun.spawn(["bun", join(ROOT, "packages/mcp/src/server.ts")], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 30_000,
  });
  p.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "execute", arguments: { code: "async () => Object.keys(agentkit).length" } } })}\n`,
  );
  await p.stdin.end();
  const lines = (await p.stdout.text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const n = lines.find((l) => l.id === 2)?.result?.content?.[0]?.text;
  if (!n) throw new Error("no answer from execute");
  return `${lines.find((l) => l.id === 1).result.tools.length} tools, ${n} namespaces`;
});

await step("check: status line", async () => {
  const out =
    await $`echo ${JSON.stringify({ model: { display_name: "Opus" }, workspace: { current_dir: ROOT }, cost: { total_cost_usd: 0 } })} | bun ${join(ROOT, "packages/plugin/src/statusline.ts")}`
      .env({ ...Bun.env, AGENTKIT_STATUSLINE_FLEET: "0" })
      .quiet()
      .text();
  return Bun.stripANSI(out.trim());
});

await step("check: goal hook", async () => {
  const out =
    await $`echo '{"hook_event_name":"SessionStart","cwd":"/tmp"}' | bun ${join(ROOT, "packages/goal/src/hook.ts")}`
      .quiet()
      .nothrow();
  if (out.exitCode) throw new Error(out.stderr.toString());
  return "runs";
});

console.log(
  Bun.inspect.table(
    results.map((r) => ({
      step: r.step,
      ok: r.ok ? "✔" : "✘",
      detail: r.detail,
    })),
  ),
);
process.exitCode = results.every((r) => r.ok) ? 0 : 1;
