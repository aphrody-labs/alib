// Merged from 27 test files (context-builder-readonly.test.ts, context-cache-lifecycle.test.ts, context-cache-read-scope.test.ts, context-cache-render-order.test.ts, context-cache-work-state.test.ts, context-config-observation-filters.test.ts, context-query-lifecycle.test.ts, context-read-results.test.ts, context-read-routes.test.ts, context-read-wal-index.test.ts, context-read-worker-lifecycle.test.ts, context-read-worker-timeout.test.ts, context-scope-named-projects.test.ts, empty-project-scope.test.ts, include-last-message-underscore-path.test.ts, merged-project-hop.test.ts, observer-briefing-health-warning.test.ts, prior-context-privacy.test.ts, prior-context-tail-read.test.ts, prior-session-path-traversal.test.ts, prior-transcript-platform.test.ts, project-merge-chain.test.ts, reinforcement-history-window.test.ts, rules-and-tools-settings.test.ts, timeline-date-formatters.test.ts, transcript-cache-lifecycle.test.ts, transcript-cache-outage.test.ts); each keeps its own describe block.
import { describe, expect, it, afterEach, beforeEach, beforeAll, spyOn, afterAll } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync, existsSync, chmodSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextCacheKeys, readContextCache } from "../../src/shared/context-cache.js";
import { emitContextInvalidation } from "../../src/shared/context-invalidation.js";
import { ContextCacheService, type ContextVariantRender } from "../../src/services/worker/ContextCacheService.js";
import { SettingsDefaultsManager } from "../../src/shared/SettingsDefaultsManager.js";
import { loadContextConfig } from "../../src/services/context/ContextConfigLoader.js";
import { ModeManager } from "../../src/services/domain/ModeManager.js";
import { Database, type Statement } from "bun:sqlite";
import { SessionStore } from "../../src/services/sqlite/SessionStore.js";
import { projectReadKeys } from "../../src/services/sqlite/project-read-keys.js";
import {
  queryObservationsMulti,
  queryObservationsNewest,
  querySummariesMulti,
  countObservationsByProjects,
  extractPriorMessages,
} from "../../src/services/context/ObservationCompiler.js";
import { type ContextConfig, type TimelineItem } from "../../src/services/context/types.js";
import { type ContextReadReply, type ContextReadRequest } from "../../src/services/context/ContextReadProtocol.ts";
import {
  ContextReadTimeoutError,
  ContextReadWorkerClient,
} from "../../src/services/context/ContextReadWorkerClient.ts";
import { healthWarningForContext } from "../../src/services/context/ContextBuilder.js";
import { renderPreviouslySection } from "../../src/services/context/sections/PreviouslyRenderer.js";
import { _resetRedactionConfigCache } from "../../src/utils/redaction.js";
import { TRANSCRIPT_TAIL_INITIAL_BYTES } from "../../src/shared/transcript-parser.js";
import {
  createTimelineDateFormatters,
  formatDate,
  formatDateTime,
  formatTime,
  groupByDate,
} from "../../src/shared/timeline-formatting.js";
import {
  buildHumanTimelineEntries,
  renderAgentTimeline,
} from "../../src/services/context/sections/TimelineRenderer.js";

