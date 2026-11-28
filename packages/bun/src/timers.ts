#!/usr/bin/env bun
// Auto-sync: systemd user timers derived from this table (`bun run timers` writes, reloads and enables them).
import { $ } from "bun";
import { join } from "node:path";
import { OUT, PKG } from "./paths.ts";

const BIN = join(OUT, "bin/bun-plugin");
/** The agentkit plugin generator: Bun knowledge is one part of the single plugin. */
const GEN = join(PKG, "../plugin/src/gen.ts");
const bun = process.execPath;

type Job = { description: string; exec: string[]; on: string };
export const JOBS: Record<string, Job> = {
  // Continuous: every 10 min, ingest then regenerate (gen is incremental: only changed files are written).
  "bun-news-ingest": {
    description: "Bun news: ingest oven-sh/bun and the blog, refresh the plugin",
    exec: [`-${BIN} ingest`, `${bun} ${GEN}`],
    on: "OnBootSec=3min\nOnUnitActiveSec=10min",
  },
  "bun-news-digest": {
    description: "Bun news: daily AI digest",
    exec: [`-${BIN} ingest`, `${BIN} news digest --since 24h --ai`, `${bun} ${GEN}`],
    on: "OnCalendar=*-*-* 08:00",
  },
  "bun-sync": {
    description: "Bun plugin: sync upstream and regenerate",
    exec: [`${bun} ${join(PKG, "src/sync.ts")}`],
    on: "OnBootSec=10min\nOnUnitActiveSec=1h",
  },
};

export function units(name: string, job: Job) {
  const [first, ...rest] = job.exec;
  const service = `[Unit]
Description=${job.description}
[Service]
Type=oneshot
Environment=PATH=${process.env.PATH}
${rest.length ? `ExecStartPre=${first}\nExecStart=${rest.join("\nExecStart=")}` : `ExecStart=${first}`}
`;
  const timer = `[Unit]
Description=${job.description} (timer)
[Timer]
${job.on}
Persistent=true
[Install]
WantedBy=timers.target
`;
  return { [`${name}.service`]: service, [`${name}.timer`]: timer };
}

if (import.meta.main) {
  const dir = join(Bun.env.HOME!, ".config/systemd/user");
  const files = Object.entries(JOBS).flatMap(([n, j]) => Object.entries(units(n, j)));
  await Promise.all(files.map(([f, src]) => Bun.write(join(dir, f), src)));
  await $`systemctl --user daemon-reload`;
  await $`systemctl --user enable --now ${Object.keys(JOBS).map((n) => `${n}.timer`)}`.quiet();
  console.log(`${files.length} units in ${dir}; timers: ${Object.keys(JOBS).join(", ")}`);
}
