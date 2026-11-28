#!/usr/bin/env bun
// The agent-browser dashboard: a static SPA from dashboard/index.html, bundled by Bun with Tailwind, written to
// dashboard/out/ (the agent-browser crate embeds that directory and serves it from `/`).
//
//   bun scripts/dashboard.ts          production build (minified)
//   bun scripts/dashboard.ts --dev    unminified build, rebuilt on change, served with /api proxied to DAEMON_URL
import { cp, rm } from "node:fs/promises";
import { watch } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import tailwind from "bun-plugin-tailwind";

const root = resolve(import.meta.dir, "../dashboard");
const outdir = join(root, "out");

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: { dev: { type: "boolean", default: false }, port: { type: "string", default: "3000" } },
});

async function build(dev: boolean): Promise<boolean> {
  const started = Bun.nanoseconds();
  await rm(outdir, { recursive: true, force: true });
  const result = await Bun.build({
    entrypoints: [join(root, "index.html")],
    root,
    outdir,
    target: "browser",
    publicPath: "/",
    minify: !dev,
    splitting: true,
    sourcemap: dev ? "linked" : "none",
    define: { "process.env.NODE_ENV": JSON.stringify(dev ? "development" : "production") },
    plugins: [tailwind],
    throw: false,
  });
  for (const log of result.logs) console.error(log);
  if (!result.success) return false;
  await cp(join(root, "public"), outdir, { recursive: true });

  const bytes = result.outputs.reduce((sum, output) => sum + output.size, 0);
  const ms = ((Bun.nanoseconds() - started) / 1e6).toFixed(0);
  console.log(`dashboard: ${result.outputs.length} files, ${(bytes / 1024).toFixed(0)} KiB → ${outdir} (${ms} ms)`);
  return true;
}

if (!values.dev) {
  if (!(await build(false))) process.exit(1);
} else {
  const daemon = process.env.DAEMON_URL || "http://localhost:4848";
  await build(true);

  let pending: ReturnType<typeof setTimeout> | undefined;
  watch(root, { recursive: true }, (_event, file) => {
    if (!file || file.startsWith("out")) return;
    clearTimeout(pending);
    pending = setTimeout(() => void build(true), 100);
  });

  const server = Bun.serve({
    port: Number(values.port),
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/api/")) {
        const headers = new Headers(request.headers);
        headers.delete("host");
        return fetch(new URL(url.pathname + url.search, daemon), {
          method: request.method,
          headers,
          body: request.body,
          redirect: "manual",
        }).catch((error: unknown) => new Response(`daemon ${daemon} unreachable: ${error}\n`, { status: 502 }));
      }
      const file = Bun.file(join(outdir, url.pathname));
      if (!url.pathname.endsWith("/") && (await file.exists())) return new Response(file);
      // The SPA answers every other path, as the daemon does.
      return new Response(Bun.file(join(outdir, "index.html")));
    },
  });
  console.log(`dashboard dev: ${server.url} (api → ${daemon})`);
}
