// Merged from 17 test files (claude-md-folder-matcher.test.ts, claude-md-folder-pagination.test.ts, claude-md-generate-bmp-safe.test.ts, claude-md-generate-tag-pairing.test.ts, deliverables-capture.test.ts, hook-io.test.ts, hook-original-cwd.test.ts, hook-stdout-flush.test.ts, live-observer-event.test.ts, messages-command.test.ts, session-start-card-slot-writer.test.ts, stdin-reader-utf8.test.ts, stdin-reader.test.ts, upload-spool-entrypoint.test.ts, worker-outage.test.ts, worker-service-unknown-command.test.ts, worker-url-lifecycle.test.ts); each keeps its own describe block.
import { describe, expect, it, afterEach, beforeEach, spyOn, afterAll, beforeAll, mock } from "bun:test";
import { makeFolderChildMatcher } from "../../src/cli/claude-md-commands.js";
import {
  existsSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
  readdirSync,
  statSync,
  utimesSync,
} from "node:fs";
import path, { join } from "node:path";
import { cleanupGeneratedProjects, generateIn } from "../helpers/claude-md-generate.js";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import {
  boundedErrors,
  deliverableRoots,
  isOutsideSourceTree,
  resolveCandidatePath,
  type GitRunner,
  type RepositoryLookup,
} from "../../src/cli/deliverables-capture.js";
import { DELIVERABLE_ERRORS_PER_EVENT, HookSpool } from "../../src/shared/hook-spool.js";
import { logger } from "../../src/utils/logger.js";
import {
  installHookStderrBuffer,
  emitDiagnostic,
  emitModelContext,
  exitGraceful,
  resetHookIoState,
  HookStdoutError,
  isHookStdoutClosed,
} from "../../src/shared/hook-io.js";
import { type PlatformAdapter, type HookResult } from "../../src/cli/types.js";
import { HOOK_ORIGINAL_CWD_ENV, restoreHookOriginalCwd } from "../../src/cli/hook-original-cwd.js";
import { type Readable, PassThrough } from "node:stream";
import * as worker from "../../src/shared/worker-utils.js";
import * as settings from "../../src/shared/hook-settings.js";
import { spoolHookEvent, settleHookSpoolNudges, uploadSpoolEntrypoint } from "../../src/cli/spool-hook-event.js";
import { parseHandoffTimeoutMs } from "../../src/cli/live-observer-event.js";

import {
  awaitSessionStartCardSlotForRequest,
  SESSION_START_CARD_REQUEST_HOOK_POLL_EVERY_MS,
  SESSION_START_CARD_REQUEST_HOOK_WAIT_MS,
  SESSION_START_CARD_SLOT_MAX_AGE_MS,
  sessionStartCardSlotForRequest,
  writeSessionStartCardSlot,
} from "../../src/cli/session-start-card-slot-writer.js";
import { sessionStartCardLines } from "../../src/mods/session-start-card/card.js";
import {
  newestSessionStartCardSlotSince,
  SESSION_START_CARD_FOLDER,
  SESSION_START_CARD_REQUEST_LOOK_EVERY_MS,
  SESSION_START_CARD_REQUEST_WAIT_MS,
  sessionStartCardRequestPath,
  sessionStartCardSlotPath,
} from "../../src/shared/session-start-card-slot.js";
import { readJsonFromStdin } from "../../src/cli/stdin-reader.js";
import { installFakeStdin, restoreStdin } from "../fake-stdin.js";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";

describe("claude-md-folder-matcher.test.ts", () => {
  // Windows-shaped evidence, checked on any OS (no path on disk is touched).

  describe("folder CLAUDE.md evidence matcher (Windows paths)", () => {
    const isChild = makeFolderChildMatcher("src\\Auth", "C:\\repo");

    it("accepts a direct child whose folder differs only in case", () => {
      expect(isChild("C:\\repo\\src\\Auth\\login.ts")).toBe(true);
      expect(isChild("c:\\Repo\\SRC\\auth\\login.ts")).toBe(true);
    });

    it("accepts the same folder in another checkout of the project", () => {
      expect(isChild("D:\\old-clone\\src\\Auth\\login.ts")).toBe(true);
    });

    it("rejects a same-named folder nested inside this checkout, and deeper files", () => {
      expect(isChild("C:\\repo\\packages\\widget\\src\\Auth\\button.ts")).toBe(false);
      expect(isChild("C:\\repo\\src\\Auth\\nested\\deep.ts")).toBe(false);
    });
  });
});

