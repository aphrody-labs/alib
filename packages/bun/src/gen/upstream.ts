// oven-sh/bun's own .claude: contributor skills (slash-only), commands, docs.
import { Glob } from "bun";
import { exists } from "node:fs/promises";
import { basename, join } from "node:path";
import { Tree, frontmatter } from "../tree.ts";

const scan = async (cwd: string, pattern = "**/*") =>
  (await exists(cwd)) ? Array.fromAsync(new Glob(pattern).scan({ cwd, dot: true })) : [];

/** Upstream skills are contributor workflows: keep them out of model auto-invocation. */
export const slashOnly = (src: string) =>
  "disable-model-invocation" in frontmatter(src).meta
    ? src
    : src.replace("---\n", "---\ndisable-model-invocation: true\n");

/** Commands without frontmatter get a description from their first heading. */
export const withDescription = (src: string, file: string) => {
  if (src.startsWith("---")) return src;
  const title =
    src
      .split("\n")
      .find((l) => l.startsWith("# "))
      ?.slice(2)
      .trim() ?? basename(file, ".md");
  return `---\ndescription: ${JSON.stringify(title)}\n---\n${src}`;
};

export async function upstream(tree: Tree, root: string) {
  const skills = join(root, ".claude/skills");
  const commands = join(root, ".claude/commands");
  const docs = join(root, ".claude/docs");
  const read = (dir: string, rel: string) => Bun.file(join(dir, rel)).text();
  await Promise.all([
    ...(await scan(skills)).map(async (rel) => {
      const src = await read(skills, rel);
      // `foo.md` is a single-file skill; `foo/SKILL.md` and its siblings are a directory skill
      if (!rel.includes("/")) tree.file(`skills/${basename(rel, ".md")}/SKILL.md`, slashOnly(src));
      else tree.file(`skills/${rel}`, basename(rel) === "SKILL.md" ? slashOnly(src) : src);
    }),
    ...(await scan(commands, "*.md")).map(async (f) =>
      tree.file(`commands/${f}`, withDescription(await read(commands, f), f)),
    ),
    ...(await scan(docs)).map(async (rel) =>
      tree.file(`skills/verify/references/claude-docs/${rel}`, await read(docs, rel)),
    ),
  ]);
}
