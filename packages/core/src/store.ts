// The one way agentkit opens a bun:sqlite database: parent directory created, WAL, synchronous=NORMAL, a busy
// timeout, strict bindings, and numbered migrations tracked in PRAGMA user_version.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** SQL (may hold several statements) or a function; migration `i` moves the schema from version `i` to `i + 1`. */
export type Migration = string | ((db: Database) => void);

export type OpenOptions = {
  /** Applied in order from the database's user_version; never edit or reorder a shipped one, append. */
  migrations?: readonly Migration[];
  readonly?: boolean;
  /** Milliseconds a writer waits for a lock (default 10 s). */
  busyTimeout?: number;
  /** `$name` binds as `name`, missing parameters throw (default true). */
  strict?: boolean;
};

const memory = (path: string) => path === ":memory:" || path === "";

export function open(path: string, o: OpenOptions = {}): Database {
  const strict = o.strict ?? true;
  if (o.readonly) {
    const db = new Database(path, { readonly: true, strict });
    db.run(`PRAGMA busy_timeout = ${o.busyTimeout ?? 10_000}`);
    return db;
  }
  if (!memory(path)) mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict });
  db.run(`PRAGMA busy_timeout = ${o.busyTimeout ?? 10_000}`);
  if (!memory(path)) db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = NORMAL");
  if (o.migrations) migrate(db, o.migrations);
  return db;
}

export const version = (db: Database) =>
  db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;

/**
 * Bring the schema up to `migrations.length` in one IMMEDIATE transaction, so two processes opening a fresh database
 * at once migrate it once. A database at a newer version than the code knows is left alone. Returns the version.
 */
export function migrate(db: Database, migrations: readonly Migration[]): number {
  if (version(db) >= migrations.length) return version(db);
  db.transaction(() => {
    for (let v = version(db); v < migrations.length; v++) {
      const m = migrations[v]!;
      if (typeof m === "string") db.run(m);
      else m(db);
    }
    db.run(`PRAGMA user_version = ${migrations.length}`);
  }).immediate();
  return version(db);
}

/** Add the columns `table` lacks: for databases created before user_version tracking, whose shape varies. */
export function addColumns(db: Database, table: string, columns: Record<string, string>) {
  const have = new Set(
    db
      .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)")
      .all(table)
      .map((c) => c.name),
  );
  for (const [name, type] of Object.entries(columns))
    if (!have.has(name)) db.run(`ALTER TABLE "${table}" ADD COLUMN "${name}" ${type}`);
}