describe("claude-md-folder-pagination.test.ts", () => {
  afterEach(cleanupGeneratedProjects);

  describe("CLAUDE.md direct-child pagination", () => {
    it("does not generate observations when the configured count is zero", () => {
      const project = generateIn({
        files: ["src/direct.ts"],
        settings: { CLAUDE_MEM_CONTEXT_OBSERVATIONS: "0" },
        seed: `
      const id = store.createSDKSession('content', project, 'prompt');
      store.ensureMemorySessionIdRegistered(id, 'memory');
      store.storeObservation('memory', project, {
        type: 'discovery', title: 'Excluded by zero count', subtitle: null,
        narrative: 'synthetic fixture', facts: [], concepts: [],
        files_read: ['src/direct.ts'], files_modified: []
      }, 1, 0, 100);
      `,
      });
      expect(existsSync(join(project, "src", "CLAUDE.md"))).toBe(false);
    }, 30_000);

    it("includes an older direct child after the configured page is full of nested candidates", () => {
      const project = generateIn({
        files: ["src/direct.ts"],
        settings: { CLAUDE_MEM_CONTEXT_OBSERVATIONS: "1" },
        seed: `
      for (let i = 0; i < 6; i++) {
        const memory = 'memory-' + i;
        const id = store.createSDKSession('content-' + i, project, 'prompt');
        store.ensureMemorySessionIdRegistered(id, memory);
        store.storeObservation(memory, project, {
          type: 'discovery', title: i === 0 ? 'Wanted direct child' : 'Nested candidate ' + i,
          subtitle: null, narrative: 'native fixture', facts: [], concepts: [],
          files_read: [i === 0 ? 'src/direct.ts' : 'src/nested/n' + i + '.ts'], files_modified: []
        }, 1, 0, 100 + i);
      }
      `,
      });
      const context = readFileSync(join(project, "src", "CLAUDE.md"), "utf8");
      expect(context).toContain("Wanted direct child");
      expect(context).not.toContain("Nested candidate");
      // Spawns Bun and runs every migration on a fresh database: well past the
      // 5s default on a slow runner.
    }, 30_000);
    it("pages every folder on its own from the one shared scan", () => {
      // src/a and lib/a share a bucket; src's only row is older than both pages.
      const project = generateIn({
        files: ["src/a/x.ts", "lib/a/y.ts", "src/z.ts"],
        settings: { CLAUDE_MEM_CONTEXT_OBSERVATIONS: "1" },
        seed: `
      [['Old src edit', 'src/z.ts'], ['Old src/a edit', 'src/a/x.ts'], ['New lib/a edit', 'lib/a/y.ts'], ['New src/a edit', 'src/a/x.ts']]
        .forEach(([title, file], i) => {
          const memory = 'memory-' + i;
          const id = store.createSDKSession('content-' + i, project, 'prompt');
          store.ensureMemorySessionIdRegistered(id, memory);
          store.storeObservation(memory, project, {
            type: 'discovery', title, subtitle: null, narrative: 'native fixture', facts: [], concepts: [],
            files_read: [file], files_modified: []
          }, 1, 0, 100 + i);
        });
      `,
      });
      const srcA = readFileSync(join(project, "src", "a", "CLAUDE.md"), "utf8");
      expect(srcA).toContain("New src/a edit");
      expect(srcA).not.toContain("Old src/a edit");
      expect(srcA).not.toContain("lib/a");
      const libA = readFileSync(join(project, "lib", "a", "CLAUDE.md"), "utf8");
      expect(libA).toContain("New lib/a edit");
      expect(libA).not.toContain("src/a edit");
      expect(readFileSync(join(project, "src", "CLAUDE.md"), "utf8")).toContain("Old src edit");
      expect(existsSync(join(project, "lib", "CLAUDE.md"))).toBe(false);
    }, 30_000);
    it("keeps relative evidence for a same-named top-level folder out of a nested folder", () => {
      // src/auth and auth share a bucket. The newest row names relative
      // auth/login.ts, which belongs to auth only; it must not take src/auth's
      // one slot from the older src/auth edit.
      const project = generateIn({
        files: ["src/auth/x.ts", "auth/login.ts"],
        settings: { CLAUDE_MEM_CONTEXT_OBSERVATIONS: "1" },
        seed: `
      [['Older src/auth edit', 'src/auth/x.ts'], ['Newer top-level auth edit', 'auth/login.ts']]
        .forEach(([title, file], i) => {
          const memory = 'memory-' + i;
          const id = store.createSDKSession('content-' + i, project, 'prompt');
          store.ensureMemorySessionIdRegistered(id, memory);
          store.storeObservation(memory, project, {
            type: 'discovery', title, subtitle: null, narrative: 'native fixture', facts: [], concepts: [],
            files_read: [file], files_modified: []
          }, 1, 0, 100 + i);
        });
      `,
      });
      const srcAuth = readFileSync(join(project, "src", "auth", "CLAUDE.md"), "utf8");
      expect(srcAuth).toContain("Older src/auth edit");
      expect(srcAuth).not.toContain("Newer top-level auth edit");
      const auth = readFileSync(join(project, "auth", "CLAUDE.md"), "utf8");
      expect(auth).toContain("Newer top-level auth edit");
      expect(auth).not.toContain("Older src/auth edit");
    }, 30_000);
    it("includes direct children recorded as absolute tool paths", () => {
      // Read/Edit/Write tool inputs store absolute file paths, while generate
      // looks folders up by their project-relative path.
      const project = generateIn({
        files: ["src/auth/login.ts"],
        seed: ({ root, project }) => `
      const files = [
        ['Absolute-path edit', ${JSON.stringify(join(project, "src", "auth", "login.ts"))}],
        ['Relative-path edit', 'src/auth/login.ts'],
        ['Backslash-path edit', 'src\\\\auth\\\\login.ts'],
        ['Other package with the same folder name', ${JSON.stringify(join(project, "packages", "widget", "src", "auth", "button.ts"))}],
        ['Edit from another checkout of the project', ${JSON.stringify(join(root, "old-clone", "src", "auth", "login.ts"))}],
      ];
      files.forEach(([title, file], i) => {
        const memory = 'memory-' + i;
        const id = store.createSDKSession('content-' + i, project, 'prompt');
        store.ensureMemorySessionIdRegistered(id, memory);
        store.storeObservation(memory, project, {
          type: 'discovery', title,
          subtitle: null, narrative: 'native fixture', facts: [], concepts: [],
          files_read: [], files_modified: [file]
        }, 1, 0, 100 + i);
      });
      `,
      });
      const context = readFileSync(join(project, "src", "auth", "CLAUDE.md"), "utf8");
      expect(context).toContain("Absolute-path edit");
      expect(context).toContain("Relative-path edit");
      expect(context).toContain("Backslash-path edit");
      // An absolute path elsewhere in the checkout that merely ends in src/auth is not a child.
      expect(context).not.toContain("Other package with the same folder name");
      // A checkout elsewhere that shares the project key keeps its history.
      expect(context).toContain("Edit from another checkout of the project");
    }, 30_000);
    it("lists days newest-first, matching the newest-first rows", () => {
      // Noon UTC, one day apart: two distinct local days in any time zone.
      const olderEpoch = Date.UTC(2026, 9, 16, 12);
      const newerEpoch = Date.UTC(2026, 9, 17, 12);
      const project = generateIn({
        files: ["src/day.ts"],
        seed: `
      [['Older day edit', ${olderEpoch}], ['Newer day edit', ${newerEpoch}]].forEach(([title, epoch], i) => {
        const memory = 'memory-' + i;
        const id = store.createSDKSession('content-' + i, project, 'prompt');
        store.ensureMemorySessionIdRegistered(id, memory);
        store.storeObservation(memory, project, {
          type: 'discovery', title,
          subtitle: null, narrative: 'native fixture', facts: [], concepts: [],
          files_read: [], files_modified: ['src/day.ts']
        }, 1, 0, epoch);
      });
      `,
      });
      const context = readFileSync(join(project, "src", "CLAUDE.md"), "utf8");
      const dayHeaders = [...context.matchAll(/^### (.+)$/gm)].map((match) => match[1]);
      expect(dayHeaders).toHaveLength(2);
      expect(context.indexOf("Newer day edit")).toBeLessThan(context.indexOf("Older day edit"));
      expect(context.indexOf(`### ${dayHeaders[0]}`)).toBeLessThan(context.indexOf("Newer day edit"));
      expect(context.indexOf("Older day edit")).toBeGreaterThan(context.indexOf(`### ${dayHeaders[1]}`));
    }, 30_000);
    it("heads each row with a file that is in the folder, not a same-named folder in another package", () => {
      const project = generateIn({
        files: ["src/b.ts"],
        seed: ({ project }) => `
      const id = store.createSDKSession('content-0', project, 'prompt');
      store.ensureMemorySessionIdRegistered(id, 'memory-0');
      // One edit touched a file in another package's src/ first, then this folder's file.
      store.storeObservation('memory-0', project, {
        type: 'discovery', title: 'Cross-package edit',
        subtitle: null, narrative: 'native fixture', facts: [], concepts: [],
        files_read: [], files_modified: [${JSON.stringify(join(project, "packages", "w", "src", "a.ts"))}, ${JSON.stringify(join(project, "src", "b.ts"))}]
      }, 1, 0, 100);
      `,
      });
      const context = readFileSync(join(project, "src", "CLAUDE.md"), "utf8");
      expect(context).toContain("Cross-package edit");
      expect(context).toContain("**b.ts**");
      expect(context).not.toContain("**a.ts**");
    }, 30_000);
  });
});

describe("claude-md-generate-bmp-safe.test.ts", () => {
  afterEach(cleanupGeneratedProjects);

  // #2787: the managed block is auto-loaded context, and a Claude Code truncation

  // can cut it inside a surrogate pair. `claude-mem generate` wrote observation

  // titles as they were, so an emoji in a title put a pair into the CLAUDE.md.

  describe("claude-mem generate writes a BMP-only CLAUDE.md block", () => {
    it("replaces an astral character in an observation title", () => {
      const project = generateIn({
        files: ["src/direct.ts"],
        seed: `
      const id = store.createSDKSession('content-bmp', project, 'prompt');
      store.ensureMemorySessionIdRegistered(id, 'memory-bmp');
      store.storeObservation('memory-bmp', project, {
        type: 'feature', title: 'Ship the \u{1F680} release', subtitle: null, narrative: 'native fixture',
        facts: [], concepts: [], files_read: ['src/direct.ts'], files_modified: []
      }, 1, 0, 100);
    `,
      });
      const claudeMd = readFileSync(join(project, "src", "CLAUDE.md"), "utf8");
      expect(claudeMd).toContain("Ship the • release");
      expect([...claudeMd].filter((ch) => ch.codePointAt(0)! > 0xffff)).toEqual([]);
      // Spawns Bun and runs every migration on a fresh database: well past the
      // 5s default on a slow runner.
    }, 30_000);
  });
});

describe("claude-md-generate-tag-pairing.test.ts", () => {
  afterEach(cleanupGeneratedProjects);

  // `claude-mem generate` rewrites the managed block of each folder's CLAUDE.md.

  // A closing tag in the user's own text before the block was taken for the end

  // of the block, so every run copied the text between them again and kept the

  // old block.

  describe("claude-mem generate pairs the context tags of an existing CLAUDE.md", () => {
    it("replaces only the block when a closing tag comes before it, and stays the same across runs", () => {
      const userText = "# Notes\n\nThe </claude-mem-context> tag closes the memory block.\n\n";
      const project = generateIn({
        files: ["src/direct.ts"],
        runs: 2,
        seed: `
      const { writeFileSync } = await import('fs');
      writeFileSync('src/CLAUDE.md', ${JSON.stringify(`${userText}<claude-mem-context>\nstale memory\n</claude-mem-context>\n`)});
      const id = store.createSDKSession('content-tags', project, 'prompt');
      store.ensureMemorySessionIdRegistered(id, 'memory-tags');
      store.storeObservation('memory-tags', project, {
        type: 'discovery', title: 'Fresh direct child', subtitle: null, narrative: 'native fixture',
        facts: [], concepts: [], files_read: ['src/direct.ts'], files_modified: []
      }, 1, 0, 100);
    `,
      });
      const claudeMd = readFileSync(join(project, "src", "CLAUDE.md"), "utf8");
      expect(claudeMd.startsWith(`${userText}<claude-mem-context>\n`)).toBe(true);
      expect(claudeMd.split("tag closes the memory block").length).toBe(2);
      expect(claudeMd).toContain("Fresh direct child");
      expect(claudeMd).not.toContain("stale memory");
      // Spawns Bun and runs every migration on a fresh database: well past the
      // 5s default on a slow runner.
    }, 30_000);
  });
});

describe("deliverables-capture.test.ts", () => {
  let dir: string;

  let warnings: ReturnType<typeof spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-mem-capture-"));
    warnings = spyOn(logger, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnings.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  describe("isOutsideSourceTree", () => {
    it("with real git: a file in an ignored folder or outside any repository is outside; a source file is not", () => {
      const repo = join(dir, "repo");
      mkdirSync(join(repo, ".scratch"), { recursive: true });
      mkdirSync(join(repo, "src"));
      execFileSync("git", ["init", "-q"], { cwd: repo });
      writeFileSync(join(repo, ".gitignore"), ".scratch/\n");
      writeFileSync(join(repo, ".scratch", "report.html"), "x");
      writeFileSync(join(repo, "src", "page.html"), "x");
      writeFileSync(join(dir, "notes.md"), "x");
      const cache = new Map<string, RepositoryLookup>();
      expect(isOutsideSourceTree(join(repo, ".scratch", "report.html"), cache)).toBe(true);
      expect(isOutsideSourceTree(join(repo, "src", "page.html"), cache)).toBe(false);
      expect(isOutsideSourceTree(join(dir, "notes.md"), cache)).toBe(true);
      expect(cache.get(join(repo, "src"))).toEqual({
        kind: "repository",
        root: execFileSync("git", ["rev-parse", "--show-toplevel"], {
          cwd: repo,
          encoding: "utf-8",
        }).trim(),
      });
      expect(cache.get(dir)).toEqual({ kind: "none" });
    });

    it("treats a failed git check as unknown, not as outside a repository, so nothing is copied on it", () => {
      const file = join(dir, "report.html");
      writeFileSync(file, "x");
      const answers: Record<string, GitRunner> = {
        // git is not installed, or hung past its timeout: no exit status at all.
        missing: () => ({ status: null, stdout: "", stderr: "" }),
        // git refuses the repository it finds (safe.directory): the same exit code as "not a repository", a different message.
        dubious: () => ({
          status: 128,
          stdout: "",
          stderr: "fatal: detected dubious ownership in repository at '/repo'\n",
        }),
        // Any other failure.
        broken: () => ({
          status: 1,
          stdout: "",
          stderr: "error: something else\n",
        }),
      };
      for (const [name, git] of Object.entries(answers)) {
        const cache = new Map<string, RepositoryLookup>();
        expect(isOutsideSourceTree(file, cache, git)).toBe(false);
        expect(cache.get(dir)?.kind).toBe("unknown");
        expect(warnings).toHaveBeenCalledTimes(1);
        warnings.mockClear();
        // One folder, one lookup: the second file in it asks git nothing.
        expect(isOutsideSourceTree(join(dir, "other.html"), cache, git)).toBe(false);
        expect(warnings).not.toHaveBeenCalled();
        void name;
      }
      // Git's own answer for a folder no repository holds is the one confirmation of "outside".
      const outside: GitRunner = () => ({
        status: 128,
        stdout: "",
        stderr: "fatal: not a git repository (or any of the parent directories): .git\n",
      });
      expect(isOutsideSourceTree(file, new Map(), outside)).toBe(true);
      expect(warnings).not.toHaveBeenCalled();
    });
  });

  describe("boundedErrors", () => {
    it("keeps the list within the remote schema's bound and says how many were cut", () => {
      const errors = Array.from({ length: DELIVERABLE_ERRORS_PER_EVENT + 51 }, (_, i) => ({
        sourcePath: `/w/${i}.pdf`,
        error: "over the limit",
      }));
      expect(boundedErrors(errors.slice(0, DELIVERABLE_ERRORS_PER_EVENT))).toHaveLength(DELIVERABLE_ERRORS_PER_EVENT);
      const bounded = boundedErrors(errors);
      expect(bounded).toHaveLength(DELIVERABLE_ERRORS_PER_EVENT);
      expect(bounded.slice(0, -1)).toEqual(errors.slice(0, DELIVERABLE_ERRORS_PER_EVENT - 1));
      expect(bounded.at(-1)).toEqual({
        sourcePath: "",
        error: "52 more files were not copied; the hook log names each one",
      });
    });
  });

  describe("resolveCandidatePath", () => {
    it("accepts a file inside the checkout or the temp folders and refuses one elsewhere, through a symlink too", () => {
      const checkout = join(dir, "checkout");
      const elsewhere = join(dir, "elsewhere");
      mkdirSync(join(checkout, ".scratch"), { recursive: true });
      mkdirSync(elsewhere);
      writeFileSync(join(checkout, ".scratch", "report.html"), "x");
      writeFileSync(join(elsewhere, "id_rsa"), "secret");
      // The temp dir this test runs in is itself inside the temp folders, so the roots are made explicit.
      const roots = [realpathSync(checkout)];
      expect(resolveCandidatePath(".scratch/report.html", checkout, roots)).toBe(
        join(checkout, ".scratch", "report.html"),
      );
      expect(resolveCandidatePath(join(checkout, ".scratch", "report.html"), checkout, roots)).toBe(
        join(checkout, ".scratch", "report.html"),
      );
      expect(resolveCandidatePath(join(elsewhere, "id_rsa"), checkout, roots)).toBeNull();
      expect(warnings).toHaveBeenCalledTimes(1);
      expect(resolveCandidatePath("../elsewhere/id_rsa", checkout, roots)).toBeNull();
      let symlinked = false;
      try {
        symlinkSync(join(elsewhere, "id_rsa"), join(checkout, ".scratch", "notes.md"));
        symlinked = true;
      } catch {
        /* no symlinks on this host */
      }
      if (symlinked) expect(resolveCandidatePath(".scratch/notes.md", checkout, roots)).toBeNull();
      // Not files, or not there: no warning, just nothing.
      warnings.mockClear();
      expect(resolveCandidatePath(join(checkout, ".scratch"), checkout, roots)).toBeNull();
      expect(resolveCandidatePath(join(checkout, "missing.pdf"), checkout, roots)).toBeNull();
      expect(resolveCandidatePath("https://example.com/report.pdf", checkout, roots)).toBeNull();
      expect(warnings).not.toHaveBeenCalled();
    });

    it("roots are the checkout and the temp folders, realpath'd, and only the ones that exist", () => {
      const roots = deliverableRoots(dir);
      expect(roots).toContain(realpathSync(dir));
      expect(roots).toContain(realpathSync(tmpdir()));
      expect(roots.every((root) => !root.endsWith("/") || root === "/")).toBe(true);
      expect(deliverableRoots(join(dir, "missing"))).not.toContain(join(dir, "missing"));
    });
  });
});

describe("hook-io.test.ts", () => {
  // Windows Terminal tab-accumulation rationale (per CLAUDE.md):

  // Hooks that fail with non-zero exit codes cause Windows Terminal to keep the

  // tab open in an error state, which accumulates over time. The exit-0-on-error

  // policy is intentional. exitGraceful() exits 0 + drops buffered stderr, and

  // no hook path exits 2 (plan-17 step 2).

  /** Capture real stderr by replacing the bound writer. Returns captured chunks. */

  function captureRealStderr(): { chunks: string[]; restore: () => void } {
    const chunks: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"));
      return true;
    }) as typeof process.stderr.write;
    return {
      chunks,
      restore: () => {
        process.stderr.write = original as typeof process.stderr.write;
      },
    };
  }

  function captureStdout(): { chunks: string[]; restore: () => void } {
    const chunks: string[] = [];
    const original = process.stdout.write;
    process.stdout.write = ((chunk: string, callback: () => void): boolean => {
      chunks.push(String(chunk));
      callback();
      return true;
    }) as typeof process.stdout.write;
    return {
      chunks,
      restore: () => {
        process.stdout.write = original;
      },
    };
  }

  const fakeAdapter: PlatformAdapter = {
    normalizeInput: (raw) => raw as never,
    formatOutput: (result) => ({ ok: true, systemMessage: result.systemMessage }),
  };

  afterEach(() => {
    resetHookIoState();
  });

  describe("installHookStderrBuffer", () => {
    it("buffers direct process.stderr.write so it does not reach real stderr until flushed", () => {
      // capture the REAL stderr first, then install the buffer on top.
      const real = captureRealStderr();
      const buffer = installHookStderrBuffer();
      try {
        process.stderr.write("hello\n");
        expect(real.chunks.join("")).toBe(""); // buffered, nothing surfaced yet
        buffer.flush();
        expect(real.chunks.join("")).toBe("hello\n");
      } finally {
        buffer.restore();
        real.restore();
      }
    });

    it("drop() discards buffered bytes so a later flush writes nothing", () => {
      const real = captureRealStderr();
      const buffer = installHookStderrBuffer();
      try {
        process.stderr.write("discarded\n");
        buffer.drop();
        buffer.flush();
        expect(real.chunks.join("")).toBe("");
      } finally {
        buffer.restore();
        real.restore();
      }
    });

    it("restore() lets subsequent writes reach stderr immediately", () => {
      const real = captureRealStderr();
      const buffer = installHookStderrBuffer();
      buffer.restore();
      try {
        process.stderr.write("direct\n");
        expect(real.chunks.join("")).toBe("direct\n");
      } finally {
        real.restore();
      }
    });
  });

  describe("emitDiagnostic", () => {
    it("reaches real stderr even while the buffer is installed (bypass channel)", () => {
      const real = captureRealStderr();
      const buffer = installHookStderrBuffer();
      try {
        process.stderr.write("buffered\n"); // captured
        emitDiagnostic("diag\n"); // bypasses buffer → real stderr now
        expect(real.chunks.join("")).toBe("diag\n");
      } finally {
        buffer.restore();
        real.restore();
      }
    });
  });

  describe("emitModelContext", () => {
    it("calls adapter.formatOutput and JSON.stringifies to stdout", () => {
      const out = captureStdout();
      const real = captureRealStderr();
      try {
        const result: HookResult = { systemMessage: "hi" };
        emitModelContext(fakeAdapter, result);
        expect(out.chunks).toHaveLength(1);
        expect(JSON.parse(out.chunks[0])).toEqual({
          ok: true,
          systemMessage: "hi",
        });
        expect(out.chunks[0]).toEndWith("\n");
        expect(real.chunks).toEqual([]);
      } finally {
        out.restore();
        real.restore();
      }
    });

    it("preserves raw-string adapter output and its trailing newline", () => {
      const out = captureStdout();
      const rawAdapter: PlatformAdapter = {
        normalizeInput: (raw) => raw as never,
        formatOutput: () => "plain context\nsecond line",
      };
      try {
        emitModelContext(rawAdapter, {});
        expect(out.chunks).toEqual(["plain context\nsecond line\n"]);
      } finally {
        out.restore();
      }
    });

    it("throws when called twice in the same emitter lifetime", () => {
      const out = captureStdout();
      try {
        emitModelContext(fakeAdapter, {});
        expect(() => emitModelContext(fakeAdapter, {})).toThrow("emitModelContext called twice");
      } finally {
        out.restore();
      }
    });

    it("resetHookIoState clears the double-emit guard", () => {
      const out = captureStdout();
      try {
        emitModelContext(fakeAdapter, {});
        resetHookIoState();
        expect(() => emitModelContext(fakeAdapter, {})).not.toThrow();
        expect(out.chunks).toHaveLength(2);
      } finally {
        out.restore();
      }
    });

    it("skips stdout when the adapter returns an empty string", () => {
      const emptyAdapter: PlatformAdapter = {
        normalizeInput: (raw) => raw as never,
        formatOutput: () => "",
      };
      const out = captureStdout();
      try {
        emitModelContext(emptyAdapter, {});
        expect(out.chunks).toHaveLength(0);
      } finally {
        out.restore();
      }
    });

    it("empty emit does not trip the double-emit guard", () => {
      const emptyAdapter: PlatformAdapter = {
        normalizeInput: (raw) => raw as never,
        formatOutput: () => "",
      };
      const out = captureStdout();
      try {
        emitModelContext(emptyAdapter, {});
        expect(() => emitModelContext(fakeAdapter, {})).not.toThrow();
        expect(out.chunks).toHaveLength(1);
      } finally {
        out.restore();
      }
    });
  });

  describe("exitGraceful", () => {
    it("drops the buffer (buffered bytes never reach real stderr)", async () => {
      const real = captureRealStderr();
      const buffer = installHookStderrBuffer();
      try {
        process.stderr.write("should-be-dropped\n");
        await exitGraceful({ skipExit: true });
        buffer.flush(); // nothing left to flush
        expect(real.chunks.join("")).toBe("");
      } finally {
        buffer.restore();
        real.restore();
      }
    });

    it("waits for the stdout callback even when skipExit is enabled", async () => {
      const original = process.stdout.write;
      let completeWrite: (() => void) | undefined;
      process.stdout.write = ((_chunk: string, callback: () => void): boolean => {
        completeWrite = callback;
        return false;
      }) as typeof process.stdout.write;
      try {
        emitModelContext(fakeAdapter, {});
        let finished = false;
        const exiting = exitGraceful({ skipExit: true }).then(() => {
          finished = true;
        });
        await Promise.resolve();
        expect(finished).toBe(false);
        completeWrite!();
        await exiting;
        expect(finished).toBe(true);
      } finally {
        process.stdout.write = original;
      }
    });

    it("rejects when stdout completion reports a failed write", async () => {
      const original = process.stdout.write;
      process.stdout.write = ((_chunk: string, callback: (error?: Error | null) => void): boolean => {
        queueMicrotask(() => callback(new Error("stdout unavailable")));
        return false;
      }) as typeof process.stdout.write;
      try {
        emitModelContext(fakeAdapter, {});
        await expect(exitGraceful({ skipExit: true })).rejects.toThrow("stdout unavailable");
      } finally {
        process.stdout.write = original;
      }
    });

    it("rejects a synchronous stdout write failure", async () => {
      const original = process.stdout.write;
      process.stdout.write = (() => {
        throw new Error("stdout closed");
      }) as typeof process.stdout.write;
      try {
        emitModelContext(fakeAdapter, {});
        await expect(exitGraceful({ skipExit: true })).rejects.toBeInstanceOf(HookStdoutError);
      } finally {
        process.stdout.write = original;
      }
    });
  });

  describe("isHookStdoutClosed (#5175)", () => {
    it("is true for a stdout write that failed with EPIPE", () => {
      const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      expect(isHookStdoutClosed(new HookStdoutError(epipe))).toBe(true);
    });

    it("is false for other stdout failures and other errors", () => {
      const other = Object.assign(new Error("write EIO"), { code: "EIO" });
      expect(isHookStdoutClosed(new HookStdoutError(other))).toBe(false);
      expect(isHookStdoutClosed(new HookStdoutError("boom"))).toBe(false);
      expect(isHookStdoutClosed(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))).toBe(false);
      expect(isHookStdoutClosed(undefined)).toBe(false);
    });
  });
});

