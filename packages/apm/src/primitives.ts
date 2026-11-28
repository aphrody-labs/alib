// Agent primitives: what a skill/agent/prompt/command/hook package contains, found on disk by naming convention.
import { readdir, stat } from "node:fs/promises";
import { basename, join, relative } from "node:path";

export type PrimitiveKind = "skill" | "agent" | "prompt" | "command" | "hook" | "instruction";
export type Primitive = { kind: PrimitiveKind; name: string; path: string };

/** Every file under a directory (or a skill primitive), relative, sorted. */
export async function files(target: string | Primitive): Promise<string[]> {
  const root = typeof target === "string" ? target : target.path;
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === ".git") continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(relative(root, p));
    }
  };
  await walk(root);
  return out.sort();
}

export function frontmatter(text: string): { meta: Record<string, unknown>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = Bun.YAML.parse(m[1] ?? "");
  return { meta: meta && typeof meta === "object" ? (meta as Record<string, unknown>) : {}, body: m[2] ?? "" };
}

export function withFrontmatter(meta: Record<string, unknown>, body: string): string {
  return `---\n${Bun.YAML.stringify(meta, null, 2).trimEnd()}\n---\n${body}`;
}

const SUFFIX: [RegExp, PrimitiveKind][] = [
  [/\.agent\.md$/, "agent"],
  [/\.prompt\.md$/, "prompt"],
  [/\.instructions\.md$/, "instruction"],
];
const DIR_KIND: Record<string, PrimitiveKind> = { agents: "agent", prompts: "prompt", commands: "command" };

/** Primitives of a package directory: `SKILL.md` dirs, `*.agent.md`, `*.prompt.md`, `agents|prompts|commands/*.md`, `hooks/*.json`. */
export async function discover(dir: string): Promise<Primitive[]> {
  const found = new Map<string, Primitive>();
  for (const rel of await files(dir)) {
    const abs = join(dir, rel);
    const parts = rel.split("/");
    const file = parts.at(-1) ?? "";
    const parent = parts.at(-2) ?? "";
    if (file === "SKILL.md") {
      const skillDir = join(dir, ...parts.slice(0, -1));
      const name = parts.length > 1 ? basename(skillDir) : basename(dir);
      found.set(`skill:${name}`, { kind: "skill", name, path: parts.length > 1 ? skillDir : dir });
      continue;
    }
    if (parts.some((p) => p === "skills")) continue; // files inside a skill belong to it
    const suffix = SUFFIX.find(([re]) => re.test(file));
    if (suffix) found.set(`${suffix[1]}:${file}`, { kind: suffix[1], name: file.replace(suffix[0], ""), path: abs });
    else if (file.endsWith(".md") && DIR_KIND[parent])
      found.set(`${DIR_KIND[parent]}:${file}`, { kind: DIR_KIND[parent], name: file.slice(0, -3), path: abs });
    else if (file.endsWith(".json") && parent === "hooks")
      found.set(`hook:${file}`, { kind: "hook", name: file.slice(0, -5), path: abs });
  }
  if (!(await stat(dir).catch(() => undefined))?.isDirectory()) return [];
  return [...found.values()].sort((a, b) => `${a.kind}/${a.name}`.localeCompare(`${b.kind}/${b.name}`));
}
