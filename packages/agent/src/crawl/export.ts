// AI-ready outputs from a crawled site: llms.txt (+ llms-full.txt, per-page .md), and a Claude skill
// (SKILL.md, references per section, assets re-encoded to WebP), all derived from the store.
import { mkdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Store } from "./store.ts";

type Row = {
  url: string;
  title: string;
  description: string;
  markdown: string;
  headings: string;
};
type AssetRow = { url: string; sha: string; type: string; alt: string };

const slug = (s: string) =>
  s
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "") || "index";
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const titleCase = (s: string) => s.replaceAll("-", " ").replace(/^\w/, (c) => c.toUpperCase());

/** How a site is exported: `name` overrides the host-derived plugin/skill name; sections are the path segment after `skip` segments. */
export type Layout = { name?: string; skip?: number };
const segments = (url: string, skip = 0) => new URL(url).pathname.split("/").filter(Boolean).slice(skip);

/** Pages of a seed grouped by their first path segment (after `skip`), best-linked first. */
export function sections(store: Store, seed: string, skip = 0) {
  const rows = store.db
    .query<Row, [string]>(
      `SELECT pages.url, coalesce(nullif(title, ''), pages.url) title, description, coalesce(markdown, text, '') markdown, headings
       FROM pages JOIN urls USING (url) WHERE urls.seed = ? AND urls.status BETWEEN 200 AND 299 AND length(coalesce(markdown, text, '')) > 80
       GROUP BY coalesce(pages.hash, pages.url) ORDER BY urls.inlinks DESC, urls.depth, pages.url`,
    )
    .all(seed);
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const key = segments(r.url, skip)[0] || "home";
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups].sort((a, b) => b[1].length - a[1].length);
}

function site(store: Store, seed: string) {
  const home = store.db
    .query<{ title: string; description: string }, [string]>("SELECT title, description FROM pages WHERE url = ?")
    .get(seed);
  const host = new URL(seed).hostname.replace(/^www\./, "");
  return {
    name: home?.title?.split(/\s[|–-]\s/)[0]?.trim() || host,
    description: home?.description || `Content of ${host}`,
    host,
  };
}

/** https://llmstxt.org: H1 name, blockquote summary, H2 sections of links; the long tail goes under "Optional". */
export async function llms(store: Store, seed: string, out: string, layout: Layout = {}) {
  const { name, description } = site(store, seed);
  const groups = sections(store, seed, layout.skip);
  const main = groups.slice(0, 12);
  const rest = groups.slice(12).flatMap(([, rows]) => rows);
  const line = (r: Row) => `- [${r.title}](${r.url})${r.description ? `: ${clip(r.description, 160)}` : ""}`;
  const txt = [
    `# ${name}`,
    "",
    `> ${description}`,
    "",
    ...main.flatMap(([key, rows]) => [`## ${titleCase(key)}`, "", ...rows.slice(0, 200).map(line), ""]),
    ...(rest.length ? ["## Optional", "", ...rest.slice(0, 500).map(line), ""] : []),
  ].join("\n");
  const full = groups
    .flatMap(([, rows]) => rows)
    .map((r) => `# ${r.title}\n\nSource: ${r.url}\n\n${r.markdown}\n`)
    .join("\n---\n\n");
  await mkdir(out, { recursive: true });
  await Promise.all([Bun.write(join(out, "llms.txt"), txt), Bun.write(join(out, "llms-full.txt"), full)]);
  return {
    pages: groups.reduce((n, [, r]) => n + r.length, 0),
    sections: groups.length,
  };
}

