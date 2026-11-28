export const commandTable = [
  { usage: "list <dir>", summary: "print the primitives (skill, agent, prompt, command, hook) found in a package" },
  { usage: "pack <dir> <out>", summary: "render the primitives into a Claude plugin tree" },
];

/** The generated `agentkit apm` command reference (markdown). */
export const reference = (): string =>
  `# apm commands\n\n${commandTable.map((c) => `- \`apm ${c.usage}\`: ${c.summary}`).join("\n")}\n`;
