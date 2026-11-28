// Site → API: the crawl store over HTTP (search, pages, Markdown, structured data, assets, llms.txt), with OpenAPI.
import { join } from "node:path";
import { extOf, llms } from "./export.ts";
import type { Store } from "./store.ts";

const OPENAPI = {
  openapi: "3.1.0",
  info: { title: "crawl", version: "1" },
  paths: {
    "/api/search": {
      get: {
        summary: "Full-text search (FTS5 syntax)",
        parameters: [
          { name: "q", in: "query", required: true },
          { name: "limit", in: "query" },
        ],
      },
    },
    "/api/pages": {
      get: {
        summary: "Pages under a URL prefix",
        parameters: [
          { name: "prefix", in: "query" },
          { name: "limit", in: "query" },
          { name: "offset", in: "query" },
        ],
      },
    },
    "/api/page": {
      get: {
        summary: "One page: title, Markdown, headings, links, structured data",
        parameters: [{ name: "url", in: "query", required: true }],
      },
    },
    "/api/page.md": {
      get: {
        summary: "One page as Markdown",
        parameters: [{ name: "url", in: "query", required: true }],
      },
    },
    "/api/assets": {
      get: {
        summary: "Assets of a page or a seed",
        parameters: [
          { name: "page", in: "query" },
          { name: "seed", in: "query" },
        ],
      },
    },
    "/assets/{sha}": { get: { summary: "Asset bytes by content hash" } },
    "/llms.txt": {
      get: {
        summary: "llms.txt of a seed",
        parameters: [{ name: "seed", in: "query", required: true }],
      },
    },
    "/api/stats": { get: { summary: "Crawl progress per seed" } },
  },
};

export function serve(store: Store, port: number) {
  const param = (req: Request, k: string) => new URL(req.url).searchParams.get(k) ?? "";
  const num = (req: Request, k: string, d: number) => Math.min(Number(param(req, k)) || d, 1000);
  return Bun.serve({
    port,
    routes: {
      "/openapi.json": Response.json(OPENAPI),
      "/api/stats": () => Response.json(store.progress()),
      "/api/search": (req) => Response.json(store.search(param(req, "q"), num(req, "limit", 20))),
      "/api/pages": (req) =>
        Response.json(store.pages(param(req, "prefix"), num(req, "limit", 100), num(req, "offset", 0))),
      "/api/page": (req) => {
        const page = store.read(param(req, "url"));
        return page ? Response.json(page) : Response.json({ error: "not found" }, { status: 404 });
      },
      "/api/page.md": (req) => {
        const page = store.read(param(req, "url"));
        return page
          ? new Response(`# ${page.title}\n\nSource: ${page.url}\n\n${page.markdown}\n`, {
              headers: { "content-type": "text/markdown; charset=utf-8" },
            })
          : new Response("not found", { status: 404 });
      },
      "/api/assets": (req) =>
        Response.json(
          store.db
            .query(
              "SELECT url, kind, sha, type, bytes, width, height, alt FROM assets WHERE (page = ?1 OR seed = ?2) AND sha IS NOT NULL LIMIT 1000",
            )
            .all(param(req, "page"), param(req, "seed")),
        ),
      "/assets/:sha": (req) => {
        const a = store.db.query("SELECT sha, type FROM assets WHERE sha = ? LIMIT 1").get(req.params.sha) as {
          sha: string;
          type: string;
        } | null;
        if (!a) return new Response("not found", { status: 404 });
        return new Response(Bun.file(join(store.dir, "assets", a.sha.slice(0, 2), `${a.sha}.${extOf(a.type)}`)), {
          headers: {
            "content-type": a.type,
            "cache-control": "public, max-age=31536000, immutable",
          },
        });
      },
      "/llms.txt": async (req) => {
        const dir = join(store.dir, "export", Bun.hash.xxHash3(param(req, "seed")).toString(36));
        await llms(store, param(req, "seed"), dir);
        return new Response(Bun.file(join(dir, "llms.txt")), {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      },
    },
    fetch: () => Response.json({ error: "not found", see: "/openapi.json" }, { status: 404 }),
  });
}
