#!/usr/bin/env bun
// agentkit's one Claude Code plugin, derived from the packages: packages/bun (Bun docs, API, changelog, news,
// bun-first hook, AOT bin/bun-plugin), packages/goal (skill + Stop/SessionStart hooks), site plugins made by
// `crawl plugin` (skills + search commands), the agent-browser skill, packages/apm's skill packages (autopilot, apm
// guide) and packages/mcp (the code-mode MCP server). Writes only what changed into agentkit/plugin; the marketplace at
// agentkit/.claude-plugin lists it. plugin.json, marketplace.json and primitive rendering are ./marketplace.ts, the
// generator `agentkit apm pack` uses too.
import { Glob } from "bun";
import { chmod } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { discover } from "../../apm/src/primitives.ts";
import { pluginManifest, renderPrimitive, writeMarketplace } from "./marketplace.ts";

export const ROOT = join(import.meta.dir, "../../..");
export const OUT = Bun.env.AGENTKIT_PLUGIN_OUT ?? join(ROOT, "plugin");
export const SITES = Bun.env.AGENTKIT_SITES ?? join(Bun.env.HOME!, ".claude/src/sites");
process.env.BUN_PLUGIN_OUT = OUT; // packages/bun's generator reads its output dir (for the AOT binary cache) from here

const { SOURCES, checkout } = await import("./sources.ts");
const { generate } = await import("../../bun/src/gen/index.ts");
const { Tree, apply } = await import("../../bun/src/tree.ts");
const { brain: claudeBrain } = await import("../../claude/src/brain.ts");

/** Files under `dir` (relative paths), as bytes. */
async function files(dir: string, pattern = "**/*") {
  const out: [string, Uint8Array][] = [];
  for await (const rel of new Glob(pattern).scan({ cwd: dir, dot: true }))
    out.push([rel, await Bun.file(join(dir, rel)).bytes()]);
  return out;
}

// claude-mem skills name its MCP tools; in agentkit they are the `agentkit.mem` namespace of the one MCP server
const MEM_TOOLS =
  /\b(get_observations|get_tool_uses|save_memory|dumb_search|work_state_(read|write)|(build|rebuild|prime|reprime|query|list)_corp(us|ora)|smart_(search|outline|unfold))\b|mcp-search/;
