// Merged from 8 test files (chroma-backfill-body-window.test.ts, chroma-backfill-pacing.test.ts, chroma-bootstrap-fragments.test.ts, chroma-bootstrap-large-project.test.ts, chroma-search-budget.test.ts, chroma-sync-corrupt-collection.test.ts, chroma-sync-state-atomic.test.ts, chroma-sync-state-coalescing.test.ts); each keeps its own describe block.
import { afterEach, beforeEach, describe, expect, it, spyOn, afterAll, mock, setSystemTime } from "bun:test";
import { mkdtempSync, rmSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionStore } from "#/services/sqlite/SessionStore.js";
import { ChromaSync } from "#/services/sync/ChromaSync.js";
import { ChromaSyncState } from "#/services/sync/ChromaSyncState.js";
import { ChromaMcpManager } from "#/services/sync/ChromaMcpManager.js";
import { SettingsDefaultsManager } from "#/shared/SettingsDefaultsManager.js";
import { logger } from "#/utils/logger.js";
import { withinSearchBudget } from "#/services/sync/chroma-search-budget.js";
import {
  ChromaUnavailableError,
  ChromaCorruptCollectionError,
  ChromaDeleteOutcomeUnknownError,
  logChromaWriteFailure,
} from "#/services/worker/search/errors.js";

