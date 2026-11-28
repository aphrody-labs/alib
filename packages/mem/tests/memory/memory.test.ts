// Merged from 13 test files (bash-memory-search-pattern.test.ts, file-replay-platform.test.ts, file-watcher-race.test.ts, frontmatter-closing-delimiter.test.ts, manual-note-revisions.test.ts, memory-cli.test.ts, memory-ingest-bom.test.ts, memory-ingest-heading-context.test.ts, memory-ingest-metadata-scope.test.ts, memory-ingest-quoted-scalars.test.ts, memory-ingest-top-level-type.test.ts, memory-preview-unicode.test.ts, native-memory-bridge.test.ts); each keeps its own describe block.
import { afterEach, describe, expect, it, spyOn, beforeEach } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync, renameSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import path, { join, resolve } from "node:path";
import { memorySearchLookup, boundMemoryQuery, memorySearchQuery } from "../../src/cli/handlers/memory-search.js";
import { MemoryFileWatcher } from "../../src/services/memory/file-watcher.js";
import { saveMemory, type SaveMemoryInput } from "../../src/services/memory/save-memory.js";
import { SessionStore } from "../../src/services/sqlite/SessionStore.js";
import { SessionSearch } from "../../src/services/sqlite/SessionSearch.js";
import {
  ingestMemorySource,
  parseMemoryFrontmatter,
  type MemoryObservationToStore,
  memoryDirForCwd,
  type MemoryIngestReport,
  deriveTitle,
  buildMemoryObservation,
  type MemoryDirRef,
  type MemoryFileRef,
} from "../../src/services/memory/ingest.js";
import * as workerUtils from "../../src/shared/worker-utils.js";
import { cwdToDashed } from "../../src/services/context/ObservationCompiler.js";
import { runMemoryCommand } from "../../src/services/memory/cli.js";
import { scratchDir } from "../helpers/scratch-dir.js";
import { Database } from "bun:sqlite";
import { parseMemoryWatchRoots } from "../../src/services/memory/config.js";

describe("bash-memory-search-pattern.test.ts", () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  describe("Bash memory lookup uses the native search pattern", () => {
    const cases: Array<{
      command: string;
      flags: string[];
      pattern: string;
      positional: boolean;
      bsdOnly?: boolean;
    }> = [
      {
        command: "rg",
        flags: ["--glob", "*.md"],
        pattern: "timeout",
        positional: true,
      },
      {
        command: "rg",
        flags: ["-g", "*.md"],
        pattern: "timeout",
        positional: true,
      },
      {
        command: "rg",
        flags: ["--max-count", "1"],
        pattern: "timeout",
        positional: true,
      },
      {
        command: "rg",
        flags: ["-nm", "1"],
        pattern: "timeout",
        positional: true,
      },
      {
        command: "rg",
        flags: ["--regexp=timeout"],
        pattern: "timeout",
        positional: false,
      },
      {
        command: "rg",
        flags: ["-etimeout"],
        pattern: "timeout",
        positional: false,
      },
      { command: "rg", flags: ["--"], pattern: "-timeout", positional: true },
      {
        command: "grep",
        flags: ["-m", "1"],
        pattern: "timeout",
        positional: true,
      },
      {
        command: "grep",
        flags: ["--regexp=timeout"],
        pattern: "timeout",
        positional: false,
      },
      {
        command: "rg",
        flags: ["-M", "1000"],
        pattern: "timeout",
        positional: true,
      },
      {
        command: "rg",
        flags: ["--max-depth", "1"],
        pattern: "timeout",
        positional: true,
      },
      {
        command: "rg",
        flags: ["--regex-size-limit", "10M"],
        pattern: "timeout",
        positional: true,
      },
      {
        command: "rg",
        flags: ["--field-match-separator", "::"],
        pattern: "timeout",
        positional: true,
      },
      {
        command: "grep",
        flags: ["-d", "skip"],
        pattern: "timeout",
        positional: true,
      },
      {
        command: "grep",
        flags: ["--binary-files", "text"],
        pattern: "timeout",
        positional: true,
      },
      {
        command: "grep",
        flags: ["--context"],
        pattern: "timeout",
        positional: true,
        bsdOnly: true,
      },
      {
        command: "grep",
        flags: ["--context=2"],
        pattern: "timeout",
        positional: true,
      },
      { command: "rg", flags: ["-m1"], pattern: "timeout", positional: true },
      {
        command: "grep",
        flags: ["-e", "timeout"],
        pattern: "timeout",
        positional: false,
      },
      { command: "rg", flags: [], pattern: "timeout", positional: true },
    ];

    for (const fixture of cases) {
      it(`${fixture.command} ${fixture.flags.join(" ")} preserves its pattern`, () => {
        const root = mkdtempSync(path.join(tmpdir(), "cmem-pattern-"));
        directories.push(root);
        const notes = path.join(root, "notes");
        mkdirSync(notes);
        const file = path.join(notes, "feedback.md");
        writeFileSync(file, "-timeout preference\n");
        const args = [...fixture.flags, ...(fixture.positional ? [fixture.pattern] : []), file];
        if (
          Bun.which(fixture.command) &&
          (!fixture.bsdOnly || Bun.spawnSync(["grep", "--version"]).stdout.toString().includes("BSD grep"))
        ) {
          const native = Bun.spawnSync([fixture.command, ...args], {
            stdout: "pipe",
            stderr: "pipe",
          });
          expect(native.exitCode).toBe(0);
          expect(native.stdout.toString()).toContain("-timeout preference");
          expect(native.stderr.toString()).toBe("");
        }
        const command = [fixture.command, ...args].map((value) => `'${value.replace(/'/g, "'\\''")}'`).join(" ");
        expect(
          memorySearchLookup(
            {
              sessionId: "pattern-fixture",
              cwd: root,
              toolName: "Bash",
              toolInput: { command },
            },
            [notes],
          ),
        ).toEqual({ query: fixture.pattern, memoryPath: file });
      });
    }

    it("recognizes the newer ripgrep short depth option without requiring native support", () => {
      for (const depth of ["-d 1", "-d1"]) {
        expect(
          memorySearchLookup(
            {
              sessionId: "pattern-fixture",
              cwd: "/project",
              toolName: "Bash",
              toolInput: { command: `rg ${depth} timeout /notes/feedback.md` },
            },
            ["/notes"],
          ),
        )
          // memoryPath is resolved against the session cwd, so it is host-shaped
          // (D:\notes\... on Windows); a POSIX literal cannot match there.
          .toEqual({
            query: "timeout",
            memoryPath: path.resolve("/project", "/notes/feedback.md"),
          });
      }
    });

    it.each([
      ["timeout", "retry"],
      ["retry", "timeout"],
    ])("uses the first explicit pattern %s before %s", (first, second) => {
      expect(
        memorySearchLookup(
          {
            sessionId: "pattern-fixture",
            cwd: "/project",
            toolName: "Bash",
            toolInput: {
              command: `rg -e ${first} --regexp=${second} /notes/feedback.md`,
            },
          },
          ["/notes"],
        ),
      ).toEqual({
        query: first,
        memoryPath: path.resolve("/project", "/notes/feedback.md"),
      });
    });

    it("leaves a search outside configured memory roots alone", () => {
      expect(
        memorySearchLookup(
          {
            sessionId: "pattern-fixture",
            cwd: "/project",
            toolName: "Bash",
            toolInput: { command: "rg --glob '*.md' timeout /project/src" },
          },
          ["/notes"],
        ),
      ).toBeNull();
    });
  });
});

