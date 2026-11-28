#!/usr/bin/env bun
// agentkit <command> [args…]: one CLI over the package CLIs (run in-process) and the tools that stay separate
// processes (claude-mem, the repo scripts). A command's summary is the first sentence of its
// package description or script header.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dispatch, run, type Command, type Commands } from "../../core/src/index.ts";

export const ROOT = join(import.meta.dir, "../../..");

/** First sentence, at most `max` characters. */
export function sentence(text: string, max = 76): string {
  const s = text
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=\.)\s/)[0]!
    .replace(/\.$/, "");
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const describe = (rel: string) => () => sentence(JSON.parse(read(join("packages", rel, "package.json"))).description);
/** The leading `//` comment block of a script. */
const header = (rel: string) => () =>
  sentence(
    read(rel)
      .split("\n")
      .filter((l) => !l.startsWith("#!"))
      .reduce<{ lines: string[]; done: boolean }>(
        (acc, l) => {
          if (!acc.done && l.startsWith("//")) acc.lines.push(l.replace(/^\/\/\s?/, ""));
          else acc.done ||= acc.lines.length > 0 || l.trim() !== "";
          return acc;
        },
        { lines: [], done: false },
      )
      .lines.join(" "),
  );

/** A command that runs as its own process, sharing the terminal; its exit code is ours. */
const spawn =
  (cmd: () => string[]): Command["run"] =>
  async (argv) => {
    const [bin, ...args] = cmd();
    if (!Bun.which(bin!)) throw new Error(`${bin} is not installed`);
    const ignore = () => {}; // the child gets the terminal's signals; wait for it to finish
    process.on("SIGINT", ignore);
    try {
      return await Bun.spawn([bin!, ...args, ...argv], { stdio: ["inherit", "inherit", "inherit"] }).exited;
    } finally {
      process.off("SIGINT", ignore);
    }
  };
const bun = (rel: string) => spawn(() => [process.execPath, join(ROOT, rel)]);

/** The repo scripts: every root package.json script that is `bun scripts/<name>.ts`, under the script's name. */
export function scripts(): Commands {
  const all = JSON.parse(read("package.json")).scripts as Record<string, string>;
  return Object.fromEntries(
    Object.entries(all).flatMap(([name, cmd]) => {
      const rel = /^bun (scripts\/[\w.-]+\.ts)$/.exec(cmd)?.[1];
      return rel ? [[name, { summary: header(rel), run: bun(rel) }]] : [];
    }),
  );
}

export const commands: Commands = {
  a2a: { summary: describe("a2a"), help: true, run: async (a) => (await import("../../a2a/src/cli.ts")).main(a) },
  apm: { summary: describe("apm"), help: true, run: async (a) => (await import("../../apm/src/cli.ts")).main(a) },
  auth: { summary: describe("auth"), help: true, run: bun("packages/auth/src/cli.ts") },
  bun: { summary: describe("bun"), help: true, run: async (a) => (await import("../../bun/src/bin.ts")).main(a) },
  crawl: {
    summary: header("packages/agent/src/crawl/cli.ts"),
    help: true,
    run: async (a) => (await import("../../agent/src/crawl/cli.ts")).main(a),
  },
  forks: { summary: describe("forks"), help: true, run: async (a) => (await import("../../forks/src/cli.ts")).main(a) },
  graph: {
    summary: header("packages/ingest/src/graph/cli.ts"),
    help: true,
    async run(a) {
      await (await import("../../ingest/src/graph/cli.ts")).main(a);
      // like graphify's own entry: tearing down thousands of native ast-grep nodes at exit is wasted work
      process.exit();
    },
  },
  ingest: {
    summary: describe("ingest"),
    help: true,
    run: async (a) => (await import("../../ingest/src/cli.ts")).main(a),
  },
  // claude-mem from source, the way the plugin runs it (packages/mem/src/main.ts)
  mem: {
    summary: describe("mem"),
    help: true,
    run: spawn(() => [process.execPath, "--cwd", join(ROOT, "packages/mem"), join(ROOT, "packages/mem/src/main.ts")]),
  },
  ...scripts(),
};

export const main = (argv: string[]) => dispatch("agentkit", commands, argv);

if (import.meta.main) await run(main);
