// oven-sh/bun news: the local SQLite + FTS5 mirror of PRs, issues, commits, discussions, releases and the blog.
import { NewsDb } from "@aphrody/bun/news/db";
import { DATA } from "@aphrody/bun/paths";

export type Item = {
  kind: string;
  number: number | null;
  title: string;
  url: string;
  state: string | null;
  author: string | null;
  updated_at: string;
};
const COLS = "kind, number, title, url, state, author, updated_at";
let db: NewsDb | undefined;
const open = () => (db ??= new NewsDb(DATA));

/** Full-text search Bun's GitHub history and blog (FTS5 syntax: AND, OR, NOT, "phrase", prefix*). */
export function search(query: string, opts: { kind?: string; limit?: number } = {}): (Item & { snippet: string })[] {
  return open()
    .db.query(
      `SELECT ${COLS.split(", ")
        .map((c) => `items.${c}`)
        .join(
          ", ",
        )}, snippet(items_fts, 1, '«', '»', '…', 16) snippet FROM items_fts JOIN items ON items.rowid = items_fts.rowid
       WHERE items_fts MATCH ?1 AND (?2 IS NULL OR kind = ?2) ORDER BY bm25(items_fts), items.updated_at DESC LIMIT ?3`,
    )
    .all(query, opts.kind ?? null, opts.limit ?? 20) as (Item & {
    snippet: string;
  })[];
}

/** Items updated since an ISO date (or "7d", "24h"), newest first. */
export function recent(since = "7d", opts: { kind?: string; limit?: number } = {}): Item[] {
  const m = /^(\d+)([hdw])$/.exec(since);
  const from = m
    ? new Date(Date.now() - Number(m[1]) * { h: 36e5, d: 864e5, w: 6048e5 }[m[2] as "h"]).toISOString()
    : since;
  return open()
    .db.query(
      `SELECT ${COLS} FROM items WHERE updated_at >= ?1 AND (?2 IS NULL OR kind = ?2) ORDER BY updated_at DESC LIMIT ?3`,
    )
    .all(from, opts.kind ?? null, opts.limit ?? 50) as Item[];
}

/** One PR, issue, discussion, release or commit with its body. */
export function show(
  kind: string,
  numberOrId: number | string,
): (Item & { body: string; labels: string; extra: unknown }) | null {
  const r = open()
    .db.query(
      `SELECT ${COLS}, body, labels, extra FROM items WHERE kind = ?1 AND (number = ?2 OR id = ?3) ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(kind, Number(numberOrId) || -1, String(numberOrId)) as any;
  return r ? { ...r, extra: JSON.parse(r.extra || "{}") } : null;
}