describe("file-replay-platform.test.ts", () => {
  function manager(store: SessionStore) {
    return {
      getConnection: () => store.db,
      getSessionStore: () => store,

      getChromaSync: () => null,
    } as any;
  }

  it("scopes exact file replay to the normalized source that owns the note", () => {
    const store = new SessionStore(":memory:");
    try {
      const search = new SessionSearch(store.db);
      const save = (platformSource?: string) =>
        saveMemory(manager(store), "project", {
          text: "sourceproof deployment preference",
          title: "Deployment",
          metadata: {
            sourceFingerprint: "same-file-snapshot",
            ...(platformSource ? { platformSource } : {}),
          },
        });
      const claude = save();
      const codex = save(" Codex ");
      expect(codex.id).not.toBe(claude.id);
      expect(save("codex").id).toBe(codex.id);
      expect(save("claude").id).toBe(claude.id);
      expect(store.db.query("SELECT COUNT(*) AS n FROM observations").get()).toEqual({ n: 2 });
      for (const [platformSource, id] of [
        ["claude", claude.id],
        ["codex", codex.id],
      ] as const) {
        expect(
          search
            .searchObservations("sourceproof", {
              project: "project",
              platformSource,
            })
            .map((row) => row.id),
        ).toEqual([id]);
      }
    } finally {
      store.close();
    }
  });

  it("keeps concurrent watch-root source scopes independent and deduplicates their restarts", () => {
    const directory = mkdtempSync(join(tmpdir(), "memory-platform-"));
    const store = new SessionStore(":memory:");
    try {
      writeFileSync(join(directory, "note.md"), "shared source file");
      const roots = ["codex", "cursor"].map((platformSource) => ({
        path: directory,
        project: "project",
        platformSource,
      }));
      const scan = () => {
        const watcher = new MemoryFileWatcher(roots, (input) => saveMemory(manager(store), "project", input), 10);
        watcher.scan(0);
        watcher.scan(11);
        watcher.stop();
      };
      scan();
      const rows = () =>
        store.db
          .query(
            `SELECT o.id, s.platform_source FROM observations o
      JOIN sdk_sessions s ON s.memory_session_id = o.memory_session_id ORDER BY o.id`,
          )
          .all();
      const first = rows();
      expect(first).toEqual([
        { id: 1, platform_source: "codex" },
        { id: 2, platform_source: "cursor" },
      ]);
      scan();
      expect(rows()).toEqual(first);
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("file-watcher-race.test.ts", () => {
  describe("memory watcher opened-file containment", () => {
    it("rejects an outside descriptor opened through a raced parent directory and still captures safe revisions", () => {
      const directory = fs.mkdtempSync(path.join(tmpdir(), "cmem-watch-race-"));
      const root = path.join(directory, "watched");
      const child = path.join(root, "notes");
      const backup = path.join(root, ".safe-notes");
      const outside = path.join(directory, "outside");
      fs.mkdirSync(child, { recursive: true });
      fs.mkdirSync(outside);
      const file = path.join(child, "lesson.md");
      fs.writeFileSync(file, "Safe note.");
      fs.writeFileSync(path.join(outside, "lesson.md"), "PRIVATE_OUTSIDE_NOTE");
      const canonicalFile = fs.realpathSync(file);
      const realOpen = fs.openSync;
      const realRead = fs.readFileSync;
      const realReadSync = fs.readSync;
      const outsideDescriptors = new Set<number>();
      let races = 0,
        outsideReads = 0;
      const saved: SaveMemoryInput[] = [];
      const watcher = new MemoryFileWatcher([{ path: root, project: "race-project" }], (note) => saved.push(note), 10);
      const openSpy = spyOn(fs, "openSync").mockImplementation(((
        candidate: fs.PathLike,
        flags: number,
        mode?: fs.Mode,
      ) => {
        if (candidate !== file && candidate !== canonicalFile) return realOpen(candidate, flags, mode);
        fs.renameSync(child, backup);
        fs.symlinkSync(outside, child, process.platform === "win32" ? "junction" : "dir");
        try {
          const fd = realOpen(candidate, flags, mode);
          outsideDescriptors.add(fd);
          races++;
          return fd;
        } finally {
          fs.unlinkSync(child);
          fs.renameSync(backup, child);
        }
      }) as typeof fs.openSync);
      const readSpy = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
        if (typeof args[0] === "number" && outsideDescriptors.has(args[0])) outsideReads++;
        return realRead(...args);
      }) as typeof fs.readFileSync);
      const readSyncSpy = spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
        if (outsideDescriptors.has(args[0])) outsideReads++;
        return realReadSync(...args);
      }) as typeof fs.readSync);
      try {
        try {
          watcher.scan(0);
          watcher.scan(11);
          expect(races).toBe(2);
          expect(outsideReads).toBe(0);
          expect(saved).toEqual([]);
          expect(fs.realpathSync(file)).toBe(canonicalFile);
        } finally {
          openSpy.mockRestore();
          readSpy.mockRestore();
          readSyncSpy.mockRestore();
        }
        watcher.scan(20);
        watcher.scan(31);
        expect(saved.map((note) => note.text)).toEqual(["Safe note."]);
        const replacement = path.join(child, ".replacement");
        fs.writeFileSync(replacement, "Safe atomic replacement.");
        fs.renameSync(replacement, file);
        watcher.scan(40);
        watcher.scan(51);
        watcher.scan(70);
        expect(saved.map((note) => note.text)).toEqual(["Safe note.", "Safe atomic replacement."]);
        expect(saved.every((note) => note.project === "race-project" && note.metadata?.sourceFingerprint)).toBe(true);
      } finally {
        watcher.stop();
        fs.rmSync(directory, { recursive: true, force: true });
      }
    });

    it("bounds the descriptor read and skips a concurrently growing note, then captures a stable revision", () => {
      const directory = fs.mkdtempSync(path.join(tmpdir(), "cmem-watch-growth-"));
      const file = path.join(directory, "lesson.md");
      fs.writeFileSync(file, "small");
      const saved: SaveMemoryInput[] = [];
      const watcher = new MemoryFileWatcher(
        [{ path: directory, project: "snapshot-project" }],
        (note) => saved.push(note),
        10,
      );
      const realReadSync = fs.readSync;
      let changed = false,
        maximumBufferBytes = 0;
      const readSpy = spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
        maximumBufferBytes = Math.max(maximumBufferBytes, args[1].byteLength);
        if (!changed) {
          changed = true;
          fs.writeFileSync(file, "x".repeat(128 * 1024));
        }
        return realReadSync(...args);
      }) as typeof fs.readSync);
      try {
        try {
          watcher.scan(0);
          watcher.scan(11);
          expect(changed).toBe(true);
          expect(maximumBufferBytes).toBe(6);
          expect(saved).toEqual([]);
        } finally {
          readSpy.mockRestore();
        }
        fs.writeFileSync(file, "Stable revised note.");
        watcher.scan(20);
        watcher.scan(31);
        watcher.scan(50);
        expect(saved.map((note) => note.text)).toEqual(["Stable revised note."]);
      } finally {
        watcher.stop();
        fs.rmSync(directory, { recursive: true, force: true });
      }
    });
  });
});