describe("chroma-backfill-body-window.test.ts", () => {
  const kinds = ["observations", "summaries", "prompts"] as const;

  const bodyPrefix = "bulk-body-fixture:";

  const body = bodyPrefix + "x".repeat(64 * 1024);

  const rowCount = 32;

  const project = "body-window";

  describe("Chroma backfill materializes one current body at a time", () => {
    let store: SessionStore;
    let dir: string;
    let priorDataDir: string | undefined;
    let managerSpy: ReturnType<typeof spyOn>;
    let prepareSpy: ReturnType<typeof spyOn>;
    let writeSpy: ReturnType<typeof spyOn>;
    let accepting = true;

    beforeEach(() => {
      priorDataDir = process.env.CLAUDE_MEM_DATA_DIR;
      dir = mkdtempSync(join(tmpdir(), "chroma-body-window-"));
      process.env.CLAUDE_MEM_DATA_DIR = dir;
      ChromaSyncState.resetCacheForTests();
      store = new SessionStore(":memory:");
      accepting = true;
      managerSpy = spyOn(ChromaMcpManager, "getInstance").mockReturnValue({
        acceptsMutations: () => accepting,
        callTool: async () => ({}),
      } as unknown as ChromaMcpManager);
    });
    afterEach(() => {
      writeSpy?.mockRestore();
      prepareSpy?.mockRestore();
      managerSpy.mockRestore();
      store.close();
      ChromaSyncState.resetCacheForTests();
      if (priorDataDir === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
      else process.env.CLAUDE_MEM_DATA_DIR = priorDataDir;
      rmSync(dir, { recursive: true, force: true });
    });

    function seed(kind: (typeof kinds)[number], pending: boolean) {
      const session = store.createSDKSession("conversation", project, "request");
      store.ensureMemorySessionIdRegistered(session, "memory");
      const statement =
        kind === "observations"
          ? store.db.prepare(`INSERT INTO observations
          (memory_session_id, project, type, title, narrative, created_at, created_at_epoch)
          VALUES ('memory', ?, 'discovery', ?, ?, '2026-11-01T00:00:00.000Z', ?)`)
          : kind === "summaries"
            ? store.db.prepare(`INSERT INTO session_summaries
            (memory_session_id, project, request, created_at, created_at_epoch)
            VALUES ('memory', ?, ?, '2026-11-01T00:00:00.000Z', ?)`)
            : store.db.prepare(`INSERT INTO user_prompts
            (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
            VALUES (?, 'conversation', ?, ?, '2026-11-01T00:00:00.000Z', ?)`);
      store.db.transaction(() => {
        for (let i = 1; i <= rowCount; i++) {
          if (kind === "observations") statement.run(project, `Observation ${i}`, body, i);
          else if (kind === "summaries") statement.run(project, body, i);
          else statement.run(session, i, body, i);
        }
      })();
      statement.finalize();
      ChromaSyncState.replace(project, {
        observations: 0,
        summaries: 0,
        prompts: 0,
        titleOnlyRequeued: true,
        [kind]: pending ? rowCount : 0,
        pending: pending ? { [kind]: Array.from({ length: rowCount }, (_, i) => i + 1) } : {},
      });
    }

    function trackBodyReads() {
      let bodiesRead = 0;
      const record = (rows: unknown[]) => {
        for (const row of rows)
          if (row && typeof row === "object") {
            for (const value of Object.values(row)) {
              if (typeof value === "string" && value.startsWith(bodyPrefix)) bodiesRead++;
            }
          }
      };
      const prepare = store.db.prepare.bind(store.db);
      prepareSpy = spyOn(store.db, "prepare").mockImplementation(((...args: Parameters<typeof prepare>) => {
        const statement = prepare(...args);
        const all = statement.all.bind(statement);
        const get = statement.get.bind(statement);
        statement.all = (...params: any[]) => {
          const rows = all(...params);
          record(rows);
          return rows;
        };
        statement.get = (...params: any[]) => {
          const row = get(...params);
          record([row]);
          return row;
        };
        return statement;
      }) as typeof prepare);
      return () => bodiesRead;
    }

    for (const kind of kinds)
      for (const pending of [false, true]) {
        it(`defers ${pending ? "pending" : "new"} ${kind} bodies until each row's writer turn`, async () => {
          seed(kind, pending);
          const bodiesRead = trackBodyReads();
          const sync = new ChromaSync(project);
          let bodiesAtFirstWrite: number | undefined;
          const writtenIds = new Set<number>();
          writeSpy = spyOn(sync, "addDocuments").mockImplementation(async (documents) => {
            bodiesAtFirstWrite ??= bodiesRead();
            for (const document of documents) writtenIds.add(document.metadata.sqlite_id as number);
            return documents.length;
          });
          expect(await sync.ensureBackfilled(project, store)).toBe("completed");
          expect(writtenIds.size).toBe(rowCount);
          expect(bodiesAtFirstWrite).toBe(1);
          expect(bodiesRead()).toBe(rowCount);
          expect(ChromaSyncState.get(project)[kind]).toBe(rowCount);
          expect(ChromaSyncState.getPending(project, kind)).toEqual([]);
        });
      }

    for (const kind of kinds) {
      it(`does not write a pending ${kind} row deleted while an earlier write is in flight`, async () => {
        seed(kind, true);
        const sync = new ChromaSync(project);
        const writtenIds = new Set<number>();
        const table = kind === "summaries" ? "session_summaries" : kind === "prompts" ? "user_prompts" : kind;
        let deleted = false;
        writeSpy = spyOn(sync, "addDocuments").mockImplementation(async (documents) => {
          if (!deleted) {
            deleted = true;
            store.db.prepare(`DELETE FROM ${table} WHERE id = 2`).run();
          }
          for (const document of documents) writtenIds.add(document.metadata.sqlite_id as number);
          return documents.length;
        });
        expect(await sync.ensureBackfilled(project, store)).toBe("completed");
        expect(writtenIds.size).toBe(rowCount - 1);
        expect(writtenIds.has(2)).toBe(false);
        expect(ChromaSyncState.getPending(project, kind)).toEqual([]);
      });
    }

    it("stops fetching bodies when shutdown interrupts the first row", async () => {
      seed("observations", false);
      const bodiesRead = trackBodyReads();
      const sync = new ChromaSync(project);
      writeSpy = spyOn(sync, "addDocuments").mockImplementation(async (documents) => {
        accepting = false;
        return documents.length;
      });
      expect(await sync.ensureBackfilled(project, store)).toBe("shutdown");
      expect(bodiesRead()).toBeLessThanOrEqual(2);
      expect(ChromaSyncState.get(project).observations).toBe(1);
    });
  });
});

describe("chroma-backfill-pacing.test.ts", () => {
  const RATIO_KEY = "CLAUDE_MEM_CHROMA_BACKFILL_PAUSE_RATIO";

  const project = "backfill-pacing";

  // Each chroma_add_documents call advances the injected clock by this much,

  // so a row's write time is exactly WRITE_MS. The injected sleep advances the

  // clock by what it slept, as real time would.

  const WRITE_MS = 40;

  describe("Chroma bulk backfill pacing", () => {
    let store: SessionStore;
    let dir: string;
    let priorDataDir: string | undefined;
    let managerSpy: ReturnType<typeof spyOn>;
    let settingsSpy: ReturnType<typeof spyOn>;
    let warnSpy: ReturnType<typeof spyOn>;
    let accepting = true;
    let clock = 0;
    let addCalls = 0;
    let pauses: number[] = [];
    let onPause: ((ms: number) => Promise<void> | void) | null = null;

    function useRatio(value: string | number | undefined) {
      const defaults = SettingsDefaultsManager.getAllDefaults();
      settingsSpy?.mockRestore();
      settingsSpy = spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
        ...defaults,
        ...(value === undefined ? {} : { [RATIO_KEY]: value }),
      }));
    }

    function seed(ids: number[], forProject = project) {
      const insertSession = store.db.prepare(`INSERT INTO sdk_sessions
      (id, content_session_id, memory_session_id, project, platform_source, started_at, started_at_epoch)
      VALUES (?, ?, ?, ?, 'claude', '2026-11-01T00:00:00.000Z', 1)`);
      const insertObs = store.db.prepare(`INSERT INTO observations
      (id, memory_session_id, project, type, title, narrative, facts, concepts, files_read, files_modified,
       prompt_number, created_at, created_at_epoch)
      VALUES (?, ?, ?, 'discovery', ?, ?, '[]', '[]', '[]', '[]', ?, '2026-11-01T00:00:00.000Z', ?)`);
      store.db.transaction(() => {
        for (const id of ids) {
          insertSession.run(id, `sess-${id}`, `mem-${id}`, forProject);
          insertObs.run(
            id,
            `mem-${id}`,
            forProject,
            `Observation ${id}`,
            `Narrative ${id}`,
            id,
            1_700_000_000_000 + id,
          );
        }
      })();
      insertSession.finalize();
      insertObs.finalize();
    }

    function liveObservation(id: number) {
      return new ChromaSync(project).syncObservation(
        id,
        `mem-${id}`,
        project,
        {
          type: "discovery",
          title: `Live ${id}`,
          subtitle: null,
          facts: [],
          narrative: `Live narrative ${id}`,
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        id,
        1_700_000_000_000 + id,
        "claude",
      );
    }

    beforeEach(() => {
      priorDataDir = process.env.CLAUDE_MEM_DATA_DIR;
      dir = mkdtempSync(join(tmpdir(), "chroma-backfill-pacing-"));
      process.env.CLAUDE_MEM_DATA_DIR = dir;
      ChromaSyncState.resetCacheForTests();
      ChromaSyncState.replace(project, {
        observations: 0,
        summaries: 0,
        prompts: 0,
        titleOnlyRequeued: true,
        pending: {},
      });
      store = new SessionStore(":memory:");
      accepting = true;
      clock = 0;
      addCalls = 0;
      pauses = [];
      onPause = null;
      managerSpy = spyOn(ChromaMcpManager, "getInstance").mockReturnValue({
        acceptsMutations: () => accepting,
        callTool: async (tool: string) => {
          if (tool === "chroma_add_documents") {
            addCalls += 1;
            clock += WRITE_MS;
          }
          return {};
        },
      } as unknown as ChromaMcpManager);
      warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
      useRatio(undefined);
      ChromaSync.setBackfillPacingForTesting({
        now: () => clock,
        sleep: async (ms) => {
          pauses.push(ms);
          clock += ms;
          await onPause?.(ms);
        },
      });
    });

    afterEach(() => {
      ChromaSync.setBackfillPacingForTesting(null);
      settingsSpy.mockRestore();
      warnSpy.mockRestore();
      managerSpy.mockRestore();
      store.close();
      ChromaSyncState.resetCacheForTests();
      if (priorDataDir === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
      else process.env.CLAUDE_MEM_DATA_DIR = priorDataDir;
      rmSync(dir, { recursive: true, force: true });
    });

    const ratioWarnings = () => warnSpy.mock.calls.filter((call) => JSON.stringify(call).includes(RATIO_KEY));

    it("1. waits before every backfill write that follows a written row, for its write time x ratio", async () => {
      seed([1, 2, 3]);
      useRatio("2.5");
      expect(await new ChromaSync(project).ensureBackfilled(project, store)).toBe("completed");
      expect(addCalls).toBe(3);
      // Nothing follows the last row, so there is no pause after it.
      expect(pauses).toEqual([WRITE_MS * 2.5, WRITE_MS * 2.5]);
    });

    it("1b. defaults to a ratio of 1 when the setting is unset", async () => {
      seed([1, 2]);
      expect(await new ChromaSync(project).ensureBackfilled(project, store)).toBe("completed");
      expect(pauses).toEqual([WRITE_MS]);
      expect(ratioWarnings()).toHaveLength(0);
    });

    it("2. never pauses when the ratio is 0", async () => {
      seed([1, 2, 3]);
      useRatio("0");
      expect(await new ChromaSync(project).ensureBackfilled(project, store)).toBe("completed");
      expect(addCalls).toBe(3);
      expect(pauses).toEqual([]);
    });

    it("3. never pauses for live syncObservation writes", async () => {
      await liveObservation(1);
      await liveObservation(2);
      expect(addCalls).toBe(2);
      expect(pauses).toEqual([]);
    });

    it("4. waits only while no row writer is held, so a live write during the pause proceeds", async () => {
      seed([1, 2]);
      let liveFinishedDuringPause = false;
      onPause = async () => {
        const live = liveObservation(1).then(() => true);
        const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500));
        liveFinishedDuringPause = await Promise.race([live, timeout]);
      };
      expect(await new ChromaSync(project).ensureBackfilled(project, store)).toBe("completed");
      expect(pauses.length).toBeGreaterThan(0);
      expect(liveFinishedDuringPause).toBe(true);
      // The live write was not a backfill row: it did not add a pause.
      expect(pauses).toHaveLength(1);
    });

    it("5. stops without processing further rows when shutdown begins during a pause", async () => {
      seed([1, 2, 3]);
      onPause = () => {
        accepting = false;
      };
      expect(await new ChromaSync(project).ensureBackfilled(project, store)).toBe("shutdown");
      expect(addCalls).toBe(1);
      expect(pauses).toHaveLength(1);
    });

    it("6. falls back to the default with one warning for a non-numeric ratio", async () => {
      seed([1, 2, 3]);
      useRatio("abc");
      expect(await new ChromaSync(project).ensureBackfilled(project, store)).toBe("completed");
      expect(pauses).toEqual([WRITE_MS, WRITE_MS]);
      expect(ratioWarnings()).toHaveLength(1);
    });

    for (const bad of ["-1", "11"]) {
      it(`6. falls back to the default with one warning for out-of-range ratio ${bad}`, async () => {
        seed([1, 2]);
        useRatio(bad);
        expect(await new ChromaSync(project).ensureBackfilled(project, store)).toBe("completed");
        expect(pauses).toEqual([WRITE_MS]);
        expect(ratioWarnings()).toHaveLength(1);
      });
    }

    it("5b. sleeps a long pause in slices and stops as soon as shutdown begins mid-pause", async () => {
      seed([1, 2]);
      useRatio("10");
      // 40ms write x 10 = 400ms per row is one slice; force a long pause with a slow write.
      const slowWriteMs = 5000;
      managerSpy.mockRestore();
      managerSpy = spyOn(ChromaMcpManager, "getInstance").mockReturnValue({
        acceptsMutations: () => accepting,
        callTool: async (tool: string) => {
          if (tool === "chroma_add_documents") {
            addCalls += 1;
            clock += slowWriteMs;
          }
          return {};
        },
      } as unknown as ChromaMcpManager);
      onPause = () => {
        if (pauses.length === 2) accepting = false;
      };
      expect(await new ChromaSync(project).ensureBackfilled(project, store)).toBe("shutdown");
      // 50s total pause, sliced at 1s; stopped after the 2nd slice.
      expect(pauses).toEqual([1000, 1000]);
      expect(addCalls).toBe(1);
    });

    it("6. accepts the bound 0 (pacing off) without warning", async () => {
      seed([1]);
      useRatio("0");
      await new ChromaSync(project).ensureBackfilled(project, store);
      expect(pauses).toEqual([]);
      expect(ratioWarnings()).toHaveLength(0);
    });

    it("6. accepts a JSON number ratio from settings.json", async () => {
      seed([1, 2]);
      useRatio(2);
      expect(await new ChromaSync(project).ensureBackfilled(project, store)).toBe("completed");
      expect(pauses).toEqual([WRITE_MS * 2]);
      expect(ratioWarnings()).toHaveLength(0);
    });

    it("6. accepts the bound 10 without warning", async () => {
      seed([1, 2]);
      useRatio("10");
      await new ChromaSync(project).ensureBackfilled(project, store);
      expect(pauses).toEqual([WRITE_MS * 10]);
      expect(ratioWarnings()).toHaveLength(0);
    });

    describe("7. concurrent projects share one backfill pace", () => {
      const projectB = "backfill-pacing-b";
      const BIG_WRITE_MS = 1000;
      const RATIO = 2;
      let writes: Array<{ start: number; end: number }> = [];
      let inFlight = 0;
      let maxInFlight = 0;

      beforeEach(() => {
        writes = [];
        inFlight = 0;
        maxInFlight = 0;
        ChromaSyncState.replace(projectB, {
          observations: 0,
          summaries: 0,
          prompts: 0,
          titleOnlyRequeued: true,
          pending: {},
        });
        managerSpy.mockRestore();
        managerSpy = spyOn(ChromaMcpManager, "getInstance").mockReturnValue({
          acceptsMutations: () => accepting,
          callTool: async (tool: string) => {
            if (tool !== "chroma_add_documents") return {};
            addCalls += 1;
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            const start = clock;
            await Promise.resolve();
            clock += BIG_WRITE_MS;
            writes.push({ start, end: clock });
            inFlight -= 1;
            return {};
          },
        } as unknown as ChromaMcpManager);
        seed([1, 2, 3], project);
        seed([11, 12, 13], projectB);
      });

      const runBoth = () =>
        Promise.all([
          new ChromaSync(project).ensureBackfilled(project, store),
          new ChromaSync(projectB).ensureBackfilled(projectB, store),
        ]);

      it("never overlaps backfill writes and keeps busy time within span / (1 + ratio)", async () => {
        useRatio(RATIO);
        expect(await runBoth()).toEqual(["completed", "completed"]);
        expect(writes).toHaveLength(6);
        expect(maxInFlight).toBe(1);
        for (let i = 1; i < writes.length; i += 1) {
          expect(writes[i].start).toBeGreaterThanOrEqual(writes[i - 1].end + BIG_WRITE_MS * RATIO);
        }
        const busy = writes.reduce((sum, w) => sum + (w.end - w.start), 0);
        // Span includes the pace owed after the final write, as a following write would wait it out.
        const span = writes[writes.length - 1].end + BIG_WRITE_MS * RATIO - writes[0].start;
        expect(busy).toBeLessThanOrEqual(span / (1 + RATIO));
      });

      it("does not block a live write issued while a backfill waits on the shared pace", async () => {
        useRatio(RATIO);
        let liveFinishedDuringWait = false;
        let issued = false;
        onPause = async () => {
          if (issued) return;
          issued = true;
          const live = liveObservation(99).then(() => true);
          const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500));
          liveFinishedDuringWait = await Promise.race([live, timeout]);
        };
        await runBoth();
        expect(issued).toBe(true);
        expect(liveFinishedDuringWait).toBe(true);
      });

      it("releases the turn when the shared wait throws, so a later backfill still runs", async () => {
        useRatio(RATIO);
        let fail = true;
        onPause = () => {
          if (fail) {
            fail = false;
            throw new Error("sleep failed");
          }
        };
        const outcomes = await Promise.allSettled([
          new ChromaSync(project).ensureBackfilled(project, store),
          new ChromaSync(projectB).ensureBackfilled(projectB, store),
        ]);
        expect(outcomes.some((o) => o.status === "rejected")).toBe(true);
        // The turn was not leaked: a fresh backfill gets through instead of hanging.
        const next = new ChromaSync(project).ensureBackfilled(project, store);
        const timeout = new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 2000));
        expect(await Promise.race([next, timeout])).not.toBe("hung");
      });

      it("bypasses the shared gate when the ratio is 0", async () => {
        useRatio("0");
        expect(await runBoth()).toEqual(["completed", "completed"]);
        expect(addCalls).toBe(6);
        expect(pauses).toEqual([]);
      });
    });
  });
});

