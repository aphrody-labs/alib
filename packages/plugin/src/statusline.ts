#!/usr/bin/env bun
// Claude Code status line: model · dir (branch, dirty) · goal loop · context % · cost · cluster load.
// Input: the status line JSON on stdin. Must answer in milliseconds: git is read from .git files, the cluster load
// comes from a cache refreshed in the background at most once a minute.
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

type Input = {
  model?: { display_name?: string; id?: string };
  workspace?: { current_dir?: string; project_dir?: string };
  cwd?: string;
  cost?: { total_cost_usd?: number };
  context_window?: {
    used_percentage?: number;
    total_input_tokens?: number;
    context_window_size?: number;
  };
  output_style?: { name?: string };
};

const c = (code: number, s: string) => `\x1b[${code}m${s}\x1b[0m`;
const dim = (s: string) => c(2, s);

/** Branch from .git/HEAD without spawning git (worktrees and submodules point to their gitdir). */
export function branch(dir: string): string | undefined {
  for (let d = dir; d !== dirname(d); d = dirname(d)) {
    const dot = join(d, ".git");
    if (!existsSync(dot)) continue;
    let gitdir = dot;
    if (statSync(dot).isFile())
      gitdir = join(
        d,
        readFileSync(dot, "utf8")
          .replace(/^gitdir:\s*/, "")
          .trim(),
      );
    const head = readFileSync(join(gitdir, "HEAD"), "utf8").trim();
    return head.startsWith("ref: refs/heads/") ? head.slice(16) : head.slice(0, 7);
  }
}

/** Goal loop state of the project: iteration while active, ✔ when DONE. */
export function goal(project: string): string | undefined {
  const dir = join(project, ".claude");
  if (!existsSync(join(dir, "GOAL.md"))) return;
  if (existsSync(join(dir, "DONE"))) return c(32, "goal ✔");
  if (existsSync(join(dir, "PAUSE"))) return c(33, "goal ⏸");
  const n = existsSync(join(dir, ".loop_iter")) ? readFileSync(join(dir, ".loop_iter"), "utf8").trim() : "0";
  return c(35, `goal #${n}`);
}

const CACHE = join(Bun.env.XDG_RUNTIME_DIR ?? "/tmp", "agentkit-statusline-fleet");

/** Cluster load from the cache; refreshes it detached when older than a minute. */
function fleet(): string | undefined {
  const fresh = existsSync(CACHE) && Date.now() - statSync(CACHE).mtimeMs < 60_000;
  if (!fresh) {
    const probe = `for h in n1 n2 n3; do printf '%s=%s ' $h "$(ssh -o BatchMode=yes -o ConnectTimeout=2 $h cut -d' ' -f1 /proc/loadavg 2>/dev/null || echo -)"; done > ${CACHE}.tmp && mv ${CACHE}.tmp ${CACHE}`;
    Bun.spawn(["sh", "-c", probe], {
      stdio: ["ignore", "ignore", "ignore"],
    }).unref();
  }
  return existsSync(CACHE) ? readFileSync(CACHE, "utf8").trim() : undefined;
}

export function render(i: Input): string {
  const dir = i.workspace?.current_dir ?? i.cwd ?? process.cwd();
  const project = i.workspace?.project_dir ?? dir;
  const b = branch(dir);
  const parts = [
    c(36, i.model?.display_name ?? i.model?.id ?? "claude"),
    `${c(1, basename(dir))}${b ? dim(` ${b}`) : ""}`,
  ];
  const g = goal(project);
  if (g) parts.push(g);
  const pct = i.context_window?.used_percentage;
  if (pct !== undefined) parts.push(c(pct > 80 ? 31 : pct > 50 ? 33 : 32, `ctx ${Math.round(pct)}%`));
  if (i.cost?.total_cost_usd !== undefined) parts.push(dim(`$${i.cost.total_cost_usd.toFixed(2)}`));
  if (Bun.env.AGENTKIT_STATUSLINE_FLEET !== "0") {
    const f = fleet();
    if (f) parts.push(dim(f));
  }
  return parts.join(dim(" · "));
}

if (import.meta.main) {
  const input = (await Bun.stdin.json().catch(() => ({}))) as Input;
  console.log(render(input));
}
