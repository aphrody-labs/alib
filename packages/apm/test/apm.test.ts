import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pluginTree } from "../../plugin/src/marketplace.ts";
import { discover, frontmatter, withFrontmatter } from "../src/primitives.ts";

test("discover finds primitives and pluginTree renders them", async () => {
  const d = await mkdtemp(join(tmpdir(), "apm-"));
  await mkdir(join(d, "skills/s1"), { recursive: true });
  await writeFile(join(d, "skills/s1/SKILL.md"), "---\nname: s1\n---\nbody");
  await writeFile(join(d, "x.agent.md"), "---\ndescription: hi\n---\nagent body");
  await writeFile(join(d, "y.prompt.md"), "do it");
  const prims = await discover(d);
  expect(prims.map((p) => `${p.kind}:${p.name}`)).toEqual(["agent:x", "prompt:y", "skill:s1"]);
  const { tree } = await pluginTree(prims);
  expect([...tree.keys()].sort()).toEqual(["agents/x.md", "commands/y.md", "skills/s1/SKILL.md"]);
});

test("frontmatter roundtrip", () => {
  const { meta, body } = frontmatter(withFrontmatter({ a: 1, b: "x" }, "text"));
  expect(meta).toEqual({ a: 1, b: "x" });
  expect(body).toBe("text");
});
