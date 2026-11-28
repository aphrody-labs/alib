// Merged from 5 test files (fts-maintenance.test.ts, worktree-adoption-errors.test.ts, worktree-adoption-event-loop.test.ts, worktree-adoption-inventory-failure.test.ts, worktree-adoption-sweep.test.ts); each keeps its own describe block.
import { afterEach, beforeEach, describe, expect, it, afterAll, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, chmodSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import path, { join } from "node:path";
import { tmpdir } from "node:os";
import {
  reclaimFtsBloatInBoundedSteps,
  scheduleOneTimeFtsBloatReclaim,
} from "#/services/infrastructure/FtsMaintenance.js";
import {
  formatAdoptionErrors,
  adoptMergedWorktreesForAllKnownRepos,
} from "#/services/infrastructure/WorktreeAdoption.js";
import { spawnSync, execFileSync } from "node:child_process";
import { SessionStore } from "#/services/sqlite/SessionStore.js";

describe("fts-maintenance.test.ts", () => {
  const RECLAIM_MARKER_FILENAME = ".fts-bloat-reclaim-started";

  function ftsBlockBytes(db: Database): number {
    const row = db.query("SELECT IFNULL(SUM(LENGTH(block)), 0) AS bytes FROM observations_fts_data").get() as {
      bytes: number;
    };
    return row.bytes;
  }

  // An observations table with an external-content FTS mirror, churned the way the pre-v53

  // unscoped update trigger did on every bookkeeping write, so the index accumulates

  // delete-marker segments — the #2793 bloat shape.

  function seedBloatedObservationsFts(db: Database): void {
    db.run("PRAGMA journal_mode = WAL");
    db.run("CREATE TABLE observations (id INTEGER PRIMARY KEY, title TEXT, sync_rev INTEGER DEFAULT 0)");
    db.run(`CREATE VIRTUAL TABLE observations_fts USING fts5(title, content='observations', content_rowid='id')`);
    db.run(`
    CREATE TRIGGER observations_ai AFTER INSERT ON observations BEGIN
      INSERT INTO observations_fts(rowid, title) VALUES (new.id, new.title);
    END;
    CREATE TRIGGER observations_au AFTER UPDATE ON observations BEGIN
      INSERT INTO observations_fts(observations_fts, rowid, title) VALUES('delete', old.id, old.title);
      INSERT INTO observations_fts(rowid, title) VALUES (new.id, new.title);
    END;
  `);

    const insert = db.prepare("INSERT INTO observations (title) VALUES (?)");
    const body = "lorem ipsum dolor sit amet consectetur adipiscing elit ".repeat(50);
    for (let i = 0; i < 400; i++) {
      insert.run(`${body} row${i}`);
    }
    for (let round = 0; round < 3; round++) {
      db.run("UPDATE observations SET sync_rev = sync_rev + 1");
    }
  }

  async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error("condition not met in time");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  describe("FTS bloat reclaim", () => {
    let tempDir: string;
    let db: Database | null = null;

    beforeEach(() => {
      tempDir = mkdtempSync(join(tmpdir(), "claude-mem-fts-"));
    });

    afterEach(() => {
      db?.close();
      db = null;
      try {
        rmSync(tempDir, { force: true, recursive: true });
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("EBUSY")) throw error;
      }
    });

    it("merges a bloated index in bounded steps and drops its dead content", async () => {
      db = new Database(join(tempDir, "fts.db"));
      seedBloatedObservationsFts(db);
      const bytesBefore = ftsBlockBytes(db);

      const results = await reclaimFtsBloatInBoundedSteps(db, {
        pagesPerMergeStep: 8,
        pauseBetweenMergeStepsMs: 0,
      });

      expect(results.map((result) => result.table)).toEqual(["observations_fts"]);
      expect(results[0].mergeSteps).toBeGreaterThan(1);
      expect(ftsBlockBytes(db)).toBeLessThan(bytesBefore);
      const hits = db.query(`SELECT rowid FROM observations_fts WHERE observations_fts MATCH 'row123'`).all();
      expect(hits).toHaveLength(1);
    });

    it("skips a database without the FTS tables", async () => {
      db = new Database(join(tempDir, "fts.db"));
      db.run("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");

      expect(await reclaimFtsBloatInBoundedSteps(db)).toEqual([]);
    });

    it("never holds the process open, and a worker restarted before the timer fires schedules the reclaim again", () => {
      db = new Database(join(tempDir, "fts.db"));

      const timer = scheduleOneTimeFtsBloatReclaim(db, {
        dataDir: tempDir,
        startDelayMs: 60_000,
      });

      expect(timer).not.toBeNull();
      expect(timer!.hasRef()).toBe(false);
      // Nothing ran yet, so nothing may claim it did (gate P2-15).
      expect(existsSync(join(tempDir, RECLAIM_MARKER_FILENAME))).toBe(false);
      clearTimeout(timer!); // the worker stopped inside the delay

      const nextStart = scheduleOneTimeFtsBloatReclaim(db, {
        dataDir: tempDir,
        startDelayMs: 60_000,
      });
      expect(nextStart).not.toBeNull();
      clearTimeout(nextStart!);
    });

    it("writes its marker as the reclaim starts, so a started reclaim never runs again", async () => {
      db = new Database(join(tempDir, "fts.db"));
      seedBloatedObservationsFts(db);
      const bytesBefore = ftsBlockBytes(db);

      scheduleOneTimeFtsBloatReclaim(db, {
        dataDir: tempDir,
        startDelayMs: 0,
        pagesPerMergeStep: 8,
        pauseBetweenMergeStepsMs: 0,
      });

      await waitFor(() => ftsBlockBytes(db!) < bytesBefore);
      expect(existsSync(join(tempDir, RECLAIM_MARKER_FILENAME))).toBe(true);
      expect(scheduleOneTimeFtsBloatReclaim(db, { dataDir: tempDir })).toBeNull();
    });
  });
});

