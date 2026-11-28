import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { open } from "@aphrody/core";

export const KINDS = ["pr", "issue", "discussion", "commit", "release", "blog"] as const;
export type Kind = (typeof KINDS)[number];

export type Item = {
  id: string;
  kind: Kind;
  number: number | null;
  title: string;
  body: string;
  author: string | null;
  state: string | null;
  url: string;
  labels: string;
  created_at: string;
  updated_at: string;
  extra: string;
};

/** A row as the CLI prints it. */
export class Row {
  declare kind: Kind;
  declare number: number | null;
  declare title: string;
  declare body: string;
  declare author: string | null;
  declare state: string | null;
  declare url: string;
  declare labels: string;
  declare created_at: string;
  declare updated_at: string;
  declare extra: string;
  declare snip?: string;
  get line() {
    return `- [${this.kind}${this.number ? ` #${this.number}` : ""}] ${this.title} — ${this.author ?? "?"}${this.state ? ` (${this.state})` : ""} ${this.url}`;
  }
}

export type Cursor = {
  kind: string;
  cursor: string | null;
  backfilled: number;
  watermark: string | null;
};

const MIGRATIONS = [
  `
CREATE TABLE IF NOT EXISTS items(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, number INTEGER, title TEXT, body TEXT, author TEXT,
  state TEXT, url TEXT, labels TEXT, created_at TEXT, updated_at TEXT, extra TEXT);
CREATE INDEX IF NOT EXISTS items_kind_upd ON items(kind, updated_at);
CREATE INDEX IF NOT EXISTS items_created ON items(created_at);
CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(title, body, labels, content='items', content_rowid='rowid', tokenize='porter unicode61');
CREATE TRIGGER IF NOT EXISTS items_ai AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid,title,body,labels) VALUES (new.rowid,new.title,new.body,new.labels); END;
CREATE TRIGGER IF NOT EXISTS items_ad AFTER DELETE ON items BEGIN
  INSERT INTO items_fts(items_fts,rowid,title,body,labels) VALUES('delete',old.rowid,old.title,old.body,old.labels); END;
CREATE TRIGGER IF NOT EXISTS items_au AFTER UPDATE ON items BEGIN
  INSERT INTO items_fts(items_fts,rowid,title,body,labels) VALUES('delete',old.rowid,old.title,old.body,old.labels);
  INSERT INTO items_fts(rowid,title,body,labels) VALUES (new.rowid,new.title,new.body,new.labels); END;
CREATE TABLE IF NOT EXISTS sync(kind TEXT PRIMARY KEY, cursor TEXT, backfilled INTEGER DEFAULT 0, watermark TEXT, updated TEXT);
`,
];

export class NewsDb {
  readonly db: Database;
  /** Insert or refresh items in one transaction; unchanged `updated_at` leaves the row (and FTS) alone. */
  readonly upsert: (rows: Item[]) => void;

  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(join(dir, "digests"), { recursive: true });
    this.db = open(join(dir, "bun-news.db"), { migrations: MIGRATIONS });
    const put = this.db.prepare<void, Item>(
      `INSERT INTO items VALUES ($id,$kind,$number,$title,$body,$author,$state,$url,$labels,$created_at,$updated_at,$extra)
       ON CONFLICT(id) DO UPDATE SET title=excluded.title, body=excluded.body, state=excluded.state, labels=excluded.labels,
         updated_at=excluded.updated_at, extra=excluded.extra
       WHERE excluded.updated_at IS NOT items.updated_at`,
    );
    this.upsert = this.db.transaction((rows: Item[]) => {
      for (const r of rows) put.run(r);
    });
  }

  cursor(kind: string): Cursor {
    return (
      this.db
        .query<Cursor, [string]>("SELECT kind, cursor, backfilled, watermark FROM sync WHERE kind = ?")
        .get(kind) ?? {
        kind,
        cursor: null,
        backfilled: 0,
        watermark: null,
      }
    );
  }
  save(c: Cursor) {
    this.db
      .query("INSERT OR REPLACE INTO sync VALUES (?, ?, ?, ?, ?)")
      .run(c.kind, c.cursor, c.backfilled, c.watermark, new Date().toISOString());
  }

  rows(sql: string, ...params: (string | number | null)[]) {
    return this.db
      .query(sql)
      .as(Row)
      .all(...params);
  }
  row(sql: string, ...params: (string | number | null)[]) {
    return this.db
      .query(sql)
      .as(Row)
      .get(...params);
  }

  [Symbol.dispose]() {
    this.db.close();
  }
}
