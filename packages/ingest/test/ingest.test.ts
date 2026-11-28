import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth, type RemoteQuery, formatDigest, formatTokenCount, ingest, ingestRemote } from "../src/index.ts";
import { compilePattern, PathSpec, parseIgnoreFile, processPatterns } from "../src/patterns.ts";
import { makeFixture } from "./fixture.ts";

const CLI = join(import.meta.dir, "../src/cli.ts");
const golden = (name: string) => Bun.file(join(import.meta.dir, "fixtures", name)).text();
const stripTokens = (s: string) => s.replace(/\nEstimated tokens: .*$/, "");

let tmp: string;
let repo: string;
beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "ingest-test-"));
  repo = await makeFixture(tmp);
});
afterAll(() => rm(tmp, { recursive: true, force: true }));

describe("gitwildmatch (pathspec parity)", () => {
  const cases: [string, [string, boolean][]][] = [
    [
      "node_modules",
      [
        ["node_modules", true],
        ["a/node_modules/x", true],
        ["node_modulesx", false],
      ],
    ],
    [
      "build/",
      [
        ["build", false],
        ["build/a", true],
        ["x/build/a", true],
      ],
    ],
    [
      "docs/*.md",
      [
        ["docs/a.md", true],
        ["docs/x/a.md", false],
        ["x/docs/a.md", false],
      ],
    ],
    [
      "*.min.js",
      [
        ["a/b.min.js", true],
        ["a.js", false],
      ],
    ],
    [
      "**/*.rs.bk",
      [
        ["a.rs.bk", true],
        ["x/y/a.rs.bk", true],
      ],
    ],
    [
      "a/**/b",
      [
        ["a/b", true],
        ["a/x/y/b", true],
        ["a/bb", false],
      ],
    ],
    [
      "[]a]x",
      [
        ["]x", true],
        ["ax", true],
        ["bx", false],
      ],
    ],
    [
      "*",
      [
        ["a", true],
        ["a/b", true],
      ],
    ],
    [
      "src/",
      [
        ["src", false],
        ["src/a.ts", true],
      ],
    ],
  ];
  for (const [pattern, files] of cases)
    test(pattern, () => {
      const spec = new PathSpec([pattern]);
      for (const [f, want] of files) expect([f, spec.match(f)]).toEqual([f, want]);
    });

  test("last match wins, negation", () => {
    const spec = new PathSpec(["*.log", "!keep.log"]);
    expect(spec.match("a.log")).toBe(true);
    expect(spec.match("keep.log")).toBe(false);
  });

  test("no-ops and invalid ranges are dropped", () => {
    expect(compilePattern("# c")).toBeNull();
    expect(compilePattern("/")).toBeNull();
    expect(compilePattern("[abc")).toBeNull();
  });

  test("include patterns are removed from the ignore set", () => {
    const { ignore, include } = processPatterns("*.js, foo", "*.log node_modules");
    expect(include).toEqual(["*.log", "node_modules"]);
    expect(ignore).toContain("*.js");
    expect(ignore).not.toContain("*.log");
    expect(ignore).not.toContain("node_modules");
  });

  test("ignore files: root-relative, leading slash stripped, trailing slash dropped", () => {
    expect(parseIgnoreFile("# x\n/a\nb/\n!c\n\n", "sub")).toEqual(["sub/a", "sub/b", "!sub/c"]);
    expect(parseIgnoreFile("/dist/\n", "")).toEqual(["dist"]);
  });
});

