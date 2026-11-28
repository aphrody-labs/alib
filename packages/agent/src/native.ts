// The native `agent` binary behind this package's bins (`agent`, `agent-browser`, `agent-desktop`).
//
// Looked up in order: AGENT_BIN, this package's native/agent-<platform>-<arch> (a staged release build), then the
// cargo target dir (CARGO_TARGET_DIR, else the workspace's target/; release before debug). PATH is never searched:
// its `agent` is this launcher.
import { existsSync, statSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join } from "node:path";

const PACKAGE_ROOT = dirname(import.meta.dir);
const EXE = process.platform === "win32" ? ".exe" : "";

/** The engine word a bin selects: `agent-browser` runs `agent browser …`. */
export type Engine = "browser" | "desktop";

type Env = Record<string, string | undefined>;

/** The cargo workspace that holds `root`: the nearest ancestor with a Cargo.lock. */
function workspace(root: string): string | undefined {
  for (let dir = root; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "Cargo.lock"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/** Candidate paths for the native binary, most specific first. */
export function candidates(env: Env = Bun.env, root = PACKAGE_ROOT): string[] {
  const found = env.AGENT_BIN ? [env.AGENT_BIN] : [];
  found.push(join(root, "native", `agent-${process.platform}-${process.arch}${EXE}`));
  const ws = workspace(root);
  const target = env.CARGO_TARGET_DIR ?? (ws && join(ws, "target"));
  if (target) for (const profile of ["release", "debug"]) found.push(join(target, profile, `agent${EXE}`));
  return found;
}

const isFile = (path: string) => existsSync(path) && statSync(path).isFile() && statSync(path).size > 0;

/** The first candidate that is a non-empty file. */
export const nativeBinary = (env: Env = Bun.env, root = PACKAGE_ROOT) => candidates(env, root).find(isFile);

/**
 * The argv prefix that runs an engine command, for callers that drive the CLI (agentkit.browser, the crawler):
 * AGENT_<ENGINE> (a binary with the alias's argument syntax), else the native binary with the engine word, else
 * `agent-<engine>` on PATH (an alias link, or a standalone install).
 */
export function engineCommand(engine: Engine, env: Env = Bun.env, root = PACKAGE_ROOT): string[] | undefined {
  const explicit = env[`AGENT_${engine.toUpperCase()}`];
  if (explicit) return [explicit];
  const binary = nativeBinary(env, root);
  if (binary) return [binary, engine];
  const alias = Bun.which(`agent-${engine}`);
  return alias ? [alias] : undefined;
}

/** The argv the native binary runs with: the engine word, then the caller's arguments. */
export const argv = (binary: string, engine: Engine | undefined, args: string[]) => [
  binary,
  ...(engine ? [engine] : []),
  ...args,
];

/** Runs the native binary with inherited stdio and exits with its status (128 + signal when killed). */
export async function launch(engine?: Engine): Promise<never> {
  const binary = nativeBinary();
  if (!binary) {
    console.error(
      `agent: no native binary for ${process.platform}-${process.arch}. Build it with \`bun run --filter @aphrody/agent build:native\`, or set AGENT_BIN.`,
    );
    process.exit(1);
  }
  const child = Bun.spawn(argv(binary, engine, process.argv.slice(2)), { stdio: ["inherit", "inherit", "inherit"] });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
  const code = await child.exited;
  const signal = child.signalCode;
  process.exit(typeof signal === "string" ? 128 + (constants.signals[signal] ?? 0) : code);
}
