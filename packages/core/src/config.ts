// The one config loader: defaults < `[namespace]` in ~/.config/agentkit/config.toml < environment. Each key `fooBar`
// of namespace `ns` reads AGENTKIT_<NS>_FOO_BAR first, then the key's legacy variables, so existing setups keep working.
// In config.toml a key is `fooBar` or `foo_bar`. Values are resolved when read (a bad value only fails the code that
// uses it; tests and long-lived servers see the current environment).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Value = string | number | boolean | undefined;

const env = (name: string) => (Bun.env[name]?.trim() ? Bun.env[name] : undefined);

export const home = () => env("HOME") ?? env("USERPROFILE") ?? homedir();
const xdg = (name: string, fallback: string) => env(name) ?? join(home(), fallback);
/** $AGENTKIT_CONFIG_DIR, else $XDG_CONFIG_HOME/agentkit, else ~/.config/agentkit. */
export const configDir = () => env("AGENTKIT_CONFIG_DIR") ?? join(xdg("XDG_CONFIG_HOME", ".config"), "agentkit");
/** $XDG_STATE_HOME/agentkit, else ~/.local/state/agentkit: databases and run history. */
export const stateDir = () => join(xdg("XDG_STATE_HOME", ".local/state"), "agentkit");
/** $XDG_CACHE_HOME/agentkit, else ~/.cache/agentkit: anything that can be rebuilt. */
export const cacheDir = () => join(xdg("XDG_CACHE_HOME", ".cache"), "agentkit");
/** `path`, unless only `legacy` exists (data written before a default moved stays in use). */
export const existing = (path: string, legacy: string) => (!existsSync(path) && existsSync(legacy) ? legacy : path);

let cached: { path: string; text: string; data: Record<string, unknown> } | undefined;
const warned = new Set<string>();
/**
 * The parsed config.toml (empty when there is none). A file that does not parse is reported once on stderr and
 * ignored: a typo there must not take down every hook and CLI that reads a setting.
 */
export function file(): Record<string, unknown> {
  const path = join(configDir(), "config.toml");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  if (cached?.path === path && cached.text === text) return cached.data;
  let data: Record<string, unknown> = {};
  try {
    data = Bun.TOML.parse(text) as Record<string, unknown>;
  } catch (e) {
    const msg = `agentkit: ignoring ${path}: ${(e as Error).message}`;
    if (!warned.has(msg)) (warned.add(msg), process.stderr.write(`${msg}\n`));
  }
  cached = { path, text, data };
  return data;
}

const snake = (k: string) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
/** The canonical variable of a key: `config("a2a", { port })` → AGENTKIT_A2A_PORT. */
export const envName = (ns: string, key: string) =>
  `AGENTKIT_${snake(ns).replaceAll("-", "_")}_${snake(key)}`.toUpperCase();

function coerce(like: Value, raw: unknown, where: string): Value {
  if (typeof like === "number") {
    const n = typeof raw === "number" ? raw : Number(String(raw).trim());
    if (Number.isNaN(n)) throw new Error(`${where}: expected a number, got ${JSON.stringify(raw)}`);
    return n;
  }
  if (typeof like === "boolean") {
    if (typeof raw === "boolean") return raw;
    const s = String(raw).trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(s)) return true;
    if (["0", "false", "no", "off"].includes(s)) return false;
    throw new Error(`${where}: expected a boolean, got ${JSON.stringify(raw)}`);
  }
  return String(raw);
}

/**
 * Settings of namespace `ns`, typed by `defaults` (a key whose default is undefined is an optional string).
 * `legacy` names older variables per key, read after the canonical one.
 */
export function config<T extends Record<string, Value>>(
  ns: string,
  defaults: T,
  legacy: { [K in keyof T]?: string | readonly string[] } = {},
): T {
  const out = {} as T;
  for (const [key, def] of Object.entries(defaults)) {
    const resolve = (): Value => {
      const names = [envName(ns, key), ...[legacy[key as keyof T] ?? []].flat()];
      const name = names.find(env);
      if (name) return coerce(def, env(name), name);
      const section = (file()[ns] ?? {}) as Record<string, unknown>;
      const k = [key, snake(key)].find((k) => section[k] !== undefined);
      return k ? coerce(def, section[k], `config.toml [${ns}] ${k}`) : def;
    };
    let value: { v: Value } | undefined;
    Object.defineProperty(out, key, { enumerable: true, get: () => (value ??= { v: resolve() }).v });
  }
  return out;
}
