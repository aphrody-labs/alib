import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tabName } from "../src/gen/docs.ts";
import { declarations } from "../src/gen/api.ts";
import { canaryFeature, cliSkill, deprecations, flags, rustPorts, topics, warning } from "../src/gen/facts.ts";
import { slashOnly, withDescription } from "../src/gen/upstream.ts";
import { hook, violations } from "../src/hook.ts";
import { digestSections, since } from "../src/news/cli.ts";
import { NewsDb, type Item } from "../src/news/db.ts";
import { parseRss } from "../src/news/ingest.ts";
import { units, JOBS } from "../src/timers.ts";
import { Tree, apply, frontmatter, skill } from "../src/tree.ts";

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "bun-plugin-"));
  return {
    dir,
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
  };
};

describe("tree", () => {
  test("apply writes changes only and removes stale owned files", async () => {
    using t = tmp();
    const a = new Tree().file("skills/x/SKILL.md", "one").file("skills/y/SKILL.md", "two").file("keep.txt", "k");
    expect((await apply(a, t.dir, ["skills/**"])).written).toEqual([
      "keep.txt",
      "skills/x/SKILL.md",
      "skills/y/SKILL.md",
    ]);
    await Bun.write(join(t.dir, "user.txt"), "mine");
    const b = new Tree().file("skills/x/SKILL.md", "one").file("keep.txt", "k");
    const r = await apply(b, t.dir, ["skills/**"]);
    expect(r).toEqual({ written: [], removed: ["skills/y/SKILL.md"], kept: 2 });
    expect(await Bun.file(join(t.dir, "skills/y")).exists()).toBe(false);
    expect(await Bun.file(join(t.dir, "user.txt")).text()).toBe("mine");
  });

  test("a path generated twice is a bug", () => {
    expect(() => new Tree().file("a", "1").file("a", "2")).toThrow("generated twice: a");
  });

  test("skill frontmatter round-trips through YAML", () => {
    const src = skill({ name: "api", description: 'Use for "quotes": and colons' }, "# Body");
    expect(frontmatter(src)).toEqual({
      meta: { name: "api", description: 'Use for "quotes": and colons' },
      body: "# Body\n",
    });
  });
});

describe("gen", () => {
  test("tab name is the docs dir of the first nested page", () => {
    expect(tabName(["/index", "/format/index", "/lint/x"])).toBe("format");
    expect(tabName(["/index"])).toBeUndefined();
  });

  test("declarations index modules and the Bun.* surface", () => {
    const src = `declare module "bun" {
      /** Sleep a while. */
      function sleep(ms: number): Promise<void>;
      const version: string;
      interface Options { a: number }
      namespace dns { function lookup(h: string): void; }
    }`;
    const { lines, bun } = declarations(src, "bun.d.ts");
    expect(lines).toContain('- `"bun".sleep` function — Sleep a while.');
    expect(lines).toContain('- `"bun".Options` interface');
    expect(lines).toContain("- `dns.lookup` function");
    expect(bun.sort()).toEqual(["dns", "sleep", "version"]);
  });

  test("@deprecated declarations are listed with their reason", () => {
    const src = `declare module "bun" {\n  /** Old.\n   * @deprecated use get(k, { buffer: true })\n   */\n  function getBuffer(k: string): void;\n}`;
    expect(declarations(src, "redis.d.ts").deprecated).toEqual(['- `"bun".getBuffer` — use get(k, { buffer: true })']);
  });

  test("CLI flags come from ParamField snippets", () => {
    const mdx = `<ParamField path="--no-aot" type="boolean">\n  Bundle the <code>JS</code>{" "}\n  instead\n</ParamField>`;
    expect(flags(mdx)).toEqual([{ flag: "--no-aot", type: "boolean", desc: "Bundle the JS instead" }]);
    expect([cliSkill("compile"), cliSkill("add")]).toEqual(["compiler", "pm"]);
  });

  test("a page's new or experimental warning makes it a canary feature", () => {
    expect(canaryFeature(warning("<Warning>This API is experimental and may change.</Warning>"), "Secrets")).toBe(
      "Secrets",
    );
    expect(canaryFeature(warning("<Warning>\n  `bun:ffi` is **experimental**, with bugs.</Warning>"), "FFI")).toBe(
      "`bun:ffi`",
    );
    expect(canaryFeature(warning("<Warning>Ahead-of-time compilation is experimental.</Warning>"), "x")).toBe(
      "Ahead-of-time compilation",
    );
    expect(canaryFeature(warning("<Warning>Do not run as root.</Warning>"), "x")).toBeUndefined();
  });

  test("merged PRs group by their first topic; deprecations and Rust ports by title", () => {
    const prs = [
      { number: 1, title: "redis: deprecate getBuffer()" },
      { number: 2, title: "redis: TLS" },
      {
        number: 3,
        title: "dns: replace c-ares with the parts that Bun uses, in Rust",
      },
      { number: 4, title: "sql, redis: names the address" },
      { number: 5, title: "Fourteen fixes" },
    ];
    expect(topics(prs)).toEqual([
      ["redis", ["#1 deprecate getBuffer()", "#2 TLS"]],
      ["dns", ["#3 replace c-ares with the parts that Bun uses, in Rust"]],
      ["sql", ["#4 names the address"]],
    ]);
    expect(deprecations(prs).map((p) => p.number)).toEqual([1]);
    expect(rustPorts(prs).map((p) => p.number)).toEqual([3]);
  });

  test("upstream skills become slash-only, commands get a description", () => {
    expect(slashOnly("---\nname: v\n---\nx")).toBe("---\ndisable-model-invocation: true\nname: v\n---\nx");
    expect(slashOnly("---\ndisable-model-invocation: false\n---\nx")).toBe(
      "---\ndisable-model-invocation: false\n---\nx",
    );
    expect(withDescription("# Upgrade WebKit\nsteps", "upgrade-webkit.md")).toBe(
      '---\ndescription: "Upgrade WebKit"\n---\n# Upgrade WebKit\nsteps',
    );
  });
});

