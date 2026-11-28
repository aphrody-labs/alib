// Crawled sites (packages/agent crawl store): pages as Markdown, structured data, links, assets; and crawling itself.
import { settings } from "@aphrody/agent/crawl/config";
import { crawl as run } from "@aphrody/agent/crawl/crawl";
import { Store } from "@aphrody/agent/crawl/store";

const DIR = settings().dir;
let store: Store | undefined;
const open = () => (store ??= new Store(DIR));

/** Full-text search over every crawled page (FTS5 syntax). */
export function search(query: string, limit = 20): { url: string; title: string; snippet: string }[] {
  return open().search(query, limit);
}

/** One crawled page: title, description, headings, Markdown, structured data (JSON-LD, __NEXT_DATA__) and outgoing links. */
export function page(url: string) {
  return open().read(url);
}

/** Progress per seed: URLs, fetched, ok, broken, leased, queued, depth, average ms. */
export function stats() {
  return open().progress();
}

/** Crawl seeds recursively (respects robots.txt, sitemaps, llms.txt; resumable). Returns per-seed counts. */
export function crawl(seeds: string[], opts: { maxPages?: number; maxDepth?: number; assets?: boolean } = {}) {
  return run(open(), seeds, {
    maxPages: opts.maxPages ?? 500,
    maxDepth: opts.maxDepth ?? 8,
    concurrency: 16,
    workers: 2,
    delayMs: 200,
    agent: settings().userAgent,
    scope: [],
    refresh: false,
    assets: opts.assets ?? false,
    render: null,
  });
}
