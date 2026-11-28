// A2A v1 server for many agents at once (Bun.serve): JSON-RPC 2.0 on POST /agents/<name>, SSE for the streaming
// methods, cards at /agents/<name>/.well-known/agent-card.json, and a directory card at /.well-known/agent-card.json.
// v0.3 method names (message/send, tasks/get, …) are accepted too; their streams get v0.3's `final` flag back.
import { card, route, TEAM, templates, type AgentSpec } from "./cards.ts";
import { settings } from "./config.ts";
import { Store } from "./store.ts";
import { A2AError, ends, state, type Message, type StreamEvent } from "./types.ts";

const ALIASES: Record<string, string> = {
  "message/send": "SendMessage",
  "message/stream": "SendStreamingMessage",
  "tasks/get": "GetTask",
  "tasks/list": "ListTasks",
  "tasks/cancel": "CancelTask",
  "tasks/resubscribe": "SubscribeToTask",
  "agent/getAuthenticatedExtendedCard": "GetExtendedAgentCard",
};
const STREAMING = new Set(["SendStreamingMessage", "SubscribeToTask"]);

type Rpc = {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: any;
};

export async function serve(
  opts: {
    port?: number;
    hostname?: string;
    db?: string;
    agents?: AgentSpec[];
  } = {},
) {
  const s = settings();
  const store = new Store(opts.db ?? s.db);
  const agents = new Map((opts.agents ?? (await templates())).map((a) => [a.name, a]));
  let port = 0;
  const base = (): string => `http://${opts.hostname ?? "127.0.0.1"}:${port}`;
  const agentOf = (name: string) => {
    const a = agents.get(name);
    if (!a) throw new A2AError(-32001, `no agent ${name}`);
    return a;
  };

  function message(p: any): Message {
    const m = p?.message;
    if (!m?.parts?.length) throw new A2AError(-32602, "params.message.parts is required");
    return {
      messageId: m.messageId ?? crypto.randomUUID(),
      role: m.role === "agent" || m.role === "ROLE_AGENT" ? "ROLE_AGENT" : "ROLE_USER",
      ...m,
    };
  }

  /** `team` is the squad inbox: a new task goes to the agent that owns the work (a reply keeps its task's agent). */
  function owner(agent: string, m: Message, p: any): string {
    if (agent !== TEAM) return agent;
    if (p?.message?.taskId) return store.get(p.message.taskId).metadata.agent as string;
    const a = route(agents.values(), m.parts.map((x) => ("text" in x ? x.text : "")).join(" "));
    if (!a) throw new A2AError(-32001, "no agent owns this work: send it to a named agent");
    return a.name;
  }
  const submit = (agent: string, p: any) => {
    const m = message(p);
    const to = owner(agent, m, p);
    return store.submit(to, agent === TEAM ? { ...m, metadata: { ...m.metadata, routedBy: TEAM } } : m);
  };

  function call(agent: string, method: string, p: any): unknown {
    switch (method) {
      case "SendMessage":
        return { task: submit(agent, p) };
      case "GetTask": {
        const t = store.get(p.id ?? p.name?.replace(/^tasks\//, ""));
        return p.historyLength !== undefined ? { ...t, history: t.history.slice(-p.historyLength) } : t;
      }
      case "ListTasks":
        return {
          tasks: store.list({
            agent,
            contextId: p?.contextId,
            state: p?.status ? state(p.status) : undefined,
            limit: p?.pageSize,
          }),
        };
      case "CancelTask":
        return store.cancel(p.id ?? p.name?.replace(/^tasks\//, ""));
      case "GetExtendedAgentCard":
        return card(agentOf(agent), base());
      // worker extension
      case "agentkit/Claim":
        return { task: store.claim(agent, p?.worker ?? "anonymous") };
      case "agentkit/UpdateStatus":
        return store.update(
          p.id,
          state(p.state),
          p.message
            ? {
                messageId: crypto.randomUUID(),
                role: "ROLE_AGENT",
                ...p.message,
              }
            : undefined,
        );
      case "agentkit/AddArtifact":
        return store.artifact(
          p.id,
          {
            artifactId: p.artifact?.artifactId ?? crypto.randomUUID(),
            ...p.artifact,
          },
          !!p.append,
        );
      case "agentkit/RegisterAgent":
        agents.set(p.name, {
          name: p.name,
          description: p.description ?? p.name,
          tools: p.tools,
          role: p.role,
          owns: p.owns,
        });
        return card(agents.get(p.name)!, base());
      default:
        throw new A2AError(-32601, `method not found: ${method}`);
    }
  }

  /** SSE: replay + live events of one task until it reaches a terminal or interrupted state. */
  function stream(agent: string, method: string, p: any, id: Rpc["id"], v03 = false): Response {
    const taskId = method === "SendStreamingMessage" ? submit(agent, p).id : (p.id ?? p.name?.replace(/^tasks\//, ""));
    store.get(taskId);
    let off = () => {};
    let closed = false;
    const body = new ReadableStream({
      start(c) {
        const close = () => {
          if (closed) return;
          closed = true;
          off();
          c.close();
        };
        // Replayed history may pass through interrupted states the task has since left, so only live events (and
        // the current state once the replay is done) end the stream.
        let live = false;
        const send = (seq: number, e: StreamEvent) => {
          if (closed) return;
          const end =
            live &&
            ("statusUpdate" in e ? ends(e.statusUpdate.status.state) : "task" in e && ends(e.task.status.state));
          const out = v03 && "statusUpdate" in e ? { statusUpdate: { ...e.statusUpdate, final: end } } : e;
          c.enqueue(`id: ${seq}\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: out })}\n\n`);
          if (end) close();
        };
        off = store.subscribe(taskId, Number(p.since ?? 0), send);
        live = true;
        const now = store.get(taskId).status;
        if (ends(now.state)) {
          if (v03)
            send(0, {
              statusUpdate: {
                taskId,
                contextId: store.get(taskId).contextId,
                status: now,
              },
            });
          close();
        }
      },
      cancel: () => off(),
    });
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      },
    });
  }

  const server = Bun.serve({
    port: opts.port ?? s.port,
    hostname: opts.hostname ?? "127.0.0.1",
    idleTimeout: 0,
    routes: {
      "/.well-known/agent-card.json": (): Response =>
        Response.json({
          ...card(
            {
              name: "agentkit",
              description: `agentkit agents: ${[...agents.keys()].join(", ")}`,
            },
            base(),
          ),
          agents: [...agents.values()].map((a) => card(a, base())),
        }),
      "/agents/:name/.well-known/agent-card.json": (req): Response => {
        const a = agents.get(req.params.name);
        return a ? Response.json(card(a, base())) : Response.json({ error: "no such agent" }, { status: 404 });
      },
      "/agents/:name": {
        POST: async (req) => {
          let rpc: Rpc;
          try {
            rpc = (await req.json()) as Rpc;
          } catch {
            return Response.json({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "parse error" },
            });
          }
          const method = ALIASES[rpc.method] ?? rpc.method;
          try {
            if (
              method !== "agentkit/RegisterAgent" &&
              !(req.params.name === TEAM && (method === "SendMessage" || method === "SendStreamingMessage"))
            )
              agentOf(req.params.name);
            if (STREAMING.has(method))
              return stream(req.params.name, method, rpc.params ?? {}, rpc.id, rpc.method in ALIASES);
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id ?? null,
              result: call(req.params.name, method, rpc.params ?? {}),
            });
          } catch (e) {
            const err = e instanceof A2AError ? e : new A2AError(-32603, (e as Error).message);
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id ?? null,
              error: {
                code: err.code,
                message: err.message,
                ...(err.data !== undefined && { data: err.data }),
              },
            });
          }
        },
      },
      "/healthz": () => new Response("ok"),
    },
    fetch: () => Response.json({ error: "not found" }, { status: 404 }),
  });
  port = server.port ?? 0;
  return { server, store, agents };
}
