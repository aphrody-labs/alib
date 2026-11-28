// What the Claude knowledge base is made of: crawled sites (Markdown-first, so docs that serve .md keep the author's
// Markdown) and GitHub repos (their Markdown files). Each entry becomes a site plugin in ~/.claude/src/sites/<name>.
import { join } from "node:path";
import { config, home } from "../../core/src/index.ts";

/** Where the site plugins live: AGENTKIT_SITES_DIR (or AGENTKIT_SITES), else ~/.claude/src/sites. */
export const sitesDir = () =>
  config("sites", { dir: join(home(), ".claude/src/sites") }, { dir: "AGENTKIT_SITES" }).dir;
export const SITES = sitesDir();

/** `skip`: leading path segments that are the same on every page; sections are the next segment. */
export type Site = {
  name: string;
  seed: string;
  skip: number;
  maxPages: number;
  scope?: string[];
};
export const CRAWLS: Site[] = [
  // docs.claude.com and docs.anthropic.com redirect here: API, Agent SDK, MCP, tool use, caching, Managed Agents
  {
    name: "claude-platform",
    seed: "https://platform.claude.com/docs/en/home",
    skip: 2,
    maxPages: 3000,
  },
  // Claude Code: hooks, skills, plugins, settings, subagents, permissions, statusline, output styles…
  {
    name: "claude-code",
    seed: "https://code.claude.com/docs/en/overview",
    skip: 0,
    maxPages: 1000,
  },
  // news, engineering blog, research
  {
    name: "anthropic",
    seed: "https://www.anthropic.com/",
    skip: 0,
    maxPages: 2500,
  },
];

/** GitHub repos whose Markdown goes into the `anthropics` site; a trailing `*` matches every repo of the org with that prefix. */
export const REPOS = [
  "anthropics/claude-code",
  "anthropics/claude-agent-sdk-*",
  "anthropics/skills",
  "anthropics/anthropic-sdk-typescript",
];
export const GITHUB = {
  name: "anthropics",
  seed: "https://github.com/anthropics/",
  skip: 1,
};
