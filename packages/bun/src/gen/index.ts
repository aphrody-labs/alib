#!/usr/bin/env bun
// Derives the whole `bun` plugin and brain.md from sources: upstream docs/docs.json, packages/bun-types, .claude,
// the news mirror, and this package's static/ + src/. Writes only what changed, deletes what is no longer generated.
import { $, Glob } from "bun";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DATA, OUT, PKG, REPO, STATIC, UPSTREAM } from "../paths.ts";
import { Tree, apply, clip } from "../tree.ts";
import { api, surfaceAt } from "./api.ts";
import { changelog, newsDb, readNews } from "./changelog.ts";
import { docs } from "./docs.ts";
import { deprecations, facts, rustPorts, topics } from "./facts.ts";
import { upstream } from "./upstream.ts";

/** Generated output; anything else in OUT (e.g. a user's .bun-first-off) is left alone. */
const OWNED = [
  "skills/**",
  "commands/**",
  "agents/**",
  "hooks/**",
  "bin/**",
  ".claude-plugin/**",
  "brain.md",
  "README.md",
];
/** Pre-rewrite layout: sources used to live inside the generated plugin. */
const LEGACY = ["static", "scripts", ".build"];

const BIN = "bin/bun-plugin";

/**
 * The hook (runs before every Bash call) and the news CLI, AOT-compiled and trimmed into one executable.
 * Recompiled only when a runtime source or the Bun build changes; the stamp records that key.
 */
