// A2A client for one agent of an agentkit (or any A2A v1) server; starts the local agentkit server when it is down.
import { join } from "node:path";
import { settings } from "./config.ts";
import {
  A2AError,
  ends,
  text,
  type Artifact,
  type Message,
  type Part,
  type StreamEvent,
  type Task,
  type TaskState,
} from "./types.ts";

const s = settings();
export const DEFAULT_URL = s.url ?? `http://127.0.0.1:${s.port}`;

let starting: Promise<void> | undefined;
/** Start `agentkit-a2a serve` detached if nothing answers on the default local URL. */
export async function ensureServer(url = DEFAULT_URL) {
  const up = () =>
    fetch(`${url}/healthz`, { signal: AbortSignal.timeout(500) }).then(
      (r) => r.ok,
      () => false,
    );
  if (await up()) return;
  if (url !== DEFAULT_URL || !/127\.0\.0\.1|localhost/.test(url)) throw new Error(`A2A server ${url} is not reachable`);
  starting ??= (async () => {
    Bun.spawn(["bun", join(import.meta.dir, "cli.ts"), "serve"], {
      stdio: ["ignore", "ignore", "ignore"],
      detached: true,
    }).unref();
    for (let i = 0; i < 50 && !(await up()); i++) await Bun.sleep(100);
    if (!(await up())) throw new Error("could not start the agentkit A2A server");
  })();
  await starting;
}

export class Agent {
  #id = 0;
  readonly name: string;
  readonly url: string;
  constructor(name: string, url = DEFAULT_URL) {
    this.name = name;
    this.url = url;
  }

  async rpc<T = any>(method: string, params: unknown = {}): Promise<T> {
    if (this.url === DEFAULT_URL) await ensureServer();
    const res = await fetch(`${this.url}/agents/${this.name}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++this.#id, method, params }),
    });
    const j = (await res.json()) as {
      result?: T;
      error?: { code: number; message: string; data?: unknown };
    };
    if (j.error) throw new A2AError(j.error.code, j.error.message, j.error.data);
    return j.result as T;
  }

  /** Send a message (text or parts); continues `taskId` when given. Returns the task. */
  async send(
    content: string | Part[],
    opts: {
      taskId?: string;
      contextId?: string;
      metadata?: Record<string, unknown>;
    } = {},
  ): Promise<Task> {
    const parts = typeof content === "string" ? [text(content)] : content;
    const message: Message = {
      messageId: crypto.randomUUID(),
      role: "ROLE_USER",
      parts,
      ...opts,
    };
    return (await this.rpc<{ task: Task }>("SendMessage", { message })).task;
  }
  get = (id: string, historyLength?: number) => this.rpc<Task>("GetTask", { id, historyLength });
  list = (f: { contextId?: string; status?: TaskState; pageSize?: number } = {}) =>
    this.rpc<{ tasks: Task[] }>("ListTasks", f).then((r) => r.tasks);
  cancel = (id: string) => this.rpc<Task>("CancelTask", { id });
  card = () => this.rpc("GetExtendedAgentCard");

  /** Stream a task's events (replayed from `since`) until it ends. */
  async *subscribe(id: string, since = 0, signal?: AbortSignal): AsyncGenerator<{ seq: number; event: StreamEvent }> {
    if (this.url === DEFAULT_URL) await ensureServer();
    const res = await fetch(`${this.url}/agents/${this.name}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++this.#id,
        method: "SubscribeToTask",
        params: { id, since },
      }),
      signal,
    });
    if (!res.headers.get("content-type")?.includes("event-stream")) {
      const j = (await res.json()) as {
        error?: { code: number; message: string };
      };
      throw new A2AError(j.error?.code ?? -32603, j.error?.message ?? "not a stream");
    }
    let buf = "";
    const dec = new TextDecoder();
    for await (const chunk of res.body!) {
      buf += dec.decode(chunk, { stream: true });
      for (let i; (i = buf.indexOf("\n\n")) >= 0;) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const seq = Number(/^id: (\d+)/m.exec(frame)?.[1] ?? 0);
        const data = /^data: (.*)$/m.exec(frame)?.[1];
        if (data) yield { seq, event: JSON.parse(data).result as StreamEvent };
      }
    }
  }

  /** Wait until a task is terminal or interrupted (input or auth required), or `timeoutMs` passes; returns it. */
  async wait(id: string, timeoutMs = 3_600_000): Promise<Task> {
    const t = await this.get(id);
    if (ends(t.status.state)) return t;
    try {
      for await (const { event } of this.subscribe(id, 0, AbortSignal.timeout(timeoutMs)))
        if ("statusUpdate" in event && ends(event.statusUpdate.status.state)) break;
    } catch (e) {
      if ((e as Error).name !== "TimeoutError" && (e as Error).name !== "AbortError") throw e;
    }
    return this.get(id);
  }

  // worker extension
  claim = (worker: string) => this.rpc<{ task: Task | null }>("agentkit/Claim", { worker }).then((r) => r.task);
  update = (id: string, state: TaskState | string, message?: string | Part[]) =>
    this.rpc<Task>("agentkit/UpdateStatus", {
      id,
      state,
      ...(message !== undefined && {
        message: {
          parts: typeof message === "string" ? [text(message)] : message,
        },
      }),
    });
  artifact = (id: string, a: Partial<Artifact> & { parts: Part[] }, append = false) =>
    this.rpc<Task>("agentkit/AddArtifact", { id, artifact: a, append });
  register = (description: string, tools?: string[]) =>
    this.rpc("agentkit/RegisterAgent", { name: this.name, description, tools });
}

export const agent = (name: string, url?: string) => new Agent(name, url);