describe("frontmatter-closing-delimiter.test.ts", () => {
  describe("memory frontmatter closing delimiter", () => {
    for (const [label, newline] of [
      ["LF", "\n"],
      ["CRLF", "\r\n"],
    ]) {
      const lines = [
        "---",
        "name: release-notes",
        "description: |",
        "  Keep the deployment sequence.",
        "  ---",
        "  Keep the rollback sequence too.",
        "metadata:",
        "  type: project",
        "  originSessionId: release-session",
        "---",
        "# Deployment",
        "Run the migration before restarting the worker.",
      ];
      const body = lines.slice(10).join(newline);

      it(`ignores an indented separator inside frontmatter (${label})`, () => {
        const result = parseMemoryFrontmatter(lines.join(newline));
        expect(result.body).toBe(body);
        expect(result.frontmatter).toMatchObject({
          name: "release-notes",
          type: "project",
          originSessionId: "release-session",
        });
      });

      it(`preserves an unterminated block with an indented separator (${label})`, () => {
        const raw = lines.slice(0, 9).join(newline);
        expect(parseMemoryFrontmatter(raw)).toEqual({
          frontmatter: {},
          body: raw,
        });
      });

      it(`stores the body and metadata after the real closing delimiter (${label})`, async () => {
        const root = mkdtempSync(join(tmpdir(), "cm-frontmatter-close-"));
        try {
          const project = join(root, "-work-release");
          const memory = join(project, "memory");
          mkdirSync(memory, { recursive: true });
          writeFileSync(
            join(project, "release-session.jsonl"),
            JSON.stringify({
              type: "user",
              cwd: "/work/release",
              message: { content: "release the worker" },
            }) + "\n",
          );
          writeFileSync(join(memory, "deployment.md"), lines.join(newline));
          const stored: MemoryObservationToStore[] = [];
          const report = await ingestMemorySource(
            memory,
            { root },
            {
              storeMemoryObservation: async (observation) => {
                stored.push(observation);
                return { id: stored.length, deduped: false };
              },
            },
          );
          expect(report.stored).toBe(1);
          expect(stored).toHaveLength(1);
          expect(stored[0].narrative).toBe(body);
          expect(stored[0].concepts).toContain("memory-type:project");
          expect(stored[0].metadata.originSessionId).toBe("release-session");
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });
    }
  });
});

describe("manual-note-revisions.test.ts", () => {
  const originalDedup = process.env.CLAUDE_MEM_DEDUP_ENABLED;

  afterEach(() => {
    if (originalDedup === undefined) delete process.env.CLAUDE_MEM_DEDUP_ENABLED;
    else process.env.CLAUDE_MEM_DEDUP_ENABLED = originalDedup;
  });

  describe("explicit memory note revisions", () => {
    it("stores changed prose under the same authored title while preserving exact replay identity", () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      const store = new SessionStore(":memory:");
      const manager = {
        getConnection: () => store.db,
        getSessionStore: () => store,

        getChromaSync: () => null,
      };
      try {
        const search = new SessionSearch(store.db);
        const first = saveMemory(manager as any, "notes", {
          title: "Deployment setting",
          text: "Deploy to staging.",
        });
        const revised = saveMemory(manager as any, "notes", {
          title: "Deployment setting",
          text: "Deploy to production.",
        });
        expect(revised.id).not.toBe(first.id);
        expect(store.db.query("SELECT title, narrative, occurrence_count FROM observations ORDER BY id").all()).toEqual(
          [
            {
              title: "Deployment setting",
              narrative: "Deploy to staging.",
              occurrence_count: 1,
            },
            {
              title: "Deployment setting",
              narrative: "Deploy to production.",
              occurrence_count: 1,
            },
          ],
        );
        const replay = saveMemory(manager as any, "notes", {
          title: "Deployment setting",
          text: "Deploy to production.",
        });
        expect(replay.id).toBe(revised.id);
        expect(store.db.query("SELECT count(*) AS n FROM observations").get()).toEqual({ n: 2 });
        expect(search.searchObservations("production", { project: "notes" }).map((row) => row.id)).toEqual([
          revised.id,
        ]);
      } finally {
        store.close();
      }
    });

    it("keeps separate untitled notes whose first sixty characters coincide", () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      const store = new SessionStore(":memory:");
      const manager = {
        getSessionStore: () => store,

        getChromaSync: () => null,
      };
      try {
        const prefix = "This deployment has a deliberately shared introduction. ".padEnd(65, "x");
        const first = saveMemory(manager as any, "notes", {
          text: `${prefix} staging`,
        });
        const second = saveMemory(manager as any, "notes", {
          text: `${prefix} production`,
        });
        expect(second.title).toBe(first.title);
        expect(second.id).not.toBe(first.id);
      } finally {
        store.close();
      }
    });
  });
});

describe("memory-cli.test.ts", () => {
  describe("memory ingest CLI", () => {
    const spies: Array<{ mockRestore(): void }> = [];

    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    function captureErrors(): string[] {
      const errors: string[] = [];
      spies.push(
        spyOn(console, "error").mockImplementation((line: unknown) => {
          errors.push(String(line));
        }),
      );
      return errors;
    }

    // R5-5: the npx CLI runs this from the plugin root, so the caller's checkout
    // arrives as --cwd. A checkout with no memory dir names the dir it looked in.
    const callerCheckout = join(tmpdir(), "claude-mem-r55-checkout-without-memory");

    it("defaults to the memory dir of the caller's --cwd, not the process cwd (R5-5)", async () => {
      const errors = captureErrors();

      expect(await runMemoryCommand("ingest", ["--dry-run", "--cwd", callerCheckout])).toBe(1);

      expect(errors).toEqual([`memory ingest source not found: ${memoryDirForCwd(callerCheckout)}`]);
    });

    it("resolves a relative --source against the caller's --cwd (R5-5)", async () => {
      const errors = captureErrors();

      expect(await runMemoryCommand("ingest", ["--dry-run", "--cwd", callerCheckout, "--source", "notes"])).toBe(1);

      expect(errors).toEqual([`memory ingest source not found: ${join(callerCheckout, "notes")}`]);
    });

    it("reads --cwd=<dir> and --source=<dir> like their two-argument forms", async () => {
      const errors = captureErrors();

      expect(await runMemoryCommand("ingest", ["--dry-run", `--cwd=${callerCheckout}`, "--source=notes"])).toBe(1);

      expect(errors).toEqual([`memory ingest source not found: ${join(callerCheckout, "notes")}`]);
    });

    for (const flag of ["--source", "--cwd"]) {
      for (const args of [[flag], [`${flag}=`], [flag, "--dry-run"], ["--all", `${flag}=`]]) {
        it(`rejects a missing path in ${args.join(" ")} before starting the worker`, async () => {
          const errors = captureErrors();
          const start = spyOn(workerUtils, "ensureWorkerRunning").mockResolvedValue(false);
          const request = spyOn(workerUtils, "workerHttpRequest");
          spies.push(start, request);

          expect(await runMemoryCommand("ingest", args)).toBe(1);
          expect(errors).toEqual([`${flag} requires a value`]);
          expect(start).not.toHaveBeenCalled();
          expect(request).not.toHaveBeenCalled();
        });
      }
    }

    it("resolves a relative --cwd before deriving its memory dir", async () => {
      const errors = captureErrors();

      expect(await runMemoryCommand("ingest", ["--dry-run", "--cwd", "claude-mem-r55-relative-checkout"])).toBe(1);

      expect(errors).toEqual([
        `memory ingest source not found: ${memoryDirForCwd(resolve("claude-mem-r55-relative-checkout"))}`,
      ]);
    });

    // The projects directory is fixed when the module loads, so a populated
    // checkout is dry-run in a child process pointed at a scratch config dir,
    // started somewhere else: the notes can only be found through --cwd.
    it("dry-runs the notes in the caller's checkout (R5-5)", () => {
      const configDir = mkdtempSync(join(tmpdir(), "claude-mem-r55-config-"));
      try {
        const checkout = join(configDir, "code", "app");
        const memoryDir = join(configDir, "projects", cwdToDashed(checkout), "memory");
        mkdirSync(memoryDir, { recursive: true });
        writeFileSync(join(memoryDir, "decisions.md"), "# Decisions\n\nTests run under bun.\n");
        const cliModule = join(import.meta.dir, "../../src/services/memory/cli.ts");
        const script =
          `import(${JSON.stringify(cliModule)}).then(async ({ runMemoryCommand }) => {` +
          ` process.exitCode = await runMemoryCommand('ingest', ['--dry-run', '--cwd', ${JSON.stringify(checkout)}]); });`;

        const child = Bun.spawnSync({
          cmd: [process.execPath, "-e", script],
          cwd: configDir,
          env: {
            ...process.env,
            CLAUDE_CONFIG_DIR: configDir,
            DO_NOT_TRACK: "1",
            CLAUDE_MEM_TELEMETRY: "0",
          },
        });

        expect({
          exitCode: child.exitCode,
          stderr: child.stderr.toString(),
        }).toMatchObject({ exitCode: 0 });
        expect(child.stdout.toString()).toContain("TOTAL: 1 memory dirs → 1 files");
      } finally {
        rmSync(configDir, { recursive: true, force: true });
      }
    });

    it("names every skipped note and its reason", async () => {
      const report: MemoryIngestReport = {
        source: "/projects/-home-u-repo/memory",
        all: false,
        dirs: 1,
        found: 3,
        stored: 1,
        deduped: 1,
        skipped: 1,
        failed: 0,
        cwdUnresolvedDirs: 0,
        files: [
          {
            project: "repo",
            file: "kept.md",
            status: "stored",
            observationId: 7,
          },
          { project: "repo", file: "seen.md", status: "deduped" },
          {
            project: "repo",
            file: "notes.md",
            status: "skipped",
            reason: "symlink (not followed)",
          },
        ],
      };
      const lines: string[] = [];
      spies.push(
        spyOn(workerUtils, "ensureWorkerRunning").mockResolvedValue(true),
        spyOn(workerUtils, "workerHttpRequest").mockResolvedValue(new Response(JSON.stringify(report))),
        spyOn(console, "log").mockImplementation((line: unknown) => {
          lines.push(String(line));
        }),
      );

      expect(await runMemoryCommand("ingest", ["--source", report.source])).toBe(0);

      expect(lines).toContain("repo/notes.md: skipped (symlink (not followed))");
      expect(lines).toContain("repo/kept.md: stored -> obs #7");
      expect(lines.some((line) => line.includes("seen.md"))).toBe(false);
    });
  });
});