async function binary(tree: Tree) {
  // its own runtime sources and packages/core, which it imports
  const sources = [
    ...(await Array.fromAsync(new Glob("src/**/*.ts").scan(PKG))).filter((f) => !f.startsWith("src/gen/")),
    ...(await Array.fromAsync(new Glob("../core/src/**/*.ts").scan(PKG))),
  ].sort();
  const key = Bun.hash
    .xxHash3((await Promise.all(sources.map((f) => Bun.file(join(PKG, f)).text()))).join("\0") + Bun.revision)
    .toString(16);
  const stamp = `${BIN}.key`;
  tree.file(stamp, `${key}\n`);
  const prev = Bun.file(join(OUT, BIN));
  if (
    (
      await Bun.file(join(OUT, stamp))
        .text()
        .catch(() => "")
    ).trim() === key &&
    (await prev.exists())
  )
    return void tree.file(BIN, await prev.bytes());
  const dir = await mkdtemp(join(tmpdir(), "bun-plugin-"));
  try {
    const outfile = join(dir, "bun-plugin");
    await Bun.build({
      entrypoints: [join(PKG, "src/bin.ts")],
      compile: { outfile, aot: true, trim: true } as Bun.CompileBuildOptions & { aot: boolean },
      minify: true,
      throw: true,
    });
    tree.file(BIN, await Bun.file(outfile).bytes());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function statics(tree: Tree) {
  for await (const rel of new Glob("**/*").scan({ cwd: STATIC, dot: true }))
    tree.file(rel, await Bun.file(join(STATIC, rel)).text());
}

export async function generate(tree = new Tree()) {
  const sha = (await $`git -C ${UPSTREAM} rev-parse --short HEAD`.text()).trim();
  const news = readNews(newsDb(DATA));
  const tag = news?.releases[0]?.labels;
  const known = await facts(tree, UPSTREAM, REPO, tag, news);
  const [tabs, { surface, deprecated }, before] = await Promise.all([
    docs(tree, UPSTREAM, sha, known.extras),
    api(tree, UPSTREAM, sha),
    tag ? surfaceAt(REPO, tag) : undefined,
    upstream(tree, UPSTREAM),
    statics(tree),
    binary(tree),
  ]);
  if (news) changelog(tree, news);
  const added = before ? surface.filter((s) => !before.has(s)) : [];
  const merged = news?.merged ?? [];
  const gone = deprecations(merged);

  tree.file(
    ".claude-plugin/plugin.json",
    JSON.stringify(
      {
        name: "bun",
        version: `${Bun.version}+${sha}`,
        description: `Bun canary knowledge generated from oven-sh/bun@${sha}: docs, bun-types, changelog, news`,
        author: {
          name: "aphrody-dev",
          email: "contact@aphrody.com",
          url: "https://github.com/aphrody-dev",
        },
        homepage: "https://bun.com/docs",
        repository: "https://github.com/aphrody-dev/agentkit",
        license: "MIT",
        keywords: ["bun", ...tabs.map((t) => t.name), "api", "changelog"],
      },
      null,
      2,
    ) + "\n",
  );

  const releases =
    news?.releases
      .slice(0, 5)
      .map((r) => `${r.title} (${r.day})`)
      .join(", ") ?? "unknown (news mirror empty)";
  tree.file(
    "brain.md",
    `# Bun (generated ${new Date().toISOString().slice(0, 10)} from oven-sh/bun@${sha})
- Runtime here: Bun ${Bun.version} (${Bun.revision.slice(0, 9)}). Latest releases: ${releases}. ${news?.merged.length ?? 0} PRs merged since, unreleased.
- Prefer Bun-native APIs over npm packages. \`Bun\` namespace exports: ${surface.join(", ")}.
- Docs skills: ${tabs.map((t) => `\`bun:${t.name}\` (${t.tab})`).join(", ")}; signatures: \`bun:api\`; versions: \`bun:changelog\`; live GitHub/blog search: \`bun:news\`.
- Training data is stale for Bun: check these skills before using an API, flag or config key. CLI flags: \`references/cli/<cmd>.md\` in each tool skill; lint rules: \`bun:lint\` INDEX-rule-list.
${added.length ? `- New since ${tag}: ${added.map((a) => `Bun.${a}`).join(", ")}.\n` : ""}${known.canary.length ? `- Canary features to use: ${known.canary.join(", ")}.\n` : ""}${gone.length || deprecated ? `- Deprecated: ${[...gone.map((p) => `#${p.number} ${p.title}`), `${deprecated} bun-types declarations (\`bun:api\` references/DEPRECATED.md)`].join("; ")}.\n` : ""}- Rust: ${known.crates.all.length} workspace crates (\`bun:crates\`)${
      known.crates.added.length
        ? `, new since ${tag}: ${known.crates.added
            .filter((c) => c.split("/").length === 2)
            .map((c) => c.slice(4))
            .join(", ")}`
        : ""
    }${
      rustPorts(merged).length
        ? `; ported to Rust: ${rustPorts(merged)
            .map((p) => `#${p.number}`)
            .join(", ")}`
        : ""
    }.
${
  merged.length
    ? `## Canary by topic (merged, unreleased)\n${topics(merged)
        .slice(0, 8)
        .map(
          ([t, prs]) =>
            `- ${t}: ${prs
              .slice(0, 3)
              .map((p) => clip(p, 70))
              .join("; ")}`,
        )
        .join("\n")}\n`
    : ""
}${
      news?.open.length
        ? `## Open core PRs\n- ${news.open
            .slice(0, 8)
            .map((p) => clip(`#${p.number} ${p.title}`, 70))
            .join("; ")}\n`
        : ""
    }`,
  );

  const list = (prefix: string, suffix: string) =>
    [...tree.keys()]
      .filter((k) => k.startsWith(prefix) && k.endsWith(suffix))
      .map((k) => `\`${k.slice(prefix.length, -suffix.length)}\``)
      .sort()
      .join(", ");
  tree.file(
    "README.md",
    `# bun — Claude Code plugin (generated, do not edit)

Source: \`agentkit/packages/bun\` (\`bun run --filter @aphrody/bun gen\`), derived from oven-sh/bun@${sha}.

| Type | Names |
|---|---|
| Skills | ${list("skills/", "/SKILL.md")} |
| Commands | ${list("commands/", ".md")} |
| Agents | ${list("agents/", ".md")} |
| Hook | \`PreToolUse\` Bash → \`bin/bun-plugin hook\`: denies npm/npx/yarn/pnpm/node/tsx/jest/vitest with the Bun equivalent. Opt out with \`.bun-first-off\` or \`BUN_FIRST=0\`. |
| News | \`bin/bun-plugin news <stats|recent|search|show|digest>\` and \`bin/bun-plugin ingest\` over \`${relative(OUT, DATA)}/bun-news.db\` |
| Sync | systemd user timers from \`src/timers.ts\`: ingest hourly, digest daily, upstream sync + regenerate every 6h |

\`bin/bun-plugin\` is AOT-compiled (\`compile: { aot: true, trim: true }\`).
`,
  );
  return { tree, sha, tabs, surface, news };
}

// Run alone, this regenerates the whole agentkit plugin: Bun knowledge is one part of it, and writing only this part
// would delete the others (they share OWNED paths).
if (import.meta.main) await import("../../../plugin/src/gen.ts").then((m) => m.main());
