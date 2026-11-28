import { expect, test } from "bun:test";
import { join } from "node:path";
import { usage } from "../../core/src/index.ts";
import { commands, sentence } from "../src/main.ts";

const MAIN = join(import.meta.dir, "../src/main.ts");
const agentkit = async (...argv: string[]) => {
  await using p = Bun.spawn(["bun", MAIN, ...argv], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([p.stdout.text(), p.stderr.text(), p.exited]);
  return { stdout, stderr, code };
};

test("every package CLI and repo script is a subcommand", async () => {
  const root = (await Bun.file(join(import.meta.dir, "../../../package.json")).json()) as {
    scripts: Record<string, string>;
  };
  const repoScripts = Object.keys(root.scripts).filter((k) => /^bun scripts\/[\w.-]+\.ts$/.test(root.scripts[k]!));
  expect(repoScripts).toContain("plan");
  expect(repoScripts).toContain("ship");
  expect(repoScripts).toContain("fleet");
  expect(Object.keys(commands).sort()).toEqual(
    ["a2a", "apm", "auth", "bun", "crawl", "forks", "graph", "ingest", "mem", ...repoScripts].sort(),
  );
});

test("summaries are derived from package descriptions and script headers", () => {
  const help = usage("agentkit", commands);
  const w = Math.max(...Object.keys(commands).map((n) => n.length));
  for (const [name, c] of Object.entries(commands)) {
    const s = typeof c.summary === "function" ? c.summary() : c.summary;
    expect(s.length).toBeGreaterThan(5);
    expect(s.length).toBeLessThanOrEqual(76);
    expect(help).toContain(`  ${name.padEnd(w)}  ${s}`);
  }
  expect(sentence("One. Two.")).toBe("One");
  expect(sentence("x".repeat(100), 10)).toBe(`${"x".repeat(9)}…`);
});

test("help, unknown command", async () => {
  const help = await agentkit("--help");
  expect(help.code).toBe(0);
  expect(help.stdout).toContain("usage: agentkit <command>");
  const none = await agentkit();
  expect(none.code).toBe(2);
  const bad = await agentkit("nope");
  expect(bad.code).toBe(2);
  expect(bad.stderr).toContain("agentkit: unknown command 'nope'");
});

test("in-process subcommands get their argv and set the exit code", async () => {
  const digest = await agentkit("ingest", join(import.meta.dir, "../src"), "-o", "-");
  expect(digest.code).toBe(0);
  expect(digest.stdout).toContain("└── src/\n    └── main.ts");
  const ingestHelp = await agentkit("help", "ingest");
  expect(ingestHelp.code).toBe(0);
  expect(ingestHelp.stdout).toContain("Usage: gitingest [OPTIONS] [SOURCE]");
  const bad = await agentkit("ingest", "-s", "x");
  expect(bad.code).toBe(2);
  const forks = await agentkit("forks", "--help");
  expect(forks.stdout).toContain("usage: agentkit forks <command>");
  const bun = await agentkit("bun", "nope");
  expect(bun.code).toBe(2);
}, 30_000); // five cold subcommand starts; CI runs them next to cargo

test("spawned subcommands pass their exit code through", async () => {
  const r = await agentkit("auth", "nope");
  expect(r.code).toBe(2);
  expect(r.stderr).toContain("usage:");
});
