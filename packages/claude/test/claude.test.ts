import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brain, versions } from "../src/brain.ts";

const dir = mkdtempSync(join(tmpdir(), "claude-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CHANGELOG =
  "# Changelog\n\n## 2.3.1\n\n- Added `/goal` loops\n- Fixed a crash\n\n## 2.3.0\n\n- New statusline fields\n";

test("versions: newest first, with their bullets", () => {
  expect(versions(CHANGELOG)).toEqual([
    { version: "2.3.1", items: ["Added `/goal` loops", "Fixed a crash"] },
    { version: "2.3.0", items: ["New statusline fields"] },
  ]);
});

test("brain: latest version, new features, installed skills", async () => {
  const refs = join(dir, "anthropics/skills/anthropics/references/claude-code");
  await Bun.write(join(refs, "blob-main-changelog-md.md"), CHANGELOG);
  await Bun.write(join(dir, "anthropics/.claude-plugin/plugin.json"), "{}");
  await Bun.write(join(dir, "claude-code/.claude-plugin/plugin.json"), "{}");
  const md = await brain(dir);
  expect(md).toContain("- Latest Claude Code: 2.3.1; previous: 2.3.0.");
  expect(md).toContain("- New: Added `/goal` loops (2.3.1); New statusline fields (2.3.0).");
  expect(md).toContain("`claude-code`, `anthropics`");
  expect(await brain(join(dir, "none"))).toBe("");
});