describe("chroma-bootstrap-fragments.test.ts", () => {
  const fixture = String.raw`
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { ChromaSync } from './src/services/sync/ChromaSync.ts';
  import { ChromaSyncState } from './src/services/sync/ChromaSyncState.ts';
  import { ChromaMcpManager } from './src/services/sync/ChromaMcpManager.ts';
  const store = new SessionStore(':memory:');
  const session = store.createSDKSession('host', 'project', 'prompt');
  store.updateMemorySessionId(session, 'observer');
  const partial = store.storeObservation('observer', 'project', { type: 'discovery', title: 'Partial observation', subtitle: null, narrative: 'Present narrative', facts: ['Missing fact'], concepts: [], files_read: [], files_modified: [] }, 1);
  const complete = store.storeObservation('observer', 'project', { type: 'discovery', title: 'Complete observation', subtitle: null, narrative: 'Already present', facts: [], concepts: [], files_read: [], files_modified: [] }, 2);
  const summary = (request, completed) => ({ request, investigated: '', learned: '', completed, next_steps: '', notes: null });
  const partialSummary = store.storeObservations('observer', 'project', [], summary('Present request', 'Missing completion'), 1).summaryId;
  const completeSummary = store.storeObservations('observer', 'project', [], summary('Already present request', ''), 2).summaryId;
  const written = [];
  const indexed = new Set(['obs_' + partial.id + '_narrative', 'obs_' + complete.id + '_narrative', 'summary_' + partialSummary + '_request', 'summary_' + completeSummary + '_request']);
  const manager = ChromaMcpManager.getInstance();
  manager.acceptsMutations = () => true;
  manager.callTool = async (tool, args) => {
    if (tool === 'chroma_get_documents') {
      if (args.offset > 0) return { ids: [], metadatas: [] };
      return { ids: [...indexed], metadatas: [...[partial, complete].map(row => ({ sqlite_id: row.id, doc_type: 'observation' })), ...[partialSummary, completeSummary].map(id => ({ sqlite_id: id, doc_type: 'session_summary' }))] };
    }
    if (tool === 'chroma_add_documents') { written.push(...args.ids); for (const id of args.ids) indexed.add(id); }
    return {};
  };
  const sync = new ChromaSync('claude-mem');
  await sync.bootstrapWatermarksFromChroma('project', store);
  const before = ChromaSyncState.getPending('project', 'observations');
  const beforeSummaries = ChromaSyncState.getPending('project', 'summaries');
  const outcome = await sync.ensureBackfilled('project', store);
  console.log(JSON.stringify({ before, beforeSummaries, partialSummary, completeSummary, outcome, partial: partial.id, complete: complete.id, written, after: ChromaSyncState.getPending('project', 'observations'), factPresent: indexed.has('obs_' + partial.id + '_fact_0') }));
  store.close();
`;

  describe("Chroma bootstrap fragment completeness", () => {
    it("repairs a partially indexed row without re-indexing a complete row", () => {
      const dir = mkdtempSync(join(tmpdir(), "chroma-bootstrap-fragments-"));
      try {
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../../.."),
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: join(dir, "data"),
            CLAUDE_CONFIG_DIR: join(dir, "config"),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
        const result = JSON.parse(new TextDecoder().decode(run.stdout).trim().split("\n").at(-1)!);
        expect(result.before).toEqual([result.partial]);
        expect(result.beforeSummaries).toEqual([result.partialSummary]);
        expect(result.written).toContain("summary_" + result.partialSummary + "_completed");
        expect(result.written).not.toContain("summary_" + result.completeSummary + "_request");
        expect(result.outcome).toBe("completed");
        expect(result.factPresent).toBe(true);
        expect(result.written).toContain("obs_" + result.partial + "_fact_0");
        expect(result.written).not.toContain("obs_" + result.complete + "_narrative");
        expect(result.after).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("chroma-bootstrap-large-project.test.ts", () => {
  it("bootstraps a large indexed project and durably retains its missing prompt", async () => {
    const directory = mkdtempSync(join(tmpdir(), "chroma-large-bootstrap-"));
    const previousDataDir = process.env.CLAUDE_MEM_DATA_DIR;
    process.env.CLAUDE_MEM_DATA_DIR = directory;
    ChromaSyncState.resetCacheForTests();
    const store = new SessionStore(join(directory, "memory.db"));
    // Exceeds the JS call-argument ceiling while exercising ordinary 1000-doc
    // Chroma pages and the real SQLite prompt selection, not a private helper.
    const total = 1_000_001;
    const missing = 17;
    const project = "large-indexed-project";
    let pageReads = 0;
    const transport = spyOn(ChromaMcpManager, "getInstance").mockReturnValue({
      acceptsMutations: () => true,
      callTool: async (tool: string, args: any) => {
        if (tool === "chroma_create_collection") return {};
        if (tool !== "chroma_get_documents") throw new Error(`Unexpected Chroma operation: ${tool}`);
        pageReads++;
        const ids: string[] = [];
        const metadatas: Array<{ sqlite_id: number; doc_type: string }> = [];
        for (let position = args.offset; position < Math.min(args.offset + args.limit, total - 1); position++) {
          const id = position + 1 >= missing ? position + 2 : position + 1;
          ids.push(`prompt_${id}`);
          metadatas.push({ sqlite_id: id, doc_type: "user_prompt" });
        }
        return { ids, metadatas };
      },
    } as any);
    try {
      const session = store.createSDKSession("large-session", project, "Opening");
      store.db
        .query(
          `
      WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM numbers WHERE n < ?)
      INSERT INTO user_prompts(session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
      SELECT ?, 'large-session', n, 'Indexed prompt', '2026-11-01T00:00:00.000Z', 1793491200000 + n FROM numbers
    `,
        )
        .run(total, session);

      await new ChromaSync("large-bootstrap").bootstrapWatermarksFromChroma(project, store);

      ChromaSyncState.resetCacheForTests();
      expect(pageReads).toBe(1001);
      expect(ChromaSyncState.get(project)).toMatchObject({
        observations: 0,
        summaries: 0,
        prompts: total,
      });
      expect(ChromaSyncState.getPending(project, "prompts")).toEqual([missing]);
    } finally {
      transport.mockRestore();
      store.close();
      ChromaSyncState.resetCacheForTests();
      if (previousDataDir === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
      else process.env.CLAUDE_MEM_DATA_DIR = previousDataDir;
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("chroma-search-budget.test.ts", () => {
  // #6323: a search stops waiting on Chroma at its shared deadline and falls back

  // to SQLite/FTS5, but the read is not cancelled, so a slow-but-healthy

  // chroma-mcp is never restarted for being slower than one search can wait.

  describe("withinSearchBudget", () => {
    it("returns the read when it answers inside the budget", async () => {
      await expect(withinSearchBudget(async () => "rows", Date.now() + 1_000)).resolves.toBe("rows");
    });

    it("stops waiting at the deadline with ChromaUnavailableError and leaves the read running", async () => {
      let settled = false;
      let finishRead!: (value: string) => void;
      const read = new Promise<string>((resolve) => {
        finishRead = resolve;
      }).then((value) => {
        settled = true;
        return value;
      });
      const startedAt = Date.now();

      await expect(withinSearchBudget(() => read, Date.now() + 50)).rejects.toBeInstanceOf(ChromaUnavailableError);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(settled).toBe(false);

      finishRead("late rows");
      await expect(read).resolves.toBe("late rows");
    });

    it("does not start another read once the deadline has passed", async () => {
      let started = false;
      await expect(
        withinSearchBudget(async () => {
          started = true;
          return "rows";
        }, Date.now() - 1),
      ).rejects.toBeInstanceOf(ChromaUnavailableError);
      expect(started).toBe(false);
    });

    it("waits without a budget when the caller gives no deadline", async () => {
      await expect(withinSearchBudget(async () => "rows", undefined)).resolves.toBe("rows");
    });

    it("does not leave an abandoned read rejection unhandled", async () => {
      let failRead!: (error: Error) => void;
      const read = new Promise<string>((_resolve, reject) => {
        failRead = reject;
      });
      await expect(withinSearchBudget(() => read, Date.now() + 20)).rejects.toBeInstanceOf(ChromaUnavailableError);
      failRead(new Error("chroma-mcp restarted"));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  });
});

describe("chroma-sync-corrupt-collection.test.ts", () => {
  // Corrupt-collection coverage (#3202).

  //

  // A collection whose HNSW segment can no longer apply its write-ahead log

  // fails every chroma_add_documents call the same way, and each attempt makes

  // chroma-mcp replay the log in memory (about 20 GB within 4 minutes on the

  // reporting host). Once that signature repeats on two distinct batches the

  // collection is dropped and every project is rebuilt from SQLite. Any other

  // tool error (embedding runtime, protobuf, one bad metadata value) must never

  // drop every project's vectors.

  const CORRUPT_SEGMENT_ERROR = new Error(
    'chroma-mcp tool "chroma_add_documents" returned error: Error executing tool chroma_add_documents: ' +
      "Failed to add documents to collection 'cm__claude-mem': Error executing plan: " +
      "Error sending backfill request to compactor: Failed to apply logs to the hnsw segment writer",
  );

  const EMBEDDING_RUNTIME_ERROR = new Error(
    'chroma-mcp tool "chroma_add_documents" returned error: Error executing tool chroma_add_documents: ' +
      "[ONNXRuntimeError] : 7 : INVALID_PROTOBUF : Load model from all-MiniLM-L6-v2 failed",
  );

  const statics = ChromaSync as unknown as {
    backfillStore: unknown;
    backfillInProgress: boolean;
    collectionGeneration: number;
    sweepAllProjects(store: unknown, generation: number): Promise<boolean>;
    corruptSegmentBatches: Map<string, Set<string>>;
    inFlightCollectionDrops: Map<string, Promise<void>>;
    droppedCollections: Set<string>;
    failedDropAttempts: Map<string, number>;
    lastCollectionDrop: unknown;
    backfillAllProjects(store: unknown): Promise<boolean>;
  };

  const managerStatics = ChromaMcpManager as unknown as { instance: unknown };

  const realInstance = managerStatics.instance;

  const realBackfillAllProjects = statics.backfillAllProjects;

  const realSweepAllProjects = statics.sweepAllProjects;

  type ToolCall = { tool: string; args: Record<string, unknown> };

  let toolCalls: ToolCall[] = [];

  function installCallTool(impl: (tool: string, args: Record<string, unknown>) => Promise<unknown>): void {
    managerStatics.instance = {
      acceptsMutations: () => true,
      callTool: async (tool: string, args: Record<string, unknown>) => {
        toolCalls.push({ tool, args });
        return impl(tool, args);
      },
    };
  }

  function calls(tool: string): number {
    return toolCalls.filter((call) => call.tool === tool).length;
  }

  function makeDoc(id: string) {
    return {
      id,
      document: `doc ${id}`,
      metadata: { sqlite_id: 1, doc_type: "observation", project: "p" },
    };
  }

  let backfillSweeps = 0;

  let dataDir: string;

  let previousDataDir: string | undefined;

  beforeEach(() => {
    previousDataDir = process.env.CLAUDE_MEM_DATA_DIR;
    dataDir = mkdtempSync(join(tmpdir(), "claude-mem-corrupt-"));
    process.env.CLAUDE_MEM_DATA_DIR = dataDir;
    ChromaSyncState.resetCacheForTests();
    toolCalls = [];
    backfillSweeps = 0;
    statics.backfillStore = null;
    statics.backfillInProgress = false;
    statics.corruptSegmentBatches.clear();
    statics.inFlightCollectionDrops.clear();
    statics.droppedCollections.clear();
    statics.failedDropAttempts.clear();
    statics.lastCollectionDrop = null;
    statics.backfillAllProjects = async () => {
      backfillSweeps += 1;
      return true;
    };
  });

  afterEach(() => {
    ChromaSyncState.resetCacheForTests();
    if (previousDataDir === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
    else process.env.CLAUDE_MEM_DATA_DIR = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  afterAll(() => {
    managerStatics.instance = realInstance;
    statics.backfillAllProjects = realBackfillAllProjects;
    statics.sweepAllProjects = realSweepAllProjects;
  });

  describe("ChromaSync corrupt-collection handling (#3202)", () => {
    it("drops the collection only after the HNSW signature repeats on two distinct batches", async () => {
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw CORRUPT_SEGMENT_ERROR;
        if (tool === "chroma_get_collection_count") return 1234;
        return {};
      });
      ChromaSyncState.replace("alpha", {
        observations: 40,
        summaries: 3,
        prompts: 7,
      });
      ChromaSyncState.replace("beta", {
        observations: 9,
        summaries: 0,
        prompts: 0,
      });
      const sync = new ChromaSync("claude-mem");

      // First batch: an ordinary failed write, nothing dropped yet.
      expect(await sync.addDocuments([makeDoc("d1")])).toBe(0);
      expect(calls("chroma_delete_collection")).toBe(0);

      // A second, distinct batch confirms it.
      await expect(sync.addDocuments([makeDoc("d2")])).rejects.toBeInstanceOf(ChromaCorruptCollectionError);

      expect(calls("chroma_delete_collection")).toBe(1);
      // The size was captured before the drop, for the log and health reporting.
      const countIndex = toolCalls.findIndex((call) => call.tool === "chroma_get_collection_count");
      const deleteIndex = toolCalls.findIndex((call) => call.tool === "chroma_delete_collection");
      expect(countIndex).toBeGreaterThan(-1);
      expect(countIndex).toBeLessThan(deleteIndex);
      expect(ChromaSync.getLastCollectionDrop()).toMatchObject({
        collection: "cm__claude-mem",
        documentCount: 1234,
      });
      // Every project is flagged for a rebuild from zero.
      expect(ChromaSyncState.isRebuildPending("alpha")).toBe(true);
      expect(ChromaSyncState.isRebuildPending("beta")).toBe(true);
    });

    it("does not count the same batch failing twice as confirmation", async () => {
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw CORRUPT_SEGMENT_ERROR;
        return {};
      });
      const sync = new ChromaSync("claude-mem");

      expect(await sync.addDocuments([makeDoc("same")])).toBe(0);
      expect(await sync.addDocuments([makeDoc("same")])).toBe(0);

      expect(calls("chroma_delete_collection")).toBe(0);
    });

    it("starts the confirmation over after a write lands", async () => {
      let failNext = true;
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") {
          if (failNext) throw CORRUPT_SEGMENT_ERROR;
          return {};
        }
        return {};
      });
      const sync = new ChromaSync("claude-mem");

      expect(await sync.addDocuments([makeDoc("d1")])).toBe(0);
      failNext = false;
      expect(await sync.addDocuments([makeDoc("d2")])).toBe(1);
      failNext = true;
      expect(await sync.addDocuments([makeDoc("d3")])).toBe(0);

      expect(calls("chroma_delete_collection")).toBe(0);
    });

    it("never drops the collection for other tool errors such as an embedding-runtime failure", async () => {
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw EMBEDDING_RUNTIME_ERROR;
        return {};
      });
      const sync = new ChromaSync("claude-mem");

      for (const id of ["d1", "d2", "d3", "d4"]) {
        expect(await sync.addDocuments([makeDoc(id)])).toBe(0);
      }

      expect(calls("chroma_delete_collection")).toBe(0);
    });

    it("does not treat availability errors as corruption", async () => {
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw new ChromaUnavailableError("chroma-mcp connection in backoff");
        return {};
      });
      const sync = new ChromaSync("claude-mem");

      expect(await sync.addDocuments([makeDoc("d1")])).toBe(0);
      expect(await sync.addDocuments([makeDoc("d2")])).toBe(0);

      expect(calls("chroma_delete_collection")).toBe(0);
    });

    it("still reconciles duplicate-ID conflicts without dropping the collection", async () => {
      let addCalls = 0;
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") {
          addCalls += 1;
          if (addCalls === 1) {
            throw new Error('chroma-mcp tool "chroma_add_documents" returned error: IDs already exist');
          }
          return {};
        }
        if (tool === "chroma_get_documents") return { ids: ["d1"] };
        return {};
      });
      const sync = new ChromaSync("claude-mem");

      expect(await sync.addDocuments([makeDoc("d1"), makeDoc("d2")])).toBe(2);

      expect(calls("chroma_delete_collection")).toBe(0);
      expect(calls("chroma_update_documents")).toBe(1);
    });

    it("makes every instance recreate the collection instead of writing into the dropped one", async () => {
      let failAdds = true;
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents" && failAdds) throw CORRUPT_SEGMENT_ERROR;
        return {};
      });
      const writer = new ChromaSync("claude-mem");
      const sibling = new ChromaSync("claude-mem");
      await sibling.ensureCollectionExists();

      await writer.addDocuments([makeDoc("d1")]);
      await expect(writer.addDocuments([makeDoc("d2")])).rejects.toBeInstanceOf(ChromaCorruptCollectionError);
      const createsBefore = calls("chroma_create_collection");

      failAdds = false;
      expect(await sibling.addDocuments([makeDoc("d3")])).toBe(1);
      expect(calls("chroma_create_collection")).toBe(createsBefore + 1);
    });

    it("drops a collection at most once per process", async () => {
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw CORRUPT_SEGMENT_ERROR;
        return {};
      });
      const sync = new ChromaSync("claude-mem");

      await sync.addDocuments([makeDoc("d1")]);
      await expect(sync.addDocuments([makeDoc("d2")])).rejects.toBeInstanceOf(ChromaCorruptCollectionError);
      // The rebuilt collection fails the same way: Chroma itself is broken.
      expect(await sync.addDocuments([makeDoc("d3")])).toBe(0);
      expect(await sync.addDocuments([makeDoc("d4")])).toBe(0);

      expect(calls("chroma_delete_collection")).toBe(1);
    });

    it("runs only one drop when parallel sweeps confirm the same corrupt segment together (#6113)", async () => {
      // The incident: ~19 parallel project backfills confirmed the same corrupt
      // segment while the first delete was still in flight, and each queued its
      // own delete against chroma-mcp. The delete here stays in flight until
      // every writer has reached the drop path.
      let deleteStarted = false;
      let releaseDelete: () => void = () => {};
      const deleteGate = new Promise<void>((resolve) => {
        releaseDelete = resolve;
      });
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw CORRUPT_SEGMENT_ERROR;
        if (tool === "chroma_delete_collection") {
          deleteStarted = true;
          await deleteGate;
          return {};
        }
        return {};
      });
      const confirmer = new ChromaSync("claude-mem");
      expect(await confirmer.addDocuments([makeDoc("d0")])).toBe(0);

      const writers = Array.from({ length: 10 }, () => new ChromaSync("claude-mem"));
      const writes = Promise.allSettled(writers.map((sync, i) => sync.addDocuments([makeDoc(`c${i + 1}`)])));

      for (let i = 0; i < 100 && !deleteStarted; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(deleteStarted).toBe(true);
      // Let every concurrent writer arrive at the drop path before releasing.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls("chroma_delete_collection")).toBe(1);

      releaseDelete();
      const results = await writes;

      expect(calls("chroma_delete_collection")).toBe(1);
      expect(calls("chroma_get_collection_count")).toBe(1);
      for (const result of results) {
        expect(result.status).toBe("rejected");
        if (result.status === "rejected") expect(result.reason).toBeInstanceOf(ChromaCorruptCollectionError);
      }
    });

    it("shares a failed drop between concurrent callers and retries it on a later batch (#6113)", async () => {
      let deleteAttempts = 0;
      let releaseDelete: () => void = () => {};
      const deleteGate = new Promise<void>((resolve) => {
        releaseDelete = resolve;
      });
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw CORRUPT_SEGMENT_ERROR;
        if (tool === "chroma_delete_collection") {
          deleteAttempts += 1;
          if (deleteAttempts === 1) {
            await deleteGate;
            throw new ChromaUnavailableError("chroma-mcp connection in backoff (8s remaining)");
          }
        }
        return {};
      });
      const confirmer = new ChromaSync("claude-mem");
      expect(await confirmer.addDocuments([makeDoc("d0")])).toBe(0);

      const writers = Array.from({ length: 5 }, () => new ChromaSync("claude-mem"));
      const writes = Promise.allSettled(writers.map((sync, i) => sync.addDocuments([makeDoc(`c${i + 1}`)])));
      for (let i = 0; i < 100 && deleteAttempts < 1; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      // Let every concurrent writer join the in-flight drop before it fails.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls("chroma_delete_collection")).toBe(1);
      releaseDelete();
      const results = await writes;

      // One shared attempt: one budget unit spent, the same rejection for all.
      expect(calls("chroma_delete_collection")).toBe(1);
      expect(statics.failedDropAttempts.get("cm__claude-mem")).toBe(1);
      for (const result of results) {
        expect(result.status).toBe("rejected");
        if (result.status === "rejected") expect((result.reason as Error).message).toContain("backoff");
      }

      // The in-flight entry settled and cleared: the next failing batch retries.
      const late = new ChromaSync("claude-mem");
      await expect(late.addDocuments([makeDoc("late")])).rejects.toBeInstanceOf(ChromaCorruptCollectionError);
      expect(calls("chroma_delete_collection")).toBe(2);
    });

    it("drops two different collections independently when they fail together (#6113)", async () => {
      let deletesStarted = 0;
      let releaseDelete: () => void = () => {};
      const deleteGate = new Promise<void>((resolve) => {
        releaseDelete = resolve;
      });
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw CORRUPT_SEGMENT_ERROR;
        if (tool === "chroma_delete_collection") {
          deletesStarted += 1;
          await deleteGate;
          return {};
        }
        return {};
      });
      expect(await new ChromaSync("claude-mem").addDocuments([makeDoc("a0")])).toBe(0);
      expect(await new ChromaSync("other-tenant").addDocuments([makeDoc("b0")])).toBe(0);

      const writes = Promise.allSettled([
        new ChromaSync("claude-mem").addDocuments([makeDoc("a1")]),
        new ChromaSync("other-tenant").addDocuments([makeDoc("b1")]),
      ]);
      for (let i = 0; i < 100 && deletesStarted < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      // The dedupe is per collection: neither drop waits for the other.
      expect(calls("chroma_delete_collection")).toBe(2);
      releaseDelete();
      const results = await writes;
      for (const result of results) {
        expect(result.status).toBe("rejected");
        if (result.status === "rejected") expect(result.reason).toBeInstanceOf(ChromaCorruptCollectionError);
      }
    });

    it("rebuilds even when chroma-mcp commits the delete but the call rejects", async () => {
      // A large collection can outlive the delete's request deadline: chroma-mcp
      // drops it, the reply is lost, and the call rejects.
      let failAdds = true;
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents" && failAdds) throw CORRUPT_SEGMENT_ERROR;
        if (tool === "chroma_delete_collection") {
          throw new ChromaDeleteOutcomeUnknownError(
            'chroma-mcp "chroma_delete_collection" timed out; the subprocess was left running',
          );
        }
        // The manager decodes chroma-mcp's empty-database sentinel to [].
        if (tool === "chroma_list_collections") return [];
        return {};
      });
      statics.backfillStore = {};
      ChromaSyncState.replace("alpha", {
        observations: 40,
        summaries: 3,
        prompts: 7,
      });
      ChromaSyncState.replace("beta", {
        observations: 9,
        summaries: 0,
        prompts: 0,
      });
      const writer = new ChromaSync("claude-mem");
      const sibling = new ChromaSync("claude-mem");
      await sibling.ensureCollectionExists();

      await writer.addDocuments([makeDoc("d1")]);
      await expect(writer.addDocuments([makeDoc("d2")])).rejects.toBeInstanceOf(ChromaCorruptCollectionError);
      expect(calls("chroma_delete_collection")).toBe(1);
      expect(calls("chroma_list_collections")).toBe(1);

      // The watermarks no longer claim rows the dropped collection took with it.
      expect(ChromaSyncState.isRebuildPending("alpha")).toBe(true);
      expect(ChromaSyncState.isRebuildPending("beta")).toBe(true);
      // The rebuild starts now, not at the next worker start.
      expect(backfillSweeps).toBe(1);
      // No instance keeps writing into the collection it cached before the drop.
      const createsBefore = calls("chroma_create_collection");
      failAdds = false;
      expect(await sibling.addDocuments([makeDoc("d3")])).toBe(1);
      expect(calls("chroma_create_collection")).toBe(createsBefore + 1);
    });

    it("retries within the upstream budget when a complete list shows the collection present", async () => {
      let deleteAttempts = 0;
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw CORRUPT_SEGMENT_ERROR;
        if (tool === "chroma_delete_collection") {
          deleteAttempts += 1;
          if (deleteAttempts === 1) {
            throw new ChromaDeleteOutcomeUnknownError("delete acknowledgment lost");
          }
        }
        if (tool === "chroma_list_collections") {
          return [...Array.from({ length: 130 }, (_, i) => `other_${i}`), "cm__claude-mem"];
        }
        return {};
      });
      statics.backfillStore = {};
      const sync = new ChromaSync("claude-mem");
      await sync.addDocuments([makeDoc("d1")]);
      await expect(sync.addDocuments([makeDoc("d2")])).rejects.toBeInstanceOf(ChromaDeleteOutcomeUnknownError);
      // Still listed: a failed attempt, and the restarted sweep is the retry.
      expect(backfillSweeps).toBe(1);
      expect(statics.failedDropAttempts.get("cm__claude-mem")).toBe(1);
      expect(ChromaSync.getLastCollectionDrop()).toBeNull();
      expect(calls("chroma_delete_collection")).toBe(1);
      expect(toolCalls.find((call) => call.tool === "chroma_list_collections")?.args).toEqual({});
      await expect(sync.addDocuments([makeDoc("d3")])).rejects.toBeInstanceOf(ChromaCorruptCollectionError);
      expect(calls("chroma_delete_collection")).toBe(2);
      expect(calls("chroma_list_collections")).toBe(1);
      expect(backfillSweeps).toBe(2);
    });

    it("counts a failed attempt and restarts the sweep when listing fails", async () => {
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw CORRUPT_SEGMENT_ERROR;
        if (tool === "chroma_delete_collection") {
          throw new ChromaDeleteOutcomeUnknownError("delete acknowledgment lost");
        }
        if (tool === "chroma_list_collections") {
          throw new ChromaUnavailableError("list timed out");
        }
        return {};
      });
      statics.backfillStore = {};
      const sync = new ChromaSync("claude-mem");
      await sync.addDocuments([makeDoc("d1")]);
      await expect(sync.addDocuments([makeDoc("d2")])).rejects.toThrow("Could not verify");
      expect(calls("chroma_delete_collection")).toBe(1);
      expect(calls("chroma_list_collections")).toBe(1);
      expect(ChromaSync.getLastCollectionDrop()).toBeNull();
      expect(statics.failedDropAttempts.get("cm__claude-mem")).toBe(1);
      expect(backfillSweeps).toBe(1);
    });

    for (const [label, listing] of [
      ["null", null],
      ["non-string entries", ["cm__a", 42]],
    ] as const) {
      it(`does not confirm a delete from a malformed listing (${label})`, async () => {
        installCallTool(async (tool) => {
          if (tool === "chroma_add_documents") throw CORRUPT_SEGMENT_ERROR;
          if (tool === "chroma_delete_collection") {
            throw new ChromaDeleteOutcomeUnknownError("delete acknowledgment lost");
          }
          if (tool === "chroma_list_collections") return listing;
          return {};
        });
        statics.backfillStore = {};
        const sync = new ChromaSync("claude-mem");
        await sync.addDocuments([makeDoc("d1")]);
        await expect(sync.addDocuments([makeDoc("d2")])).rejects.toThrow("Could not verify");
        expect(ChromaSync.getLastCollectionDrop()).toBeNull();
        expect(statics.failedDropAttempts.get("cm__claude-mem")).toBe(1);
      });
    }

    it("retries a drop whose delete never reached chroma-mcp", async () => {
      let deleteAttempts = 0;
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw CORRUPT_SEGMENT_ERROR;
        if (tool === "chroma_delete_collection") {
          deleteAttempts += 1;
          if (deleteAttempts === 1) throw new ChromaUnavailableError("chroma-mcp connection in backoff (8s remaining)");
        }
        return {};
      });
      const sync = new ChromaSync("claude-mem");

      await sync.addDocuments([makeDoc("d1")]);
      await expect(sync.addDocuments([makeDoc("d2")])).rejects.toThrow("backoff");
      // The connection is back: the next batch the segment fails drops the collection.
      await expect(sync.addDocuments([makeDoc("d3")])).rejects.toBeInstanceOf(ChromaCorruptCollectionError);

      expect(calls("chroma_delete_collection")).toBe(2);
      expect(ChromaSync.getLastCollectionDrop()).toMatchObject({
        collection: "cm__claude-mem",
      });
    });

    it("never sends a fourth delete after three ambiguous responses confirm presence", async () => {
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw CORRUPT_SEGMENT_ERROR;
        if (tool === "chroma_delete_collection") {
          throw new ChromaDeleteOutcomeUnknownError("delete acknowledgment lost");
        }
        if (tool === "chroma_list_collections") return ["cm__claude-mem"];
        return {};
      });
      const sync = new ChromaSync("claude-mem");
      await sync.addDocuments([makeDoc("d1")]);
      for (const id of ["d2", "d3", "d4"]) {
        await expect(sync.addDocuments([makeDoc(id)])).rejects.toBeInstanceOf(ChromaDeleteOutcomeUnknownError);
      }
      expect(await sync.addDocuments([makeDoc("d5")])).toBe(0);
      expect(calls("chroma_delete_collection")).toBe(3);
      expect(calls("chroma_list_collections")).toBe(3);
      expect(statics.failedDropAttempts.get("cm__claude-mem")).toBe(3);
    });

    it("gives up on a delete that keeps failing after a few attempts, so it never loops", async () => {
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw CORRUPT_SEGMENT_ERROR;
        if (tool === "chroma_delete_collection") {
          throw new Error(
            'chroma-mcp transport error during "chroma_delete_collection" (retry failed): Connection closed',
          );
        }
        return {};
      });
      statics.backfillStore = {};
      const sync = new ChromaSync("claude-mem");

      await sync.addDocuments([makeDoc("d1")]);
      for (const id of ["d2", "d3", "d4"]) {
        await expect(sync.addDocuments([makeDoc(id)])).rejects.toThrow("transport error");
      }
      // Out of attempts: later batches are ordinary failed writes, and no more sweeps restart.
      expect(await sync.addDocuments([makeDoc("d5")])).toBe(0);
      expect(await sync.addDocuments([makeDoc("d6")])).toBe(0);

      expect(calls("chroma_delete_collection")).toBe(3);
      expect(backfillSweeps).toBe(3);
    });

    // The real backfill loop: an ambiguous delete reconciles with one listing,
    // and the running sweep restarts the same way it does on main, so the
    // retry and the rebuild both stay bounded by MAX_FAILED_DROP_ATTEMPTS.
    async function runRealSweepLoop(
      listing: () => Promise<unknown>,
      corruptBatchesInSweep: (sweepCall: number) => string[],
    ): Promise<{ result: boolean; sweepCalls: number; outcomes: unknown[] }> {
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw CORRUPT_SEGMENT_ERROR;
        if (tool === "chroma_delete_collection") throw new ChromaDeleteOutcomeUnknownError("reply lost");
        if (tool === "chroma_list_collections") return listing();
        return {};
      });
      statics.backfillStore = {};
      const sync = new ChromaSync("claude-mem");
      let sweepCalls = 0;
      const outcomes: unknown[] = [];
      statics.sweepAllProjects = async () => {
        sweepCalls += 1;
        for (const id of corruptBatchesInSweep(sweepCalls)) {
          outcomes.push(await sync.addDocuments([makeDoc(id)]).catch((error: unknown) => error));
        }
        return true;
      };
      statics.backfillAllProjects = realBackfillAllProjects;
      try {
        const result = await statics.backfillAllProjects({});
        return { result, sweepCalls, outcomes };
      } finally {
        statics.sweepAllProjects = realSweepAllProjects;
      }
    }

    it("confirms an ambiguous delete the listing no longer shows, and restarts the running sweep", async () => {
      const run = await runRealSweepLoop(
        async () => ["cm__other"],
        (sweepCall) => (sweepCall === 1 ? ["d1", "d2"] : []),
      );
      expect(run.result).toBe(true);
      expect(run.sweepCalls).toBe(2);
      expect(run.outcomes[1]).toBeInstanceOf(ChromaCorruptCollectionError);
      expect(calls("chroma_delete_collection")).toBe(1);
      expect(calls("chroma_list_collections")).toBe(1);
      expect(statics.failedDropAttempts.get("cm__claude-mem")).toBeUndefined();
      expect(ChromaSync.getLastCollectionDrop()).toMatchObject({
        collection: "cm__claude-mem",
      });
    });

    for (const [label, listing] of [
      ["still listed", async () => ["cm__claude-mem"]],
      [
        "the listing itself fails",
        async () => {
          throw new ChromaUnavailableError("list timed out");
        },
      ],
    ] as const) {
      it(`retries an ambiguous delete through the restarted sweep when ${label}, and stops after three`, async () => {
        // Each restarted sweep meets the corrupt segment again; the first sweep
        // needs two distinct batches to confirm it.
        const run = await runRealSweepLoop(listing, (sweepCall) =>
          sweepCall === 1 ? ["d1", "d2"] : [`d${sweepCall + 1}`],
        );
        expect(run.result).toBe(true);
        // Three failed drops each restarted the sweep; the fourth sweep finds the
        // collection counted as dropped and sends no fourth delete.
        expect(run.sweepCalls).toBe(4);
        expect(calls("chroma_delete_collection")).toBe(3);
        expect(calls("chroma_list_collections")).toBe(3);
        expect(statics.failedDropAttempts.get("cm__claude-mem")).toBe(3);
        expect(ChromaSync.getLastCollectionDrop()).toBeNull();
      });
    }

    it("starts a rebuild sweep when none is running, and leaves a running sweep to restart itself", async () => {
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw CORRUPT_SEGMENT_ERROR;
        return {};
      });
      statics.backfillStore = {};
      const sync = new ChromaSync("claude-mem");

      await sync.addDocuments([makeDoc("d1")]);
      await expect(sync.addDocuments([makeDoc("d2")])).rejects.toBeInstanceOf(ChromaCorruptCollectionError);
      expect(backfillSweeps).toBe(1);

      // A second collection dropped while a sweep runs: the sweep restarts itself.
      statics.backfillInProgress = true;
      const other = new ChromaSync("other-tenant");
      await other.addDocuments([makeDoc("o1")]);
      await expect(other.addDocuments([makeDoc("o2")])).rejects.toBeInstanceOf(ChromaCorruptCollectionError);
      expect(backfillSweeps).toBe(1);
    });
  });

  describe("ChromaSync rebuild after a dropped collection (#3202)", () => {
    function makeStore(project: string, ids: number[]) {
      const rows = ids.map((id) => ({
        id,
        memory_session_id: `mem-${id}`,
        project,
        merged_into_project: null,
        platform_source: "claude",
        text: null,
        type: "discovery",
        title: `Observation ${id}`,
        subtitle: null,
        facts: "[]",
        narrative: `Narrative ${id}`,
        concepts: "[]",
        files_read: "[]",
        files_modified: "[]",
        prompt_number: id,
        created_at_epoch: 1_700_000_000_000 + id,
      }));
      return {
        db: {
          prepare(query: string) {
            return {
              all: (...params: Array<string | number>) => {
                if (query.includes("FROM observations o")) {
                  if (query.includes("IN (")) {
                    const wanted = params.slice(1);
                    return rows.filter((row) => wanted.includes(row.id));
                  }
                  return rows.filter((row) => row.id > Number(params[1] ?? 0));
                }
                return [];
              },
              get: (...params: Array<string | number>) =>
                query.includes("o.id = ?") ? rows.find((row) => row.id === params[1]) : { count: rows.length },
              finalize: () => {},
            };
          },
        },
      } as any;
    }

    it("rebuilds a flagged project from zero even after a live write bumped its watermark", async () => {
      const written: string[] = [];
      installCallTool(async (tool, args) => {
        if (tool === "chroma_add_documents") written.push(...(args.ids as string[]));
        return {};
      });
      // The drop flagged the project; a live write then bumped it to 5.
      ChromaSyncState.replace("proj", {
        observations: 3,
        summaries: 0,
        prompts: 0,
        rebuildPending: true,
      });
      ChromaSyncState.bump("proj", "observations", 5);

      const outcome = await new ChromaSync("claude-mem").ensureBackfilled("proj", makeStore("proj", [1, 2, 3, 4, 5]));

      expect(outcome).toBe("completed");
      expect(written).toEqual([
        "obs_1_narrative",
        "obs_2_narrative",
        "obs_3_narrative",
        "obs_4_narrative",
        "obs_5_narrative",
      ]);
      expect(ChromaSyncState.isRebuildPending("proj")).toBe(false);
      expect(ChromaSyncState.get("proj").observations).toBe(5);
    });

    it("keeps the rebuild flag when the rebuild does not finish, so the next run rebuilds again", async () => {
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw new ChromaUnavailableError("down");
        return {};
      });
      ChromaSyncState.replace("proj", {
        observations: 3,
        summaries: 0,
        prompts: 0,
        rebuildPending: true,
      });

      const outcome = await new ChromaSync("claude-mem").ensureBackfilled("proj", makeStore("proj", [1, 2, 3, 4]));

      expect(outcome).toBe("write_failures");
      expect(ChromaSyncState.isRebuildPending("proj")).toBe(true);
      expect(ChromaSyncState.get("proj").observations).toBe(0);
    });

    it("finishes a rebuild that attempted every row; an isolated failed row stays pending and is retried alone", async () => {
      let failRowTwo = true;
      const written: string[] = [];
      installCallTool(async (tool, args) => {
        if (tool !== "chroma_add_documents") return {};
        const ids = args.ids as string[];
        if (failRowTwo && ids.includes("obs_2_narrative")) {
          throw new Error("embedding failed for one document");
        }
        written.push(...ids);
        return {};
      });
      ChromaSyncState.replace("proj", {
        observations: 3,
        summaries: 0,
        prompts: 0,
        rebuildPending: true,
      });
      const sync = new ChromaSync("claude-mem");
      const store = makeStore("proj", [1, 2, 3, 4, 5]);

      const outcome = await sync.ensureBackfilled("proj", store);

      // Restarting the rebuild from zero would re-embed the whole project on
      // every start just to retry row 2; the pending mark already covers it.
      expect(ChromaSyncState.isRebuildPending("proj")).toBe(false);
      expect(ChromaSyncState.getPending("proj", "observations")).toEqual([2]);
      expect(ChromaSyncState.get("proj").observations).toBe(5);
      expect(outcome).toBe("rows_pending");

      failRowTwo = false;
      written.length = 0;
      expect(await sync.ensureBackfilled("proj", store)).toBe("completed");
      expect(written).toEqual(["obs_2_narrative"]);
      expect(ChromaSyncState.getPending("proj", "observations")).toEqual([]);
    });

    it("stops a run whose collection is dropped mid-run without bumping anything", async () => {
      let adds = 0;
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") {
          adds += 1;
          if (adds >= 2) throw CORRUPT_SEGMENT_ERROR;
        }
        return {};
      });
      ChromaSyncState.replace("proj", {
        observations: 0,
        summaries: 0,
        prompts: 0,
      });

      const outcome = await new ChromaSync("claude-mem").ensureBackfilled("proj", makeStore("proj", [1, 2, 3, 4]));

      expect(outcome).toBe("collection_dropped");
      expect(calls("chroma_delete_collection")).toBe(1);
      // Row 1 landed before the drop, but the whole project is rebuilt anyway.
      expect(ChromaSyncState.isRebuildPending("proj")).toBe(true);
    });
  });

  describe("logChromaWriteFailure", () => {
    let sink: Error[] = [];
    beforeEach(() => {
      sink = [];
      logger.setErrorSink((error) => {
        sink.push(error);
      });
    });
    afterEach(() => {
      logger.setErrorSink(null);
    });

    it("reports a corrupt-collection drop to the error sink only once", async () => {
      installCallTool(async (tool) => {
        if (tool === "chroma_add_documents") throw CORRUPT_SEGMENT_ERROR;
        return {};
      });
      const sync = new ChromaSync("claude-mem");
      expect(await sync.addDocuments([makeDoc("d1")])).toBe(0);
      const failure = await sync.addDocuments([makeDoc("d2")]).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ChromaCorruptCollectionError);
      const reportedBeforeCaller = sink.length;
      expect(reportedBeforeCaller).toBeGreaterThan(0);

      logChromaWriteFailure("CHROMA", "live write failed", {}, failure);

      expect(sink.length).toBe(reportedBeforeCaller);
    });

    it("still reports any other write failure to the error sink", () => {
      logChromaWriteFailure("CHROMA", "live write failed", {}, EMBEDDING_RUNTIME_ERROR);
      expect(sink).toEqual([EMBEDDING_RUNTIME_ERROR]);
    });
  });
});

