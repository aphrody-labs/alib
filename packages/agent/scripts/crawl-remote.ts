#!/usr/bin/env bun
// Run the crawler on a cluster node (fast uplink, data on XFS): bundle → copy → run detached.
//   bun run crawl:remote [--host n1] <crawl args…>     e.g. bun run remote loop https://bun.com/ https://www.cloudflare.com/
//   bun run crawl:remote --host n1 stats | search … | broken     (foreground)
import { $ } from "bun";
import { join } from "node:path";

const args = Bun.argv.slice(2);
const i = args.indexOf("--host");
const host = i >= 0 ? args.splice(i, 2)[1]! : (Bun.env.CRAWL_HOST ?? "n1");
const DIR = Bun.env.APHRODY_CRAWL_DIR ?? "/srv/cluster/crawl";
const build = join(import.meta.dir, "../build/crawl");

// The worker is its own entry point: the bundled coordinator loads ./worker.js next to cli.js.
await Bun.build({
  entrypoints: ["cli.ts", "worker.ts"].map((f) => join(import.meta.dir, "../src/crawl", f)),
  target: "bun",
  outdir: build,
  naming: "[name].js",
  minify: true,
  throw: true,
});
await $`ssh ${host} ${`sudo -n install -d -o "$USER" ${DIR}`}`;
await $`scp -q ${join(build, "cli.js")} ${join(build, "worker.js")} ${host}:${DIR}/`;

const quoted = args.map((a) => `'${a.replaceAll("'", `'\\''`)}'`).join(" ");
const env = `PATH="$HOME/.bun/bin:$PATH" CRAWL_DIR=${DIR} REDIS_URL=redis://127.0.0.1:6379`;
if (["stats", "search", "broken", "llms", "skill", "plugin"].includes(args[0] ?? ""))
  await $`ssh ${host} ${`cd ${DIR} && ${env} bun cli.js ${quoted}`}`;
else {
  // a transient systemd unit: restarted on failure, and the frontier makes each restart resume where it stopped
  const unit = `crawl-${Bun.hash.xxHash3(args.join(" ")).toString(36)}`;
  await $`ssh ${host} ${`systemctl --user stop ${unit} 2>/dev/null; systemd-run --user --unit=${unit} --working-directory=${DIR} --property=Restart=on-failure --property=RestartSec=30 --setenv=CRAWL_DIR=${DIR} --setenv=REDIS_URL=redis://127.0.0.1:6379 --setenv=PATH="$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin" bun cli.js ${quoted}`}`;
  console.log(`unit ${unit} on ${host}: ssh ${host} journalctl --user -u ${unit} -f`);
}
