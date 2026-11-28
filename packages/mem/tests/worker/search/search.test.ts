// Merged from 12 test files (canonical-date-filtering.test.ts, chroma-category-identity.test.ts, file-date-availability.test.ts, file-date-order.test.ts, scope-row-ids.test.ts, search-manager-supplement-failures.test.ts, search-orchestrator.test.ts, search-request-boundary.test.ts, semantic-filtered-candidates.test.ts, semantic-fragment-window.test.ts, semantic-pagination.test.ts, sqlite-search-failures.test.ts); each keeps its own describe block.
import { afterEach, describe, expect, it, beforeEach, mock } from "bun:test";
import { SessionStore } from "#/services/sqlite/SessionStore.js";
import { SessionSearch } from "#/services/sqlite/SessionSearch.js";
import { ChromaSync } from "#/services/sync/ChromaSync.js";
import { SearchManager, type SearchTelemetryEnvelope } from "#/services/worker/SearchManager.js";
import { FormattingService } from "#/services/worker/FormattingService.js";
import { TimelineService } from "#/services/worker/TimelineService.js";
import { ChromaSearchStrategy } from "#/services/worker/search/strategies/ChromaSearchStrategy.js";
import { ModeManager } from "#/services/domain/ModeManager.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SearchOrchestrator } from "#/services/worker/search/SearchOrchestrator.js";
import { CorpusBuilder } from "#/services/worker/knowledge/CorpusBuilder.js";
import { type CorpusStore } from "#/services/worker/knowledge/CorpusStore.js";
import { scopeRowIdsFor } from "#/services/worker/search/scope-row-ids.js";
import { Database } from "bun:sqlite";
import { AppError } from "#/services/server/ErrorHandler.js";
import express from "#/services/server/http.js";
import { type Server } from "node:http";
import { SearchRoutes } from "#/services/worker/http/routes/SearchRoutes.js";
import { ChromaMcpManager } from "#/services/sync/ChromaMcpManager.js";
import { SEARCH_CATEGORIES } from "#/services/worker/search/types.js";
import { SQLiteSearchStrategy } from "#/services/worker/search/strategies/SQLiteSearchStrategy.js";

/**
 * Replace the shared Chroma transport's callTool and return its restore.
 *
 * A test that times out keeps running after bun moves on, so its restore can
 * land during a later test. Restoring a captured "original" would then put
 * the real chroma-mcp (or the late test's stub) under the later test; this
 * restore removes only its own stub, back to the prototype's callTool.
 */
function stubChromaCallTool(callTool: ChromaMcpManager["callTool"]): () => void {
  const transport = ChromaMcpManager.getInstance();
  transport.callTool = callTool;
  return () => {
    if (Object.hasOwn(transport, "callTool") && transport.callTool === callTool)
      Reflect.deleteProperty(transport, "callTool");
  };
}

