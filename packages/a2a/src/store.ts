// Durable task store (bun:sqlite, WAL): tasks as JSON documents plus an append-only event log, so a subscriber that
// reconnects with `since` replays what it missed. In-process listeners get events as they are written.
import type { Database } from "bun:sqlite";
import { open } from "../../core/src/index.ts";
import {
  A2AError,
  TERMINAL,
  type Artifact,
  type Message,
  type StreamEvent,
  type Task,
  type TaskState,
} from "./types.ts";

type Listener = (seq: number, e: StreamEvent) => void;

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, agent TEXT NOT NULL, context TEXT NOT NULL, state TEXT NOT NULL,
     doc TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS tasks_queue ON tasks(agent, state, created);
   CREATE INDEX IF NOT EXISTS tasks_context ON tasks(context);
   CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL, event TEXT NOT NULL, at TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS events_task ON events(task, seq);`,
];

export class Store {
  readonly db: Database;
  readonly #listeners = new Map<string, Set<Listener>>();

  constructor(path: string) {
    this.db = open(path, { migrations: MIGRATIONS });
  }

  get(id: string): Task {
    const row = this.db.query<{ doc: string }, [string]>("SELECT doc FROM tasks WHERE id = ?").get(id);
    if (!row) throw new A2AError(-32001, `task ${id} not found`);
    return JSON.parse(row.doc);
  }

  list(
    f: {
      agent?: string;
      contextId?: string;
      state?: TaskState;
      limit?: number;
    } = {},
  ): Task[] {
    return this.db
      .query<{ doc: string }, [string | null, string | null, string | null, number]>(
        "SELECT doc FROM tasks WHERE (?1 IS NULL OR agent = ?1) AND (?2 IS NULL OR context = ?2) AND (?3 IS NULL OR state = ?3) ORDER BY updated DESC LIMIT ?4",
      )
      .all(f.agent ?? null, f.contextId ?? null, f.state ?? null, f.limit ?? 100)
      .map((r) => JSON.parse(r.doc));
  }

  #save(t: Task, created = false) {
    const now = new Date().toISOString();
    if (created)
      this.db
        .query("INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(t.id, t.metadata.agent, t.contextId, t.status.state, JSON.stringify(t), now, now);
    else
      this.db
        .query("UPDATE tasks SET state = ?, doc = ?, updated = ? WHERE id = ?")
        .run(t.status.state, JSON.stringify(t), now, t.id);
  }

  #emit(taskId: string, e: StreamEvent) {
    const seq = Number(
      this.db
        .query("INSERT INTO events(task, event, at) VALUES (?, ?, ?)")
        .run(taskId, JSON.stringify(e), new Date().toISOString()).lastInsertRowid,
    );
    for (const l of this.#listeners.get(taskId) ?? []) l(seq, e);
    for (const l of this.#listeners.get("*") ?? []) l(seq, e);
  }

  /** A new task, or the next message of an existing one (resuming input-required). */
  submit(agent: string, message: Message): Task {
    if (message.taskId) {
      const t = this.get(message.taskId);
      if (TERMINAL.has(t.status.state)) throw new A2AError(-32002, `task ${t.id} is ${t.status.state}`);
      t.history.push(message);
      t.status = {
        state: "TASK_STATE_SUBMITTED",
        message,
        timestamp: new Date().toISOString(),
      };
      delete t.metadata.claimedBy;
      this.#save(t);
      this.#emit(t.id, {
        statusUpdate: {
          taskId: t.id,
          contextId: t.contextId,
          status: t.status,
        },
      });
      return t;
    }
    const t: Task = {
      id: crypto.randomUUID(),
      contextId: message.contextId ?? crypto.randomUUID(),
      status: {
        state: "TASK_STATE_SUBMITTED",
        timestamp: new Date().toISOString(),
      },
      artifacts: [],
      history: [{ ...message }],
      metadata: { ...(message.metadata ?? {}), agent },
    };
    t.history[0]!.taskId = t.id;
    t.history[0]!.contextId = t.contextId;
    this.#save(t, true);
    this.#emit(t.id, { task: t });
    return t;
  }

  /** Worker extension: atomically take the oldest submitted task of an agent. */
  claim(agent: string, worker: string): Task | null {
    return this.db.transaction(() => {
      const row = this.db
        .query<{ doc: string }, [string]>(
          "SELECT doc FROM tasks WHERE agent = ? AND state = 'TASK_STATE_SUBMITTED' ORDER BY created LIMIT 1",
        )
        .get(agent);
      if (!row) return null;
      const t: Task = JSON.parse(row.doc);
      t.metadata.claimedBy = worker;
      t.status = {
        state: "TASK_STATE_WORKING",
        timestamp: new Date().toISOString(),
      };
      this.#save(t);
      this.#emit(t.id, {
        statusUpdate: {
          taskId: t.id,
          contextId: t.contextId,
          status: t.status,
        },
      });
      return t;
    })();
  }

  /** Worker extension: move a task to a new state, optionally with an agent message. */
  update(id: string, s: TaskState, message?: Message): Task {
    const t = this.get(id);
    if (TERMINAL.has(t.status.state)) throw new A2AError(-32002, `task ${id} is already ${t.status.state}`);
    if (message) t.history.push({ ...message, taskId: id, contextId: t.contextId });
    t.status = {
      state: s,
      ...(message && { message }),
      timestamp: new Date().toISOString(),
    };
    this.#save(t);
    this.#emit(id, {
      statusUpdate: { taskId: id, contextId: t.contextId, status: t.status },
    });
    return t;
  }

  /** Worker extension: attach (or append to) an artifact. */
  artifact(id: string, a: Artifact, append = false): Task {
    const t = this.get(id);
    const i = t.artifacts.findIndex((x) => x.artifactId === a.artifactId);
    if (i >= 0 && append)
      t.artifacts[i] = {
        ...t.artifacts[i]!,
        parts: [...t.artifacts[i]!.parts, ...a.parts],
      };
    else if (i >= 0) t.artifacts[i] = a;
    else t.artifacts.push(a);
    this.#save(t);
    this.#emit(id, {
      artifactUpdate: {
        taskId: id,
        contextId: t.contextId,
        artifact: a,
        append,
      },
    });
    return t;
  }

  cancel(id: string): Task {
    const t = this.get(id);
    if (TERMINAL.has(t.status.state))
      throw new A2AError(-32002, `task ${id} is ${t.status.state} and cannot be canceled`);
    return this.update(id, "TASK_STATE_CANCELED");
  }

  /** Events of a task after `since` (replay), then live ones until `off()`. `taskId` "*" follows every task. */
  subscribe(taskId: string, since: number, on: Listener): () => void {
    for (const r of this.db
      .query<{ seq: number; event: string }, [string, number]>(
        "SELECT seq, event FROM events WHERE (?1 = '*' OR task = ?1) AND seq > ?2 ORDER BY seq",
      )
      .all(taskId, since))
      on(r.seq, JSON.parse(r.event));
    let set = this.#listeners.get(taskId);
    if (!set) this.#listeners.set(taskId, (set = new Set()));
    set.add(on);
    return () => set.delete(on);
  }
}
