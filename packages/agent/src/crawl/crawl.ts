// Coordinator: owns SQLite, schedules the frontier by priority, spaces requests per origin (adapting to 429/503),
// and fans the fetching + extraction out to a pool of Worker threads with many requests in flight each.
import { normalize, sitemap } from "./extract.ts";
import { robots, type Robots } from "./robots.ts";
import type { Store } from "./store.ts";
import type { Job, Result } from "./worker.ts";

export type Options = {
  maxPages: number;
  maxDepth: number;
  /** Requests in flight across all workers. */
  concurrency: number;
  /** Worker threads (fetch + HTML parsing run there). */
  workers: number;
  /** Base gap between two requests to one origin; robots.txt Crawl-delay and 429s raise it. */
  delayMs: number;
  agent: string;
  /** Extra URL prefixes in scope besides each seed's own directory. */
  scope: string[];
  refresh: boolean;
  /** Download images, icons and media that pages reference. */
  assets: boolean;
  /** Render client-side apps when the HTML has no content: Bun.WebView, or agent-browser with that engine. */
  render: import("./render.ts").Engine | null;
  log?: (msg: string) => void;
  signal?: AbortSignal;
};

/** A seed's scope is its directory: `https://x.com/fr-fr/` → that prefix, `https://x.com` → the whole origin. */
export const scopeOf = (seed: string) => {
  const u = new URL(seed);
  return u.origin + u.pathname.slice(0, u.pathname.lastIndexOf("/") + 1);
};

const SKIP_EXT =
  /\.(png|jpe?g|gif|webp|avif|svg|ico|pdf|zip|gz|tgz|xz|mp4|webm|mp3|woff2?|ttf|otf|css|js|mjs|map|wasm|dmg|exe|msi|json|xml|txt)$/i;
const ASSET_KINDS = new Set(["image", "og-image", "icon", "apple-touch-icon", "shortcut icon", "video"]);
const ASSET_MAX = 25 << 20;

/** A pool of worker threads; each job resolves when its worker answers. */
class Pool {
  readonly #workers: { w: Worker; load: number }[];
  readonly #pending = new Map<number, { resolve: (r: Result) => void; slot: { load: number } }>();
  #id = 0;
  constructor(n: number) {
    const url = new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url);
    this.#workers = Array.from({ length: n }, () => {
      const slot = { w: new Worker(url, { smol: true }), load: 0 };
      slot.w.onmessage = ({ data }: MessageEvent<Result>) => {
        const p = this.#pending.get(data.id);
        if (!p) return;
        this.#pending.delete(data.id);
        p.slot.load--;
        p.resolve(data);
      };
      return slot;
    });
  }
  run<J extends Omit<Job, "id">>(job: J): Promise<Result> {
    const slot = this.#workers.reduce((a, b) => (b.load < a.load ? b : a));
    const id = ++this.#id;
    slot.load++;
    return new Promise((resolve) => {
      this.#pending.set(id, { resolve, slot });
      slot.w.postMessage({ ...job, id });
    });
  }
  close() {
    for (const { w } of this.#workers) w.terminate();
  }
}