describe("hook", () => {
  test.each([
    ["npm install", ["`npm install` → `bun install`"]],
    ["cd x && npx tsc", ["`npx tsc` → `bunx`"]],
    ["sudo yarn add react", ["`yarn add` → `bun add / bun install`"]],
    ["bash -c 'node server.js'", ["`node server.js` → `bun <file>`"]],
    ["node --version", []],
    ["echo 'npm install'", []],
    ["bun install && bun test", []],
  ])("%s", (cmd, expected) => expect(violations(cmd)).toEqual(expected));

  test("denies with a reason, respects opt-outs", async () => {
    using t = tmp();
    const out = await hook({ tool_input: { command: "jest" }, cwd: t.dir });
    expect(out?.hookSpecificOutput.permissionDecision).toBe("deny");
    await Bun.write(join(t.dir, ".bun-first-off"), "");
    expect(await hook({ tool_input: { command: "jest" }, cwd: t.dir })).toBeUndefined();
  });
});

describe("news", () => {
  test("since parses durations and passes dates through", () => {
    const now = Date.parse("2026-11-26T00:00:00Z");
    expect(since("7d", now)).toBe("2026-11-19T00:00:00.000Z");
    expect(since("2h", now)).toBe("2026-11-25T22:00:00.000Z");
    expect(since("2026-01-01", now)).toBe("2026-01-01");
  });

  test("RSS: one item or many, CDATA and categories", () => {
    const one =
      parseRss(`<rss><channel><item><title><![CDATA[Bun v1.4.5]]></title><link>https://bun.com/blog/bun-v1.4.5</link>
      <pubDate>Wed, 19 Nov 2026 10:00:00 GMT</pubDate><description>&lt;p&gt;Fixes&lt;/p&gt;</description><category>release</category></item></channel></rss>`);
    expect(one).toHaveLength(1);
    expect(one[0]).toMatchObject({
      id: "blog:https://bun.com/blog/bun-v1.4.5",
      title: "Bun v1.4.5",
      body: "Fixes",
      labels: "release",
    });
    expect(one[0]!.created_at).toBe("2026-11-19T10:00:00.000Z");
    const two = parseRss(
      `<rss><channel><item><title>a</title><link>u1</link></item><item><title>b</title><link>u2</link></item></channel></rss>`,
    );
    expect(two.map((i) => i.title)).toEqual(["a", "b"]);
  });

  test("upsert keeps rows and FTS in step; digest sections query them", () => {
    using t = tmp();
    using db = new NewsDb(t.dir);
    const pr: Item = {
      id: "PR_1",
      kind: "pr",
      number: 1,
      title: "serve: websocket fix",
      body: "body",
      author: "a",
      state: "MERGED",
      url: "u",
      labels: "",
      created_at: "2026-11-20T00:00:00Z",
      updated_at: "2026-11-20T00:00:00Z",
      extra: JSON.stringify({ mergedAt: "2026-11-21T00:00:00Z" }),
    };
    db.upsert([pr]);
    db.upsert([
      {
        ...pr,
        title: "serve: websocket fix, again",
        updated_at: "2026-11-22T00:00:00Z",
      },
    ]);
    const hits = db.rows(
      "SELECT items.* FROM items_fts JOIN items ON items.rowid = items_fts.rowid WHERE items_fts MATCH ?",
      "again",
    );
    expect(hits.map((h) => h.line)).toEqual(["- [pr #1] serve: websocket fix, again — a (MERGED) u"]);
    expect(digestSections(db, "2026-11-19T00:00:00Z")["Merged PRs"]).toHaveLength(1);
    db.save({ kind: "pr", cursor: "c", backfilled: 1, watermark: "w" });
    expect(db.cursor("pr")).toEqual({
      kind: "pr",
      cursor: "c",
      backfilled: 1,
      watermark: "w",
    });
  });
});

test("timers: multi-step jobs run their first step as ExecStartPre", () => {
  const u = units("bun-news-digest", JOBS["bun-news-digest"]!);
  expect(u["bun-news-digest.service"]).toContain("ExecStartPre=-");
  expect(u["bun-news-digest.service"]!.match(/^ExecStart=/gm)).toHaveLength(2);
  expect(u["bun-news-digest.timer"]).toContain("OnCalendar=*-*-* 08:00");
});