describe("hook-original-cwd.test.ts", () => {
  // #4628: bun-runner starts the hook child in tmpdir(); adapters without a

  // payload cwd fall back to process.cwd(), so the hook entry moves back first.

  describe("restoreHookOriginalCwd", () => {
    it("moves back to the launch directory and consumes the variable", () => {
      const env: NodeJS.ProcessEnv = { [HOOK_ORIGINAL_CWD_ENV]: "/work/project" };
      const visited: string[] = [];
      restoreHookOriginalCwd(env, (directory) => {
        visited.push(directory);
      });
      expect(visited).toEqual(["/work/project"]);
      expect(env[HOOK_ORIGINAL_CWD_ENV]).toBeUndefined();
    });

    it("does nothing when the hook was not launched through bun-runner", () => {
      const visited: string[] = [];
      restoreHookOriginalCwd({}, (directory) => {
        visited.push(directory);
      });
      expect(visited).toEqual([]);
    });

    it("stays put when the launch directory no longer exists", () => {
      const env: NodeJS.ProcessEnv = { [HOOK_ORIGINAL_CWD_ENV]: "/gone" };
      expect(() =>
        restoreHookOriginalCwd(env, () => {
          throw new Error("ENOENT");
        }),
      ).not.toThrow();
      expect(env[HOOK_ORIGINAL_CWD_ENV]).toBeUndefined();
    });
  });
});

describe("hook-stdout-flush.test.ts", () => {
  const HOOK_IO_PATH = join(import.meta.dir, "..", "..", "src", "shared", "hook-io.ts");

  const CONTEXT = "x".repeat(1024 * 1024) + "\nSynthetic context: \u03bb \ud83d\ude80";

  const nodePath = Bun.which("node");

  const runtimes = [
    { name: "Bun", executable: process.execPath },
    ...(nodePath ? [{ name: "Node", executable: nodePath }] : []),
  ];

  let fixtureDir: string;

  let fixturePath: string;

  beforeAll(async () => {
    fixtureDir = mkdtempSync(join(tmpdir(), "claude-mem-hook-stdout-"));
    const entrypoint = join(fixtureDir, "fixture.ts");
    writeFileSync(
      entrypoint,
      `
    import { writeSync } from 'node:fs';
    import { emitModelContext, exitGraceful, installHookStderrBuffer } from ${JSON.stringify(HOOK_IO_PATH)};

    const context = ${JSON.stringify(CONTEXT)};
    const adapter = {
      normalizeInput: (input) => input,
      formatOutput: () => process.argv[2] === 'raw'
        ? context
        : { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } },
    };
    installHookStderrBuffer();
    process.stderr.write('buffered library noise\\n');

    // Node's old immediate exit prevents this callback from running. The parent
    // then drains on child exit, exposing bytes lost from the pending write.
    // Bun's console.log can block synchronously, so release its reader first.
    if (process.versions.bun) {
      writeSync(3, 'drain');
    } else {
      setImmediate(() => writeSync(3, 'drain'));
    }
    try {
      emitModelContext(adapter, {});
      await exitGraceful();
    } catch (error) {
      writeSync(3, 'failure:' + (error instanceof Error ? error.name : String(error)) + '\\n');
      process.exit(1);
    }
  `,
    );
    const build = await Bun.build({
      entrypoints: [entrypoint],
      target: "node",
      format: "esm",
    });
    if (!build.success) {
      throw new Error(`Failed to build hook stdout fixture: ${build.logs.join("\n")}`);
    }
    fixturePath = join(fixtureDir, "fixture.mjs");
    writeFileSync(fixturePath, await build.outputs[0].text());
  });

  afterAll(() => {
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
  });

  interface CapturedOutput {
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
    marker: string;
  }

  function captureWithPausedReader(
    executable: string,
    kind: "json" | "raw",
    closeReader = false,
  ): Promise<CapturedOutput> {
    return new Promise((resolve, reject) => {
      const child = spawn(executable, [fixturePath, kind], {
        stdio: ["ignore", "pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      const marker: Buffer[] = [];
      child.stdout!.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
      child.stdout!.pause();
      if (closeReader) child.stdout!.destroy();
      child.stderr!.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
      const drainMarker = child.stdio[3] as Readable;
      drainMarker.on("data", (chunk) => {
        marker.push(Buffer.from(chunk));
        child.stdout!.resume();
      });
      child.once("exit", () => child.stdout!.resume());

      // A deadline prevents a broken flush implementation from leaking a child.
      // Reader release itself uses the fixture's marker or exit, never a sleep.
      const deadline = setTimeout(() => {
        child.stdout!.resume();
        child.kill();
        reject(new Error("Hook stdout fixture did not finish within 5 seconds"));
      }, 5000);
      child.once("error", (error) => {
        clearTimeout(deadline);
        reject(error);
      });
      child.once("close", (code, signal) => {
        clearTimeout(deadline);
        resolve({
          code,
          signal,
          stdout: Buffer.concat(stdout).toString("utf-8"),
          stderr: Buffer.concat(stderr).toString("utf-8"),
          marker: Buffer.concat(marker).toString("utf-8"),
        });
      });
    });
  }

  describe("hook stdout completes before graceful exit", () => {
    for (const runtime of runtimes) {
      // Node writes to a pipe synchronously on Windows, so a 1 MiB payload into a
      // paused reader blocks the fixture in the write call: it never reaches the
      // deferred 'drain' marker, and the reader stays paused. The paused-pipe
      // cases therefore cannot run under Node on this platform. Bun covers the
      // paused case here, and Node covers it on POSIX.
      const pausedPipeUnavailable = runtime.name === "Node" && process.platform === "win32";

      it.skipIf(pausedPipeUnavailable)(
        `${runtime.name} preserves the entire large JSON envelope through a paused pipe`,
        async () => {
          const output = await captureWithPausedReader(runtime.executable, "json");
          const expected =
            JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "SessionStart",
                additionalContext: CONTEXT,
              },
            }) + "\n";

          expect(output.code).toBe(0);
          expect(output.signal).toBeNull();
          expect(output.stderr).toBe("");
          expect(output.stdout.length).toBe(expected.length);
          expect(output.stdout === expected).toBe(true);
          expect(output.stdout.endsWith("\n")).toBe(true);
          expect(JSON.parse(output.stdout).hookSpecificOutput.additionalContext === CONTEXT).toBe(true);
        },
        10000,
      );

      it.skipIf(pausedPipeUnavailable)(
        `${runtime.name} preserves the entire large raw adapter string and trailing newline`,
        async () => {
          const output = await captureWithPausedReader(runtime.executable, "raw");
          const expected = CONTEXT + "\n";

          expect(output.code).toBe(0);
          expect(output.signal).toBeNull();
          expect(output.stderr).toBe("");
          expect(output.stdout.length).toBe(expected.length);
          expect(output.stdout === expected).toBe(true);
          expect(output.stdout.endsWith("\n")).toBe(true);
        },
        10000,
      );

      it(`${runtime.name} rejects a closed stdout pipe with a handled delivery error`, async () => {
        const output = await captureWithPausedReader(runtime.executable, "json", true);

        expect(output.code).toBe(1);
        expect(output.signal).toBeNull();
        expect(output.stdout).toBe("");
        expect(output.stderr).toBe("");
        expect(output.marker).toContain("failure:HookStdoutError\n");
      }, 10000);
    }
  });
});