describe("context-builder-readonly.test.ts", () => {
  const repoRoot = process.cwd();

  const childScript = `
  import { Database } from 'bun:sqlite';
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { generateContext } from './src/services/context/ContextBuilder.ts';
  import { ModeManager } from './src/services/domain/ModeManager.ts';
  ModeManager.getInstance().loadMode('code');
  const dbPath = process.env.CLAUDE_MEM_DATA_DIR + '/claude-mem.db';
  if (process.env.READONLY_CASE === 'missing') {
    const text = await generateContext({ projects: ['readonly-parent'] });
    console.log(JSON.stringify({ text, exists: await Bun.file(dbPath).exists() }));
    process.exit(0);
  }

  const store = new SessionStore(dbPath);
  const parentSession = store.createSDKSession('native-content', 'readonly-parent', 'native prompt');
  store.ensureMemorySessionIdRegistered(parentSession, 'native-memory');
  store.storeObservation('native-memory', 'readonly-parent', {
    type: 'discovery', title: 'NATIVE_READONLY_RECORD', subtitle: null,
    facts: [], narrative: 'native narrative', concepts: ['how-it-works'],
    files_read: [], files_modified: [],
  }, 1, 0, 1_700_000_000_000);
  const adoptedSession = store.createSDKSession('adopted-content', 'readonly-child', 'adopted prompt');
  store.ensureMemorySessionIdRegistered(adoptedSession, 'adopted-memory');
  store.storeObservation('adopted-memory', 'readonly-child', {
    type: 'discovery', title: 'ADOPTED_READONLY_RECORD', subtitle: null,
    facts: [], narrative: 'adopted narrative', concepts: ['how-it-works'],
    files_read: [], files_modified: [],
  }, 1, 0, 1_700_000_000_001);
  store.db.prepare('UPDATE observations SET merged_into_project = ? WHERE title = ?').run('readonly-parent', 'ADOPTED_READONLY_RECORD');
  store.close();

  if (process.env.READONLY_CASE === 'statement-lifecycle') {
    const statements = [];
    const prepare = Database.prototype.prepare;
    Database.prototype.prepare = function (...args) {
      const statement = prepare.apply(this, args);
      statements.push(statement);
      return statement;
    };
    try {
      const renders = [];
      for (let index = 0; index < 3; index++) {
        const text = await generateContext({ projects: ['readonly-parent'] });
        renders.push({ text, queries: statements.length, unfinalized: statements.filter(statement => statement.toString() !== '').length });
      }
      console.log(JSON.stringify({ renders }));
    } finally {
      Database.prototype.prepare = prepare;
      for (const statement of statements) statement.finalize();
    }
    process.exit(0);
  }

  const writer = new Database(dbPath);
  const before = {
    schema: (writer.prepare('SELECT COUNT(*) as count FROM schema_versions').get() as { count: number }).count,
    observations: (writer.prepare('SELECT COUNT(*) as count FROM observations').get() as { count: number }).count,
    summaries: (writer.prepare('SELECT COUNT(*) as count FROM session_summaries').get() as { count: number }).count,
  };
  writer.run('BEGIN IMMEDIATE');
  writer.prepare(
    'INSERT INTO observations ('
      + 'memory_session_id, project, text, type, title, subtitle, facts, narrative, '
      + 'concepts, files_read, files_modified, prompt_number, discovery_tokens, '
      + 'created_at, created_at_epoch'
      + ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    'native-memory',
    'readonly-parent',
    'uncommitted text',
    'discovery',
    'UNCOMMITTED_READONLY_RECORD',
    null,
    '[]',
    'uncommitted narrative',
    '["how-it-works"]',
    '[]',
    '[]',
    1,
    0,
    '2023-11-14T22:13:22.000Z',
    1_700_000_002_000,
  );
  const writerPending = (writer.prepare('SELECT COUNT(*) as count FROM observations WHERE title = ?').get('UNCOMMITTED_READONLY_RECORD') as { count: number }).count;
  const text = await generateContext({ projects: ['readonly-parent'] });
  const committedReader = new Database(dbPath, { readonly: true, create: false });
  const visible = {
    schema: (committedReader.prepare('SELECT COUNT(*) as count FROM schema_versions').get() as { count: number }).count,
    observations: (committedReader.prepare('SELECT COUNT(*) as count FROM observations').get() as { count: number }).count,
    summaries: (committedReader.prepare('SELECT COUNT(*) as count FROM session_summaries').get() as { count: number }).count,
    pendingRows: (committedReader.prepare('SELECT COUNT(*) as count FROM observations WHERE title = ?').get('UNCOMMITTED_READONLY_RECORD') as { count: number }).count,
  };
  committedReader.close();
  writer.run('ROLLBACK');
  const after = {
    schema: (writer.prepare('SELECT COUNT(*) as count FROM schema_versions').get() as { count: number }).count,
    observations: (writer.prepare('SELECT COUNT(*) as count FROM observations').get() as { count: number }).count,
    summaries: (writer.prepare('SELECT COUNT(*) as count FROM session_summaries').get() as { count: number }).count,
  };
  const integrity = (writer.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
  writer.close();
  console.log(JSON.stringify({ text, before, writerPending, visible, after, integrity }));
`;

  function runChild(dataDir: string, extraEnv: Record<string, string>): Record<string, any> {
    const result = Bun.spawnSync([process.execPath, "-e", childScript], {
      cwd: repoRoot,
      env: {
        ...process.env,
        CLAUDE_MEM_DATA_DIR: dataDir,
        CLAUDE_CONFIG_DIR: dataDir,
        CLAUDE_MEM_MODES_DIR: join(repoRoot, "modes"),
        ...extraEnv,
      },
    });
    if (result.exitCode !== 0) {
      throw new Error(new TextDecoder().decode(result.stderr));
    }
    return JSON.parse(new TextDecoder().decode(result.stdout).trim());
  }

  describe("context database ownership", () => {
    it("releases all query statements on repeated read-only context renders", () => {
      const dataDir = mkdtempSync(join(tmpdir(), "claude-mem-context-"));
      try {
        const result = runChild(dataDir, {
          READONLY_CASE: "statement-lifecycle",
        });
        expect(result.renders).toHaveLength(3);
        for (const render of result.renders) {
          expect(render.text).toContain("NATIVE_READONLY_RECORD");
          expect(render.text).toContain("ADOPTED_READONLY_RECORD");
          expect(render.queries).toBeGreaterThan(0);
          expect(render.unfinalized).toBe(0);
        }
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });

    it("does not create a database for an absent context store", () => {
      const dataDir = mkdtempSync(join(tmpdir(), "claude-mem-context-"));
      try {
        const result = runChild(dataDir, { READONLY_CASE: "missing" });
        expect(result.text).toBe("");
        expect(result.exists).toBe(false);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });

    it("reads committed native and adopted records without changing database state", () => {
      const dataDir = mkdtempSync(join(tmpdir(), "claude-mem-context-"));
      try {
        const result = runChild(dataDir, {});
        expect(result.text).toContain("NATIVE_READONLY_RECORD");
        expect(result.text).toContain("ADOPTED_READONLY_RECORD");
        expect(result.text).not.toContain("UNCOMMITTED_READONLY_RECORD");
        expect(result.writerPending).toBe(1);
        expect(result.visible).toEqual({ ...result.before, pendingRows: 0 });
        expect(result.after).toEqual(result.before);
        expect(result.integrity).toBe("ok");
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });
  });
});

describe("context-cache-lifecycle.test.ts", () => {
  const fixture = String.raw`
  import { ContextCacheService } from './src/services/worker/ContextCacheService.ts';
  import { contextCacheKeys, readContextCache } from './src/shared/context-cache.ts';
  import { emitContextInvalidation } from './src/shared/context-invalidation.ts';
  const keys = contextCacheKeys(['lifecycle'], 'claude', false);
  const other = contextCacheKeys(['other'], 'claude', false);
  const outcome = {};
  for (const action of ['stop', 'evict', 'replace', 'replace-reject']) {
    let release; const gate = new Promise(resolve => release = resolve);
    let began; const started = new Promise(resolve => began = resolve);
    const service = new ContextCacheService({ debounceMs: 60000, maxVariants: 1, expandProjectReadKeys: projects => projects,
      renderVariant: async () => {
        began(); await gate;
        if (action === 'replace-reject') throw new Error('old renderer rejected after replacement');
        return { body: 'OLD IN-FLIGHT', cacheable: true };
      }
    });
    service.start(); service.recordLiveRender(keys, { body: 'BEFORE WRITE', cacheable: true });
    emitContextInvalidation({ projects: ['lifecycle'] }, 'observation');
    const flushing = service.flushPendingRenders(); await started;
    if (action === 'stop') service.stop();
    else service.recordLiveRender(other, { body: 'OTHER', cacheable: true }, Date.now() + 1);
    if (action.startsWith('replace')) service.recordLiveRender(keys, { body: 'NEW LIVE', cacheable: true }, Date.now() + 2);
    outcome[action + 'BeforeRelease'] = readContextCache(keys)?.body ?? null;
    release(); await flushing;
    outcome[action] = readContextCache(keys)?.body ?? null;
    service.stop();
  }
  console.log(JSON.stringify(outcome));
`;

  describe("context cache in-flight lifecycle", () => {
    it("does not resurrect stopped or evicted variants, or overwrite or delete a replacement", () => {
      const dir = mkdtempSync(join(tmpdir(), "context-cache-lifecycle-"));
      try {
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../.."),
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
        expect(result.stopBeforeRelease).toBeNull();
        expect(result.stop).toBeNull();
        expect(result.evictBeforeRelease).toBeNull();
        expect(result.evict).toBeNull();
        expect(result.replaceBeforeRelease).toBe("NEW LIVE");
        expect(result.replace).toBe("NEW LIVE");
        expect(result["replace-rejectBeforeRelease"]).toBe("NEW LIVE");
        expect(result["replace-reject"]).toBe("NEW LIVE");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("context-cache-read-scope.test.ts", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  describe("cached context read scope belongs to the accepted body", () => {
    const keys = contextCacheKeys(["scope-order-project"], "claude", false);
    const currentScope = [...keys.projects, "adopted-current"];
    const previousScope = [...keys.projects, "adopted-before-merge"];
    let directory: string;
    let previousDataDir: string | undefined;
    let service: ContextCacheService;
    let expand: () => string[] | Promise<string[]>;
    let render: () => Promise<ContextVariantRender>;
    let renders: number;
    const body = () => readContextCache(keys, Date.now())?.body ?? null;
    const saveCurrent = () =>
      service.recordLiveRender(
        keys,
        { body: "CURRENT BODY", cacheable: true, readKeys: currentScope },
        Date.now(),
        service.removalGenerationNow(),
        service.beginRenderSequence(),
      );
    const removeCurrent = () =>
      emitContextInvalidation({ projects: ["ADOPTED-CURRENT"] }, "deleteObservation", "removal");

    beforeEach(async () => {
      directory = mkdtempSync(join(tmpdir(), "context-read-scope-"));
      previousDataDir = process.env.CLAUDE_MEM_DATA_DIR;
      process.env.CLAUDE_MEM_DATA_DIR = directory;
      expand = () => keys.projects;
      renders = 0;
      render = async () => ({
        body: "REFRESHED BODY",
        cacheable: true,
        readKeys: currentScope,
      });
      service = new ContextCacheService({
        debounceMs: 60_000,
        expandProjectReadKeys: () => expand(),
        renderVariant: () => {
          renders++;
          return render();
        },
      });
      service.start();
      await saveCurrent();
    });

    afterEach(() => {
      service.stop();
      if (previousDataDir === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
      else process.env.CLAUDE_MEM_DATA_DIR = previousDataDir;
      rmSync(directory, { recursive: true, force: true });
    });

    for (const cacheable of [true, false]) {
      it(`a discarded ${cacheable ? "cacheable" : "uncacheable"} live result cannot replace the persisted body's scope`, async () => {
        const staleSequence = service.beginRenderSequence();
        await saveCurrent();
        await service.recordLiveRender(
          keys,
          { body: "OLD BODY", cacheable, readKeys: previousScope },
          Date.now(),
          service.removalGenerationNow(),
          staleSequence,
        );
        expect(body()).toBe("CURRENT BODY");

        removeCurrent();
        expect(body()).toBeNull();
        await service.flushPendingRenders();
        expect(body()).toBe("REFRESHED BODY");
        expect(renders).toBe(1);
      });
    }

    it("a discarded live result cannot prevent an additive write from refreshing the current body", async () => {
      const staleSequence = service.beginRenderSequence();
      await saveCurrent();
      await service.recordLiveRender(
        keys,
        { body: "OLD BODY", cacheable: true, readKeys: previousScope },
        Date.now(),
        service.removalGenerationNow(),
        staleSequence,
      );
      emitContextInvalidation({ projects: ["adopted-current"] }, "storeObservation");
      expect(body()).toBe("CURRENT BODY");
      await service.flushPendingRenders();
      expect(body()).toBe("REFRESHED BODY");
      expect(renders).toBe(1);
    });

    it("a live result overtaken by a removal cannot change the newer body scope", async () => {
      const oldGeneration = service.removalGenerationNow();
      const oldSequence = service.beginRenderSequence();
      emitContextInvalidation("all", "merge-projects", "removal");
      await saveCurrent();
      await service.recordLiveRender(
        keys,
        { body: "BEFORE MERGE", cacheable: true, readKeys: previousScope },
        Date.now(),
        oldGeneration,
        oldSequence,
      );
      expect(body()).toBe("CURRENT BODY");
      removeCurrent();
      expect(body()).toBeNull();
    });

    it("a late asynchronous live scope lookup cannot replace a newer accepted scope", async () => {
      const pending = deferred<string[]>();
      expand = () => pending.promise;
      const old = service.recordLiveRender(
        keys,
        { body: "OLD BODY", cacheable: true },
        Date.now(),
        service.removalGenerationNow(),
        service.beginRenderSequence(),
      );
      await saveCurrent();
      pending.resolve(previousScope);
      await old;
      expect(body()).toBe("CURRENT BODY");
      removeCurrent();
      expect(body()).toBeNull();
    });

    for (const asynchronous of [false, true]) {
      it(`a ${asynchronous ? "pending" : "synchronous"} fallback scope rejected by an unrelated removal cannot change the cached body scope`, async () => {
        const oldGeneration = service.removalGenerationNow();
        const oldSequence = service.beginRenderSequence();
        const pending = deferred<string[]>();
        expand = () => (asynchronous ? pending.promise : previousScope);
        emitContextInvalidation({ projects: ["unrelated-project"] }, "deleteObservation", "removal");
        expect(body()).toBe("CURRENT BODY");
        const old = service.recordLiveRender(
          keys,
          { body: "REJECTED BODY", cacheable: true },
          Date.now(),
          oldGeneration,
          oldSequence,
        );
        pending.resolve(previousScope);
        await old;
        expect(body()).toBe("CURRENT BODY");
        removeCurrent();
        expect(body()).toBeNull();
      });
    }

    it("a queued scope lookup overtaken by a live render leaves that body scope intact", async () => {
      const pending = deferred<string[]>();
      const entered = deferred<void>();
      expand = () => {
        entered.resolve();
        return pending.promise;
      };
      render = async () => ({ body: "OLD QUEUED BODY", cacheable: true });
      emitContextInvalidation("all", "storeObservation");
      const flushing = service.flushPendingRenders();
      await entered.promise;
      await saveCurrent();
      pending.resolve(previousScope);
      await flushing;
      expect(body()).toBe("CURRENT BODY");
      removeCurrent();
      expect(body()).toBeNull();
    });

    it("a queued render retains the scope it actually rendered instead of the earlier lookup", async () => {
      expand = () => previousScope;
      emitContextInvalidation("all", "storeObservation");
      await service.flushPendingRenders();
      expect(body()).toBe("REFRESHED BODY");
      removeCurrent();
      expect(body()).toBeNull();
    });

    it("warming a different session response does not replace a fresh body read scope", async () => {
      await service.warmVariant(keys, previousScope);
      expect(body()).toBe("CURRENT BODY");
      expect(renders).toBe(0);
      removeCurrent();
      expect(body()).toBeNull();
    });

    it("an accepted live render replaces its old scope and still includes the requested project", async () => {
      await service.recordLiveRender(
        keys,
        { body: "NEW SCOPE", cacheable: true, readKeys: ["new-alias"] },
        Date.now(),
        service.removalGenerationNow(),
        service.beginRenderSequence(),
      );
      removeCurrent();
      expect(body()).toBe("NEW SCOPE");
      emitContextInvalidation({ projects: keys.projects }, "deleteObservation", "removal");
      expect(body()).toBeNull();
    });

    it("a queued render without returned scope still uses its expanded keys", async () => {
      expand = () => currentScope;
      render = async () => ({ body: "LEGACY RENDER", cacheable: true });
      emitContextInvalidation("all", "storeObservation");
      await service.flushPendingRenders();
      expect(body()).toBe("LEGACY RENDER");
      removeCurrent();
      expect(body()).toBeNull();
    });

    it("still queues a later render when an additive write touches an in-flight expanded scope", async () => {
      const entered = deferred<void>();
      const pending = deferred<ContextVariantRender>();
      const nextScope = [...keys.projects, "newly-adopted-project"];
      expand = () => nextScope;
      render = async () => {
        if (renders === 1) {
          entered.resolve();
          return pending.promise;
        }
        return {
          body: "AFTER ADDITIVE WRITE",
          cacheable: true,
          readKeys: nextScope,
        };
      };
      emitContextInvalidation("all", "storeObservation");
      const flushing = service.flushPendingRenders();
      await entered.promise;
      emitContextInvalidation({ projects: ["NEWLY-ADOPTED-PROJECT"] }, "storeObservation");
      pending.resolve({
        body: "BEFORE ADDITIVE WRITE",
        cacheable: true,
        readKeys: nextScope,
      });
      await flushing;
      await service.flushPendingRenders();
      expect(renders).toBe(2);
      expect(body()).toBe("AFTER ADDITIVE WRITE");
    });
  });
});

describe("context-cache-render-order.test.ts", () => {
  /**
   * Precomputed SessionStart context: render results are ordered by when a render
   * STARTED, not when it finished.
   *
   * Two renders can be in flight for one variant at once — the live route renders
   * on a SessionStart request, and the debounced queue re-renders after a write.
   * Whichever finished last used to win the file. A live render that began before
   * a write could overwrite the queued render that had already read that write.
   * Since #4830 the live route passes invalidationGenerationAtStart, so the cache
   * re-queued and healed one debounce later, but it served the pre-write body
   * until then and paid for a redundant re-render. A queued render that failed
   * after a newer live render had written could also delete that good file.
   * A per-variant start sequence keeps the newer render's result in every case.
   */

  describe("ContextCacheService render ordering", () => {
    const DEBOUNCE_MS = 20;
    const project = "render-order-proj";
    const keys = contextCacheKeys([project], "claude", false);

    let service: ContextCacheService;
    let tempDir: string;
    let previousDataDir: string | undefined;
    let queuedRenderCount: number;
    /** When set, each queued render waits on it (an in-flight render others can overtake). */
    let renderGate: Promise<void> | null;
    /** Resolved when a queued render has taken its ticket and reached the gate. */
    let signalQueuedRenderEntered: () => void;
    let queuedRenderEntered: Promise<void>;
    /** When set, the next queued render throws after the gate instead of returning. */
    let failNextQueuedRender: boolean;

    const waitPastDebounce = async () => {
      await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_MS * 4));
      await service.flushPendingRenders();
    };

    /** Queue a re-render with a write and wait until it is in flight, blocked on the gate. */
    const startBlockedQueuedRender = async (): Promise<() => void> => {
      let releaseGate = () => {};
      renderGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      queuedRenderEntered = new Promise<void>((resolve) => {
        signalQueuedRenderEntered = resolve;
      });
      emitContextInvalidation("all", "store-observation", "write");
      await queuedRenderEntered;
      return () => {
        renderGate = null;
        releaseGate();
      };
    };

    beforeEach(async () => {
      tempDir = mkdtempSync(join(tmpdir(), "claude-mem-render-order-"));
      previousDataDir = process.env.CLAUDE_MEM_DATA_DIR;
      process.env.CLAUDE_MEM_DATA_DIR = tempDir;
      queuedRenderCount = 0;
      renderGate = null;
      failNextQueuedRender = false;
      signalQueuedRenderEntered = () => {};
      service = new ContextCacheService({
        debounceMs: DEBOUNCE_MS,
        renderVariant: async (): Promise<ContextVariantRender> => {
          signalQueuedRenderEntered();
          if (renderGate) await renderGate;
          if (failNextQueuedRender) {
            failNextQueuedRender = false;
            throw new Error("queued render failed");
          }
          queuedRenderCount++;
          return { body: `queued render #${queuedRenderCount}`, cacheable: true };
        },
        expandProjectReadKeys: (projects) => projects,
      });
      service.start();
      service.recordLiveRender(
        keys,
        { body: "first live render", cacheable: true },
        Date.now(),
        undefined,
        service.beginRenderSequence(),
      );
      await service.flushPendingRenders();
    });

    afterEach(() => {
      service.stop();
      if (previousDataDir === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
      else process.env.CLAUDE_MEM_DATA_DIR = previousDataDir;
      rmSync(tempDir, { recursive: true, force: true });
    });

    it("a live render does not overwrite a queued render that started after it", async () => {
      // The live route takes its ticket before it renders.
      const liveSequence = service.beginRenderSequence();

      // A write lands while that render is in flight; its queued re-render reads
      // the write and finishes first.
      emitContextInvalidation("all", "store-observation", "write");
      await waitPastDebounce();
      const queuedBody = readContextCache(keys, Date.now())?.body;
      expect(queuedBody).toBe("queued render #1");

      // The live render now completes, carrying the body it read before the write.
      service.recordLiveRender(
        keys,
        { body: "live body rendered before the write", cacheable: true },
        Date.now(),
        undefined,
        liveSequence,
      );

      expect(readContextCache(keys, Date.now())?.body).toBe(queuedBody);
    });

    it("a live render carrying invalidationGenerationAtStart is dropped without a redundant re-render", async () => {
      // What the live SessionStart route does: read both generations, then take a ticket.
      const removalGenerationAtRenderStart = service.removalGenerationNow();
      const invalidationGenerationAtStart = service.invalidationGenerationNow();
      const liveSequence = service.beginRenderSequence();

      emitContextInvalidation("all", "store-observation", "write");
      await waitPastDebounce();
      expect(readContextCache(keys, Date.now())?.body).toBe("queued render #1");

      await service.recordLiveRender(
        keys,
        {
          body: "live body rendered before the write",
          cacheable: true,
          invalidationGenerationAtStart,
        },
        Date.now(),
        removalGenerationAtRenderStart,
        liveSequence,
      );

      // The stale body never reaches the file, not even for one debounce interval.
      expect(readContextCache(keys, Date.now())?.body).toBe("queued render #1");
      // The queued render that overtook it already read the write, so no heal is queued.
      await waitPastDebounce();
      expect(queuedRenderCount).toBe(1);
      expect(readContextCache(keys, Date.now())?.body).toBe("queued render #1");
    });

    it("a queued render does not overwrite a live render that started after it", async () => {
      // A write queues a re-render, which takes its ticket and then blocks on the gate.
      const releaseQueuedRender = await startBlockedQueuedRender();

      // A SessionStart request renders after that queued render began, so it sees
      // at least as much as the queued one, and it records first.
      await service.recordLiveRender(
        keys,
        { body: "newer live render", cacheable: true },
        Date.now(),
        undefined,
        service.beginRenderSequence(),
      );
      expect(readContextCache(keys, Date.now())?.body).toBe("newer live render");

      // The queued render finishes last; its older body must not land.
      releaseQueuedRender();
      await service.flushPendingRenders();

      expect(readContextCache(keys, Date.now())?.body).toBe("newer live render");
    });

    it("a queued render that fails does not remove a live render that started after it", async () => {
      failNextQueuedRender = true;
      const releaseQueuedRender = await startBlockedQueuedRender();

      await service.recordLiveRender(
        keys,
        { body: "newer live render", cacheable: true },
        Date.now(),
        undefined,
        service.beginRenderSequence(),
      );
      expect(readContextCache(keys, Date.now())?.body).toBe("newer live render");

      // The queued render rejects; the newer live file is still correct, so it stays.
      releaseQueuedRender();
      await service.flushPendingRenders();

      expect(readContextCache(keys, Date.now())?.body).toBe("newer live render");
    });

    it("a queued render that fails with nothing newer on disk still removes the file", async () => {
      failNextQueuedRender = true;
      emitContextInvalidation("all", "store-observation", "write");
      await waitPastDebounce();

      // The pre-write file would now be wrong; the hook must take the live path.
      expect(readContextCache(keys, Date.now())).toBeNull();
    });

    it("a later render still replaces the file", async () => {
      emitContextInvalidation("all", "store-observation", "write");
      await waitPastDebounce();
      expect(readContextCache(keys, Date.now())?.body).toBe("queued render #1");

      // A live render that started after that queued render is the newest body.
      await service.recordLiveRender(
        keys,
        { body: "newest live render", cacheable: true },
        Date.now(),
        undefined,
        service.beginRenderSequence(),
      );
      expect(readContextCache(keys, Date.now())?.body).toBe("newest live render");

      // And a write after that still re-renders normally.
      emitContextInvalidation("all", "store-observation", "write");
      await waitPastDebounce();
      expect(readContextCache(keys, Date.now())?.body).toBe("queued render #2");
    });
  });
});

describe("context-cache-work-state.test.ts", () => {
  // A work-state write to a list SessionStart shows takes the cached block down at

  // once, so the next SessionStart (auto-clear's fresh conversation) reads the new

  // lists live instead of a block rendered before the write. Other additive

  // writes, and work-state lists the section never shows, keep serving the block.

  const fixture = String.raw`
  import { ContextCacheService } from './src/services/worker/ContextCacheService.ts';
  import { contextCacheKeys, readContextCache } from './src/shared/context-cache.ts';
  import { emitContextInvalidation } from './src/shared/context-invalidation.ts';
  const keys = contextCacheKeys(['ws-proj'], 'claude', false);
  const outcome = {};
  const cases = {
    observation: () => emitContextInvalidation({ projects: ['ws-proj'] }, 'observation'),
    workState: () => emitContextInvalidation({ projects: ['ws-proj'] }, 'appendWorkStateEntry', 'additive', { kinds: ['work_state'], workStateLists: ['auth-refactor'] }),
    workStateNoLists: () => emitContextInvalidation({ projects: ['ws-proj'] }, 'appendWorkStateEntry', 'additive', { kinds: ['work_state'] }),
    hiddenLists: () => emitContextInvalidation('all', 'SharedWorkSync.changed', 'additive', { kinds: ['work_state'], workStateLists: ['__my_work_v1:records', 'my-rules'] }),
    otherProject: () => emitContextInvalidation({ projects: ['elsewhere'] }, 'appendWorkStateEntry', 'additive', { kinds: ['work_state'], workStateLists: ['auth-refactor'] }),
  };
  for (const [name, emit] of Object.entries(cases)) {
    const service = new ContextCacheService({ debounceMs: 60000, expandProjectReadKeys: projects => projects,
      renderVariant: async () => ({ body: 'RERENDERED', cacheable: true, readKeys: ['ws-proj'] }),
    });
    service.start();
    await service.recordLiveRender(keys, { body: 'BEFORE WRITE', cacheable: true, readKeys: ['ws-proj'] }, Date.now());
    emit();
    outcome[name] = readContextCache(keys)?.body ?? null;
    service.stop();
  }
  // A render already in flight when the work-state write lands must not write the old lists back.
  {
    let release; const gate = new Promise(resolve => release = resolve);
    let began; const started = new Promise(resolve => began = resolve);
    let renders = 0;
    const service = new ContextCacheService({ debounceMs: 60000, expandProjectReadKeys: projects => projects,
      renderVariant: async () => { renders += 1; if (renders === 1) { began(); await gate; return { body: 'IN-FLIGHT OLD LISTS', cacheable: true, readKeys: ['ws-proj'] }; } return { body: 'NEW LISTS', cacheable: true, readKeys: ['ws-proj'] }; },
    });
    service.start();
    await service.recordLiveRender(keys, { body: 'BEFORE WRITE', cacheable: true, readKeys: ['ws-proj'] }, Date.now());
    emitContextInvalidation({ projects: ['ws-proj'] }, 'observation');
    const flushing = service.flushPendingRenders(); await started;
    cases.workState();
    release(); await flushing;
    outcome.inFlightAfterRelease = readContextCache(keys)?.body ?? null;
    await service.flushPendingRenders();
    outcome.inFlightRerendered = readContextCache(keys)?.body ?? null;
    service.stop();
  }
  console.log(JSON.stringify(outcome));
`;

  describe("context cache and work-state writes", () => {
    it("drops the cached block for a shown work-state list, and keeps it otherwise", () => {
      const dir = mkdtempSync(join(tmpdir(), "context-cache-work-state-"));
      try {
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../.."),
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
        expect(result.observation).toBe("BEFORE WRITE");
        expect(result.workState).toBeNull();
        expect(result.workStateNoLists).toBeNull();
        expect(result.hiddenLists).toBe("BEFORE WRITE");
        expect(result.otherProject).toBe("BEFORE WRITE");
        expect(result.inFlightAfterRelease).not.toBe("IN-FLIGHT OLD LISTS");
        expect(result.inFlightRerendered).toBe("NEW LISTS");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("context-config-observation-filters.test.ts", () => {
  const TYPES_KEY = "CLAUDE_MEM_CONTEXT_OBSERVATION_TYPES";

  const CONCEPTS_KEY = "CLAUDE_MEM_CONTEXT_OBSERVATION_CONCEPTS";

  describe("CLAUDE_MEM_CONTEXT_OBSERVATION_TYPES / _CONCEPTS reach the injection query", () => {
    let modeTypes: string[];
    let modeConcepts: string[];

    beforeAll(() => {
      const mode = ModeManager.getInstance().loadMode("code");
      modeTypes = mode.observation_types.map((t) => t.id);
      modeConcepts = mode.observation_concepts.map((c) => c.id);
    });

    afterEach(() => {
      delete process.env[TYPES_KEY];
      delete process.env[CONCEPTS_KEY];
    });

    // Half one of the defect: loadFromFile only copies keys that exist in
    // DEFAULTS, so a documented setting written to settings.json was dropped
    // before any consumer could read it.
    describe("SettingsDefaultsManager.loadFromFile", () => {
      it("preserves the observation filter keys written to settings.json", () => {
        const dir = mkdtempSync(join(tmpdir(), "claude-mem-settings-"));
        const settingsPath = join(dir, "settings.json");
        writeFileSync(
          settingsPath,
          JSON.stringify({
            [TYPES_KEY]: "bugfix,decision,discovery",
            [CONCEPTS_KEY]: "gotcha",
          }),
          "utf-8",
        );

        try {
          const settings = SettingsDefaultsManager.loadFromFile(settingsPath, false);

          expect(settings[TYPES_KEY]).toBe("bugfix,decision,discovery");
          expect(settings[CONCEPTS_KEY]).toBe("gotcha");
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });
    });

    // Half two: loadContextConfig built both sets from the mode file alone, so
    // even a setting that survived the load never narrowed the injected context.
    describe("loadContextConfig", () => {
      it("honors a configured observation type list", () => {
        process.env[TYPES_KEY] = "bugfix,decision,discovery";

        expect([...loadContextConfig().observationTypes].sort()).toEqual(["bugfix", "decision", "discovery"]);
      });

      it("honors a configured observation concept list", () => {
        process.env[CONCEPTS_KEY] = "gotcha,how-it-works";

        expect([...loadContextConfig().observationConcepts].sort()).toEqual(["gotcha", "how-it-works"]);
      });

      it("tolerates whitespace and empty entries", () => {
        process.env[TYPES_KEY] = " bugfix , ,decision, ";

        expect([...loadContextConfig().observationTypes].sort()).toEqual(["bugfix", "decision"]);
      });

      it("falls back to the active mode lists when the settings are empty", () => {
        process.env[TYPES_KEY] = "";
        process.env[CONCEPTS_KEY] = "";

        const config = loadContextConfig();

        expect([...config.observationTypes].sort()).toEqual([...modeTypes].sort());
        expect([...config.observationConcepts].sort()).toEqual([...modeConcepts].sort());
      });

      // A CLAUDE_MEM_MODE switch leaves the previous mode's ids in settings;
      // matching none of them used to inject "0 obs" over a full database.
      it("falls back to the active mode lists when every configured id belongs to another mode", () => {
        process.env[TYPES_KEY] = "case-holding,issue-pattern";
        process.env[CONCEPTS_KEY] = "rule-statement,exam-trap";

        const config = loadContextConfig();

        expect([...config.observationTypes].sort()).toEqual([...modeTypes].sort());
        expect([...config.observationConcepts].sort()).toEqual([...modeConcepts].sort());
      });

      it("keeps the valid ids and drops stale ones from a mixed list", () => {
        process.env[TYPES_KEY] = "bugfix,case-holding,decision";

        expect([...loadContextConfig().observationTypes].sort()).toEqual(["bugfix", "decision"]);
      });
    });
  });
});

describe("context-query-lifecycle.test.ts", () => {
  const config: ContextConfig = {
    totalObservationCount: 3,
    fullObservationCount: 0,
    sessionCount: 1,
    showReadTokens: false,
    showWorkTokens: false,
    observationTypes: new Set(["discovery"]),
    observationConcepts: new Set(["how-it-works"]),
    fullObservationField: "narrative",
    showLastSummary: true,
    showLastMessage: false,
    mainAgentOnly: false,
  };

  function setup(): SessionStore {
    const store = new SessionStore(":memory:");
    const session = store.createSDKSession("context-content", "app", "prompt");
    store.ensureMemorySessionIdRegistered(session, "context-memory");
    store.storeObservation(
      "context-memory",
      "app",
      {
        type: "discovery",
        title: "Context record",
        subtitle: null,
        facts: [],
        narrative: "Context narrative",
        concepts: ["how-it-works"],
        files_read: [],
        files_modified: [],
      },
      1,
      0,
      1_700_000_000_000,
    );
    store.storeSummary(
      "context-memory",
      "app",
      {
        request: "Context summary",
        investigated: "i",
        learned: "l",
        completed: "c",
        next_steps: "n",
        notes: null,
      },
      1,
      0,
      1_700_000_000_000,
    );
    return store;
  }

  function captureStatements(db: Database) {
    const statements: Statement[] = [];
    const prepare = db.prepare.bind(db);
    const spy = spyOn(db, "prepare").mockImplementation(((...args) => {
      const statement = prepare(...args);
      // Retain the native statements so GC cannot hide a missing finalize().
      statements.push(statement);
      return statement;
    }) as typeof db.prepare);
    return {
      statements,
      cleanup() {
        spy.mockRestore();
        for (const statement of statements) statement.finalize();
      },
    };
  }

  describe("context query statement ownership", () => {
    it("releases read-key, observation, summary and count statements while keeping the shared connection open", () => {
      const store = setup();
      const captured = captureStatements(store.db);
      try {
        const projects = projectReadKeys(store.db, ["app"]);
        expect(queryObservationsMulti(store, projects, config).map((row) => row.title)).toEqual(["Context record"]);
        expect(querySummariesMulti(store, projects, config).map((row) => row.request)).toEqual(["Context summary"]);
        expect(countObservationsByProjects(store, projects)).toBe(1);
        expect(captured.statements).toHaveLength(4);
        expect(captured.statements.map((statement) => statement.toString() === "")).toEqual([true, true, true, true]);
        store.db.exec("SELECT 1");
      } finally {
        captured.cleanup();
        store.close();
      }
    });

    it("releases work-state read statements and preserves the checkout scope", () => {
      const store = setup();
      store.appendWorkStateEntry({
        project: "app",
        listName: "next",
        fields: { status: "open" },
      });
      const captured = captureStatements(store.db);
      try {
        expect(
          store.getWorkStateEntries(["app"]).map((entry) => ({
            scope: entry.scope_project,
            fields: entry.fields,
          })),
        ).toEqual([{ scope: "app", fields: { status: "open" } }]);
        expect(captured.statements).toHaveLength(2);
        expect(captured.statements.map((statement) => statement.toString() === "")).toEqual([true, true]);
        store.db.exec("SELECT 1");
      } finally {
        captured.cleanup();
        store.close();
      }
    });

    it("releases the newest-observations statement", () => {
      const store = setup();
      const captured = captureStatements(store.db);
      try {
        expect(queryObservationsNewest(store, config, { limit: 3, projects: ["app"] }).map((row) => row.title)).toEqual(
          ["Context record"],
        );
        expect(captured.statements).toHaveLength(1);
        expect(captured.statements[0].toString()).toBe("");
        store.db.exec("SELECT 1");
      } finally {
        captured.cleanup();
        store.close();
      }
    });

    it("releases every statement when project keys require multiple batches", () => {
      const store = setup();
      const captured = captureStatements(store.db);
      try {
        const projects = ["app", ...Array.from({ length: 250 }, (_, index) => `other-${index}`)];
        expect(queryObservationsMulti(store, projects, config).map((row) => row.title)).toEqual(["Context record"]);
        expect(querySummariesMulti(store, projects, config).map((row) => row.request)).toEqual(["Context summary"]);
        expect(captured.statements).toHaveLength(4);
        expect(captured.statements.map((statement) => statement.toString() === "")).toEqual([true, true, true, true]);
        store.db.exec("SELECT 1");
      } finally {
        captured.cleanup();
        store.close();
      }
    });

    it("releases the observation statement after an execution error", () => {
      const store = setup();
      const captured = captureStatements(store.db);
      try {
        // SQLite raises "datatype mismatch" when it steps a non-integer LIMIT.
        const limit = "not-a-number" as unknown as number;
        expect(() => queryObservationsNewest(store, config, { limit, projects: ["app"] })).toThrow(/datatype mismatch/);
        expect(captured.statements).toHaveLength(1);
        expect(captured.statements[0].toString()).toBe("");
        store.db.exec("SELECT 1");
      } finally {
        captured.cleanup();
        store.close();
      }
    });
  });
});

describe("context-read-results.test.ts", () => {
  const seedScript = `
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  const store = new SessionStore(process.env.CLAUDE_MEM_DATA_DIR + '/claude-mem.db');
  const seed = (id, project, title, target, epoch = 1700000000000) => {
    const session = store.createSDKSession('content-' + id, project, 'prompt');
    store.ensureMemorySessionIdRegistered(session, id);
    store.storeObservation(id, project, {
      type: 'discovery', title, subtitle: null, facts: [], narrative: title,
      concepts: ['how-it-works'], files_read: [], files_modified: [],
    }, 1, 0, epoch);
    if (target) store.db.query('UPDATE observations SET merged_into_project = ? WHERE memory_session_id = ?').run(target, id);
  };
  seed('direct', 'folder', 'DIRECT_CONTEXT_RECORD', null);
  seed('merged', 'legacy', 'MERGED_CONTEXT_RECORD', 'acme/app');
  seed('unrelated', 'other', 'UNRELATED_CONTEXT_RECORD', null);
  seed('older', 'folder', 'OLDER_CONTEXT_RECORD', null, 1699999999000);
  store.appendWorkStateEntry({ project: 'folder', listName: 'next', fields: { step: 1 } });
  store.appendWorkStateEntry({ project: 'acme/app', listName: 'next', fields: { step: 2 } });
  store.appendWorkStateEntry({ project: 'legacy', listName: 'next', fields: { status: 'open' } });
  store.close();
`;

  const readScript = `
  import { ModeManager } from './src/services/domain/ModeManager.ts';
  import { generateContextWithStats } from './src/services/context/ContextBuilder.ts';
  import { ContextReadWorkerClient } from './src/services/context/ContextReadWorkerClient.ts';
  import { loadContextConfig } from './src/services/context/ContextConfigLoader.ts';
  ModeManager.getInstance().loadMode('code');
  const reader = new ContextReadWorkerClient();
  const projects = ['folder', 'acme/app'];
  const input = { projects, cwd: '/context/acme/app', timePlaceholders: true, includePriorMessage: false };
  try {
    const keys = await reader.readKeys(projects);
    const state = await reader.workState(projects);
    const present = await reader.hasObservations(projects);
    const absent = await reader.hasObservations(['never-seen']);
    const mode = ModeManager.getInstance().getActiveMode();
    const discovery = mode.observation_types.find(type => type.id === 'discovery');
    if (!discovery) throw new Error('Fixture mode has no discovery type');
    discovery.emoji = 'ⓓ';
    const config = loadContextConfig();
    config.totalObservationCount = 2;
    const inline = await generateContextWithStats(input, false, { config });
    const isolated = await reader.render({ context: input, forHuman: false, mode, config });
    const dispatched = await generateContextWithStats(input, false, { execution: 'worker', reader, config });
    console.log(JSON.stringify({
      keys: keys.sort(), scopes: state.map(entry => entry.scope_project ?? entry.project),
      present, absent,
      sameStats: JSON.stringify(inline.stats) === JSON.stringify(isolated.stats), text: isolated.text, inlineText: inline.text, dispatchedText: dispatched.text,
    }));
  } finally {
    await reader.close();
  }
`;

  describe("isolated context read results", () => {
    it("preserves aliases, merged records, work-state scopes and the inline context bytes", () => {
      const directory = mkdtempSync(join(tmpdir(), "claude-mem-reader-results-"));
      const env = {
        ...process.env,
        CLAUDE_MEM_DATA_DIR: directory,
        CLAUDE_CONFIG_DIR: directory,
        CLAUDE_MEM_MODES_DIR: join(process.cwd(), "modes"),
        CLAUDE_MEM_TELEMETRY_ENABLED: "false",
      };
      try {
        for (const script of [seedScript, readScript]) {
          const child = Bun.spawnSync([process.execPath, "-e", script], {
            cwd: process.cwd(),
            env,
          });
          if (child.exitCode !== 0) throw new Error(new TextDecoder().decode(child.stderr));
          if (script !== readScript) continue;
          const result = JSON.parse(new TextDecoder().decode(child.stdout).trim().split("\n").at(-1)!);
          expect(result.keys).toEqual(["acme/app", "folder", "legacy"]);
          expect(result.scopes).toEqual(["acme/app", "acme/app", "legacy"]);
          expect(result.present).toBe(true);
          expect(result.absent).toBe(false);
          expect(result.text).toBe(result.inlineText);
          expect(result.dispatchedText).toBe(result.inlineText);
          expect(result.sameStats).toBe(true);
          expect(result.text).toContain("DIRECT_CONTEXT_RECORD");
          expect(result.text).toContain("MERGED_CONTEXT_RECORD");
          expect(result.text).toContain("ⓓ DIRECT_CONTEXT_RECORD");
          expect(result.text).not.toContain("OLDER_CONTEXT_RECORD");
          expect(result.text).not.toContain("UNRELATED_CONTEXT_RECORD");
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }, 20_000);
  });
});

describe("context-read-routes.test.ts", () => {
  const routeScript = `
  import express from './src/services/server/http.ts';
  import { mkdirSync, writeFileSync } from 'node:fs';
  import { join } from 'node:path';
  import { ModeManager } from './src/services/domain/ModeManager.ts';
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { SearchRoutes } from './src/services/worker/http/routes/SearchRoutes.ts';
  import { ContextCacheService } from './src/services/worker/ContextCacheService.ts';
  import { ContextReadWorkerClient } from './src/services/context/ContextReadWorkerClient.ts';
  import { contextCacheKeys, readContextCache } from './src/shared/context-cache.ts';
  import { resolveRuntimeContext } from './src/services/hooks/runtime-selector.ts';
  const directory = process.env.CLAUDE_MEM_DATA_DIR;
  writeFileSync(join(directory, 'settings.json'), JSON.stringify({
    CLAUDE_MEM_RUNTIME: process.env.CLAUDE_MEM_RUNTIME,
    CLAUDE_MEM_CONTEXT_SHOW_LAST_MESSAGE: 'false', CLAUDE_MEM_WELCOME_HINT_ENABLED: 'true',
    CLAUDE_MEM_WORK_STATE_ENABLED: 'true', CLAUDE_MEM_WORKER_PORT: '1',
    CLAUDE_MEM_SERVER_URL: 'http://127.0.0.1:1', CLAUDE_MEM_SERVER_API_KEY: 'fixture-key', CLAUDE_MEM_SERVER_PROJECT_ID: 'fixture-project',
  }));
  ModeManager.getInstance().loadMode('code');
  Date.now = () => 1790000000000;
  const store = new SessionStore(join(directory, 'claude-mem.db'));
  store.appendWorkStateEntry({ project: 'app', listName: 'next', fields: { status: 'active', next: 'KEEP_RUNTIME_WORK_STATE' }, createdAtEpoch: 1700000000000 });
  if (process.env.FIXTURE_WITH_OBSERVATIONS === 'true') {
    const session = store.createSDKSession('route-content', 'app', 'route memory');
    store.ensureMemorySessionIdRegistered(session, 'route-memory');
    store.storeObservation('route-memory', 'app', { type: 'discovery', title: 'KEEP_ROUTE_RECORD', subtitle: null,
      facts: [], narrative: 'Route-level isolated memory.', concepts: ['how-it-works'], files_read: [], files_modified: [] }, 1);
  }
  const checkout = join(directory, 'checkout/app'); mkdirSync(checkout, { recursive: true });
  const manager = { getSessionStore: () => store };
  const reader = new ContextReadWorkerClient();
  const cache = new ContextCacheService({
    renderVariant: keys => wired.renderContextVariant(keys),
    expandProjectReadKeys: projects => process.env.FAIL_CACHE_KEYS === 'true'
      ? Promise.reject(new Error('Synthetic cache alias lookup failure'))
      : reader.readKeys(projects),
  });
  const wired = new SearchRoutes(manager, cache, null, reader);
  const inline = new SearchRoutes(manager);
  const wiredApp = express(); wired.setupRoutes(wiredApp);
  const inlineApp = express(); inline.setupRoutes(inlineApp);
  const app = express(); app.use('/wired', wiredApp); app.use('/inline', inlineApp);
  cache.start();
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const query = new URLSearchParams({ cwd: checkout });
    const root = 'http://127.0.0.1:' + server.address().port;
    const before = await fetch(root + '/inline/api/context/inject?' + query);
    const beforeBody = await before.text();
    const response = await fetch(root + '/wired/api/context/inject?' + query);
    const body = await response.text();
    const cached = readContextCache(contextCacheKeys(['app'], undefined, false));
    console.log(JSON.stringify({ runtime: resolveRuntimeContext().runtime, inlineStatus: before.status, status: response.status, body, sameBody: beforeBody === body, cached: Boolean(cached?.body.includes('KEEP_RUNTIME_WORK_STATE')), hasRecord: body.includes('KEEP_ROUTE_RECORD') }));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    cache.stop(); await reader.close(); store.close();
    process.exit(0);
  }
`;

  describe("local context routes with an isolated reader", () => {
    it.each([
      ["worker runtime", "worker", false],
      ["server runtime", "server", false],
      ["server runtime with cache lookup failure", "server", true],
    ] as const)(
      "%s preserves the response",
      (_label, runtime, failCacheKeys) => {
        const directory = mkdtempSync(join(tmpdir(), "claude-mem-reader-routes-"));
        try {
          writeFileSync(
            join(directory, "settings.json"),
            JSON.stringify({
              CLAUDE_MEM_RUNTIME: runtime,
              CLAUDE_MEM_SERVER_URL: "http://127.0.0.1:1",
              CLAUDE_MEM_SERVER_API_KEY: "fixture-key",
              CLAUDE_MEM_SERVER_PROJECT_ID: "fixture-project",
              CLAUDE_MEM_CONTEXT_SHOW_LAST_MESSAGE: "false",
              CLAUDE_MEM_WELCOME_HINT_ENABLED: "true",
              CLAUDE_MEM_WORK_STATE_ENABLED: "true",
            }),
          );
          const result = Bun.spawnSync([process.execPath, "-e", routeScript], {
            cwd: process.cwd(),
            env: {
              ...process.env,
              CLAUDE_MEM_DATA_DIR: directory,
              CLAUDE_CONFIG_DIR: directory,
              CLAUDE_MEM_RUNTIME: runtime,
              CLAUDE_MEM_MODES_DIR: join(process.cwd(), "modes"),
              CLAUDE_MEM_TELEMETRY_ENABLED: "false",
              CLAUDE_MEM_EXCLUDED_PROJECTS: "",
              CLAUDE_MEM_CONTEXT_SHOW_LAST_MESSAGE: "false",
              CLAUDE_MEM_WELCOME_HINT_ENABLED: "true",
              CLAUDE_MEM_WORK_STATE_ENABLED: "true",
              FIXTURE_WITH_OBSERVATIONS: String(runtime === "worker"),
              FAIL_CACHE_KEYS: String(failCacheKeys),
            },
          });
          if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
          const value = JSON.parse(new TextDecoder().decode(result.stdout).trim().split("\n").at(-1)!);
          expect(value.runtime).toBe(runtime);
          expect(value.inlineStatus).toBe(200);
          expect(value.status).toBe(200);
          expect(value.body).toContain("KEEP_RUNTIME_WORK_STATE");
          expect(value.hasRecord).toBe(runtime === "worker");
          if (runtime === "worker") expect(value.body).toContain("KEEP_ROUTE_RECORD");
          else expect(value.body).toContain("This project has no memory yet");
          expect(value.sameBody).toBe(true);
          expect(value.cached).toBe(!failCacheKeys);
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      },
      20_000,
    );
  });
});

describe("context-read-wal-index.test.ts", () => {
  /**
   * #5429: the context reader opens the WAL database read-only. A read-only
   * handle cannot create the -wal or the wal-index (-shm), so when they are
   * missing every read through the worker fails with "unable to open database
   * file" while the writer keeps working. These scenarios drive the real
   * ContextReadWorkerClient against a database in that state, in a data
   * directory the process can write to (the reporter's writer was working).
   */

  function runChild(script: string, dataDir: string): any {
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        CLAUDE_MEM_DATA_DIR: dataDir,
        CLAUDE_CONFIG_DIR: dataDir,
        CLAUDE_MEM_TELEMETRY_ENABLED: "false",
      },
    });
    if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
    return JSON.parse(new TextDecoder().decode(result.stdout).trim().split("\n").at(-1)!);
  }

  const STORE_OBSERVATION = `
  function storeObservation(store, contentId, memoryId, project, title) {
    const session = store.createSDKSession(contentId, project, 'prompt');
    store.ensureMemorySessionIdRegistered(session, memoryId);
    store.storeObservation(memoryId, project, {
      type: 'discovery', title, subtitle: null,
      facts: [], narrative: 'narrative', concepts: [],
      files_read: [], files_modified: [],
    }, 1, 0, 1_700_000_000_000);
  }
`;

  /**
   * A WAL database with one 'app' observation and no -wal or -shm, the state
   * the reporter reproduced with a fresh copy. The last connection's close
   * checkpoints every frame into the database file; some SQLite builds (the
   * macOS system library) still keep the emptied -wal, so remove what is left.
   */

  function seedDatabase(dataDir: string): void {
    runChild(
      `
    import { SessionStore } from './src/services/sqlite/SessionStore.ts';
    ${STORE_OBSERVATION}
    const store = new SessionStore(process.env.CLAUDE_MEM_DATA_DIR + '/claude-mem.db');
    storeObservation(store, 'seed-content', 'seed-memory', 'app', 'SEEDED_RECORD');
    store.db.run('PRAGMA wal_checkpoint(TRUNCATE)');
    store.close();
    console.log(JSON.stringify({ seeded: true }));
  `,
      dataDir,
    );
    for (const suffix of ["-wal", "-shm"]) rmSync(join(dataDir, `claude-mem.db${suffix}`), { force: true });
  }

  /** Add a 'walonly' observation that exists only in the -wal (writer killed before a checkpoint), then lose the -shm. */

  function leaveObservationOnlyInWal(dataDir: string): void {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
    import { SessionStore } from './src/services/sqlite/SessionStore.ts';
    ${STORE_OBSERVATION}
    const store = new SessionStore(process.env.CLAUDE_MEM_DATA_DIR + '/claude-mem.db');
    store.db.run('PRAGMA wal_autocheckpoint = 0');
    storeObservation(store, 'wal-content', 'wal-memory', 'walonly', 'WAL_ONLY_RECORD');
    process.kill(process.pid, 'SIGKILL');
  `,
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          CLAUDE_MEM_DATA_DIR: dataDir,
          CLAUDE_CONFIG_DIR: dataDir,
          CLAUDE_MEM_TELEMETRY_ENABLED: "false",
        },
      },
    );
    if (result.exitCode === 0) throw new Error("writer child should have been killed");
    rmSync(join(dataDir, "claude-mem.db-shm"), { force: true });
    if (!existsSync(join(dataDir, "claude-mem.db-wal"))) throw new Error("seed did not leave a -wal behind");
  }

  /** What a plain read-only open (the reader before #5429) gets from this database. */

  function plainReadonlyOpenError(dataDir: string): string | null {
    return runChild(
      `
    import { Database } from 'bun:sqlite';
    let message = null;
    const db = new Database(process.env.CLAUDE_MEM_DATA_DIR + '/claude-mem.db', { readonly: true, create: false });
    try { db.run('PRAGMA schema_version'); } catch (error) { message = error.message; } finally { db.close(); }
    console.log(JSON.stringify({ message }));
  `,
      dataDir,
    ).message;
  }

  function recoverThenReadThroughWorker(dataDir: string): any {
    return runChild(
      `
    import { Database } from 'bun:sqlite';
    import { ContextReadWorkerClient } from './src/services/context/ContextReadWorkerClient.ts';
    import { openReaderDatabase } from './src/services/sqlite/connection.ts';
    import { logger } from './src/utils/logger.ts';
    const out = {};
    const run = Database.prototype.run;
    const warn = logger.warn;
    const warnings = [];
    let probeFailed = false;
    // Force recovery on SQLite builds that can reopen without missing sidecars.
    Database.prototype.run = function(sql, ...params) {
      if (sql === 'PRAGMA schema_version' && !probeFailed) {
        probeFailed = true;
        throw new Error('unable to open database file');
      }
      return run.call(this, sql, ...params);
    };
    logger.warn = (_category, message) => warnings.push(message);
    try {
      const recovered = openReaderDatabase(process.env.CLAUDE_MEM_DATA_DIR + '/claude-mem.db');
      try {
        out.recoveredTitles = recovered.query('SELECT title FROM observations').all().map(row => row.title);
        try { recovered.run('DELETE FROM observations'); } catch (error) { out.readonlyError = error.message; }
        out.fallbackWarnings = warnings.filter(message => message.includes('Read-only open failed until'));
      } finally { recovered.close(); }
    } finally {
      Database.prototype.run = run;
      logger.warn = warn;
    }
    const reader = new ContextReadWorkerClient();
    try { out.app = await reader.hasObservations(['app']); } catch (error) { out.appError = error.message; }
    try { out.walonly = await reader.hasObservations(['walonly']); } catch (error) { out.walonlyError = error.message; }
    try { out.search = [
      ...await reader.searchObservations(undefined, { project: 'app', limit: 10, orderBy: 'date_desc' }),
      ...await reader.searchObservations(undefined, { project: 'walonly', limit: 10, orderBy: 'date_desc' }),
    ].map(row => row.title); } catch (error) { out.searchError = error.message; }
    await reader.close();
    console.log(JSON.stringify(out));
  `,
      dataDir,
    );
  }

  function withDataDir(prefix: string, body: (dataDir: string) => void): void {
    const dataDir = mkdtempSync(join(tmpdir(), prefix));
    try {
      body(dataDir);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }

  describe("context reader when the -wal and wal-index are missing (#5429)", () => {
    it("reads a WAL database that has neither a -wal nor a -shm", () => {
      withDataDir("claude-mem-reader-no-wal-", (dataDir) => {
        seedDatabase(dataDir);
        // Whether a plain read-only open fails here depends on the SQLite build:
        // the macOS system library (the reporter's, SQLite 3.51.0 on macOS 26)
        // refuses it, while the SQLite Bun embeds on Linux reads it. The probe
        // below exercises recovery on both builds.
        const plainError = plainReadonlyOpenError(dataDir);
        if (process.platform === "darwin") expect(plainError).toContain("unable to open database file");
        const result = recoverThenReadThroughWorker(dataDir);
        expect(result.fallbackWarnings).toHaveLength(1);
        expect(result.readonlyError).toContain("readonly");
        expect(result.recoveredTitles).toContain("SEEDED_RECORD");
        expect(result.appError).toBeUndefined();
        expect(result.app).toBe(true);
        expect(result.walonly).toBe(false);
        expect(result.searchError).toBeUndefined();
        expect(result.search).toContain("SEEDED_RECORD");
      });
    }, 60_000);

    it("reads observations that are only in the -wal when the -shm is gone", () => {
      withDataDir("claude-mem-reader-wal-only-", (dataDir) => {
        seedDatabase(dataDir);
        leaveObservationOnlyInWal(dataDir);
        const result = recoverThenReadThroughWorker(dataDir);
        expect(result.fallbackWarnings).toHaveLength(1);
        expect(result.readonlyError).toContain("readonly");
        expect(result.recoveredTitles).toContain("SEEDED_RECORD");
        expect(result.appError).toBeUndefined();
        expect(result.app).toBe(true);
        // Never checkpointed: only a reader that replays the -wal sees it.
        expect(result.walonlyError).toBeUndefined();
        expect(result.walonly).toBe(true);
        expect(result.recoveredTitles).toContain("WAL_ONLY_RECORD");
        expect(result.searchError).toBeUndefined();
        expect(result.search).toContain("WAL_ONLY_RECORD");
      });
    }, 60_000);

    it("reads a healthy database exactly as before", () => {
      withDataDir("claude-mem-reader-healthy-", (dataDir) => {
        runChild(
          `
        import { SessionStore } from './src/services/sqlite/SessionStore.ts';
        import { ContextReadWorkerClient } from './src/services/context/ContextReadWorkerClient.ts';
        ${STORE_OBSERVATION}
        const store = new SessionStore(process.env.CLAUDE_MEM_DATA_DIR + '/claude-mem.db');
        storeObservation(store, 'seed-content', 'seed-memory', 'app', 'SEEDED_RECORD');
        const reader = new ContextReadWorkerClient();
        const app = await reader.hasObservations(['app']);
        await reader.close();
        store.close();
        if (app !== true) throw new Error('healthy read missed the seeded observation');
        console.log(JSON.stringify({ app }));
      `,
          dataDir,
        );
      });
    }, 60_000);
  });
});

describe("context-read-worker-lifecycle.test.ts", () => {
  function runScenario(script: string): any {
    const directory = mkdtempSync(join(tmpdir(), "claude-mem-reader-lifecycle-"));
    const db = new Database(join(directory, "claude-mem.db"));
    db.exec(`
    CREATE TABLE sdk_sessions(project TEXT);
    CREATE TABLE observations(project TEXT, merged_into_project TEXT);
    CREATE TABLE session_summaries(project TEXT, merged_into_project TEXT);
    INSERT INTO sdk_sessions VALUES ('APP');
    INSERT INTO observations VALUES ('legacy', 'app');
  `);
    db.close();
    try {
      const result = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `
      import { ContextReadWorkerClient } from './src/services/context/ContextReadWorkerClient.ts';
      import { existsSync, unlinkSync } from 'node:fs';
      const reader = new ContextReadWorkerClient();
      try { ${script} } finally { await reader.close(); }
    `,
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: directory,
            CLAUDE_CONFIG_DIR: directory,
            CLAUDE_MEM_TELEMETRY_ENABLED: "false",
          },
        },
      );
      if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
      return JSON.parse(new TextDecoder().decode(result.stdout).trim().split("\n").at(-1)!);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  describe("context reader resource ownership", () => {
    it("bounds a burst to 64 pending reads without changing successful alias results", () => {
      const result = runScenario(`
      const initial = await reader.readKeys(['app']);
      const burst = await Promise.allSettled(Array.from({ length: 65 }, () => reader.readKeys(['app'])));
      console.log(JSON.stringify({
        initial,
        fulfilled: burst.filter(result => result.status === 'fulfilled').map(result => result.value),
        rejected: burst.filter(result => result.status === 'rejected').map(result => result.reason.message),
      }));
    `);
      expect(result.initial).toEqual(["app", "APP", "legacy"]);
      expect(result.fulfilled).toHaveLength(64);
      expect(
        result.fulfilled.every((keys: string[]) => JSON.stringify(keys) === JSON.stringify(["app", "APP", "legacy"])),
      ).toBe(true);
      expect(result.rejected).toEqual(["Context reader queue is full"]);
    }, 20_000);

    it("rejects reads after close and does not create a missing database", () => {
      const result = runScenario(`
      const initial = await reader.readKeys(['app']);
      await reader.close();
      const closed = await reader.readKeys(['app']).then(() => null, error => error.message);
      const path = process.env.CLAUDE_MEM_DATA_DIR + '/claude-mem.db';
      unlinkSync(path);
      const missingReader = new ContextReadWorkerClient();
      try {
        const missing = await missingReader.readKeys(['app']).then(() => null, error => error.message);
        console.log(JSON.stringify({ initial, closed, missing, created: existsSync(path) }));
      } finally { await missingReader.close(); }
    `);
      expect(result.initial).toEqual(["app", "APP", "legacy"]);
      expect(result.closed).toBe("Context reader closed");
      expect(result.missing).toMatch(/open|file|database/i);
      expect(result.created).toBe(false);
    }, 20_000);
  });
});

describe("context-read-worker-timeout.test.ts", () => {
  /**
   * A context-read thread stand-in. `silent` accepts a message and never
   * answers until the test calls answer(). `terminateSettles` false is a terminate() that never resolves,
   * the shape of a reader stuck inside SQLite (#5374).
   */

  class ScriptedWorker {
    readonly messages: ContextReadRequest[] = [];
    terminateCalls = 0;
    private readonly messageListeners: Array<(reply: ContextReadReply) => void> = [];

    constructor(
      private readonly behavior: "silent" | "reply",
      private readonly terminateSettles: boolean,
    ) {}

    postMessage(message: ContextReadRequest): void {
      this.messages.push(message);
      if (this.behavior === "reply") this.answer(message.id);
    }

    answer(id: number): void {
      const reply: ContextReadReply = { id, ok: true, result: ["replaced"] };
      for (const listener of this.messageListeners) listener(reply);
    }

    on(event: "message", listener: (reply: ContextReadReply) => void): void;
    on(event: "error", listener: (error: Error) => void): void;
    on(event: "exit", listener: (code: number) => void): void;
    on(event: "message" | "error" | "exit", listener: (...args: unknown[]) => void): void {
      if (event === "message") this.messageListeners.push(listener as (reply: ContextReadReply) => void);
    }

    ref(): void {}
    unref(): void {}

    terminate(): Promise<number> {
      this.terminateCalls += 1;
      if (!this.terminateSettles) return new Promise(() => {});
      return Promise.resolve(0);
    }
  }

  function rejectionOf(promise: Promise<unknown>): Promise<Error> {
    return promise.then(
      () => {
        throw new Error("expected the read to reject");
      },
      (error: Error) => error,
    );
  }

  describe("context reader deadlines", () => {
    it("rejects every caller when the reader never replies, then reads successfully on a replacement", async () => {
      const workers: ScriptedWorker[] = [];
      const reader = new ContextReadWorkerClient({
        requestTimeoutMs: 40,
        terminateTimeoutMs: 40,
        createWorker: () => {
          // The hung thread's terminate() never settles. The replacement must
          // still answer without waiting for that call.
          const worker = new ScriptedWorker(workers.length === 0 ? "silent" : "reply", workers.length > 0);
          workers.push(worker);
          return worker;
        },
      });

      const started = Date.now();
      const first = rejectionOf(reader.readKeys(["a"]));
      const second = rejectionOf(reader.readKeys(["b"]));
      const [firstError, secondError] = await Promise.all([first, second]);
      expect(firstError.message).toBe("Context reader timed out after 40ms");
      expect(secondError.message).toBe("Context reader timed out after 40ms");
      expect(workers).toHaveLength(1);
      expect(workers[0].terminateCalls).toBe(1);
      expect(workers[0].messages.map((message) => message.method)).toEqual(["readKeys", "readKeys"]);

      await expect(reader.readKeys(["c"])).resolves.toEqual(["replaced"]);
      expect(workers).toHaveLength(2);
      expect(Date.now() - started).toBeLessThan(2_000);

      await reader.close();
      expect(workers[1].terminateCalls).toBe(1);
    });

    it("names the read that ran past the deadline and the time it waited behind an earlier read", async () => {
      const workers: ScriptedWorker[] = [];
      const reader = new ContextReadWorkerClient({
        requestTimeoutMs: 300,
        terminateTimeoutMs: 40,
        createWorker: () => {
          const worker = new ScriptedWorker("silent", true);
          workers.push(worker);
          return worker;
        },
      });

      const reported: ContextReadTimeoutError[] = [];
      reader.setTimeoutListener((error) => reported.push(error));
      const earlier = reader.readKeys(["a"]);
      const stuck = rejectionOf(reader.workState(["a"]));
      await new Promise((resolve) => setTimeout(resolve, 150));
      workers[0].answer(workers[0].messages[0].id);
      await expect(earlier).resolves.toEqual(["replaced"]);

      const error = await stuck;
      expect(error).toBeInstanceOf(ContextReadTimeoutError);
      const timeout = error as ContextReadTimeoutError;
      expect(timeout.message).toBe("Context reader timed out after 300ms");
      expect(timeout.method).toBe("workState");
      expect(timeout.queuedMs).toBeGreaterThanOrEqual(100);
      expect(timeout.runningMs).toBeGreaterThanOrEqual(100);
      expect(timeout.queuedMs + timeout.runningMs).toBeGreaterThanOrEqual(290);
      expect(workers[0].terminateCalls).toBe(1);
      expect(reported).toEqual([timeout]);

      await reader.close();
    });

    it("returns from close() when terminate() never settles", async () => {
      const workers: ScriptedWorker[] = [];
      const reader = new ContextReadWorkerClient({
        requestTimeoutMs: 5_000,
        terminateTimeoutMs: 80,
        createWorker: () => {
          const worker = new ScriptedWorker("silent", false);
          workers.push(worker);
          return worker;
        },
      });

      const rejection = rejectionOf(reader.readKeys(["a"]));
      const started = Date.now();
      await reader.close();
      const elapsed = Date.now() - started;

      expect(elapsed).toBeGreaterThanOrEqual(50);
      expect(elapsed).toBeLessThan(2_000);
      expect(workers[0].terminateCalls).toBe(1);
      await expect(rejection).resolves.toMatchObject({
        message: "Context reader closed",
      });
    });

    it("returns from close() as soon as terminate() settles", async () => {
      const reader = new ContextReadWorkerClient({
        requestTimeoutMs: 5_000,
        terminateTimeoutMs: 5_000,
        createWorker: () => new ScriptedWorker("silent", true),
      });

      const rejection = rejectionOf(reader.readKeys(["a"]));
      const started = Date.now();
      await reader.close();
      expect(Date.now() - started).toBeLessThan(1_000);
      await expect(rejection).resolves.toMatchObject({
        message: "Context reader closed",
      });
    });
  });
});

describe("context-scope-named-projects.test.ts", () => {
  // The worker route and the server-runtime hook name the projects they render.

  // Resolving the cwd's project context on top of that ran `git rev-parse` (plus

  // the remote lookup in git-remote naming mode) on every render, for a result

  // nothing read. With the host's real cwd that is a real git process per render.

  const fixture = String.raw`
  import { join } from 'node:path';
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { generateContextWithStats } from './src/services/context/ContextBuilder.ts';
  import { ModeManager } from './src/services/domain/ModeManager.ts';
  ModeManager.getInstance().loadMode('code');
  const store = new SessionStore(join(process.env.CLAUDE_MEM_DATA_DIR, 'claude-mem.db'));
  const session = store.createSDKSession('named-host', 'named-project', 'prompt');
  store.updateMemorySessionId(session, 'named-observer');
  store.storeObservation('named-observer', 'named-project', { type: 'discovery', title: 'NAMED_PROJECT_ROW', subtitle: null, narrative: 'n', facts: [], concepts: ['how-it-works'], files_read: [], files_modified: [] }, 1);
  store.close();
  // Only the render runs with the recording git first on PATH.
  process.env.PATH = process.env.RECORDING_GIT_DIR + ':' + process.env.PATH;
  const input = { projects: ['named-project'], cwd: process.env.CHECKOUT };
  const model = await generateContextWithStats(input);
  const colored = await generateContextWithStats(input, true);
  console.log(JSON.stringify({ model: model.text, colored: colored.text }));
`;

  describe("context rendered for named projects", () => {
    (process.platform === "win32" ? it.skip : it)("never resolves the cwd project through git", () => {
      const dir = mkdtempSync(join(tmpdir(), "context-named-projects-"));
      try {
        const bin = join(dir, "bin");
        const calls = join(dir, "git-calls.log");
        for (const sub of ["bin", "data", "checkout"]) mkdirSync(join(dir, sub));
        writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$@" >> '${calls}'\nexit 128\n`);
        chmodSync(join(bin, "git"), 0o755);
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../.."),
          env: {
            ...process.env,
            RECORDING_GIT_DIR: bin,
            CHECKOUT: join(dir, "checkout"),
            CLAUDE_MEM_DATA_DIR: join(dir, "data"),
            CLAUDE_CONFIG_DIR: join(dir, "config"),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
        const result = JSON.parse(new TextDecoder().decode(run.stdout).trim().split("\n").at(-1)!);
        expect(result.model).toContain("NAMED_PROJECT_ROW");
        expect(result.colored).toContain("NAMED_PROJECT_ROW");
        expect(existsSync(calls) ? readFileSync(calls, "utf8") : "").toBe("");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("empty-project-scope.test.ts", () => {
  const fixture = String.raw`
  import express from './src/services/server/http.ts';
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { DB_PATH } from './src/shared/paths.ts';
  import { projectReadKeys } from './src/services/sqlite/project-read-keys.ts';
  import { queryObservationsMulti, queryObservationsNewest } from './src/services/context/ObservationCompiler.ts';
  import { SearchRoutes } from './src/services/worker/http/routes/SearchRoutes.ts';
  import { ModeManager } from './src/services/domain/ModeManager.ts';
  ModeManager.getInstance().loadMode('code');
  const store = new SessionStore(DB_PATH);
  for (const [project, title, at] of [['app', 'APP_CONTEXT_RECORD', 1000], ['other', 'OTHER_CONTEXT_RECORD', 2000]]) {
    const session = store.createSDKSession(project, project, 'prompt');
    store.ensureMemorySessionIdRegistered(session, 'memory-' + project);
    store.storeObservation('memory-' + project, project, {
      type: 'discovery', title, subtitle: null, facts: [], narrative: title,
      concepts: ['how-it-works'], files_read: [], files_modified: [],
    }, 1, 0, at);
  }
  const config = { totalObservationCount: 10, fullObservationCount: 0, sessionCount: 0,
    showReadTokens: false, showWorkTokens: false, observationTypes: new Set(['discovery']),
    observationConcepts: new Set(['how-it-works']), fullObservationField: 'narrative',
    showLastSummary: false, showLastMessage: false, mainAgentOnly: false };
  const titles = rows => rows.map(row => row.title);
  const result = {
    empty: titles(queryObservationsMulti(store, [], config)),
    blank: titles(queryObservationsMulti(store, projectReadKeys(store.db, [' ', '\t']), config)),
    explicitEmpty: titles(queryObservationsNewest(store, config, { limit: 10, projects: [] })),
    scoped: titles(queryObservationsNewest(store, config, { limit: 10, projects: [' ', 'app'] })),
  };
  store.close();
  const app = express();
  new SearchRoutes({}).setupRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const base = 'http://127.0.0.1:' + server.address().port;
    for (const [name, project] of [['previewBlank', ' '], ['previewApp', 'app']]) {
      const response = await fetch(base + '/api/context/preview?project=' + encodeURIComponent(project));
      result[name] = { status: response.status, body: await response.text() };
    }
    console.log(JSON.stringify(result));
  } finally { await new Promise(resolve => server.close(resolve)); }
`;

  describe("explicitly empty context project scope", () => {
    it("keeps empty filters empty while preserving a named project", () => {
      const directory = mkdtempSync(join(tmpdir(), "context-empty-scope-"));
      try {
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../.."),
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: join(directory, "data"),
            CLAUDE_CONFIG_DIR: join(directory, "config"),
            CLAUDE_MEM_MODES_DIR: join(import.meta.dir, "../../modes"),
            CLAUDE_MEM_CONTEXT_OBSERVATIONS: "10",
            CLAUDE_MEM_CONTEXT_OBSERVATION_TYPES: "discovery",
            CLAUDE_MEM_CONTEXT_OBSERVATION_CONCEPTS: "how-it-works",
            CLAUDE_MEM_RUNTIME: "worker",
            DO_NOT_TRACK: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
        const result = JSON.parse(new TextDecoder().decode(run.stdout).trim().split("\n").at(-1)!);
        expect(result.scoped).toEqual(["APP_CONTEXT_RECORD"]);
        if (result.previewApp.status !== 200) throw new Error(result.previewApp.body);
        expect(result.previewApp.status).toBe(200);
        expect(result.previewApp.body).toContain("APP_CONTEXT_RECORD");
        expect(result.previewApp.body).not.toContain("OTHER_CONTEXT_RECORD");
        expect(result.previewBlank.status).toBe(200);
        expect(result.previewBlank.body).not.toContain("OTHER_CONTEXT_RECORD");
        expect(result.previewBlank.body).not.toContain("APP_CONTEXT_RECORD");
        expect(result.empty).toEqual([]);
        expect(result.blank).toEqual([]);
        expect(result.explicitEmpty).toEqual([]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  });
});

describe("include-last-message-underscore-path.test.ts", () => {
  // Follow-up to #2401: Claude Code encodes its per-project transcript directory

  // by replacing EVERY non-alphanumeric character with a dash, not only "/" and

  // ".". A real macOS temp cwd is `/var/folders/m8/w_4jf2z.../T/...`, and Claude

  // Code stores its transcript under `-var-folders-m8-w-4jf2z...-T-...` (the "_"

  // becomes "-"). cwdToDashed replaced only "/" and ".", so it left the "_"

  // intact and the transcript directory it built never existed — "Include last

  // message" (and memory-dir resolution) silently no-opped for any cwd component

  // containing "_", a space, or other punctuation.

  //

  // Every expected name below is what Claude Code 2.1.289's own encoder returns.

  describe("cwdToDashed — non-alphanumeric components", () => {
    it("replaces underscores with dashes (matches Claude Code encoding)", async () => {
      const { cwdToDashed } = await import("../../src/services/context/ObservationCompiler.js");
      expect(cwdToDashed("/Users/jane/my_project")).toBe("-Users-jane-my-project");
    });

    it("encodes a real macOS temp cwd exactly as Claude Code does", async () => {
      const { cwdToDashed } = await import("../../src/services/context/ObservationCompiler.js");
      expect(cwdToDashed("/private/var/folders/m8/w_4jf2z54834ck071hw71p280000gn/T/proj")).toBe(
        "-private-var-folders-m8-w-4jf2z54834ck071hw71p280000gn-T-proj",
      );
    });

    it.each([
      ["/Users/john.doe/my-project", "-Users-john-doe-my-project"],
      ["/Users/jane/app", "-Users-jane-app"],
      ["/srv/app.v2.1/src", "-srv-app-v2-1-src"],
    ])("encodes the slash/dot path %s from #2401", async (cwd, expected) => {
      const { cwdToDashed } = await import("../../src/services/context/ObservationCompiler.js");
      expect(cwdToDashed(cwd)).toBe(expected);
    });

    it("turns a space and each UTF-16 half of an emoji into its own dash", async () => {
      const { cwdToDashed } = await import("../../src/services/context/ObservationCompiler.js");
      // Space, the emoji's two surrogate halves, then "/": four dashes in a row.
      expect(cwdToDashed("/Users/jane/my repo 🧠/x")).toBe("-Users-jane-my-repo----x");
      // The shape of a Superset worktree checkout: `.../worktrees/claude-mem 🧠/<name>`.
      expect(cwdToDashed("/Users/jane/.superset/worktrees/claude-mem 🧠/pollen-direction")).toBe(
        "-Users-jane--superset-worktrees-claude-mem----pollen-direction",
      );
    });

    it("cuts a name longer than 200 characters to 200 plus a hash of the raw cwd", async () => {
      const { cwdToDashed } = await import("../../src/services/context/ObservationCompiler.js");
      expect(cwdToDashed("/" + "a".repeat(199))).toBe("-" + "a".repeat(199)); // exactly 200: kept whole
      expect(cwdToDashed("/" + "a".repeat(200))).toBe("-" + "a".repeat(199) + "-b6ymvl");
      expect(cwdToDashed("/srv/" + "deep/".repeat(50) + "repo")).toBe("-srv-" + "deep-".repeat(39) + "-wv1om1");
    });
  });

  // The lookup runs in a child process with its own CLAUDE_CONFIG_DIR, so the

  // transcripts it writes (and the cleanup) never touch a real ~/.claude/projects.

  // Each transcript sits under the literal directory name Claude Code writes.

  const transcriptLookupFixture = String.raw`
  import { mkdirSync, writeFileSync } from 'node:fs';
  import { join } from 'node:path';
  import { getPriorSessionMessages } from './src/services/context/ObservationCompiler.ts';
  const onDiskNameByCwd = {
    '/Users/john.doe/some-project': '-Users-john-doe-some-project',
    '/Users/jane/my_project': '-Users-jane-my-project',
    '/Users/jane/.superset/worktrees/claude-mem \u{1F9E0}/pollen-direction': '-Users-jane--superset-worktrees-claude-mem----pollen-direction',
  };
  const assistantMessageByOnDiskName = {};
  for (const [cwd, onDiskName] of Object.entries(onDiskNameByCwd)) {
    const projectDir = join(process.env.CLAUDE_CONFIG_DIR, 'projects', onDiskName);
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, 'prior-session.jsonl'), JSON.stringify({
      type: 'assistant', message: { content: [{ type: 'text', text: 'Prior reply stored in ' + onDiskName }] },
    }) + '\n');
    assistantMessageByOnDiskName[onDiskName] = getPriorSessionMessages(
      [{ memory_session_id: 'prior-session' }], { showLastMessage: true }, 'current-session', cwd,
    ).assistantMessage;
  }
  console.log(JSON.stringify(assistantMessageByOnDiskName));
`;

  describe("getPriorSessionMessages — cwds Claude Code encodes", () => {
    it("finds the prior transcript for dotted, underscored, and space-and-emoji cwds", () => {
      const dir = mkdtempSync(join(tmpdir(), "claude-mem-cwd-encoding-"));
      try {
        const run = Bun.spawnSync([process.execPath, "-e", transcriptLookupFixture], {
          cwd: join(import.meta.dir, "../.."),
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: join(dir, "data"),
            CLAUDE_CONFIG_DIR: join(dir, "config"),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
        const found = JSON.parse(new TextDecoder().decode(run.stdout).trim().split("\n").at(-1)!);
        expect(found).toEqual({
          "-Users-john-doe-some-project": "Prior reply stored in -Users-john-doe-some-project",
          "-Users-jane-my-project": "Prior reply stored in -Users-jane-my-project",
          "-Users-jane--superset-worktrees-claude-mem----pollen-direction":
            "Prior reply stored in -Users-jane--superset-worktrees-claude-mem----pollen-direction",
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("merged-project-hop.test.ts", () => {
  // Gate P2-4: `project merge repo work` stamps repo's rows merged_into_project=

  // 'work', but rows that were already folded into `repo` (an adopted worktree,

  // say) stay merged into `repo`. SessionStart for `work` reads one hop of that

  // chain, so the merge brings the repository's adopted memory along.

  const repoRoot = process.cwd();

  const childScript = `
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { generateContext } from './src/services/context/ContextBuilder.ts';
  import { ModeManager } from './src/services/domain/ModeManager.ts';
  ModeManager.getInstance().loadMode('code');
  const store = new SessionStore(process.env.CLAUDE_MEM_DATA_DIR + '/claude-mem.db');
  const seed = (memoryId, project, title, epoch, mergedInto) => {
    const sessionDbId = store.createSDKSession('content-' + memoryId, project, 'prompt');
    store.ensureMemorySessionIdRegistered(sessionDbId, memoryId);
    store.storeObservation(memoryId, project, {
      type: 'discovery', title, subtitle: null, facts: [], narrative: title + ' narrative',
      concepts: ['how-it-works'], files_read: [], files_modified: [],
    }, 1, 0, epoch);
    if (mergedInto) {
      store.db.prepare('UPDATE observations SET merged_into_project = ? WHERE title = ?').run(mergedInto, title);
    }
  };
  seed('m-work', 'work', 'WORK_NATIVE_RECORD', 1_700_000_000_000, null);
  seed('m-repo', 'repo', 'REPO_FOLDED_RECORD', 1_700_000_000_001, 'work');
  seed('m-wt', 'repo/feature', 'WORKTREE_ONE_HOP_RECORD', 1_700_000_000_002, 'repo');
  seed('m-other', 'other', 'UNRELATED_RECORD', 1_700_000_000_003, null);
  store.close();
  console.log(JSON.stringify({ text: await generateContext({ projects: ['work'] }) }));
`;

  describe("SessionStart reads one hop of a merge chain (gate P2-4)", () => {
    it("includes rows merged into a project that was itself merged into this one", () => {
      const dataDir = mkdtempSync(join(tmpdir(), "claude-mem-merge-hop-"));
      try {
        const result = Bun.spawnSync([process.execPath, "-e", childScript], {
          cwd: repoRoot,
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: dataDir,
            CLAUDE_CONFIG_DIR: dataDir,
            CLAUDE_MEM_MODES_DIR: join(repoRoot, "modes"),
          },
        });
        if (result.exitCode !== 0) {
          throw new Error(new TextDecoder().decode(result.stderr));
        }
        const { text } = JSON.parse(new TextDecoder().decode(result.stdout).trim()) as { text: string };

        expect(text).toContain("WORK_NATIVE_RECORD");
        expect(text).toContain("REPO_FOLDED_RECORD");
        expect(text).toContain("WORKTREE_ONE_HOP_RECORD");
        expect(text).not.toContain("UNRELATED_RECORD");
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });
  });
});

describe("observer-briefing-health-warning.test.ts", () => {
  // The observer-health banner is written for the primary assistant and ends

  // with an instruction to it. The context builder appended it to EVERY build,

  // including the observer's own session-start briefing, so a model reading that

  // briefing obeyed "tell the user about this outage", replied in prose, and the

  // parser logged "non-XML prose response - ignoring queued batch" and called

  // confirmClaimedMessages() - dropping the batch permanently. Because nothing

  // parsed, lastSuccessAt never advanced and the banner stayed up, so the failure

  // kept itself going after the original cause cleared (#4221).

  const repoRoot = process.cwd();

  const BANNER = "can't save memories";

  let dataDir: string;

  let healthPath: string;

  let rendered: ChildRender;

  beforeAll(() => {
    dataDir = mkdtempSync(join(tmpdir(), "claude-mem-observer-briefing-"));
    healthPath = join(dataDir, "observer-health.json");
    writeFileSync(healthPath, JSON.stringify(unhealthyState()));
    rendered = runChild();
  });

  afterAll(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  function unhealthyState() {
    return {
      consecutiveFailures: 3,
      failingSinceAt: 1_754_700_000_000,
      lastErrorAt: 1_754_700_100_000,
      lastErrorMessage: "Key limit exceeded (monthly limit).",
      lastErrorProvider: "openrouter",
      lastSuccessAt: null,
    };
  }

  interface ChildRender {
    primary: string;
    briefing: string;
    production: string;
  }

  function runChild(): ChildRender {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
    import { generateContext } from './src/services/context/ContextBuilder.ts';
    import { loadSessionStartContext } from './src/services/worker/session/recycle-conversation.ts';
    import { ModeManager } from './src/services/domain/ModeManager.ts';
    ModeManager.getInstance().loadMode('code');
    const primary = await generateContext({ projects: ['observer-briefing-test'] });
    const briefing = await generateContext({ projects: ['observer-briefing-test'], includeHealthWarning: false });
    const production = await loadSessionStartContext(
      { sessionDbId: 1, project: 'observer-briefing-test', platformSource: 'claude' },
      process.cwd(),
    );
    console.log(JSON.stringify({
      primary,
      briefing,
      production,
    }));
  `,
      ],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          CLAUDE_MEM_DATA_DIR: dataDir,
          CLAUDE_CONFIG_DIR: dataDir,
          CLAUDE_MEM_MODES_DIR: join(repoRoot, "modes"),
        },
      },
    );
    if (result.exitCode !== 0) {
      throw new Error(new TextDecoder().decode(result.stderr));
    }
    return JSON.parse(new TextDecoder().decode(result.stdout).trim());
  }

  describe("observer session-start briefing and the health banner", () => {
    it("withholds the banner from the observer's own briefing", () => {
      const { primary, briefing } = rendered;
      // Asserted in the same run: the observer is genuinely unhealthy here, so
      // the empty briefing below is the opt-out working and not a healthy ledger.
      expect(primary).toContain(BANNER);
      expect(primary).toContain("openrouter");
      expect(briefing).not.toContain(BANNER);
      expect(briefing).not.toContain("tell the user");
      expect(briefing).toBe("");
    });

    it("withholds the banner from the briefing the observer actually receives", () => {
      const { primary, production } = rendered;
      // Driven through loadSessionStartContext, the real caller that briefs the
      // observer generation. Deleting `includeHealthWarning: false` from
      // recycle-conversation.ts brings the banner straight back and fails this
      // test; asserting only on a direct builder call would not notice.
      expect(primary).toContain(BANNER);
      expect(production).not.toContain(BANNER);
      expect(production).not.toContain("tell the user");
    });

    it("reports no warning for an opted-out build without consulting the ledger", () => {
      expect(healthWarningForContext({ includeHealthWarning: false }, false)).toBe("");
      expect(healthWarningForContext({ includeHealthWarning: false }, true)).toBe("");
    });
  });
});

describe("prior-context-privacy.test.ts", () => {
  function line(...text: string[]) {
    return JSON.stringify({
      type: "assistant",
      message: { content: text.map((value) => ({ type: "text", text: value })) },
    });
  }

  function fixture(lines: string[], run: (path: string) => void) {
    const directory = mkdtempSync(join(tmpdir(), "claude-mem-prior-privacy-"));
    const path = join(directory, "session.jsonl");
    const transcript = lines.join("\n") + "\n";
    writeFileSync(path, transcript);
    try {
      run(path);
      // Projection must not rewrite the host's raw transcript.
      expect(readFileSync(path, "utf8")).toBe(transcript);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  describe("prior-session context privacy", () => {
    it("removes private blocks across text parts before rendering the previous reply", () => {
      fixture([line("Public answer. <private>hidden", " value</private> Public conclusion.")], (path) => {
        const prior = extractPriorMessages(path);
        expect(prior.assistantMessage).toBe("Public answer.  Public conclusion.");
        for (const human of [false, true]) {
          const rendered = renderPreviouslySection(prior, human).join("\n");
          expect(rendered).not.toContain("hidden");
          expect(rendered).toContain("Public conclusion.");
        }
      });
    });

    it("does not treat a private-only latest reply as usable prior context", () => {
      fixture([line("Earlier public answer"), line("<private>Private latest answer</private>")], (path) => {
        expect(extractPriorMessages(path).assistantMessage).toBe("Earlier public answer");
      });
      fixture([line("<private>Private-only session</private>")], (path) => {
        expect(extractPriorMessages(path).assistantMessage).toBe("");
      });
    });

    it("removes injected memory and persisted output while preserving ordinary prose", () => {
      fixture(
        [
          line(
            "Useful text <claude-mem-context>Old injected memory</claude-mem-context>" +
              "<persisted-output>Raw hidden tool output</persisted-output> <example>Keep this XML</example>",
          ),
        ],
        (path) => {
          expect(extractPriorMessages(path).assistantMessage).toBe("Useful text  <example>Keep this XML</example>");
        },
      );
    });

    it("honors the current opt-in secret redaction setting for raw prior replies", () => {
      const previous = process.env.CLAUDE_MEM_REDACT_ENABLED;
      const fakeKey = "AKIA" + "IOSFODNN7EXAMPLE";
      try {
        fixture([line(`Credential ${fakeKey} was rotated.`)], (path) => {
          process.env.CLAUDE_MEM_REDACT_ENABLED = "true";
          _resetRedactionConfigCache();
          const redacted = extractPriorMessages(path).assistantMessage;
          expect(redacted).not.toContain(fakeKey);
          expect(redacted).toContain("<redacted type='aws_access_key'/>");
          process.env.CLAUDE_MEM_REDACT_ENABLED = "false";
          _resetRedactionConfigCache();
          expect(extractPriorMessages(path).assistantMessage).toContain(fakeKey);
        });
      } finally {
        if (previous === undefined) delete process.env.CLAUDE_MEM_REDACT_ENABLED;
        else process.env.CLAUDE_MEM_REDACT_ENABLED = previous;
        _resetRedactionConfigCache();
      }
    });
  });
});

describe("prior-context-tail-read.test.ts", () => {
  function assistant(text: string) {
    return JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text }] },
    });
  }

  function fixture(run: (path: string) => void) {
    const directory = fs.mkdtempSync(join(tmpdir(), "claude-mem-prior-tail-"));
    try {
      run(join(directory, "session.jsonl"));
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  describe("prior-session transcript reads", () => {
    it("reads only a tail window when the last reply is at the end of a long session", () =>
      fixture((path) => {
        const oldTool = JSON.stringify({
          type: "user",
          message: { content: "x".repeat(8192) },
        });
        fs.writeFileSync(path, `${Array(300).fill(oldTool).join("\n")}\n${assistant("Final answer")}\n`);
        const size = fs.statSync(path).size;
        const readFile = fs.readFileSync;
        const open = fs.openSync;
        const read = fs.readSync;
        const close = fs.closeSync;
        const descriptors = new Set<number>();
        let bytesRead = 0;
        const wholeFileSpy = spyOn(fs, "readFileSync").mockImplementation(((file: any, ...args: any[]) => {
          const result = (readFile as any)(file, ...args);
          if (String(file) === path)
            bytesRead += typeof result === "string" ? Buffer.byteLength(result) : result.byteLength;
          return result;
        }) as any);
        const openSpy = spyOn(fs, "openSync").mockImplementation(((file: any, ...args: any[]) => {
          const fd = (open as any)(file, ...args);
          if (String(file) === path) descriptors.add(fd);
          return fd;
        }) as any);
        const readSpy = spyOn(fs, "readSync").mockImplementation(((fd: number, ...args: any[]) => {
          const count = (read as any)(fd, ...args);
          if (descriptors.has(fd)) bytesRead += count;
          return count;
        }) as any);
        const closeSpy = spyOn(fs, "closeSync").mockImplementation((fd: number) => {
          descriptors.delete(fd);
          return close(fd);
        });
        try {
          expect(extractPriorMessages(path)).toEqual({
            assistantMessage: "Final answer",
          });
          expect(bytesRead).toBeGreaterThan(0);
          expect(bytesRead).toBeLessThan(size / 2);
          expect(descriptors.size).toBe(0);
        } finally {
          closeSpy.mockRestore();
          readSpy.mockRestore();
          openSpy.mockRestore();
          wholeFileSpy.mockRestore();
        }
      }));

    it("joins a large UTF-8 assistant entry across a chunk boundary without losing text", () =>
      fixture((path) => {
        const text = "A useful reply: " + "知識🙂".repeat(40_000);
        fs.writeFileSync(path, `${assistant("Older answer")}\n${assistant(text)}\n`);
        expect(fs.statSync(path).size).toBeGreaterThan(TRANSCRIPT_TAIL_INITIAL_BYTES);
        expect(extractPriorMessages(path).assistantMessage).toBe(text);
      }));

    it("continues past tool-only, reminder-only and malformed trailing entries", () =>
      fixture((path) => {
        const tool = JSON.stringify({
          type: "assistant",
          message: {
            content: [{ type: "tool_use", name: "Bash", input: { command: "true" } }],
          },
        });
        fs.writeFileSync(
          path,
          [
            assistant("Keep this reply"),
            tool,
            JSON.stringify({
              type: "user",
              message: {
                content: "x".repeat(TRANSCRIPT_TAIL_INITIAL_BYTES + 500),
              },
            }),
            assistant("<system-reminder>Internal reminder</system-reminder>"),
            '{"type":"assistant",',
            "",
          ].join("\n"),
        );
        expect(extractPriorMessages(path).assistantMessage).toBe("Keep this reply");
      }));

    it("keeps the existing empty result for missing files and transcripts without text replies", () =>
      fixture((path) => {
        expect(extractPriorMessages(path)).toEqual({ assistantMessage: "" });
        fs.writeFileSync(path, '{"type":"user","message":{"content":"hello"}}\n');
        expect(extractPriorMessages(path)).toEqual({ assistantMessage: "" });
      }));
  });
});

describe("prior-session-path-traversal.test.ts", () => {
  /**
   * `content_session_id` and `memory_session_id` reach the local database from
   * host payloads and synced rows. Either can be used as the last path segment of
   * the prior-session transcript lookup, so a value containing a separator can
   * walk out of the project's transcript directory and read another project's
   * transcript (or any other `.jsonl` file the user can read) into the injected
   * context.
   *
   * The lookup runs in a child process with its own CLAUDE_CONFIG_DIR, so the
   * fixtures and cleanup never touch a real ~/.claude/projects.
   */

  const fixture = String.raw`
  import { mkdirSync, writeFileSync } from 'node:fs';
  import { join } from 'node:path';
  import { getPriorSessionMessages } from './src/services/context/ObservationCompiler.ts';
  const config = process.env.CLAUDE_CONFIG_DIR;
  const projectDir = join(config, 'projects', '-proj');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(config, 'outside'), { recursive: true });
  writeFileSync(join(projectDir, 'valid-session.jsonl'), JSON.stringify({
    type: 'assistant', message: { content: [{ type: 'text', text: 'VALID-REPLY' }] },
  }) + '\n');
  writeFileSync(join(projectDir, 'valid-memory.jsonl'), JSON.stringify({
    type: 'assistant', message: { content: [{ type: 'text', text: 'VALID-MEMORY-REPLY' }] },
  }) + '\n');
  writeFileSync(join(config, 'outside', 'sentinel.jsonl'), JSON.stringify({
    type: 'assistant', message: { content: [{ type: 'text', text: 'LEAKED-SENTINEL' }] },
  }) + '\n');
  // The path an unguarded backslash id resolves to on POSIX: one literal file
  // name inside the project directory. On Windows the same join walks outside,
  // which the sentinel above already covers.
  writeFileSync(join(projectDir, '..\\..\\outside\\sentinel.jsonl'), JSON.stringify({
    type: 'assistant', message: { content: [{ type: 'text', text: 'LEAKED-SENTINEL' }] },
  }) + '\n');
  const configOptions = { showLastMessage: true };
  const valid = getPriorSessionMessages([{ content_session_id: 'valid-session' }], configOptions, 'current', '/proj');
  const validMemory = getPriorSessionMessages([{ content_session_id: null, memory_session_id: 'valid-memory' }], configOptions, 'current', '/proj');
  const slashTraversal = getPriorSessionMessages([{ content_session_id: '../../outside/sentinel' }], configOptions, 'current', '/proj');
  const backslashTraversal = getPriorSessionMessages([{ content_session_id: '..\\..\\outside\\sentinel' }], configOptions, 'current', '/proj');
  const memoryTraversal = getPriorSessionMessages([{ content_session_id: null, memory_session_id: '../../outside/sentinel' }], configOptions, 'current', '/proj');
  console.log(JSON.stringify({ valid, validMemory, slashTraversal, backslashTraversal, memoryTraversal }));
`;

  describe("getPriorSessionMessages — session id is a single path segment", () => {
    it("still reads a normal prior transcript but never walks out through either field", () => {
      const dir = mkdtempSync(join(tmpdir(), "claude-mem-prior-path-"));
      try {
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../.."),
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: join(dir, "data"),
            CLAUDE_CONFIG_DIR: join(dir, "config"),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
        const line = new TextDecoder().decode(run.stdout).trim().split("\n").at(-1)!;
        const result = JSON.parse(line);
        expect(result.valid).toEqual({ assistantMessage: "VALID-REPLY" });
        expect(result.validMemory).toEqual({
          assistantMessage: "VALID-MEMORY-REPLY",
        });
        expect(result.slashTraversal).toEqual({ assistantMessage: "" });
        expect(result.backslashTraversal).toEqual({ assistantMessage: "" });
        expect(result.memoryTraversal).toEqual({ assistantMessage: "" });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("prior-transcript-platform.test.ts", () => {
  // Isolate frozen transcript/data paths and exercise the SQLite-to-render path.

  const fixture = String.raw`
  import { mkdirSync, writeFileSync } from 'node:fs';
  import { join } from 'node:path';
  import { ModeManager } from './src/services/domain/ModeManager.ts';
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { generateContextWithStats } from './src/services/context/ContextBuilder.ts';
  import { cwdToDashed } from './src/services/context/ObservationCompiler.ts';
  ModeManager.getInstance().loadMode('code');
  const cwd = '/owned/mixed-platform-checkout';
  const transcripts = join(process.env.CLAUDE_CONFIG_DIR, 'projects', cwdToDashed(cwd));
  mkdirSync(transcripts, { recursive: true });
  const transcript = (id, text) => writeFileSync(join(transcripts, id + '.jsonl'),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\n');
  const store = new SessionStore(join(process.env.CLAUDE_MEM_DATA_DIR, 'claude-mem.db'));
  const seed = (host, platform, epoch) => {
    const id = store.createSDKSession(host, 'mixed-project', 'prompt', undefined, platform);
    store.updateMemorySessionId(id, 'observer-' + host);
    store.storeObservation('observer-' + host, 'mixed-project', {
      type: 'discovery', title: host + ' observation', subtitle: null, narrative: 'n',
      facts: [], concepts: ['how-it-works'], files_read: [], files_modified: [],
    }, 1, 0, epoch);
  };
  if (process.env.PRIOR_INCLUDE_CLAUDE === 'true') {
    seed('prior-claude', 'claude', 1700000000000);
    transcript('prior-claude', 'EXPECTED_CLAUDE_REPLY');
  }
  seed('newer-codex', 'codex', 1700000060000);
  if (process.env.PRIOR_COLLISION === 'true') transcript('newer-codex', 'UNRELATED_CLAUDE_REPLY');
  seed('active-claude', 'claude', 1700000120000);
  transcript('active-claude', 'CURRENT_SESSION_REPLY');
  store.close();
  const context = await generateContextWithStats({
    projects: ['mixed-project'], cwd, session_id: 'active-claude', includeHealthWarning: false,
  });
  console.log(JSON.stringify(context));
`;

  function run(includeClaude: boolean, collision: boolean): { text: string } {
    const dir = mkdtempSync(join(tmpdir(), "prior-platform-"));
    try {
      mkdirSync(join(dir, "data"));
      writeFileSync(
        join(dir, "data", "settings.json"),
        JSON.stringify({
          CLAUDE_MEM_CONTEXT_SHOW_LAST_MESSAGE: "true",
          CLAUDE_MEM_CONTEXT_FULL_COUNT: "0",
          CLAUDE_MEM_CONTEXT_SHOW_LAST_SUMMARY: "false",
        }),
      );
      const child = Bun.spawnSync([process.execPath, "-e", fixture], {
        cwd: join(import.meta.dir, "../.."),
        env: {
          ...process.env,
          CLAUDE_MEM_DATA_DIR: join(dir, "data"),
          CLAUDE_CONFIG_DIR: join(dir, "config"),
          CLAUDE_MEM_CONTEXT_SHOW_LAST_MESSAGE: "true",
          PRIOR_INCLUDE_CLAUDE: String(includeClaude),
          PRIOR_COLLISION: String(collision),
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15_000,
      });
      if (child.exitCode !== 0) throw new Error(child.stderr.toString());
      return JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  describe("prior transcript candidates respect their host platform", () => {
    for (const collision of [false, true]) {
      it(`finds the prior Claude reply past a newer Codex row (colliding file: ${collision})`, () => {
        const { text } = run(true, collision);
        expect(text).toContain("EXPECTED_CLAUDE_REPLY");
        expect(text).not.toContain("UNRELATED_CLAUDE_REPLY");
        expect(text).not.toContain("CURRENT_SESSION_REPLY");
        // The mixed-platform memory timeline itself keeps every observation.
        expect(text).toContain("newer-codex observation");
        expect(text).toContain("prior-claude observation");
      });
    }

    it("does not interpret a Codex session ID as a Claude transcript when no prior Claude row exists", () => {
      const { text } = run(false, true);
      expect(text).not.toContain("UNRELATED_CLAUDE_REPLY");
      expect(text).not.toContain("CURRENT_SESSION_REPLY");
      expect(text).toContain("newer-codex observation");
    });
  });
});

describe("project-merge-chain.test.ts", () => {
  // Exercise the public merge operation and the same read paths a renamed

  // environment uses. No Chroma process is needed for these SQLite reads.

  const childScript = `
  import { writeFileSync } from 'node:fs';
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { SessionSearch } from './src/services/sqlite/SessionSearch.ts';
  import { mergeProjectInto } from './src/services/infrastructure/ProjectMerge.ts';
  import { generateContext } from './src/services/context/ContextBuilder.ts';
  import { getObservationsByFilePath } from './src/services/sqlite/observations/get.ts';
  import { ModeManager } from './src/services/domain/ModeManager.ts';
  const dataDirectory = process.env.CLAUDE_MEM_DATA_DIR;
  writeFileSync(dataDirectory + '/settings.json', JSON.stringify({ CLAUDE_MEM_CHROMA_ENABLED: 'false' }));
  ModeManager.getInstance().loadMode('code');
  const store = new SessionStore(dataDirectory + '/claude-mem.db');
  const seed = (project, title, mergedInto = null) => {
    const id = store.createSDKSession('content-' + title, project, 'prompt');
    const memory = store.ensureMemorySessionIdRegistered(id, 'memory-' + title);
    store.storeObservation(memory, project, {
      type: 'discovery', title, subtitle: null, facts: [], narrative: title + ' narrative',
      concepts: ['how-it-works'], files_read: ['src/shared.ts'], files_modified: [],
    }, 1, 0, 1_700_000_000_000 + id);
    store.storeSummary(memory, project, {
      request: title.replaceAll('_', ' '), investigated: 'i', learned: 'l', completed: 'c', next_steps: 'n', notes: null,
    }, 1, 0, 1_700_000_000_000 + id);
    if (mergedInto) {
      store.db.query('UPDATE observations SET merged_into_project = ? WHERE memory_session_id = ?').run(mergedInto, memory);
      store.db.query('UPDATE session_summaries SET merged_into_project = ? WHERE memory_session_id = ?').run(mergedInto, memory);
    }
  };
  seed('repo/feature', 'CHAIN_FEATURE');
  seed('repo', 'CHAIN_REPO');
  seed('work', 'CHAIN_WORK');
  seed('portfolio', 'CHAIN_PORTFOLIO');
  seed('partial', 'PARTIAL_ADOPTED', 'repo');
  seed('partial', 'PARTIAL_PRIVATE');
  seed('partial-child', 'PARTIAL_DESCENDANT', 'partial');
  seed('unrelated', 'UNRELATED_RECORD');
  store.close();
  const merges = [];
  for (const [from, into] of [['repo/feature', 'repo'], ['repo', 'work'], ['work', 'portfolio']]) {
    merges.push(await mergeProjectInto({ from, into, dataDirectory }));
  }
  const reader = new SessionStore(dataDirectory + '/claude-mem.db');
  const keys = reader.getProjectReadKeys(['PORTFOLIO']);
  const search = new SessionSearch(reader.db);
  const observations = search.searchObservations(undefined, { projects: keys, limit: 100 }).map(row => row.title).sort();
  const summaries = search.searchSessions(undefined, { projects: keys, limit: 100 }).map(row => row.request).sort();
  const files = getObservationsByFilePath(reader.db, 'src/shared.ts', { projects: ['PORTFOLIO'], limit: 100 })
    .map(row => row.title).sort();
  const storedProjects = reader.db.query('SELECT project, merged_into_project FROM observations ORDER BY id').all();
  reader.close();
  const text = await generateContext({ projects: ['PORTFOLIO'] });
  console.log(JSON.stringify({ keys, observations, summaries, files, text, merges, storedProjects }));
`;

  type ChainResult = {
    keys: string[];
    observations: string[];
    summaries: string[];
    files: string[];
    text: string;
    merges: Array<{
      mergedObservations: number;
      mergedSummaries: number;
      chromaUpdates: number;
    }>;
    storedProjects: Array<{
      project: string;
      merged_into_project: string | null;
    }>;
  };

  describe("recall after repeated whole-project merges", () => {
    let result: ChainResult;
    const expected = ["CHAIN_FEATURE", "CHAIN_PORTFOLIO", "CHAIN_REPO", "CHAIN_WORK", "PARTIAL_ADOPTED"];

    beforeAll(() => {
      const dataDir = mkdtempSync(join(tmpdir(), "claude-mem-merge-chain-"));
      try {
        const env = { ...process.env };
        // The fixture tests project recall with known counts and filters, not
        // the contributor's context preferences. Preserve test tripwires.
        for (const key of Object.keys(env)) if (key.startsWith("CLAUDE_MEM_CONTEXT_")) delete env[key];
        const child = Bun.spawnSync([process.execPath, "-e", childScript], {
          cwd: process.cwd(),
          env: {
            ...env,
            CLAUDE_MEM_DATA_DIR: dataDir,
            CLAUDE_CONFIG_DIR: dataDir,
            CLAUDE_MEM_CHROMA_ENABLED: "false",
            CLAUDE_MEM_MODES_DIR: join(process.cwd(), "modes"),
          },
        });
        if (child.exitCode !== 0) throw new Error(new TextDecoder().decode(child.stderr));
        result = JSON.parse(new TextDecoder().decode(child.stdout).trim());
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });

    it("keeps the original worktree in SessionStart context after three merges", () => {
      for (const title of expected) expect(result.text).toContain(title);
    });

    it("finds observations and summaries through the complete merge chain", () => {
      expect(result.observations).toEqual(expected);
      expect(result.summaries).toEqual(expected.map((title) => title.replaceAll("_", " ")));
      expect(result.keys).toContain("repo/feature");
    });

    it("keeps the original file evidence visible under the final environment", () => {
      expect(result.files).toEqual(expected);
    });

    it("does not promote partial adoptions or their descendants", () => {
      expect(result.keys).not.toContain("partial");
      expect(result.keys).not.toContain("partial-child");
      for (const hidden of ["PARTIAL_PRIVATE", "PARTIAL_DESCENDANT", "UNRELATED_RECORD"]) {
        expect(result.text).not.toContain(hidden);
        expect(result.observations).not.toContain(hidden);
        expect(result.summaries).not.toContain(hidden.replaceAll("_", " "));
        expect(result.files).not.toContain(hidden);
      }
    });

    it("does not flatten stored project identities or replay the merges", () => {
      expect(
        result.merges.map((merge) => [merge.mergedObservations, merge.mergedSummaries, merge.chromaUpdates]),
      ).toEqual([
        [1, 1, 0],
        [1, 1, 0],
        [1, 1, 0],
      ]);
      expect(result.storedProjects.slice(0, 4)).toEqual([
        { project: "repo/feature", merged_into_project: "repo" },
        { project: "repo", merged_into_project: "work" },
        { project: "work", merged_into_project: "portfolio" },
        { project: "portfolio", merged_into_project: null },
      ]);
    });
  });

  function seedAlias(store: SessionStore, id: string, project: string, mergedInto: string): void {
    const session = store.createSDKSession(id, project, "prompt");
    const memory = store.ensureMemorySessionIdRegistered(session, "memory-" + id);
    store.storeObservation(
      memory,
      project,
      {
        type: "discovery",
        title: id,
        subtitle: null,
        facts: [],
        narrative: id,
        concepts: [],
        files_read: [],
        files_modified: [],
      },
      1,
    );
    store.db
      .query("UPDATE observations SET merged_into_project = ? WHERE memory_session_id = ?")
      .run(mergedInto, memory);
  }

  describe("merge-chain closure", () => {
    it("terminates on a reachable cycle without admitting a disconnected cycle", () => {
      const store = new SessionStore(":memory:");
      try {
        seedAlias(store, "one", "one", "TWO");
        seedAlias(store, "two", "two", "ONE");
        seedAlias(store, "other-one", "other-one", "other-two");
        seedAlias(store, "other-two", "other-two", "other-one");
        expect(projectReadKeys(store.db, ["one"]).sort()).toEqual(["ONE", "TWO", "one", "two"]);
        expect(store.db.inTransaction).toBe(false);
      } finally {
        store.close();
      }
    });

    it("promotes a whole source split across destinations discovered at different depths", () => {
      const store = new SessionStore(":memory:");
      try {
        seedAlias(store, "left", "left", "middle");
        seedAlias(store, "middle", "middle", "root");
        seedAlias(store, "right", "right", "root");
        seedAlias(store, "split-left", "split", "left");
        seedAlias(store, "split-right", "split", "right");
        seedAlias(store, "oldest", "oldest", "split");
        expect(projectReadKeys(store.db, ["root"]).sort()).toEqual([
          "left",
          "middle",
          "oldest",
          "right",
          "root",
          "split",
        ]);
      } finally {
        store.close();
      }
    });
  });
});

describe("reinforcement-history-window.test.ts", () => {
  const fixture = String.raw`
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { queryObservationsMulti } from './src/services/context/ObservationCompiler.ts';
  import { isoDay } from './src/services/reinforcement/strength.ts';
  const store = new SessionStore(':memory:');
  const sid = store.createSDKSession('host', 'reinforce-window', 'ask');
  store.ensureMemorySessionIdRegistered(sid, 'memory');
  const now = Date.now(); const DAY = 86400000;
  const make = (title, age) => store.storeObservation('memory', 'reinforce-window', {
    type: 'discovery', title, subtitle: null, narrative: title, facts: [], concepts: ['history-window'], files_read: [], files_modified: []
  }, 1, 0, now - age * DAY).id;
  try {
    const durable = make('TEN_REINFORCEMENTS', 30);
    const competitor = make('NINE_REINFORCEMENTS', 20);
    make('RECENCY_HEAD', 0);
    for (let age = 10; age >= 1; age--) make('TEN_REINFORCEMENTS', age);
    for (let age = 9; age >= 1; age--) make('NINE_REINFORCEMENTS', age);
    const dates = store.db.prepare('SELECT id, reinforcement_dates FROM observations ORDER BY id').all();
    const config = { totalObservationCount: 2, observationTypes: new Set(['discovery']), observationConcepts: new Set(['history-window']), mainAgentOnly: true };
    const ranked = queryObservationsMulti(store, ['reinforce-window'], { ...config, reinforcementAlpha: 1 });
    const legacy = queryObservationsMulti(store, ['reinforce-window'], { ...config, reinforcementAlpha: 0 });
    console.log(JSON.stringify({ dates, durable, competitor, creationDay: isoDay(new Date(now - 30 * DAY)), ranked: ranked.map(o => o.title), legacy: legacy.map(o => o.title) }));
  } finally { store.close(); }
`;

  describe("reinforcement ranking after FIFO history eviction", () => {
    it("counts the oldest retained reinforcement once the creation seed has fallen out", () => {
      const dir = mkdtempSync(join(tmpdir(), "reinforcement-window-"));
      try {
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../.."),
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
        const retained = JSON.parse(
          result.dates.find((o: { id: number }) => o.id === result.durable).reinforcement_dates,
        );
        expect(result.dates).toHaveLength(3); // duplicate write path reinforced rather than inserted
        expect(retained).toHaveLength(10);
        expect(retained).not.toContain(result.creationDay);
        expect(result.ranked).toEqual(["RECENCY_HEAD", "TEN_REINFORCEMENTS"]);
        expect(result.legacy).toEqual(["RECENCY_HEAD", "NINE_REINFORCEMENTS"]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("rules-and-tools-settings.test.ts", () => {
  // The same real context worker handles every render. Settings saves are real

  // HTTP writes, so restarting a hook or resetting its module cache cannot hide

  // a stale settings snapshot in the long-lived renderer.

  const fixture = String.raw`
import express from './src/services/server/http.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ModeManager } from './src/services/domain/ModeManager.ts';
import { SessionStore } from './src/services/sqlite/SessionStore.ts';
import { ContextReadWorkerClient } from './src/services/context/ContextReadWorkerClient.ts';
import { SearchRoutes } from './src/services/worker/http/routes/SearchRoutes.ts';
import { SettingsRoutes } from './src/services/worker/http/routes/SettingsRoutes.ts';
import { WORK_STATE_RULE } from './src/shared/memory-instructions.ts';
const settingsPath = join(process.env.CLAUDE_MEM_DATA_DIR, 'settings.json');
writeFileSync(settingsPath, JSON.stringify({
  CLAUDE_MEM_RUNTIME: 'worker', CLAUDE_MEM_MEMORY_INSTRUCTIONS_ENABLED: 'true',
  CLAUDE_MEM_WORK_STATE_ENABLED: 'true', CLAUDE_MEM_WELCOME_HINT_ENABLED: 'false',
  CLAUDE_MEM_CONTEXT_SHOW_LAST_MESSAGE: 'false',
}));
ModeManager.getInstance().loadMode('code');
const store = new SessionStore(join(process.env.CLAUDE_MEM_DATA_DIR, 'claude-mem.db'));
const sid = store.createSDKSession('rules-host', 'app', 'request');
store.ensureMemorySessionIdRegistered(sid, 'rules-memory');
store.storeObservation('rules-memory', 'app', { type: 'discovery', title: 'RETAINED_MEMORY', subtitle: null,
  facts: [], narrative: 'RETAINED_MEMORY', concepts: ['how-it-works'], files_read: [], files_modified: [] }, 1);
const reader = new ContextReadWorkerClient();
const app = express(); app.use(express.json());
new SearchRoutes({ getSessionStore: () => store }, null, null, reader).setupRoutes(app);
new SettingsRoutes({}).setupRoutes(app);
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const url = 'http://127.0.0.1:' + server.address().port;
const reads = [];
async function render() {
  const response = await fetch(url + '/api/context/inject?project=app');
  if (!response.ok) throw new Error('Context HTTP ' + response.status + ': ' + await response.text());
  const timeline = await response.text();
  const text = readFileSync(join(process.env.CLAUDE_MEM_DATA_DIR, 'RULES-AND-TOOLS.md'), 'utf8');
  const snapshot = { timeline, text, memory: text.includes('# claude-mem memory use'), work: text.includes(WORK_STATE_RULE), threadId: reader.worker.threadId };
  reads.push(snapshot); return snapshot;
}
async function save(enabled) {
  const response = await fetch(url + '/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ CLAUDE_MEM_MEMORY_INSTRUCTIONS_ENABLED: String(enabled) }) });
  if (!response.ok || !(await response.json()).success) throw new Error('Settings save failed');
  return JSON.parse(readFileSync(settingsPath, 'utf8')).CLAUDE_MEM_MEMORY_INSTRUCTIONS_ENABLED;
}
try {
  const initial = await render();
  const savedOff = await save(false);
  const memoryOff = await render();
  // Work-state enablement is file-only. Edit the owned settings document by
  // that supported path and re-render without replacing the context thread.
  const file = JSON.parse(readFileSync(settingsPath, 'utf8'));
  file.CLAUDE_MEM_WORK_STATE_ENABLED = 'false';
  writeFileSync(settingsPath, JSON.stringify(file));
  const bothOff = await render();
  const savedOn = await save(true);
  const memoryOn = await render();
  const restored = JSON.parse(readFileSync(settingsPath, 'utf8'));
  restored.CLAUDE_MEM_WORK_STATE_ENABLED = 'true';
  writeFileSync(settingsPath, JSON.stringify(restored));
  const bothOn = await render();
  console.log(JSON.stringify({ initial, savedOff, memoryOff, bothOff, savedOn, memoryOn, bothOn, threadIds: reads.map(read => read.threadId) }));
} finally {
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  await reader.close(); store.close();
}
`;

  describe("Rules + Tools settings in the persistent context reader", () => {
    let result: any;
    beforeAll(() => {
      const root = mkdtempSync(join(tmpdir(), "cm-rules-tools-settings-"));
      try {
        const env = {
          ...process.env,
          CLAUDE_MEM_DATA_DIR: root,
          CLAUDE_CONFIG_DIR: join(root, "config"),
          CLAUDE_MEM_RUNTIME: "worker",
          CLAUDE_MEM_TELEMETRY_ENABLED: "false",
        };
        delete env.CLAUDE_MEM_MEMORY_INSTRUCTIONS_ENABLED;
        delete env.CLAUDE_MEM_WORK_STATE_ENABLED;
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../.."),
          env,
          stdout: "pipe",
          stderr: "pipe",
          timeout: 30_000,
        });
        if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
        result = JSON.parse(new TextDecoder().decode(run.stdout).trim().split("\n").at(-1)!);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 40_000);

    it("starts with both enabled rules on a real timeline", () => {
      expect(result.initial.memory).toBe(true);
      expect(result.initial.work).toBe(true);
      expect(result.initial.timeline).toContain("RETAINED_MEMORY");
    });

    it("honors a successful HTTP memory-guidance toggle on the next render", () => {
      expect(result.savedOff).toBe("false");
      expect(result.memoryOff.memory).toBe(false);
      expect(result.memoryOff.work).toBe(true);
      expect(result.savedOn).toBe("true");
      expect(result.memoryOn.memory).toBe(true);
    });

    it("honors file-only work-state settings in the same running reader", () => {
      expect(result.bothOff.work).toBe(false);
      expect(result.bothOff.memory).toBe(false);
      expect(result.memoryOn.work).toBe(false);
      expect(result.bothOn.work).toBe(true);
      expect(result.bothOn.memory).toBe(true);
    });

    it("keeps the timeline and format guidance through changes without restarting", () => {
      expect(new Set(result.threadIds).size).toBe(1);
      for (const snapshot of [result.initial, result.memoryOff, result.bothOff, result.memoryOn, result.bothOn]) {
        expect(snapshot.timeline).toContain("RETAINED_MEMORY");
        expect(snapshot.text).toContain("Format: ID TIME TYPE TITLE");
        expect(snapshot.text).toContain("Fetch details: get_observations([IDs])");
      }
    });
  });
});

describe("timeline-date-formatters.test.ts", () => {
  const dates = [
    "2026-03-08T06:59:00Z",
    "2026-03-08T07:00:00Z",
    "2026-11-01T05:59:00Z",
    "2026-11-01T06:00:00Z",
    "2026-11-13T00:00:00Z",
    "2026-11-13T12:00:00Z",
    0,
  ];

  let priorMode: unknown;

  let priorModeId: unknown;

  beforeEach(() => {
    const mode = ModeManager.getInstance();
    priorMode = Reflect.get(mode, "activeMode");
    priorModeId = Reflect.get(mode, "activeModeId");
  });

  afterEach(() => {
    const mode = ModeManager.getInstance();
    Reflect.set(mode, "activeMode", priorMode);
    Reflect.set(mode, "activeModeId", priorModeId);
  });

  function inZone<T>(zone: string, run: () => T): T {
    const previous = process.env.TZ;
    process.env.TZ = zone;
    try {
      return run();
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  }

  const config: ContextConfig = {
    totalObservationCount: 50,
    fullObservationCount: 0,
    sessionCount: 3,
    showReadTokens: false,
    showWorkTokens: false,
    observationTypes: new Set(["discovery"]),
    observationConcepts: new Set(),
    fullObservationField: "narrative",
    showLastSummary: false,
    showLastMessage: false,
    mainAgentOnly: false,
  };

  const timestamp = "2026-11-13T01:34:00Z";

  const timeline: TimelineItem[] = [
    {
      type: "observation",
      data: {
        id: 1,
        memory_session_id: "formatter-test",
        type: "discovery",
        title: "Saved memory",
        subtitle: null,
        narrative: null,
        facts: "[]",
        concepts: "[]",
        files_read: "[]",
        files_modified: "[]",
        discovery_tokens: 0,
        created_at: timestamp,
        created_at_epoch: Date.parse(timestamp),
      },
    },
    {
      type: "summary",
      data: {
        id: 2,
        memory_session_id: "formatter-test",
        request: "Session summary",
        investigated: null,
        learned: null,
        completed: null,
        next_steps: null,
        created_at: timestamp,
        created_at_epoch: Date.parse(timestamp),
        displayEpoch: Date.parse(timestamp),
        displayTime: timestamp,
        shouldShowLink: false,
      },
    },
  ];

  describe("timeline locale formatting", () => {
    for (const zone of ["UTC", "America/New_York", "Europe/Berlin", "Asia/Kolkata", "Pacific/Apia"]) {
      it(`preserves the native locale output and day groups in ${zone}`, () =>
        inZone(zone, () => {
          const cached = createTimelineDateFormatters();
          for (const input of dates) {
            expect(cached.formatDate(input)).toBe(formatDate(input));
            expect(cached.formatTime(input)).toBe(formatTime(input));
            expect(cached.formatDateTime(input)).toBe(formatDateTime(input));
          }
          const rows = dates.map((date, id) => ({
            id,
            date: new Date(date).toISOString(),
          }));
          const nativeGroups = new Map<string, typeof rows>();
          for (const row of rows) {
            const key = formatDate(row.date);
            const group = nativeGroups.get(key) ?? [];
            group.push(row);
            nativeGroups.set(key, group);
          }
          expect([...groupByDate(rows, (row) => row.date, { order: "first-seen" })]).toEqual([...nativeGroups]);
        }));
    }

    it("keeps invalid dates as Invalid Date in every output shape", () => {
      const cached = createTimelineDateFormatters();
      for (const input of ["not a date", Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(cached.formatDate(input)).toBe("Invalid Date");
        expect(cached.formatTime(input)).toBe("Invalid Date");
        expect(cached.formatDateTime(input)).toBe("Invalid Date");
      }
    });

    it("observes a changed default time zone on the next actual timeline render", () => {
      // Other suites replace process.env with a plain object. In Bun, later TZ
      // assignments then no longer update ICU's default zone. Use a fresh process
      // while keeping both renders in that same process to test cache lifetime.
      const result = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `
      import { formatDate, formatTime } from './src/shared/timeline-formatting.ts';
      import { renderAgentTimeline } from './src/services/context/sections/TimelineRenderer.ts';
      import { ModeManager } from './src/services/domain/ModeManager.ts';
      ModeManager.getInstance().loadMode('code');
      const timeline = ${JSON.stringify(timeline)};
      const config = {
        ...${JSON.stringify(config)},
        observationTypes: new Set(['discovery']), observationConcepts: new Set(),
      };
      const render = zone => {
        process.env.TZ = zone;
        return {
          lines: renderAgentTimeline(timeline, new Set(), config).join('\\n'),
          day: formatDate(${JSON.stringify(timestamp)}), time: formatTime(${JSON.stringify(timestamp)}),
        };
      };
      console.log(JSON.stringify({ utc: render('UTC'), pacific: render('America/Los_Angeles') }));
    `,
        ],
        { cwd: process.cwd(), env: { ...process.env, TZ: "UTC" } },
      );
      expect(result.exitCode).toBe(0);
      const { utc, pacific } = JSON.parse(new TextDecoder().decode(result.stdout));
      expect(utc.lines).toContain(utc.day);
      expect(utc.lines).toContain(utc.time);
      expect(pacific.lines).toContain(pacific.day);
      expect(pacific.lines).toContain(pacific.time);
      expect(pacific.day).not.toBe(utc.day);
      expect(pacific.lines).not.toBe(utc.lines);
    });

    it("keeps agent and terminal memory usable when ICU initialization fails", () => {
      ModeManager.getInstance().loadMode("code");
      const Native = Intl.DateTimeFormat;
      Intl.DateTimeFormat = new Proxy(Native, {
        construct() {
          throw new TypeError("failed to initialize DateTimeFormat");
        },
      });
      try {
        const lines = renderAgentTimeline(timeline, new Set(), config).join("\n");
        const entries = buildHumanTimelineEntries(timeline, new Set(), config, "/fixture");
        expect(lines).toContain("2026-11-13");
        expect(lines).toContain("1:34 AM");
        expect(lines).toContain("Saved memory");
        expect(entries).toHaveLength(2);
        expect(entries.every((entry) => entry.day === "2026-11-13")).toBe(true);
        expect(entries.flatMap((entry) => entry.lines).join("\n")).toContain("Session summary");
      } finally {
        Intl.DateTimeFormat = Native;
      }
    });

    it("recovers after a transient formatter initialization failure", () =>
      inZone("America/New_York", () => {
        const expected = formatDate(timestamp);
        const Native = Intl.DateTimeFormat;
        const cached = createTimelineDateFormatters();
        Intl.DateTimeFormat = new Proxy(Native, {
          construct() {
            throw new TypeError("temporary ICU failure");
          },
        });
        try {
          expect(cached.formatDate(timestamp)).toBe("2026-11-13");
        } finally {
          Intl.DateTimeFormat = Native;
        }
        expect(cached.formatDate(timestamp)).toBe(expected);
        expect(expected).not.toBe("2026-11-13");
      }));
  });
});

describe("transcript-cache-lifecycle.test.ts", () => {
  // "Include last message" shows the prior session's final reply, chosen by

  // excluding the session that asks. A cached block is read by any session, so it

  // never carries a reply: with the setting on, the live answer has the reply and

  // the cached block (the hook's fallback while the worker is down) does not.

  // That has to hold for the cache's own re-renders too, not only live requests.

  const fixture = String.raw`
  import { mkdirSync, writeFileSync } from 'node:fs';
  import { join } from 'node:path';
  import { ModeManager } from './src/services/domain/ModeManager.ts';
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { SearchRoutes } from './src/services/worker/http/routes/SearchRoutes.ts';
  import { ContextCacheService } from './src/services/worker/ContextCacheService.ts';
  import { cwdToDashed } from './src/services/context/ObservationCompiler.ts';
  import { contextCacheKeys, listContextCacheFiles, readContextCache } from './src/shared/context-cache.ts';
  import { emitContextInvalidation, noteUserSettingsSaved } from './src/shared/context-invalidation.ts';
  ModeManager.getInstance().loadMode('code');
  const cwd = '/owned/lifecycle-checkout';
  const transcripts = join(process.env.CLAUDE_CONFIG_DIR, 'projects', cwdToDashed(cwd));
  mkdirSync(transcripts, { recursive: true });
  const store = new SessionStore(join(process.env.CLAUDE_MEM_DATA_DIR, 'claude-mem.db'));
  for (const [host, observer, epoch] of [['prior-host', 'prior-observer', Date.now() - 60_000], ['active-host', 'active-observer', Date.now()]]) {
    const id = store.createSDKSession(host, 'project', 'prompt');
    store.updateMemorySessionId(id, observer);
    store.storeObservation(observer, 'project', { type: 'discovery', title: host + ' fact', subtitle: null, narrative: 'n', facts: [], concepts: ['how-it-works'], files_read: [], files_modified: [] }, 1, 0, epoch);
    writeFileSync(join(transcripts, host + '.jsonl'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'REPLY_FROM_' + host }] } }) + '\n');
  }
  let routes;
  const cache = new ContextCacheService({ debounceMs: 1, renderVariant: keys => routes.renderContextVariant(keys), expandProjectReadKeys: keys => store.getProjectReadKeys(keys) });
  routes = new SearchRoutes({ getSessionStore: () => store }, cache);
  let handler;
  routes.setupRoutes({ get: (path, h) => { if (path === '/api/context/inject') handler = h; }, post: () => {}, delete: () => {}, use: () => {} });
  const live = query => new Promise(resolve => {
    const res = { setHeader: () => {}, send: resolve, status: () => res, json: body => resolve(JSON.stringify(body)), headersSent: false };
    handler({ query, get: () => undefined, body: undefined }, res);
  });
  // What a viewer save does (SettingsRoutes): write, note the save, invalidate everything.
  const saveShowLastMessage = async value => {
    writeFileSync(join(process.env.CLAUDE_MEM_DATA_DIR, 'settings.json'), JSON.stringify({ CLAUDE_MEM_CONTEXT_SHOW_LAST_MESSAGE: String(value), CLAUDE_MEM_WELCOME_HINT_ENABLED: 'false' }));
    noteUserSettingsSaved();
    emitContextInvalidation('all', 'settings');
    await cache.flushPendingRenders();
  };
  const keys = contextCacheKeys(['project'], undefined, false, cwd);
  const snapshot = () => ({ variants: cache.knownVariantCount(), files: listContextCacheFiles().length, cached: readContextCache(keys, Date.now())?.body ?? null });

  cache.start();
  await saveShowLastMessage(false);
  const offLive = await live({ projects: 'project', cwd });
  const off = snapshot();
  await saveShowLastMessage(true);
  const onAfterRerender = snapshot();
  for (let index = 0; index < 80; index++) await live({ projects: 'project', cwd, sessionId: 'closed-host-' + index });
  const activeLive = await live({ projects: 'project', cwd, sessionId: 'active-host' });
  await cache.flushPendingRenders();
  const onAfterSessions = snapshot();
  await saveShowLastMessage(false);
  const offAgain = snapshot();
  cache.stop();
  store.close();
  console.log(JSON.stringify({ offLive, off, onAfterRerender, activeLive, onAfterSessions, offAgain }));
`;

  function run(): any {
    const dir = mkdtempSync(join(tmpdir(), "transcript-cache-lifecycle-"));
    try {
      const env: Record<string, string | undefined> = {
        ...process.env,
        CLAUDE_MEM_DATA_DIR: join(dir, "data"),
        CLAUDE_CONFIG_DIR: join(dir, "config"),
      };
      delete env.CLAUDE_MEM_CONTEXT_SHOW_LAST_MESSAGE;
      const result = Bun.spawnSync([process.execPath, "-e", fixture], {
        cwd: join(import.meta.dir, "../.."),
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
      return JSON.parse(new TextDecoder().decode(result.stdout).trim().split("\n").at(-1)!);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function expectOneCachedBlockWithoutReply(snapshot: { variants: number; files: number; cached: string | null }) {
    expect(snapshot.variants).toBe(1);
    expect(snapshot.files).toBe(1);
    expect(snapshot.cached).toContain("active-host fact");
    expect(snapshot.cached).not.toContain("REPLY_FROM_");
  }

  describe("context with the prior reply", () => {
    it("keeps the reply out of the cached block whether the setting is on or off", () => {
      const result = run();
      expect(result.offLive).not.toContain("REPLY_FROM_");
      expectOneCachedBlockWithoutReply(result.off);
      // Turning it on re-renders the cached block, which still has no reply: it
      // was rendered for no session, so any reply in it could be the reader's own.
      expectOneCachedBlockWithoutReply(result.onAfterRerender);
      // Live sessions get the prior reply, never their own, and add no variants.
      expect(result.activeLive).toContain("REPLY_FROM_prior-host");
      expect(result.activeLive).not.toContain("REPLY_FROM_active-host");
      expectOneCachedBlockWithoutReply(result.onAfterSessions);
      expectOneCachedBlockWithoutReply(result.offAgain);
    });
  });
});

describe("transcript-cache-outage.test.ts", () => {
  // Real handler/worker HTTP/cache files. Autostart is disabled before imports;

  // the only listening endpoint is this child-owned loopback Express fixture.

  const fixture = String.raw`
  import express from './src/services/server/http.ts';
  import { mkdirSync, writeFileSync } from 'node:fs';
  import { join } from 'node:path';
  const app = express(); app.use(express.json());
  let healthCalls = 0;
  app.get('/api/health', (_req, res) => { healthCalls++; res.status(503).send('owned unavailable worker'); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  process.env.CLAUDE_MEM_WORKER_PORT = String(server.address().port);
  process.env.CLAUDE_MEM_WORKER_HOST = '127.0.0.1';
  const { ModeManager } = await import('./src/services/domain/ModeManager.ts');
  const { cwdToDashed } = await import('./src/services/context/ObservationCompiler.ts');
  const { getProjectContext } = await import('./src/utils/project-name.ts');
  const { contextCacheKeys, readContextCache, writeContextCache, CONTEXT_CACHE_MAX_AGE_MS } = await import('./src/shared/context-cache.ts');
  const { SessionStore } = await import('./src/services/sqlite/SessionStore.ts');
  const { ContextCacheService } = await import('./src/services/worker/ContextCacheService.ts');
  const { SearchRoutes } = await import('./src/services/worker/http/routes/SearchRoutes.ts');
  ModeManager.getInstance().loadMode('code');
  const cwd = join(process.env.CLAUDE_MEM_DATA_DIR, 'checkout'); mkdirSync(cwd, { recursive: true });
  const projects = getProjectContext(cwd).allProjects, project = projects.at(-1);
  const sharedKeys = contextCacheKeys(projects, 'claude', false, cwd);
  const mode = process.env.CACHE_OUTAGE_MODE;
  const store = new SessionStore(join(process.env.CLAUDE_MEM_DATA_DIR, 'claude-mem.db'));
  let cache, routes, safe, live, known, refreshedBeforeBoot;
  if (mode === 'producer') {
    const session = store.createSDKSession('prior-host', project, 'prompt'); store.updateMemorySessionId(session, 'prior-observer');
    store.storeObservation('prior-observer', project, { type: 'discovery', title: 'MEMORY FROM THE DATABASE', subtitle: null, narrative: 'Useful memory', facts: [], concepts: ['how-it-works'], files_read: [], files_modified: [] }, 1);
    const transcriptDir = join(process.env.CLAUDE_CONFIG_DIR, 'projects', cwdToDashed(cwd)); mkdirSync(transcriptDir, { recursive: true });
    writeFileSync(join(transcriptDir, 'prior-host.jsonl'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'PRIOR HOST REPLY' }] } }) + '\n');
    cache = new ContextCacheService({ debounceMs: 1, renderVariant: keys => routes.renderContextVariant(keys), expandProjectReadKeys: keys => store.getProjectReadKeys(keys) });
    routes = new SearchRoutes({ getSessionStore: () => store }, cache); cache.start(); routes.setupRoutes(app);
    const baseUrl = 'http://127.0.0.1:' + server.address().port;
    for (let index = 0; index < 80; index++) {
      live = await (await fetch(baseUrl + '/api/context/inject?' + new URLSearchParams({ projects: projects.join(','), platformSource: 'claude', cwd, sessionId: 'closed-host-' + index }))).text();
    }
    await cache.flushPendingRenders();
    safe = readContextCache(sharedKeys, Date.now())?.body;
    writeContextCache(sharedKeys, 'STALE SHARED CACHE', Date.now() - CONTEXT_CACHE_MAX_AGE_MS - 1);
    await (await fetch(baseUrl + '/api/context/inject?' + new URLSearchParams({ projects: projects.join(','), platformSource: 'claude', cwd, sessionId: 'new-host' }))).text();
    await cache.flushPendingRenders();
    refreshedBeforeBoot = readContextCache(sharedKeys, Date.now())?.body;
    // The learned variant must survive startup and still render without the reply.
    cache.stop();
    cache = new ContextCacheService({ debounceMs: 1, renderVariant: keys => routes.renderContextVariant(keys), expandProjectReadKeys: keys => store.getProjectReadKeys(keys) });
    cache.start(); await cache.flushPendingRenders();
    known = cache.knownVariantCount();
    // Project changes must refresh the shared variant, still without a transcript.
    const { emitContextInvalidation } = await import('./src/shared/context-invalidation.ts');
    emitContextInvalidation({ projects }, 'owned-fallback-test'); await cache.flushPendingRenders();
    safe = readContextCache(sharedKeys, Date.now())?.body;
    cache.stop();
    await new Promise(resolve => server.close(resolve));
  } else {
    writeContextCache(sharedKeys, 'SHARED MEMORY', Date.now());
  }
  const { contextHandler } = await import('./src/cli/handlers/context.ts');
  const result = await contextHandler.execute({ sessionId: 'current-host', cwd, platform: 'claude-code' });
  console.log(JSON.stringify({ result, safe, live, known, healthCalls, refreshedBeforeBoot }));
  if (mode !== 'producer') await new Promise(resolve => server.close(resolve));
  store.close();
`;

  function run(mode: string): any {
    const dir = mkdtempSync(join(tmpdir(), "transcript-cache-outage-"));
    try {
      mkdirSync(join(dir, "data"));
      writeFileSync(
        join(dir, "data", "settings.json"),
        JSON.stringify({
          CLAUDE_MEM_WORKER_AUTOSTART: "false",
          CLAUDE_MEM_CONTEXT_SHOW_LAST_MESSAGE: "true",
          CLAUDE_MEM_CONTEXT_SHOW_TERMINAL_OUTPUT: "false",
          CLAUDE_MEM_WELCOME_HINT_ENABLED: "false",
          CLAUDE_MEM_PROVIDER: "codex",
        }),
      );
      const result = Bun.spawnSync([process.execPath, "-e", fixture], {
        cwd: join(import.meta.dir, "../.."),
        env: {
          ...process.env,
          CLAUDE_MEM_DATA_DIR: join(dir, "data"),
          CLAUDE_CONFIG_DIR: join(dir, "config"),
          CLAUDE_MEM_WORKER_AUTOSTART: "false",
          CACHE_OUTAGE_MODE: mode,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20_000,
      });
      if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
      return JSON.parse(new TextDecoder().decode(result.stdout).trim().split("\n").at(-1)!);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  describe("prior transcript outages fall back to the cached memory, which never carries a reply", () => {
    it("asks the worker first, and uses the cached block after the actual health probe fails", () => {
      const result = run("cached-outage");
      expect(result.healthCalls).toBeGreaterThan(0);
      expect(result.result.hookSpecificOutput.additionalContext).toBe("SHARED MEMORY");
    });

    it("warms one transcript-free variant through the real worker and uses it after shutdown", () => {
      const result = run("producer");
      expect(result.live).toContain("PRIOR HOST REPLY");
      expect(result.known).toBe(1);
      expect(result.refreshedBeforeBoot).toContain("MEMORY FROM THE DATABASE");
      expect(result.safe).toContain("MEMORY FROM THE DATABASE");
      expect(result.safe).not.toContain("PRIOR HOST REPLY");
      expect(result.result.hookSpecificOutput.additionalContext).toContain("MEMORY FROM THE DATABASE");
      expect(result.result.hookSpecificOutput.additionalContext).not.toContain("PRIOR HOST REPLY");
    });
  });
});
