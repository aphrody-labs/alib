// agent browser: browser automation (Chrome, Lightpanda, kitesurf engines) with accessibility snapshots and @eN refs.
// Calls the `agent browser` CLI (packages/agent resolves the binary); the daemon keeps one browser per session.
import { engineCommand } from "@aphrody/agent/native";

const CMD = engineCommand("browser");

/** Run any `agent browser` command (e.g. ["open", url], ["snapshot", "-i"], ["click", "@e3"]); returns its JSON result. */
export async function run(
  args: string[],
  opts: { session?: string; engine?: string; timeoutMs?: number } = {},
): Promise<any> {
  if (!CMD)
    throw new Error("agent is not built or installed (bun run --filter @aphrody/agent build:native, or set AGENT_BIN)");
  const flags = [
    ...(opts.session ? ["--session", opts.session] : []),
    ...(opts.engine ? ["--engine", opts.engine] : []),
    "--json",
  ];
  await using p = Bun.spawn([...CMD, ...flags, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: opts.timeoutMs ?? 60_000,
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`agent browser ${args[0]}: ${(err || out).trim() || `exit ${code}`}`);
  return out.trim() ? JSON.parse(out) : null;
}

/** A URL as agent-readable Markdown/text (content negotiation, .md, llms.txt), no browser launch. */
export async function read(url: string, opts: { outline?: boolean; filter?: string } = {}): Promise<any> {
  return run(["read", url, ...(opts.outline ? ["--outline"] : []), ...(opts.filter ? ["--filter", opts.filter] : [])]);
}

/** Open a URL and return the interactive accessibility snapshot (elements carry @eN refs for click/fill). */
export async function snapshot(url: string, opts: { session?: string; engine?: string } = {}): Promise<any> {
  await run(["open", url], opts);
  return run(["snapshot", "-i"], opts);
}