describe("canonical-date-filtering.test.ts", () => {
  const DAY = 86_400_000;

  const PROJECT = "canonical-dates";

  const QUERY = "semantic-only-needle";

  const CATEGORIES = ["observations", "sessions", "prompts"] as const;

  type Dates = { stored: number; indexed: number };

  let store: SessionStore;

  afterEach(() => store?.close());

  function fixture(dates: Dates[], observationsOnly = false) {
    ModeManager.getInstance().loadMode("code");
    store = new SessionStore(":memory:");
    const sid = store.createSDKSession("content", PROJECT, "ask");
    store.ensureMemorySessionIdRegistered(sid, "memory");
    const docs: Array<{
      id: number;
      meta: {
        doc_type: string;
        created_at_epoch: number;
        sqlite_id: number;
        project: string;
      };
    }> = [];
    store.db.transaction(() => {
      for (const [index, date] of dates.entries()) {
        const observation = store.storeObservation(
          "memory",
          PROJECT,
          {
            type: "discovery",
            title: `Memory ${index + 1}`,
            subtitle: null,
            narrative: "A paraphrased result",
            facts: [],
            concepts: [],
            files_read: [],
            files_modified: [],
          },
          index + 1,
          0,
          date.stored,
        );
        docs.push({
          id: observation.id,
          meta: {
            sqlite_id: observation.id,
            doc_type: "observation",
            project: PROJECT,
            created_at_epoch: date.indexed,
          },
        });
        if (observationsOnly) continue;
        const summary = store.storeSummary(
          "memory",
          PROJECT,
          {
            request: `Task ${index + 1}`,
            investigated: null,
            learned: null,
            completed: null,
            next_steps: null,
            notes: null,
          },
          index + 1,
          0,
          date.stored,
        );
        docs.push({
          id: summary.id,
          meta: {
            sqlite_id: summary.id,
            doc_type: "session_summary",
            project: PROJECT,
            created_at_epoch: date.indexed,
          },
        });
        const promptId = Number(
          store.db
            .prepare(
              `INSERT INTO user_prompts
        (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
        VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(sid, "content", index + 1, `Question ${index + 1}`, new Date(date.stored).toISOString(), date.stored)
            .lastInsertRowid,
        );
        docs.push({
          id: promptId,
          meta: {
            sqlite_id: promptId,
            doc_type: "user_prompt",
            project: PROJECT,
            created_at_epoch: date.indexed,
          },
        });
      }
    })();
    // Only vector ranking and its stale date copy are controlled. SQLite row
    // filtering, hydration, paging, fallback and timeline formatting are real.
    const windows: number[] = [];
    const chroma = Object.create(ChromaSync.prototype) as ChromaSync;
    chroma.queryChroma = async (_query, limit, _where, progress) => {
      windows.push(limit);
      const selected = docs.slice(0, limit);
      if (progress) progress.exhausted = docs.length < limit;
      return {
        ids: selected.map((doc) => doc.id),
        metadatas: selected.map((doc) => doc.meta),
        distances: selected.map((_, index) => index / 1000),
      };
    };
    const hydrated: number[] = [];
    const getObservations = store.getObservationsByIds.bind(store);
    store.getObservationsByIds = (ids, options) => {
      hydrated.push(...ids);
      return getObservations(ids, options);
    };
    const manager = new SearchManager(
      new SessionSearch(store.db),
      store,
      chroma,
      new FormattingService(),
      new TimelineService(),
    );
    return { chroma, manager, windows, hydrated };
  }

  describe("semantic date filtering against current SQLite rows", () => {
    for (const pipeline of ["strategy", "orchestrator", "manager"] as const) {
      it(`uses current dates and inclusive explicit bounds through ${pipeline}`, async () => {
        const start = Date.UTC(2020, 5, 1);
        const end = start + DAY;
        const { chroma, manager } = fixture([
          { stored: start - 1, indexed: start },
          { stored: start + 1000, indexed: start - DAY },
          { stored: end + 1, indexed: end },
          { stored: start, indexed: end + DAY },
          { stored: end, indexed: start - DAY },
        ]);
        const args = {
          query: QUERY,
          project: PROJECT,
          dateRange: { start, end },
          orderBy: "relevance" as const,
          limit: 20,
        };
        const result =
          pipeline === "manager"
            ? await manager.search({ ...args, format: "json" })
            : pipeline === "orchestrator"
              ? (await manager.getOrchestrator().search(args)).results
              : (await new ChromaSearchStrategy(chroma, store).search(args)).results;
        for (const category of CATEGORIES)
          expect(result[category].map((row: { id: number }) => row.id)).toEqual([2, 4, 5]);
      });
    }

    it("uses current dates for the default recency window", async () => {
      const now = Date.now();
      const old = now - 120 * DAY;
      const { chroma } = fixture([
        { stored: old, indexed: now },
        { stored: now, indexed: old },
      ]);
      const result = await new ChromaSearchStrategy(chroma, store).search({
        query: QUERY,
        project: PROJECT,
      });
      for (const category of CATEGORIES) expect(result.results[category].map((row) => row.id)).toEqual([2]);
    });

    it("keeps disabled and explicitly unrestricted date windows", async () => {
      const now = Date.now();
      const old = now - 120 * DAY;
      const { chroma } = fixture([
        { stored: old, indexed: now },
        { stored: now, indexed: old },
      ]);
      for (const options of [{ ignoreDefaultRecencyWindow: true }, { dateRange: {} }]) {
        const result = await new ChromaSearchStrategy(chroma, store).search({
          query: QUERY,
          project: PROJECT,
          orderBy: "relevance",
          ...options,
        });
        for (const category of CATEGORIES) expect(result.results[category].map((row) => row.id)).toEqual([1, 2]);
      }
      const disabled = await new ChromaSearchStrategy(chroma, store, 0).search({
        query: QUERY,
        project: PROJECT,
        orderBy: "relevance",
      });
      for (const category of CATEGORIES) expect(disabled.results[category].map((row) => row.id)).toEqual([1, 2]);
    });

    it("widens past stale in-window metadata before applying offset and limit", async () => {
      const now = Date.now();
      const old = now - 120 * DAY;
      const { chroma, windows, hydrated } = fixture(
        [
          { stored: now, indexed: old },
          ...Array.from({ length: 100 }, () => ({ stored: old, indexed: now })),
          { stored: now, indexed: old },
          { stored: now, indexed: old },
        ],
        true,
      );
      const result = await new ChromaSearchStrategy(chroma, store).search({
        query: QUERY,
        project: PROJECT,
        searchType: "observations",
        orderBy: "relevance",
        offset: 1,
        limit: 2,
      });
      expect(result.results.observations.map((row) => row.id)).toEqual([102, 103]);
      expect(windows).toEqual([100, 200]);
      expect(hydrated).toHaveLength(103);
      expect(new Set(hydrated).size).toBe(hydrated.length);
      expect(result.semanticBudgetReached).toBeUndefined();
    });

    it("retains the finite semantic work cap when current dates reject the entire prefix", async () => {
      const now = Date.now();
      const old = now - 120 * DAY;
      const { chroma, windows, hydrated } = fixture(
        [...Array.from({ length: 1600 }, () => ({ stored: old, indexed: now })), { stored: now, indexed: old }],
        true,
      );
      const result = await new ChromaSearchStrategy(chroma, store).search({
        query: QUERY,
        project: PROJECT,
        searchType: "observations",
        orderBy: "relevance",
        limit: 1,
      });
      expect(result.results.observations).toEqual([]);
      expect(result.semanticBudgetReached).toBe(true);
      expect(windows).toEqual([100, 200, 400, 800, 1600]);
      expect(hydrated).toHaveLength(1600);
      expect(new Set(hydrated).size).toBe(hydrated.length);
    });

    for (const interactive of [false, true]) {
      it(`applies canonical recency before the timeline anchor limit, interactive=${interactive}`, async () => {
        const now = Date.now();
        const old = now - 120 * DAY;
        const { manager, windows } = fixture(
          [
            { stored: old, indexed: now },
            { stored: now, indexed: old },
            { stored: now, indexed: now },
            { stored: now, indexed: now },
          ],
          true,
        );
        const result = interactive
          ? await manager.getTimelineByQuery({
              query: QUERY,
              project: PROJECT,
              mode: "interactive",
              limit: 2,
            })
          : await manager.timeline({ query: QUERY, project: PROJECT });
        const text = result.content[0].text;
        if (interactive) {
          expect([...text.matchAll(/ - ID: (\d+)/g)].map((match) => Number(match[1]))).toEqual([2, 3]);
          expect(text).toContain("Found 2 observation(s)");
        } else {
          expect(text).toContain("**Anchor:** Observation #2 - Memory 2");
        }
        expect(windows).toEqual([100]);
      });
    }
  });
});

describe("chroma-category-identity.test.ts", () => {
  let store: SessionStore | undefined;

  let search: SessionSearch | undefined;

  let fixtureDir: string;

  let dbPath: string;

  beforeEach(() => {
    fixtureDir = mkdtempSync(join(tmpdir(), "chroma-identities-"));
    dbPath = join(fixtureDir, "fixture.db");
  });

  afterEach(() => {
    search?.close();
    store?.close();
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  describe("semantic search identities across SQLite tables", () => {
    it("keeps matching observations in a corpus when prompts share their row ID", async () => {
      store = new SessionStore(dbPath);
      const sessionId = store.createSDKSession("host-session", "project", "prompt");
      store.updateMemorySessionId(sessionId, "observer-session");
      const epoch = Date.now();
      const observation = store.storeObservation(
        "observer-session",
        "project",
        {
          type: "discovery",
          title: "A semantic-only finding",
          subtitle: null,
          narrative: "A meaning-related fact",
          facts: [],
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
        0,
        epoch,
      );
      const prompt = store.db
        .prepare(
          `INSERT INTO user_prompts
      (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
      VALUES (?, ?, 1, ?, ?, ?) RETURNING id`,
        )
        .all(sessionId, "host-session", "Related opening task", new Date(epoch).toISOString(), epoch)[0] as {
        id: number;
      };
      expect(prompt.id).toBe(observation.id);
      // Use production Chroma normalization: its numeric IDs are deliberately table-local,
      // and its metadata remains aligned after deduplicating each document category.
      const chroma = Object.create(ChromaSync.prototype) as ChromaSync;
      const results = (chroma as any).deduplicateQueryResults({
        ids: [[`prompt_${prompt.id}`, `obs_${observation.id}_narrative`, `obs_${observation.id}_fact_0`]],
        metadatas: [
          [
            {
              sqlite_id: prompt.id,
              doc_type: "user_prompt",
              created_at_epoch: epoch,
            },
            {
              sqlite_id: observation.id,
              doc_type: "observation",
              created_at_epoch: epoch,
            },
            {
              sqlite_id: observation.id,
              doc_type: "observation",
              created_at_epoch: epoch,
            },
          ],
        ],
        distances: [[0.1, 0.2, 0.3]],
      });
      chroma.queryChroma = async () => results;
      search = new SessionSearch(dbPath);
      const orchestrator = new SearchOrchestrator(search, store, chroma);
      const result = await orchestrator.search({
        query: "unindexed semantic query",
        project: "project",
      });
      expect(result.results.prompts.map((row) => row.id)).toEqual([prompt.id]);
      expect(result.results.observations.map((row) => row.id)).toEqual([observation.id]);
      const builder = new CorpusBuilder(store, orchestrator, {} as CorpusStore);
      const corpus = await builder.build(
        "semantic",
        "Meaning search",
        { project: "project", query: "unindexed semantic query" },
        { writeFile: false },
      );
      expect(corpus.observations.map((row) => row.id)).toEqual([observation.id]);
    });

    it("applies recency to each category even when the row IDs coincide", async () => {
      store = new SessionStore(dbPath);
      const sessionId = store.createSDKSession("host-session", "project", "prompt");
      store.updateMemorySessionId(sessionId, "observer-session");
      const epoch = Date.now();
      const observation = store.storeObservation(
        "observer-session",
        "project",
        {
          type: "discovery",
          title: "A current semantic finding",
          subtitle: null,
          narrative: "Meaning-related fact",
          facts: [],
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
        0,
        epoch,
      );
      const chroma = {
        queryChroma: async () => ({
          ids: [observation.id, observation.id],
          distances: [0.1, 0.2],
          metadatas: [
            {
              sqlite_id: observation.id,
              doc_type: "user_prompt",
              created_at_epoch: epoch - 180 * 86400000,
            },
            {
              sqlite_id: observation.id,
              doc_type: "observation",
              created_at_epoch: epoch,
            },
          ],
        }),
      } as unknown as ChromaSync;
      search = new SessionSearch(dbPath);
      const result = await new SearchOrchestrator(search, store, chroma).search({
        query: "unindexed semantic query",
        project: "project",
      });
      expect(result.results.observations.map((row) => row.id)).toEqual([observation.id]);
    });
  });
});

describe("file-date-availability.test.ts", () => {
  describe("date-ordered file lookup does not depend on semantic search availability", () => {
    let store: SessionStore;
    let search: SearchOrchestrator;
    let calls: number;
    const unavailable = new Error("Chroma connection lost");

    function seed(epoch: number, project = "project", source = "claude") {
      const memory = `${project}-${source}-${epoch}`;
      const session = store.createSDKSession(`content-${memory}`, project, "prompt");
      store.ensureMemorySessionIdRegistered(session, memory);
      store.db.prepare("UPDATE sdk_sessions SET platform_source = ? WHERE id = ?").run(source, session);
      store.storeObservation(
        memory,
        project,
        {
          type: "discovery",
          title: memory,
          subtitle: null,
          narrative: memory,
          facts: [],
          concepts: [],
          files_read: ["src/file.ts"],
          files_modified: [],
        },
        1,
        0,
        epoch,
      );
      store.storeSummary(
        memory,
        project,
        {
          request: memory,
          investigated: null,
          learned: null,
          completed: null,
          next_steps: null,
          notes: null,
          files_read: ["src/file.ts"],
        },
        1,
        0,
        epoch,
      );
    }

    beforeEach(() => {
      store = new SessionStore(":memory:");
      calls = 0;
      for (const epoch of [100, 200, 300]) seed(epoch);
      seed(400, "other-project");
      seed(250, "project", "codex");
      const chroma = {
        queryChroma: async () => {
          calls++;
          throw unavailable;
        },
      };
      search = new SearchOrchestrator(new SessionSearch(store.db), store, chroma as unknown as ChromaSync);
    });

    afterEach(() => store.close());

    for (const isFolder of [false, true]) {
      for (const orderBy of ["date_asc", "date_desc"] as const) {
        it(`returns the SQLite ${isFolder ? "folder" : "file"} page in ${orderBy} during a Chroma outage`, async () => {
          const result = await search.findByFile(isFolder ? "src" : "src/file.ts", {
            project: "project",
            platformSource: "claude",
            isFolder,
            limit: 3,
            orderBy,
          });
          const expected = orderBy === "date_asc" ? [100, 200, 300] : [300, 200, 100];
          expect(result.observations.map((row) => row.created_at_epoch)).toEqual(expected);
          expect(result.sessions.map((row) => row.created_at_epoch)).toEqual(expected);
          expect(result.usedChroma).toBe(false);
          expect(calls).toBe(0);
        });
      }
    }

    it("preserves the offset and date window of the selected SQLite page", async () => {
      const result = await search.findByFile("src/file.ts", {
        project: "project",
        platformSource: "claude",
        limit: 1,
        offset: 1,
        orderBy: "date_asc",
        dateRange: { start: 150, end: 350 },
      });
      expect(result.observations.map((row) => row.created_at_epoch)).toEqual([300]);
      expect(result.sessions.map((row) => row.created_at_epoch)).toEqual([300]);
      expect(calls).toBe(0);
    });

    it("keeps project and source filters while bypassing unnecessary embeddings", async () => {
      const result = await search.findByFile("src/file.ts", {
        project: "project",
        platformSource: "codex",
        orderBy: "date_desc",
        limit: 5,
      });
      expect(result.observations.map((row) => row.created_at_epoch)).toEqual([250]);
      expect(result.sessions.map((row) => row.created_at_epoch)).toEqual([250]);
      expect(calls).toBe(0);
    });

    for (const orderBy of [undefined, "relevance"] as const) {
      it(`still reports semantic failures for ${orderBy ?? "default"} ordering`, async () => {
        await expect(search.findByFile("src/file.ts", { project: "project", orderBy })).rejects.toBe(unavailable);
        expect(calls).toBe(1);
      });
    }
  });
});

describe("file-date-order.test.ts", () => {
  describe("file search preserves explicit date ordering with Chroma", () => {
    let store: SessionStore;
    afterEach(() => store?.close());
    function seed(epoch: number, label = String(epoch)): number {
      const memoryId = `memory-${label}`;
      const sdkId = store.createSDKSession(`content-${label}`, "project", "prompt");
      store.ensureMemorySessionIdRegistered(sdkId, memoryId);
      return store.storeObservation(
        memoryId,
        "project",
        {
          type: "discovery",
          title: memoryId,
          subtitle: null,
          narrative: memoryId,
          facts: [],
          concepts: [],
          files_read: ["src/file.ts"],
          files_modified: [],
        },
        1,
        0,
        epoch,
      ).id;
    }
    function setup(ranking: "newest" | "oldest") {
      store = new SessionStore(":memory:");
      const ids = [seed(100), seed(200), seed(300)];
      const chroma = {
        queryChroma: async () => ({
          ids: ranking === "newest" ? [...ids].reverse() : ids,
          distances: [0.1, 0.2, 0.3],
          metadatas: [],
        }),
      };
      return {
        ids,
        search: new SearchOrchestrator(new SessionSearch(store.db), store, chroma as any),
      };
    }
    for (const isFolder of [false, true]) {
      for (const orderBy of ["date_asc", "date_desc"] as const) {
        it(`${isFolder ? "folder" : "file"} ${orderBy} overrides the opposite semantic ranking`, async () => {
          const { ids, search } = setup(orderBy === "date_asc" ? "newest" : "oldest");
          const result = await search.findByFile(isFolder ? "src" : "src/file.ts", {
            project: "project",
            isFolder,
            limit: 3,
            orderBy,
          });
          expect(result.observations.map((row) => row.id)).toEqual(orderBy === "date_asc" ? ids : [...ids].reverse());
        });
      }
    }
    it("keeps the date-ordered metadata page after applying offset", async () => {
      const { ids, search } = setup("newest");
      const result = await search.findByFile("src/file.ts", {
        project: "project",
        limit: 2,
        offset: 1,
        orderBy: "date_asc",
      });
      expect(result.observations.map((row) => row.id)).toEqual(ids.slice(1));
    });
    for (const orderBy of [undefined, "relevance"] as const) {
      it(`retains semantic ranking for ${orderBy ?? "default"} ordering`, async () => {
        const { ids, search } = setup("oldest");
        const result = await search.findByFile("src/file.ts", {
          project: "project",
          limit: 3,
          orderBy,
        });
        expect(result.observations.map((row) => row.id)).toEqual(ids);
        expect(result.usedChroma).toBe(true);
      });
    }
    for (const orderBy of ["date_asc", "date_desc"] as const) {
      for (const limit of [2, 3]) {
        it(`keeps ${orderBy} timestamp ties stable across Chroma and fallback with limit ${limit}`, async () => {
          store = new SessionStore(":memory:");
          const ids = [seed(100, "first"), seed(100, "second"), seed(100, "third")];
          const expected = (orderBy === "date_asc" ? ids : [...ids].reverse()).slice(0, limit);
          for (const ranked of [[], ids, [...ids].reverse()]) {
            const chroma = {
              queryChroma: async () => ({
                ids: ranked,
                distances: ranked.map(() => 0.1),
                metadatas: [],
              }),
            };
            const search = new SearchOrchestrator(new SessionSearch(store.db), store, chroma as any);
            const result = await search.findByFile("src/file.ts", {
              project: "project",
              limit,
              orderBy,
            });
            expect(result.observations.map((row) => row.id)).toEqual(expected);
          }
        });
      }
    }
  });
});

describe("scope-row-ids.test.ts", () => {
  describe("scopeRowIdsFor (#5091)", () => {
    const categories = { observations: true, sessions: false, prompts: false };

    it("lists the rows on first use and reuses them for the search's later windows", () => {
      const getSearchScopeRowIds = mock(() => [7, 9]);
      const scope = { project: "p", platformSource: "codex" };
      const rowIds = scopeRowIdsFor({ getSearchScopeRowIds } as any, categories, scope);

      expect(getSearchScopeRowIds).not.toHaveBeenCalled();
      expect(rowIds(5000)).toEqual([7, 9]);
      expect(rowIds(5000)).toEqual([7, 9]);
      expect(getSearchScopeRowIds).toHaveBeenCalledTimes(1);
      expect(getSearchScopeRowIds).toHaveBeenCalledWith(categories, scope, 5000);
    });

    it("also reuses a scope that was too large to list", () => {
      const getSearchScopeRowIds = mock(() => null);
      const rowIds = scopeRowIdsFor({ getSearchScopeRowIds } as any, categories, {});

      expect(rowIds(5000)).toBeNull();
      expect(rowIds(5000)).toBeNull();
      expect(getSearchScopeRowIds).toHaveBeenCalledTimes(1);
    });

    it("reports a failed listing once, then answers null without retrying it", () => {
      const getSearchScopeRowIds = mock(() => {
        throw new Error("database is locked");
      });
      const rowIds = scopeRowIdsFor({ getSearchScopeRowIds } as any, categories, {});

      expect(() => rowIds(5000)).toThrow("database is locked");
      expect(rowIds(5000)).toBeNull();
      expect(getSearchScopeRowIds).toHaveBeenCalledTimes(1);
    });
  });
});

describe("search-manager-supplement-failures.test.ts", () => {
  const observation = {
    id: 5,
    memory_session_id: "memory",
    project: "app",
    type: "discovery",
    title: "Semantic memory match",
    created_at: new Date().toISOString(),
    created_at_epoch: Date.now(),
  };

  function fixture(
    options: {
      semanticMatch?: boolean;
      sqliteFailure?: Error;
      chromaFailure?: Error;
      sessions?: Array<{ id: number }>;
    } = {},
  ) {
    const calls = { observations: 0, sessions: 0 };
    const manager = new SearchManager(
      {
        searchObservations() {
          calls.observations++;
          return [];
        },
        searchSessions() {
          calls.sessions++;
          if (options.sqliteFailure) throw options.sqliteFailure;
          return options.sessions ?? [];
        },
        searchUserPrompts: () => [],
      } as any,
      {
        getObservationsByIds: () => [observation],
        getSessionSummariesByIds: () => [],
        getUserPromptsByIds: () => [],
        getProjectReadKeys: (projects: string[]) => projects,
      } as any,
      {
        async queryChroma() {
          if (options.chromaFailure) throw options.chromaFailure;
          return options.semanticMatch === false
            ? { ids: [], distances: [], metadatas: [] }
            : {
                ids: [observation.id],
                distances: [0.1],
                metadatas: [
                  {
                    sqlite_id: observation.id,
                    doc_type: "observation",
                    project: "app",
                    created_at_epoch: observation.created_at_epoch,
                  },
                ],
              };
        },
      } as any,
      {} as any,
      {} as any,
    );
    return { manager, calls };
  }

  const searchArgs = {
    query: "memory",
    type: ["observations", "sessions"],
    project: "app",
    format: "json",
    limit: 10,
  };

  describe("SearchManager SQLite supplementation failures", () => {
    it("propagates a failed category refill without discarding semantic matches in a second keyword fallback", async () => {
      const failure = new Error("database is locked");
      const { manager, calls } = fixture({ sqliteFailure: failure });
      let caught: unknown;
      try {
        await manager.search(searchArgs);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(failure);
      expect(calls).toEqual({ observations: 0, sessions: 1 });
    });

    it("propagates a failed SQLite search after a successful zero-match Chroma response", async () => {
      const failure = new Error("database disk image is malformed");
      const { manager, calls } = fixture({
        semanticMatch: false,
        sqliteFailure: failure,
      });
      let caught: unknown;
      try {
        await manager.search(searchArgs);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(failure);
      expect(calls).toEqual({ observations: 1, sessions: 1 });
    });

    it("preserves semantic matches and telemetry for successful empty or populated refills", async () => {
      for (const sessions of [[], [{ id: 7 }]]) {
        const { manager, calls } = fixture({ sessions });
        const telemetry: SearchTelemetryEnvelope = {};
        const result = await manager.search(searchArgs, telemetry);
        expect(result.observations).toEqual([observation]);
        expect(result.sessions).toEqual(sessions);
        expect(result.totalResults).toBe(1 + sessions.length);
        expect(calls).toEqual({ observations: 0, sessions: 1 });
        expect(telemetry.search_strategy).toBe(sessions.length ? "hybrid" : "chroma");
        expect(telemetry.chroma_available).toBe(true);
      }
    });

    it("retains the existing tolerant keyword fallback when Chroma itself fails", async () => {
      const { manager, calls } = fixture({
        chromaFailure: new Error("Chroma connection failed"),
        sqliteFailure: new Error("keyword fallback unavailable"),
      });
      const telemetry: SearchTelemetryEnvelope = {};
      const result = await manager.search(searchArgs, telemetry);
      expect(result.totalResults).toBe(0);
      expect(calls).toEqual({ observations: 1, sessions: 1 });
      expect(telemetry.search_strategy).toBe("fts");
      expect(telemetry.chroma_available).toBe(false);
    });
  });
});

describe("search-orchestrator.test.ts", () => {
  const observation = {
    id: 21,
    memory_session_id: "cursor-memory",
    project: "orchestrator-project",
    text: null,
    type: "discovery",
    title: "cursor sqlite fallback",
    subtitle: null,
    facts: "[]",
    narrative: "fallback through sqlite strategy",
    concepts: "[]",
    files_read: "[]",
    files_modified: "[]",
    prompt_number: 1,
    discovery_tokens: 0,
    created_at: "2025-01-01T00:00:00.000Z",
    created_at_epoch: 1735689600000,
  };

  describe("SearchOrchestrator Chroma zero fallback", () => {
    it("normalizes date_from/date_to filters into dateRange for SQLite search", async () => {
      const searchObservations = mock(() => [observation]);
      const orchestrator = new SearchOrchestrator(
        {
          searchObservations,
          searchSessions: mock(() => []),
          searchUserPrompts: mock(() => []),
        } as any,
        {} as any,
        null,
      );

      const result = await orchestrator.search({
        searchType: "observations",
        date_from: "2025-01-01",
        date_to: "2025-01-31",
      });

      expect(searchObservations).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({
          dateRange: {
            start: "2025-01-01",
            end: "2025-01-31",
          },
        }),
      );
      expect(result.usedChroma).toBe(false);
      expect(result.strategy).toBe("sqlite");
      expect(result.results.observations).toEqual([observation]);
    });

    it("falls back to SQLiteStrategy when platform-scoped Chroma search returns no rows", async () => {
      const queryChroma = mock(() => Promise.resolve({ ids: [], distances: [], metadatas: [] }));
      const searchObservations = mock(() => [observation]);
      const orchestrator = new SearchOrchestrator(
        {
          searchObservations,
          searchSessions: mock(() => []),
          searchUserPrompts: mock(() => []),
        } as any,
        {
          getObservationsByIds: mock(() => []),
          getSessionSummariesByIds: mock(() => []),
          getUserPromptsByIds: mock(() => []),
          getProjectReadKeys: (projects: string[]) => projects,
        } as any,
        { queryChroma } as any,
      );

      const result = await orchestrator.search({
        query: "legacy docs",
        searchType: "observations",
        project: "orchestrator-project",
        platform_source: "Cursor",
        limit: 5,
      });

      expect(queryChroma).toHaveBeenCalledWith(
        "legacy docs",
        100,
        {
          $and: [
            { doc_type: "observation" },
            {
              $or: [{ project: "orchestrator-project" }, { merged_into_project: "orchestrator-project" }],
            },
            { platform_source: "cursor" },
          ],
        },
        expect.any(Object),
        expect.any(Function),
        expect.any(Number),
      );
      expect(searchObservations).toHaveBeenCalledWith(
        "legacy docs",
        expect.objectContaining({
          project: "orchestrator-project",
          platformSource: "cursor",
        }),
      );
      expect(result.usedChroma).toBe(false);
      expect(result.strategy).toBe("sqlite");
      expect(result.results.observations).toEqual([observation]);
    });

    it("keeps non-empty Chroma matches final", async () => {
      const recentObservation = { ...observation, created_at_epoch: Date.now() };
      const queryChroma = mock(() =>
        Promise.resolve({
          ids: [21],
          distances: [0.1],
          metadatas: [
            {
              sqlite_id: 21,
              doc_type: "observation",
              created_at_epoch: recentObservation.created_at_epoch,
            },
          ],
        }),
      );
      const searchObservations = mock(() => [observation]);
      const orchestrator = new SearchOrchestrator(
        {
          searchObservations,
          searchSessions: mock(() => []),
          searchUserPrompts: mock(() => []),
        } as any,
        {
          getObservationsByIds: mock(() => [recentObservation]),
          getSessionSummariesByIds: mock(() => []),
          getUserPromptsByIds: mock(() => []),
          getProjectReadKeys: (projects: string[]) => projects,
        } as any,
        { queryChroma } as any,
      );

      const result = await orchestrator.search({
        query: "legacy docs",
        searchType: "observations",
        project: "orchestrator-project",
        limit: 5,
      });

      expect(searchObservations).not.toHaveBeenCalled();
      expect(result.usedChroma).toBe(true);
      expect(result.strategy).toBe("chroma");
      expect(result.results.observations).toEqual([recentObservation]);
    });
  });

  /**
   * Regression coverage for #4284: chromaSync is null when Chroma is turned off
   * (CLAUDE_MEM_CHROMA_ENABLED=false). `executeWithFallback` must then run the
   * SQLite/FTS5 strategy for queries instead of returning an empty result that
   * reads as "no matches". Before the fix this branch returned
   * `{observations:[], sessions:[], prompts:[]}` for every query, so a
   * query-filtered knowledge corpus was built empty.
   */

  describe("SearchOrchestrator chromaSync=null fallback (#4284)", () => {
    it("runs SQLite strategy for a query when chromaSync is null and SQLite returns matches", async () => {
      const searchObservations = mock(() => [observation]);
      const searchSessions = mock(() => []);
      const searchUserPrompts = mock(() => []);
      const orchestrator = new SearchOrchestrator(
        {
          searchObservations,
          searchSessions,
          searchUserPrompts,
        } as any,
        { getProjectReadKeys: (projects: string[]) => projects } as any,
        null,
      );

      const result = await orchestrator.search({
        query: "cursor sqlite fallback",
        searchType: "observations",
        project: "orchestrator-project",
        limit: 5,
      });

      expect(searchObservations).toHaveBeenCalledWith(
        "cursor sqlite fallback",
        expect.objectContaining({
          project: "orchestrator-project",
          limit: 5,
        }),
      );
      expect(result.usedChroma).toBe(false);
      expect(result.strategy).toBe("sqlite");
      expect(result.results.observations).toEqual([observation]);
      expect(result.results.sessions).toEqual([]);
      expect(result.results.prompts).toEqual([]);
    });

    it("forwards query text to SQLite when chromaSync is null and searchType=all", async () => {
      const searchObservations = mock(() => [observation]);
      const searchSessions = mock(() => []);
      const searchUserPrompts = mock(() => []);
      const orchestrator = new SearchOrchestrator(
        {
          searchObservations,
          searchSessions,
          searchUserPrompts,
        } as any,
        { getProjectReadKeys: (projects: string[]) => projects } as any,
        null,
      );

      const result = await orchestrator.search({
        query: "cursor sqlite fallback",
        searchType: "all",
        project: "orchestrator-project",
        limit: 5,
      });

      expect(searchObservations).toHaveBeenCalledWith(
        "cursor sqlite fallback",
        expect.objectContaining({
          project: "orchestrator-project",
        }),
      );
      expect(searchSessions).toHaveBeenCalledWith("cursor sqlite fallback", expect.anything());
      expect(searchUserPrompts).toHaveBeenCalledWith("cursor sqlite fallback", expect.anything());
      expect(result.usedChroma).toBe(false);
      expect(result.strategy).toBe("sqlite");
      expect(result.results.observations).toEqual([observation]);
    });
  });

  describe("SearchOrchestrator per-category SQLite supplement", () => {
    const userPrompt = {
      id: 7,
      content_session_id: "session-7",
      prompt_number: 1,
      prompt_text: "テストを実行して",
      created_at: "2025-01-01T00:00:00.000Z",
      created_at_epoch: Date.now(),
    };

    function buildOrchestrator(mocks: {
      searchObservations?: ReturnType<typeof mock>;
      searchSessions?: ReturnType<typeof mock>;
      searchUserPrompts?: ReturnType<typeof mock>;
      queryChroma: ReturnType<typeof mock>;
      getUserPromptsByIds?: ReturnType<typeof mock>;
      getObservationsByIds?: ReturnType<typeof mock>;
    }) {
      return new SearchOrchestrator(
        {
          searchObservations: mocks.searchObservations ?? mock(() => []),
          searchSessions: mocks.searchSessions ?? mock(() => []),
          searchUserPrompts: mocks.searchUserPrompts ?? mock(() => []),
        } as any,
        {
          getObservationsByIds: mocks.getObservationsByIds ?? mock(() => []),
          getSessionSummariesByIds: mock(() => []),
          getUserPromptsByIds: mocks.getUserPromptsByIds ?? mock(() => []),
          getProjectReadKeys: (projects: string[]) => projects,
        } as any,
        { queryChroma: mocks.queryChroma } as any,
      );
    }

    it("supplements empty observations from SQLite FTS when Chroma only returns prompts (CJK query)", async () => {
      const queryChroma = mock(() =>
        Promise.resolve({
          ids: [7],
          distances: [0.1],
          metadatas: [
            {
              sqlite_id: 7,
              doc_type: "user_prompt",
              created_at_epoch: Date.now(),
            },
          ],
        }),
      );
      const searchObservations = mock(() => [observation]);
      const getUserPromptsByIds = mock(() => [userPrompt]);
      const orchestrator = buildOrchestrator({
        queryChroma,
        searchObservations,
        getUserPromptsByIds,
      });

      const result = await orchestrator.search({
        query: "テスト",
        searchType: "all",
        limit: 5,
      });

      expect(searchObservations).toHaveBeenCalledWith("テスト", expect.objectContaining({ limit: 5 }));
      expect(result.usedChroma).toBe(true);
      expect(result.strategy).toBe("hybrid");
      expect(result.results.observations).toEqual([observation]);
      expect(result.results.prompts).toEqual([userPrompt]);
    });

    it("does not supplement categories that were not requested", async () => {
      const queryChroma = mock(() =>
        Promise.resolve({
          ids: [7],
          distances: [0.1],
          metadatas: [
            {
              sqlite_id: 7,
              doc_type: "user_prompt",
              created_at_epoch: Date.now(),
            },
          ],
        }),
      );
      const searchObservations = mock(() => [observation]);
      const searchSessions = mock(() => []);
      const getUserPromptsByIds = mock(() => [userPrompt]);
      const orchestrator = buildOrchestrator({
        queryChroma,
        searchObservations,
        searchSessions,
        getUserPromptsByIds,
      });

      const result = await orchestrator.search({
        query: "テスト",
        searchType: "prompts",
        limit: 5,
      });

      expect(searchObservations).not.toHaveBeenCalled();
      expect(searchSessions).not.toHaveBeenCalled();
      expect(result.results.observations).toHaveLength(0);
    });

    it("keeps chroma strategy when supplement also finds nothing", async () => {
      const queryChroma = mock(() =>
        Promise.resolve({
          ids: [7],
          distances: [0.1],
          metadatas: [
            {
              sqlite_id: 7,
              doc_type: "user_prompt",
              created_at_epoch: Date.now(),
            },
          ],
        }),
      );
      const searchObservations = mock(() => []);
      const getUserPromptsByIds = mock(() => [userPrompt]);
      const orchestrator = buildOrchestrator({
        queryChroma,
        searchObservations,
        getUserPromptsByIds,
      });

      const result = await orchestrator.search({
        query: "テスト",
        searchType: "all",
        limit: 5,
      });

      expect(searchObservations).toHaveBeenCalled();
      expect(result.usedChroma).toBe(true);
      expect(result.strategy).toBe("chroma");
      expect(result.results.prompts).toEqual([userPrompt]);
      expect(result.results.observations).toHaveLength(0);
      const supplementOptions = (searchObservations.mock.calls[0] as any[])[1];
      expect(supplementOptions.dateRange).toBeUndefined();
    });

    it("preserves an explicit dateRange in supplement queries", async () => {
      const queryChroma = mock(() =>
        Promise.resolve({
          ids: [7],
          distances: [0.1],
          metadatas: [
            {
              sqlite_id: 7,
              doc_type: "user_prompt",
              created_at_epoch: Date.now(),
            },
          ],
        }),
      );
      const searchObservations = mock(() => []);
      const getUserPromptsByIds = mock(() => [userPrompt]);
      const orchestrator = buildOrchestrator({
        queryChroma,
        searchObservations,
        getUserPromptsByIds,
      });

      const dateRange = { start: 123, end: 456 };
      await orchestrator.search({
        query: "テスト",
        searchType: "all",
        limit: 5,
        dateRange,
      });

      expect(searchObservations).toHaveBeenCalledWith(
        "テスト",
        expect.objectContaining({
          dateRange,
        }),
      );
    });
  });
});

describe("search-request-boundary.test.ts", () => {
  // Each SessionSearch leg returns [] when none of the filters apply to it, so a filter-only

  // search like obs_type-only no longer 400s on the sessions/prompts legs. The request as a

  // whole still needs a query or at least one filter: that check lives at the request boundary.

  describe("search request boundary", () => {
    let db: Database;
    let store: SessionStore;
    let manager: SearchManager;

    beforeEach(() => {
      db = new Database(":memory:");
      store = new SessionStore(db);
      const search = new SessionSearch(db);
      manager = new SearchManager(search, store, null, new FormattingService(), new TimelineService());

      const sdkId = store.createSDKSession("boundary-content", "boundary-project", "prompt");
      store.ensureMemorySessionIdRegistered(sdkId, "boundary-mem");
      store.storeObservation(
        "boundary-mem",
        "boundary-project",
        {
          type: "bugfix",
          title: "Fixed the flaky boundary",
          subtitle: null,
          facts: [],
          narrative: "a bugfix narrative",
          concepts: ["gotcha"],
          files_read: [],
          files_modified: [],
        },
        1,
      );
    });

    afterEach(() => {
      db.close();
    });

    async function expectInvalidSearchRequest(run: () => Promise<unknown>): Promise<void> {
      const error = await run().then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).statusCode).toBe(400);
      expect((error as AppError).code).toBe("INVALID_SEARCH_REQUEST");
    }

    it("returns observations for an obs_type-only search with no project", async () => {
      const result = await manager.search({ obs_type: "bugfix", format: "json" });
      expect(result.observations.map((o: { title: string }) => o.title)).toEqual(["Fixed the flaky boundary"]);
      expect(result.sessions).toEqual([]);
      expect(result.prompts).toEqual([]);
    });

    it("returns observations for a concepts-only search with no project", async () => {
      const result = await manager.search({ concepts: "gotcha", format: "json" });
      expect(result.observations.map((o: { title: string }) => o.title)).toEqual(["Fixed the flaky boundary"]);
    });

    it("rejects a search with no query and no filter with a 400", async () => {
      await expectInvalidSearchRequest(() => manager.search({ format: "json" }));
    });

    it("treats a category-only type as no filter", async () => {
      await expectInvalidSearchRequest(() => manager.search({ type: "observations", format: "json" }));
    });

    it("rejects an orchestrator search with no query and no filter with a 400", async () => {
      await expectInvalidSearchRequest(() => manager.getOrchestrator().search({ limit: 5 }));
    });

    it("returns rows from an orchestrator search filtered only by obs_type", async () => {
      const result = await manager.getOrchestrator().search({ obs_type: "bugfix" });
      expect(result.results.observations.map((o) => o.title)).toEqual(["Fixed the flaky boundary"]);
    });

    it("refuses to build a corpus from an empty filter instead of writing an empty corpus", async () => {
      const writes: unknown[] = [];
      const builder = new CorpusBuilder(store, manager.getOrchestrator(), {
        write: (corpus: unknown) => writes.push(corpus),
      } as any);

      await expectInvalidSearchRequest(() => builder.build("everything", "", {}));
      expect(writes).toEqual([]);
    });
  });
});

describe("semantic-filtered-candidates.test.ts", () => {
  // SQLite, ChromaSync fragment deduplication, request normalization and HTTP

  // handlers are real; restore the shared transport after each scenario.

  async function runFixture(env: Record<string, string> = {}) {
    const store = new SessionStore(":memory:");
    const sid = store.createSDKSession("content", "filtered", "ask");
    store.ensureMemorySessionIdRegistered(sid, "memory");
    const now = Date.now();
    const field = env.FILTER_FIELD;
    const cap = env.BUDGET_SCENARIO === "1";
    const sparseCategory = env.SPARSE_CATEGORY as "observations" | "sessions" | "prompts" | undefined;
    const categories = ["observations", "sessions", "prompts"] as const;
    const wanted = {
      observations: [] as number[],
      sessions: [] as number[],
      prompts: [] as number[],
    };
    const docs: { id: string; metadata: Record<string, any> }[] = [];
    const make = (name: string, wanted: boolean, keyword = false, archived = false) => {
      const epoch =
        archived || (!wanted && (field === "recency" || field === "dateRange")) ? now - 120 * 86400000 : now;
      const id = store.storeObservation(
        "memory",
        "filtered",
        {
          type: wanted ? "decision" : "discovery",
          title: name,
          subtitle: null,
          narrative: keyword ? "retrievalneedle" : "A semantic paraphrase without the literal query",
          facts: [],
          concepts: wanted ? ["target"] : ["other"],
          files_read: wanted ? ["src/target.ts"] : ["src/other.ts"],
          files_modified: [],
        },
        1,
        0,
        epoch,
      ).id;
      for (let n = 0; n < Number(env.FRAGMENTS || 1); n++)
        docs.push({
          id: "obs_" + id + "_fact_" + n,
          metadata: {
            sqlite_id: id,
            doc_type: "observation",
            project: "filtered",
            created_at_epoch: epoch,
          },
        });
      return id;
    };
    const makeCategory = (category: keyof typeof wanted, keyword = false) => {
      const n = wanted[category].length + 1;
      let id;
      if (category === "observations") id = make("Eligible observation " + n, true, keyword);
      else {
        id =
          category === "sessions"
            ? store.storeSummary(
                "memory",
                "filtered",
                {
                  request: "Eligible summary " + n,
                  investigated: null,
                  learned: null,
                  completed: keyword ? "retrievalneedle" : "A semantic paraphrase",
                  next_steps: null,
                  notes: null,
                },
                n,
                0,
                now,
              ).id
            : Number(
                store.db
                  .prepare(
                    "INSERT INTO user_prompts (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch) VALUES (?, ?, ?, ?, ?, ?)",
                  )
                  .run(
                    sid,
                    "content",
                    n,
                    keyword ? "retrievalneedle" : "Eligible question " + n,
                    new Date(now).toISOString(),
                    now,
                  ).lastInsertRowid,
              );
        docs.push({
          id: category === "sessions" ? "summary_" + id + "_request" : "prompt_" + id,
          metadata: {
            sqlite_id: id,
            doc_type: category === "sessions" ? "session_summary" : "user_prompt",
            project: "filtered",
            created_at_epoch: now,
          },
        });
      }
      wanted[category].push(id);
      return id;
    };
    // Just past the 1600-candidate semantic work cap: enough to reach the cap, small
    // enough that cap-scenario fixtures stay inside their test timeout.
    const excludedCount = cap ? 2048 : 140;
    let first, second, third;
    if (sparseCategory) {
      // Each table starts at ID 1. Full categories must not hide the sparse
      // category, and hydration caches must keep their identities distinct.
      for (const category of categories) makeCategory(category);
      for (let n = 1; n < Number(env.FULL_CATEGORY_COUNT || 25); n++) {
        for (const category of categories) if (category !== sparseCategory) makeCategory(category);
      }
      for (let n = 0; n < excludedCount; n++) make("Excluded " + n, false, false, true);
      for (let n = 1; n < 25; n++) makeCategory(sparseCategory, cap);
    } else {
      // The partial-page fallback must not reintroduce an expired keyword match.
      if (cap) make("Expired keyword match", true, true, true);
      first = make("First semantic match", true, env.DUPLICATE_KEYWORD === "1");
      for (let i = 0; i < excludedCount; i++) make("Excluded " + i, false);
      second = make("Second matching memory", true, cap);
      third = make("Third matching memory", true, cap);
    }
    const matches = (where: any, meta: Record<string, any>): boolean =>
      !where ||
      (where.$and
        ? where.$and.every((w: any) => matches(w, meta))
        : where.$or
          ? where.$or.some((w: any) => matches(w, meta))
          : Object.entries(where as Record<string, any>).every(([key, value]) =>
              typeof value === "object" && value.$in ? value.$in.includes(meta[key]) : meta[key] === value,
            ));
    const calls: any[] = [];
    const hydrated: number[] = [];
    const hydratedByCategory = {
      observations: hydrated,
      sessions: [] as number[],
      prompts: [] as number[],
    };
    for (const [category, method] of [
      ["observations", "getObservationsByIds"],
      ["sessions", "getSessionSummariesByIds"],
      ["prompts", "getUserPromptsByIds"],
    ] as const) {
      const nativeHydrate = store[method].bind(store);
      store[method] = (ids: number[], options: any) => {
        hydratedByCategory[category].push(...ids);
        return nativeHydrate(ids, options);
      };
    }
    let restoreCallTool = () => {};
    let server: Server | undefined;
    try {
      restoreCallTool = stubChromaCallTool(async (name: string, args: any) => {
        if (name === "chroma_create_collection") return {};
        if (name !== "chroma_query_documents") throw new Error("Unexpected tool " + name);
        calls.push(args);
        const hits = docs.filter((d) => matches(args.where, d.metadata)).slice(0, args.n_results);
        return {
          ids: [hits.map((d) => d.id)],
          metadatas: [hits.map((d) => d.metadata)],
          distances: [hits.map(() => 0.1)],
        };
      });
      const chroma = new ChromaSync("filtered");
      const windows: number[] = [];
      const queryChroma = chroma.queryChroma.bind(chroma);
      chroma.queryChroma = (...args) => {
        windows.push(args[1]);
        return queryChroma(...args);
      };
      const manager = new SearchManager(
        new SessionSearch(store.db),
        store,
        chroma,
        new FormattingService(),
        new TimelineService(),
      );
      const filter =
        field === "dateRange"
          ? { dateStart: new Date(now - 86400000).toISOString() }
          : field === "obs_type" || cap
            ? { obs_type: "decision" }
            : field === "concepts"
              ? { concepts: "target" }
              : field === "files"
                ? { files: "src/target.ts" }
                : {};
      const args = {
        query: "retrievalneedle",
        project: "filtered",
        type: env.SEARCH_TYPE || (sparseCategory ? "all" : "observations"),
        orderBy: "relevance",
        limit: env.LIMIT || (sparseCategory ? "20" : "2"),
        offset: env.OFFSET || "0",
        ...filter,
      };
      if (env.SEARCH_TYPE === "default") delete args.type;
      const app = express();
      new SearchRoutes(manager).setupRoutes(app);
      server = app.listen(0, "127.0.0.1");
      if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
      const results = [];
      for (const pipeline of ["http", "orchestrator", ...(sparseCategory ? ["strategy"] : [])]) {
        calls.length = 0;
        windows.length = 0;
        for (const ids of Object.values(hydratedByCategory)) ids.length = 0;
        const result =
          pipeline === "http"
            ? await (
                await fetch(
                  "http://127.0.0.1:" +
                    server.address().port +
                    "/api/search?" +
                    new URLSearchParams({ ...args, format: "json" }),
                )
              ).json()
            : pipeline === "orchestrator"
              ? await manager.getOrchestrator().search(args)
              : await new ChromaSearchStrategy(chroma, store).search({
                  ...args,
                  searchType: args.type?.includes(",") ? args.type.split(",") : args.type,
                  limit: Number(args.limit),
                  offset: Number(args.offset),
                });
        const body = pipeline === "http" ? result : result.results;
        const allIds = Object.fromEntries(
          categories.map((category) => [category, body[category].map((row) => row.id)]),
        );
        results.push({
          pipeline,
          ids: allIds.observations,
          allIds,
          calls: [...calls],
          windows: [...windows],
          hydrated: [...hydrated],
          hydratedByCategory: structuredClone(hydratedByCategory),
          budgetReached: result.semanticBudgetReached,
        });
      }
      return { first, second, third, wanted, results };
    } finally {
      restoreCallTool();
      server?.closeAllConnections();
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      store.close();
    }
  }

  // Each runs several fixtures past the work cap: seconds on a fast CPU, ~30 s
  // at a fifth of one CPU (CI's Firecracker VMs are ~5x slower). A timeout
  // here also corrupts later tests: the timed-out body keeps querying the
  // shared transport, so leave generous headroom.
  const WORK_CAP_TEST_TIMEOUT_MS = 150_000;

  describe("unified semantic candidates after row filtering", () => {
    for (const sparseCategory of ["observations", "sessions", "prompts"]) {
      it(`fills all-category pages when ${sparseCategory} are sparse in the initial prefix`, async () => {
        const result = await runFixture({ SPARSE_CATEGORY: sparseCategory });
        for (const row of result.results) {
          for (const category of ["observations", "sessions", "prompts"]) {
            expect(row.allIds[category], row.pipeline + ":" + category).toEqual(result.wanted[category].slice(0, 20));
            expect(new Set(row.hydratedByCategory[category]).size).toBe(row.hydratedByCategory[category].length);
          }
          expect(row.calls.length).toBeLessThanOrEqual(10);
        }
      });
    }

    it("fills each category through offset + limit before paging", async () => {
      const result = await runFixture({
        SPARSE_CATEGORY: "observations",
        OFFSET: "19",
        LIMIT: "2",
      });
      for (const row of result.results) {
        for (const category of ["observations", "sessions", "prompts"])
          expect(row.allIds[category]).toEqual(result.wanted[category].slice(19, 21));
      }
    });

    it(
      "fills partial category pages at the work cap while preserving semantic matches",
      async () => {
        for (const sparseCategory of ["observations", "sessions", "prompts"]) {
          const result = await runFixture({
            SPARSE_CATEGORY: sparseCategory,
            BUDGET_SCENARIO: "1",
          });
          for (const row of result.results) {
            expect(row.allIds[sparseCategory][0]).toBe(result.wanted[sparseCategory][0]);
            expect(row.allIds[sparseCategory]).toHaveLength(row.pipeline === "strategy" ? 1 : 20);
            if (row.pipeline === "strategy") expect(row.budgetReached).toBe(true);
            for (const category of ["observations", "sessions", "prompts"]) {
              expect(row.allIds[category].every((id: number) => result.wanted[category].includes(id))).toBe(true);
              expect(new Set(row.allIds[category]).size).toBe(row.allIds[category].length);
            }
            expect(row.calls.length).toBeLessThanOrEqual(10);
            expect(
              row.calls.reduce((total: number, call: { n_results: number }) => total + call.n_results, 0),
            ).toBeLessThanOrEqual(13100);
          }
        }
      },
      WORK_CAP_TEST_TIMEOUT_MS,
    );

    it("ignores unrequested categories when their selected pages are full", async () => {
      const result = await runFixture({
        SPARSE_CATEGORY: "sessions",
        SEARCH_TYPE: "observations,prompts",
        FULL_CATEGORY_COUNT: "200",
      });
      for (const row of result.results) {
        expect(row.allIds.sessions).toEqual([]);
        expect(row.allIds.observations).toEqual(result.wanted.observations.slice(0, 20));
        expect(row.allIds.prompts).toEqual(result.wanted.prompts.slice(0, 20));
        expect(row.windows).toEqual([100]);
      }
    });

    it("fills partial pages for the default all-category selection", async () => {
      const result = await runFixture({
        SPARSE_CATEGORY: "prompts",
        SEARCH_TYPE: "default",
      });
      for (const row of result.results) expect(row.allIds.prompts).toEqual(result.wanted.prompts.slice(0, 20));
    });

    it("checks both categories of an explicit multi-category selection", async () => {
      for (const sparseCategory of ["observations", "prompts"]) {
        const result = await runFixture({
          SPARSE_CATEGORY: sparseCategory,
          SEARCH_TYPE: "observations,prompts",
        });
        for (const row of result.results) {
          expect(row.allIds.sessions).toEqual([]);
          for (const category of ["observations", "prompts"])
            expect(row.allIds[category]).toEqual(result.wanted[category].slice(0, 20));
        }
      }
    });

    for (const field of ["recency", "dateRange", "obs_type", "concepts", "files"]) {
      it(`fills a partial semantic page beyond the first 100 candidates for ${field}`, async () => {
        const result = await runFixture({ FILTER_FIELD: field });
        for (const row of result.results) {
          expect(row.ids, row.pipeline).toEqual([result.first, result.second]);
          expect(row.calls.length).toBeLessThanOrEqual(10);
          expect(new Set(row.hydrated).size).toBe(row.hydrated.length);
        }
      });
    }

    it("finds later filtered pages without repeating earlier semantic rows", async () => {
      const result = await runFixture({ FILTER_FIELD: "concepts", OFFSET: "1" });
      for (const row of result.results) expect(row.ids).toEqual([result.second, result.third]);
    });

    it("does not mistake a short deduplicated fragment prefix for exhaustion", async () => {
      const result = await runFixture({
        FILTER_FIELD: "concepts",
        FRAGMENTS: "5",
      });
      for (const row of result.results) expect(row.ids).toEqual([result.first, result.second]);
    });

    it(
      "retains semantic matches and fills remaining slots with filtered keywords at the work cap",
      async () => {
        for (const duplicate of ["0", "1"]) {
          const result = await runFixture({
            BUDGET_SCENARIO: "1",
            DUPLICATE_KEYWORD: duplicate,
          });
          for (const row of result.results) {
            expect(row.ids[0]).toBe(result.first);
            expect(row.ids).toHaveLength(2);
            expect([result.second, result.third]).toContain(row.ids[1]);
            expect(new Set(row.ids).size).toBe(row.ids.length);
            expect(row.calls.length).toBeLessThanOrEqual(10);
            expect(
              row.calls.reduce((total: number, call: { n_results: number }) => total + call.n_results, 0),
            ).toBeLessThanOrEqual(13100);
            expect(row.hydrated.length).toBeLessThanOrEqual(1600);
            expect(new Set(row.hydrated).size).toBe(row.hydrated.length);
          }
        }
      },
      WORK_CAP_TEST_TIMEOUT_MS,
    );
  });
});

describe("semantic-fragment-window.test.ts", () => {
  type Metadata = {
    sqlite_id: number;
    doc_type: string;
    project: string;
    created_at_epoch: number;
  };

  function matches(where: any, meta: Metadata): boolean {
    if (!where) return true;
    if (where.$and) return where.$and.every((part: any) => matches(part, meta));
    if (where.$or) return where.$or.some((part: any) => matches(part, meta));
    return Object.entries(where).every(([key, value]: [string, any]) =>
      value?.$in ? value.$in.includes(meta[key as keyof Metadata]) : meta[key as keyof Metadata] === value,
    );
  }

  describe("semantic row-id fallback with multiple fragments per memory", () => {
    for (const pipeline of ["http", "strategy"] as const) {
      it(`keeps summaries already present in the narrowed window through ${pipeline}`, async () => {
        const store = new SessionStore(":memory:");
        const docs: Array<{ id: string; metadata: Metadata }> = [];
        const observations: number[] = [];
        const summaries: number[] = [];
        const now = Date.now();
        for (const project of ["fragment-scope", "other-project"]) {
          const session = store.createSDKSession(project, project, "a question");
          store.ensureMemorySessionIdRegistered(session, `memory-${project}`);
          // A large project crowds the scoped rows out of the initial global
          // window. The narrowed window then holds every scoped row: 60 * 30
          // observation facts plus 20 summary requests, under its 2,000 slots.
          const rowCount = project === "other-project" ? 50 : 60;
          const factCount = project === "other-project" ? 40 : 30;
          for (let n = 0; n < rowCount; n++) {
            const facts = Array.from({ length: factCount }, (_, i) => `Finding ${n}, detail ${i}`);
            const id = store.storeObservation(
              `memory-${project}`,
              project,
              {
                type: "discovery",
                title: `${project} finding ${n}`,
                subtitle: null,
                narrative: null,
                facts,
                concepts: [],
                files_read: [],
                files_modified: [],
              },
              1,
              0,
              now,
            ).id;
            if (project === "fragment-scope") observations.push(id);
            const fragments = facts.map((_, i) => ({
              id: `obs_${id}_fact_${i}`,
              metadata: {
                sqlite_id: id,
                doc_type: "observation",
                project,
                created_at_epoch: now,
              },
            }));
            if (project === "other-project") docs.unshift(...fragments);
            else docs.push(...fragments);
          }
        }
        for (let n = 0; n < 20; n++) {
          const id = store.storeSummary(
            "memory-fragment-scope",
            "fragment-scope",
            {
              request: `Summary ${n}`,
              investigated: null,
              learned: null,
              completed: null,
              next_steps: null,
              notes: null,
            },
            n + 1,
            0,
            now,
          ).id;
          summaries.push(id);
          docs.push({
            id: `summary_${id}_request`,
            metadata: {
              sqlite_id: id,
              doc_type: "session_summary",
              project: "fragment-scope",
              created_at_epoch: now,
            },
          });
        }

        let restoreCallTool = () => {};
        const calls: any[] = [];
        let server: Server | undefined;
        try {
          // Only the external Chroma transport is replaced. SQLite scope
          // resolution, fragment deduplication, hydration and pagination run.
          restoreCallTool = stubChromaCallTool(async (name: string, args: any) => {
            if (name === "chroma_create_collection") return {};
            if (name !== "chroma_query_documents") throw new Error(`Unexpected tool ${name}`);
            calls.push(args);
            const hits = docs.filter((doc) => matches(args.where, doc.metadata)).slice(0, args.n_results);
            return {
              ids: [hits.map((doc) => doc.id)],
              metadatas: [hits.map((doc) => doc.metadata)],
              distances: [hits.map((_, i) => i / 10000)],
            };
          });
          const chroma = new ChromaSync("fragment-scope");
          let result: any;
          if (pipeline === "http") {
            const manager = new SearchManager(
              new SessionSearch(store.db),
              store,
              chroma,
              new FormattingService(),
              new TimelineService(),
            );
            const app = express();
            new SearchRoutes(manager).setupRoutes(app);
            server = app.listen(0, "127.0.0.1");
            if (!server.listening) await new Promise<void>((resolve) => server!.once("listening", resolve));
            const address = server.address();
            if (!address || typeof address === "string") throw new Error("Missing HTTP address");
            const response = await fetch(
              `http://127.0.0.1:${address.port}/api/search?` +
                new URLSearchParams({
                  query: "semantic paraphrase",
                  project: "fragment-scope",
                  type: "observations,sessions",
                  orderBy: "relevance",
                  limit: "20",
                  format: "json",
                }),
            );
            expect(response.status).toBe(200);
            result = await response.json();
          } else {
            result = (
              await new ChromaSearchStrategy(chroma, store).search({
                query: "semantic paraphrase",
                project: "fragment-scope",
                searchType: ["observations", "sessions"],
                orderBy: "relevance",
                limit: 20,
              })
            ).results;
          }
          expect(result.sessions.map((row: { id: number }) => row.id)).toEqual(summaries);
          expect(result.observations.map((row: { id: number }) => row.id)).toEqual(observations.slice(0, 20));
          // The first global query and one scoped query already contain the
          // complete answer; no larger window or plain-filter retry is needed.
          expect(calls).toHaveLength(2);
          expect(calls[0].where).toBeUndefined();
          expect(Object.keys(calls[1].where)).toEqual(["sqlite_id"]);
        } finally {
          restoreCallTool();
          server?.closeAllConnections();
          if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
          store.close();
        }
      });
    }
  });
});

