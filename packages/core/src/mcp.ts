// The one JSON-RPC 2.0 layer over newline-delimited streams: agentkit's MCP stdio servers (agentkit-mcp,
// graphify-mcp) answer through `server` + `serveStdio`; clients of another process's MCP (agent-browser mcp) read
// its output with `lines`.

export const MCP_PROTOCOL = "2025-11-25";

export type RpcError = { code: number; message: string; data?: unknown };
export type Message = {
  jsonrpc?: "2.0";
  id?: number | string | null;
  method?: string;
  params?: any;
  result?: unknown;
  error?: RpcError;
};
export type Reply = { jsonrpc: "2.0"; id: number | string | null; result?: unknown; error?: RpcError };

export const reply = (id: Message["id"], result: unknown): Reply => ({ jsonrpc: "2.0", id: id ?? null, result });
export const failure = (id: Message["id"], code: number, message: string): Reply => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message },
});

type Reader = { read(): Promise<{ done: boolean; value?: Uint8Array }> };
type Bytes = ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Reader;
async function* chunks(source: Bytes): AsyncGenerator<Uint8Array> {
  if (!("read" in source)) return yield* source as AsyncIterable<Uint8Array>;
  for (let r; !(r = await source.read()).done;) if (r.value) yield r.value;
}

/** Non-empty, trimmed lines of a byte stream (or a reader of one); the last line needs no newline. */
export async function* lines(source: Bytes): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of chunks(source)) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let i; (i = buffer.indexOf("\n")) >= 0;) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (line) yield line;
    }
  }
  const rest = (buffer + decoder.decode()).trim();
  if (rest) yield rest;
}

export type Tool = {
  name: string;
  description: string;
  inputSchema: object;
  /** The tool's text; a throw is reported as an `isError` result. */
  run: (args: any) => string | Promise<string>;
};
export type Resource = { uri: string; name: string; description?: string; mimeType?: string };
export type ServerSpec = {
  name: string;
  version: string;
  instructions?: string;
  tools: readonly Tool[];
  resources?: { list: readonly Resource[]; read: (uri: string) => string | Promise<string> };
};
export type Handler = (m: Message) => Promise<Reply | undefined>;

/** An MCP server's request handler: initialize, ping, tools, resources; notifications get no answer. */
export function server(spec: ServerSpec): Handler {
  const capabilities = { tools: { listChanged: false }, ...(spec.resources && { resources: { listChanged: false } }) };
  return async (m) => {
    if (m.id === undefined) return;
    switch (m.method) {
      case "initialize":
        return reply(m.id, {
          protocolVersion: m.params?.protocolVersion ?? MCP_PROTOCOL,
          capabilities,
          serverInfo: { name: spec.name, version: spec.version },
          ...(spec.instructions && { instructions: spec.instructions }),
        });
      case "ping":
        return reply(m.id, {});
      case "tools/list":
        return reply(m.id, { tools: spec.tools.map(({ run, ...t }) => t) });
      case "tools/call": {
        const tool = spec.tools.find((t) => t.name === m.params?.name);
        if (!tool) return failure(m.id, -32602, `unknown tool ${m.params?.name}`);
        try {
          return reply(m.id, { content: [{ type: "text", text: await tool.run(m.params?.arguments ?? {}) }] });
        } catch (e) {
          return reply(m.id, { content: [{ type: "text", text: (e as Error).message }], isError: true });
        }
      }
      case "resources/list":
        if (spec.resources) return reply(m.id, { resources: spec.resources.list });
        break;
      case "resources/read":
        if (spec.resources) {
          const uri = String(m.params?.uri ?? "");
          try {
            const mimeType = spec.resources.list.find((r) => r.uri === uri)?.mimeType ?? "text/plain";
            return reply(m.id, { contents: [{ uri, mimeType, text: await spec.resources.read(uri) }] });
          } catch (e) {
            return failure(m.id, -32602, (e as Error).message);
          }
        }
        break;
      case "prompts/list":
        return reply(m.id, { prompts: [] });
    }
    return failure(m.id, -32601, `method not found: ${m.method}`);
  };
}

/** Answer JSON-RPC lines on stdin: requests run concurrently, each answer is written whole on one line. */
export async function serveStdio(handle: Handler, input: AsyncIterable<Uint8Array> = Bun.stdin.stream()) {
  const write = (o: object) => process.stdout.write(`${JSON.stringify(o)}\n`);
  const pending = new Set<Promise<void>>();
  for await (const line of lines(input)) {
    let m: Message;
    try {
      m = JSON.parse(line);
    } catch {
      write(failure(null, -32700, "parse error"));
      continue;
    }
    const p = handle(m).then(
      (out) => void (out && write(out)),
      (e) => void (m.id !== undefined && write(failure(m.id, -32603, (e as Error).message))),
    );
    pending.add(p);
    void p.finally(() => pending.delete(p));
  }
  await Promise.all(pending);
}
