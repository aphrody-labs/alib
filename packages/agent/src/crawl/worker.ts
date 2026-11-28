// A crawl worker thread: fetches (through the Redis cache), extracts, and stores assets content-addressed.
// The coordinator owns SQLite; workers only answer messages, many in flight at once.
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { cache, type Cached } from "./cache.ts";
import { extract } from "./extract.ts";
import { render, type Engine } from "./render.ts";

declare const self: Worker;

export type Job =
  | {
      id: number;
      type: "page";
      url: string;
      etag: string | null;
      lastModified: string | null;
      agent: string;
      render: Engine | null;
    }
  | {
      id: number;
      type: "asset";
      url: string;
      agent: string;
      dir: string;
      maxBytes: number;
    };
export type Result = {
  id: number;
  ms: number;
  status: number;
  error?: string;
  retryAfter?: number;
} & Record<string, unknown>;

const http = cache();
/** One keep-alive pool for every request this worker makes. */
const session = new Bun.FetchSession();
const get = session.fetch;
const TIMEOUT = 30_000;

/** Fetch a page, preferring the cache; conditional GETs revalidate what the crawl saw last time. */
async function page(job: Extract<Job, { type: "page" }>) {
  const hit = await http.get(job.url);
  let res: Response;
  let fromCache = false;
  if (hit) {
    res = new Response(hit.body, {
      status: hit.status,
      headers: { "content-type": hit.type },
    });
    Object.defineProperty(res, "url", { value: hit.url });
    fromCache = true;
  } else {
    // Markdown first, as `agent-browser read` asks: sites that serve it give cleaner content than any extraction.
    const headers: Record<string, string> = {
      "user-agent": job.agent,
      accept: "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.8, */*;q=0.1",
    };
    if (job.etag) headers["if-none-match"] = job.etag;
    if (job.lastModified) headers["if-modified-since"] = job.lastModified;
    res = await get(job.url, { headers, signal: AbortSignal.timeout(TIMEOUT) });
  }
  const meta = {
    status: res.status,
    etag: res.headers.get("etag"),
    lastModified: res.headers.get("last-modified"),
    finalUrl: res.url || job.url,
    cached: fromCache,
  };
  const type = res.headers.get("content-type") ?? "";
  if (res.status === 429 || res.status === 503)
    return { ...meta, retryAfter: Number(res.headers.get("retry-after")) || 0 };
  const markdown = /^text\/(markdown|x-markdown)/.test(type);
  if (!res.ok || !(markdown || /html/.test(type))) {
    await res.body?.cancel();
    return meta;
  }
  const body = await res.text();
  if (!fromCache)
    await http.set(job.url, {
      status: res.status,
      url: meta.finalUrl,
      type,
      etag: meta.etag,
      lastModified: meta.lastModified,
      body,
    } satisfies Cached);
  if (markdown) {
    // keep the author's Markdown; render it to HTML only to read links, headings and images
    const extracted = await extract(
      new Response(`<html><body>${Bun.markdown.html(body)}</body></html>`, {
        headers: { "content-type": "text/html" },
      }),
      meta.finalUrl,
    );
    const title = /^#\s+(.+)$/m.exec(body)?.[1]?.trim() ?? extracted.page.headings.split("\n")[0] ?? "";
    return {
      ...meta,
      ...extracted,
      page: { ...extracted.page, title, markdown: body.trim() },
    };
  }
  let extracted = await extract(new Response(body, { headers: { "content-type": type } }), meta.finalUrl);
  // A client-rendered shell (almost no text, a JS app root): render it and extract again.
  if (
    job.render &&
    extracted.page.text.length < 200 &&
    /id="(__next|root|app)"|ng-version|data-reactroot|<noscript>[^<]*enable JavaScript/i.test(body)
  ) {
    const html = await render(job.render, meta.finalUrl).catch(() => undefined);
    if (html)
      extracted = await extract(new Response(html, { headers: { "content-type": "text/html" } }), meta.finalUrl);
  }
  return { ...meta, ...extracted };
}

/** Download an asset once per content: assets/<sha[0:2]>/<sha>.<ext>, plus image dimensions. */
async function asset(job: Extract<Job, { type: "asset" }>) {
  const res = await get(job.url, {
    headers: { "user-agent": job.agent },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const len = Number(res.headers.get("content-length") ?? 0);
  if (!res.ok || len > job.maxBytes) {
    await res.body?.cancel();
    return {
      status: res.status,
      ...(res.ok && { error: `too large (${len} B)` }),
    };
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > job.maxBytes) return { status: res.status, error: `too large (${bytes.length} B)` };
  const sha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const type = (res.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim();
  const ext =
    type
      .split("/")[1]
      ?.replace("svg+xml", "svg")
      .replace("jpeg", "jpg")
      .replace(/[^a-z0-9]/g, "") || "bin";
  const dir = join(job.dir, sha.slice(0, 2));
  const file = join(dir, `${sha}.${ext}`);
  if (!(await Bun.file(file).exists())) {
    await mkdir(dir, { recursive: true });
    await Bun.write(`${file}.tmp`, bytes);
    await rename(`${file}.tmp`, file);
  }
  let width: number | undefined;
  let height: number | undefined;
  if (type.startsWith("image/") && !type.includes("svg")) {
    try {
      const img = new Bun.Image(bytes);
      ({ width, height } = await img.metadata());
    } catch {}
  }
  return { status: res.status, sha, type, bytes: bytes.length, width, height };
}

self.onmessage = async ({ data: job }: MessageEvent<Job>) => {
  const start = performance.now();
  try {
    const out = job.type === "page" ? await page(job) : await asset(job);
    postMessage({
      id: job.id,
      ms: Math.round(performance.now() - start),
      ...out,
    } satisfies Result);
  } catch (e) {
    postMessage({
      id: job.id,
      ms: Math.round(performance.now() - start),
      status: 0,
      error: (e as Error).message,
    } satisfies Result);
  }
};