describe("semantic-pagination.test.ts", () => {
  let store: SessionStore;

  afterEach(() => store?.close());

  function fixture({
    count = 8,
    ranking = Array.from({ length: count }, (_, index) => index + 1),
    ties = false,
    observationsOnly = false,
  } = {}) {
    ModeManager.getInstance().loadMode("code");
    store = new SessionStore(":memory:");
    const sessionId = store.createSDKSession("content", "auth-service", "Authentication");
    store.ensureMemorySessionIdRegistered(sessionId, "memory");
    const epoch = Date.now();
    for (let n = 1; n <= count; n++) {
      const timestamp = ties ? epoch : epoch - n * 1000;
      store.storeObservation(
        "memory",
        "auth-service",
        {
          type: n % 2 ? "bugfix" : "discovery",
          title: `Authentication fix ${n}`,
          subtitle: null,
          narrative: "Token renewal preserves active sessions",
          facts: [],
          concepts: n % 2 ? ["problem-solution"] : [],
          files_read: n % 2 ? ["src/auth.ts"] : [],
          files_modified: [],
        },
        n,
        0,
        timestamp,
      );
      store.storeSummary(
        "memory",
        "auth-service",
        {
          request: `Authentication task ${n}`,
          investigated: null,
          learned: null,
          completed: null,
          next_steps: null,
          notes: null,
        },
        n,
        0,
        timestamp,
      );
      store.db
        .prepare(
          `INSERT INTO user_prompts
      (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
      VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(sessionId, "content", n, `Authentication question ${n}`, new Date(timestamp).toISOString(), timestamp);
    }
    // Only vector ranking is controlled; filtering, hydration, union and paging use real SQLite.
    const chroma = Object.create(ChromaSync.prototype) as ChromaSync;
    const categories = observationsOnly ? ["observation"] : ["observation", "session_summary", "user_prompt"];
    chroma.queryChroma = async () => ({
      ids: ranking.flatMap((id) => categories.map(() => id)),
      distances: ranking.flatMap((_, index) => categories.map(() => index / 10)),
      metadatas: ranking.flatMap((id) =>
        categories.map((doc_type) => ({
          sqlite_id: id,
          doc_type,
          project: "auth-service",
          platform_source: "claude",
          created_at_epoch: ties ? epoch : epoch - id * 1000,
        })),
      ),
    });
    const sqlite = new SessionSearch(store.db);
    const manager = (vector: ChromaSync | null = chroma) =>
      new SearchManager(sqlite, store, vector, new FormattingService(), new TimelineService());
    return {
      chroma,
      manager,
      orchestrator: new SearchOrchestrator(sqlite, store, chroma),
    };
  }

  async function withSearchRoute(manager: SearchManager, check: (url: string) => Promise<void>) {
    const app = express();
    new SearchRoutes(manager).setupRoutes(app);
    const server = app.listen(0, "127.0.0.1");
    if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No owned HTTP address");
    try {
      await check(`http://127.0.0.1:${address.port}/api/search`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  describe("semantic memory pagination", () => {
    for (const orderBy of ["relevance", "date_asc", "date_desc"] as const) {
      for (const ties of [false, true]) {
        it(`pages the observation-only HTTP endpoint in ${orderBy}, timestamp ties=${ties}`, async () => {
          const ranking = [5, 1, 7, 3];
          const { manager } = fixture({ ranking, ties, observationsOnly: true });
          const ascending = ties ? [1, 2, 3, 4, 5, 6, 7, 8] : [8, 7, 6, 5, 4, 3, 2, 1];
          const ordered =
            orderBy === "relevance" ? ranking : orderBy === "date_asc" ? ascending : [...ascending].reverse();
          await withSearchRoute(manager(), async (url) => {
            for (const offset of [0, 2, 6, 8]) {
              const query = new URLSearchParams({
                query: "Authentication",
                project: "auth-service",
                orderBy,
                limit: "2",
                offset: String(offset),
                type: "bugfix,discovery",
              });
              const response = await fetch(`${url}/observations?${query}`);
              expect(response.status).toBe(200);
              const body = (await response.json()) as {
                content: Array<{ text: string }>;
              };
              const ids = [...body.content[0].text.matchAll(/^\| #(\d+) \|/gm)].map((match) => Number(match[1]));
              expect(ids).toEqual(ordered.slice(offset, offset + 2));
            }
          });
        });
      }
    }

    it("retains observation-only HTTP pages when semantic search is absent or fails", async () => {
      const { chroma, manager } = fixture();
      chroma.queryChroma = async () => {
        throw new Error("Controlled vector outage");
      };
      for (const vector of [null, chroma]) {
        await withSearchRoute(manager(vector), async (url) => {
          const query = new URLSearchParams({
            query: "Authentication",
            project: "auth-service",
            orderBy: "date_desc",
            type: "bugfix",
            limit: "2",
            offset: "1",
          });
          const response = await fetch(`${url}/observations?${query}`);
          expect(response.status).toBe(200);
          const body = (await response.json()) as {
            content: Array<{ text: string }>;
          };
          expect([...body.content[0].text.matchAll(/^\| #(\d+) \|/gm)].map((match) => Number(match[1]))).toEqual([
            3, 5,
          ]);
        });
      }
    });

    it("applies observation-only row filters before slicing the semantic page", async () => {
      const { manager } = fixture({
        ranking: [2, 5, 4, 1, 8, 7, 6, 3],
        observationsOnly: true,
      });
      await withSearchRoute(manager(), async (url) => {
        for (const filter of [{ type: "bugfix" }, { concepts: "problem-solution" }, { files: "src/auth.ts" }]) {
          const query = new URLSearchParams({
            query: "Authentication",
            project: "auth-service",
            limit: "2",
            offset: "1",
            ...filter,
          });
          const response = await fetch(`${url}/observations?${query}`);
          expect(response.status).toBe(200);
          const body = (await response.json()) as {
            content: Array<{ text: string }>;
          };
          expect([...body.content[0].text.matchAll(/^\| #(\d+) \|/gm)].map((match) => Number(match[1]))).toEqual([
            1, 7,
          ]);
        }
      });
    });

    it("retains the observation-only default limit and filter-only requests", async () => {
      const { chroma, manager } = fixture({ count: 30, observationsOnly: true });
      for (const textQuery of ["Authentication", ""]) {
        await withSearchRoute(manager(textQuery ? chroma : null), async (url) => {
          const offset = textQuery ? 0 : 5;
          const query = new URLSearchParams({
            query: textQuery,
            project: "auth-service",
            orderBy: "date_desc",
            offset: String(offset),
          });
          const response = await fetch(`${url}/observations?${query}`);
          expect(response.status).toBe(200);
          const body = (await response.json()) as {
            content: Array<{ text: string }>;
          };
          expect([...body.content[0].text.matchAll(/^\| #(\d+) \|/gm)].map((match) => Number(match[1]))).toEqual(
            Array.from({ length: 20 }, (_, index) => index + offset + 1),
          );
        });
      }
    });

    for (const category of SEARCH_CATEGORIES) {
      it(`pages ${category} through SearchManager without repeating the first page`, async () => {
        const { manager } = fixture();
        for (const offset of [0, 2, 6, 8]) {
          const result = await manager().search({
            query: "Authentication",
            type: category,
            project: "auth-service",
            format: "json",
            limit: 2,
            offset,
          });
          expect(result[category].map((row: { id: number }) => row.id)).toEqual(
            [1, 2, 3, 4, 5, 6, 7, 8].slice(offset, offset + 2),
          );
        }
      });

      it(`pages ${category} through the orchestrator after empty-category supplementation`, async () => {
        const { orchestrator } = fixture();
        for (const offset of [0, 2, 6, 8]) {
          const result = await orchestrator.search({
            query: "Authentication",
            searchType: category,
            project: "auth-service",
            limit: 2,
            offset,
          });
          expect(result.results[category].map((row) => row.id)).toEqual(
            [1, 2, 3, 4, 5, 6, 7, 8].slice(offset, offset + 2),
          );
        }
      });
    }

    for (const orderBy of ["date_asc", "date_desc"] as const) {
      for (const category of ["sessions", "prompts"] as const) {
        it(`pages semantic-only ${category} with tied timestamps in ${orderBy}`, async () => {
          const { chroma, manager, orchestrator } = fixture({
            count: 4,
            ties: true,
          });
          const ordered = orderBy === "date_asc" ? [1, 2, 3, 4] : [4, 3, 2, 1];
          const args = {
            query: "SemanticOnly",
            project: "auth-service",
            orderBy,
            limit: 2,
          };
          for (const offset of [0, 2, 4]) {
            const expected = ordered.slice(offset, offset + 2);
            const unified = await manager().search({
              ...args,
              type: category,
              format: "json",
              offset,
            });
            expect(unified[category].map((row: { id: number }) => row.id)).toEqual(expected);
            const pipeline = await orchestrator.search({
              ...args,
              searchType: category,
              offset,
            });
            expect(pipeline.results[category].map((row) => row.id)).toEqual(expected);
            const direct = await new ChromaSearchStrategy(chroma, store).search({
              ...args,
              searchType: category,
              offset,
            });
            expect(direct.results[category].map((row) => row.id)).toEqual(expected);
          }
        });
      }

      for (const ties of [false, true]) {
        it(`pages the deduplicated semantic/keyword union in ${orderBy}, timestamp ties=${ties}`, async () => {
          const { manager } = fixture({ ranking: [1, 3], ties });
          const ascending = ties ? [1, 2, 3, 4, 5, 6, 7, 8] : [8, 7, 6, 5, 4, 3, 2, 1];
          const ordered = orderBy === "date_asc" ? ascending : [...ascending].reverse();
          for (const offset of [0, 2, 6, 8]) {
            const result = await manager().search({
              query: "Authentication",
              project: "auth-service",
              format: "json",
              orderBy,
              limit: 2,
              offset,
            });
            for (const category of SEARCH_CATEGORIES)
              expect(result[category].map((row: { id: number }) => row.id)).toEqual(ordered.slice(offset, offset + 2));
          }
        });
      }
    }

    for (const category of SEARCH_CATEGORIES) {
      it(`pages keyword-only ${category} through HTTP when limit is omitted`, async () => {
        const { manager } = fixture({ count: 30, ranking: [] });
        const keyword = await manager(null).search({
          query: "Authentication",
          project: "auth-service",
          type: category,
          format: "json",
          orderBy: "relevance",
          limit: 30,
        });
        const ordered = keyword[category].map((row: { id: number }) => row.id);
        expect(ordered).toHaveLength(30);
        await withSearchRoute(manager(), async (url) => {
          for (const offset of [0, 20, 30]) {
            const query = new URLSearchParams({
              query: "Authentication",
              project: "auth-service",
              type: category,
              format: "json",
              orderBy: "relevance",
              offset: String(offset),
            });
            const response = await fetch(`${url}?${query}`);
            expect(response.status).toBe(200);
            const result = (await response.json()) as Record<string, Array<{ id: number }>>;
            expect(result[category].map((row) => row.id)).toEqual(ordered.slice(offset, offset + 20));
          }
        });
      });

      it(`pages keyword-filled categories beside semantic ${category} when limit is omitted`, async () => {
        const { chroma, manager } = fixture({ count: 30 });
        const queryChroma = chroma.queryChroma;
        const docType = {
          observations: "observation",
          sessions: "session_summary",
          prompts: "user_prompt",
        }[category];
        chroma.queryChroma = async (...args) => {
          const result = await queryChroma(...args);
          const indexes = result.metadatas.flatMap((metadata, index) =>
            metadata?.doc_type === docType ? [index] : [],
          );
          return {
            ids: indexes.map((index) => result.ids[index]),
            distances: indexes.map((index) => result.distances[index]),
            metadatas: indexes.map((index) => result.metadatas[index]),
          };
        };
        const ordered = Array.from({ length: 30 }, (_, index) => index + 1);
        const keyword = await manager(null).search({
          query: "Authentication",
          project: "auth-service",
          format: "json",
          orderBy: "relevance",
          limit: 30,
        });
        for (const requested of SEARCH_CATEGORIES) expect(keyword[requested]).toHaveLength(30);
        for (const offset of [0, 20, 30]) {
          const result = await manager().search({
            query: "Authentication",
            project: "auth-service",
            format: "json",
            orderBy: "relevance",
            offset,
          });
          for (const requested of SEARCH_CATEGORIES) {
            // Omitted-limit semantic results keep their existing candidate budget.
            const expected =
              requested === category
                ? ordered.slice(offset)
                : keyword[requested].map((row: { id: number }) => row.id).slice(offset, offset + 20);
            expect(result[requested].map((row: { id: number }) => row.id)).toEqual(expected);
          }
        }
      });
    }

    it("applies observation filters before the page boundary", async () => {
      const { manager, orchestrator } = fixture();
      const args = {
        query: "Authentication",
        project: "auth-service",
        obs_type: "bugfix",
        concepts: "problem-solution",
        files: "src/auth.ts",
        limit: 2,
        offset: 2,
      };
      const unified = await manager().search({
        ...args,
        type: "observations",
        format: "json",
      });
      expect(unified.observations.map((row: { id: number }) => row.id)).toEqual([5, 7]);
      const pipeline = await orchestrator.search({
        ...args,
        searchType: "observations",
      });
      expect(pipeline.results.observations.map((row) => row.id)).toEqual([5, 7]);
    });

    it("keeps relevance order and does not refill an exhausted semantic page with keyword hits", async () => {
      const { manager, orchestrator } = fixture({ ranking: [5, 1, 7, 3] });
      const args = {
        query: "Authentication",
        project: "auth-service",
        limit: 2,
        offset: 2,
        orderBy: "relevance",
      };
      const unified = await manager().search({
        ...args,
        type: "observations",
        format: "json",
      });
      expect(unified.observations.map((row: { id: number }) => row.id)).toEqual([7, 3]);
      const pipeline = await orchestrator.search({ ...args, offset: 4 });
      for (const category of SEARCH_CATEGORIES) expect(pipeline.results[category]).toEqual([]);
      const exhausted = await manager().search({
        ...args,
        offset: 4,
        format: "json",
      });
      for (const category of SEARCH_CATEGORIES) expect(exhausted[category]).toEqual([]);
    });

    it("supports the standalone Chroma strategy and retains category supplementation", async () => {
      const { chroma, orchestrator } = fixture();
      const args = {
        query: "Authentication",
        project: "auth-service",
        limit: 2,
        offset: 2,
      };
      const direct = await new ChromaSearchStrategy(chroma, store).search(args);
      for (const category of SEARCH_CATEGORIES) expect(direct.results[category].map((row) => row.id)).toEqual([3, 4]);
      chroma.queryChroma = async () => ({
        ids: [1, 2, 3, 4],
        distances: [0.1, 0.2, 0.3, 0.4],
        metadatas: [1, 2, 3, 4].map((id) => ({
          sqlite_id: id,
          doc_type: "observation",
          created_at_epoch: Date.now(),
        })),
      });
      const supplemented = await orchestrator.search(args);
      expect(supplemented.strategy).toBe("hybrid");
      for (const category of SEARCH_CATEGORIES)
        expect(supplemented.results[category].map((row) => row.id)).toEqual([3, 4]);
    });

    it("retains SQLite-only and Chroma-error pagination", async () => {
      const { chroma, manager } = fixture();
      const args = {
        query: "Authentication",
        project: "auth-service",
        format: "json",
        limit: 2,
        offset: 2,
        orderBy: "date_desc",
      };
      for (const category of SEARCH_CATEGORIES) {
        const result = await manager(null).search({ ...args, type: category });
        expect(result[category].map((row: { id: number }) => row.id)).toEqual([3, 4]);
      }
      chroma.queryChroma = async () => {
        throw new Error("Controlled vector outage");
      };
      const result = await manager().search(args);
      for (const category of SEARCH_CATEGORIES)
        expect(result[category].map((row: { id: number }) => row.id)).toEqual([3, 4]);
    });

    it("honors string limit/offset through the real HTTP search route", async () => {
      const { manager } = fixture();
      await withSearchRoute(manager(), async (url) => {
        for (const offset of [0, 2, 8]) {
          const query = new URLSearchParams({
            query: "Authentication",
            project: "auth-service",
            type: "observations",
            format: "json",
            limit: "2",
            offset: String(offset),
          });
          const response = await fetch(`${url}?${query}`);
          expect(response.status).toBe(200);
          const result = (await response.json()) as {
            observations: Array<{ id: number }>;
          };
          expect(result.observations.map((row) => row.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8].slice(offset, offset + 2));
        }
      });
    });
  });
});

describe("sqlite-search-failures.test.ts", () => {
  describe("SQLite search failures", () => {
    it("propagates a database failure instead of reporting a successful empty result", async () => {
      const failure = new Error("database is locked");
      const strategy = new SQLiteSearchStrategy({
        searchObservations() {
          throw failure;
        },
        searchSessions: () => [],
        searchUserPrompts: () => [],
      } as any);
      let caught: unknown;
      try {
        await strategy.search({ project: "app", searchType: "observations" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(failure);
    });

    it("does not replace a saved corpus when the source SQLite connection has closed", async () => {
      const store = new SessionStore(":memory:");
      const search = new SessionSearch(store.db);
      const original = {
        name: "saved-knowledge",
        observations: [{ id: 1, title: "Existing knowledge" }],
      };
      let saved: unknown = original;
      const builder = new CorpusBuilder(store, new SearchOrchestrator(search, store, null), {
        write: (corpus: unknown) => {
          saved = corpus;
        },
      } as any);
      // With no project alias lookup, the actual failure occurs in the search
      // strategy. A successful empty search used to reach CorpusStore.write.
      store.close();
      let failed = false;
      try {
        await builder.build("saved-knowledge", "", { query: "knowledge" });
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);
      expect(saved).toBe(original);
    });

    it("still returns a successful empty search when the database has no matches", async () => {
      const store = new SessionStore(":memory:");
      try {
        const strategy = new SQLiteSearchStrategy(new SessionSearch(store.db));
        const result = await strategy.search({ project: "missing" });
        expect(result.results).toEqual({
          observations: [],
          sessions: [],
          prompts: [],
        });
        expect(result.strategy).toBe("sqlite");
      } finally {
        store.close();
      }
    });

    it("rejects the whole search when a later requested category fails", async () => {
      const failure = new Error("database disk image is malformed");
      const strategy = new SQLiteSearchStrategy({
        searchObservations: () => [{ id: 1 }],
        searchSessions() {
          throw failure;
        },
        searchUserPrompts: () => [],
      } as any);
      let caught: unknown;
      try {
        await strategy.search({
          query: "knowledge",
          searchType: ["observations", "sessions"],
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(failure);
    });
  });
});
