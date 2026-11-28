// `execute`: run one async function in a fresh Worker with `agentkit` (src/api) in scope, console captured, a timeout,
// and a capped JSON result. The Worker isolates time and memory from the server; it is not a security boundary.
export type Outcome = {
  ok: boolean;
  result?: string;
  error?: string;
  logs: string[];
  ms: number;
};

const WORKER = new URL(
  import.meta.url.endsWith(".ts") ? "./sandbox-worker.ts" : "./sandbox-worker.js",
  import.meta.url,
);

export function execute(code: string, opts: { timeoutMs?: number; maxChars?: number } = {}): Promise<Outcome> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const start = performance.now();
  const worker = new Worker(WORKER, { smol: true });
  return new Promise<Outcome>((resolve) => {
    const done = (o: Omit<Outcome, "ms">) => {
      clearTimeout(timer);
      worker.terminate();
      resolve({ ...o, ms: Math.round(performance.now() - start) });
    };
    const timer = setTimeout(() => done({ ok: false, error: `timed out after ${timeoutMs} ms`, logs: [] }), timeoutMs);
    worker.onmessage = ({ data }: MessageEvent<Omit<Outcome, "ms">>) => done(data);
    worker.onerror = (e) => done({ ok: false, error: e.message, logs: [] });
    worker.postMessage({ code, maxChars: opts.maxChars ?? 24_000 });
  });
}
