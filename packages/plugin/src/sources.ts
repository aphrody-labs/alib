// Upstream skill collections merged into the agentkit plugin. Git sources are kept as shallow clones and refreshed on
// every generation; local sources are forks under ~/.claude/src. Tools a skill names that agentkit doesn't have are
// mapped to the code-mode MCP in `note`.
import { $ } from "bun";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** `skills`: dir of <name>/SKILL.md; `agents`: dir of <name>.agent.md / <name>.md subagents; `commands`: dir of <name>.md slash commands. */
export type Source = {
  name: string;
  git?: string;
  local?: string;
  skills?: string;
  agents?: string;
  commands?: { dir: string; prefix: string };
  note?: string;
};

const SRC = join(Bun.env.HOME!, ".claude/src");
export const CACHE = Bun.env.AGENTKIT_SOURCES ?? join(Bun.env.HOME!, ".cache/agentkit/sources");

export const SOURCES: Source[] = [
  { name: "anthropic", local: join(SRC, "skills"), skills: "skills" },
  {
    name: "cloudflare",
    git: "https://github.com/cloudflare/skills.git",
    skills: "skills",
    note: "Cloudflare API calls go through the agentkit MCP: `execute` with `agentkit.cloudflare.request(method, path, body)` (token from CLOUDFLARE_API_TOKEN).",
  },
  {
    name: "figma",
    git: "https://github.com/figma/mcp-server-guide.git",
    skills: "skills",
    note: "Figma's remote MCP tools are replaced by the agentkit MCP: `execute` with `agentkit.figma.{parseUrl, file, nodes, images, variables, library, comments}` (REST, FIGMA_TOKEN). Tools that write to the canvas need Figma's own MCP and are not available.",
  },
  // google/zerocopy: proof-grade unsafe Rust (Bun's Rust port), plus joshlf/skills vendored and hash-pinned
  // (robust-code, clear-writing, commit-message, comment-guidelines, architectural-design, research-wheel, …)
  {
    name: "zerocopy",
    git: "https://github.com/google/zerocopy.git",
    skills: "skills",
    note: "References to zerocopy's `AGENTS.md`, `anneal/` and `ci/` apply only inside google/zerocopy; elsewhere follow the project's own AGENTS.md/CLAUDE.md. Our commit rules win over `commit-message`/`authorship-disclosure`: no AI trailers, identity aphrody-dev.",
  },
  // github/* through the aphrody-labs forks that packages/forks keeps merged with upstream
  {
    name: "awesome-copilot",
    git: "https://github.com/aphrody-labs/awesome-copilot.git",
    skills: "skills",
    agents: "agents",
    note: "GitHub tools (Copilot's `github/*` MCP tools) go through the agentkit MCP: `execute` with `agentkit.github.call(name, args)` (tool names from `agentkit.github.tools()`), or `agentkit.github.rest`/`graphql`.",
  },
  {
    name: "spec-kit",
    git: "https://github.com/aphrody-labs/spec-kit.git",
    commands: { dir: "templates/commands", prefix: "speckit-" },
    note: 'spec-kit (spec → plan → tasks): its scripts and templates live in the project\'s `.specify/`; create it once with `uvx --from git+https://github.com/github/spec-kit.git specify init --here --ai claude`. Hand each task in tasks.md to the A2A board: `agentkit-a2a send <agent> "<task>"`.',
  },
];

/** The root directory of a source, cloning or fast-forwarding git sources first. */
export async function checkout(s: Source): Promise<string | undefined> {
  if (s.local) return existsSync(s.local) ? s.local : undefined;
  const dir = join(CACHE, s.name);
  const git = existsSync(join(dir, ".git"))
    ? await $`git -C ${dir} pull -q --ff-only --depth 1`.quiet().nothrow()
    : await $`git clone -q --depth 1 ${s.git!} ${dir}`.quiet().nothrow();
  if (git.exitCode && !existsSync(join(dir, ".git"))) {
    console.error(`${s.name}: ${git.stderr.toString().trim()}`);
    return;
  }
  return dir;
}
