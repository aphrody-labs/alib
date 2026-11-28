// Headless IDE (src/ide, binary agentkit-ide): a language server per project root, answering diagnostics, definition,
// references and rename, plus file ops. Lines and columns are 0-based (LSP). The binary is $AGENTKIT_IDE_BIN, then
// target/release or target/debug of this repo, then agentkit-ide on PATH. Ops run on `host` over ssh when given; there
// the binary is w.bin, $AGENTKIT_IDE_BIN or $AGENTKIT_IDE_REMOTE_BIN (no local fallback applies) and w.root is required,
// since the local cwd means nothing on another machine.
import { existsSync } from "node:fs";
import { join } from "node:path";

type Where = { root?: string; lsp?: string; host?: string; bin?: string };
type Loc = { file: string; line: number; col: number; range: unknown };
type Diag = {
  line: number;
  col: number;
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  source?: string;
  code?: unknown;
};

const REPO = join(import.meta.dir, "../../../..");
const binary = (w: Where) => {
  if (w.bin) return w.bin;
  if (w.host) {
    const b = Bun.env.AGENTKIT_IDE_REMOTE_BIN ?? Bun.env.AGENTKIT_IDE_BIN;
    if (!b)
      throw new Error(
        `agentkit-ide on ${w.host}: pass bin or set AGENTKIT_IDE_REMOTE_BIN (e.g. $APHRODY_CLUSTER_ROOT/bin/agentkit-ide)`,
      );
    return b;
  }
  return (
    Bun.env.AGENTKIT_IDE_BIN ??
    [join(REPO, "target/release/agentkit-ide"), join(REPO, "target/debug/agentkit-ide")].find(existsSync) ??
    "agentkit-ide"
  );
};

async function run<T>(
  op: string,
  args: Record<string, string | number | boolean | undefined>,
  w: Where = {},
  stdin?: string,
): Promise<T> {
  if (w.host && !w.root) throw new Error(`agentkit-ide ${op} on ${w.host}: root is required`);
  const argv = [binary(w), op, "--root", w.root ?? process.cwd()];
  if (w.lsp) argv.push("--lsp", w.lsp);
  for (const [k, v] of Object.entries(args))
    if (v !== undefined && v !== false) argv.push(`--${k}`, ...(v === true ? [] : [String(v)]));
  const cmd = w.host ? ["ssh", w.host, argv.map((a) => `'${a.replaceAll("'", `'\\''`)}'`).join(" ")] : argv;
  const p = Bun.spawn(cmd, {
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = (await new Response(p.stdout).text()).trim();
  const r = JSON.parse(out.split("\n").at(-1) || `{"error":${JSON.stringify(await new Response(p.stderr).text())}}`);
  if (r && typeof r === "object" && "error" in r && Object.keys(r).length === 1)
    throw new Error(`agentkit-ide ${op}: ${r.error}`);
  return r as T;
}

/** Diagnostics for a file from its language server (rust-analyzer runs cargo check); waits up to opts.wait_ms for them. */
export const diagnostics = (file: string, opts: Where & { wait_ms?: number } = {}) =>
  run<{ file: string; diagnostics: Diag[] }>("diagnostics", { file, wait_ms: opts.wait_ms }, opts);
/** Where the symbol at file:line:col is defined. */
export const definition = (file: string, line: number, col: number, w: Where = {}) =>
  run<Loc[]>("definition", { file, line, col }, w);
/** Every reference to the symbol at file:line:col, declaration included. */
export const references = (file: string, line: number, col: number, w: Where = {}) =>
  run<Loc[]>("references", { file, line, col }, w);
/** Rename the symbol at file:line:col across the project; returns the WorkspaceEdit and, with opts.apply, writes it to disk. */
export const rename = (file: string, line: number, col: number, name: string, opts: Where & { apply?: boolean } = {}) =>
  run<{ edit: unknown; applied: string[] | null }>("rename", { file, line, col, name, apply: opts.apply }, opts);
/** Read a file relative to the root. */
export const read = (file: string, w: Where = {}) => run<{ file: string; text: string }>("read", { file }, w);
/** Write a file relative to the root (creates directories). The text goes on stdin, so size is not bound by ARG_MAX. */
export const write = (file: string, text: string, w: Where = {}) =>
  run<{ file: string; written: boolean }>("write", { file }, w, text);
/** Files under a directory of the root, skipping dotfiles, target and node_modules. */
export const ls = (dir = ".", opts: Where & { limit?: number } = {}) =>
  run<string[]>("ls", { file: dir, limit: opts.limit }, opts);