describe("live-observer-event.test.ts", () => {
  let dir: string;

  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env.CLAUDE_MEM_DATA_DIR;
    dir = mkdtempSync(join(tmpdir(), "live-observer-"));
    process.env.CLAUDE_MEM_DATA_DIR = dir;
    spyOn(worker, "getWorkerHost").mockReturnValue("127.0.0.1");
    spyOn(settings, "loadFromFileOnce").mockReturnValue({
      CLAUDE_MEM_HOOK_SPOOL_TRANSPORT: "",
      CLAUDE_MEM_WORKER_URL: "",
    } as any);
  });

  afterEach(() => {
    mock.restore();
    if (previous === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
    else process.env.CLAUDE_MEM_DATA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });

  describe("live observation handoff", () => {
    it("delivers observation, edit and summary without writing an inference spool", async () => {
      const post = spyOn(worker, "workerHttpRequest").mockImplementation(async () => new Response("{}"));
      const payload = {
        contentSessionId: "s",
        platformSource: "claude",
        toolName: "Read",
        toolUseId: "t",
      };
      spoolHookEvent("observation", payload);
      spoolHookEvent("file_edit", { ...payload, toolUseId: "e" });
      spoolHookEvent("summarize", {
        contentSessionId: "s",
        platformSource: "claude",
        lastAssistantMessage: "done",
      });
      await settleHookSpoolNudges();
      expect(post.mock.calls.map((call) => call[0])).toEqual([
        "/api/sessions/observations",
        "/api/sessions/observations",
        "/api/sessions/summarize",
      ]);
      expect(new HookSpool().hasEntries()).toBe(false);
    });

    it("skips a failed handoff and never replays it when the worker returns", async () => {
      const post = spyOn(worker, "workerHttpRequest").mockRejectedValue(new Error("ECONNREFUSED"));
      spoolHookEvent("observation", {
        contentSessionId: "s",
        platformSource: "claude",
        toolName: "Read",
      });
      await settleHookSpoolNudges();
      post.mockImplementation(async () => new Response("{}"));
      await settleHookSpoolNudges();
      expect(post).toHaveBeenCalledTimes(1);
      expect(new HookSpool().hasEntries()).toBe(false);
    });

    it("sends each tool field and summary text once, in the shape the worker route reads", async () => {
      const post = spyOn(worker, "workerHttpRequest").mockImplementation(async () => new Response("{}"));
      const toolResponse = "x".repeat(3 * 1024 * 1024);
      spoolHookEvent("observation", {
        contentSessionId: "s",
        platformSource: "claude",
        toolName: "Read",
        toolInput: { path: "a" },
        toolResponse,
        toolUseId: "t",
      });
      spoolHookEvent("summarize", {
        contentSessionId: "s",
        platformSource: "claude",
        lastAssistantMessage: "done",
      });
      await settleHookSpoolNudges();
      const [observation, summary] = post.mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
      expect(observation).toMatchObject({
        tool_name: "Read",
        tool_input: { path: "a" },
        toolUseId: "t",
      });
      expect(observation.tool_response.length).toBe(toolResponse.length);
      expect(Object.keys(observation)).not.toContain("toolName");
      expect(Object.keys(observation)).not.toContain("toolInput");
      expect(Object.keys(observation)).not.toContain("toolResponse");
      // A 3 MiB result stays under the worker's 5mb cap instead of doubling past it.
      expect(Buffer.byteLength(String(post.mock.calls[0][1]?.body))).toBeLessThan(5 * 1024 * 1024);
      expect(summary).toMatchObject({ last_assistant_message: "done" });
      expect(Object.keys(summary)).not.toContain("lastAssistantMessage");
    });

    it("logs skipped handoffs at WARN level", async () => {
      spyOn(worker, "workerHttpRequest").mockRejectedValue(new Error("ECONNREFUSED"));
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      spoolHookEvent("observation", {
        contentSessionId: "s",
        platformSource: "claude",
        toolName: "Read",
      });
      await settleHookSpoolNudges();
      expect(warn).toHaveBeenCalledWith("HOOK", "Live observer handoff unavailable; skipped event", {
        kind: "observation",
      });
    });

    it("uses configured CLAUDE_MEM_HOOK_HANDOFF_TIMEOUT_MS for handoff deadline", async () => {
      const post = spyOn(worker, "workerHttpRequest").mockImplementation(async () => new Response("{}"));
      spyOn(settings, "loadFromFileOnce").mockReturnValue({
        CLAUDE_MEM_HOOK_SPOOL_TRANSPORT: "",
        CLAUDE_MEM_WORKER_URL: "",
        CLAUDE_MEM_HOOK_HANDOFF_TIMEOUT_MS: "600",
      } as any);
      spoolHookEvent("observation", {
        contentSessionId: "s",
        platformSource: "claude",
        toolName: "Read",
      });
      await settleHookSpoolNudges();
      expect(post).toHaveBeenCalledTimes(1);
      expect(post.mock.calls[0][1]?.timeoutMs).toBe(600);
      expect(post.mock.calls[0][1]?.idleTimeoutMs).toBe(600);
    });

    it("falls back to 250ms when CLAUDE_MEM_HOOK_HANDOFF_TIMEOUT_MS is unconfigured or invalid", async () => {
      const post = spyOn(worker, "workerHttpRequest").mockImplementation(async () => new Response("{}"));
      spyOn(settings, "loadFromFileOnce").mockReturnValue({
        CLAUDE_MEM_HOOK_SPOOL_TRANSPORT: "",
        CLAUDE_MEM_WORKER_URL: "",
        CLAUDE_MEM_HOOK_HANDOFF_TIMEOUT_MS: "invalid",
      } as any);
      spoolHookEvent("observation", {
        contentSessionId: "s",
        platformSource: "claude",
        toolName: "Read",
      });
      await settleHookSpoolNudges();
      expect(post).toHaveBeenCalledTimes(1);
      expect(post.mock.calls[0][1]?.timeoutMs).toBe(250);
    });

    it("cuts a handoff timeout above 14000 ms to 14000, and reads only whole milliseconds", () => {
      spyOn(logger, "warn").mockImplementation(() => {});
      // The hook waits for the handoff before exiting: no value may hold it past Claude Code's 15 s hook timeout.
      expect(parseHandoffTimeoutMs("120000")).toBe(14000);
      expect(parseHandoffTimeoutMs("14000")).toBe(14000);
      expect(parseHandoffTimeoutMs("600")).toBe(600);
      for (const value of ["250ms", "1.5", "-5", "0", "", undefined]) expect(parseHandoffTimeoutMs(value)).toBe(250);
    });
  });
});

