#!/usr/bin/env bun
// Refresh the Claude knowledge base: re-crawl each site (conditional GETs, Markdown first), reload the GitHub repos,
// export each as a site plugin into ~/.claude/src/sites, then regenerate the agentkit plugin.
//   bun run refresh [name…]      (names from src/sources.ts; default: all)
import { $ } from "bun";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { settings } from "../../browser-crawl/src/config.ts";
import { crawl } from "../../browser-crawl/src/crawl.ts";
import { plugin } from "../../browser-crawl/src/plugin.ts";
import { Store } from "../../browser-crawl/src/store.ts";
import { logger } from "../../core/src/index.ts";
import { ingest } from "./github.ts";
import { CRAWLS, GITHUB, SITES } from "./sources.ts";

const { dir: DIR, userAgent } = settings();
const log = logger("refresh", { time: true }).info;

export async function refresh(only: string[] = []) {
  using store = new Store(DIR);
  const want = (name: string) => !only.length || only.includes(name);
  const done: Record<string, number> = {};
  for (const s of CRAWLS.filter((s) => want(s.name))) {
    const r = await crawl(store, [s.seed], {
      maxPages: s.maxPages,
      maxDepth: 12,
      concurrency: 16,
      workers: Math.max(2, Math.min(4, availableParallelism() >> 1)),
      delayMs: 100,
      agent: userAgent,
      scope: s.scope ?? [],
      refresh: true,
      assets: false,
      render: null,
      log,
    });
    log(`${s.name}: ${JSON.stringify(r)}`);
    done[s.name] = (await plugin(store, s.seed, SITES, { name: s.name, skip: s.skip })).pages;
  }
  if (want(GITHUB.name)) {
    await ingest(store, log);
    done[GITHUB.name] = (
      await plugin(store, GITHUB.seed, SITES, {
        name: GITHUB.name,
        skip: GITHUB.skip,
      })
    ).pages;
  }
  await $`${process.execPath} ${join(import.meta.dir, "../../plugin/src/gen.ts")}`;
  return done;
}

if (import.meta.main) console.log(JSON.stringify(await refresh(Bun.argv.slice(2))));
