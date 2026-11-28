// Facts for brain.md and the tool skills, derived from the upstream tree and the news mirror: CLI flags, canary
// features, lint rules, Cargo crates, topics of merged PRs, deprecations, and what a release tag lacked.
import { $, Glob } from "bun";
import { basename, join } from "node:path";
import { Tree, frontmatter, skill } from "../tree.ts";
import type { News } from "./changelog.ts";

/** `docs/snippets/cli/<cmd>.mdx` → the docs skill that covers the command. */
const CLI_SKILL: Record<string, string> = {
  build: "bundler",
  compile: "compiler",
  format: "format",
  lint: "lint",
  test: "test",
  run: "runtime",
};
export const cliSkill = (cmd: string) => CLI_SKILL[cmd] ?? "pm";

const text = (html: string) =>
  html
    .replaceAll(/<[^>]+>|\{" "\}/g, "")
    .replaceAll(/\s+/g, " ")
    .trim();

export type Flag = { flag: string; type: string; desc: string };
export function flags(mdx: string): Flag[] {
  return [...mdx.matchAll(/<ParamField path="([^"]+)" type="([^"]+)"[^>]*>([\s\S]*?)<\/ParamField>/g)].map(
    ([, flag, type, desc]) => ({
      flag: flag!,
      type: type!,
      desc: text(desc!),
    }),
  );
}

/** Text of the first `<Warning>` of a page: upstream marks new and experimental features this way. */
export const warning = (mdx: string) => text(/<Warning>([\s\S]*?)<\/Warning>/.exec(mdx)?.[1] ?? "");
/**
 * A warning that says "X is experimental" (or new) names a canary feature, which we use by default: X, or the page
 * title when X is "This API". Undefined for other warnings.
 */
export function canaryFeature(w: string, title: string) {
  const m = /^(.*?)\s+(?:is|are)\s+(?:still\s+|new and\s+)?\**(?:experimental|new)\b/i.exec(w);
  if (!m) return;
  const x = m[1]!.replaceAll("**", "").trim();
  return /^(this|the) (api|feature)$/i.test(x) ? title : x.charAt(0).toUpperCase() + x.slice(1);
}

/** Merged PR titles are `topic[, topic]: what`; the first topic groups them. */
export function topics(titles: { number: number; title: string }[]) {
  const by = new Map<string, string[]>();
  for (const { number, title } of titles) {
    const m = /^([\w.:/ -]+?)(?:,[^:]*)?: (.+)$/.exec(title);
    if (!m) continue;
    const t = m[1]!.trim().toLowerCase();
    by.set(t, [...(by.get(t) ?? []), `#${number} ${m[2]}`]);
  }
  return [...by].sort((a, b) => b[1].length - a[1].length);
}

export const deprecations = (titles: { number: number; title: string }[]) =>
  titles.filter((p) => /deprecat/i.test(p.title));
export const rustPorts = (titles: { number: number; title: string }[]) =>
  titles.filter((p) => /\bin Rust\b|\bto Rust\b|→ Rust/i.test(p.title));

export type Facts = {
  /** Markdown appended to a docs skill's SKILL.md, keyed by skill name. */
  extras: Map<string, string[]>;
  canary: string[];
  crates: { all: string[]; added: string[] };
};

async function cli(tree: Tree, root: string, extras: Facts["extras"]) {
  const dir = join(root, "docs/snippets/cli");
  for (const f of (await Array.fromAsync(new Glob("*.mdx").scan(dir))).sort()) {
    const cmd = basename(f, ".mdx");
    const list = flags(await Bun.file(join(dir, f)).text());
    if (!list.length) continue;
    const name = cliSkill(cmd);
    const rel = `references/cli/${cmd}.md`;
    tree.file(
      `skills/${name}/${rel}`,
      `# bun ${cmd} flags\n\n${list.map((l) => `- \`${l.flag}\` (${l.type})${l.desc ? ` — ${l.desc}` : ""}`).join("\n")}\n`,
    );
    extras.set(name, [...(extras.get(name) ?? []), `- **\`bun ${cmd}\` flags** (${list.length}) → [${rel}](${rel})`]);
  }
}

