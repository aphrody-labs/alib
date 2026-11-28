import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addColumns,
  config,
  dispatch,
  envName,
  existing,
  logger,
  migrate,
  open,
  stateDir,
  usage,
  version,
} from "../src/index.ts";

let dir: string;
const saved = { ...Bun.env };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "core-"));
  Bun.env.AGENTKIT_CONFIG_DIR = dir;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const k of Object.keys(Bun.env)) if (!(k in saved)) delete Bun.env[k];
  Object.assign(Bun.env, saved);
});

test("open: creates the parent, WAL, busy timeout, migrations once", () => {
  const path = join(dir, "a/b/x.db");
  const migrations = [
    "CREATE TABLE t(a INTEGER); CREATE TABLE u(b TEXT)",
    (db: Database) => db.run("INSERT INTO t VALUES (1)"),
  ];
  const db = open(path, { migrations });
  expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  expect(db.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 10000 });
  expect(version(db)).toBe(2);
  db.close();
  using again = open(path, { migrations });
  expect(again.query("SELECT count(*) n FROM t").get()).toEqual({ n: 1 });
  // appending a migration runs only the new one
  expect(migrate(again, [...migrations, "INSERT INTO t VALUES (2)"])).toBe(3);
  expect(again.query("SELECT count(*) n FROM t").get()).toEqual({ n: 2 });
  // a newer database than the code is left alone
  expect(migrate(again, migrations)).toBe(3);
});

test("open: a failing migration rolls back the whole step", () => {
  using db = open(":memory:");
  expect(() => migrate(db, ["CREATE TABLE t(a)", "INSERT INTO t VALUES (1); INSERT INTO nope VALUES (1)"])).toThrow();
  expect(version(db)).toBe(0);
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 't'").get()).toBeNull();
});

test("open: readonly, and strict bindings", () => {
  const path = join(dir, "r.db");
  open(path, { migrations: ["CREATE TABLE t(a)"] }).close();
  using ro = open(path, { readonly: true });
  expect(() => ro.run("INSERT INTO t VALUES (1)")).toThrow();
  using db = open(":memory:", { migrations: ["CREATE TABLE t(a)"] });
  db.query("INSERT INTO t VALUES ($a)").run({ a: 7 });
  expect(db.query("SELECT a FROM t").get()).toEqual({ a: 7 });
});

test("addColumns adds only what is missing", () => {
  using db = open(":memory:", { migrations: ["CREATE TABLE t(a)"] });
  addColumns(db, "t", { a: "TEXT", b: "INTEGER DEFAULT 3" });
  addColumns(db, "t", { b: "INTEGER DEFAULT 3" });
  expect(db.query("SELECT name FROM pragma_table_info('t')").all()).toEqual([{ name: "a" }, { name: "b" }]);
});

test("config: default < config.toml < legacy env < canonical env, typed by the default", () => {
  const defaults = { port: 1, db: "d", verbose: false, url: undefined as string | undefined, maxPages: 5 };
  expect(config("demo", defaults)).toEqual(defaults);
  writeFileSync(join(dir, "config.toml"), '[demo]\nport = 2\ndb = "file"\nverbose = true\nmax_pages = 7\n');
  expect(config("demo", defaults)).toEqual({ port: 2, db: "file", verbose: true, url: undefined, maxPages: 7 });
  Bun.env.OLD_DB = "legacy";
  Bun.env.DEMO_URL = "http://x";
  expect(config("demo", defaults, { db: "OLD_DB", url: ["NOPE", "DEMO_URL"] })).toMatchObject({
    db: "legacy",
    url: "http://x",
  });
  Bun.env.AGENTKIT_DEMO_DB = "canonical";
  Bun.env.AGENTKIT_DEMO_PORT = "3";
  Bun.env.AGENTKIT_DEMO_VERBOSE = "0";
  expect(config("demo", defaults, { db: "OLD_DB" })).toMatchObject({ db: "canonical", port: 3, verbose: false });
  // blank is unset
  Bun.env.AGENTKIT_DEMO_PORT = "  ";
  expect(config("demo", defaults).port).toBe(2);
  // a bad value fails only the code that reads it
  Bun.env.AGENTKIT_DEMO_PORT = "x";
  const c = config("demo", defaults);
  expect(c.db).toBe("canonical");
  expect(() => c.port).toThrow("AGENTKIT_DEMO_PORT: expected a number");
  expect(envName("browser-crawl", "maxPages")).toBe("AGENTKIT_BROWSER_CRAWL_MAX_PAGES");
});