describe("worktree-adoption-errors.test.ts", () => {
  // #3378: adoption.errors (Array<{worktree, error}>) was passed as a logger

  // CONTEXT value; logger.ts renders context values with a template literal

  // (`${k}=${v}`), so the warning printed 'errors=[object Object]'. The log

  // site now passes formatAdoptionErrors(adoption.errors).

  describe("formatAdoptionErrors (#3378 [object Object] log fix)", () => {
    it("renders actual worktree paths and error text", () => {
      const formatted = formatAdoptionErrors([
        { worktree: "/repos/app/.worktrees/feat-x", error: "database is locked" },
        {
          worktree: "/repos/app/.worktrees/feat-y",
          error: "no such table: observations",
        },
      ]);
      expect(formatted).toBe(
        "/repos/app/.worktrees/feat-x: database is locked; /repos/app/.worktrees/feat-y: no such table: observations",
      );
    });
  });
});

describe("worktree-adoption-event-loop.test.ts", () => {
  // #4741: worktree adoption ran every git call through spawnSync, so one slow

  // git call — a sleeping USB volume is the reported case — froze the worker's

  // event loop for the whole GIT_TIMEOUT_MS (15 s). /api/health shares that

  // loop, went silent, hooks reclaimed the worker, and every restart re-ran

  // adoption plus a full Chroma backfill: the hours-long wedge loop.

  //

  // This test drives one adoption git call (hasProvenAncestry -> gitRun) against

  // a shim `git` that sleeps 1.5 s and asserts the event loop keeps ticking

  // while it runs. The child process is needed because Bun resolves spawned

  // binaries against the process's ORIGINAL environment, so the shim has to be

  // on PATH before the probe process starts.

  //

  // RED on the spawnSync implementation: the probe's 50 ms interval records

  // ~1500 ms of drift (loop frozen for the whole git call).

  // GREEN on the async implementation: drift stays near zero.

  const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

  const SHIM_SLEEP_S = 1.5;

  const TICK_MS = 50;

  describe("worktree adoption keeps the event loop responsive during git (#4741)", () => {
    it.skipIf(process.platform === "win32")(
      "one slow git call does not block the loop for its duration",
      () => {
        const shimDir = mkdtempSync(join(tmpdir(), "wa4741-shim-"));
        const dataDir = mkdtempSync(join(tmpdir(), "wa4741-data-"));
        const shimPath = join(shimDir, "git");
        writeFileSync(shimPath, `#!/bin/sh\nsleep ${SHIM_SLEEP_S}\nexit 1\n`);
        chmodSync(shimPath, 0o755);

        // Runs in a child so the shim is on PATH before the process exists
        // (see file comment). One adoption git call, timed, with a 50 ms
        // interval measuring the worst inter-tick drift.
        const childScript = `
const { hasProvenAncestry } = await import(${JSON.stringify(join(REPO_ROOT, "src", "services", "infrastructure", "WorktreeAdoption.js"))});
const TICK_MS = ${TICK_MS};
let last = Date.now();
let maxTickDriftMs = 0;
const timer = setInterval(() => {
  const now = Date.now();
  maxTickDriftMs = Math.max(maxTickDriftMs, now - last - TICK_MS);
  last = now;
}, TICK_MS);
const t0 = Date.now();
const proven = await hasProvenAncestry(${JSON.stringify(REPO_ROOT)}, 'deadbeef', new Set(['cafebabe']));
const callMs = Date.now() - t0;
// Let one more tick fire so a blocked-loop drift is actually recorded.
await new Promise(resolve => setTimeout(resolve, TICK_MS * 4));
clearInterval(timer);
console.log('PROBE:' + JSON.stringify({ proven, callMs, maxTickDriftMs }));
`;

        try {
          const child = Bun.spawnSync([process.execPath, "-e", childScript], {
            cwd: REPO_ROOT,
            env: {
              ...process.env,
              PATH: `${shimDir}:${process.env.PATH}`,
              CLAUDE_MEM_DATA_DIR: dataDir,
            },
            stdout: "pipe",
            stderr: "pipe",
            timeout: 60_000,
          });

          expect(child.exitCode).toBe(0);
          const probeLine = child.stdout
            .toString()
            .split("\n")
            .find((line) => line.startsWith("PROBE:"));
          expect(probeLine).toBeDefined();
          const probe = JSON.parse(probeLine!.slice("PROBE:".length));

          // The shim must actually have intercepted git — otherwise the probe
          // is vacuous (real git fails in ~20 ms and blocks nothing).
          expect(provenShimRan(probe)).toBe(true);
          // The shim exits 1, so the ancestry probe stays unproven.
          expect(probe.proven).toBe(false);
          // The loop must not be frozen for the git call's duration.
          expect(probe.maxTickDriftMs).toBeLessThan(1000);
        } finally {
          rmSync(shimDir, { recursive: true, force: true });
          rmSync(dataDir, { recursive: true, force: true });
        }
      },
      30_000,
    );
  });

  function provenShimRan(probe: { callMs: number }): boolean {
    // The shim sleeps 1.5 s; a real git failure returns in well under 100 ms.
    return probe.callMs >= SHIM_SLEEP_S * 1000 * 0.9;
  }
});

