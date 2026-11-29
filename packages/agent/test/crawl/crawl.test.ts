import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crawl, scopeOf, type Options } from "../../src/crawl/crawl.ts";
import { extract, sitemap } from "../../src/crawl/extract.ts";
import { llms, skill } from "../../src/crawl/export.ts";
import { plugin } from "../../src/crawl/plugin.ts";
import { robots } from "../../src/crawl/robots.ts";
import { serve } from "../../src/crawl/serve.ts";
import { score, Store } from "../../src/crawl/store.ts";

const dir = mkdtempSync(join(tmpdir(), "crawl-"));
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

// A site: a 4-deep link chain with a cycle, a 404, a robots-disallowed page, an out-of-scope link, a sitemap-only page,
// an image, Next.js data, a duplicate page, and a page that answers 429 once.
let limited = 0;
const html = (body: string, title = "t", head = "") =>
  new Response(`<html lang="en"><head><title>${title}</title>${head}</head><body>${body}</body></html>`, {
    headers: { "content-type": "text/html", etag: `"${title}"` },
  });
const server = Bun.serve({
  port: 0,
  routes: {
    "/robots.txt": () => new Response(`User-agent: *\nDisallow: /docs/private\nSitemap: /sitemap.xml\n`),
    "/sitemap.xml": (req) => new Response(`<urlset><url><loc>${new URL("/docs/orphan", req.url)}</loc></url></urlset>`),
    "/docs/": () =>
      html(
        `<h1>Docs home</h1><a href="a">a</a><a href="/docs/private/x">p</a><a href="/blog/">out</a><a href="missing">404</a><a href="slow">slow</a>`,
        "Docs",
        `<meta name="description" content="Test docs">`,
      ),
    "/docs/a": () =>
      html(
        `<nav>menu</nav><h2>Page A</h2><p>alpha <b>bun</b> text <img src="/img/dot.png" alt="dot"></p><a href="b#frag">b</a><a href="/docs/">home</a>`,
        "A",
      ),
    "/docs/b": () => html(`<p>beta</p><pre><code>let x = 1;</code></pre><a href="c">c</a><a href="copy">copy</a>`, "B"),
    "/docs/c": () =>
      html(
        `<p>gamma cloudflare workers</p><a href="a">a</a><script>var hidden = 1</script><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"slug":"c"}}}</script>`,
        "C",
      ),
    "/docs/copy": () =>
      html(`<p>beta</p><pre><code>let x = 1;</code></pre><a href="c">c</a><a href="copy">copy</a>`, "B"),
    "/docs/orphan": () => html(`<p>only in the sitemap, long enough to be exported as a page of its own</p>`, "Orphan"),
    "/docs/slow": () =>
      limited++
        ? html(`<p>after the rate limit, the page came back fine and has content</p>`, "Slow")
        : new Response("", { status: 429, headers: { "retry-after": "0" } }),
    "/docs/llms.txt": () =>
      new Response("# Docs\n\n- [Markdown page](/docs/md): served as text/markdown\n", {
        headers: { "content-type": "text/plain" },
      }),
    "/docs/md": (req) =>
      req.headers.get("accept")?.startsWith("text/markdown")
        ? new Response("# Markdown page\n\nWritten in **Markdown** by the author, linking to [B](/docs/b).\n", {
            headers: { "content-type": "text/markdown" },
          })
        : html("<p>html fallback</p>", "md"),
    "/docs/private/x": () => html("secret"),
    "/img/dot.png": () => new Response(PNG, { headers: { "content-type": "image/png" } }),
    "/blog/": () => html("blog"),
  },
  fetch: () => new Response("nope", { status: 404 }),
});
afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});
const opts: Options = {
  maxPages: 100,
  maxDepth: 10,
  concurrency: 8,
  workers: 2,
  delayMs: 0,
  agent: "test",
  scope: [],
  refresh: false,
  assets: true,
  render: null,
};