/** Per-origin pacing: each origin gets the next slot `delay` after the previous one; 429/503 multiply the delay. */
class Pacer {
  readonly #next = new Map<string, number>();
  readonly #delay = new Map<string, number>();
  constructor(readonly base: number) {}
  floor(origin: string, ms: number) {
    this.#delay.set(origin, Math.max(this.#delay.get(origin) ?? this.base, ms));
  }
  async wait(origin: string) {
    const d = this.#delay.get(origin) ?? this.base;
    const now = Date.now();
    const at = Math.max(now, this.#next.get(origin) ?? 0);
    this.#next.set(origin, at + d);
    if (at > now) await Bun.sleep(at - now);
  }
  backoff(origin: string, retryAfterS = 0) {
    const d = Math.min(Math.max((this.#delay.get(origin) ?? this.base) * 2, retryAfterS * 1000, 1000), 120_000);
    this.#delay.set(origin, d);
    this.#next.set(origin, Date.now() + d);
  }
  ok(origin: string) {
    const d = this.#delay.get(origin);
    if (d && d > this.base) this.#delay.set(origin, Math.max(this.base, d * 0.9));
  }
}

export async function crawl(store: Store, seeds: string[], o: Options) {
  const log = o.log ?? (() => {});
  const pool = new Pool(o.workers);
  const pacer = new Pacer(o.delayMs);
  const rules = new Map<string, Promise<Robots>>();
  const robotsFor = (origin: string) => {
    let r = rules.get(origin);
    if (!r) {
      r = fetch(`${origin}/robots.txt`, {
        headers: { "user-agent": o.agent },
        signal: AbortSignal.timeout(15_000),
      })
        .then(async (res) => robots(res.ok ? await res.text() : "", o.agent))
        .catch(() => robots("", o.agent));
      rules.set(origin, r);
      void r.then((rb) => rb.delayMs && pacer.floor(origin, rb.delayMs));
    }
    return r;
  };

  const results = [];
  try {
    for (const seed of seeds.map((s) => normalize(s, s)!)) {
      const scopes = [scopeOf(seed), ...o.scope];
      const inScope = (u: string) => scopes.some((s) => u.startsWith(s)) && !SKIP_EXT.test(new URL(u).pathname);
      if (o.refresh) store.refresh(seed);
      store.enqueue(seed, 0, null, [seed]);
      await discover(seed, inScope);

      const stats = {
        seed,
        fetched: 0,
        broken: 0,
        cached: 0,
        duplicates: 0,
        assets: 0,
      };
      const inFlight = new Set<Promise<void>>();
      const assetsInFlight = new Set<string>();
      const launch = (p: Promise<void>) => {
        inFlight.add(p);
        void p.finally(() => inFlight.delete(p));
      };
      let lastLog = 0;
      for (;;) {
        if (o.signal?.aborted) break;
        const room = o.concurrency - inFlight.size;
        const budget = o.maxPages - stats.fetched - inFlight.size;
        const todo = room > 0 && budget > 0 ? store.claim(seed, Math.min(room, budget), o.maxDepth) : [];
        for (const t of todo) launch(fetchPage(t, seed, inScope, stats));
        if (!todo.length && o.assets && room > 0)
          for (const a of store.claimAssets(seed, room + assetsInFlight.size))
            if (!ASSET_KINDS.has(a.kind))
              store.asset(a.url, {
                status: 0,
                error: `kind ${a.kind} not downloaded`,
              });
            else if (!assetsInFlight.has(a.url)) {
              assetsInFlight.add(a.url);
              launch(fetchAsset(a.url, stats).finally(() => assetsInFlight.delete(a.url)));
            }
        if (!inFlight.size) break;
        await Promise.race(inFlight);
        if (Date.now() - lastLog > 5000) {
          lastLog = Date.now();
          log(
            `${seed}: ${stats.fetched} pages (${stats.cached} cached, ${stats.duplicates} dup, ${stats.broken} broken), ${stats.assets} assets, ${store.pending(seed, o.maxDepth)} queued`,
          );
        }
      }
      await Promise.all(inFlight);
      results.push(stats);
    }
  } finally {
    pool.close();
  }
  return results;

  async function discover(seed: string, inScope: (u: string) => boolean) {
    const origin = new URL(seed).origin;
    const r = await robotsFor(origin);
    const maps = new Set([
      ...r.sitemaps.map((s) => normalize(s, origin)).filter((s) => s !== undefined),
      `${origin}/sitemap.xml`,
    ]);
    let found = 0;
    for (const m of maps) {
      if (maps.size > 500) break;
      const res = await fetch(m, {
        headers: { "user-agent": o.agent },
        signal: AbortSignal.timeout(30_000),
      }).catch(() => undefined);
      if (!res?.ok) continue;
      try {
        const { pages, sitemaps } = sitemap(await res.text());
        for (const s of sitemaps) maps.add(s);
        found += store.enqueue(seed, 1, m, pages.filter(inScope), true);
      } catch {}
    }
    // llms.txt (the seed's directory, then the origin): the links a site curates for agents come first
    for (const l of new Set([`${scopeOf(seed)}llms.txt`, `${origin}/llms.txt`])) {
      const res = await fetch(l, {
        headers: { "user-agent": o.agent },
        signal: AbortSignal.timeout(15_000),
      }).catch(() => undefined);
      if (!res?.ok || !/text\/(plain|markdown)/.test(res.headers.get("content-type") ?? "")) continue;
      const links = [...(await res.text()).matchAll(/\]\((\S+?)\)/g)]
        .map((m) => normalize(m[1]!, l))
        .filter((u): u is string => !!u && inScope(u));
      found += store.enqueue(seed, 1, l, links, true);
    }
    log(`${seed}: ${found} URLs from ${maps.size} sitemaps and llms.txt`);
  }

  async function fetchPage(
    t: {
      url: string;
      depth: number;
      etag: string | null;
      last_modified: string | null;
    },
    seed: string,
    inScope: (u: string) => boolean,
    stats: {
      fetched: number;
      broken: number;
      cached: number;
      duplicates: number;
    },
  ) {
    const u = new URL(t.url);
    const rb = await robotsFor(u.origin);
    if (!rb.allowed(u.pathname + u.search)) return store.done(t.url, { status: 0, error: "robots.txt", ms: 0 });
    await pacer.wait(u.origin);
    const r = await pool.run({
      type: "page",
      url: t.url,
      etag: t.etag,
      lastModified: t.last_modified,
      agent: o.agent,
      render: o.render,
    });
    if (r.retryAfter !== undefined) {
      pacer.backoff(u.origin, r.retryAfter);
      return store.release(t.url); // back to the frontier, retried after the pause
    }
    pacer.ok(u.origin);
    stats.fetched++;
    if (r.cached) stats.cached++;
    if (r.error || r.status >= 400) stats.broken++;
    const page = r.page as import("./store.ts").Page | undefined;
    if (page && inScope(String(r.finalUrl))) {
      const dup = store.duplicateOf(page.hash, t.url);
      store.page(
        { ...page, url: t.url },
        r.links as string[],
        o.assets ? (r.assets as import("./store.ts").Asset[]) : [],
        seed,
      );
      if (dup) stats.duplicates++;
      else {
        const next = (r.links as string[]).filter(inScope);
        if (page.canonical && page.canonical !== t.url && inScope(page.canonical)) next.push(page.canonical);
        store.enqueue(seed, t.depth + 1, t.url, next);
      }
    }
    store.done(t.url, {
      status: r.status,
      error: r.error,
      etag: r.etag as string | null,
      lastModified: r.lastModified as string | null,
      ms: r.ms,
      hash: page?.hash,
    });
  }

  async function fetchAsset(url: string, stats: { assets: number }) {
    await pacer.wait(new URL(url).origin);
    const r = await pool.run({
      type: "asset",
      url,
      agent: o.agent,
      dir: `${store.dir}/assets`,
      maxBytes: ASSET_MAX,
    });
    if (r.retryAfter !== undefined) return pacer.backoff(new URL(url).origin, r.retryAfter);
    if (r.sha) stats.assets++;
    store.asset(url, r as Parameters<Store["asset"]>[1]);
  }
}