describe("worktree-adoption-inventory-failure.test.ts", () => {
  // A failed git inventory is not an empty one. The orphan sweep adopts every

  // composite key with no live checkout, so when `git worktree list` or the

  // submodule listing failed and read as "nothing is live", every live checkout's

  // memory was folded into the parent.

  //

  // The shim runs in a child process because Bun resolves spawned binaries against

  // the process's original environment (see worktree-adoption-event-loop.test.ts).

  const REPO_ROOT = path.join(import.meta.dir, "..", "..", "..");

  const ADOPTION_MODULE = path.join(REPO_ROOT, "src", "services", "infrastructure", "WorktreeAdoption.js");

  let tempRoot: string | undefined;

  let repositories: Omit<Fixture, "dataDirectory" | "dbPath" | "observations">;

  let repositoryRoot: string | undefined;

  afterEach(() => {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = undefined;
  });

  function git(cwd: string, ...args: string[]): void {
    execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
  }

  function initRepo(repo: string): void {
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    writeFileSync(path.join(repo, "README.md"), "base\n");
    git(repo, "add", "README.md");
    git(repo, "commit", "-q", "-m", "base");
  }

  function addSubmodule(repo: string, origin: string, relativePath: string): void {
    execFileSync(
      "git",
      ["-C", repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, relativePath],
      { stdio: "ignore" },
    );
    git(repo, "commit", "-q", "-m", `add ${relativePath}`);
  }

  function seed(store: SessionStore, name: string, project: string, checkout: string): number {
    const session = store.createSDKSession(`content-${name}`, project, "prompt");
    const memorySessionId = `memory-${name}`;
    store.ensureMemorySessionIdRegistered(session, memorySessionId);
    store.setSessionCwd(session, checkout, "path");
    return store.importObservation({
      memory_session_id: memorySessionId,
      project,
      text: `work in ${name}`,
      type: "discovery",
      title: `work in ${name}`,
      subtitle: null,
      facts: null,
      narrative: null,
      concepts: null,
      files_read: null,
      files_modified: null,
      prompt_number: 1,
      discovery_tokens: 0,
      created_at: new Date(1_700_000_000_000).toISOString(),
      created_at_epoch: 1_700_000_000_000,
    }).id;
  }

  interface AdoptionOutcome {
    scannedWorktrees: number;
    orphanedWorktrees: string[];
    adoptedObservations: number;
    errors: Array<{ worktree: string; error: string }>;
  }

  /** Run adoption in a child whose `git` exits 129 for any arguments matching a shell case pattern. */

  function adoptWithFailingGit(
    root: string,
    repoPath: string,
    dataDirectory: string,
    failingArguments: string | null,
  ): AdoptionOutcome {
    const realGit = spawnSync("which", ["git"], {
      encoding: "utf8",
    }).stdout.trim();
    const shimDirectory = path.join(root, "shim");
    mkdirSync(shimDirectory, { recursive: true });
    const shimPath = path.join(shimDirectory, "git");
    const failingCase = failingArguments ? `case " $* " in\n  ${failingArguments}) exit 129 ;;\nesac\n` : "";
    writeFileSync(shimPath, `#!/bin/sh\n${failingCase}exec "${realGit}" "$@"\n`);
    chmodSync(shimPath, 0o755);

    const childScript = `
const { adoptMergedWorktrees } = await import(${JSON.stringify(ADOPTION_MODULE)});
const result = await adoptMergedWorktrees({ repoPath: ${JSON.stringify(repoPath)}, dataDirectory: ${JSON.stringify(dataDirectory)} });
console.log('RESULT:' + JSON.stringify(result));
`;
    const child = Bun.spawnSync([process.execPath, "-e", childScript], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PATH: `${shimDirectory}:${process.env.PATH}`,
        CLAUDE_MEM_DATA_DIR: dataDirectory,
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const resultLine = child.stdout
      .toString()
      .split("\n")
      .find((line) => line.startsWith("RESULT:"));
    if (child.exitCode !== 0 || !resultLine) {
      throw new Error(`adoption child failed (${child.exitCode}): ${child.stderr.toString()}`);
    }
    return JSON.parse(resultLine.slice("RESULT:".length));
  }

  interface Fixture {
    root: string;
    repo: string;
    worktree: string;
    submodule: string;
    nestedSubmodule: string;
    dataDirectory: string;
    dbPath: string;
    observations: {
      liveWorktree: number;
      liveSubmodule: number;
      liveNested: number;
      removedWorktree: number;
    };
  }

  /** `react` with an unmerged live worktree, a live submodule holding a nested one, and one removed worktree's rows. */

  function buildRepositories(): Omit<Fixture, "dataDirectory" | "dbPath" | "observations"> {
    repositoryRoot = mkdtempSync(path.join(tmpdir(), "cm-adoption-inventory-"));
    const root = realpathSync(repositoryRoot);
    const repo = path.join(root, "react");
    initRepo(repo);
    const worktree = path.join(root, "topic");
    git(repo, "worktree", "add", "-q", "-b", "topic", worktree);
    git(worktree, "config", "user.email", "test@example.com");
    git(worktree, "config", "user.name", "Test");
    writeFileSync(path.join(worktree, "topic.txt"), "unmerged work\n");
    git(worktree, "add", "topic.txt");
    git(worktree, "commit", "-q", "-m", "unmerged topic");

    const nestedOrigin = path.join(root, "nested-origin");
    const peerOrigin = path.join(root, "peer-origin");
    initRepo(nestedOrigin);
    initRepo(peerOrigin);
    addSubmodule(repo, peerOrigin, "peer");
    const submodule = path.join(repo, "peer");
    git(submodule, "config", "user.email", "test@example.com");
    git(submodule, "config", "user.name", "Test");
    addSubmodule(submodule, nestedOrigin, "nested");
    const nestedSubmodule = path.join(submodule, "nested");

    return { root, repo, worktree, submodule, nestedSubmodule };
  }

  function buildFixture(): Fixture {
    const { root, worktree, submodule, nestedSubmodule } = repositories;
    const dataDirectory = mkdtempSync(path.join(root, "data-"));
    tempRoot = dataDirectory;
    writeFileSync(path.join(dataDirectory, "settings.json"), JSON.stringify({ CLAUDE_MEM_CHROMA_ENABLED: "false" }));
    const dbPath = path.join(dataDirectory, "claude-mem.db");
    const store = new SessionStore(dbPath);
    const observations = {
      liveWorktree: seed(store, "worktree", "react/topic", worktree),
      liveSubmodule: seed(store, "submodule", "react/peer", submodule),
      liveNested: seed(store, "nested", "react/peer/nested", nestedSubmodule),
      removedWorktree: seed(store, "removed", "react/gone", path.join(root, "gone")),
    };
    store.close();
    return { ...repositories, dataDirectory, dbPath, observations };
  }

  function adoptedInto(dbPath: string, observationId: number): string | null {
    const store = new SessionStore(dbPath);
    const row = store.db.prepare("SELECT merged_into_project FROM observations WHERE id = ?").get(observationId) as {
      merged_into_project: string | null;
    };
    store.close();
    return row.merged_into_project;
  }

  describe.skipIf(process.platform === "win32")("worktree adoption when a git inventory fails", () => {
    beforeAll(() => {
      repositories = buildRepositories();
    }, 60_000);

    afterAll(() => {
      if (repositoryRoot) rmSync(repositoryRoot, { recursive: true, force: true });
    });

    it("falls back to line output on a Git without `worktree list -z`, and the sweep still runs", () => {
      const fx = buildFixture();
      const result = adoptWithFailingGit(fx.root, fx.repo, fx.dataDirectory, '*" worktree list --porcelain -z "*');

      expect(result.scannedWorktrees).toBe(1);
      expect(result.errors).toEqual([]);
      expect(adoptedInto(fx.dbPath, fx.observations.liveWorktree)).toBeNull();
      expect(adoptedInto(fx.dbPath, fx.observations.liveSubmodule)).toBeNull();
      expect(adoptedInto(fx.dbPath, fx.observations.liveNested)).toBeNull();
      expect(result.orphanedWorktrees).toEqual(["react/gone"]);
      expect(adoptedInto(fx.dbPath, fx.observations.removedWorktree)).toBe("react");
    }, 60_000);

    const failedInventories: Array<{
      name: string;
      failingArguments: (fx: Fixture) => string;
    }> = [
      {
        name: "both forms of `worktree list`",
        failingArguments: () => '*" worktree list "*',
      },
      {
        name: "the submodule listing",
        failingArguments: (fx) => `*"-C ${fx.repo} ls-files "*`,
      },
      {
        name: "a nested submodule listing",
        failingArguments: (fx) => `*"-C ${fx.submodule} ls-files "*`,
      },
    ];

    for (const { name, failingArguments } of failedInventories) {
      it(`skips the orphan sweep and reports it when ${name} fails`, () => {
        const fx = buildFixture();
        const result = adoptWithFailingGit(fx.root, fx.repo, fx.dataDirectory, failingArguments(fx));

        expect(result.adoptedObservations).toBe(0);
        expect(result.orphanedWorktrees).toEqual([]);
        for (const observationId of Object.values(fx.observations)) {
          expect(adoptedInto(fx.dbPath, observationId)).toBeNull();
        }

        expect(result.errors).toHaveLength(1);
        expect(result.errors[0].worktree).toBe(fx.repo);
        expect(result.errors[0].error).toContain("orphan sweep skipped");
      }, 60_000);
    }
  });
});

describe("worktree-adoption-sweep.test.ts", () => {
  // #2864 / #2967: the startup adoption sweep discovered parent repos by reading

  // distinct `cwd` values out of `pending_messages`. That table stopped being

  // written in 61fe70a2 ("remove retry/observation queue, replace with

  // SessionMessageBuffer", v13.10.0), so the sweep found zero repos on every

  // startup and adoption only ever ran when a user invoked `npx claude-mem adopt`

  // by hand. Sessions now persist their cwd on `sdk_sessions`, and the sweep

  // reads from there.

  let tempRoot: string | undefined;

  afterEach(() => {
    if (tempRoot) {
      try {
        rmSync(tempRoot, { recursive: true, force: true });
      } catch {}
    }
    tempRoot = undefined;
  });

  function git(cwd: string, ...args: string[]): void {
    execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
  }

  function seedObservation(store: SessionStore, memorySessionId: string, project: string): void {
    store.importObservation({
      memory_session_id: memorySessionId,
      project,
      text: "worktree work",
      type: "discovery",
      title: "worktree work",
      subtitle: null,
      facts: null,
      narrative: null,
      concepts: null,
      files_read: null,
      files_modified: null,
      prompt_number: 1,
      discovery_tokens: 0,
      created_at: new Date(1_700_000_000_000).toISOString(),
      created_at_epoch: 1_700_000_000_000,
    });
  }

  describe("adoption sweep repo discovery (#2864)", () => {
    it("discovers parent repos from sdk_sessions.cwd when pending_messages is empty", async () => {
      tempRoot = mkdtempSync(path.join(tmpdir(), "claude-mem-2864-sweep-"));
      const mainRepo = path.join(tempRoot, "parent-repo");
      const worktree = path.join(tempRoot, "feature-wt");
      const dataDirectory = path.join(tempRoot, "data");
      mkdirSync(mainRepo, { recursive: true });
      mkdirSync(dataDirectory);

      git(mainRepo, "init", "-b", "main");
      git(mainRepo, "config", "user.email", "test@example.com");
      git(mainRepo, "config", "user.name", "Test");
      writeFileSync(path.join(mainRepo, "README.md"), "base\n");
      git(mainRepo, "add", "README.md");
      git(mainRepo, "commit", "-m", "base");
      git(mainRepo, "worktree", "add", "-b", "feature", worktree);

      const dbPath = path.join(dataDirectory, "claude-mem.db");
      const store = new SessionStore(dbPath);
      const sessionDbId = store.createSDKSession("content-1", "parent-repo/feature-wt", "prompt");
      store.ensureMemorySessionIdRegistered(sessionDbId, "memory-1");
      store.setSessionCwd(sessionDbId, worktree);
      seedObservation(store, "memory-1", "parent-repo/feature-wt");

      const pendingCount = (
        store.db.prepare("SELECT COUNT(*) AS n FROM pending_messages").get() as {
          n: number;
        }
      ).n;
      store.close();

      // Guard the premise: the sweep must not be relying on the dead table.
      expect(pendingCount).toBe(0);

      const results = await adoptMergedWorktreesForAllKnownRepos({
        dataDirectory,
        dryRun: true,
      });

      const parent = results.find((r) => r.parentProject === "parent-repo");
      expect(parent).toBeDefined();
      expect(parent!.adoptedObservations).toBe(1);

      const verify = new SessionStore(dbPath);
      try {
        expect(verify.db.prepare("SELECT merged_into_project FROM observations").all()).toEqual([
          { merged_into_project: null },
        ]);
      } finally {
        verify.close();
      }
    }, 30_000);
  });

  // Gate P2-3 — the boot sweep runs inside the worker (fire-and-forget at startup),

  // so it must not hold the event loop: recorded checkouts that no longer exist are

  // skipped without spawning git, and the sweep yields before it starts and

  // between repositories, so the worker keeps serving requests while it runs.

  describe("adoption sweep keeps the event loop free (gate P2-3)", () => {
    function seedDeadCheckouts(store: SessionStore, root: string, count: number): void {
      for (let i = 0; i < count; i++) {
        const sessionDbId = store.createSDKSession(`content-gone-${i}`, `gone-${i}`, "prompt");
        store.setSessionCwd(sessionDbId, path.join(root, "gone", `checkout-${i}`));
      }
    }

    it("lets the event loop turn before the sweep finishes", async () => {
      tempRoot = mkdtempSync(path.join(tmpdir(), "claude-mem-gate-p23-"));
      const dataDirectory = path.join(tempRoot, "data");
      mkdirSync(dataDirectory);

      const store = new SessionStore(path.join(dataDirectory, "claude-mem.db"));
      seedDeadCheckouts(store, tempRoot, 20);
      store.close();

      let sweepFinished = false;
      const eventLoopTurn = new Promise<boolean>((resolve) => setImmediate(() => resolve(!sweepFinished)));
      const sweep = adoptMergedWorktreesForAllKnownRepos({ dataDirectory }).then((results) => {
        sweepFinished = true;
        return results;
      });
      const turnedWhileSweeping = await eventLoopTurn;
      const results = await sweep;

      expect(turnedWhileSweeping).toBe(true);
      expect(results).toEqual([]);
    }, 30_000);

    // 300 dead checkouts cost ~5 s of blocked event loop when each spawned git.
    it("skips recorded checkouts that no longer exist without spawning git", async () => {
      tempRoot = mkdtempSync(path.join(tmpdir(), "claude-mem-gate-p23-"));
      const dataDirectory = path.join(tempRoot, "data");
      mkdirSync(dataDirectory);
      const store = new SessionStore(path.join(dataDirectory, "claude-mem.db"));
      seedDeadCheckouts(store, tempRoot, 300);
      store.close();

      const startedAt = performance.now();
      const results = await adoptMergedWorktreesForAllKnownRepos({
        dataDirectory,
      });
      const elapsedMs = performance.now() - startedAt;

      expect(results).toEqual([]);
      expect(elapsedMs).toBeLessThan(1_500);
    }, 30_000);
  });
});