test("scope, priority", () => {
  expect(scopeOf("https://www.cloudflare.com")).toBe("https://www.cloudflare.com/");
  expect(scopeOf("https://www.cloudflare.com/fr-fr/")).toBe("https://www.cloudflare.com/fr-fr/");
  expect(score("https://x.com/docs/a", 1)).toBeGreaterThan(score("https://x.com/tag/a?page=2", 1));
});

test("robots: longest match wins, wildcards, crawl-delay, sitemaps", () => {
  const r = robots(
    "User-agent: *\nDisallow: /a\nAllow: /a/ok\nDisallow: /*.pdf$\nCrawl-delay: 2\nSitemap: https://x/s.xml",
    "bot",
  );
  expect([r.allowed("/a/x"), r.allowed("/a/ok/1"), r.allowed("/f.pdf"), r.allowed("/f.pdfx"), r.allowed("/b")]).toEqual(
    [false, true, false, true, true],
  );
  expect(r.delayMs).toBe(2000);
  expect(r.sitemaps).toEqual(["https://x/s.xml"]);
});

test("sitemap index and urlset", () => {
  expect(sitemap("<sitemapindex><sitemap><loc> https://x/1.xml </loc></sitemap></sitemapindex>")).toEqual({
    pages: [],
    sitemaps: ["https://x/1.xml"],
  });
  expect(sitemap("<urlset><url><loc>https://x/a</loc></url><url><loc>https://x/b</loc></url></urlset>").pages).toEqual([
    "https://x/a",
    "https://x/b",
  ]);
});

test("extract: character references are decoded in text, titles and attributes", async () => {
  const { page, links } = await extract(
    new Response(
      `<html><head><title>Google&#x27;s UX &amp; &quot;AI&quot;</title><meta name="description" content="Caf&eacute; &#233; &amp;co"></head><body><p>a &lt;b&gt; &#x1F600;</p><a href="/s?a=1&amp;b=2">s</a></body></html>`,
    ),
    "https://e.com/",
  );
  expect([page.title, page.description, page.text.split("\n")[0]]).toEqual([
    `Google's UX & "AI"`,
    "Café é &co",
    "a <b> 😀",
  ]);
  expect(links).toEqual(["https://e.com/s?a=1&b=2"]);
});

test("extract: Markdown, structured data, assets", async () => {
  const res = new Response(
    `<html><head><meta property="og:image" content="/og.png"><script type="application/ld+json">{"@type":"Article"}</script></head>
     <body><nav>skip</nav><h2>Title</h2><p>Some <strong>bold</strong> and <a href="/x">a link</a>.</p><ul><li>one</li><li>two</li></ul>
     <pre><code>a  b</code></pre><img srcset="/s.png 1x, /l.png 2x" alt="pic"></body></html>`,
  );
  const { page, assets, links } = await extract(res, "https://e.com/p");
  expect(page.markdown).toBe(
    "## Title\n\nSome **bold** and [a link](https://e.com/x).\n\n- one\n- two\n\n```\na  b\n```\n\n![pic](https://e.com/l.png)",
  );
  expect(JSON.parse(page.data)).toEqual([{ "@type": "Article" }]);
  expect(assets.map((a) => [a.url, a.kind])).toEqual([
    ["https://e.com/og.png", "og-image"],
    ["https://e.com/l.png", "image"],
  ]);
  expect(links).toEqual(["https://e.com/x"]);
});