/** A Claude skill: SKILL.md (what the site covers, how to navigate), references/<section>/<page>.md, assets/. */
export async function skill(store: Store, seed: string, out: string, opts: Layout & { maxAssetWidth?: number } = {}) {
  const { name, description, host } = site(store, seed);
  const skillName = opts.name ?? slug(host);
  const dir = join(out, skillName);
  await rm(dir, { recursive: true, force: true });
  const groups = sections(store, seed, opts.skip);

  // assets: every fetched image of the seed, re-encoded to WebP (SVG and icons kept as they are)
  const assets = store.db
    .query<AssetRow, [string]>(
      "SELECT url, sha, type, coalesce(alt, '') alt FROM assets WHERE seed = ? AND sha IS NOT NULL GROUP BY sha",
    )
    .all(seed);
  const local = new Map<string, string>();
  await Promise.all(
    assets.map(async (a) => {
      const src = Bun.file(join(store.dir, "assets", a.sha.slice(0, 2), `${a.sha}.${extOf(a.type)}`));
      if (!(await src.exists())) return;
      const raster = /^image\/(png|jpe?g|webp|gif|avif)/.test(a.type);
      const file = `assets/${a.sha.slice(0, 16)}.${raster ? "webp" : extOf(a.type)}`;
      try {
        if (raster)
          await Bun.write(
            join(dir, file),
            await new Bun.Image(src)
              .resize(opts.maxAssetWidth ?? 1600, undefined, {
                fit: "inside",
                withoutEnlargement: true,
              })
              .webp({ quality: 82 })
              .bytes(),
          );
        else await Bun.write(join(dir, file), src);
        local.set(a.url, file);
      } catch {}
    }),
  );
  const relink = (md: string, depth: number) =>
    md.replaceAll(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, u) =>
      local.has(u) ? `![${alt}](${"../".repeat(depth)}${local.get(u)})` : m,
    );

  const rows: string[] = [];
  for (const [key, pages] of groups) {
    const index: string[] = [`# ${name} / ${titleCase(key)}`, ""];
    const used = new Set<string>();
    for (const p of pages) {
      let file = slug(
        segments(p.url, (opts.skip ?? 0) + 1)
          .join("-")
          .replace(/\.mdx?$/, "") ||
          basename(new URL(p.url).pathname) ||
          "index",
      );
      while (used.has(file)) file += "-";
      used.add(file);
      await Bun.write(
        join(dir, "references", key, `${file}.md`),
        `# ${p.title}\n\nSource: ${p.url}\n\n${relink(p.markdown, 2)}\n`,
      );
      index.push(`- [${p.title}](${key}/${file}.md)${p.description ? ` — ${clip(p.description, 140)}` : ""}`);
    }
    await Bun.write(join(dir, "references", `INDEX-${key}.md`), `${index.join("\n")}\n`);
    rows.push(`- **${titleCase(key)}** (${pages.length}) → [references/INDEX-${key}.md](references/INDEX-${key}.md)`);
  }
  const topics = groups.flatMap(([, p]) => p.slice(0, 4).map((r) => r.title)).slice(0, 40);
  const meta = {
    name: skillName,
    description: clip(
      `${name} (${host}) as a knowledge base: ${groups.reduce((n, [, p]) => n + p.length, 0)} pages in ${groups.length} sections (${groups
        .slice(0, 8)
        .map(([k]) => titleCase(k))
        .join(
          ", ",
        )}), with ${local.size} images. Use for questions about ${description.replace(/\.$/, "")}, or topics like: ${topics.join(", ")}.`,
      900,
    ),
  };
  await Bun.write(
    join(dir, "SKILL.md"),
    `---\n${Bun.YAML.stringify(meta, null, 2).trim()}\n---\n# ${name}\n\nCrawled from ${seed} on ${new Date().toISOString().slice(0, 10)}. ${description}\n\n1. Open the section index, then read the page(s) before answering.\n2. For a term: \`rg -n "<term>" references/\`.\n3. Images referenced by pages are in \`assets/\` (WebP).\n\n${rows.join("\n")}\n`,
  );
  return {
    dir,
    pages: groups.reduce((n, [, p]) => n + p.length, 0),
    sections: groups.length,
    assets: local.size,
  };
}

export const extOf = (type: string) =>
  type
    .split("/")[1]
    ?.replace("svg+xml", "svg")
    .replace("jpeg", "jpg")
    .replace(/[^a-z0-9]/g, "") || "bin";
