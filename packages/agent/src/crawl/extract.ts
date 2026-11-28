// HTML → page fields, Markdown, structured data, links and assets in one streaming pass of HTMLRewriter (lol-html).
// One `*` handler dispatches on the tag: an element keeps a single end-tag handler, so every action for that element
// queues its closing step and one onEndTag runs them innermost-first.
import type { Asset, Page } from "./store.ts";

const SKIP = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "nav",
  "footer",
  "header",
  "iframe",
  "form",
  "button",
  "select",
]);
const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);
const BLOCKS = new Set([
  "p",
  "li",
  "dt",
  "dd",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "div",
  "section",
  "article",
  "main",
  "aside",
  "pre",
  "blockquote",
  "td",
  "th",
  "tr",
  "figcaption",
  "ul",
  "ol",
  "table",
]);
const MD_BLOCK: Record<string, [string, string]> = {
  h1: ["# ", "\n\n"],
  h2: ["## ", "\n\n"],
  h3: ["### ", "\n\n"],
  h4: ["#### ", "\n\n"],
  h5: ["#### ", "\n\n"],
  h6: ["#### ", "\n\n"],
  p: ["", "\n\n"],
  figcaption: ["", "\n\n"],
  blockquote: ["> ", "\n\n"],
  li: ["- ", ""],
  tr: ["", ""],
};
const MD_INLINE: Record<string, string> = {
  strong: "**",
  b: "**",
  em: "_",
  i: "_",
};
const TEXT_MAX = 400_000;

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  middot: "·",
  bull: "•",
  eacute: "é",
  egrave: "è",
  ecirc: "ê",
  agrave: "à",
  acirc: "â",
  ccedil: "ç",
  ocirc: "ô",
  ucirc: "û",
  icirc: "î",
  euro: "€",
};
/** lol-html hands text and attribute values through as written: decode character references once, at the edges. */
export const decode = (s: string) =>
  s.includes("&")
    ? s.replaceAll(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e: string) =>
        e[0] === "#"
          ? String.fromCodePoint(
              Number.parseInt(e.slice(e[1] === "x" || e[1] === "X" ? 2 : 1), e[1] === "x" || e[1] === "X" ? 16 : 10) ||
                0xfffd,
            )
          : (NAMED[e.toLowerCase()] ?? m),
      )
    : s;