describe("memory-ingest-bom.test.ts", () => {
  describe("UTF-8 native memory notes", () => {
    for (const newline of ["\n", "\r\n"]) {
      it(`reads BOM-prefixed frontmatter with ${JSON.stringify(newline)} line endings`, async () => {
        const root = mkdtempSync(join(tmpdir(), "native-memory-bom-"));
        const memory = join(root, "project", "memory");
        mkdirSync(memory, { recursive: true });
        const frontmatter = [
          "---",
          "name: Named memory",
          "description: Project decision",
          "metadata:",
          "  type: project",
          "  originSessionId: original-session",
          "---",
        ].join(newline);
        writeFileSync(join(memory, "named.md"), "\uFEFF" + frontmatter + newline + "Keep the parser incremental.");
        writeFileSync(join(memory, "empty.md"), "\uFEFF" + frontmatter + newline);
        writeFileSync(join(memory, "heading.md"), "\uFEFF# Heading memory" + newline + "Use a stable cursor.");
        const saved: MemoryObservationToStore[] = [];
        try {
          const report = await ingestMemorySource(
            memory,
            { root },
            {
              storeMemoryObservation: async (observation) => {
                saved.push(observation);
                return { id: saved.length, deduped: false };
              },
            },
          );
          expect(report.stored).toBe(2);
          expect(report.skipped).toBe(1);
          const named = saved.find((observation) => observation.title === "Named memory");
          expect(named).toBeDefined();
          expect(named?.narrative).toBe("Keep the parser incremental.");
          expect(named?.subtitle).toBe("Project decision");
          expect(named?.metadata).toMatchObject({
            memoryType: "project",
            originSessionId: "original-session",
          });
          expect(saved.some((observation) => observation.title === "Heading memory")).toBe(true);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });
    }

    it("keeps non-frontmatter body text and non-leading BOM characters", () => {
      const body = "  ---\nname: prose\n---\nA\uFEFFB";
      expect(parseMemoryFrontmatter("\uFEFF" + body)).toEqual({
        frontmatter: {},
        body,
      });
    });
  });
});

describe("memory-ingest-heading-context.test.ts", () => {
  describe("native memory titles outside code examples", () => {
    const cases = [
      {
        name: "shell comments do not outrank the real H2",
        body: "```sh\n# Restart the development server\nnpm run dev\n```\n\n## Deployment notes\nUse the staged environment.",
        title: "Deployment notes",
      },
      {
        name: "tilde-fenced comments do not outrank the real H1",
        body: "~~~python\n# Decode the response\nresult = response.json()\n~~~\n\n# API decisions",
        title: "API decisions",
      },
      {
        name: "a short fence cannot close a longer example",
        body: "````markdown\n```sh\n# Example heading\n```\n## Still an example\n````\n\n## Markdown conventions",
        title: "Markdown conventions",
      },
      {
        name: "the closing fence must match its opening character",
        body: "~~~\n```\n# Still literal\n~~~\n\n## Real heading",
        title: "Real heading",
      },
      {
        name: "an unterminated fence keeps the remaining comments literal",
        body: "Notes without a heading.\n\n```sh\n# A shell comment\n## Another comment",
        title: "fallback",
      },
      {
        name: "indented top-level fences still hide unindented code",
        body: "   ```sh\n# Example comment\n   ```\n\n## Actual title",
        title: "Actual title",
      },
      {
        name: "leaving a list container also ends its unclosed fence",
        body: "- Example\n\n  ```sh\n  # List example\n\n# After the list",
        title: "After the list",
      },
      {
        name: "a backtick in the info text does not open a fence",
        body: "```example `inline`\n# A real heading",
        title: "A real heading",
      },
      {
        name: "an HTML comment is not a heading",
        body: "<!--\n# Internal comment\n-->\n\n## Visible topic",
        title: "Visible topic",
      },
      {
        name: "a later H1 still outranks an earlier H2",
        body: "## Earlier subsection\n\n# Main topic\n\n# Later heading",
        title: "Main topic",
      },
      {
        name: "existing title spelling stays unchanged",
        body: "# Keep **this** `API` title ###\n",
        title: "Keep **this** `API` title ###",
      },
      {
        name: "source offsets preserve Unicode before and inside the title",
        body: "🧭 记录部署决策\n\n```sh\n# 示例注释\n```\n\n# 上线策略 🚀",
        title: "上线策略 🚀",
      },
      {
        name: "a valid indented H1 still has priority over H2",
        body: "## Earlier section\n\n   # Indented main title\n\n## Later section",
        title: "Indented main title",
      },
    ];

    for (const newline of ["\n", "\r\n"]) {
      for (const example of cases) {
        it(`${example.name} (${JSON.stringify(newline)})`, () => {
          expect(deriveTitle("fallback.md", {}, example.body.replaceAll("\n", newline))).toBe(example.title);
        });
      }
    }

    it("keeps an explicit frontmatter name ahead of headings and code", () => {
      expect(deriveTitle("fallback.md", { name: " Named topic " }, "```sh\n# Comment\n```\n# Heading")).toBe(
        "Named topic",
      );
    });

    it("passes the real title and unmodified example narrative to the memory store", async () => {
      const root = mkdtempSync(join(tmpdir(), "memory-heading-context-"));
      const memory = join(root, "project", "memory");
      mkdirSync(memory, { recursive: true });
      const body =
        "```sh\n# This is an example comment\necho ready\n```\n\n## Deployment decisions\nKeep the old endpoint available.";
      writeFileSync(join(memory, "deployment.md"), body);
      const saved: MemoryObservationToStore[] = [];
      try {
        const report = await ingestMemorySource(
          memory,
          { root },
          {
            storeMemoryObservation: async (observation) => {
              saved.push(observation);
              return { id: saved.length, deduped: false };
            },
          },
        );
        expect(report.stored).toBe(1);
        expect(saved).toHaveLength(1);
        expect(saved[0].title).toBe("Deployment decisions");
        expect(saved[0].narrative).toBe(body);
        expect(saved[0].sourceFile).toBe("deployment.md");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

describe("memory-ingest-metadata-scope.test.ts", () => {
  const expected = {
    name: "Scoped note",
    type: "project",
    originSessionId: "owner-session",
    nodeType: "memory",
  };

  function note(lines: string[], newline = "\n"): string {
    return ["---", "name: Scoped note", ...lines, "---", "Keep the original session attribution."].join(newline);
  }

  describe("native memory metadata ownership", () => {
    for (const indent of ["  ", "    "]) {
      for (const newline of ["\n", "\r\n"]) {
        const suffix = `(${indent.length} spaces, ${JSON.stringify(newline)})`;
        const fields = [
          `${indent}type: project`,
          `${indent}originSessionId: owner-session`,
          `${indent}node_type: memory`,
        ];
        const nested = [
          `${indent}${indent}type: feedback`,
          `${indent}${indent}originSessionId: related-session`,
          `${indent}${indent}node_type: document`,
        ];

        it(`does not promote fields from a nested mapping ${suffix}`, () => {
          const raw = note(["metadata:", ...fields, `${indent}related:`, ...nested], newline);
          expect(parseMemoryFrontmatter(raw).frontmatter).toEqual(expected);
        });

        it(`does not parse block-scalar examples as metadata fields ${suffix}`, () => {
          const raw = note(["metadata:", ...fields, `${indent}example: |`, ...nested], newline);
          expect(parseMemoryFrontmatter(raw).frontmatter).toEqual(expected);
        });

        it(`keeps metadata open across unindented YAML comments ${suffix}`, () => {
          const raw = note(
            ["metadata:", fields[0], "# provenance: the producing session", ...fields.slice(1)],
            newline,
          );
          expect(parseMemoryFrontmatter(raw).frontmatter).toEqual(expected);
        });

        it(`derives the mapping depth from an unknown direct member ${suffix}`, () => {
          const raw = note(["metadata:", `${indent}related:`, ...nested, ...fields], newline);
          expect(parseMemoryFrontmatter(raw).frontmatter).toEqual(expected);
        });
      }
    }

    it("ignores comment keys before inferring metadata indentation", () => {
      const raw = note([
        "metadata:",
        " # type: a comment at a different indentation",
        "  type: project",
        "  # originSessionId: a commented-out value",
        "  originSessionId: owner-session",
        "  node_type: memory",
      ]);
      expect(parseMemoryFrontmatter(raw).frontmatter).toEqual(expected);
    });

    it("does not take fields from a following top-level mapping", () => {
      const raw = note([
        "metadata:",
        "  type: project",
        "  originSessionId: owner-session",
        "  node_type: memory",
        "related:",
        "  type: feedback",
        "  originSessionId: related-session",
        "  node_type: document",
      ]);
      expect(parseMemoryFrontmatter(raw).frontmatter).toEqual(expected);
    });

    it("does not manufacture a note type or session from nested-only fields", () => {
      const raw = note([
        "metadata:",
        "  related:",
        "    type: feedback",
        "    originSessionId: related-session",
        "    node_type: document",
      ]);
      expect(parseMemoryFrontmatter(raw).frontmatter).toEqual({
        name: "Scoped note",
      });
    });

    it("stores the note kind and original session without nested-field contamination", async () => {
      const root = mkdtempSync(join(tmpdir(), "memory-metadata-scope-"));
      const store = new SessionStore(":memory:");
      try {
        const memory = join(root, "project", "memory");
        mkdirSync(memory, { recursive: true });
        writeFileSync(
          join(memory, "scoped.md"),
          note([
            "metadata:",
            "  type: project",
            "  originSessionId: owner-session",
            "  node_type: memory",
            "  related:",
            "    type: feedback",
            "    originSessionId: related-session",
            "    node_type: document",
          ]),
        );
        const report = await ingestMemorySource(
          memory,
          { root },
          {
            storeMemoryObservation: async (observation) => {
              const session = store.getOrCreateManualSession(observation.project);
              const result = store.storeObservation(
                session,
                observation.project,
                {
                  ...observation,
                  facts: [],
                  files_read: [],
                  files_modified: [],
                  metadata: JSON.stringify(observation.metadata),
                },
                0,
                0,
                observation.createdAtEpoch,
                undefined,
                { skipTitleDedup: true },
              );
              return { id: result.id, deduped: result.mergedIntoExisting };
            },
          },
        );
        expect(report.stored).toBe(1);
        expect(report.failed).toBe(0);
        const row = store.db.query("SELECT concepts, metadata, narrative FROM observations").get() as {
          concepts: string;
          metadata: string;
          narrative: string;
        };
        expect(JSON.parse(row.concepts)).toEqual(["memory-import", "memory-type:project"]);
        expect(JSON.parse(row.metadata)).toMatchObject({
          memoryType: "project",
          originSessionId: "owner-session",
        });
        expect(row.narrative).toBe("Keep the original session attribution.");
      } finally {
        store.close();
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

describe("memory-ingest-quoted-scalars.test.ts", () => {
  describe("quoted native-memory frontmatter", () => {
    let root: string;
    let store: SessionStore;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "memory-quoted-"));
      store = new SessionStore(":memory:");
    });
    afterEach(() => {
      store.close();
      rmSync(root, { recursive: true, force: true });
    });

    for (const [name, newline] of [
      ["LF", "\n"],
      ["CRLF", "\r\n"],
    ] as const) {
      it(`stores decoded metadata from a ${name} note while keeping its prose literal`, async () => {
        const projectDir = join(root, "-work-notes");
        const memoryDir = join(projectDir, "memory");
        mkdirSync(memoryDir, { recursive: true });
        writeFileSync(join(projectDir, "session.jsonl"), JSON.stringify({ cwd: "/work/notes" }) + "\n");
        const prose = String.raw`Keep the example \u4E2D and Don''t literally in the body.`;
        const note = [
          "---",
          `name: 'Don''t forget "cache"'`,
          String.raw`description: "Keep \"quotes\", C:\\cache and \u4E2D\u6587 \U0001F332."`,
          "metadata:",
          String.raw`  node_type: "mem\x6Fry"`,
          String.raw`  type: "proj\u0065ct"`,
          `  originSessionId: 'session''s-origin'`,
          "---",
          prose,
        ].join(newline);
        writeFileSync(join(memoryDir, "cache.md"), note);

        const report = await ingestMemorySource(
          memoryDir,
          { root },
          {
            storeMemoryObservation: async (observation) => {
              const session = store.getOrCreateManualSession(observation.project);
              const result = store.storeObservation(
                session,
                observation.project,
                {
                  ...observation,
                  facts: [],
                  files_read: [],
                  files_modified: [],
                  metadata: JSON.stringify(observation.metadata),
                },
                0,
                0,
                observation.createdAtEpoch,
                undefined,
                { skipTitleDedup: true },
              );
              return { id: result.id, deduped: result.mergedIntoExisting };
            },
          },
        );

        expect(report.stored).toBe(1);
        expect(report.failed).toBe(0);
        const row = store.db.query("SELECT title, subtitle, narrative, concepts, metadata FROM observations").get() as {
          title: string;
          subtitle: string;
          narrative: string;
          concepts: string;
          metadata: string;
        };
        expect(row.title).toBe('Don\'t forget "cache"');
        expect(row.subtitle).toBe('Keep "quotes", C:\\cache and 中文 🌲.');
        expect(row.narrative).toBe(prose);
        expect(JSON.parse(row.concepts)).toEqual(["memory-import", "memory-type:project"]);
        expect(JSON.parse(row.metadata)).toMatchObject({
          memoryType: "project",
          originSessionId: "session's-origin",
        });
        expect(parseMemoryFrontmatter(note).frontmatter.nodeType).toBe("memory");
      });
    }

    it("decodes the YAML named escapes in a single-line double-quoted value", () => {
      const raw = String.raw`---
description: "\0\a\b\t\n\v\f\r\e\ \"\/\\\N\_\L\P"
---
Body`;
      expect(parseMemoryFrontmatter(raw).frontmatter.description).toBe(
        '\0\x07\b\t\n\v\f\r\x1b "/\\\u0085\u00a0\u2028\u2029',
      );
    });

    it("only unescapes doubled apostrophes in single-quoted values", () => {
      const raw = String.raw`---
name: 'Don''t decode \n, \u4E2D or "quotes" here'
---
Body`;
      expect(parseMemoryFrontmatter(raw).frontmatter.name).toBe(String.raw`Don't decode \n, \u4E2D or "quotes" here`);
    });

    it("does not decode an escaped backslash a second time", () => {
      const raw = String.raw`---
name: "literal \\n and \\u4E2D, then \u4E2D"
---
Body`;
      expect(parseMemoryFrontmatter(raw).frontmatter.name).toBe("literal \\n and \\u4E2D, then 中");
    });

    it("retains malformed and unknown escapes instead of throwing away the note", () => {
      const value = String.raw`keep \q \xG1 \u12 \U00110000 \uD800 \UFFFFFFFF`;
      const { frontmatter, body } = parseMemoryFrontmatter(`---\nname: "${value}"\n---\nStill useful prose.`);
      expect(frontmatter.name).toBe(value);
      expect(body).toBe("Still useful prose.");
    });

    it("leaves unquoted values and unmatched quote marks literal", () => {
      const raw = String.raw`---
name: Don''t decode \n or \u4E2D
description: "incomplete \u4E2D
---
Body`;
      expect(parseMemoryFrontmatter(raw).frontmatter).toEqual({
        name: String.raw`Don''t decode \n or \u4E2D`,
        description: String.raw`"incomplete \u4E2D`,
      });
    });
  });
});

describe("memory-ingest-top-level-type.test.ts", () => {
  const kinds = ["user", "feedback", "project", "reference"];

  const note = (fields: string[], newline = "\n") =>
    ["---", "name: Deployment note", ...fields, "---", "Keep the deployment fact."].join(newline);

  describe("memory categories before native metadata stamping", () => {
    for (const kind of kinds)
      for (const newline of ["\n", "\r\n"]) {
        it(`reads a top-level ${kind} category with ${JSON.stringify(newline)} line endings`, () => {
          const parsed = parseMemoryFrontmatter(note([`type: "${kind}"`], newline));
          expect(parsed.frontmatter.type).toBe(kind);
          expect(parsed.body).toBe("Keep the deployment fact.");
        });
      }

    it("does not replace the top-level category with a field in an unrelated mapping", () => {
      const parsed = parseMemoryFrontmatter(note(["type: feedback", "related:", "  type: reference"]));
      expect(parsed.frontmatter.type).toBe("feedback");
    });

    for (const fields of [
      ["type: feedback", "metadata:", "  type: project"],
      ["metadata:", "  type: project", "type: feedback"],
    ]) {
      it(`retains the stamped category when both forms exist: ${fields[0]}`, () => {
        expect(parseMemoryFrontmatter(note(fields)).frontmatter.type).toBe("project");
      });
    }

    it("does not infer a category from body text or an unrelated mapping", () => {
      expect(parseMemoryFrontmatter("type: feedback\nPlain note.").frontmatter).toEqual({});
      expect(parseMemoryFrontmatter(note(["related:", "  type: reference"])).frontmatter.type).toBeUndefined();
    });

    it("stores and recalls each category from actual Markdown notes", async () => {
      const root = scratchDir("memory-top-level-type");
      const store = new SessionStore(":memory:");
      try {
        const memory = join(root, "notes", "memory");
        mkdirSync(memory, { recursive: true });
        for (const kind of kinds) {
          writeFileSync(
            join(memory, `${kind}.md`),
            `---\nname: ${kind} note\ntype: ${kind}\n---\nKeep the ${kind} deployment fact.`,
          );
        }
        const report = await ingestMemorySource(
          memory,
          { root },
          {
            storeMemoryObservation: async (observation) => {
              const session = store.getOrCreateManualSession(observation.project);
              const result = store.storeObservation(
                session,
                observation.project,
                {
                  ...observation,
                  facts: [],
                  files_read: [],
                  files_modified: [],
                  metadata: JSON.stringify(observation.metadata),
                },
                0,
                0,
                observation.createdAtEpoch,
                undefined,
                { skipTitleDedup: true },
              );
              return { id: result.id, deduped: result.mergedIntoExisting };
            },
          },
        );
        expect(report.stored).toBe(4);
        expect(report.failed).toBe(0);
        const search = new SessionSearch(store.db);
        for (const kind of kinds) {
          const rows = search.findByConcept(`memory-type:${kind}`);
          expect(rows.map((row) => row.title)).toEqual([`${kind} note`]);
          expect(JSON.parse(rows[0].metadata!)).toMatchObject({
            memoryType: kind,
          });
          expect(rows[0].narrative).toBe(`Keep the ${kind} deployment fact.`);
        }
      } finally {
        store.close();
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

describe("memory-preview-unicode.test.ts", () => {
  describe("stored native-memory previews", () => {
    let store: SessionStore;
    beforeEach(() => {
      store = new SessionStore(":memory:");
    });
    afterEach(() => {
      store.close();
    });

    function save(text: string, title?: string) {
      return saveMemory(
        {
          getSessionStore: () => store,

          getChromaSync: () => null,
        } as any,
        "unicode-notes",
        { text, title },
      );
    }

    it("does not save half of a supplementary character in an inferred title", () => {
      const prefix = "a".repeat(59);
      const text = `${prefix}🧠 remember this`;
      const result = save(text);
      expect(store.db.query("SELECT title, narrative FROM observations WHERE id = ?").get(result.id)).toEqual({
        title: `${prefix}...`,
        narrative: text,
      });
      expect(result.title).toBe(`${prefix}...`);
    });

    it("retains a complete supplementary character that fits the inferred-title budget", () => {
      const title = `${"a".repeat(58)}🧠`;
      const result = save(title);
      expect(result.title).toBe(title);
      expect(store.db.query("SELECT title FROM observations WHERE id = ?").get(result.id)).toEqual({ title });
    });

    it("does not shorten an explicitly supplied title", () => {
      const title = `${"a".repeat(59)}🧠 authored title`;
      const result = save("Full memory narrative.", title);
      expect(result.title).toBe(title);
      expect(store.db.query("SELECT title FROM observations WHERE id = ?").get(result.id)).toEqual({ title });
    });

    for (const [field, limit] of [
      ["title", 200],
      ["subtitle", 300],
    ] as const) {
      it(`does not store a split supplementary character at the imported ${field} limit`, () => {
        const prefix = "a".repeat(limit - 1);
        const input = `${prefix}🧠 imported memory`;
        const file = {
          fileName: "note.md",
          title: field === "title" ? input : "Imported note",
          body: "Keep this full narrative 🧠.",
          mtimeEpoch: 1_700_000_000_000,
          frontmatter: {
            description: field === "subtitle" ? input : "Description",
          },
        } as MemoryFileRef;
        const observation = buildMemoryObservation(
          { project: "unicode-notes", encodedName: "-notes" } as MemoryDirRef,
          file,
        );
        const session = store.getOrCreateManualSession(observation.project);
        const { id } = store.storeObservation(
          session,
          observation.project,
          {
            ...observation,
            facts: [],
            files_read: [],
            files_modified: [],
            metadata: JSON.stringify(observation.metadata),
          },
          0,
          0,
          observation.createdAtEpoch,
        );
        const row = store.db
          .query("SELECT title, subtitle, narrative FROM observations WHERE id = ?")
          .get(id) as Record<string, string>;
        expect(row[field]).toBe(prefix);
        expect(row.narrative).toBe(file.body);

        // A complete character at the same boundary remains present.
        const fits = `${"b".repeat(limit - 2)}🧠`;
        file.title = field === "title" ? fits : file.title;
        file.frontmatter.description = field === "subtitle" ? fits : file.frontmatter.description;
        expect(
          buildMemoryObservation({ project: "unicode-notes", encodedName: "-notes" } as MemoryDirRef, file)[field],
        ).toBe(fits);
      });
    }
  });
});

describe("native-memory-bridge.test.ts", () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  const temp = () => {
    const directory = mkdtempSync(path.join(tmpdir(), "cmem-memory-bridge-"));
    directories.push(directory);
    return directory;
  };

  const hook = (toolName: string, toolInput: unknown) => ({
    sessionId: "session",
    cwd: "/project",
    toolName,
    toolInput,
  });

  describe("native memory lookup recognition", () => {
    const native = path.join(homedir(), ".claude/projects/project/memory/feedback_testing.md");
    it("recognizes memory Read and scoped Grep but skips unrelated code", () => {
      expect(memorySearchQuery(hook("Read", { file_path: native }))).toBe("feedback testing");
      expect(memorySearchQuery(hook("Grep", { path: path.dirname(native), pattern: "timeout" }))).toBe("timeout");
      expect(memorySearchQuery(hook("Read", { file_path: "/project/src/memory.ts" }))).toBeNull();
      expect(memorySearchQuery(hook("Grep", { path: "/project", pattern: "memory" }))).toBeNull();
    });
    it("scopes custom roots exactly, rejects sibling-prefix paths and traversal", () => {
      expect(memorySearchQuery(hook("Read", { file_path: "/notes/own/lesson.md" }), ["/notes/own"])).toBe("lesson");
      // memoryPath comes back resolved against the session cwd, so its absolute
      // form is host-shaped (D:\notes\... on Windows); a POSIX literal cannot match there.
      expect(memorySearchLookup(hook("Read", { file_path: "/notes/own/lesson.md" }), ["/notes/own"])).toEqual({
        query: "lesson",
        memoryPath: path.resolve("/project", "/notes/own/lesson.md"),
      });
      expect(memorySearchQuery(hook("Read", { file_path: "/notes/own-other/lesson.md" }), ["/notes/own"])).toBeNull();
      expect(
        memorySearchQuery(hook("Read", { file_path: "/notes/own/../private/lesson.md" }), ["/notes/own"]),
      ).toBeNull();
    });
    it("handles quoted native Bash reads without evaluating shell commands", () => {
      expect(memorySearchQuery(hook("Bash", { command: `rg timeout '${path.dirname(native)}'` }))).toBe("timeout");
      expect(memorySearchQuery(hook("Bash", { command: "echo ${}" }))).toBeNull();
      expect(memorySearchQuery(hook("Bash", { command: `node '${native}'` }))).toBeNull();
    });
    it("supports explicit local memory searches and never recurses into plugin tools or memory writes", () => {
      expect(memorySearchQuery(hook("memory_search", { query: "previous deploy" }))).toBe("previous deploy");
      expect(memorySearchQuery(hook("mcp__other__memory_search", { query: "deploy" }))).toBe("deploy");
      expect(memorySearchQuery(hook("mcp__claude_mem__memory_search", { query: "deploy" }))).toBeNull();
      expect(memorySearchQuery(hook("mcp__mcp_search__mem_search", { query: "deploy" }))).toBeNull();
      expect(memorySearchQuery(hook("memory", { command: "create", path: "/memories/new.md" }))).toBeNull();
    });
    it("caps oversized queries and disables folder import without explicit project configuration", () => {
      expect(memorySearchQuery(hook("memory_search", { query: "a".repeat(10_000) }))?.length).toBe(500);
      expect(Buffer.byteLength(boundMemoryQuery("🙂".repeat(500)), "utf8")).toBeLessThanOrEqual(1024);
      expect(boundMemoryQuery("🙂".repeat(500))).not.toContain("\uFFFD");
      expect(boundMemoryQuery("a" + "🙂".repeat(500)).endsWith("\uD83D")).toBe(false);
      expect(parseMemoryWatchRoots("")).toEqual([]);
      expect(() => parseMemoryWatchRoots('[{"path":"/notes"}]')).toThrow();
      expect(() => parseMemoryWatchRoots('[{"path":"relative","project":"p"}]')).toThrow();
    });
  });

  describe("memory folder watcher", () => {
    it("preserves edited note narratives with real title dedup enabled, then deduplicates a restarted watcher", () => {
      const root = temp();
      const previousDedup = process.env.CLAUDE_MEM_DEDUP_ENABLED;
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      const store = new SessionStore(":memory:");
      const manager = {
        getConnection: () => store.db,
        getSessionStore: () => store,

        getChromaSync: () => null,
      };
      const create = () =>
        new MemoryFileWatcher(
          [{ path: root, project: "snapshot-project" }],
          (note) => saveMemory(manager as any, "fallback", note),
          10,
        );
      try {
        const watcher = create();
        const file = path.join(root, "preference.md");
        writeFileSync(file, "Use a 15 second timeout.");
        watcher.scan(0);
        watcher.scan(11);
        writeFileSync(file, "Use a 30 second timeout instead.");
        watcher.scan(20);
        watcher.scan(31);
        watcher.stop();
        const restarted = create();
        restarted.scan(40);
        restarted.scan(51);
        restarted.stop();
        const rows = store.db
          .query("SELECT narrative, title, occurrence_count FROM observations ORDER BY id")
          .all() as Array<{
          narrative: string;
          title: string;
          occurrence_count: number;
        }>;
        expect(rows.map((row) => row.narrative)).toEqual([
          "Use a 15 second timeout.",
          "Use a 30 second timeout instead.",
        ]);
        expect(new Set(rows.map((row) => row.title)).size).toBe(2);
        expect(rows.map((row) => row.occurrence_count)).toEqual([1, 1]);
        expect(store.db.query("SELECT COUNT(*) AS n FROM dedup_meta").get()).toEqual({ n: 1 });
      } finally {
        store.close();
        if (previousDedup === undefined) delete process.env.CLAUDE_MEM_DEDUP_ENABLED;
        else process.env.CLAUDE_MEM_DEDUP_ENABLED = previousDedup;
      }
    });

    it("debounces bursts, captures atomic writes and new files, and ignores source-only instruction blocks", () => {
      const root = temp();
      const saved: SaveMemoryInput[] = [];
      const watcher = new MemoryFileWatcher([{ path: root, project: "p" }], (note) => saved.push(note), 100);
      writeFileSync(path.join(root, "lesson.md"), "initial");
      watcher.scan(0);
      writeFileSync(path.join(root, "lesson.md"), "final lesson");
      watcher.scan(50);
      watcher.scan(149);
      expect(saved).toHaveLength(0);
      watcher.scan(151);
      expect(saved.map((note) => note.text)).toEqual(["final lesson"]);
      watcher.scan(250);
      expect(saved).toHaveLength(1);
      writeFileSync(path.join(root, ".atomic"), "atomic revision");
      renameSync(path.join(root, ".atomic"), path.join(root, "lesson.md"));
      writeFileSync(path.join(root, "second.md"), "second lesson");
      writeFileSync(
        path.join(root, "MEMORY.md"),
        "<!-- claude-mem-memory-instructions:start -->\nbridge directions\n<!-- claude-mem-memory-instructions:end -->",
      );
      watcher.scan(300);
      watcher.scan(401);
      // Directory enumeration order differs across filesystems. Both new notes
      // must be captured once, while the previously saved lesson stays first.
      expect(saved[0].text).toBe("final lesson");
      expect(
        saved
          .slice(1)
          .map((note) => note.text)
          .sort(),
      ).toEqual(["atomic revision", "second lesson"]);
      expect(saved.every((note) => note.project === "p" && note.metadata?.sourceFingerprint)).toBe(true);
      watcher.stop();
      writeFileSync(path.join(root, "third.md"), "after stop");
      watcher.scan(1000);
      expect(saved).toHaveLength(3);
    });

    // Creating a symlink needs a privilege Windows does not grant by default
    // (EPERM without Developer Mode or admin). Probe once instead of assuming
    // the platform, so the refusal test below runs wherever symlinks can exist.
    const canCreateSymlinks = (() => {
      const probeDir = mkdtempSync(path.join(tmpdir(), "cmem-symlink-probe-"));
      try {
        symlinkSync(path.join(probeDir, "missing.md"), path.join(probeDir, "link.md"));
        return true;
      } catch {
        return false;
      } finally {
        rmSync(probeDir, { recursive: true, force: true });
      }
    })();

    it.skipIf(!canCreateSymlinks)("refuses symlinked note files and directories", () => {
      const root = temp();
      const outside = temp();
      writeFileSync(path.join(outside, "secret.md"), "outside note");
      symlinkSync(path.join(outside, "secret.md"), path.join(root, "link.md"));
      symlinkSync(outside, path.join(root, "linked-dir"));
      const saved: SaveMemoryInput[] = [];
      const watcher = new MemoryFileWatcher([{ path: root, project: "p" }], (note) => saved.push(note), 10);
      watcher.scan(0);
      watcher.scan(11);
      expect(saved).toEqual([]);
    });

    it("refuses oversize and non-Markdown files; retries failed saves", () => {
      const root = temp();
      writeFileSync(path.join(root, "big.md"), "x".repeat(65_537));
      writeFileSync(path.join(root, "skip.txt"), "not Markdown");
      writeFileSync(path.join(root, "allowed.md"), "allowed");
      let attempts = 0;
      const saved: SaveMemoryInput[] = [];
      const watcher = new MemoryFileWatcher(
        [{ path: root, project: "p" }],
        (note) => {
          if (++attempts === 1) throw new Error("busy DB");
          saved.push(note);
        },
        10,
      );
      watcher.scan(0);
      watcher.scan(11);
      watcher.scan(12);
      expect(attempts).toBe(2);
      expect(saved.map((note) => note.text)).toEqual(["allowed"]);
    });

    it("survives a restarted watcher and separates duplicate checks by project", () => {
      const root = temp();
      writeFileSync(path.join(root, "note.md"), "durable preference");
      const db = new Database(":memory:");
      db.exec(`CREATE TABLE observations (id INTEGER PRIMARY KEY, title TEXT, project TEXT, metadata TEXT, memory_session_id TEXT);
      CREATE TABLE sdk_sessions (memory_session_id TEXT PRIMARY KEY, platform_source TEXT)`);
      const manager = {
        getConnection: () => db,
        getSessionStore: () => ({
          getOrCreateManualSession: () => "manual",
          storeObservation: (_session: string, project: string, observation: { title: string; metadata: string }) => {
            const result = db
              .query("INSERT INTO observations (title, project, metadata) VALUES (?, ?, ?)")
              .run(observation.title, project, observation.metadata);
            return { id: Number(result.lastInsertRowid), createdAtEpoch: 0 };
          },
        }),

        getChromaSync: () => null,
      };
      const run = (project: string) => {
        const watcher = new MemoryFileWatcher(
          [{ path: root, project }],
          (note) => saveMemory(manager as any, "fallback", note),
          10,
        );
        watcher.scan(0);
        watcher.scan(11);
        watcher.stop();
      };
      run("one");
      run("one");
      run("two");
      expect(
        (
          db.query("SELECT COUNT(*) AS n FROM observations").get() as {
            n: number;
          }
        ).n,
      ).toBe(2);
      db.close();
    });

    it("waits for an uncommitted file fingerprint before deduplicating across processes", async () => {
      const root = temp();
      const database = path.join(root, "race.db");
      const db = new Database(database);
      db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE observations (id INTEGER PRIMARY KEY, title TEXT, project TEXT, metadata TEXT, memory_session_id TEXT);
      CREATE TABLE sdk_sessions (memory_session_id TEXT PRIMARY KEY, platform_source TEXT)`);
      const module = path.resolve(import.meta.dir, "../../src/services/memory/save-memory.ts");
      const worker = path.join(root, "save-race.ts");
      writeFileSync(
        worker,
        `import {Database} from 'bun:sqlite';
import {saveMemory} from ${JSON.stringify(module)};
const db = new Database(${JSON.stringify(database)}); db.exec('PRAGMA busy_timeout=5000');
const manager = {getConnection:()=>({
  transaction:fn=>{
    const transaction=db.transaction(fn);
    const deferred=(...args)=>transaction(...args);
    deferred.immediate=(...args)=>{console.log('ready');return transaction.immediate(...args);};
    return deferred;
  },
  query:sql=>({get:(...args)=>{const row=db.query(sql).get(...args);console.log('ready');return row;}}),
}),getSessionStore:()=>({getOrCreateManualSession:()=> 'manual',storeObservation:(_s,p,o)=>{const r=db.query('INSERT INTO observations (title, project, metadata) VALUES (?,?,?)').run(o.title,p,o.metadata);return {id:Number(r.lastInsertRowid),createdAtEpoch:0};}}),getCloudSync:()=>null,getChromaSync:()=>null};
const result=saveMemory(manager,'p',{text:'note',metadata:{sourceFingerprint:'shared-race-fingerprint'}}); console.log(JSON.stringify(result)); db.close();`,
      );
      db.exec("BEGIN IMMEDIATE");
      const existing = db
        .query("INSERT INTO observations (title, project, metadata) VALUES (?, ?, ?)")
        .run("existing note", "p", JSON.stringify({ sourceFingerprint: "shared-race-fingerprint" }));
      const child = Bun.spawn([process.execPath, worker], {
        stdout: "pipe",
        stderr: "pipe",
      });
      let committed = false;
      try {
        const reader = child.stdout.getReader();
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value)).toContain("ready");
        db.exec("COMMIT");
        committed = true;
        let output = "";
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          output += new TextDecoder().decode(chunk.value);
        }
        expect(await new Response(child.stderr).text()).toBe("");
        expect(await child.exited).toBe(0);
        expect(output).toContain('"duplicate":true');
        expect(output).toContain(`"id":${existing.lastInsertRowid}`);
        expect(
          (
            db.query("SELECT COUNT(*) AS n FROM observations").get() as {
              n: number;
            }
          ).n,
        ).toBe(1);
      } finally {
        if (!committed) db.exec("ROLLBACK");
        child.kill();
        await child.exited;
        db.close();
      }
    });
  });
});