describe("chroma-sync-state-atomic.test.ts", () => {
  const project = "atomic-project";

  function statePath(dataDir: string): string {
    return join(dataDir, "chroma-sync-state.json");
  }

  describe("ChromaSyncState atomic persistence", () => {
    let dataDir: string;
    let previousDataDir: string | undefined;

    beforeEach(() => {
      previousDataDir = process.env.CLAUDE_MEM_DATA_DIR;
      dataDir = mkdtempSync(join(tmpdir(), "claude-mem-state-atomic-"));
      process.env.CLAUDE_MEM_DATA_DIR = dataDir;
      ChromaSyncState.resetCacheForTests();
    });

    afterEach(() => {
      ChromaSyncState.resetCacheForTests();
      if (previousDataDir === undefined) {
        delete process.env.CLAUDE_MEM_DATA_DIR;
      } else {
        process.env.CLAUDE_MEM_DATA_DIR = previousDataDir;
      }
      rmSync(dataDir, { recursive: true, force: true });
    });

    it.each(["null", "[]", '"not a checkpoint"', "7"])("recovers an invalid root %s", (payload) => {
      writeFileSync(statePath(dataDir), payload);
      expect(() => ChromaSyncState.get("owned")).not.toThrow();
      expect(ChromaSyncState.get("owned").observations).toBe(0);
      ChromaSyncState.bump("owned", "observations", 8);
      ChromaSyncState.resetCacheForTests();
      expect(ChromaSyncState.get("owned").observations).toBe(8);
    });

    it("treats a truncated state file as empty instead of throwing", () => {
      writeFileSync(statePath(dataDir), '{ "broken": ', "utf8");

      expect(() => ChromaSyncState.get(project)).not.toThrow();
      expect(ChromaSyncState.get(project).observations).toBe(0);
    });

    it("reads a state file that carries a UTF-8 BOM", () => {
      const payload = JSON.stringify({
        [project]: { observations: 7, summaries: 0, prompts: 0 },
      });
      writeFileSync(statePath(dataDir), "\uFEFF" + payload, "utf8");

      expect(ChromaSyncState.get(project).observations).toBe(7);
    });

    it("persists without leaving a fixed-name temp file behind", () => {
      ChromaSyncState.replace(project, {
        observations: 3,
        summaries: 0,
        prompts: 0,
      });

      expect(existsSync(statePath(dataDir))).toBe(true);
      expect(existsSync(`${statePath(dataDir)}.tmp`)).toBe(false);
      expect(readdirSync(dataDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

      const written = JSON.parse(readFileSync(statePath(dataDir), "utf8"));
      expect(written[project].observations).toBe(3);
    });

    it("keeps a watermark change in memory when the write fails, and writes it after the backoff", () => {
      // A directory at the state path makes the rename fail on every platform.
      mkdirSync(join(statePath(dataDir), "blocker"), { recursive: true });

      expect(() => ChromaSyncState.bump(project, "observations", 5)).not.toThrow();
      // Flush while the path is still blocked: the write fails and starts the
      // backoff, and the change stays in memory for a later flush to retry.
      ChromaSyncState.flush();
      expect(ChromaSyncState.get(project).observations).toBe(5);
      expect(readdirSync(dataDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

      rmSync(statePath(dataDir), { recursive: true });
      ChromaSyncState.bump(project, "summaries", 1);
      // Still inside the backoff: a flush must not write yet.
      ChromaSyncState.flush();
      expect(existsSync(statePath(dataDir))).toBe(false);

      setSystemTime(new Date(Date.now() + 10_000));
      try {
        // After the backoff, an explicit flush writes the accumulated state.
        ChromaSyncState.flush();
      } finally {
        setSystemTime();
      }

      const written = JSON.parse(readFileSync(statePath(dataDir), "utf8"));
      expect(written[project].observations).toBe(5);
      expect(written[project].summaries).toBe(1);
    });

    it("throws when the rebuild flags cannot be written", () => {
      ChromaSyncState.replace(project, {
        observations: 3,
        summaries: 0,
        prompts: 0,
      });
      rmSync(statePath(dataDir));
      mkdirSync(join(statePath(dataDir), "blocker"), { recursive: true });

      expect(() => ChromaSyncState.markAllForRebuild()).toThrow();
    });

    it("throws when a revised row's repair state cannot be written", () => {
      mkdirSync(join(statePath(dataDir), "blocker"), { recursive: true });

      expect(() => ChromaSyncState.markFragmentReconciliation(project, "observations", 4)).toThrow();
    });
  });
});

describe("chroma-sync-state-coalescing.test.ts", () => {
  const project = "coalesced-project";

  function statePath(dataDir: string): string {
    return join(dataDir, "chroma-sync-state.json");
  }

  function readWatermark(dataDir: string): number {
    return JSON.parse(readFileSync(statePath(dataDir), "utf8"))[project].observations;
  }

  /** Wait for the coalesced timer to write, without a fixed sleep margin. */

  async function waitForFile(path: string): Promise<void> {
    const started = Date.now();
    while (!existsSync(path)) {
      if (Date.now() - started > 2_000) {
        throw new Error(`Checkpoint was not written within 2s: ${path}`);
      }
      await Bun.sleep(25);
    }
  }

  /**
   * #6203: a backfill bumps the watermark once per indexed row. Persisting every
   * bump rewrote the whole pending list each time, so a 2,000-row backfill wrote
   * ~28 MB of checkpoint data. Progress is coalesced into one write per window
   * instead; `flush()` still makes it durable at the end of a run.
   */

  describe("ChromaSyncState write coalescing", () => {
    let dataDir: string;
    let previousDataDir: string | undefined;

    beforeEach(() => {
      previousDataDir = process.env.CLAUDE_MEM_DATA_DIR;
      dataDir = mkdtempSync(join(tmpdir(), "claude-mem-state-coalescing-"));
      process.env.CLAUDE_MEM_DATA_DIR = dataDir;
      ChromaSyncState.resetCacheForTests();
    });

    afterEach(() => {
      ChromaSyncState.resetCacheForTests();
      if (previousDataDir === undefined) {
        delete process.env.CLAUDE_MEM_DATA_DIR;
      } else {
        process.env.CLAUDE_MEM_DATA_DIR = previousDataDir;
      }
      rmSync(dataDir, { recursive: true, force: true });
    });

    it("writes a burst of bumps once instead of once per row", async () => {
      ChromaSyncState.bump(project, "observations", 1);

      // Still inside the coalesce window: nothing has hit the disk yet.
      expect(existsSync(statePath(dataDir))).toBe(false);

      for (let id = 2; id <= 200; id += 1) {
        ChromaSyncState.bump(project, "observations", id);
      }
      expect(existsSync(statePath(dataDir))).toBe(false);

      await waitForFile(statePath(dataDir));

      expect(readWatermark(dataDir)).toBe(200);
    });

    it("flush makes pending progress durable immediately", () => {
      ChromaSyncState.bump(project, "observations", 5);
      expect(existsSync(statePath(dataDir))).toBe(false);

      ChromaSyncState.flush();

      expect(existsSync(statePath(dataDir))).toBe(true);
      expect(readWatermark(dataDir)).toBe(5);
    });

    it("leaves an unflushed bump out of the file, so a crash repeats those rows", () => {
      ChromaSyncState.bump(project, "observations", 1);
      ChromaSyncState.flush();
      expect(readWatermark(dataDir)).toBe(1);

      ChromaSyncState.bump(project, "observations", 2);

      // The file still records the last durable position; row 2 stays pending or
      // above the watermark and is indexed again after a restart.
      expect(readWatermark(dataDir)).toBe(1);

      ChromaSyncState.flush();
      expect(readWatermark(dataDir)).toBe(2);
    });

    it("writes a pending change next to the state it describes, not a later data directory", () => {
      const laterDataDir = mkdtempSync(join(tmpdir(), "claude-mem-state-coalescing-later-"));
      try {
        ChromaSyncState.bump(project, "observations", 7);

        // The data directory changes while the change is still dirty (a settings
        // reload, or the next test's beforeEach).
        process.env.CLAUDE_MEM_DATA_DIR = laterDataDir;
        ChromaSyncState.flush();

        expect(existsSync(statePath(laterDataDir))).toBe(false);
        expect(readWatermark(dataDir)).toBe(7);
      } finally {
        process.env.CLAUDE_MEM_DATA_DIR = dataDir;
        rmSync(laterDataDir, { recursive: true, force: true });
      }
    });
  });
});