const { surface } = await import("../../mcp/src/surface.ts");
const API = await surface();
const MEM_API = API.entries.filter((e) => e.namespace === "mem" && e.signature.includes("function")).map((e) => e.name);
const MEM_NOTE =
  "claude-mem's MCP tools are the `agentkit.mem` namespace of the agentkit MCP server: `search` it, then `execute`, e.g. " +
  '`async () => (await agentkit.mem.search("auth", { limit: 20 })).text`, then `agentkit.mem.timeline(id)` and `agentkit.mem.observations([ids])`. ' +
  `All of it: ${MEM_API.map((n) => `\`${n}\``).join(", ")}.`;

const OWNED = [
  "skills/**",
  "commands/**",
  "agents/**",
  "output-styles/**",
  "hooks/**",
  "bin/**",
  ".claude-plugin/**",
  ".mcp.json",
  "brain.md",
  "README.md",
];
const STATIC = join(import.meta.dir, "../static");
const OWNER = { name: "Aphrody", email: "contact@aphrody.com", url: "https://aphrody.com" };
/** agentkit/.claude-plugin/marketplace.json: the one plugin. */
export const MARKETPLACE = {
  name: "agentkit",
  owner: { name: OWNER.name, email: OWNER.email },
  plugins: [
    {
      name: "agentkit",
      source: "./plugin",
      description:
        "agentkit: Bun knowledge, claude-mem, agent-browser, agent-desktop, crawled sites, goal loop, subagents, one code-mode MCP",
    },
  ],
};
/** The generated `agentkit apm` command reference (packages/apm/src/docs.ts). */
const apmReference = async () => (await import("../../apm/src/docs.ts")).reference();

export async function build(tree = new Tree()) {
  const bun = await generate(tree);
  // Claude Code knowledge (packages/claude): latest version, new features, the Claude/Anthropic site skills
  const claude = await claudeBrain(SITES);
  if (claude) tree.set("brain.md", `${tree.get("brain.md")}\n${claude}`);
  for (const k of [".claude-plugin/plugin.json", "README.md", "hooks/hooks.json"]) tree.delete(k);

  // agentkit's subagent templates and output styles (packages/plugin/static)
  for (const [rel, data] of await files(STATIC)) tree.set(rel, data);

  // goal loop
  for (const [rel, data] of await files(join(ROOT, "packages/goal/skills/goal"))) tree.file(`skills/goal/${rel}`, data);

  // agentkit's own skills: the repo's (.claude/skills: agent-browser, claude-mem's, release flow…) and agent-desktop's
  // (embedded in agent_core)
  const memNoted = (data: Uint8Array) => {
    const text = new TextDecoder().decode(data);
    return MEM_TOOLS.test(text) ? `${text.trimEnd()}\n\n> agentkit: ${MEM_NOTE}\n` : data;
  };
  for (const dir of [".claude/skills", "src/agent_core/skills"])
    for await (const manifest of new Glob("*/SKILL.md").scan(join(ROOT, dir))) {
      const skill = manifest.split("/")[0]!;
      if (tree.has(`skills/${skill}/SKILL.md`)) continue;
      for (const [rel, data] of await files(join(ROOT, dir, skill)))
        tree.file(`skills/${skill}/${rel}`, rel === "SKILL.md" ? memNoted(data) : data);
    }
  // apm's packages (packages/apm/packages/**/apm.yml: apm-guide, autopilot, pr-description-skill), read the way
  // `agentkit apm install` reads any package and rendered by the shared plugin renderer: skills (.apm/skills/* and
  // root-SKILL.md skill packages), agents, prompts → commands
  const apmPackages = join(ROOT, "packages/apm/packages");
  const pkgDirs = [...new Glob("**/apm.yml").scanSync({ cwd: apmPackages, dot: true })]
    .filter((p) => !p.includes("apm_modules/") && !p.includes("node_modules/"))
    .map((p) => join(apmPackages, dirname(p)))
    .sort();
  for (const dir of pkgDirs)
    for (const p of await discover(dir)) {
      const out = await renderPrimitive(p);
      if (!out || out.some(([rel]) => tree.has(rel))) continue; // first one to claim a name wins
      for (const [rel, data] of out)
        tree.file(rel, rel === `skills/${p.name}/SKILL.md` && typeof data !== "string" ? memNoted(data) : data);
    }
  // the `agentkit apm` command reference, rendered from its command table
  if (tree.has("skills/apm-usage/SKILL.md")) tree.set("skills/apm-usage/commands.md", await apmReference());

  // upstream collections (Anthropic, Cloudflare, Figma, awesome-copilot, spec-kit): first one to claim a name wins
  const external: Record<string, number> = {};
  const noted = (data: Uint8Array, note?: string) =>
    note ? `${new TextDecoder().decode(data).trimEnd()}\n\n> agentkit: ${note}\n` : data;
  for (const s of SOURCES) {
    const root = await checkout(s);
    if (!root) continue;
    const count = () => (external[s.name] = (external[s.name] ?? 0) + 1);
    // Copilot agents → Claude Code subagents: name from the file, description kept, Copilot's tools/model dropped
    if (s.agents)
      for (const [rel, data] of await files(join(root, s.agents), "*.md")) {
        const name = rel
          .replace(/(\.agent)?\.md$/, "")
          .toLowerCase()
          .replaceAll(/[^a-z0-9]+/g, "-")
          .replaceAll(/^-|-$/g, "");
        if (tree.has(`agents/${name}.md`)) continue;
        const text = new TextDecoder().decode(data);
        const [, front = "", body = text] = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text) ?? [];
        const meta = (() => {
          try {
            return Bun.YAML.parse(front) as { description?: unknown } | null;
          } catch {
            return null;
          }
        })();
        const description = String(meta?.description ?? name)
          .replaceAll(/\s+/g, " ")
          .trim();
        tree.file(
          `agents/${name}.md`,
          noted(
            new TextEncoder().encode(
              `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body.trimStart()}`,
            ),
            s.note,
          ),
        );
        count();
      }
    if (s.commands)
      for (const [rel, data] of await files(join(root, s.commands.dir), "*.md")) {
        const name = `${s.commands.prefix}${rel.replace(/\.md$/, "")}`;
        if (tree.has(`commands/${name}.md`)) continue;
        tree.file(`commands/${name}.md`, noted(data, s.note));
        count();
      }
    if (!s.skills) continue;
    const dir = join(root, s.skills);
    for await (const manifest of new Glob("*/SKILL.md").scan(dir)) {
      const skill = manifest.split("/")[0]!;
      if (tree.has(`skills/${skill}/SKILL.md`)) continue;
      for (const [rel, data] of await files(join(dir, skill))) {
        tree.file(`skills/${skill}/${rel}`, rel === "SKILL.md" ? noted(data, s.note) : data);
      }
      count();
    }
  }

  // crawled sites: each site plugin's skill and search command, pointed at the agentkit MCP instead of its own
  const sites: string[] = [];
  for await (const manifest of new Glob("*/.claude-plugin/plugin.json").scan(SITES)) {
    const site = manifest.split("/")[0]!;
    sites.push(site);
    for (const [rel, data] of await files(join(SITES, site, "skills"))) tree.file(`skills/${rel}`, data);
    const cmd = Bun.file(join(SITES, site, "commands/search.md"));
    if (await cmd.exists())
      tree.file(
        `commands/${site}-search.md`,
        (await cmd.text())
          .replaceAll(`\${CLAUDE_PLUGIN_ROOT}/llms.txt`, `the site's llms.txt (agentkit.sites.read("${site}"))`)
          .replace(
            /the `[^`]+` MCP server's `agent_browser_read` tool/,
            "the agentkit MCP (`execute`: `agentkit.browser.read(url)`)",
          ),
      );
  }

  const mcp = relative(OUT, join(ROOT, "packages/mcp/src/server.ts"));
  const goal = relative(OUT, join(ROOT, "packages/goal/src/hook.ts"));

  // claude-mem: its Claude Code hooks (packages/mem/src/hooks.ts), each run from source by Bun
  // (packages/mem/src/main.ts). `--cwd` keeps the project's bunfig (preloads) out of the hook; the payload's `cwd`
  // names the project.
  const memDir = join(ROOT, "packages/mem");
  const memCwd = `\${CLAUDE_PLUGIN_ROOT}/${relative(OUT, memDir)}`;
  const { HOOKS: memHooks } = await import("../../mem/src/hooks.ts");
  const mem: Record<string, object[]> = {};
  for (const [event, groups] of Object.entries(memHooks))
    mem[event] = groups.map(({ matcher, args, timeout, async }) => ({
      ...(matcher && { matcher }),
      hooks: [
        {
          type: "command",
          command: "bun",
          args: ["--cwd", memCwd, "src/main.ts", ...args],
          ...(timeout && { timeout }),
          ...(async && { async: true }),
        },
      ],
    }));
  // its hooks module (auto-clear, session-start card), bundled from source like claude-mem's own build does
  const mod = await Bun.build({
    entrypoints: [join(memDir, "src/mods/hooks-module.ts")],
    format: "esm",
    target: "node",
  });
  if (!mod.success) throw new AggregateError(mod.logs, "claude-mem hooks module");
  tree.file(
    "hooks/hooks-module.js",
    `// Built from agentkit/packages/mem/src/mods by packages/plugin/src/gen.ts. Edit the source, not this file.\n${await mod.outputs[0]!.text()}`,
  );

  // agentkit's own hooks first (bun-first policy, goal loop), then claude-mem's groups for the same events
  const hooks: Record<string, object[]> = {
    PreToolUse: [
      {
        matcher: "Bash",
        hooks: [
          {
            type: "command",
            command: "${CLAUDE_PLUGIN_ROOT}/bin/bun-plugin",
            args: ["hook"],
            timeout: 5,
          },
        ],
      },
    ],
    Stop: [
      {
        hooks: [
          {
            type: "command",
            command: "bun",
            args: [`\${CLAUDE_PLUGIN_ROOT}/${goal}`],
            timeout: 10,
          },
        ],
      },
    ],
    SessionStart: [
      {
        hooks: [
          {
            type: "command",
            command: "bun",
            args: [`\${CLAUDE_PLUGIN_ROOT}/${goal}`],
            timeout: 10,
          },
        ],
      },
    ],
  };
  for (const [event, groups] of Object.entries(mem)) hooks[event] = [...(hooks[event] ?? []), ...groups];
  tree.file(
    ".mcp.json",
    `${JSON.stringify({ mcpServers: { agentkit: { command: "bun", args: [`\${CLAUDE_PLUGIN_ROOT}/${mcp}`] } } }, null, 2)}\n`,
  );
  tree.file(
    "hooks/hooks.json",
    `${JSON.stringify(
      {
        description: "agentkit: Bun-first command policy, autonomous goal loop, claude-mem memory capture",
        modules: ["./hooks-module.js"],
        hooks,
      },
      null,
      2,
    )}\n`,
  );
  const version = `${new Date().toISOString().slice(0, 10).replaceAll("-", ".")}+${bun.sha}`;
  tree.file(
    ".claude-plugin/plugin.json",
    pluginManifest({
      name: "agentkit",
      version,
      description: `agentkit: Bun canary knowledge (oven-sh/bun@${bun.sha}), the goal loop, Anthropic/Cloudflare/Figma skills, ${sites.length} crawled site(s), agent-browser, and one code-mode MCP server.`,
      author: OWNER,
      repository: "https://github.com/aphrody-labs/agentkit",
      license: "MIT",
      outputStyles: "./output-styles/",
      keywords: ["bun", "agent-browser", "mcp", "code-mode", ...sites],
    }),
  );
  const list = (prefix: string, suffix: string) =>
    [...tree.keys()]
      .filter((k) => k.startsWith(prefix) && k.endsWith(suffix))
      .map((k) => `\`${k.slice(prefix.length, -suffix.length)}\``)
      .sort()
      .join(", ");
  tree.file(
    "README.md",
    `# agentkit — Claude Code plugin (generated, do not edit)

Source: \`agentkit/packages/plugin\` (\`bun run --filter @aphrody/plugin gen\`), version ${version}.

| Part | What |
|---|---|
| MCP | \`agentkit\` (code mode): \`search\` the typed API, \`execute\` TypeScript against \`agentkit.{${Object.keys(API.modules).sort().join(", ")}}\` |
| Skills | ${list("skills/", "/SKILL.md")} |
| Commands | ${list("commands/", ".md")} |
| Agents | ${list("agents/", ".md")} |
| Hooks | PreToolUse Bash → \`bin/bun-plugin hook\` (Bun-first); Stop + SessionStart → goal loop; ${Object.keys(mem).join(", ")} → claude-mem (\`bun packages/mem/src/main.ts hook claude-code …\`, worker started by Bun), \`hooks/hooks-module.js\` (claude-mem mods) |
| Sites | ${sites.map((s) => `\`${s}\``).join(", ") || "none"} (from \`crawl plugin\`) |
| Upstream skills, agents, commands | ${Object.entries(external)
      .map(([k, n]) => `${k} (${n})`)
      .join(", ")} |
`,
  );
  return { tree, sha: bun.sha, sites, version, external };
}

if (import.meta.main) await main();

export async function main() {
  const { tree, version, sites } = await build();
  const { written, removed, kept } = await apply(tree, OUT, OWNED);
  await chmod(join(OUT, "bin/bun-plugin"), 0o755);
  await writeMarketplace(ROOT, MARKETPLACE);
  console.log(
    `agentkit plugin ${version}: ${sites.length} sites; ${written.length} written, ${removed.length} removed, ${kept} unchanged → ${OUT}`,
  );
}
