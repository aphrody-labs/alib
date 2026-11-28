import { Glob } from "bun";
import { rm, rmdir } from "node:fs/promises";
import { join } from "node:path";

/** A generated file set: relative path → content. Generators fill it; `apply` makes the directory match it exactly. */
export class Tree extends Map<string, string | Uint8Array> {
  file(path: string, content: string | Uint8Array) {
    if (this.has(path)) throw new Error(`generated twice: ${path}`);
    return this.set(path, content);
  }
}

const digest = (data: string | Uint8Array) => Bun.hash.xxHash3(data);

export type Applied = { written: string[]; removed: string[]; kept: number };

/** Write files whose bytes changed and delete files the tree no longer has (under `owned` globs only). */
export async function apply(tree: Tree, root: string, owned: string[]): Promise<Applied> {
  const written: string[] = [];
  await Promise.all(
    [...tree].map(async ([rel, data]) => {
      const f = Bun.file(join(root, rel));
      if ((await f.exists()) && digest(await f.bytes()) === digest(typeof data === "string" ? Buffer.from(data) : data))
        return;
      await Bun.write(f, data);
      written.push(rel);
    }),
  );
  const removed: string[] = [];
  for (const pattern of owned)
    for await (const rel of new Glob(pattern).scan({ cwd: root, dot: true }))
      if (!tree.has(rel)) {
        await rm(join(root, rel), { force: true });
        removed.push(rel);
      }
  // drop directories the removals emptied, deepest first; rmdir refuses non-empty ones
  const dirs = new Set(
    removed.flatMap((r) =>
      r
        .split("/")
        .slice(0, -1)
        .map((_, i, parts) => parts.slice(0, i + 1).join("/")),
    ),
  );
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) await rmdir(join(root, d)).catch(() => {});
  return {
    written: written.sort(),
    removed: removed.sort(),
    kept: tree.size - written.length,
  };
}

export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
export const slug = (s: string) =>
  s
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "");

/** SKILL.md with YAML frontmatter; `Bun.YAML.stringify` quotes whatever needs quoting. */
export function skill(meta: Record<string, unknown>, body: string) {
  return `---\n${Bun.YAML.stringify(meta, null, 2).trim()}\n---\n${body.trim()}\n`;
}

/** Split `---\n<yaml>\n---\n<body>`; documents without frontmatter come back with `{}`. */
export function frontmatter(src: string): {
  meta: Record<string, any>;
  body: string;
} {
  if (!src.startsWith("---\n")) return { meta: {}, body: src };
  const end = src.indexOf("\n---", 4);
  if (end < 0) return { meta: {}, body: src };
  return {
    meta: (Bun.YAML.parse(src.slice(4, end)) as Record<string, any>) ?? {},
    body: src.slice(src.indexOf("\n", end + 1) + 1),
  };
}