describe("session-start-card-slot-writer.test.ts", () => {
  const SESSION_ID = "0b6f6e0c-11aa-4c1e-9d5e-2f3b6a7c8d9e";

  describe("writeSessionStartCardSlot", () => {
    let pluginDataDirectory: string;
    let slotFolder: string;
    const savedPluginData = process.env.CLAUDE_PLUGIN_DATA;

    beforeEach(() => {
      pluginDataDirectory = mkdtempSync(path.join(tmpdir(), "session-start-card-slot-"));
      slotFolder = path.join(pluginDataDirectory, SESSION_START_CARD_FOLDER);
      delete process.env.CLAUDE_PLUGIN_DATA;
    });
    afterEach(() => {
      rmSync(pluginDataDirectory, { recursive: true, force: true });
      if (savedPluginData === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
      else process.env.CLAUDE_PLUGIN_DATA = savedPluginData;
    });

    it("writes the banner to the file the card named, in the form the card reads", () => {
      // The path as the card builds it, from the same data folder Claude Code gives the hook.
      const slotFile = sessionStartCardSlotPath(pluginDataDirectory, SESSION_ID, 1794888786050);
      expect(
        writeSessionStartCardSlot(slotFile, SESSION_ID, "header\n\n\x1b[2m#1\x1b[0m row", pluginDataDirectory),
      ).toBe(true);
      expect(JSON.parse(readFileSync(slotFile, "utf-8"))).toEqual({
        text: "header\n\n\x1b[2m#1\x1b[0m row",
      });
      expect(sessionStartCardLines(readFileSync(slotFile, "utf-8"))).toHaveLength(3);
    });

    // The banner is memory text, and the plugin data folder is outside claude-mem's owner-only data directory.
    it.skipIf(process.platform === "win32")("makes the slot folder and the slot readable by their owner only", () => {
      const slotFile = sessionStartCardSlotPath(pluginDataDirectory, SESSION_ID, 1);
      expect(writeSessionStartCardSlot(slotFile, SESSION_ID, "banner", pluginDataDirectory)).toBe(true);
      expect(statSync(slotFile).mode & 0o777).toBe(0o600);
      expect(statSync(slotFolder).mode & 0o777).toBe(0o700);
    });

    it("reads the plugin data folder from CLAUDE_PLUGIN_DATA, which Claude Code sets for the hook", () => {
      const slotFile = sessionStartCardSlotPath(pluginDataDirectory, SESSION_ID, 1);
      expect(writeSessionStartCardSlot(slotFile, SESSION_ID, "banner")).toBe(false);
      process.env.CLAUDE_PLUGIN_DATA = pluginDataDirectory;
      expect(writeSessionStartCardSlot(slotFile, SESSION_ID, "banner")).toBe(true);
      expect(existsSync(slotFile)).toBe(true);
    });

    it("writes nothing for a path that is not a slot of this session in the plugin data folder", () => {
      const elsewhere = mkdtempSync(path.join(tmpdir(), "session-start-card-elsewhere-"));
      try {
        const refused: Array<[string, string, string | undefined]> = [
          [
            "outside the data folder",
            path.join(elsewhere, SESSION_START_CARD_FOLDER, `${SESSION_ID}.1.json`),
            SESSION_ID,
          ],
          ["in the data folder itself", path.join(pluginDataDirectory, `${SESSION_ID}.1.json`), SESSION_ID],
          ["in a folder below the slot folder", path.join(slotFolder, "deeper", `${SESSION_ID}.1.json`), SESSION_ID],
          ["another session's slot", path.join(slotFolder, "another-session.1.json"), SESSION_ID],
          ["not a slot name", path.join(slotFolder, "settings.json"), SESSION_ID],
          ["a slot name with a tail", path.join(slotFolder, `${SESSION_ID}.1.json.sh`), SESSION_ID],
          ["a relative path", path.join(SESSION_START_CARD_FOLDER, `${SESSION_ID}.1.json`), SESSION_ID],
          ["no session id", path.join(slotFolder, `${SESSION_ID}.1.json`), undefined],
          ["an empty session id", path.join(slotFolder, ".1.json"), ""],
        ];
        for (const [name, slotFile, sessionId] of refused) {
          expect([name, writeSessionStartCardSlot(slotFile, sessionId, "banner", pluginDataDirectory)]).toEqual([
            name,
            false,
          ]);
          expect([name, existsSync(slotFile)]).toEqual([name, false]);
        }
        expect(existsSync(slotFolder)).toBe(false);
        expect(readdirSync(elsewhere)).toEqual([]);

        // A path that climbs out and back in still names a file in the slot folder, and is written there.
        const roundabout = `${pluginDataDirectory}/other/../${SESSION_START_CARD_FOLDER}/${SESSION_ID}.2.json`;
        expect(writeSessionStartCardSlot(roundabout, SESSION_ID, "banner", pluginDataDirectory)).toBe(true);
        expect(readdirSync(slotFolder)).toEqual([`${SESSION_ID}.2.json`]);
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    });

    it("refuses when no plugin data folder is known, or it is not an absolute path", () => {
      const slotFile = sessionStartCardSlotPath(pluginDataDirectory, SESSION_ID, 1);
      expect(writeSessionStartCardSlot(slotFile, SESSION_ID, "banner", undefined)).toBe(false);
      expect(writeSessionStartCardSlot(slotFile, SESSION_ID, "banner", "")).toBe(false);
      expect(writeSessionStartCardSlot(slotFile, SESSION_ID, "banner", "relative/data")).toBe(false);
      expect(existsSync(slotFile)).toBe(false);
    });

    it("reports a file it cannot write, so the hook sends the banner itself", () => {
      // A file where the slot folder should be: the folder cannot be made.
      writeFileSync(slotFolder, "not a folder");
      const slotFile = sessionStartCardSlotPath(pluginDataDirectory, SESSION_ID, 1);
      expect(writeSessionStartCardSlot(slotFile, SESSION_ID, "banner", pluginDataDirectory)).toBe(false);
    });

    it("deletes slot files older than an hour and nothing else", () => {
      const nowEpochMs = Date.UTC(2026, 10, 16, 12, 0, 0);
      mkdirSync(slotFolder, { recursive: true });
      const fileAgedMs = (fileName: string, ageMs: number) => {
        const filePath = path.join(slotFolder, fileName);
        writeFileSync(filePath, '{"text":"old banner"}');
        const modifiedAtSeconds = (nowEpochMs - ageMs) / 1000;
        utimesSync(filePath, modifiedAtSeconds, modifiedAtSeconds);
      };
      fileAgedMs("old-session.1.json", SESSION_START_CARD_SLOT_MAX_AGE_MS + 60_000);
      fileAgedMs("older-session.2.json", 30 * SESSION_START_CARD_SLOT_MAX_AGE_MS);
      fileAgedMs("starting-now.3.json", 5_000);
      fileAgedMs("just-under-an-hour.4.json", SESSION_START_CARD_SLOT_MAX_AGE_MS - 60_000);
      fileAgedMs("notes.txt", 30 * SESSION_START_CARD_SLOT_MAX_AGE_MS);
      // An earlier start of this session that is written again now is kept.
      fileAgedMs(`${SESSION_ID}.5.json`, 30 * SESSION_START_CARD_SLOT_MAX_AGE_MS);

      const slotFile = sessionStartCardSlotPath(pluginDataDirectory, SESSION_ID, 5);
      expect(writeSessionStartCardSlot(slotFile, SESSION_ID, "new banner", pluginDataDirectory, nowEpochMs)).toBe(true);
      expect(readdirSync(slotFolder).sort()).toEqual([
        `${SESSION_ID}.5.json`,
        "just-under-an-hour.4.json",
        "notes.txt",
        "starting-now.3.json",
      ]);
      expect(JSON.parse(readFileSync(slotFile, "utf-8"))).toEqual({
        text: "new banner",
      });
    });

    it("deletes request files older than an hour with the slots, and keeps a request that stands", () => {
      const nowEpochMs = Date.UTC(2026, 10, 20, 12, 0, 0);
      mkdirSync(slotFolder, { recursive: true });
      const requestAgedMs = (fileName: string, ageMs: number) => {
        const filePath = path.join(slotFolder, fileName);
        writeFileSync(filePath, "");
        const modifiedAtSeconds = (nowEpochMs - ageMs) / 1000;
        utimesSync(filePath, modifiedAtSeconds, modifiedAtSeconds);
      };
      requestAgedMs("old-session.1.request", SESSION_START_CARD_SLOT_MAX_AGE_MS + 60_000);
      requestAgedMs(`${SESSION_ID}.2.request`, 300);
      requestAgedMs("notes.request", 30 * SESSION_START_CARD_SLOT_MAX_AGE_MS);

      const slotFile = sessionStartCardSlotPath(pluginDataDirectory, SESSION_ID, 3);
      expect(writeSessionStartCardSlot(slotFile, SESSION_ID, "banner", pluginDataDirectory, nowEpochMs)).toBe(true);
      expect(readdirSync(slotFolder).sort()).toEqual([
        `${SESSION_ID}.2.request`,
        `${SESSION_ID}.3.json`,
        "notes.request",
      ]);
    });

    // The card's request file is written first, through Claude Code, which makes the folder with its own mode.
    it.skipIf(process.platform === "win32")("makes a slot folder the request made readable by its owner only", () => {
      mkdirSync(slotFolder, { recursive: true, mode: 0o755 });
      chmodSync(slotFolder, 0o755);
      const slotFile = sessionStartCardSlotPath(pluginDataDirectory, SESSION_ID, 1);
      expect(writeSessionStartCardSlot(slotFile, SESSION_ID, "banner", pluginDataDirectory)).toBe(true);
      expect(statSync(slotFolder).mode & 0o777).toBe(0o700);
      expect(statSync(slotFile).mode & 0o777).toBe(0o600);
    });
  });

  /**
   * A Team or Enterprise account (#6314): the event names no file, and the card
   * asked with a request file when the Claude Code process started.
   */

  describe("sessionStartCardSlotForRequest", () => {
    let pluginDataDirectory: string;
    let slotFolder: string;
    const askedAt = Date.UTC(2026, 10, 20, 12, 0, 0);
    /** The measured case: the hook names its slot 0.3 s after the card asked. */
    const answeredAt = askedAt + 300;
    const terminal = () => ({
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_PLUGIN_DATA: pluginDataDirectory,
    });
    /** The request as the card writes it: an empty file named by the same function. */
    const cardAsks = (sessionId: string, atEpochMs: number) => {
      mkdirSync(slotFolder, { recursive: true });
      writeFileSync(sessionStartCardRequestPath(pluginDataDirectory, sessionId, atEpochMs), "");
    };

    beforeEach(() => {
      pluginDataDirectory = mkdtempSync(path.join(tmpdir(), "session-start-card-request-"));
      slotFolder = path.join(pluginDataDirectory, SESSION_START_CARD_FOLDER);
    });
    afterEach(() => {
      rmSync(pluginDataDirectory, { recursive: true, force: true });
    });

    it("names a slot of the session by the hook's own clock, which the slot writer takes and the card's look finds", () => {
      cardAsks(SESSION_ID, askedAt);
      const slotFile = sessionStartCardSlotForRequest(SESSION_ID, "startup", terminal(), answeredAt);
      expect(slotFile).toBe(sessionStartCardSlotPath(pluginDataDirectory, SESSION_ID, answeredAt));

      expect(writeSessionStartCardSlot(slotFile!, SESSION_ID, "banner", pluginDataDirectory, answeredAt)).toBe(true);
      expect(newestSessionStartCardSlotSince(readdirSync(slotFolder), SESSION_ID, askedAt)).toEqual({
        fileName: `${SESSION_ID}.${answeredAt}.json`,
        clockEpochMs: answeredAt,
      });
    });

    it("names nothing without a request of this session that still stands, so the whole banner stays the hook message", () => {
      // No slot folder at all: the hooks module did not load, or the card cannot draw in this session.
      expect(sessionStartCardSlotForRequest(SESSION_ID, "startup", terminal(), answeredAt)).toBeUndefined();

      cardAsks("another-session", askedAt);
      expect(sessionStartCardSlotForRequest(SESSION_ID, "startup", terminal(), answeredAt)).toBeUndefined();

      cardAsks(SESSION_ID, askedAt);
      // The control: this request is answered while it stands, up to one look before the card's last.
      const lastAnswerAt = askedAt + SESSION_START_CARD_REQUEST_WAIT_MS - SESSION_START_CARD_REQUEST_LOOK_EVERY_MS;
      expect(sessionStartCardSlotForRequest(SESSION_ID, "startup", terminal(), askedAt)).toBeDefined();
      expect(sessionStartCardSlotForRequest(SESSION_ID, "startup", terminal(), lastAnswerAt)).toBeDefined();
      // Run out: the card has stopped looking, or is about to.
      expect(sessionStartCardSlotForRequest(SESSION_ID, "startup", terminal(), lastAnswerAt + 1)).toBeUndefined();
      expect(
        sessionStartCardSlotForRequest(SESSION_ID, "startup", terminal(), askedAt + SESSION_START_CARD_SLOT_MAX_AGE_MS),
      ).toBeUndefined();
      // A request from a clock ahead of the hook's.
      expect(sessionStartCardSlotForRequest(SESSION_ID, "startup", terminal(), askedAt - 1)).toBeUndefined();
    });

    it("answers a request only at the start of the process, on the terminal, inside the plugin data folder", () => {
      cardAsks(SESSION_ID, askedAt);
      expect(sessionStartCardSlotForRequest(SESSION_ID, "startup", terminal(), answeredAt)).toBeDefined();

      // session.start does not come with a /clear or a compaction, so no card looks for their banner.
      for (const source of ["clear", "compact", "resume", undefined]) {
        expect([source, sessionStartCardSlotForRequest(SESSION_ID, source, terminal(), answeredAt)]).toEqual([
          source,
          undefined,
        ]);
      }
      for (const entrypoint of ["sdk-cli", "claude-desktop", undefined]) {
        const environment = { ...terminal(), CLAUDE_CODE_ENTRYPOINT: entrypoint };
        expect([entrypoint, sessionStartCardSlotForRequest(SESSION_ID, "startup", environment, answeredAt)]).toEqual([
          entrypoint,
          undefined,
        ]);
      }
      for (const dataDirectory of [undefined, "", path.relative(process.cwd(), pluginDataDirectory)]) {
        const environment = { ...terminal(), CLAUDE_PLUGIN_DATA: dataDirectory };
        expect([dataDirectory, sessionStartCardSlotForRequest(SESSION_ID, "startup", environment, answeredAt)]).toEqual(
          [dataDirectory, undefined],
        );
      }
      for (const sessionId of [undefined, "", "../another-session"]) {
        expect([sessionId, sessionStartCardSlotForRequest(sessionId, "startup", terminal(), answeredAt)]).toEqual([
          sessionId,
          undefined,
        ]);
      }
    });
  });

  /**
   * The order measured on a Team account (#6314, 8 starts on Claude Code
   * 2.1.329): the card writes its request while the context hook runs, and in 3
   * of the 8 the hook listed the slot folder first.
   */

  describe("awaitSessionStartCardSlotForRequest", () => {
    let pluginDataDirectory: string;
    let slotFolder: string;
    /** The hook's first listing of the slot folder. Close to the real clock, which dates the files the prune reads. */
    let hookListsAt: number;
    const terminal = () => ({
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_PLUGIN_DATA: pluginDataDirectory,
    });
    const cardAsks = (sessionId: string, atEpochMs: number) => {
      mkdirSync(slotFolder, { recursive: true });
      const requestFile = sessionStartCardRequestPath(pluginDataDirectory, sessionId, atEpochMs);
      writeFileSync(requestFile, "");
      return requestFile;
    };
    /**
     * The hook's clock, in a test's hands: each sleep moves it on. The request
     * of `sessionId` is written at `requestWrittenAt`, where the card's
     * `$.fs.write` lands it, under the clock the card read before (`askedAt`).
     * With null no request is written.
     */
    const clockWhereTheCardWritesAt = (
      requestWrittenAt: number | null,
      sessionId: string = SESSION_ID,
      askedAt: number = hookListsAt,
    ) => {
      const clock = {
        nowEpochMs: hookListsAt,
        sleeps: [] as number[],
        now: () => clock.nowEpochMs,
        sleep: async (ms: number) => {
          clock.sleeps.push(ms);
          // A wait with no end fails here and not at the test's timeout.
          if (clock.sleeps.length > 1000) throw new Error("the hook waits without end");
          const sleptUntil = clock.nowEpochMs + ms;
          if (requestWrittenAt !== null && clock.nowEpochMs < requestWrittenAt && requestWrittenAt <= sleptUntil)
            cardAsks(sessionId, askedAt);
          clock.nowEpochMs = sleptUntil;
        },
      };
      return clock;
    };

    beforeEach(() => {
      pluginDataDirectory = mkdtempSync(path.join(tmpdir(), "session-start-card-await-"));
      slotFolder = path.join(pluginDataDirectory, SESSION_START_CARD_FOLDER);
      hookListsAt = Date.now();
    });
    afterEach(() => {
      rmSync(pluginDataDirectory, { recursive: true, force: true });
    });

    it("waits for a request the card writes after the hook has listed the folder, and the card still gets its slot", async () => {
      // The three late requests measured: 5, 21 and 86 ms after the hook had finished.
      for (const [index, requestIsLateByMs] of [5, 21, 86].entries()) {
        const sessionId = `${SESSION_ID}-${index}`;
        // An earlier session's request: a card has asked from this plugin data folder before.
        cardAsks("an-earlier-session", hookListsAt - 60_000);
        // The card reads its clock, and its write lands after the hook's first listing.
        const askedAt = hookListsAt - 30;
        const clock = clockWhereTheCardWritesAt(hookListsAt + requestIsLateByMs, sessionId, askedAt);
        // The control: at the hook's first listing there is no request of this session, as measured.
        expect(sessionStartCardSlotForRequest(sessionId, "startup", terminal(), hookListsAt)).toBeUndefined();

        const slotFile = await awaitSessionStartCardSlotForRequest(sessionId, "startup", terminal(), clock);

        // A poll, not one sleep: the request is answered at the first listing after it is written.
        const answeredAt =
          hookListsAt +
          Math.ceil(requestIsLateByMs / SESSION_START_CARD_REQUEST_HOOK_POLL_EVERY_MS) *
            SESSION_START_CARD_REQUEST_HOOK_POLL_EVERY_MS;
        expect(new Set(clock.sleeps)).toEqual(new Set([SESSION_START_CARD_REQUEST_HOOK_POLL_EVERY_MS]));
        expect([requestIsLateByMs, clock.nowEpochMs]).toEqual([requestIsLateByMs, answeredAt]);
        expect(slotFile).toBe(sessionStartCardSlotPath(pluginDataDirectory, sessionId, answeredAt));

        // The card's look, 200 ms after it asked or later, finds the slot the hook then writes.
        expect(writeSessionStartCardSlot(slotFile!, sessionId, "banner", pluginDataDirectory, answeredAt)).toBe(true);
        expect(newestSessionStartCardSlotSince(readdirSync(slotFolder), sessionId, askedAt)).toEqual({
          fileName: `${sessionId}.${answeredAt}.json`,
          clockEpochMs: answeredAt,
        });
      }
    });

    it("answers a request that is there at the first listing without any wait", async () => {
      cardAsks(SESSION_ID, hookListsAt - 30);
      const clock = clockWhereTheCardWritesAt(null);
      expect(await awaitSessionStartCardSlotForRequest(SESSION_ID, "startup", terminal(), clock)).toBe(
        sessionStartCardSlotPath(pluginDataDirectory, SESSION_ID, hookListsAt),
      );
      expect(clock.sleeps).toEqual([]);
    });

    it("does not wait where no card has ever asked: no slot folder, or a folder without a request", async () => {
      // No slot folder: Claude Code without the card, or claude-mem's first start.
      let clock = clockWhereTheCardWritesAt(hookListsAt + 5);
      expect(await awaitSessionStartCardSlotForRequest(SESSION_ID, "startup", terminal(), clock)).toBeUndefined();
      expect(clock.sleeps).toEqual([]);

      // Slots, and a file that is no request: an account whose card names its file in the event leaves these.
      mkdirSync(slotFolder, { recursive: true });
      writeFileSync(
        sessionStartCardSlotPath(pluginDataDirectory, "an-earlier-session", hookListsAt - 60_000),
        '{"text":"banner"}',
      );
      writeFileSync(path.join(slotFolder, "notes.request.txt"), "");
      clock = clockWhereTheCardWritesAt(hookListsAt + 5);
      expect(await awaitSessionStartCardSlotForRequest(SESSION_ID, "startup", terminal(), clock)).toBeUndefined();
      expect(clock.sleeps).toEqual([]);
    });

    it("does not wait for a start no card asks at, even where a card has asked before", async () => {
      cardAsks("an-earlier-session", hookListsAt - 60_000);
      const waitsFor = async (
        sessionId: string | undefined,
        source: string | undefined,
        environment: Record<string, string | undefined>,
      ) => {
        const clock = clockWhereTheCardWritesAt(null);
        expect(await awaitSessionStartCardSlotForRequest(sessionId, source, environment, clock)).toBeUndefined();
        return clock.sleeps.length;
      };
      // The control: a startup on the terminal waits the whole wait here.
      expect(await waitsFor(SESSION_ID, "startup", terminal())).toBeGreaterThan(0);

      // session.start does not come with a /clear or a compaction.
      for (const source of ["clear", "compact", "resume", undefined]) {
        expect([source, await waitsFor(SESSION_ID, source, terminal())]).toEqual([source, 0]);
      }
      // The Claude app, VS Code and a `-p` run: the card draws on the terminal's own screen only.
      for (const entrypoint of ["sdk-cli", "claude-desktop", "claude-vscode", undefined]) {
        expect([
          entrypoint,
          await waitsFor(SESSION_ID, "startup", {
            ...terminal(),
            CLAUDE_CODE_ENTRYPOINT: entrypoint,
          }),
        ]).toEqual([entrypoint, 0]);
      }
      for (const dataDirectory of [undefined, ""]) {
        expect([
          dataDirectory,
          await waitsFor(SESSION_ID, "startup", {
            ...terminal(),
            CLAUDE_PLUGIN_DATA: dataDirectory,
          }),
        ]).toEqual([dataDirectory, 0]);
      }
      for (const sessionId of [undefined, "", "../another-session"]) {
        expect([sessionId, await waitsFor(sessionId, "startup", terminal())]).toEqual([sessionId, 0]);
      }
      // A request of this session that has run out: the card has stopped looking, and writes no second one.
      cardAsks(SESSION_ID, hookListsAt - SESSION_START_CARD_REQUEST_WAIT_MS);
      expect(await waitsFor(SESSION_ID, "startup", terminal())).toBe(0);
    });

    it("waits no longer than its limit, and then names nothing, so the whole banner stays the hook message", async () => {
      cardAsks("an-earlier-session", hookListsAt - 60_000);
      // The card's request lands one poll after the limit.
      const clock = clockWhereTheCardWritesAt(
        hookListsAt + SESSION_START_CARD_REQUEST_HOOK_WAIT_MS + SESSION_START_CARD_REQUEST_HOOK_POLL_EVERY_MS,
      );

      expect(await awaitSessionStartCardSlotForRequest(SESSION_ID, "startup", terminal(), clock)).toBeUndefined();
      expect(clock.nowEpochMs - hookListsAt).toBe(SESSION_START_CARD_REQUEST_HOOK_WAIT_MS);
      expect(clock.sleeps).toHaveLength(
        SESSION_START_CARD_REQUEST_HOOK_WAIT_MS / SESSION_START_CARD_REQUEST_HOOK_POLL_EVERY_MS,
      );

      // The control: a request written at the limit's last poll is still answered.
      const lastPollClock = clockWhereTheCardWritesAt(hookListsAt + SESSION_START_CARD_REQUEST_HOOK_WAIT_MS);
      expect(await awaitSessionStartCardSlotForRequest(SESSION_ID, "startup", terminal(), lastPollClock)).toBeDefined();
    });

    it("ends its wait by its clock and by the count of its sleeps, whichever comes first", async () => {
      cardAsks("an-earlier-session", hookListsAt - 60_000);
      const wholeWait = SESSION_START_CARD_REQUEST_HOOK_WAIT_MS / SESSION_START_CARD_REQUEST_HOOK_POLL_EVERY_MS;
      const sleepsWhereEachSleepMovesTheClockBy = async (clockMovesByMs: number) => {
        const clock = clockWhereTheCardWritesAt(null);
        const countsTheSleep = clock.sleep;
        clock.sleep = async () => {
          await countsTheSleep(clockMovesByMs);
        };
        expect(await awaitSessionStartCardSlotForRequest(SESSION_ID, "startup", terminal(), clock)).toBeUndefined();
        return clock.sleeps.length;
      };
      // A busy machine, where a sleep of 10 ms takes 25: the clock ends the wait at its limit.
      expect(await sleepsWhereEachSleepMovesTheClockBy(25)).toBe(SESSION_START_CARD_REQUEST_HOOK_WAIT_MS / 25);
      // A clock that stands still, and one that is set back: the count of sleeps ends the wait.
      expect(await sleepsWhereEachSleepMovesTheClockBy(0)).toBe(wholeWait);
      expect(await sleepsWhereEachSleepMovesTheClockBy(-1000)).toBe(wholeWait);
    });

    it("stops waiting on a host whose card no longer asks: a wait that runs out deletes requests older than an hour", async () => {
      const waits = async () => {
        const clock = clockWhereTheCardWritesAt(null);
        expect(await awaitSessionStartCardSlotForRequest(SESSION_ID, "startup", terminal(), clock)).toBeUndefined();
        return clock.sleeps.length;
      };
      const wholeWait = SESSION_START_CARD_REQUEST_HOOK_WAIT_MS / SESSION_START_CARD_REQUEST_HOOK_POLL_EVERY_MS;
      // A request left by a Claude Code that had the card, 59 minutes ago: kept, so the next start waits again.
      const leftRequest = cardAsks("an-earlier-session", hookListsAt - 59 * 60_000);
      const youngEnough = (hookListsAt - 59 * 60_000) / 1000;
      utimesSync(leftRequest, youngEnough, youngEnough);
      expect(await waits()).toBe(wholeWait);
      expect(existsSync(leftRequest)).toBe(true);
      expect(await waits()).toBe(wholeWait);

      // The same request, now older than an hour: the wait that runs out deletes it, and the start after it does not wait.
      const tooOld = (hookListsAt - SESSION_START_CARD_SLOT_MAX_AGE_MS - 60_000) / 1000;
      utimesSync(leftRequest, tooOld, tooOld);
      expect(await waits()).toBe(wholeWait);
      expect(existsSync(leftRequest)).toBe(false);
      expect(await waits()).toBe(0);
    });
  });
});

describe("stdin-reader-utf8.test.ts", () => {
  async function readSplitPrompt(prompt: string, split: number): Promise<unknown> {
    const root = mkdtempSync(join(tmpdir(), "claude-mem-stdin-utf8-"));
    const modulePath = join(import.meta.dir, "../../src/cli/stdin-reader.ts");
    const source = `import { readJsonFromStdin } from ${JSON.stringify(modulePath)};
    const input = readJsonFromStdin({ safetyTimeoutMs: 1000 });
    process.stdin.once('data', () => console.log('FRAGMENT'));
    console.log('READY');
    console.log(JSON.stringify(await input));`;
    const payload = Buffer.from(JSON.stringify({ prompt }));
    const offset = payload.indexOf(Buffer.from(prompt)) + split;
    try {
      return await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", source], {
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: root,
            CLAUDE_CONFIG_DIR: root,
            CLAUDE_MEM_TELEMETRY: "0",
            DO_NOT_TRACK: "1",
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let output = "";
        let stderr = "";
        let sent = false;
        let ended = false;
        const deadline = setTimeout(() => {
          child.kill();
          reject(new Error("Child reader timed out"));
        }, 3000);
        child.stdout.on("data", (chunk) => {
          output += chunk;
          if (!sent && output.includes("READY\n")) {
            sent = true;
            child.stdin.write(payload.subarray(0, offset));
          }
          // Wait until the actual reader has received the first fragment. A
          // time delay alone allows both writes to coalesce in a busy child.
          if (!ended && output.includes("FRAGMENT\n")) {
            ended = true;
            child.stdin.end(payload.subarray(offset));
          }
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", (error) => {
          clearTimeout(deadline);
          reject(error);
        });
        child.on("close", (code) => {
          clearTimeout(deadline);

          try {
            expect({ code, stderr }).toMatchObject({ code: 0 });
            resolve(JSON.parse(output.trim().split("\n").at(-1)!));
          } catch (error) {
            reject(error);
          }
        });
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  describe("hook stdin UTF-8 byte boundaries", () => {
    it("preserves an emoji split inside its UTF-8 code point", async () => {
      expect(await readSplitPrompt("😀 hello", 2)).toEqual({
        prompt: "😀 hello",
      });
    });
  });
});

describe("stdin-reader.test.ts", () => {
  afterEach(() => {
    restoreStdin();
  });

  describe("readJsonFromStdin — onEnd contract (#2089)", () => {
    it("accepts an injected open stream with fragmented UTF-8 without removing other listeners", async () => {
      const input = new PassThrough();
      const owner = () => {};
      input.on("data", owner);
      try {
        const pending = readJsonFromStdin({
          stdin: input,
          safetyTimeoutMs: 1000,
        });
        const data = Buffer.from('{"text":"Grüße 🙂"}');
        input.write(data.subarray(0, data.length - 4));
        input.write(data.subarray(data.length - 4));
        expect(await pending).toEqual({ text: "Grüße 🙂" });
        expect(input.listeners("data")).toContain(owner);
      } finally {
        input.destroy();
      }
    });

    it("resolves with parsed JSON when stdin yields a complete object", async () => {
      installFakeStdin('{"hello":"world"}');
      const result = await readJsonFromStdin();
      expect(result).toEqual({ hello: "world" });
    });

    it("resolves with undefined when stdin closes empty", async () => {
      installFakeStdin("");
      const result = await readJsonFromStdin();
      expect(result).toBeUndefined();
    });

    it("rejects when stdin closes with non-empty but unparseable bytes", async () => {
      installFakeStdin('{"truncated":');
      await expect(readJsonFromStdin()).rejects.toThrow(/Malformed JSON at stdin EOF/);
    });

    it("rejects when stdin closes with junk that is clearly not JSON", async () => {
      installFakeStdin("not json at all");
      await expect(readJsonFromStdin()).rejects.toThrow(/Malformed JSON at stdin EOF/);
    });
  });
});

describe("upload-spool-entrypoint.test.ts", () => {
  // The remote hook spool is uploaded by a detached `<script> upload-spool` child.

  // Only worker-service.cjs handles `upload-spool`; when a hook runs from the

  // hook-only bundle (hook-service.cjs) the child must use the worker bundle

  // sitting next to it, from the same running plugin root, rather than whichever

  // installed root has the highest version. Sandboxes live in the project-local

  // .scratch directory, never the system temp directory.

  const SCRATCH = join(import.meta.dir, "../../.scratch");

  const sandboxes: string[] = [];

  function pluginScripts(files: string[]): string {
    mkdirSync(SCRATCH, { recursive: true });
    const sandbox = mkdtempSync(join(SCRATCH, "upload-spool-entrypoint-"));
    sandboxes.push(sandbox);
    const scripts = join(sandbox, "scripts");
    mkdirSync(scripts);
    for (const file of files) writeFileSync(join(scripts, file), "");
    return scripts;
  }

  afterEach(() => {
    for (const sandbox of sandboxes.splice(0)) rmSync(sandbox, { recursive: true, force: true });
  });

  describe("uploadSpoolEntrypoint", () => {
    it("uses the running worker-service.cjs itself", () => {
      const scripts = pluginScripts(["worker-service.cjs", "hook-service.cjs"]);
      expect(uploadSpoolEntrypoint(join(scripts, "worker-service.cjs"))).toBe(join(scripts, "worker-service.cjs"));
    });

    it("maps the running hook-service.cjs to its sibling worker-service.cjs", () => {
      const scripts = pluginScripts(["worker-service.cjs", "hook-service.cjs"]);
      expect(uploadSpoolEntrypoint(join(scripts, "hook-service.cjs"))).toBe(join(scripts, "worker-service.cjs"));
    });

    it("never returns hook-service.cjs, which has no upload-spool command", () => {
      const scripts = pluginScripts(["hook-service.cjs"]);
      expect(uploadSpoolEntrypoint(join(scripts, "hook-service.cjs"))).not.toBe(join(scripts, "hook-service.cjs"));
    });
  });
});

describe("worker-outage.test.ts", () => {
  /**
   * plan-17 step 2: a worker outage never blocks the user. The fail-loud counter
   * only ever produces a message, and the user sees it once per session through
   * a synchronous hook's systemMessage.
   *
   * Every case runs in a fresh bun process with its own CLAUDE_MEM_DATA_DIR. An
   * in-process test would reuse the DATA_DIR that paths.ts resolved when an
   * earlier test file imported it, and would then read and delete the real
   * ~/.claude-mem failure state. Asserting the child's real exit code is also the
   * only way to prove nothing calls process.exit(2).
   */

  const REPO_ROOT = join(import.meta.dir, "..", "..");

  const WORKER_UTILS_URL = pathToFileURL(join(REPO_ROOT, "src", "shared", "worker-utils.ts")).href;

  const sandboxDirs: string[] = [];

  interface OutageScriptResult {
    exitCode: number | null;
    stderr: string;
    output: any;
  }

  /**
   * Run `body` in a fresh bun process with worker-utils imported as `w`. The body
   * stores what it wants to assert in `out`, which comes back parsed as JSON.
   */

  function runOutageScript(body: string, threshold = 3): OutageScriptResult & { dataDir: string } {
    const dataDir = mkdtempSync(join(tmpdir(), "claude-mem-worker-outage-"));
    sandboxDirs.push(dataDir);
    const source = `
    const w = await import(${JSON.stringify(WORKER_UTILS_URL)});
    const out = {};
    ${body}
    process.stdout.write('OUT=' + JSON.stringify(out));
  `;
    const child = Bun.spawnSync([process.execPath, "-e", source], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        CLAUDE_MEM_DATA_DIR: dataDir,
        CLAUDE_CONFIG_DIR: dataDir,
        CLAUDE_MEM_HOOK_FAIL_LOUD_THRESHOLD: String(threshold),
        // The threshold trip sends hook_failed telemetry; keep it off the network.
        CLAUDE_MEM_TELEMETRY: "0",
      },
    });
    const stdout = new TextDecoder().decode(child.stdout);
    const match = /OUT=(.*)$/s.exec(stdout);
    return {
      dataDir,
      exitCode: child.exitCode,
      stderr: new TextDecoder().decode(child.stderr),
      output: match ? JSON.parse(match[1]) : null,
    };
  }

  afterEach(() => {
    for (const dir of sandboxDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("worker outage never blocks the hook", () => {
    // Adapted from the fail-open tests in #3225 (remten341) and #3269.
    it("keeps counting past the threshold, exits 0, and writes one diagnostic per outage", () => {
      const result = runOutageScript(`
      out.counts = [];
      for (let i = 0; i < 5; i++) out.counts.push(await w.recordWorkerUnreachable());
    `);

      // Before plan-17 the call that reached the threshold ran emitBlockingError,
      // and the process exited 2 here, which blocked the user's prompt.
      expect(result.exitCode).toBe(0);
      expect(result.output.counts).toEqual([1, 2, 3, 4, 5]);
      expect(result.stderr.match(/claude-mem worker unreachable/g)?.length).toBe(1);
      expect(result.stderr).toContain("claude-mem worker unreachable for 3 consecutive hooks");
      expect(result.stderr).toContain("your prompts are not blocked");

      const state = JSON.parse(readFileSync(join(result.dataDir, "state", "hook-failures.json"), "utf-8"));
      expect(state).toMatchObject({
        consecutiveFailures: 5,
        thresholdTripped: true,
      });
    });

    it.each([429, 503])("clears a prior unreachable streak when the API answers %i", (status) => {
      const result = runOutageScript(`
      for (let i = 0; i < 3; i++) await w.recordWorkerUnreachable();
      out.priorNotice = await w.consumeWorkerOutageNotice('session-a');
      globalThis.fetch = async (url) => String(url).endsWith('/api/ready')
        ? new Response('event: phase\\ndata: {"phase":"ready"}\\n\\n', {
          headers: { 'content-type': 'text/event-stream' },
        })
        : new Response('temporarily unavailable', { status: ${status} });
      const response = await w.executeWithWorkerFallback('/api/test', 'POST', {}, {
        workerStartupTimeoutMs: 1000, timeoutMs: 1000,
      });
      out.fallback = w.isWorkerFallback(response);
      out.reason = response.reason;
      out.notice = await w.consumeWorkerOutageNotice('session-b');
      out.nextCount = await w.recordWorkerUnreachable();
    `);

      expect(result.exitCode).toBe(0);
      expect(result.output.priorNotice).toContain("3 consecutive hooks");
      expect(result.output.fallback).toBe(true);
      expect(result.output.reason).toBe(`worker_api_${status}`);
      expect(result.output.notice).toBeNull();
      expect(result.output.nextCount).toBe(1);
    });
  });

  describe("consumeWorkerOutageNotice", () => {
    it("stays silent until the fail-loud latch trips", () => {
      const result = runOutageScript(`
      await w.recordWorkerUnreachable();
      await w.recordWorkerUnreachable();
      out.notice = await w.consumeWorkerOutageNotice('session-a');
    `);

      expect(result.exitCode).toBe(0);
      expect(result.output.notice).toBeNull();
    });

    it("shows the notice once per session per outage", () => {
      const result = runOutageScript(`
      for (let i = 0; i < 3; i++) await w.recordWorkerUnreachable();
      out.first = await w.consumeWorkerOutageNotice('session-a');
      out.repeat = await w.consumeWorkerOutageNotice('session-a');
      out.otherSession = await w.consumeWorkerOutageNotice('session-b');
      out.otherSessionRepeat = await w.consumeWorkerOutageNotice('session-b');
      out.firstSessionAgain = await w.consumeWorkerOutageNotice('session-a');
      out.noSession = await w.consumeWorkerOutageNotice(undefined);
    `);

      expect(result.exitCode).toBe(0);
      expect(result.output.first).toContain("claude-mem worker unreachable for 3 consecutive hooks");
      expect(result.output.first).toContain("your prompts are not blocked");
      expect(result.output.first).toContain("npx claude-mem restart");
      expect(result.output.repeat).toBeNull();
      expect(result.output.otherSession).toContain("claude-mem worker unreachable");
      expect(result.output.otherSessionRepeat).toBeNull();
      // Two sessions taking turns must not re-show it to each other.
      expect(result.output.firstSessionAgain).toBeNull();
      expect(result.output.noSession).toBeNull();
    });

    it("notifies the same session again for the next outage after the worker recovers", () => {
      const result = runOutageScript(`
      for (let i = 0; i < 3; i++) await w.recordWorkerUnreachable();
      out.firstOutage = await w.consumeWorkerOutageNotice('session-a');
      await w.__resetWorkerFailureCounterForTesting();
      out.afterRecovery = await w.consumeWorkerOutageNotice('session-a');
      for (let i = 0; i < 3; i++) await w.recordWorkerUnreachable();
      out.secondOutage = await w.consumeWorkerOutageNotice('session-a');
    `);

      expect(result.exitCode).toBe(0);
      expect(result.output.firstOutage).toContain("claude-mem worker unreachable");
      expect(result.output.afterRecovery).toBeNull();
      expect(result.output.secondOutage).toContain("claude-mem worker unreachable");
    });
  });
});

describe("worker-service-unknown-command.test.ts", () => {
  /**
   * The PATH launcher forwards every argument except `--version` to the real
   * worker-service entry point, so `claude-mem --help` or a typo must not boot a
   * foreground daemon (#5490). A process that is still running when the timeout
   * kills it is the daemon (which exits 0 on SIGTERM, so the timeout is checked).
   */

  const root = join(import.meta.dir, "..", "..");

  const workerServiceEntry = join(root, "src/services/worker-service.ts");

  const RUN_TIMEOUT_MS = 20_000;

  let sandbox: string;

  let dataDirectory: string;

  let closedLocalPort: number;

  async function reserveClosedPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no bound port");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return address.port;
  }

  function runWorkerService(args: string[]) {
    const child = Bun.spawnSync([process.execPath, workerServiceEntry, ...args], {
      cwd: root,
      env: {
        ...(process.env as Record<string, string>),
        HOME: sandbox,
        CLAUDE_CONFIG_DIR: join(sandbox, ".claude"),
        CLAUDE_MEM_DATA_DIR: dataDirectory,
        CLAUDE_MEM_WORKER_HOST: "127.0.0.1",
        CLAUDE_MEM_WORKER_PORT: String(closedLocalPort),
        CLAUDE_MEM_TELEMETRY: "0",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: RUN_TIMEOUT_MS,
    });
    return {
      exitCode: child.exitCode,
      timedOut: child.exitedDueToTimeout === true,
      stderr: child.stderr.toString(),
    };
  }

  beforeEach(async () => {
    sandbox = mkdtempSync(join(tmpdir(), "claude-mem-unknown-command-"));
    dataDirectory = join(sandbox, ".claude-mem");
    mkdirSync(dataDirectory, { recursive: true });
    closedLocalPort = await reserveClosedPort();
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  describe("worker-service command dispatch (#5490)", () => {
    for (const helpFlag of ["--help"]) {
      it(
        `${helpFlag} prints usage and exits 0 without starting a worker`,
        () => {
          const result = runWorkerService([helpFlag]);

          expect(result.timedOut).toBe(false);
          expect(result.exitCode).toBe(0);
          expect(result.stderr).toContain("Usage: worker-service <command>");
          expect(existsSync(join(dataDirectory, "worker.pid"))).toBe(false);
        },
        RUN_TIMEOUT_MS + 10_000,
      );
    }

    it(
      "an unknown command prints usage and exits non-zero without starting a worker",
      () => {
        const result = runWorkerService(["stauts"]);

        expect(result.timedOut).toBe(false);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("Unknown command: stauts");
        expect(result.stderr).toContain("Usage: worker-service <command>");
        expect(existsSync(join(dataDirectory, "worker.pid"))).toBe(false);
      },
      RUN_TIMEOUT_MS + 10_000,
    );
  });
});

describe("worker-url-lifecycle.test.ts", () => {
  /**
   * CLAUDE_MEM_WORKER_URL end to end: the real worker-service entry point, a fake
   * worker at the URL, and a closed port at CLAUDE_MEM_WORKER_HOST:PORT, so a
   * command that ignores the URL or starts a local worker fails.
   */

  const root = join(import.meta.dir, "..", "..");

  const workerServiceEntry = join(root, "src/services/worker-service.ts");

  let dataDirectory: string;

  let closedLocalPort: number;

  let fakeWorker: ReturnType<typeof Bun.serve>;

  let fakeWorkerUrl: string;

  let fakeWorkerRequests: string[];

  async function reserveClosedPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no bound port");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return address.port;
  }

  function clientEnvironment(workerUrl: string, autostart?: string): Record<string, string> {
    const { CLAUDE_MEM_WORKER_AUTOSTART: _ignored, ...inherited } = process.env;
    return {
      ...(inherited as Record<string, string>),
      CLAUDE_MEM_DATA_DIR: dataDirectory,
      CLAUDE_MEM_WORKER_HOST: "127.0.0.1",
      CLAUDE_MEM_WORKER_PORT: String(closedLocalPort),
      CLAUDE_MEM_WORKER_URL: workerUrl,
      CLAUDE_MEM_RUNTIME: "worker",
      CLAUDE_MEM_TELEMETRY: "0",
      ...(autostart === undefined ? {} : { CLAUDE_MEM_WORKER_AUTOSTART: autostart }),
    };
  }

  async function runWorkerService(args: string[], environment: Record<string, string>, stdin = "") {
    const child = Bun.spawn([process.execPath, workerServiceEntry, ...args], {
      cwd: root,
      env: environment,
      stdin: new Blob([stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, exitCode };
  }

  async function localPortIsClosed(): Promise<boolean> {
    const response = await fetch(`http://127.0.0.1:${closedLocalPort}/api/health`).catch(() => null);
    return response === null;
  }

  function expectNoLocalWorkerLaunched(): void {
    expect(existsSync(join(dataDirectory, "worker.pid"))).toBe(false);
  }

  beforeEach(async () => {
    dataDirectory = mkdtempSync(join(tmpdir(), "claude-mem-worker-url-"));
    closedLocalPort = await reserveClosedPort();
    fakeWorkerRequests = [];
    fakeWorker = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const { pathname } = new URL(request.url);
        fakeWorkerRequests.push(`${request.method} ${pathname}`);
        return Response.json({
          status: "ok",
          pid: 4242,
          version: "remote-test",
          uptime: 1,
        });
      },
    });
    fakeWorkerUrl = `http://127.0.0.1:${fakeWorker.port}`;
  });

  afterEach(async () => {
    fakeWorker.stop(true);
    // Only reached by a regression: stop the local worker it launched.
    const pidFile = join(dataDirectory, "worker.pid");
    if (existsSync(pidFile)) {
      try {
        process.kill(JSON.parse(readFileSync(pidFile, "utf8")).pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    rmSync(dataDirectory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  describe("start with CLAUDE_MEM_WORKER_URL", () => {
    for (const autostart of [undefined, "false", "true"]) {
      it(`reports the worker at the URL and launches nothing (autostart ${autostart ?? "unset"})`, async () => {
        const { stdout } = await runWorkerService(["start"], clientEnvironment(fakeWorkerUrl, autostart));
        expect(JSON.parse(stdout.trim().split("\n").pop()!).status).toBe("ready");
        expect(fakeWorkerRequests).toContain("GET /api/health");
        expect(fakeWorkerRequests).toContain("GET /api/readiness");
        expect(await localPortIsClosed()).toBe(true);
        expectNoLocalWorkerLaunched();
      }, 30_000);
    }

    it("reports an error naming the URL when nothing answers there, and launches nothing", async () => {
      const silentUrl = `http://127.0.0.1:${await reserveClosedPort()}`;
      const { stdout } = await runWorkerService(["start"], clientEnvironment(silentUrl));
      const status = JSON.parse(stdout.trim().split("\n").pop()!);
      expect(status.status).toBe("error");
      expect(status.message).toContain(silentUrl);
      expect(await localPortIsClosed()).toBe(true);
      expectNoLocalWorkerLaunched();
    }, 30_000);

    it("fails with the validation message on an invalid URL, and launches nothing", async () => {
      const { stdout } = await runWorkerService(["start"], clientEnvironment("http://worker.example:37777"));
      const status = JSON.parse(stdout.trim().split("\n").pop()!);
      expect(status.status).toBe("error");
      expect(status.message).toContain("must use https");
      expect(await localPortIsClosed()).toBe(true);
      expectNoLocalWorkerLaunched();
    }, 30_000);
  });

  describe("other lifecycle commands with CLAUDE_MEM_WORKER_URL", () => {
    it("stop never asks the worker at the URL to shut down", async () => {
      const { exitCode } = await runWorkerService(["stop"], clientEnvironment(fakeWorkerUrl));
      expect(exitCode).toBe(0);
      expect(fakeWorkerRequests.filter((request) => request.includes("/api/admin/"))).toEqual([]);
    }, 30_000);

    it("restart refuses, leaves the worker at the URL alone, and launches nothing", async () => {
      const { exitCode, stderr } = await runWorkerService(["restart"], clientEnvironment(fakeWorkerUrl));
      expect(exitCode).toBe(1);
      expect(stderr).toContain(fakeWorkerUrl);
      expect(fakeWorkerRequests).toEqual([]);
      expect(await localPortIsClosed()).toBe(true);
      expectNoLocalWorkerLaunched();
    }, 30_000);

    it("status reads the worker at the URL", async () => {
      const { stdout } = await runWorkerService(["status"], clientEnvironment(fakeWorkerUrl));
      expect(stdout).toContain("Worker is running");
      expect(stdout).toContain(`URL: ${fakeWorkerUrl}`);
      expect(fakeWorkerRequests).toContain("GET /api/health");
    }, 30_000);

    it("status says the URL is unreachable when nothing answers there", async () => {
      const silentUrl = `http://127.0.0.1:${await reserveClosedPort()}`;
      const { stdout } = await runWorkerService(["status"], clientEnvironment(silentUrl));
      expect(stdout).toContain(`Worker is not reachable at ${silentUrl}`);
    }, 30_000);

    it("status exits nonzero with the validation message on an invalid URL", async () => {
      const { exitCode, stderr } = await runWorkerService(["status"], clientEnvironment("ftp://worker.example"));
      expect(exitCode).toBe(1);
      expect(stderr).toContain("must use http or https");
    }, 30_000);
  });

  describe("a hook with an invalid CLAUDE_MEM_WORKER_URL", () => {
    it("prints the validation message, exits 0, and launches nothing", async () => {
      const hookInput = JSON.stringify({
        session_id: "worker-url-invalid",
        cwd: root,
        hook_event_name: "UserPromptSubmit",
        prompt: "hello",
      });
      const { exitCode, stderr } = await runWorkerService(
        ["hook", "claude-code", "session-init"],
        clientEnvironment("http://worker.example:37777"),
        hookInput,
      );
      expect(exitCode).toBe(0);
      expect(stderr).toContain(
        "claude-mem: hook error, continuing without memory: CLAUDE_MEM_WORKER_URL must use https",
      );
      expect(await localPortIsClosed()).toBe(true);
      expectNoLocalWorkerLaunched();
    }, 30_000);
  });

  describe("the plain HTTP warning on remote upload", () => {
    async function warningsFromUpload(host: string, workerUrl: string, transport: string): Promise<string[]> {
      const source = `
      const { spyOn } = await import('bun:test');
      const { logger } = await import(${JSON.stringify(pathToFileURL(join(root, "src/utils/logger.ts")).href)});
      const warn = spyOn(logger, 'warn');
      const { uploadRemoteHookSpool } = await import(${JSON.stringify(pathToFileURL(join(root, "src/cli/spool-hook-event.ts")).href)});
      await uploadRemoteHookSpool();
      console.log(JSON.stringify(warn.mock.calls.map(call => call[1])));
    `;
      const child = Bun.spawn([process.execPath, "-e", source], {
        cwd: root,
        env: {
          ...clientEnvironment(workerUrl, "false"),
          CLAUDE_MEM_WORKER_HOST: host,
          CLAUDE_MEM_HOOK_SPOOL_TRANSPORT: transport,
          CLAUDE_MEM_WORKER_INGEST_TOKEN: "test-ingest-token",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (exitCode !== 0) throw new Error(`upload exited ${exitCode}: ${stderr}`);
      return JSON.parse(stdout.trim().split("\n").pop()!);
    }

    const plainHttpWarning = expect.stringContaining("over plain HTTP");

    it("fires for a non-loopback host with no URL", async () => {
      expect(await warningsFromUpload("worker.internal", "", "auto")).toContainEqual(plainHttpWarning);
    }, 30_000);

    it("stays quiet when a URL is set", async () => {
      expect(await warningsFromUpload("worker.internal", "https://worker.example", "auto")).not.toContainEqual(
        plainHttpWarning,
      );
    }, 30_000);

    it("stays quiet for a loopback port forward over HTTP", async () => {
      expect(await warningsFromUpload("127.0.0.1", "", "http")).not.toContainEqual(plainHttpWarning);
    }, 30_000);
  });
});
