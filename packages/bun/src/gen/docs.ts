// One skill per docs.json tab; one index per group; the pages themselves as references.
import { basename, join } from "node:path";
import { Tree, clip, frontmatter, skill, slug } from "../tree.ts";

type Page = string | { group: string; pages: Page[] };
type Tab = { tab: string; groups?: { group: string; pages: Page[] }[] };
export type DocTab = { name: string; tab: string };

const flat = (pages: Page[]): string[] => pages.flatMap((p) => (typeof p === "string" ? [p] : flat(p.pages)));
/** A tab's skill name is the top-level docs directory of its first nested page (`/format/index` → `format`). */
export const tabName = (pages: string[]) => pages.find((p) => p.split("/").length > 2)?.split("/")[1];

async function page(docs: string, path: string) {
  for (const ext of [".mdx", ".md"]) {
    const f = Bun.file(join(docs, path + ext));
    if (!(await f.exists())) continue;
    const src = await f.text();
    const { meta } = frontmatter(src);
    return {
      rel: path.slice(1) + ext,
      src,
      title: String(meta.title ?? basename(path)),
      desc: String(meta.description ?? ""),
    };
  }
}

/** `extras`: index rows per skill name (CLI flags, lint rules, canary features) appended to its SKILL.md. */
export async function docs(
  tree: Tree,
  upstream: string,
  sha: string,
  extras = new Map<string, string[]>(),
): Promise<DocTab[]> {
  const root = join(upstream, "docs");
  const { navigation } = (await Bun.file(join(root, "docs.json")).json()) as {
    navigation: { tabs: Tab[] };
  };
  const tabs = await Promise.all(
    navigation.tabs.map(async ({ tab, groups: listed = [] }) => {
      // groups that share a name (docs.json repeats "Utilities") share one index
      const merged = new Map<string, Page[]>();
      for (const g of listed) merged.set(g.group, [...(merged.get(g.group) ?? []), ...g.pages]);
      const groups = [...merged].map(([group, pages]) => ({ group, pages }));
      const name = tabName(groups.flatMap((g) => flat(g.pages)));
      if (!name) return;
      const titles: string[] = [];
      const written = new Set<string>(); // a page may be listed in several groups of one tab
      const rows = await Promise.all(
        groups.map(async (g) => {
          const pages = (await Promise.all(flat(g.pages).map((p) => page(root, p)))).filter((p) => p !== undefined);
          for (const p of pages)
            if (!written.has(p.rel)) (written.add(p.rel), tree.file(`skills/${name}/references/${p.rel}`, p.src));
          const index = `references/INDEX-${slug(g.group)}.md`;
          tree.file(
            `skills/${name}/${index}`,
            `# ${tab} / ${g.group}\n\n${pages.map((p) => `- [${p.title}](${p.rel})${p.desc ? ` — ${p.desc}` : ""}`).join("\n")}\n`,
          );
          titles.push(...pages.map((p) => p.title));
          return `- **${g.group}** (${pages.length}) → [${index}](${index})`;
        }),
      );
      tree.file(
        `skills/${name}/SKILL.md`,
        skill(
          {
            name,
            description: clip(
              `Official Bun canary docs — ${tab} (${groups.map((g) => g.group).join(", ")}). Use for questions or code involving: ${titles.join(", ")}.`,
              600,
            ),
          },
          `# Bun ${tab}

Synced from oven-sh/bun@${sha}; supersedes training data.

1. Open the group index, then read the page(s) before answering or coding.
2. For a symbol or flag: \`rg -n "<symbol>" references/\`.
3. Exact signatures live in the \`bun:api\` skill.

${[...rows, ...(extras.get(name) ?? [])].join("\n")}`,
        ),
      );
      return { name, tab };
    }),
  );
  return tabs.filter((t) => t !== undefined);
}
