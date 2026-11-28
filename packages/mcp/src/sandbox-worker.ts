// Worker side of `execute`: `code` is an async arrow function; it is called with `agentkit` and its result returned.
import * as agentkit from "./api/index.ts";

declare const self: Worker;

const show = (v: unknown) => {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return Bun.inspect(v, { depth: 4, colors: false });
  }
};

self.onmessage = async ({ data }: MessageEvent<{ code: string; maxChars: number }>) => {
  const logs: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const)
    console[level] = (...a: unknown[]) =>
      void logs.push(`${level === "log" ? "" : `[${level}] `}${a.map(show).join(" ")}`);
  const clip = (s: string) =>
    s.length > data.maxChars
      ? `${s.slice(0, data.maxChars)}\n… (${s.length - data.maxChars} more characters; return less)`
      : s;
  try {
    (globalThis as any).agentkit = agentkit;
    const fn = (0, eval)(`(${data.code})`);
    if (typeof fn !== "function")
      throw new TypeError("code must be an async arrow function, e.g. async () => agentkit.news.recent('1d')");
    const value = await fn(agentkit);
    const result =
      value === undefined
        ? "undefined"
        : clip(typeof value === "string" ? value : (JSON.stringify(value, null, 1) ?? show(value)));
    postMessage({ ok: true, result, logs: logs.map(clip) });
  } catch (e) {
    postMessage({
      ok: false,
      error: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
      logs: logs.map(clip),
    });
  }
};
