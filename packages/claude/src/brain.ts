// The "Claude Code (generated)" part of brain.md: latest version and new features from anthropics/claude-code's
// CHANGELOG (as exported into the `anthropics` site plugin), and the generated Claude/Anthropic skills to consult.
import { Glob } from "bun";
import { join } from "node:path";
import { CRAWLS, GITHUB, SITES } from "./sources.ts";

/** Versions of a Keep-a-Changelog-like file, newest first: `## 2.1.3` headings and their bullets. */
export function versions(md: string) {
  return [...md.matchAll(/^##\s+v?(\d+\.\d+\.\d+\S*)[^\n]*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/gm)].map(
    ([, version, body]) => ({
      version: version!,
      items: [...body!.matchAll(/^[-*]\s+(.+)$/gm)].map((m) => m[1]!.trim()),
    }),
  );
}

export async function brain(sites = SITES): Promise<string> {
  const refs = join(sites, GITHUB.name, "skills", GITHUB.name, "references/claude-code");
  const files = (await Array.fromAsync(new Glob("*changelog*.md").scan(refs)).catch(() => [])).sort(
    (a, b) => a.length - b.length,
  );
  const vs = files[0] ? versions(await Bun.file(join(refs, files[0])).text()) : [];
  const manifests = await Array.fromAsync(new Glob("*/.claude-plugin/plugin.json").scan(sites)).catch(() => []);
  const installed = new Set(manifests.map((p) => p.split("/")[0]!));
  const skills = [...CRAWLS.map((c) => c.name), GITHUB.name].filter((n) => installed.has(n));
  if (!skills.length) return "";
  const features = vs
    .slice(0, 3)
    .flatMap((v) =>
      v.items
        .filter((i) => /^(add|new|introduc|support)/i.test(i))
        .map((i) => `${i.replace(/\.$/, "")} (${v.version})`),
    )
    .slice(0, 12);
  return `# Claude Code (generated ${new Date().toISOString().slice(0, 10)} from anthropics/claude-code and the Claude docs)
${
  vs[0]
    ? `- Latest Claude Code: ${vs[0].version}; previous: ${vs
        .slice(1, 4)
        .map((v) => v.version)
        .join(", ")}.\n`
    : ""
}${features.length ? `- New: ${features.join("; ")}.\n` : ""}- Skills to consult before answering about Claude Code, the API, Agent SDK, MCP or Anthropic: ${skills.map((s) => `\`${s}\``).join(", ")} (offline; \`agentkit.sites.grep(site, pattern)\` / \`read\`).
`;
}
