#!/usr/bin/env bun
// agent-browser at site level: recursive crawl into one SQLite store, then llms.txt, skills, plugins, a site API.
//
// agentkit crawl <seed…> [--max-pages N] [--max-depth N] [--concurrency N] [--workers N] [--delay ms] [--scope prefix…]
//                        [--refresh] [--no-assets] [--render webview|chrome|lightpanda|kitesurf]
// Durable state: <crawl dir>/crawl.db (SQLite WAL) + assets/; HTTP cache: Redis. Interrupted runs resume.
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { dispatch, logger, run, type Commands } from "@aphrody/core";
import { settings } from "./config.ts";
import { crawl, type Options } from "./crawl.ts";
import { llms, skill } from "./export.ts";
import { plugin } from "./plugin.ts";
import { ENGINES, type Engine } from "./render.ts";
import { serve } from "./serve.ts";
import { Store } from "./store.ts";

const log = logger("crawl", { time: true });

const engine = (e: string): Engine => {
  if (!(ENGINES as readonly string[]).includes(e)) throw new Error(`--render must be one of ${ENGINES.join(", ")}`);
  return e as Engine;
};

const parse = (argv: string[]) =>
  parseArgs({
    args: argv,
    allowPositionals: true,
    allowNegative: true,
    options: {
      "max-pages": { type: "string", default: "50000" },
      "max-depth": { type: "string", default: "15" },
      concurrency: { type: "string", default: "32" },
      workers: {
        type: "string",
        default: String(Math.max(2, Math.min(8, availableParallelism() >> 1))),
      },
      delay: { type: "string", default: "150" },
      scope: { type: "string", multiple: true, default: [] },
      refresh: { type: "boolean", default: false },
      assets: { type: "boolean", default: true },
      render: { type: "string" },
      every: { type: "string", default: "@hourly" },
      limit: { type: "string", default: "20" },
      out: { type: "string" },
      port: { type: "string", default: "8787" },
    },
  });
type Values = ReturnType<typeof parse>["values"];

/** SIGINT/SIGTERM finish in-flight requests; a second signal exits. */
function stopper() {
  const stop = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => {
      if (stop.signal.aborted) process.exit(130);
      log.warn(`${sig}: finishing in-flight requests; the next run resumes from the frontier`);
      stop.abort();
    });
  return stop.signal;
}

const options = (v: Values, signal: AbortSignal): Options => ({
  maxPages: Number(v["max-pages"]),
  maxDepth: Number(v["max-depth"]),
  concurrency: Number(v.concurrency),
  workers: Number(v.workers),
  delayMs: Number(v.delay),
  agent: settings().userAgent,
  scope: v.scope!,
  refresh: v.refresh!,
  assets: v.assets!,
  render: v.render ? engine(v.render) : null,
  signal,
  log: log.info,
});

/** A command over the store: parsed flags and positionals, the store open for its duration. */
const withStore =
  (f: (store: Store, v: Values, args: string[], dir: string) => unknown) =>
  async (argv: string[]): Promise<unknown> => {
    const { values, positionals } = parse(argv);
    const dir = settings().dir;
    using store = new Store(dir);
    return await f(store, values, positionals, dir);
  };
const table = (rows: unknown[]) => console.log(Bun.inspect.table(rows));

export const commands: Commands = {
  loop: {
    summary: '<seed…> [--every "@hourly"]: re-crawl on a cron schedule, accumulating (cache + conditional GETs)',
    run: withStore(async (store, v, seeds) => {
      const signal = stopper();
      let current: Promise<void> = Promise.resolve();
      const once = () =>
        (current = (async () =>
          console.log(JSON.stringify(await crawl(store, seeds, { ...options(v, signal), refresh: true }))))());
      await once();
      if (signal.aborted) return;
      const job = Bun.cron(v.every!, once);
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => (job.stop(), resolve())));
      // the run a signal interrupted still writes what is in flight: the store stays open until it is done
      await current;
    }),
  },
  llms: {
    summary: "<seed> [--out dir]: llms.txt + llms-full.txt",
    run: withStore(async (store, v, [seed], dir) =>
      console.log(await llms(store, seed!, v.out ?? join(dir, "export", new URL(seed!).hostname))),
    ),
  },
  skill: {
    summary: "<seed> [--out dir]: Claude skill (SKILL.md, references/, assets/)",
    run: withStore(async (store, v, [seed], dir) =>
      console.log(await skill(store, seed!, v.out ?? join(dir, "skills"))),
    ),
  },
  plugin: {
    summary: "<seed> [--out dir]: Claude Code plugin (skill + llms.txt + agent-browser MCP + /<site>:search)",
    run: withStore(async (store, v, [seed], dir) =>
      console.log(await plugin(store, seed!, v.out ?? join(dir, "plugins"))),
    ),
  },
  serve: {
    summary: "[--port N]: the crawled sites as an API (OpenAPI at /openapi.json)",
    run: withStore(async (store, v) => {
      const server = serve(store, Number(v.port));
      log.info(`site API on ${server.url} (OpenAPI: ${server.url}openapi.json)`);
      await new Promise(() => {});
    }),
  },
  search: {
    summary: "<fts query> [--limit N]: full-text search over crawled pages",
    run: withStore((store, v, words) => {
      for (const r of store.search(words.join(" "), Number(v.limit)))
        console.log(`- ${r.title} ${r.url}\n    ${r.snippet.replaceAll(/\s+/g, " ")}`);
    }),
  },
  stats: {
    summary: "per-seed frontier and store totals",
    run: withStore((store) => (table(store.progress()), table([store.totals()]))),
  },
  broken: {
    summary: "[--limit N]: URLs that failed",
    run: withStore((store, v) => table(store.broken(Number(v.limit)))),
  },
};

const fallback = {
  usage: "<seed…>",
  summary: `crawl the seeds [--max-pages N] [--max-depth N] [--concurrency N] [--workers N] [--delay ms] [--scope prefix…] [--refresh] [--no-assets] [--render ${ENGINES.join("|")}]`,
  run: withStore(async (store, v, seeds) => {
    if (!seeds.length) {
      process.stderr.write(`usage: agentkit crawl <seed…> | ${Object.keys(commands).join(" | ")}\n`);
      return 2;
    }
    console.log(JSON.stringify(await crawl(store, seeds, options(v, stopper()))));
  }),
};

export const main = (argv: string[]) => dispatch("agentkit crawl", commands, argv, { fallback });

if (import.meta.main) await run(main);