test("config: a broken config.toml is reported and ignored", () => {
  writeFileSync(join(dir, "config.toml"), "[demo\n");
  expect(config("demo", { a: 1 }).a).toBe(1);
});

test("dirs: XDG_STATE_HOME, and data left at a legacy path", () => {
  Bun.env.XDG_STATE_HOME = "/s";
  expect(stateDir()).toBe("/s/agentkit");
  writeFileSync(join(dir, "old"), "");
  expect(existing(join(dir, "new"), join(dir, "old"))).toBe(join(dir, "old"));
  writeFileSync(join(dir, "new"), "");
  expect(existing(join(dir, "new"), join(dir, "old"))).toBe(join(dir, "new"));
  expect(existing(join(dir, "a"), join(dir, "b"))).toBe(join(dir, "a"));
});

test("logger: level, text and JSON lines", () => {
  const lines: string[] = [];
  const write = (l: string) => lines.push(l);
  const log = logger("x", { write });
  log.debug("hidden");
  log.info("hello", { n: 1, s: "a b" });
  log.warn("careful");
  log.child("y").error("bad");
  expect(lines).toEqual(['[x] hello n=1 s="a b"', "warn: [x] careful", "error: [x:y] bad"]);
  Bun.env.AGENTKIT_LOG = "error";
  lines.length = 0;
  logger("x", { write }).warn("hidden");
  expect(lines).toEqual([]);
  logger("x", { write, json: true, level: "debug" }).debug("d", { k: true });
  expect(JSON.parse(lines[0]!)).toMatchObject({ level: "debug", ns: "x", msg: "d", k: true });
  expect(() => logger("x", { level: "loud" as never })).toThrow("log level loud");
  // a bad setting never breaks logging: info, with a note
  Bun.env.AGENTKIT_LOG = "loud";
  lines.length = 0;
  logger("x", { write }).info("still");
  expect(lines).toEqual(["[x] still"]);
});

test("dispatch: commands, help, flags first, unknown, fallback, exit codes", async () => {
  const seen: string[][] = [];
  const out: string[] = [];
  const commands = {
    go: { summary: "go somewhere", run: (a: string[]) => (seen.push(a), 3) },
    stay: { summary: () => "derived", help: true, run: (a: string[]) => void seen.push(["stay", ...a]) },
  };
  const write = (s: string) => out.push(s);
  expect(await dispatch("p", commands, ["go", "a", "--b"], { write })).toBe(3);
  expect(await dispatch("p", commands, ["stay"], { write })).toBe(0);
  // help: forwarded to a command that prints its own, else the summary (the command never runs)
  expect(await dispatch("p", commands, ["help", "stay"], { write })).toBe(0);
  expect(await dispatch("p", commands, ["help", "go"], { write })).toBe(0);
  expect(out).toEqual(["p go go somewhere"]);
  expect(seen).toEqual([["a", "--b"], ["stay"], ["stay", "--help"]]);
  out.length = 0;
  // flags before the command
  expect(await dispatch("p", commands, ["--limit", "1", "go", "x"], { write })).toBe(3);
  expect(seen.at(-1)).toEqual(["--limit", "1", "x"]);
  expect(await dispatch("p", commands, ["--help"], { write })).toBe(0);
  expect(out[0]).toBe(usage("p", commands));
  expect(out[0]).toContain("  go    go somewhere\n  stay  derived");
  expect(await dispatch("p", commands, [], { write })).toBe(2);
  expect(await dispatch("p", commands, ["nope"], { write })).toBe(2);
  expect(await dispatch("p", commands, ["--x"], { write })).toBe(2);
  const fallback = { usage: "<x…>", summary: "default", run: (a: string[]) => (seen.push(["fb", ...a]), 5) };
  expect(await dispatch("p", commands, ["https://x", "y"], { write, fallback })).toBe(5);
  expect(seen.at(-1)).toEqual(["fb", "https://x", "y"]);
  expect(await dispatch("p", commands, ["--flag", "z"], { write, fallback })).toBe(5);
  expect(seen.at(-1)).toEqual(["fb", "--flag", "z"]);
  expect(await dispatch("p", commands, ["--flag", "1", "go"], { write, fallback })).toBe(3);
  expect(await dispatch("p", commands, [], { write, fallback })).toBe(5);
  expect(await dispatch("p", commands, ["-h"], { write, fallback })).toBe(0);
});
