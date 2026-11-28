// Agent2Agent (A2A v1): the agentkit agents (researcher, builder, reviewer, browser, designer, memory, workstreams) as
// A2A agents on a local server with a durable task store — send them tasks, follow them, and work them as a worker.
import { Agent, DEFAULT_URL, ensureServer } from "@aphrody/a2a";
import type { Part, Task, TaskState } from "@aphrody/a2a/types";

const a = (name: string) => new Agent(name);

/** Agent cards of every agent on the agentkit A2A server (starts it if needed). */
export async function agents(): Promise<{ name: string; description: string; url: string }[]> {
  await ensureServer();
  const dir = (await (await fetch(`${DEFAULT_URL}/.well-known/agent-card.json`)).json()) as {
    agents: {
      name: string;
      description: string;
      supportedInterfaces: { url: string }[];
    }[];
  };
  return dir.agents.map((c) => ({
    name: c.name,
    description: c.description,
    url: c.supportedInterfaces[0]!.url,
  }));
}

/** Send a task (or a follow-up message with opts.taskId) to an agent; returns the task. */
export function send(
  agent: string,
  content: string | Part[],
  opts: {
    taskId?: string;
    contextId?: string;
    metadata?: Record<string, unknown>;
  } = {},
): Promise<Task> {
  return a(agent).send(content, opts);
}

/** One task with its status, history and artifacts. */
export function get(agent: string, taskId: string): Promise<Task> {
  return a(agent).get(taskId);
}

/** An agent's tasks, newest first, optionally by context or state (TASK_STATE_WORKING…). */
export function tasks(
  agent: string,
  filter: { contextId?: string; status?: TaskState; pageSize?: number } = {},
): Promise<Task[]> {
  return a(agent).list(filter);
}

/** Wait until a task completes, fails, is canceled or needs input. */
export function wait(agent: string, taskId: string, timeoutMs = 3_600_000): Promise<Task> {
  return a(agent).wait(taskId, timeoutMs);
}

/** Cancel a task that is not finished. */
export function cancel(agent: string, taskId: string): Promise<Task> {
  return a(agent).cancel(taskId);
}

/** Worker: take the oldest submitted task of an agent (null when the queue is empty). */
export function claim(agent: string, worker: string): Promise<Task | null> {
  return a(agent).claim(worker);
}

/** Worker: report progress — state "working" | "input-required" | "completed" | "failed", with a message. */
export function update(agent: string, taskId: string, state: string, message?: string): Promise<Task> {
  return a(agent).update(taskId, state, message);
}

/** Worker: attach an artifact (text parts by default; append=true adds parts to an existing artifactId). */
export function artifact(
  agent: string,
  taskId: string,
  content: string | Part[],
  opts: { artifactId?: string; name?: string; append?: boolean } = {},
): Promise<Task> {
  const parts = typeof content === "string" ? [{ text: content }] : content;
  return a(agent).artifact(
    taskId,
    {
      ...(opts.artifactId && { artifactId: opts.artifactId }),
      ...(opts.name && { name: opts.name }),
      parts,
    },
    opts.append,
  );
}

/** Register a new agent (e.g. a workflow workstream) so it gets a card and a task queue. */
export function register(name: string, description: string, tools?: string[]) {
  return a(name).register(description, tools);
}