describe("local directory (golden output from gitingest 0.3.1)", () => {
  test("default", async () => {
    const d = await ingest(repo);
    expect(formatDigest(d)).toBe(await golden("local.txt"));
    expect(stripTokens(d.summary)).toBe("Directory: " + repo.replace(/^\//, "") + "\nFiles analyzed: 14\n");
  });

  test("include + exclude", async () => {
    const d = await ingest(repo, {
      includePatterns: ["src/,*.md"],
      excludePatterns: ["*.js"],
    });
    expect(formatDigest(d)).toBe(await golden("local-include.txt"));
  });

  test("include gitignored brings back ignored files", async () => {
    const d = await ingest(repo, { includeGitignored: true });
    expect(d.tree).toContain("private.md");
    expect(d.tree).toContain("ignored.txt");
    expect(d.tree).toContain("x.tmp2");
  });

  test("max file size", async () => {
    const d = await ingest(repo, { maxFileSize: 1, includePatterns: "*.txt" });
    expect(d.tree).toContain("alpha.txt");
    expect(d.tree).not.toContain("big.txt");
  });

  test("single file", async () => {
    const d = await ingest(join(repo, "src/index.ts"));
    expect(stripTokens(d.summary)).toEndWith("File: index.ts\nLines: 1\n");
    expect(d.content).toBe(`${"=".repeat(48)}\nFILE: index.ts\n${"=".repeat(48)}\nexport const a = 1;\n\n\n`);
  });

  test("UTF-8 sequence split by the 1 KiB sniff window is still text", async () => {
    const dir = join(tmp, "cut");
    await Bun.write(join(dir, "cut.txt"), "a" + "é".repeat(600));
    const d = await ingest(dir);
    expect(d.content).toContain("aééé");
  });

  test("missing path", async () => {
    await expect(ingest(join(tmp, "nope"))).rejects.toThrow("cannot be found");
  });
});

describe("tokens", () => {
  test("format uses Python rounding", () => {
    expect(formatTokenCount(999)).toBe("999");
    expect(formatTokenCount(1250)).toBe("1.2k");
    expect(formatTokenCount(1750)).toBe("1.8k");
    expect(formatTokenCount(1_234_567)).toBe("1.2M");
  });

  // Needs the o200k_base ranks in tiktoken's cache (no network in tests).
  const cache = join(
    Bun.env.TIKTOKEN_CACHE_DIR ?? join(tmpdir(), "data-gym-cache"),
    "fb374d419588a4632f3f557e76b4b70aebbca790",
  );
  test.skipIf(!existsSync(cache))("matches tiktoken o200k_base on the fixture digest", async () => {
    expect((await ingest(repo)).summary).toEndWith("Estimated tokens: 969");
  });
});

describe("remote clone (file:// source, no network)", () => {
  let origin: string;
  let head: string;
  beforeAll(async () => {
    origin = join(tmp, "origin");
    const src = await makeFixture(origin);
    const sh = (cmd: string[]) => {
      const r = Bun.spawnSync(["git", ...cmd], {
        cwd: src,
        env: {
          ...Bun.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@t",
        },
      });
      if (r.exitCode) throw new Error(r.stderr.toString());
      return r.stdout.toString().trim();
    };
    sh(["init", "-q", "-b", "main"]);
    sh(["config", "uploadpack.allowFilter", "true"]);
    sh(["config", "uploadpack.allowAnySHA1InWant", "true"]);
    sh(["add", "-A", "-f"]);
    sh(["commit", "-q", "-m", "init"]);
    sh(["tag", "v1"]);
    head = sh(["rev-parse", "HEAD"]);
    origin = src;
  });

  const query = (over: Partial<RemoteQuery> = {}): RemoteQuery => ({
    host: "example.com",
    userName: "user",
    repoName: "repo",
    url: `file://${origin}`,
    slug: "user-repo",
    subpath: "/",
    ...over,
  });

  test("whole repo matches the local digest (modulo root name and committed ignored files)", async () => {
    const d = await ingestRemote(query(), new Auth(undefined, "example.com"));
    expect(d.summary).toStartWith(`Repository: user/repo\nCommit: ${head}\nFiles analyzed: 14\n`);
    expect(d.tree).toStartWith("Directory structure:\n└── user-repo/\n");
    expect(d.content).toBe((await ingest(repo)).content);
  });

  test("include pattern fetches and checks out only matching blobs", async () => {
    const d = await ingestRemote(query({ branch: "main" }), new Auth(undefined, "example.com"), {
      includePatterns: "*.ts",
    });
    expect(d.tree).toBe(
      "Directory structure:\n└── user-repo/\n    ├── link.ts -> index.ts\n    └── src/\n        └── index.ts\n",
    );
  });

  test("tree subpath at a tag", async () => {
    const d = await ingestRemote(
      query({ type: "tree", tag: "v1", subpath: "/src" }),
      new Auth(undefined, "example.com"),
    );
    expect(stripTokens(d.summary))
      .toBe(`Repository: user/repo\nTag: v1\nCommit: ${head}\nSubpath: /src\nFiles analyzed: 4
`);
    expect(d.content).toContain("FILE: src/lib/b.js");
  });

  test("blob", async () => {
    const d = await ingestRemote(
      query({ type: "blob", commit: head, subpath: "/docs/guide.md" }),
      new Auth(undefined, "example.com"),
    );
    expect(stripTokens(d.summary)).toBe(`Repository: user/repo\nCommit: ${head}\nFile: guide.md\nLines: 1\n`);
    expect(d.content).toContain("FILE: docs/guide.md\n");
  });
});

describe("cli", () => {
  test("-o - writes the digest to stdout and the summary to stderr", async () => {
    const p = Bun.spawn(["bun", CLI, repo, "-i", "*.md", "-o", "-"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    expect(code).toBe(0);
    expect(out).toStartWith(
      "Directory structure:\n└── repo/\n    ├── README.md\n    └── docs/\n        └── guide.md\n\n",
    );
    expect(err).toStartWith("Analyzing source, preparing output for stdout...\n\n--- Summary ---\nDirectory: ");
    expect(err).toEndWith("--- End Summary ---\nAnalysis complete! Output sent to stdout.\n");
  });

  test("bad --max-size is a usage error", async () => {
    const p = Bun.spawn(["bun", CLI, repo, "-s", "x"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await p.exited).toBe(2);
    expect(await new Response(p.stderr).text()).toContain("'x' is not a valid integer");
  });

  test("errors abort with exit 1", async () => {
    const p = Bun.spawn(["bun", CLI, join(tmp, "nope"), "-o", "-"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await p.exited).toBe(1);
    expect(await new Response(p.stderr).text()).toEndWith("cannot be found\nAborted!\n");
  });
});
