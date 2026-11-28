// Durable crawl state in SQLite (WAL): the frontier with leases (a crashed run's claims expire and are retried),
// pages (text, Markdown, structured data) with FTS5, links, and content-addressed assets.
import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { addColumns, open } from "@aphrody/core";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS urls(
  url TEXT PRIMARY KEY, seed TEXT NOT NULL, depth INTEGER NOT NULL, found_on TEXT,
  status INTEGER, error TEXT, fetched_at TEXT, etag TEXT, last_modified TEXT, ms INTEGER);
CREATE TABLE IF NOT EXISTS pages(
  url TEXT PRIMARY KEY, title TEXT, description TEXT, headings TEXT, text TEXT, lang TEXT, canonical TEXT, bytes INTEGER, updated_at TEXT);
CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(title, description, headings, text, content='pages', content_rowid='rowid', tokenize='porter unicode61');
CREATE TRIGGER IF NOT EXISTS pages_ai AFTER INSERT ON pages BEGIN
  INSERT INTO pages_fts(rowid,title,description,headings,text) VALUES (new.rowid,new.title,new.description,new.headings,new.text); END;
CREATE TRIGGER IF NOT EXISTS pages_ad AFTER DELETE ON pages BEGIN
  INSERT INTO pages_fts(pages_fts,rowid,title,description,headings,text) VALUES('delete',old.rowid,old.title,old.description,old.headings,old.text); END;
CREATE TRIGGER IF NOT EXISTS pages_au AFTER UPDATE ON pages BEGIN
  INSERT INTO pages_fts(pages_fts,rowid,title,description,headings,text) VALUES('delete',old.rowid,old.title,old.description,old.headings,old.text);
  INSERT INTO pages_fts(rowid,title,description,headings,text) VALUES (new.rowid,new.title,new.description,new.headings,new.text); END;
