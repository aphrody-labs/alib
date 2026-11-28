// A2A v1 data model (specification/a2a.proto in aphrody-labs/A2A, ProtoJSON field names), plus the v0.3 names the
// server also accepts. Only what agentkit uses is typed; unknown fields pass through.
export const STATES = [
  "TASK_STATE_SUBMITTED",
  "TASK_STATE_WORKING",
  "TASK_STATE_INPUT_REQUIRED",
  "TASK_STATE_AUTH_REQUIRED",
  "TASK_STATE_COMPLETED",
  "TASK_STATE_FAILED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_REJECTED",
] as const;
export type TaskState = (typeof STATES)[number];
export const TERMINAL = new Set<TaskState>([
  "TASK_STATE_COMPLETED",
  "TASK_STATE_FAILED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_REJECTED",
]);
/** Interrupted states: the task waits on the caller (input) or on credentials (auth); a stream ends there too. */
export const INTERRUPTED = new Set<TaskState>(["TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED"]);
/** Whether a stream of this task ends at `s` (terminal or interrupted). */
export const ends = (s: TaskState) => TERMINAL.has(s) || INTERRUPTED.has(s);

/** v0.3 lowercase states ("working", "input-required") → v1. */
export function state(s: string): TaskState {
  const up = `TASK_STATE_${s
    .replace(/^TASK_STATE_/i, "")
    .replaceAll("-", "_")
    .toUpperCase()}`;
  if (!(STATES as readonly string[]).includes(up)) throw new A2AError(-32602, `unknown task state ${s}`);
  return up as TaskState;
}

export type Part =
  | { text: string; metadata?: Record<string, unknown> }
  | {
      raw: string;
      filename?: string;
      mediaType?: string;
      metadata?: Record<string, unknown>;
    }
  | {
      url: string;
      filename?: string;
      mediaType?: string;
      metadata?: Record<string, unknown>;
    }
  | { data: unknown; metadata?: Record<string, unknown> };

export type Role = "ROLE_USER" | "ROLE_AGENT";
export type Message = {
  messageId: string;
  role: Role;
  parts: Part[];
  taskId?: string;
  contextId?: string;
  metadata?: Record<string, unknown>;
  extensions?: string[];
  referenceTaskIds?: string[];
};
export type Artifact = {
  artifactId: string;
  name?: string;
  description?: string;
  parts: Part[];
  metadata?: Record<string, unknown>;
  extensions?: string[];
};
export type TaskStatus = {
  state: TaskState;
  message?: Message;
  timestamp: string;
};
export type Task = {
  id: string;
  contextId: string;
  status: TaskStatus;
  artifacts: Artifact[];
  history: Message[];
  metadata: Record<string, unknown> & { agent: string; claimedBy?: string };
};

/** v1 dropped v0.3's `final`: a stream ends when the task reaches a terminal or interrupted state (see `ends`).
 * The server adds `final` back for callers that used a v0.3 method name. */
export type StatusEvent = {
  taskId: string;
  contextId: string;
  status: TaskStatus;
  metadata?: Record<string, unknown>;
};
export type ArtifactEvent = {
  taskId: string;
  contextId: string;
  artifact: Artifact;
  append?: boolean;
  lastChunk?: boolean;
  metadata?: Record<string, unknown>;
};
export type StreamEvent =
  { task: Task } | { statusUpdate: StatusEvent } | { artifactUpdate: ArtifactEvent } | { message: Message };

export type AgentSkill = {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
};
export type AgentInterface = {
  url: string;
  protocolBinding: "JSONRPC" | "GRPC" | "HTTP+JSON";
  protocolVersion: string;
  tenant?: string;
};
export type AgentCard = {
  name: string;
  description: string;
  version: string;
  supportedInterfaces: AgentInterface[];
  capabilities: {
    streaming?: boolean;
    pushNotifications?: boolean;
    extendedAgentCard?: boolean;
    extensions: {
      uri: string;
      description: string;
      required: boolean;
      params?: Record<string, unknown>;
    }[];
  };
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: AgentSkill[];
  provider?: { organization: string; url: string };
  documentationUrl?: string;
  iconUrl?: string;
};

/** JSON-RPC error with an A2A code (-32001 TaskNotFound, -32002 TaskNotCancelable, -32004 UnsupportedOperation…). */
export class A2AError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export const PROTOCOL_VERSION = "1.0";
/** The worker extension: Claude agents (or any process) pull and progress tasks through these methods. */
export const WORKER_EXTENSION = "https://github.com/aphrody-labs/agentkit/a2a/worker/v1";

export const text = (t: string): Part => ({ text: t });
export const textOf = (parts: Part[] = []) =>
  parts
    .map((p) =>
      "text" in p
        ? p.text
        : "data" in p
          ? JSON.stringify(p.data)
          : `[file ${p.filename ?? ("url" in p ? p.url : (p.mediaType ?? "raw"))}]`,
    )
    .join("\n");
