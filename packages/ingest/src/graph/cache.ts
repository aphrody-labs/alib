// AST cache in bun:sqlite (graphify-out/cache/graph.sqlite), keyed by Bun.hash of
// (extractor epoch, relative path, content[, JS resolution signature]).
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { open } from "@aphrody/core";
import type { Extraction } from "./types.ts";

/** Bump when extractor output changes shape so stale entries are ignored. */
export const EXTRACTOR_EPOCH = "bun-1";

/** graph.sqlite holds the AST cache and the semantic (LLM) cache: one migration list for both. */
const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS ast (key TEXT PRIMARY KEY, rel TEXT NOT NULL, epoch TEXT NOT NULL, json TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS ast_rel ON ast(rel);
   CREATE TABLE IF NOT EXISTS semantic (key TEXT PRIMARY KEY, rel TEXT, json TEXT);`,
];
export const openCache = (path: string) => open(path, { migrations: MIGRATIONS });
/** The cache database of an output directory (graphify-out). */
export const cachePathFor = (out: string) => join(out, "cache", "graph.sqlite");

export class AstCache {
  private db: Database;
  private get: ReturnType<Database["query"]>;
  private put: ReturnType<Database["query"]>;

  constructor(path: string) {
    this.db = openCache(path);
    this.db.query("DELETE FROM ast WHERE epoch != ?").run(EXTRACTOR_EPOCH);
    this.get = this.db.query("SELECT json FROM ast WHERE key = ?");
    this.put = this.db.query("INSERT OR REPLACE INTO ast (key, rel, epoch, json) VALUES (?, ?, ?, ?)");
  }

  static key(rel: string, content: Uint8Array | string, salt = ""): string {
    return `${Bun.hash(content).toString(16)}:${Bun.hash(`${EXTRACTOR_EPOCH}\0${rel}\0${salt}`).toString(16)}`;
  }

  load(key: string): Extraction | null {
    const row = this.get.get(key) as { json: string } | null;
    return row ? (JSON.parse(row.json) as Extraction) : null;
  }

  saveMany(rows: { key: string; rel: string; result: Extraction }[]): void {
    const tx = this.db.transaction((items: typeof rows) => {
      for (const r of items) this.put.run(r.key, r.rel, EXTRACTOR_EPOCH, JSON.stringify(r.result));
    });
    tx(rows);
  }

  /** Drop entries for files no longer in the corpus and superseded entries for live files. */
  prune(live: Map<string, string>): void {
    const rows = this.db.query("SELECT key, rel FROM ast").all() as {
      key: string;
      rel: string;
    }[];
    const del = this.db.query("DELETE FROM ast WHERE key = ?");
    const tx = this.db.transaction(() => {
      for (const r of rows) if (live.get(r.rel) !== r.key) del.run(r.key);
    });
    tx();
  }

  close() {
    this.db.close();
  }
}
