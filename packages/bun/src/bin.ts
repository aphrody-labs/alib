#!/usr/bin/env bun
// `bun-plugin` (also `agentkit bun`): the plugin's runtime, AOT-compiled into one executable (bin/bun-plugin in the
// generated plugin).
import { closeSync, openSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { dispatch, logger, run, type Commands } from "../../core/src/index.ts";
import { hook } from "./hook.ts";
import { news } from "./news/cli.ts";
import { NewsDb } from "./news/db.ts";
import { SOURCES, ingest } from "./news/ingest.ts";
import { DATA } from "./paths.ts";

/** Exclusive lock file; a lock older than `staleMs` is from a dead run and is taken over. */
function lock(path: string, staleMs: number): Disposable | undefined {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      closeSync(fd);
      return { [Symbol.dispose]: () => unlinkSync(path) };
    } catch {
      const age = Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0);
      if (age < staleMs) return;
      unlinkSync(path);
    }
  }
}

export const commands: Commands = {
  hook: {
    summary: "PreToolUse(Bash) Bun-first hook, JSON on stdin",
    async run() {
      const out = await hook(await Bun.stdin.json().catch(() => null));
      if (out) console.log(JSON.stringify(out));
    },
  },
  news: {
    summary: "<stats|recent|search|show|digest> [flags]: query the news mirror",
    run: (argv) => news(argv, DATA),
  },
  ingest: {
    summary: "[--only a,b] [--max-pages N]: mirror oven-sh/bun activity into the news database",
    async run(argv) {
      const { values } = parseArgs({
        args: argv,
        options: { only: { type: "string" }, "max-pages": { type: "string" } },
      });
      using db = new NewsDb(DATA);
      using held = lock(join(DATA, "ingest.lock"), 6 * 3600_000);
      if (!held) return (logger("bun:news").warn("another ingest is running"), 0);
      const failed = await ingest(db, {
        only: values.only?.split(",") ?? [...SOURCES],
        maxPages: values["max-pages"] ? Number(values["max-pages"]) : Infinity,
      });
      return failed ? 1 : 0;
    },
  },
};

export const main = (argv: string[]) => dispatch("bun-plugin", commands, argv);

if (import.meta.main) await run(main);
