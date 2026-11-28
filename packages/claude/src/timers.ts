#!/usr/bin/env bun
// Daily refresh of the Claude knowledge base as a systemd user timer, written the way packages/bun's timers are.
import { $ } from "bun";
import { join } from "node:path";
import { units } from "../../bun/src/timers.ts";

export const JOBS = {
  "claude-docs": {
    description: "Claude docs: re-crawl the Claude/Anthropic sites and repos, regenerate the site plugins",
    exec: [`${process.execPath} ${join(import.meta.dir, "refresh.ts")}`],
    on: "OnCalendar=*-*-* 05:30\nRandomizedDelaySec=15min",
  },
};

if (import.meta.main) {
  const dir = join(Bun.env.HOME!, ".config/systemd/user");
  const files = Object.entries(JOBS).flatMap(([n, j]) => Object.entries(units(n, j)));
  await Promise.all(files.map(([f, src]) => Bun.write(join(dir, f), src)));
  await $`systemctl --user daemon-reload`;
  await $`systemctl --user enable --now ${Object.keys(JOBS).map((n) => `${n}.timer`)}`.quiet();
  console.log(`${files.length} units in ${dir}; timers: ${Object.keys(JOBS).join(", ")}`);
}
