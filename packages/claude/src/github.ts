// GitHub repos → crawl store pages: every Markdown file of each repo (README, CHANGELOG, docs, SKILL.md…), so that
// `crawl plugin`'s exporter turns them into a site plugin like any crawled site.
import { $ } from "bun";
import type { Store } from "../../browser-crawl/src/store.ts";
import { GITHUB, REPOS } from "./sources.ts";

const MAX_FILES = 400;
const MAX_BYTES = 400_000;
const SKIP = /(^|\/)(node_modules|vendor|test|tests|fixtures|__snapshots__)\//;

const gh = async <T>(path: string): Promise<T> => JSON.parse(await $`gh api ${path}`.quiet().text());

/** REPOS with `prefix-*` expanded against the org's repos. */
export async function repos(patterns = REPOS): Promise<string[]> {
  const out = new Set<string>();
  for (const p of patterns) {
    if (!p.endsWith("*")) {
      out.add(p);
      continue;
    }
    const [org, prefix] = p.slice(0, -1).split("/") as [string, string];
    const names = (
      await $`gh api --paginate ${`orgs/${org}/repos?per_page=100`} -q ${".[] | select(.archived | not) | .name"}`
        .quiet()
        .text()
    ).split("\n");
    for (const n of names) if (n && n.startsWith(prefix)) out.add(`${org}/${n}`);
  }
  return [...out].sort();
}

type Tree = { tree: { path: string; type: string; size?: number }[] };

/** Markdown files of a repo's default branch: [url, markdown]. */
async function markdown(repo: string): Promise<[string, string][]> {
  const { default_branch: branch } = await gh<{ default_branch: string }>(`repos/${repo}`);
  const { tree } = await gh<Tree>(`repos/${repo}/git/trees/${branch}?recursive=1`);
  const files = tree
    .filter((f) => f.type === "blob" && /\.mdx?$/i.test(f.path) && !SKIP.test(f.path) && (f.size ?? 0) < MAX_BYTES)
    .sort((a, b) => a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path))
    .slice(0, MAX_FILES);
  const out: [string, string][] = [];
  for (let i = 0; i < files.length; i += 16)
    await Promise.all(
      files.slice(i, i + 16).map(async (f) => {
        const res = await fetch(`https://raw.githubusercontent.com/${repo}/${branch}/${f.path}`);
        if (res.ok) out.push([`https://github.com/${repo}/blob/${branch}/${f.path}`, await res.text()]);
      }),
    );
  return out;
}

function put(store: Store, url: string, title: string, description: string, md: string, depth: number) {
  const headings = [...md.matchAll(/^#{1,3}\s+(.+)$/gm)].map((m) => m[1]!.trim()).join("\n");
  store.enqueue(GITHUB.seed, depth, null, [url]);
  store.page(
    {
      url,
      title,
      description,
      headings,
      text: md,
      markdown: md,
      data: "",
      lang: "en",
      canonical: url,
      bytes: md.length,
      hash: Bun.hash.xxHash3(md).toString(16),
    },
    [],
    [],
    GITHUB.seed,
  );
  store.done(url, { status: 200, ms: 0 });
}

/** Load every repo's Markdown into the store under the GitHub seed; returns pages per repo. */
export async function ingest(store: Store, log = console.error) {
  const list = await repos();
  const counts: Record<string, number> = {};
  const index: string[] = [];
  for (const repo of list) {
    const { description } = await gh<{ description: string | null }>(`repos/${repo}`);
    const files = await markdown(repo);
    for (const [url, md] of files) {
      const path = url.split("/blob/")[1]!.split("/").slice(1).join("/");
      const title = /^#\s+(.+)$/m.exec(md)?.[1]?.trim() ?? path;
      put(
        store,
        url,
        `${repo}: ${path === "README.md" ? title : path}`,
        path === "README.md" ? (description ?? "") : "",
        md,
        path.split("/").length,
      );
    }
    counts[repo] = files.length;
    index.push(`- [${repo}](https://github.com/${repo}): ${description ?? ""} (${files.length} Markdown files)`);
    log(`${repo}: ${files.length} Markdown files`);
  }
  put(
    store,
    GITHUB.seed,
    "Anthropic on GitHub",
    `Markdown of ${list.join(", ")}`,
    `# Anthropic on GitHub\n\n${index.join("\n")}\n`,
    0,
  );
  return counts;
}