CREATE TABLE IF NOT EXISTS links(src TEXT NOT NULL, dst TEXT NOT NULL, PRIMARY KEY(src, dst)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS assets(
  url TEXT PRIMARY KEY, seed TEXT NOT NULL, page TEXT, kind TEXT, sha TEXT, type TEXT, bytes INTEGER, width INTEGER, height INTEGER,
  status INTEGER, error TEXT, fetched_at TEXT, alt TEXT);
`;
const MIGRATIONS = [
  SCHEMA,
  // columns added after v1, which databases from before user_version tracking may or may not have
  (db: Database) => {
    addColumns(db, "urls", { score: "REAL DEFAULT 0", claimed_at: "TEXT", hash: "TEXT", inlinks: "INTEGER DEFAULT 0" });
    addColumns(db, "pages", { markdown: "TEXT", data: "TEXT", hash: "TEXT" });
    db.run(`
CREATE INDEX IF NOT EXISTS urls_todo ON urls(seed, fetched_at, claimed_at, score DESC);
CREATE INDEX IF NOT EXISTS urls_hash ON urls(hash);
CREATE INDEX IF NOT EXISTS assets_todo ON assets(seed, fetched_at);`);
  },
];

/** A fetch that failed: an HTTP error, or no response for a reason other than robots.txt. */
const BROKEN = "(status >= 400 OR (status = 0 AND error != 'robots.txt'))";

export type Page = {
  url: string;
  title: string;
  description: string;
  headings: string;
  text: string;
  markdown: string;
  data: string;
  lang: string;
  canonical: string;
  bytes: number;
  hash: string;
};
export type Asset = { url: string; kind: string; alt: string };
export type Todo = {
  url: string;
  seed: string;
  depth: number;
  etag: string | null;
  last_modified: string | null;
};

/** Priority of a URL: shallow, linked-to, documentation-like and sitemap-listed pages first. */
export function score(url: string, depth: number, fromSitemap = false) {
  const p = new URL(url).pathname;
  let s = 100 - depth * 10 - Math.min(p.split("/").length * 2, 20) - Math.min(url.length / 20, 10);
  if (/\/(docs?|guides?|reference|api|learn|library|blog|articles?|resources?)(\/|$)/i.test(p)) s += 15;
  if (/[?&](page|sort|filter|utm_|ref)=/i.test(url)) s -= 30;
  if (fromSitemap) s += 10;
  return s;
}

export class Store {
  readonly db: Database;
  constructor(readonly dir: string) {
    mkdirSync(join(dir, "assets"), { recursive: true });
    this.db = open(join(dir, "crawl.db"), { migrations: MIGRATIONS });
  }

  /** Queue URLs; a URL seen again gains an in-link, which raises its priority. Returns how many were new. */
  enqueue(seed: string, depth: number, foundOn: string | null, urls: Iterable<string>, fromSitemap = false) {
    const put = this.db.prepare<{ inlinks: number }, [string, string, number, string | null, number]>(
      `INSERT INTO urls(url, seed, depth, found_on, score) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(url) DO UPDATE SET inlinks = inlinks + 1, score = score + 1, depth = min(depth, excluded.depth)
       RETURNING inlinks`,
    );
    let added = 0;
    this.db.transaction(() => {
      for (const u of urls) if (put.get(u, seed, depth, foundOn, score(u, depth, fromSitemap))!.inlinks === 0) added++;
    })();
    return added;
  }

  /** Lease the best unfetched URLs: unclaimed, or claimed by a run that died more than `leaseMs` ago. */
  claim(seed: string, limit: number, maxDepth: number, leaseMs = 10 * 60_000): Todo[] {
    const stale = new Date(Date.now() - leaseMs).toISOString();
    return this.db.transaction(() => {
      const rows = this.db
        .query<Todo, [string, number, string, number]>(
          `SELECT url, seed, depth, etag, last_modified FROM urls
           WHERE seed = ? AND fetched_at IS NULL AND depth <= ? AND (claimed_at IS NULL OR claimed_at < ?)
           ORDER BY score DESC, depth, rowid LIMIT ?`,
        )
        .all(seed, maxDepth, stale, limit);
      const mark = this.db.prepare("UPDATE urls SET claimed_at = ? WHERE url = ?");
      const now = new Date().toISOString();
      for (const r of rows) mark.run(now, r.url);
      return rows;
    })();
  }

  /** Give a claimed URL back to the frontier (rate-limited: retried later). */
  release(url: string) {
    this.db.query("UPDATE urls SET claimed_at = NULL WHERE url = ?").run(url);
  }

  pending(seed: string, maxDepth: number) {
    return this.db
      .query<{ n: number }, [string, number]>(
        "SELECT count(*) n FROM urls WHERE seed = ? AND fetched_at IS NULL AND depth <= ?",
      )
      .get(seed, maxDepth)!.n;
  }

  /** Forget fetch results so the next run revalidates everything (conditional GETs keep it cheap). */
  refresh(seed: string) {
    this.db.query("UPDATE urls SET fetched_at = NULL, claimed_at = NULL WHERE seed = ?").run(seed);
    this.db.query("UPDATE assets SET fetched_at = NULL WHERE seed = ? AND status != 200").run(seed);
  }

  done(
    url: string,
    r: {
      status: number;
      error?: string;
      etag?: string | null;
      lastModified?: string | null;
      ms: number;
      hash?: string;
    },
  ) {
    this.db
      .query(
        `UPDATE urls SET status = ?, error = ?, fetched_at = ?, claimed_at = NULL, etag = coalesce(?, etag),
           last_modified = coalesce(?, last_modified), ms = ?, hash = coalesce(?, hash) WHERE url = ?`,
      )
      .run(
        r.status,
        r.error ?? null,
        new Date().toISOString(),
        r.etag ?? null,
        r.lastModified ?? null,
        r.ms,
        r.hash ?? null,
        url,
      );
  }

  /** Another URL already holds this exact content. */
  duplicateOf(hash: string, url: string) {
    return this.db
      .query<{ url: string }, [string, string]>("SELECT url FROM pages WHERE hash = ? AND url != ? LIMIT 1")
      .get(hash, url)?.url;
  }

  page(p: Page, links: string[], assets: Asset[], seed: string) {
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO pages(url,title,description,headings,text,lang,canonical,bytes,updated_at,markdown,data,hash)
           VALUES ($url,$title,$description,$headings,$text,$lang,$canonical,$bytes,$updated_at,$markdown,$data,$hash)
           ON CONFLICT(url) DO UPDATE SET title=excluded.title, description=excluded.description, headings=excluded.headings,
             text=excluded.text, lang=excluded.lang, canonical=excluded.canonical, bytes=excluded.bytes, updated_at=excluded.updated_at,
             markdown=excluded.markdown, data=excluded.data, hash=excluded.hash`,
        )
        .run({ ...p, updated_at: new Date().toISOString() });
      const link = this.db.prepare("INSERT OR IGNORE INTO links VALUES (?, ?)");
      for (const l of links) link.run(p.url, l);
      const asset = this.db.prepare("INSERT OR IGNORE INTO assets(url, seed, page, kind, alt) VALUES (?, ?, ?, ?, ?)");
      for (const a of assets) asset.run(a.url, seed, p.url, a.kind, a.alt);
    })();
  }

  claimAssets(seed: string, limit: number) {
    return this.db
      .query<{ url: string; kind: string }, [string, number]>(
        "SELECT url, kind FROM assets WHERE seed = ? AND fetched_at IS NULL LIMIT ?",
      )
      .all(seed, limit);
  }

  asset(
    url: string,
    r: {
      status: number;
      error?: string;
      sha?: string;
      type?: string;
      bytes?: number;
      width?: number;
      height?: number;
    },
  ) {
    this.db
      .query(
        "UPDATE assets SET status = ?, error = ?, sha = ?, type = ?, bytes = ?, width = ?, height = ?, fetched_at = ? WHERE url = ?",
      )
      .run(
        r.status,
        r.error ?? null,
        r.sha ?? null,
        r.type ?? null,
        r.bytes ?? null,
        r.width ?? null,
        r.height ?? null,
        new Date().toISOString(),
        url,
      );
  }

  // ── reads: the one place the CLI, the site API (serve.ts) and agentkit.crawl query the store ──

  /** Full-text search over every page (FTS5 syntax), best first. */
  search(query: string, limit = 20) {
    return this.db
      .query<{ url: string; title: string; snippet: string }, [string, number]>(
        `SELECT pages.url, pages.title, snippet(pages_fts, 3, '«', '»', '…', 24) snippet FROM pages_fts
         JOIN pages ON pages.rowid = pages_fts.rowid WHERE pages_fts MATCH ? ORDER BY bm25(pages_fts, 10, 4, 6, 1) LIMIT ?`,
      )
      .all(query, limit);
  }

  /** One page: title, description, headings, Markdown, structured data (parsed) and outgoing links; null if absent. */
  read(url: string) {
    const p = this.db
      .query<
        Record<
          "url" | "title" | "description" | "headings" | "markdown" | "data" | "lang" | "canonical" | "updated_at",
          string
        >,
        [string]
      >(
        "SELECT url, title, description, headings, markdown, data, lang, canonical, updated_at FROM pages WHERE url = ?",
      )
      .get(url);
    if (!p) return null;
    const links = this.db.query<{ dst: string }, [string]>("SELECT dst FROM links WHERE src = ?").all(url);
    return { ...p, data: p.data ? (JSON.parse(p.data) as unknown) : null, links: links.map((l) => l.dst) };
  }

  /** Pages under a URL prefix, in URL order. */
  pages(prefix = "", limit = 100, offset = 0) {
    return this.db
      .query<{ url: string; title: string; description: string }, [string, number, number]>(
        "SELECT url, title, description FROM pages WHERE url LIKE ? || '%' ORDER BY url LIMIT ? OFFSET ?",
      )
      .all(prefix, limit, offset);
  }

  /** Per-seed frontier: URLs, fetched, ok, broken (robots.txt exclusions are not broken), leased, queued. */
  progress() {
    return this.db
      .query(
        `SELECT seed, count(*) urls, count(fetched_at) fetched, sum(status BETWEEN 200 AND 399) ok, sum(${BROKEN}) broken,
           sum(claimed_at IS NOT NULL AND fetched_at IS NULL) leased, sum(fetched_at IS NULL) queued, max(depth) depth,
           round(avg(ms)) avg_ms FROM urls GROUP BY seed`,
      )
      .all();
  }

  /** Store totals: pages, HTML MB, links, fetched assets and their MB. */
  totals() {
    return this.db
      .query(
        `SELECT (SELECT count(*) FROM pages) pages, (SELECT round(sum(bytes) / 1e6, 1) FROM pages) html_mb, (SELECT count(*) FROM links) links,
           (SELECT count(*) FROM assets WHERE sha IS NOT NULL) assets, (SELECT round(sum(bytes) / 1e6, 1) FROM assets) assets_mb`,
      )
      .get();
  }

  /** URLs that failed, by status. */
  broken(limit = 20) {
    return this.db
      .query<{ status: number; error: string | null; url: string; found_on: string | null }, [number]>(
        `SELECT status, error, url, found_on FROM urls WHERE ${BROKEN} ORDER BY status LIMIT ?`,
      )
      .all(limit);
  }

  [Symbol.dispose]() {
    this.db.close();
  }
}
