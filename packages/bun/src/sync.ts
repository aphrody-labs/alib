#!/usr/bin/env bun
// Upstream worktree → upstream/main, Bun canary, then regenerate the plugin.
// Never run `gh repo sync aphrody-dev/bun --source oven-sh/bun --branch main` here: that clobbers `aphrody/nojsc`.
// The fork's checked-out branch is never touched: sources come from a detached worktree.
import { $ } from "bun";
import { exists } from "node:fs/promises";
import { join } from "node:path";
import { newsDb, readNews } from "./gen/changelog.ts";
import { DATA, PKG, REPO, UPSTREAM } from "./paths.ts";

const force = Bun.argv.includes("--force");
$.nothrow();

const [upgrade] = await Promise.all([
  $`bun upgrade --canary`.quiet(),
  $`git -C ${REPO} fetch -q upstream main`.quiet(),
]);
if (upgrade.exitCode) console.error(`bun upgrade --canary failed: ${upgrade.stderr.toString().trim()}`);

const head = async () => (await $`git -C ${UPSTREAM} rev-parse HEAD`.quiet().text()).trim();
const before = (await exists(UPSTREAM)) ? await head() : "";
if (before) await $`git -C ${UPSTREAM} checkout -q --detach -f upstream/main`.throws(true);
else await $`git -C ${REPO} worktree add -q --detach ${UPSTREAM} upstream/main`.throws(true);
const after = await head();

if (before === after && !force) {
  console.log(`upstream unchanged at ${after.slice(0, 9)}`);
  process.exit(0);
}
// The latest release tag, for what is new since it (bun-types surface, Cargo crates); the generator skips that when absent.
const tag = readNews(newsDb(DATA))?.releases[0]?.labels;
if (tag) await $`git -C ${REPO} fetch -q --depth=1 upstream refs/tags/${tag}:refs/tags/${tag}`.quiet();
await $`bun install --silent`.cwd(join(PKG, "../..")).throws(true);
await $`bun ${join(PKG, "../plugin/src/gen.ts")}`.throws(true);