test("recursive crawl with workers: whole scope, rate limit retried, duplicates, assets, resumable, revalidates", async () => {
  using store = new Store(dir);
  const seed = new URL("/docs/", server.url).href;
  const [r] = await crawl(store, [seed], opts);
  const path = (u: string) => new URL(u).pathname;
  const urls = (store.db.query("SELECT url, status, error FROM urls ORDER BY url").all() as any[]).map((u) => [
    path(u.url),
    u.status,
    u.error,
  ]);
  expect(urls).toEqual([
    ["/docs/", 200, null],
    ["/docs/a", 200, null],
    ["/docs/b", 200, null],
    ["/docs/c", 200, null],
    ["/docs/copy", 200, null],
    ["/docs/md", 200, null],
    ["/docs/missing", 404, null],
    ["/docs/orphan", 200, null],
    ["/docs/private/x", 0, "robots.txt"],
    ["/docs/slow", 200, null],
  ]);
  expect(r).toMatchObject({
    seed,
    fetched: 9,
    broken: 1,
    duplicates: 1,
    assets: 1,
  });
  const md = store.db.query("SELECT title, markdown FROM pages WHERE url LIKE '%/docs/md'").get() as any;
  expect(md).toEqual({
    title: "Markdown page",
    markdown: "# Markdown page\n\nWritten in **Markdown** by the author, linking to [B](/docs/b).",
  });
  const c = store.db.query("SELECT data FROM pages WHERE url LIKE '%/docs/c'").get() as any;
  expect(JSON.parse(c.data)).toEqual([{ props: { pageProps: { slug: "c" } } }]);
  const img = store.db.query("SELECT type, width, height FROM assets WHERE sha IS NOT NULL").get();
  expect(img).toEqual({ type: "image/png", width: 1, height: 1 });

  expect((await crawl(store, [seed], opts))[0]!.fetched).toBe(0);
  expect((await crawl(store, [seed], { ...opts, refresh: true }))[0]!.fetched).toBe(9);
}, 30_000);

test("llms.txt, skill, site API", async () => {
  using store = new Store(dir);
  const seed = new URL("/docs/", server.url).href;
  const out = join(dir, "out");
  await llms(store, seed, out);
  const txt = await Bun.file(join(out, "llms.txt")).text();
  expect(txt.startsWith("# Docs\n\n> Test docs\n\n## Docs\n")).toBe(true);
  expect(txt).toContain("[A](");
  expect(await Bun.file(join(out, "llms-full.txt")).text()).toContain("Source: ");

  const s = await skill(store, seed, out);
  expect(s.assets).toBe(1);
  const md = await Bun.file(join(s.dir, "SKILL.md")).text();
  expect(md).toStartWith("---\nname: localhost\n");
  expect(await Bun.file(join(s.dir, "references/INDEX-docs.md")).text()).toContain("](docs/");
  const a = (await Array.fromAsync(new Bun.Glob("references/docs/*.md").scan(s.dir))).length;
  expect(a).toBe(3); // pages under 80 characters of content are left out

  using api = serve(store, 0);
  const hits = (await (await fetch(new URL("/api/search?q=cloudflare", api.url))).json()) as any[];
  expect(hits.map((h) => path(h.url))).toEqual(["/docs/c"]);
  const page = (await (await fetch(new URL(`/api/page?url=${encodeURIComponent(seed + "c")}`, api.url))).json()) as any;
  expect(page.data).toEqual([{ props: { pageProps: { slug: "c" } } }]);
  expect((await fetch(new URL("/openapi.json", api.url))).status).toBe(200);

  const p = await plugin(store, seed, join(dir, "plugins"));
  const manifest = await Bun.file(join(p.dir, ".claude-plugin/plugin.json")).json();
  expect(manifest.name).toBe("localhost");
  expect((await Bun.file(join(p.dir, ".mcp.json")).json()).mcpServers.localhost).toEqual({
    command: "agent-browser",
    args: ["--allowed-domains", "localhost", "mcp"],
  });
  expect(await Bun.file(join(p.dir, "skills/localhost/SKILL.md")).exists()).toBe(true);
  expect(await Bun.file(join(p.dir, "commands/search.md")).text()).toContain("agent_browser_read");
  const market = await Bun.file(join(dir, "plugins/.claude-plugin/marketplace.json")).json();
  expect(market.plugins).toEqual([
    {
      name: "localhost",
      source: "./localhost",
      description: manifest.description,
    },
  ]);
  function path(u: string) {
    return new URL(u).pathname;
  }
});
