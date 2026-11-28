// The one logger: lines on stderr (stdout stays for command output), `[ns] message key=value`, or JSON lines.
// Settings (config namespace "log"): level debug|info|warn|error|silent (AGENTKIT_LOG_LEVEL, or AGENTKIT_LOG),
// json (AGENTKIT_LOG_JSON), time: prefix HH:MM:SS (AGENTKIT_LOG_TIME).
import { config } from "./config.ts";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 } as const;
export type Level = keyof typeof LEVELS;
type Emit = (msg: string, data?: Record<string, unknown>) => void;
export type Logger = Record<Exclude<Level, "silent">, Emit> & { readonly ns: string; child(ns: string): Logger };
export type LoggerOptions = { level?: Level; json?: boolean; time?: boolean; write?: (line: string) => void };

const fmt = (v: unknown) => (typeof v === "string" && !/[\s"=]/.test(v) && v ? v : JSON.stringify(v));

/** A setting from the environment or config.toml; logging never fails over a bad one (it says so, once). */
function setting<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch (e) {
    const msg = `agentkit: ${(e as Error).message}; using ${fallback}`;
    if (!warned.has(msg)) (warned.add(msg), process.stderr.write(`${msg}\n`));
    return fallback;
  }
}
const warned = new Set<string>();

export function logger(ns: string, o: LoggerOptions = {}): Logger {
  if (o.level && !(o.level in LEVELS))
    throw new Error(`log level ${o.level}: expected one of ${Object.keys(LEVELS).join(", ")}`);
  const s = config("log", { level: "info", json: false, time: false }, { level: "AGENTKIT_LOG" });
  const level =
    o.level ??
    setting(() => {
      if (!(s.level in LEVELS))
        throw new Error(`log level ${s.level}: expected one of ${Object.keys(LEVELS).join(", ")}`);
      return s.level as Level;
    }, "info" as Level);
  const json = o.json ?? setting(() => s.json, false);
  const time = o.time ?? setting(() => s.time, false);
  const write = o.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  const emit =
    (l: Exclude<Level, "silent">): Emit =>
    (msg, data) => {
      if (LEVELS[l] < LEVELS[level]) return;
      const at = new Date().toISOString();
      if (json) return write(JSON.stringify({ at, level: l, ns, msg, ...data }));
      const kv = data ? Object.entries(data).map(([k, v]) => ` ${k}=${fmt(v)}`) : [];
      write(`${time ? `${at.slice(11, 19)} ` : ""}${l === "info" ? "" : `${l}: `}[${ns}] ${msg}${kv.join("")}`);
    };
  return {
    ns,
    debug: emit("debug"),
    info: emit("info"),
    warn: emit("warn"),
    error: emit("error"),
    child: (sub) => logger(`${ns}:${sub}`, o),
  };
}