/** Absolute http(s) URL without fragment, or undefined. */
export function normalize(href: string, base: string): string | undefined {
  try {
    const u = new URL(href.trim(), base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return;
    u.hash = "";
    return u.href;
  } catch {}
}

const srcsetBest = (srcset: string) =>
  srcset
    .split(",")
    .map((s) => s.trim().split(/\s+/))
    .map(([u, w]) => ({ u: u!, w: Number.parseFloat(w ?? "1") || 1 }))
    .sort((a, b) => b.w - a.w)[0]?.u;

export async function extract(res: Response, url: string) {
  let base = url;
  let title = "";
  let description = "";
  let lang = "";
  let canonical = "";
  const headings: string[] = [];
  const text: string[] = [];
  const md: string[] = [];
  const data: unknown[] = [];
  const links = new Set<string>();
  const assets = new Map<string, Asset>();
  let skipping = 0;
  let pre = 0;
  let size = 0;
  let heading: string[] | undefined;
  let capture: string[] | undefined;
  let inTitle = false;
  const asset = (src: string | null | undefined, kind: string, alt = "") => {
    const u = src ? normalize(src, base) : undefined;
    if (u && !assets.has(u)) assets.set(u, { url: u, kind, alt });
    return u;
  };

  const rewriter = new HTMLRewriter()
    .on("*", {
      element(e) {
        const tag = e.tagName;
        const attr = (k: string) => {
          const v = e.getAttribute(k);
          return v === null ? null : decode(v);
        };
        const ends: (() => void)[] = [];
        const visible = !skipping;
        switch (tag) {
          case "html":
            lang = attr("lang") ?? "";
            break;
          case "base":
            if (attr("href")) base = normalize(attr("href")!, url) ?? url;
            break;
          case "title":
            if (!headings.length && !title) ((inTitle = true), ends.push(() => void (inTitle = false)));
            break;
          case "meta": {
            const key = attr("name") ?? attr("property");
            if (key === "description" || key === "og:description") description ||= attr("content") ?? "";
            if (key === "og:image" || key === "twitter:image") asset(attr("content"), "og-image");
            break;
          }
          case "link": {
            const rel = attr("rel") ?? "";
            if (rel === "canonical") canonical = normalize(attr("href") ?? "", base) ?? "";
            else if (/\b(icon|apple-touch-icon)\b/.test(rel)) asset(attr("href"), "icon");
            else if (rel === "alternate" && attr("href")) {
              const u = normalize(attr("href")!, base);
              if (u) links.add(u);
            }
            break;
          }
          case "script": {
            const type = attr("type") ?? "";
            if (
              attr("id") === "__NEXT_DATA__" ||
              type === "application/ld+json" ||
              (type === "application/json" && attr("id"))
            ) {
              const parts: string[] = [];
              capture = parts;
              ends.push(() => {
                capture = undefined;
                try {
                  data.push(JSON.parse(parts.join("")));
                } catch {}
              });
            }
            break;
          }
          case "a": {
            const u = attr("href") ? normalize(attr("href")!, base) : undefined;
            if (!u) break;
            if (!attr("rel")?.includes("nofollow")) links.add(u);
            if (visible) (md.push("["), ends.push(() => void md.push(`](${u})`)));
            break;
          }
          case "img":
          case "source": {
            const src = attr("src") ?? (attr("srcset") ? srcsetBest(attr("srcset")!) : undefined) ?? attr("data-src");
            const u = asset(src, "image", attr("alt") ?? "");
            if (u && tag === "img" && visible) md.push(`![${(attr("alt") ?? "").replaceAll(/[[\]]/g, "")}](${u})`);
            break;
          }
          case "video":
            asset(attr("poster"), "image");
            break;
          case "br":
            if (visible) md.push(pre ? "\n" : "  \n");
            break;
          case "pre":
            if (visible) (pre++, md.push("\n\n```\n"), ends.push(() => void (pre--, md.push("\n```\n\n"))));
            break;
          case "code":
            if (visible && !pre) (md.push("`"), ends.push(() => void md.push("`")));
            break;
        }
        if (visible && MD_BLOCK[tag]) {
          const [open, close] = MD_BLOCK[tag];
          md.push(`${tag === "li" || tag === "tr" ? "\n" : "\n\n"}${open}`);
          ends.push(() => void md.push(close));
        }
        if (visible && MD_INLINE[tag]) (md.push(MD_INLINE[tag]), ends.push(() => void md.push(MD_INLINE[tag]!)));
        if (visible && (tag === "h1" || tag === "h2" || tag === "h3")) {
          const parts: string[] = [];
          heading = parts;
          ends.push(() => {
            const h = parts.join("").replaceAll(/\s+/g, " ").trim();
            if (h) headings.push(h);
            heading = undefined;
          });
        }
        if (BLOCKS.has(tag)) (text.push("\n"), ends.push(() => void text.push("\n")));
        if (SKIP.has(tag)) (skipping++, ends.push(() => void skipping--));
        if (ends.length && !VOID.has(tag) && !e.selfClosing) e.onEndTag(() => ends.reverse().forEach((f) => f()));
      },
    })
    .onDocument({
      text(t) {
        if (capture) return void capture.push(t.text); // script bodies are raw text: no character references
        const s = decode(t.text);
        if (inTitle) return void (title += s);
        if (skipping || size >= TEXT_MAX) return;
        heading?.push(s);
        text.push(s);
        md.push(pre ? s : s.replaceAll(/\s+/g, " "));
        size += s.length;
      },
    });

  const html = await rewriter.transform(res).text();
  const markdown = md
    .join("")
    .replaceAll(/[ \t]+\n/g, "\n")
    .replaceAll(/\n[ \t]+/g, "\n")
    .replaceAll(/\n{3,}/g, "\n\n")
    .replaceAll(/\[\s*\]\([^)]*\)/g, "")
    .replaceAll(/(\*\*|_)\s*\1/g, "")
    .trim();
  const body = text
    .join("")
    .replaceAll(/[ \t]+/g, " ")
    .replaceAll(/\s*\n\s*/g, "\n")
    .trim();
  const page: Page = {
    url,
    title: title.replaceAll(/\s+/g, " ").trim(),
    description: description.trim(),
    headings: headings.join("\n"),
    text: body,
    markdown,
    data: data.length ? JSON.stringify(data) : "",
    lang,
    canonical,
    bytes: html.length,
    hash: Bun.hash.xxHash3(body).toString(16),
  };
  return { page, links: [...links], assets: [...assets.values()] };
}

/** `<urlset>`/`<sitemapindex>` → page URLs and nested sitemap URLs. */
export function sitemap(xml: string): { pages: string[]; sitemaps: string[] } {
  const doc = Bun.XML.parse(xml) as any;
  const locs = (list: unknown) =>
    [list ?? []]
      .flat()
      .map((e: any) => (typeof e.loc === "string" ? e.loc.trim() : ""))
      .filter(Boolean);
  return {
    pages: locs(doc.urlset?.url),
    sitemaps: locs(doc.sitemapindex?.sitemap),
  };
}