async function canary(root: string, extras: Facts["extras"]) {
  const docs = join(root, "docs");
  /** skill → feature → pages */
  const found = new Map<string, Map<string, string[]>>();
  for (const rel of (await Array.fromAsync(new Glob("*/**/*.mdx").scan(docs))).sort()) {
    if (rel.startsWith("snippets/") || rel.startsWith("lint/rules/")) continue;
    const src = await Bun.file(join(docs, rel)).text();
    const f = canaryFeature(warning(src), String(frontmatter(src).meta.title ?? basename(rel, ".mdx")));
    if (!f) continue;
    const skill = found.get(rel.split("/")[0]!) ?? new Map<string, string[]>();
    found.set(rel.split("/")[0]!, skill.set(f, [...(skill.get(f) ?? []), rel]));
  }
  const all = new Set<string>();
  for (const [skill, features] of found)
    for (const [f, pages] of features) {
      all.add(f);
      extras.set(skill, [
        ...(extras.get(skill) ?? []),
        `- **Canary feature, prefer it:** ${f} → ${pages.map((p) => `[${basename(p, ".mdx")}](references/${p})`).join(", ")}`,
      ]);
    }
  return [...all];
}

/** One index of every lint rule, by plugin, from the generated rule pages' frontmatter. */
async function lintRules(tree: Tree, root: string, extras: Facts["extras"]) {
  const dir = join(root, "docs/lint/rules");
  const by = new Map<string, string[]>();
  let n = 0;
  for (const rel of (await Array.fromAsync(new Glob("*/*.mdx").scan(dir))).sort()) {
    const src = await Bun.file(join(dir, rel)).text();
    const { meta } = frontmatter(src);
    if (meta.deprecated === true) continue;
    tree.file(`skills/lint/references/lint/rules/${rel}`, src);
    const tags = [
      meta.category,
      meta.fixable !== "no" && `fix:${meta.fixable}`,
      meta.typeAware && "type-aware",
      meta.default !== "off" && `default:${meta.default}`,
    ]
      .filter(Boolean)
      .join(", ");
    const plugin = String(meta.plugin ?? rel.split("/")[0]);
    by.set(plugin, [
      ...(by.get(plugin) ?? []),
      `- [${meta.title}](lint/rules/${rel}) (${tags}) — ${meta.description ?? ""}`,
    ]);
    n++;
  }
  if (!n) return;
  tree.file(
    "skills/lint/references/INDEX-rule-list.md",
    `# bun lint rules (${n})\n\n${[...by].map(([p, rows]) => `## ${p} (${rows.length})\n\n${rows.join("\n")}`).join("\n\n")}\n`,
  );
  extras.set("lint", [
    ...(extras.get("lint") ?? []),
    `- **Rules** (${n}, ${by.size} plugins) → [references/INDEX-rule-list.md](references/INDEX-rule-list.md)`,
  ]);
}

const members = (toml: string) =>
  ((Bun.TOML.parse(toml) as { workspace?: { members?: string[] } }).workspace?.members ?? []).slice().sort();

/** Cargo workspace crates; `added` are members that the release tag's Cargo.toml did not have. */
async function crates(tree: Tree, root: string, repo: string, tag: string | undefined, news: News | undefined) {
  const all = members(await Bun.file(join(root, "Cargo.toml")).text());
  const before = tag ? await $`git -C ${repo} show ${tag}:Cargo.toml`.quiet().nothrow() : undefined;
  const added = before?.exitCode === 0 ? all.filter((m) => !members(before.stdout.toString()).includes(m)) : [];
  const ports = rustPorts(news?.merged ?? []);
  const jsc = all.filter((m) => m.endsWith("_jsc"));
  tree.file(
    "skills/crates/SKILL.md",
    skill(
      {
        name: "crates",
        description: `Bun's Rust Cargo workspace (${all.length} crates, ${jsc.length} *_jsc binding crates) and code recently ported to Rust. Use when reading or changing Bun internals, or asking which crate implements a feature.`,
      },
      `# Bun Rust crates

\`*_jsc\` crates hold the JavaScriptCore bindings of the pure crate of the same name (${jsc.map((j) => `\`${basename(j)}\``).join(", ")}).
${added.length ? `\n## New since ${tag}\n\n${added.map((a) => `- \`${a}\``).join("\n")}\n` : ""}${ports.length ? `\n## Ported to Rust (merged, unreleased)\n\n${ports.map((p) => `- #${p.number} ${p.title}`).join("\n")}\n` : ""}
## Workspace members

${all.map((m) => `- \`${m}\``).join("\n")}`,
    ),
  );
  return { all, added };
}

export async function facts(
  tree: Tree,
  root: string,
  repo: string,
  tag: string | undefined,
  news: News | undefined,
): Promise<Facts> {
  const extras: Facts["extras"] = new Map();
  await cli(tree, root, extras);
  await lintRules(tree, root, extras);
  const found = await canary(root, extras);
  return {
    extras,
    canary: found,
    crates: await crates(tree, root, repo, tag, news),
  };
}
