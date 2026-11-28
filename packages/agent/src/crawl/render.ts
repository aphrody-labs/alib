// JavaScript rendering for pages whose HTML is an empty app shell. Engines:
//   webview                     Bun.WebView (Chrome over CDP, in-process)
//   chrome | lightpanda | kitesurf   `agent browser` with that engine (kitesurf: Blitz + Boa, no Chrome)
// One agent browser session per worker thread keeps the browser warm between pages.
import { threadId } from "node:worker_threads";
import { engineCommand } from "../native.ts";
import { settings } from "./config.ts";

export const ENGINES = ["webview", "chrome", "lightpanda", "kitesurf"] as const;
export type Engine = (typeof ENGINES)[number];

const AGENT_BROWSER = engineCommand("browser", { ...Bun.env, AGENT_BROWSER: settings().agentBrowser });
const session = `crawl-${process.pid}-${threadId}`;

async function agentBrowser(engine: Engine, args: string[], timeoutMs: number) {
  if (!AGENT_BROWSER)
    throw new Error(
      "agent is not built or installed (bun run --filter @aphrody/agent build:native, or set AGENT_BROWSER)",
    );
  await using p = Bun.spawn([...AGENT_BROWSER, "--session", session, "--engine", engine, "--json", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
    env: { ...Bun.env, AGENT_BROWSER_ENGINE: engine },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`agent browser ${args[0]}: ${err.trim() || out.trim() || `exit ${code}`}`);
  return JSON.parse(out) as { success?: boolean; data?: any; error?: string };
}

/** Rendered DOM of `url` as HTML. */
export async function render(engine: Engine, url: string, timeoutMs = 45_000): Promise<string> {
  if (engine === "webview") {
    await using view = new Bun.WebView({
      backend: "chrome",
      width: 1280,
      height: 2000,
    });
    await view.navigate(url);
    return (await view.evaluate("document.documentElement.outerHTML")) as string;
  }
  await agentBrowser(engine, ["open", url], timeoutMs);
  const r = await agentBrowser(engine, ["eval", "document.documentElement.outerHTML"], timeoutMs);
  const html = r.data?.result ?? r.data;
  if (typeof html !== "string") throw new Error(`agent browser eval: ${r.error ?? "no HTML"}`);
  return html;
}

/** Close this worker's agent browser session. */
export async function closeRender(engine: Engine) {
  if (engine !== "webview" && AGENT_BROWSER) await agentBrowser(engine, ["close"], 10_000).catch(() => {});
}
