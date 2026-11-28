// Site → Claude Code plugin: the crawled site as a skill (references + WebP assets) and llms.txt for offline answers,
// and agent-browser's own MCP server (`agent-browser mcp`) for the live site. Plugins of every crawled site share one
// marketplace in the output directory.
import { Glob } from "bun";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { llms, skill, type Layout } from "./export.ts";
import type { Store } from "./store.ts";

export async function plugin(store: Store, seed: string, out: string, layout: Layout = {}) {
  const host = new URL(seed).hostname.replace(/^www\./, "");
  const name = layout.name ?? host.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-");
  const dir = join(out, name);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });

  const s = await skill(store, seed, join(dir, "skills"), { ...layout, name });
  const l = await llms(store, seed, dir, layout);
  const home = store.db.query<{ title: string }, [string]>("SELECT title FROM pages WHERE url = ?").get(seed);
  const title = home?.title?.split(/\s[|–-]\s/)[0]?.trim() || host;
  const version = new Date().toISOString().slice(0, 10).replaceAll("-", ".");
  const skillDir = `skills/${s.dir.split("/").at(-1)}`;
  const description = `${title} (${host}) for Claude: ${s.pages} pages as a skill with ${s.assets} images, llms.txt, and the live site through agent-browser.`;

  await Promise.all([
    Bun.write(
      join(dir, ".claude-plugin/plugin.json"),
      `${JSON.stringify({ name, version, description, homepage: seed, author: { name: "aphrody-dev", email: "contact@aphrody.com" }, keywords: [host, "agent-browser", "knowledge"] }, null, 2)}\n`,
    ),
    // agent-browser's MCP server, restricted to this site for `read`
    Bun.write(
      join(dir, ".mcp.json"),
      `${JSON.stringify({ mcpServers: { [name]: { command: "agent-browser", args: ["--allowed-domains", host, "mcp"] } } }, null, 2)}\n`,
    ),
    Bun.write(
      join(dir, "commands/search.md"),
      `---\ndescription: ${JSON.stringify(`Search ${title} (${host})`)}\nargument-hint: "<query>"\nallowed-tools: Bash(rg:*), Read\n---\nSearch ${title} for: $ARGUMENTS\n\n1. Offline first: \`rg -n -i "<terms>" "\${CLAUDE_PLUGIN_ROOT}/${skillDir}/references"\`, then read the best pages; \`\${CLAUDE_PLUGIN_ROOT}/llms.txt\` is the curated index.\n2. When the crawl (${version}) may be stale or the page is missing, read it live with the \`${name}\` MCP server's \`agent_browser_read\` tool.\n3. Answer from the pages, cite their URLs, and show relevant images from \`${skillDir}/assets/\` when they help.\n`,
    ),
    Bun.write(
      join(dir, "README.md"),
      `# ${name} (generated)\n\n${description}\n\nCrawled from ${seed} by \`agentkit crawl\` on ${version}.\n\n- Skill: \`${skillDir}\` (${s.pages} pages, ${s.sections} sections, ${s.assets} images)\n- \`llms.txt\`, \`llms-full.txt\` (${l.pages} pages)\n- MCP: \`agent-browser mcp\` limited to ${host}\n- \`/${name}:search <query>\`\n`,
    ),
  ]);
  await marketplace(out);
  return { dir, name, pages: s.pages, assets: s.assets, sections: s.sections };
}

/** One marketplace for every generated plugin in `out`. */
async function marketplace(out: string) {
  const plugins = [];
  for await (const f of new Glob("*/.claude-plugin/plugin.json").scan(out)) {
    const p = (await Bun.file(join(out, f)).json()) as {
      name: string;
      description: string;
    };
    plugins.push({
      name: p.name,
      source: `./${f.split("/")[0]}`,
      description: p.description,
    });
  }
  plugins.sort((a, b) => a.name.localeCompare(b.name));
  await Bun.write(
    join(out, ".claude-plugin/marketplace.json"),
    `${JSON.stringify({ name: "sites", owner: { name: "aphrody-dev", email: "contact@aphrody.com" }, plugins }, null, 2)}\n`,
  );
}
