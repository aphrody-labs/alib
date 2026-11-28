// Changelog skill from the news mirror: releases (newest by semver), merged-but-unreleased PRs, blog posts.
import { open as openDb } from "@aphrody/core";
import { join } from "node:path";
import { Tree, skill } from "../tree.ts";

class Release {
  declare title: string;
  declare body: string;
  declare url: string;
  declare created_at: string;
  declare labels: string; // the tag, e.g. bun-v1.4.5
  get version() {
    return this.labels.replace(/^bun-v/, "");
  }
  get file() {
    return `${this.title.replaceAll(/[^\w.-]+/g, "_")}.md`;
  }
  get day() {
    return this.created_at.slice(0, 10);
  }
}
class Post {
  declare title: string;
  declare url: string;
  declare created_at: string;
}
class Merged {
  declare number: number;
  declare title: string;
}

class Open {
  declare number: number;
  declare title: string;
  declare author: string;
}

/** `open`: open PRs, updated in the last 30 days, by core authors (20+ PRs merged in the last 180 days). */
export type News = {
  releases: Release[];
  merged: Merged[];
  open: Open[];
  blog: Post[];
};

export function readNews(path: string): News | undefined {
  if (!Bun.file(path).size) return;
  using db = openDb(path, { readonly: true });
  const releases = db
    .query("SELECT title, body, url, created_at, labels FROM items WHERE kind = 'release' AND state = 'RELEASE'")
    .as(Release)
    .all()
    .filter((r) => Bun.semver.satisfies(r.version, "*"))
    .sort((a, b) => Bun.semver.order(b.version, a.version));
  const since = releases[0]?.created_at ?? "";
  const merged = db
    .query(
      "SELECT number, title FROM items WHERE kind = 'pr' AND state = 'MERGED' AND json_extract(extra, '$.mergedAt') > ? ORDER BY json_extract(extra, '$.mergedAt') DESC",
    )
    .as(Merged)
    .all(since);
  const open = db
    .query(
      `SELECT number, title, author FROM items WHERE kind = 'pr' AND state = 'OPEN' AND updated_at > datetime('now', '-30 days')
       AND author IN (SELECT author FROM items WHERE kind = 'pr' AND state = 'MERGED' AND json_extract(extra, '$.mergedAt') > datetime('now', '-180 days')
                      GROUP BY author HAVING count(*) >= 20)
       ORDER BY updated_at DESC`,
    )
    .as(Open)
    .all();
  const blog = db
    .query("SELECT title, url, created_at FROM items WHERE kind = 'blog' ORDER BY created_at DESC")
    .as(Post)
    .all();
  return { releases, merged, open, blog };
}

export function changelog(tree: Tree, news: News) {
  const { releases, merged, open, blog } = news;
  tree.file(
    "skills/changelog/references/open.md",
    `# Open core PRs (coming to canary)\n\n${open.map((p) => `- #${p.number} ${p.title} (@${p.author})`).join("\n")}\n`,
  );
  for (const r of releases)
    tree.file(`skills/changelog/references/releases/${r.file}`, `# ${r.title} (${r.day})\n${r.url}\n\n${r.body}\n`);
  tree.file(
    "skills/changelog/references/blog.md",
    `# bun.com/blog\n\n${blog.map((b) => `- ${b.created_at.slice(0, 10)} [${b.title}](${b.url})`).join("\n")}\n`,
  );
  tree.file(
    "skills/changelog/references/unreleased.md",
    `# Merged since ${releases[0]?.title}\n\n${merged.map((p) => `- #${p.number} ${p.title}`).join("\n")}\n`,
  );
  tree.file(
    "skills/changelog/SKILL.md",
    skill(
      {
        name: "changelog",
        description: `Bun release notes (${releases.length} releases, latest ${releases[0]?.title}), ${merged.length} merged-but-unreleased PRs, and ${blog.length} blog posts. Use for "what changed in Bun X", "is this in canary yet", breaking changes, or version history.`,
      },
      `# Bun changelog

Generated from the bun:news mirror. For live search use \`/bun:news\`.

- Unreleased (canary): [references/unreleased.md](references/unreleased.md) — ${merged.length} PRs
- Open core PRs: [references/open.md](references/open.md) — ${open.length} PRs
- Blog: [references/blog.md](references/blog.md)
- Releases: \`references/releases/<tag>.md\`

## Latest
${releases
  .slice(0, 10)
  .map((r) => `- ${r.day} [${r.title}](references/releases/${r.file})`)
  .join("\n")}`,
    ),
  );
}

export const newsDb = (data: string) => join(data, "bun-news.db");
