// bun:sqlite cache: inventory, per-run sync / patch-branch / release / dead results, run history.
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { config, open as openStore, stateDir } from "../../core/src/index.ts";

export type Fork = {
  repo: string; // owner/name
  owner: string;
  archived: boolean;
  parent: string | null;
  parentBranch: string | null;
  branch: string | null; // fork default branch
  pushedAt: string | null;
  /** Last push not caused by our own merge-upstream (dead-fork detection must not count our syncs). */
  ownPushedAt: string | null;
  patches: string[]; // aphrody/* and claude/* branches
};

/** AGENTKIT_FORKS_DB (or FORKS_DB), else <state>/agentkit/forks.db. */
export const dbPath = () => config("forks", { db: join(stateDir(), "forks.db") }, { db: "FORKS_DB" }).db;

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS repos (
    repo TEXT PRIMARY KEY, owner TEXT NOT NULL, archived INTEGER NOT NULL, parent TEXT, parent_branch TEXT,
    branch TEXT, pushed_at TEXT, own_pushed_at TEXT, patches TEXT NOT NULL DEFAULT '[]', seen_at TEXT NOT NULL,
    synced_at TEXT, sync_status TEXT);
  CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
    started_at TEXT NOT NULL, finished_at TEXT, summary TEXT);
  CREATE TABLE IF NOT EXISTS syncs (run INTEGER NOT NULL, repo TEXT NOT NULL, status TEXT NOT NULL,
    http INTEGER, merge_type TEXT, message TEXT, PRIMARY KEY (run, repo));
  CREATE TABLE IF NOT EXISTS patches (run INTEGER NOT NULL, repo TEXT NOT NULL, branch TEXT NOT NULL,
    behind INTEGER, ahead INTEGER, error TEXT, PRIMARY KEY (run, repo, branch));
  CREATE TABLE IF NOT EXISTS releases (parent TEXT PRIMARY KEY, tag TEXT, name TEXT, url TEXT,
    published_at TEXT, checked_at TEXT NOT NULL)`,
];

export const open = (path = dbPath()) => openStore(path, { migrations: MIGRATIONS });
export type DB = Database;

/** Upsert one inventory row. A push landing within 15 min after our own merge-upstream keeps the previous own push. */
export function upsertFork(db: DB, f: Omit<Fork, "ownPushedAt">, now = new Date().toISOString()) {
  const prev = db
    .query("SELECT pushed_at, own_pushed_at, synced_at, sync_status FROM repos WHERE repo = ?")
    .get(f.repo) as any;
  let own = f.pushedAt;
  if (prev && f.pushedAt && prev.synced_at && (prev.sync_status === "fast-forward" || prev.sync_status === "merge")) {
    const pushed = Date.parse(f.pushedAt);
    const synced = Date.parse(prev.synced_at);
    if (pushed >= synced - 60_000 && pushed <= synced + 15 * 60_000) own = prev.own_pushed_at ?? prev.pushed_at;
  }
  if (prev && f.pushedAt === prev.pushed_at) own = prev.own_pushed_at ?? own;
  db.query(
    `INSERT INTO repos (repo, owner, archived, parent, parent_branch, branch, pushed_at, own_pushed_at, patches, seen_at)
    VALUES ($repo, $owner, $archived, $parent, $parentBranch, $branch, $pushedAt, $own, $patches, $now)
    ON CONFLICT (repo) DO UPDATE SET owner = $owner, archived = $archived, parent = $parent, parent_branch = $parentBranch,
      branch = $branch, pushed_at = $pushedAt, own_pushed_at = $own, patches = $patches, seen_at = $now`,
  ).run({
    ...f,
    archived: f.archived ? 1 : 0,
    own,
    patches: JSON.stringify(f.patches),
    now,
  });
}

export function forks(db: DB): Fork[] {
  return (db.query("SELECT * FROM repos ORDER BY repo").all() as any[]).map((r) => ({
    repo: r.repo,
    owner: r.owner,
    archived: !!r.archived,
    parent: r.parent,
    parentBranch: r.parent_branch,
    branch: r.branch,
    pushedAt: r.pushed_at,
    ownPushedAt: r.own_pushed_at,
    patches: JSON.parse(r.patches),
  }));
}

/** Drop repos not seen by the latest inventory (deleted or no longer forks). */
export function prune(db: DB, seenAt: string) {
  return db.query("DELETE FROM repos WHERE seen_at < ?").run(seenAt).changes;
}

export function startRun(db: DB, kind: string) {
  return Number(
    db.query("INSERT INTO runs (kind, started_at) VALUES (?, ?)").run(kind, new Date().toISOString()).lastInsertRowid,
  );
}
export function finishRun(db: DB, id: number, summary: unknown) {
  db.query("UPDATE runs SET finished_at = ?, summary = ? WHERE id = ?").run(
    new Date().toISOString(),
    JSON.stringify(summary),
    id,
  );
}
/** Start of the last finished run of one of `kinds` before `id`, or undefined. */
export function lastRun(db: DB, kinds: string[], id: number): string | undefined {
  const q = `SELECT started_at FROM runs WHERE finished_at IS NOT NULL AND id < ? AND kind IN (${kinds.map(() => "?").join(",")}) ORDER BY id DESC LIMIT 1`;
  return (db.query(q).get(id, ...kinds) as any)?.started_at;
}
