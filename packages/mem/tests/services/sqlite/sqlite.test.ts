// Merged from 34 test files (by-ids-limit-validation.test.ts, folder-search-pagination.test.ts, fts-update-triggers.test.ts, get-observations-by-ids-relevance.test.ts, merged-project-id-hydration.test.ts, observations-by-file-merged-project.test.ts, observations-by-file-path-candidates.test.ts, observations-by-file-recency.test.ts, parse-file-list.test.ts, recent-session-context.test.ts, search-cjk-fallback.test.ts, search-empty-input.test.ts, search-extended-cjk.test.ts, search-file-json-admission.test.ts, search-file-like-literals.test.ts, search-file-order.test.ts, search-fts-any-term-bounded.test.ts, search-fts-any-term-evidence.test.ts, search-fts-any-term.test.ts, search-fts-query-semantics.test.ts, search-fts-unicode-frequency.test.ts, search-merged-project-fts.test.ts, search-platform-source-scoping.test.ts, search-project-aliases.test.ts, search-scope-row-ids.test.ts, search-substring-terms.test.ts, session-search-find-by-folder.test.ts, session-search-path-matching.test.ts, session-store-mark-completed.test.ts, session-store-reopen-completed.test.ts, stream-rows.test.ts, timeline-anchor-tie-boundary.test.ts, timeline-bounded-hydration.test.ts, timeline-id-import-order.test.ts); each keeps its own describe block.
import { describe, it, expect, beforeEach, afterEach, spyOn, beforeAll, afterAll, test, mock } from "bun:test";
import { SessionStore } from "#/services/sqlite/SessionStore.js";
import { SessionSearch } from "#/services/sqlite/SessionSearch.js";
import { SearchOrchestrator } from "#/services/worker/search/SearchOrchestrator.js";
import { Database } from "bun:sqlite";
import { getObservationsByFilePath } from "#/services/sqlite/observations/get.js";
import { parseFileList } from "#/services/sqlite/observations/files.js";
import { ChromaSearchStrategy } from "#/services/worker/search/strategies/ChromaSearchStrategy.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SearchManager } from "#/services/worker/SearchManager.js";
import { FormattingService } from "#/services/worker/FormattingService.js";
import { TimelineService } from "#/services/worker/TimelineService.js";
import { ChromaSync } from "#/services/sync/ChromaSync.js";
import { projectReadKeys } from "#/services/sqlite/project-read-keys.js";
import { MAX_SUBSTRING_TERMS, substringTerms } from "#/services/sqlite/search-query.js";
import { isDirectChild, normalizePath } from "#/shared/path-utils.js";
import { SessionCompletionHandler } from "#/services/worker/session/SessionCompletionHandler.js";
import { type SessionManager } from "#/services/worker/SessionManager.js";
import { type SessionEventBroadcaster } from "#/services/worker/events/SessionEventBroadcaster.js";
import { type DatabaseManager } from "#/services/worker/DatabaseManager.js";
import { pageMatchingRows, streamRows } from "#/services/sqlite/stream-rows.js";
import { ModeManager } from "#/services/domain/ModeManager.js";

describe("by-ids-limit-validation.test.ts", () => {
  // Unified /api/search hands these lookups the raw query-string `limit`, so it can

  // be any string. A positive integer, as a number or a numeric string, limits the

  // rows and is bound as a parameter. Anything else means no limit, as an absent

  // limit does, and never becomes part of the SQL text.

  type LookupName = "getObservationsByIds" | "getSessionSummariesByIds" | "getUserPromptsByIds";

  type OrderBy = "date_desc" | "relevance";

  const lookupNames: LookupName[] = ["getObservationsByIds", "getSessionSummariesByIds", "getUserPromptsByIds"];

  const orderings: OrderBy[] = ["date_desc", "relevance"];

  let store: SessionStore;

  let seededIds: Record<LookupName, number[]>;

  function lookupIds(lookupName: LookupName, limit: unknown, orderBy: OrderBy): number[] {
    // Typed as a number, but the HTTP path passes whatever the query string held.
    const options = { limit: limit as number, orderBy };
    const ids = seededIds[lookupName];
    const rows =
      lookupName === "getObservationsByIds"
        ? store.getObservationsByIds(ids, options)
        : lookupName === "getSessionSummariesByIds"
          ? store.getSessionSummariesByIds(ids, options)
          : store.getUserPromptsByIds(ids, options);
    return rows.map((row) => row.id);
  }

  describe("SessionStore.*ByIds: limit is validated and bound", () => {
    beforeEach(() => {
      store = new SessionStore(":memory:");
      const sdkId = store.createSDKSession("content-limit", "p", "prompt");
      store.updateMemorySessionId(sdkId, "session-limit");
      seededIds = {
        getObservationsByIds: [],
        getSessionSummariesByIds: [],
        getUserPromptsByIds: [],
      };

      const baseTs = 1_700_000_000_000;
      for (let i = 0; i < 3; i++) {
        seededIds.getObservationsByIds.push(
          store.storeObservations(
            "session-limit",
            "p",
            [
              {
                type: "test",
                title: `obs-${i}`,
                subtitle: null,
                facts: [],
                narrative: null,
                concepts: [],
                files_read: [],
                files_modified: [],
              },
            ],
            null,
            i,
            0,
            baseTs + i * 1000,
          ).observationIds[0],
        );
        // one summary per session: summaries reference a registered memory session
        store.updateMemorySessionId(
          store.createSDKSession(`content-summary-${i}`, "p", "prompt"),
          `summary-session-${i}`,
        );
        seededIds.getSessionSummariesByIds.push(
          store.importSessionSummary({
            memory_session_id: `summary-session-${i}`,
            project: "p",
            request: `summary ${i}`,
            investigated: null,
            learned: null,
            completed: null,
            next_steps: null,
            files_read: null,
            files_edited: null,
            notes: null,
            prompt_number: i,
            discovery_tokens: 0,
            created_at: new Date(baseTs + i * 1000).toISOString(),
            created_at_epoch: baseTs + i * 1000,
          }).id,
        );
        seededIds.getUserPromptsByIds.push(store.saveUserPrompt("content-limit", i, `prompt ${i}`, sdkId));
      }
    });

    afterEach(() => {
      store.close();
    });

    for (const lookupName of lookupNames) {
      describe(lookupName, () => {
        it("treats a non-numeric limit string as no limit and keeps it out of the SQL", () => {
          const prepareSpy = spyOn(store.db, "prepare");
          const nonNumericLimit = "2 rows";
          for (const orderBy of orderings) {
            expect(lookupIds(lookupName, nonNumericLimit, orderBy)).toHaveLength(3);
          }
          expect(prepareSpy.mock.calls.some(([sql]) => String(sql).includes(nonNumericLimit))).toBe(false);
        });

        it("limits to a numeric query-string limit, bound as a parameter", () => {
          const prepareSpy = spyOn(store.db, "prepare");
          expect(lookupIds(lookupName, "2", "date_desc")).toHaveLength(2);
          expect(lookupIds(lookupName, "2", "relevance")).toEqual(seededIds[lookupName].slice(0, 2));
          const lookupSql = prepareSpy.mock.calls.map(([sql]) => String(sql)).join("\n");
          expect(lookupSql).toContain("LIMIT ?");
          expect(lookupSql).not.toMatch(/LIMIT\s+2\b/);
        });

        it("still limits with a plain number", () => {
          expect(lookupIds(lookupName, 2, "date_desc")).toHaveLength(2);
          expect(lookupIds(lookupName, 2, "relevance")).toEqual(seededIds[lookupName].slice(0, 2));
        });

        it("treats empty, zero, negative, fractional and oversized limits as no limit", () => {
          // '1e20' is an integer, but too large for SQLite to accept as a bound LIMIT.
          for (const limit of [undefined, "", 0, "0", -1, 1.5, "1e20"]) {
            for (const orderBy of orderings) {
              expect(lookupIds(lookupName, limit, orderBy)).toHaveLength(3);
            }
          }
        });
      });
    }
  });
});

describe("folder-search-pagination.test.ts", () => {
  describe("folder pages count direct children", () => {
    let store: SessionStore;
    afterEach(() => store?.close());
    function seed(path: string, epoch: number): { observation: number; summary: number } {
      const sid = `memory-${epoch}`;
      const sdkId = store.createSDKSession(`content-${epoch}`, "project", "prompt");
      store.ensureMemorySessionIdRegistered(sdkId, sid);
      const observation = store.storeObservation(
        sid,
        "project",
        {
          type: "discovery",
          title: sid,
          subtitle: null,
          narrative: sid,
          facts: [],
          concepts: [],
          files_read: [path],
          files_modified: [],
        },
        1,
        0,
        epoch,
      ).id;
      const summary = store.importSessionSummary({
        memory_session_id: sid,
        project: "project",
        request: sid,
        investigated: null,
        learned: null,
        completed: null,
        next_steps: null,
        notes: null,
        files_read: JSON.stringify([path]),
        files_edited: null,
        prompt_number: 1,
        discovery_tokens: 0,
        created_at: new Date(epoch).toISOString(),
        created_at_epoch: epoch,
      }).id;
      return { observation, summary };
    }
    for (const withChroma of [false, true]) {
      it(`forwards URL pagination through actual ${withChroma ? "hybrid" : "SQLite"} orchestration`, async () => {
        store = new SessionStore(":memory:");
        const search = new SessionSearch(store.db);
        const second = seed("src/second.ts", 100);
        seed("src/nested/file.ts", 101);
        seed("src/first.ts", 102);
        const chroma = withChroma
          ? {
              queryChroma: async () => ({
                ids: [],
                distances: [],
                metadatas: [],
              }),
            }
          : null;
        const orchestrator = new SearchOrchestrator(search, store, chroma as any);
        const page = await orchestrator.findByFile("src", {
          project: "project",
          isFolder: true,
          limit: "1",
          offset: "1",
        });
        expect(page.observations.map((row) => row.id)).toEqual([second.observation]);
        expect(page.sessions.map((row) => row.id)).toEqual([second.summary]);
      });
    }
    it("stops the native SQLite iterator as soon as a numeric-string page is filled", () => {
      store = new SessionStore(":memory:");
      const search = new SessionSearch(store.db);
      for (let i = 1; i <= 10; i++) seed(`src/nested/n${i}.ts`, 100 + i);
      const wanted = seed("src/direct.ts", 200);
      let yielded = 0;
      const prepare = store.db.prepare.bind(store.db);
      const spy = spyOn(store.db, "prepare").mockImplementation((sql: string) => {
        const statement = prepare(sql);
        if (sql.includes("json_each") && sql.includes("SELECT o.*")) {
          const iterate = statement.iterate.bind(statement);
          statement.iterate = function* (...params: any[]) {
            for (const row of iterate(...params)) {
              yielded++;
              yield row;
            }
          } as typeof statement.iterate;
        }
        return statement;
      });
      try {
        const results = search.findByFile("src", {
          project: "project",
          isFolder: true,
          limit: "1" as unknown as number,
        });
        expect(results.observations.map((row) => row.id)).toEqual([wanted.observation]);
        expect(yielded).toBe(1);
        yielded = 0;
        expect(
          search.findByFile("src", {
            project: "project",
            isFolder: true,
            limit: 0,
          }),
        ).toEqual({ observations: [], sessions: [] });
        expect(yielded).toBe(0);
        expect(() =>
          search.findByFile("src", {
            project: "project",
            isFolder: true,
            limit: -1,
          }),
        ).toThrow("non-negative integer");
      } finally {
        spy.mockRestore();
      }
    });
    it("finds direct children even after more than three pages of nested candidates", () => {
      store = new SessionStore(":memory:");
      const search = new SessionSearch(store.db);
      const wanted = seed("src/direct.ts", 100);
      for (let i = 1; i <= 5; i++) seed(`src/nested/n${i}.ts`, 100 + i);
      const result = search.findByFile("src", {
        project: "project",
        isFolder: true,
        limit: 1,
      });
      expect(result.observations.map((row) => row.id)).toEqual([wanted.observation]);
      expect(result.sessions.map((row) => row.id)).toEqual([wanted.summary]);
    });
    it("applies offset to the matching children rather than the nested candidates", () => {
      store = new SessionStore(":memory:");
      const search = new SessionSearch(store.db);
      const second = seed("src/second.ts", 100);
      seed("src/nested/file.ts", 101);
      const first = seed("src/first.ts", 102);
      const page1 = search.findByFile("src", {
        project: "project",
        isFolder: true,
        limit: 1,
        offset: 0,
      });
      const page2 = search.findByFile("src", {
        project: "project",
        isFolder: true,
        limit: 1,
        offset: 1,
      });
      expect(page1.observations.map((row) => row.id)).toEqual([first.observation]);
      expect(page2.observations.map((row) => row.id)).toEqual([second.observation]);
      expect(page2.sessions.map((row) => row.id)).toEqual([second.summary]);
      expect(
        search.findByFile("src", {
          project: "project",
          isFolder: true,
          limit: 1,
          offset: "1" as unknown as number,
        }),
      ).toEqual(page2);
      expect(
        search.findByFile("src", {
          project: "project",
          isFolder: true,
          limit: 1,
          offset: -1,
        }),
      ).toEqual(page1);
      expect(() =>
        search.findByFile("src", {
          project: "project",
          isFolder: true,
          limit: 1,
          offset: 0.5,
        }),
      ).toThrow("offset must be an integer");
      expect(() =>
        search.findByFile("src", {
          project: "project",
          isFolder: true,
          limit: 1.5,
        }),
      ).toThrow("limit must be a non-negative integer");
      expect(
        search.findByFile("src", {
          project: "project",
          isFolder: true,
          limit: 1,
          offset: 2,
        }),
      ).toEqual({ observations: [], sessions: [] });
    });
    it("releases both folder queries once their page is full", () => {
      store = new SessionStore(":memory:");
      const search = new SessionSearch(store.db);
      seed("src/first.ts", 100);
      seed("src/second.ts", 101);
      store.db.run("CREATE TABLE release_probe (x)");
      const page = search.findByFile("src", {
        project: "project",
        isFolder: true,
        limit: 1,
      });
      expect(page.observations).toHaveLength(1);
      expect(page.sessions).toHaveLength(1);
      // bun:sqlite keeps an iterate() cursor open after an early break until GC,
      // and SQLite refuses DROP TABLE while any statement is still reading.
      expect(() => store.db.run("DROP TABLE release_probe")).not.toThrow();
    });
  });
});

describe("fts-update-triggers.test.ts", () => {
  // Schema v54 (plan-21, #2793): FTS5 external-content indexes only grow when a row's indexed

  // text is written. total_changes() counts rows written by trigger programs too, so an update

  // that leaves the index alone changes exactly one row.

  function totalChanges(db: Database): number {
    return (db.query("SELECT total_changes() AS changes").get() as { changes: number }).changes;
  }

  function schemaObjectSql(db: Database, name: string): string | undefined {
    const row = db.query("SELECT sql FROM sqlite_master WHERE name = ?").get(name) as { sql: string } | null;
    return row?.sql;
  }

  function userPromptsFtsObjects(db: Database): string[] {
    return (
      db
        .query(
          `
    SELECT name FROM sqlite_master
    WHERE name IN ('user_prompts_fts', 'user_prompts_ai', 'user_prompts_ad', 'user_prompts_au')
  `,
        )
        .all() as { name: string }[]
    ).map((row) => row.name);
  }

  describe("FTS sync triggers (schema v54)", () => {
    let db: Database;
    let store: SessionStore;
    let search: SessionSearch;
    let sdkSessionId: number;
    let observationId: number;
    let summaryId: number;

    beforeEach(() => {
      db = new Database(":memory:");
      store = new SessionStore(db);
      search = new SessionSearch(db);
      sdkSessionId = store.createSDKSession("fts-content", "fts-project", "first prompt");
      store.ensureMemorySessionIdRegistered(sdkSessionId, "fts-mem");
      observationId = store.storeObservation(
        "fts-mem",
        "fts-project",
        {
          type: "discovery",
          title: "original searchable title",
          subtitle: null,
          facts: [],
          narrative: "narrative text",
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
      ).id;
      summaryId = store.storeSummary(
        "fts-mem",
        "fts-project",
        {
          request: "original summary request",
          investigated: "",
          learned: "",
          completed: "",
          next_steps: "",
          notes: null,
        },
        1,
        0,
      ).id;
    });

    afterEach(() => {
      db.close();
    });

    it("leaves the observation index alone when a non-indexed column is updated", () => {
      const before = totalChanges(db);
      db.run(`UPDATE observations SET merged_into_project = 'other-project' WHERE id = ?`, [observationId]);
      expect(totalChanges(db) - before).toBe(1);
    });

    it("leaves the summary index alone when a non-indexed column is updated", () => {
      const before = totalChanges(db);
      db.run("UPDATE session_summaries SET discovery_tokens = 42 WHERE id = ?", [summaryId]);
      expect(totalChanges(db) - before).toBe(1);
    });

    it("still re-indexes a row when an indexed column changes", () => {
      db.run(`UPDATE observations SET title = 'renamed heading' WHERE id = ?`, [observationId]);
      db.run(`UPDATE session_summaries SET request = 'reworded summary' WHERE id = ?`, [summaryId]);

      expect(search.searchObservations("renamed heading", { project: "fts-project" }).map((o) => o.id)).toEqual([
        observationId,
      ]);
      expect(
        search.searchObservations("original searchable", {
          project: "fts-project",
        }),
      ).toEqual([]);
      expect(search.searchSessions("reworded summary", { project: "fts-project" }).map((s) => s.id)).toEqual([
        summaryId,
      ]);
    });

    it("creates no prompt FTS index, and prompt search still finds prompts by substring", () => {
      expect(userPromptsFtsObjects(db)).toEqual([]);
      store.saveUserPrompt("fts-content", 2, "find this prompt later", sdkSessionId);
      expect(search.searchUserPrompts("this prompt", {})).toHaveLength(1);
    });

    it("migrates a pre-v54 database: re-scopes the update triggers and drops user_prompts_fts", () => {
      // Recreate the pre-v54 shape: unscoped update triggers plus the write-only prompt index.
      db.run("DROP TRIGGER observations_au");
      db.run(`
      CREATE TRIGGER observations_au AFTER UPDATE ON observations BEGIN
        INSERT INTO observations_fts(observations_fts, rowid, title, subtitle, narrative, text, facts, concepts)
        VALUES('delete', old.id, old.title, old.subtitle, old.narrative, old.text, old.facts, old.concepts);
        INSERT INTO observations_fts(rowid, title, subtitle, narrative, text, facts, concepts)
        VALUES (new.id, new.title, new.subtitle, new.narrative, new.text, new.facts, new.concepts);
      END;
    `);
      db.run("DROP TRIGGER session_summaries_au");
      db.run(`
      CREATE TRIGGER session_summaries_au AFTER UPDATE ON session_summaries BEGIN
        INSERT INTO session_summaries_fts(session_summaries_fts, rowid, request, investigated, learned, completed, next_steps, notes)
        VALUES('delete', old.id, old.request, old.investigated, old.learned, old.completed, old.next_steps, old.notes);
        INSERT INTO session_summaries_fts(rowid, request, investigated, learned, completed, next_steps, notes)
        VALUES (new.id, new.request, new.investigated, new.learned, new.completed, new.next_steps, new.notes);
      END;
    `);
      db.run(
        `CREATE VIRTUAL TABLE user_prompts_fts USING fts5(prompt_text, content='user_prompts', content_rowid='id')`,
      );
      db.run(`
      CREATE TRIGGER user_prompts_ai AFTER INSERT ON user_prompts BEGIN
        INSERT INTO user_prompts_fts(rowid, prompt_text) VALUES (new.id, new.prompt_text);
      END;
    `);
      db.run("DELETE FROM schema_versions WHERE version = 54");

      const legacyBefore = totalChanges(db);
      db.run(`UPDATE observations SET merged_into_project = 'legacy-project' WHERE id = ?`, [observationId]);
      expect(totalChanges(db) - legacyBefore).toBeGreaterThan(1);

      new SessionStore(db);

      expect(schemaObjectSql(db, "observations_au")).toContain("UPDATE OF");
      expect(schemaObjectSql(db, "session_summaries_au")).toContain("UPDATE OF");
      expect(userPromptsFtsObjects(db)).toEqual([]);
      expect(db.query("SELECT version FROM schema_versions WHERE version = 54").get()).not.toBeNull();

      const before = totalChanges(db);
      db.run(`UPDATE observations SET merged_into_project = 'migrated-project' WHERE id = ?`, [observationId]);
      expect(totalChanges(db) - before).toBe(1);
      store.saveUserPrompt("fts-content", 3, "prompt after migration", sdkSessionId);
      expect(search.searchUserPrompts("after migration", {})).toHaveLength(1);
    });
  });
});

describe("get-observations-by-ids-relevance.test.ts", () => {
  describe('SessionStore.*ByIds — orderBy: "relevance" preserves caller ID order (#2153)', () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    function seed(suffix: string, count: number): number[] {
      const sdkId = store.createSDKSession(`content-${suffix}`, "p", "prompt");
      store.updateMemorySessionId(sdkId, `session-${suffix}`);
      return Array.from(
        { length: count },
        (_, i) =>
          store.storeObservations(
            `session-${suffix}`,
            "p",
            [
              {
                type: "test",
                title: `obs-${i}`,
                subtitle: null,
                facts: [`fact ${i}`],
                narrative: null,
                concepts: [],
                files_read: [],
                files_modified: [],
              },
            ],
            null,
            i,
            0,
            1_700_000_000_000 + i * 1000,
          ).observationIds[0],
      );
    }

    it('getObservationsByIds returns rows in caller-provided ID order when orderBy is "relevance"', () => {
      const callerOrder = seed("relevance", 5).reverse();
      const results = store.getObservationsByIds(callerOrder, {
        orderBy: "relevance",
      });
      expect(results.map((r) => r.id)).toEqual(callerOrder);
    });

    it("getObservationsByIds still respects date_desc when orderBy defaults", () => {
      const inserted = seed("date", 3);
      const results = store.getObservationsByIds(inserted);
      expect(results.map((r) => r.id)).toEqual([...inserted].reverse());
    });

    // getUserPromptsByIds diverged from its two siblings: it applied LIMIT without
    // guarding on !preserveIdOrder, and returned without the trailing .slice(0, limit).
    // Under 'relevance' the ORDER BY clause is empty, so SQLite satisfied the LIMIT
    // straight from the id-index scan in ascending rowid order -- truncating to the
    // OLDEST n candidates and only then permuting the survivors into caller order.
    it("getUserPromptsByIds applies limit AFTER reordering, not before (top-n, not oldest-n)", () => {
      const sdkId = store.createSDKSession("content-prompts", "p", "prompt");
      store.updateMemorySessionId(sdkId, "session-prompts");

      const inserted: number[] = [];
      for (let i = 0; i < 5; i++) {
        inserted.push(store.saveUserPrompt("content-prompts", i, `prompt text ${i}`, sdkId));
      }

      // Ask for them highest-id-first, so "oldest n" and "first n of caller order" differ.
      const callerOrder = [...inserted].reverse();
      const results = store.getUserPromptsByIds(callerOrder, {
        orderBy: "relevance",
        limit: 3,
      });

      // Pre-fix this returned a single row: SQL LIMIT 3 kept the three lowest ids, then
      // the reorder discarded the two of those that were not in the top 3 of callerOrder.
      expect(results.map((r) => r.id)).toEqual(callerOrder.slice(0, 3));
    });

    it("getUserPromptsByIds returns every row in caller order when no limit is given", () => {
      const sdkId = store.createSDKSession("content-prompts-order", "p", "prompt");
      store.updateMemorySessionId(sdkId, "session-prompts-order");

      const inserted: number[] = [];
      for (let i = 0; i < 4; i++) {
        inserted.push(store.saveUserPrompt("content-prompts-order", i, `prompt text ${i}`, sdkId));
      }

      const callerOrder = [...inserted].reverse();
      const results = store.getUserPromptsByIds(callerOrder, {
        orderBy: "relevance",
      });

      expect(results.map((r) => r.id)).toEqual(callerOrder);
    });
  });
});

describe("merged-project-id-hydration.test.ts", () => {
  describe("merged project ID hydration", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    function seedObservation(memorySessionId: string, project: string, title: string): number {
      const sdkSessionId = store.createSDKSession(`content-${memorySessionId}`, project, "prompt");
      store.ensureMemorySessionIdRegistered(sdkSessionId, memorySessionId);
      const result = store.storeObservations(
        memorySessionId,
        project,
        [
          {
            type: "discovery",
            title,
            subtitle: null,
            facts: [],
            narrative: `${title} narrative`,
            concepts: [],
            files_read: [],
            files_modified: [],
          },
        ],
        null,
        1,
        0,
        1_700_000_000_000,
      );
      return result.observationIds[0];
    }

    function seedSummary(memorySessionId: string, project: string, request: string): number {
      const sdkSessionId = store.createSDKSession(`content-${memorySessionId}`, project, "prompt");
      store.ensureMemorySessionIdRegistered(sdkSessionId, memorySessionId);
      return store.importSessionSummary({
        memory_session_id: memorySessionId,
        project,
        request,
        investigated: null,
        learned: null,
        completed: null,
        next_steps: null,
        files_read: null,
        files_edited: null,
        notes: null,
        prompt_number: 1,
        discovery_tokens: 0,
        created_at: new Date(1_700_000_000_000).toISOString(),
        created_at_epoch: 1_700_000_000_000,
      }).id;
    }

    it("hydrates a redirected observation by ID under the merged parent project", () => {
      const observationId = seedObservation("merged-observation", "parent/worktree", "redirected observation");
      store.db.prepare("UPDATE observations SET merged_into_project = ? WHERE id = ?").run("parent", observationId);

      const results = store.getObservationsByIds([observationId], {
        orderBy: "relevance",
        project: "parent",
      });

      expect(results.map((result) => result.id)).toEqual([observationId]);
    });

    it("hydrates a redirected session summary by ID under the merged parent project", () => {
      const summaryId = seedSummary("merged-summary", "parent/worktree", "redirected summary");
      store.db.prepare("UPDATE session_summaries SET merged_into_project = ? WHERE id = ?").run("parent", summaryId);

      const results = store.getSessionSummariesByIds([summaryId], {
        orderBy: "relevance",
        project: "parent",
      });

      expect(results.map((result) => result.id)).toEqual([summaryId]);
    });

    it("keeps native rows in and foreign rows out while widening merged-project hydration", () => {
      const nativeObservationId = seedObservation("native-observation", "parent", "native observation");
      const foreignObservationId = seedObservation("foreign-observation", "other", "foreign observation");
      const nativeSummaryId = seedSummary("native-summary", "parent", "native summary");
      const foreignSummaryId = seedSummary("foreign-summary", "other", "foreign summary");

      expect(
        store
          .getObservationsByIds([nativeObservationId, foreignObservationId], {
            orderBy: "relevance",
            project: "parent",
          })
          .map((result) => result.id),
      ).toEqual([nativeObservationId]);
      expect(
        store
          .getSessionSummariesByIds([nativeSummaryId, foreignSummaryId], {
            orderBy: "relevance",
            project: "parent",
          })
          .map((result) => result.id),
      ).toEqual([nativeSummaryId]);
    });

    it("keeps redirected timeline context under the merged parent project", () => {
      const observationId = seedObservation("timeline-observation", "parent/worktree", "redirected observation");
      const summaryId = seedSummary("timeline-summary", "parent/worktree", "redirected summary");
      store.db.prepare("UPDATE observations SET merged_into_project = ? WHERE id = ?").run("parent", observationId);
      store.db.prepare("UPDATE session_summaries SET merged_into_project = ? WHERE id = ?").run("parent", summaryId);

      const timeline = store.getTimelineAroundObservation(observationId, 1_700_000_000_000, 0, 0, "parent");

      expect(timeline.observations.map((result) => result.id)).toEqual([observationId]);
      expect(timeline.sessions.map((result) => result.id)).toEqual([summaryId]);
      expect(timeline.prompts).toEqual([]);
    });

    it("keeps prompt hydration native-session scoped on this target", () => {
      const parentSessionId = store.createSDKSession("parent-prompt-session", "parent", "prompt");
      const foreignSessionId = store.createSDKSession("foreign-prompt-session", "other", "prompt");
      const parentPromptId = store.saveUserPrompt("parent-prompt-session", 1, "parent prompt", parentSessionId);
      const foreignPromptId = store.saveUserPrompt("foreign-prompt-session", 1, "foreign prompt", foreignSessionId);

      const results = store.getUserPromptsByIds([parentPromptId, foreignPromptId], {
        orderBy: "relevance",
        project: "parent",
      });

      expect(results.map((result) => result.id)).toEqual([parentPromptId]);
    });
  });
});

describe("observations-by-file-merged-project.test.ts", () => {
  describe("file context for merged projects", () => {
    let store: SessionStore | undefined;
    afterEach(() => {
      store?.close();
    });

    function seed(project: string, mergedInto: string | null, platform: string): number {
      const sessionId = `session-${project}-${platform}`;
      const id = store!.createSDKSession(sessionId, project, "prompt", undefined, platform);
      store!.ensureMemorySessionIdRegistered(id, sessionId);
      const obs = store!.storeObservation(
        sessionId,
        project,
        {
          type: "discovery",
          title: project,
          subtitle: null,
          facts: [],
          narrative: "file finding",
          concepts: [],
          files_read: ["src/main.ts"],
          files_modified: [],
        },
        1,
      ).id;
      store!.db.prepare("UPDATE observations SET merged_into_project = ? WHERE id = ?").run(mergedInto, obs);
      return obs;
    }

    it("includes adopted observations while preserving platform and path scope", () => {
      store = new SessionStore(":memory:");
      const adopted = seed("repo/feature", "repo", "claude");
      const native = seed("repo", null, "claude");
      seed("unrelated", null, "claude");
      seed("repo/other", "repo", "codex");
      const results = getObservationsByFilePath(store.db, "src/main.ts", {
        projects: ["REPO"],
        platformSource: "claude",
      });
      expect(results.map((row) => row.id).sort()).toEqual([adopted, native].sort());
      expect(
        getObservationsByFilePath(store.db, "src/missing.ts", {
          projects: ["repo"],
        }),
      ).toEqual([]);
    });

    it("follows a whole project merge while excluding unadopted rows from a partial merge", () => {
      store = new SessionStore(":memory:");
      const feature = seed("repo/feature", "repo", "claude");
      const repo = seed("repo", "parent", "claude");
      const adopted = seed("partial", "parent", "claude");
      seed("partial", null, "codex");

      const ids = getObservationsByFilePath(store.db, "src/main.ts", {
        projects: ["parent"],
      })
        .map((row) => row.id)
        .sort((a, b) => a - b);
      expect(ids).toEqual([feature, repo, adopted]);
    });

    it("still reads the original worktree key and unscoped file context", () => {
      store = new SessionStore(":memory:");
      const adopted = seed("repo/feature", "repo", "claude");
      expect(
        getObservationsByFilePath(store.db, "src/main.ts", {
          projects: ["repo/feature"],
        }).map((row) => row.id),
      ).toEqual([adopted]);
      expect(getObservationsByFilePath(store.db, "src/main.ts").map((row) => row.id)).toEqual([adopted]);
    });
  });
});

describe("observations-by-file-path-candidates.test.ts", () => {
  // #2691 — Path inconsistency between PreToolUse:Read and PostToolUse broke

  // context injection. PostToolUse stores whatever path form the observer

  // recorded (often the absolute tool-input path), while PreToolUse:Read queried

  // ONLY the cwd-relative form, so the exact-match lookup never matched.

  // getObservationsByFilePath now accepts multiple candidate path forms and

  // matches an observation whose files_read/files_modified contain ANY of them,

  // yielding a consistent key across both handlers.

  describe("getObservationsByFilePath — multi-candidate path matching (#2691)", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    function seedObservationWithReadPath(
      readPath: string,
      sessionSuffix: string,
      project = "proj",
      platform = "claude",
    ): number {
      const sdkId = store.createSDKSession(`content-${sessionSuffix}`, project, "prompt", undefined, platform);
      store.updateMemorySessionId(sdkId, `session-${sessionSuffix}`);
      const result = store.storeObservations(
        `session-${sessionSuffix}`,
        project,
        [
          {
            type: "discovery",
            title: `touched ${sessionSuffix}: ${readPath}`,
            subtitle: null,
            facts: ["fact"],
            narrative: null,
            concepts: [],
            files_read: [readPath],
            files_modified: [],
          },
        ],
        null,
        0,
        0,
        1_700_000_000_000,
      );
      return result.observationIds[0];
    }

    it("matches an observation stored under an ABSOLUTE path when querying multiple candidate forms", () => {
      const absolutePath = "/Users/dev/proj/src/services/foo.ts";
      const relativePath = "src/services/foo.ts";
      const id = seedObservationWithReadPath(absolutePath, "abs");

      // PreToolUse:Read sends both the absolute and the relative candidate forms.
      const matches = getObservationsByFilePath(store.db, [absolutePath, relativePath]);
      expect(matches.map((o) => o.id)).toContain(id);
    });

    it.each([
      ["./src/note.ts", "src/note.ts"],
      [".\\src\\note.ts", "src/note.ts"],
      ["src/note.ts", "./src/note.ts"],
      ["src/note.ts", ".\\src\\note.ts"],
    ])("matches current-directory evidence %s from query %s", (storedPath, queryPath) => {
      const id = seedObservationWithReadPath(storedPath, "matching");
      seedObservationWithReadPath(storedPath, "other-project", "unrelated");
      seedObservationWithReadPath(storedPath, "other-source", "proj", "codex");
      seedObservationWithReadPath("./src/note.ts.bak", "other-file");
      expect(
        getObservationsByFilePath(store.db, ["/checkout/src/note.ts", queryPath], {
          projects: ["proj"],
          platformSource: "claude",
        }).map((row) => row.id),
      ).toEqual([id]);
    });

    it("does not reinterpret an absolute or home path as a current-directory path", () => {
      seedObservationWithReadPath("./C:/repo/note.ts", "drive-lookalike");
      seedObservationWithReadPath(".//repo/note.ts", "absolute-lookalike");
      seedObservationWithReadPath("./~/note.ts", "home-lookalike");
      expect(getObservationsByFilePath(store.db, ["C:/repo/note.ts", "/repo/note.ts", "~/note.ts"])).toEqual([]);
    });

    it("matches an observation stored under a RELATIVE path when querying multiple candidate forms", () => {
      const absolutePath = "/Users/dev/proj/src/services/bar.ts";
      const relativePath = "src/services/bar.ts";
      const id = seedObservationWithReadPath(relativePath, "rel");

      const matches = getObservationsByFilePath(store.db, [absolutePath, relativePath]);
      expect(matches.map((o) => o.id)).toContain(id);
    });

    it("matches a Windows tool-input path stored with backslashes when querying the forward-slashed forms", () => {
      // Claude Code on Windows reads and edits `C:\...` paths; the PreToolUse:Read
      // hook sends `absolutePath.split(path.sep).join('/')` and the relative form.
      const storedAbsolute = "C:\\Users\\dev\\proj\\src\\services\\win.ts";
      const storedRelative = "src\\services\\win-relative.ts";
      const absoluteId = seedObservationWithReadPath(storedAbsolute, "win-abs");
      const relativeId = seedObservationWithReadPath(storedRelative, "win-rel");

      const absoluteMatches = getObservationsByFilePath(store.db, [
        "C:/Users/dev/proj/src/services/win.ts",
        "src/services/win.ts",
      ]);
      expect(absoluteMatches.map((o) => o.id)).toContain(absoluteId);

      const relativeMatches = getObservationsByFilePath(store.db, [
        "C:/Users/dev/proj/src/services/win-relative.ts",
        "src/services/win-relative.ts",
      ]);
      expect(relativeMatches.map((o) => o.id)).toContain(relativeId);
    });
    it("keeps a literal backslash in a POSIX absolute filename distinct from a separator", () => {
      const path = String.raw`/repo/src/main\draft.ts`;
      const id = seedObservationWithReadPath(path, "literal-backslash");
      seedObservationWithReadPath("/repo/src/main/draft.ts", "different-file");
      expect(getObservationsByFilePath(store.db, path).map((row) => row.id)).toEqual([id]);
    });

    it("preserves literal backslashes in relative candidates of a POSIX lookup", () => {
      const absolute = String.raw`/repo/src/main\draft.ts`;
      const relative = String.raw`src/main\draft.ts`;
      const id = seedObservationWithReadPath(relative, "literal-relative");
      seedObservationWithReadPath("src/main/draft.ts", "other-relative");
      expect(getObservationsByFilePath(store.db, [absolute, relative]).map((row) => row.id)).toEqual([id]);
    });
  });
});

describe("observations-by-file-recency.test.ts", () => {
  describe("file context recency when timestamps tie", () => {
    let store: SessionStore;
    let serial = 0;
    const epoch = 1_700_000_000_000;

    beforeEach(() => {
      store = new SessionStore(":memory:");
      serial = 0;
    });
    afterEach(() => store.close());

    function seed(
      options: {
        at?: number;
        paths?: string[];
        project?: string;
        platform?: string;
      } = {},
    ): number {
      const identity = `file-recency-${++serial}`;
      const project = options.project ?? "repo";
      const session = store.createSDKSession(identity, project, "prompt", undefined, options.platform ?? "claude");
      store.ensureMemorySessionIdRegistered(session, identity);
      return store.storeObservations(
        identity,
        project,
        [
          {
            type: "discovery",
            title: identity,
            subtitle: null,
            narrative: identity,
            facts: [],
            concepts: [],
            files_read: options.paths ?? ["src/main.ts"],
            files_modified: [],
          },
        ],
        null,
        0,
        0,
        options.at ?? epoch,
      ).observationIds[0];
    }

    it("keeps the newest observations from a same-millisecond batch before applying the limit", () => {
      const ids = Array.from({ length: 6 }, () => seed());
      expect(getObservationsByFilePath(store.db, "src/main.ts", { limit: 2 }).map((row) => row.id)).toEqual(
        ids.slice(-2).reverse(),
      );
    });

    it("orders equal timestamps globally across path aliases without duplicating a row", () => {
      const first = seed({ paths: ["src/main.ts"] });
      const second = seed({ paths: ["/checkout/src/main.ts"] });
      const latest = seed({ paths: ["src/main.ts", "/checkout/src/main.ts"] });
      for (const paths of [
        ["src/main.ts", "/checkout/src/main.ts"],
        ["/checkout/src/main.ts", "src/main.ts"],
      ]) {
        expect(getObservationsByFilePath(store.db, paths).map((row) => row.id)).toEqual([latest, second, first]);
        expect(getObservationsByFilePath(store.db, paths, { limit: 2 }).map((row) => row.id)).toEqual([latest, second]);
      }
    });

    it("applies project and platform scope before selecting tied rows", () => {
      seed();
      const latest = seed();
      seed({ project: "other" });
      seed({ platform: "codex" });
      expect(
        getObservationsByFilePath(store.db, "src/main.ts", {
          projects: ["repo"],
          platformSource: "claude",
          limit: 1,
        }).map((row) => row.id),
      ).toEqual([latest]);
    });

    it("keeps the timestamp as the primary ordering key", () => {
      const newer = seed({ at: epoch + 1 });
      seed({ at: epoch - 1 });
      expect(getObservationsByFilePath(store.db, "src/main.ts", { limit: 1 }).map((row) => row.id)).toEqual([newer]);
    });
  });
});

describe("parse-file-list.test.ts", () => {
  describe("parseFileList", () => {
    it.each([
      [null, []],
      [undefined, []],
      ["", []],
      ["[]", []],
      ['["/a/b.ts","/c/d.ts"]', ["/a/b.ts", "/c/d.ts"]],
      ["/Users/foo/bar.go", ["/Users/foo/bar.go"]],
      ["C:\\Users\\foo\\bar.ts", ["C:\\Users\\foo\\bar.ts"]],
      ["not valid json {", ["not valid json {"]],
      ['"single-file.ts"', ["single-file.ts"]],
    ] as const)("parses %j as %j", (input, expected) => {
      expect(parseFileList(input)).toEqual(expected);
    });
  });
});

describe("recent-session-context.test.ts", () => {
  describe("recent session context selection", () => {
    let store: SessionStore;
    const epoch = Date.UTC(2026, 0, 1);

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });
    afterEach(() => store.close());

    function session(name: string, order: number, project = "app", platform = "claude-code", summaries = 0) {
      const id = store.createSDKSession(name, project, `request ${name}`, undefined, platform);
      const memory = store.ensureMemorySessionIdRegistered(id, `memory-${name}`);
      store.db.run("UPDATE sdk_sessions SET started_at = ?, started_at_epoch = ? WHERE id = ?", [
        new Date(epoch + order).toISOString(),
        epoch + order,
        id,
      ]);
      for (let i = 0; i < summaries; i++)
        store.storeSummary(
          memory,
          project,
          {
            request: `summary ${name} ${i}`,
            investigated: "",
            learned: "",
            completed: "",
            next_steps: "",
            notes: null,
          },
          i + 1,
          0,
          epoch + order + i,
        );
      return id;
    }

    it("returns each selected session once despite multiple summaries, oldest selected first", () => {
      session("old", 1, "app", "claude-code", 3);
      session("second", 2, "app", "claude-code", 5);
      session("third", 3);
      session("newest", 4, "app", "claude-code", 2);
      expect(
        store.getRecentSessionsWithStatus("app", 3).map((row) => [row.memory_session_id, row.has_summary]),
      ).toEqual([
        ["memory-second", 1],
        ["memory-third", 0],
        ["memory-newest", 1],
      ]);
    });

    it("filters project spelling and platform before choosing the newest sessions", () => {
      session("old", 1);
      session("selected", 2, "APP");
      session("other-platform", 3, "app", "codex", 2);
      session("other-project", 4, "elsewhere");
      store.createSDKSession("no-memory", "app", "pending");
      expect(store.getRecentSessionsWithStatus("App", 1, "Claude Code").map((row) => row.memory_session_id)).toEqual([
        "memory-selected",
      ]);
    });

    it("keeps status, prompt and source timestamp fields unchanged", () => {
      const id = session("done", 7, "app", "claude-code", 2);
      store.markSessionCompleted(id);
      expect(store.getRecentSessionsWithStatus("app", 1)).toEqual([
        {
          memory_session_id: "memory-done",
          status: "completed",
          started_at: new Date(epoch + 7).toISOString(),
          started_at_epoch: epoch + 7,
          user_prompt: "request done",
          has_summary: 1,
        },
      ]);
      expect(store.getRecentSessionsWithStatus("absent")).toEqual([]);
    });

    it("does not group the project history before applying the recent-session limit", () => {
      session("saved", 1, "app", "claude-code", 3);
      const prepare = store.db.prepare;
      let query = "";
      try {
        store.db.prepare = ((...args: Parameters<typeof prepare>) => {
          query = args[0];
          return prepare.apply(store.db, args);
        }) as typeof prepare;
        store.getRecentSessionsWithStatus("app", 3);
      } finally {
        store.db.prepare = prepare;
      }
      const plan = store.db.query(`EXPLAIN QUERY PLAN ${query}`).all("app", 3) as Array<{
        id: number;
        parent: number;
        detail: string;
      }>;
      expect(plan.map((row) => row.detail).join("\n")).not.toContain("GROUP BY");
      const sessionRead = plan.find((row) =>
        row.detail.includes("SEARCH s USING INDEX idx_sdk_sessions_project_nocase_recent"),
      );
      expect(sessionRead).toBeDefined();
      // The summary EXISTS lookup has its own covering index; that alone says
      // nothing about whether the session history is scanned and sorted first.
      const innerPlan = plan.filter((row) => row.parent === sessionRead!.parent);
      expect(innerPlan.some((row) => row.detail.includes("TEMP B-TREE"))).toBe(false);
      const sorts = plan.filter((row) => row.detail.includes("TEMP B-TREE FOR ORDER BY"));
      expect(sorts).toHaveLength(1);
      expect(sorts[0].parent).toBe(0); // only the outer chronological sort
      expect(plan.some((row) => row.detail.includes("SEARCH sum USING COVERING INDEX"))).toBe(true);
    });
  });
});

describe("search-cjk-fallback.test.ts", () => {
  // FTS5's unicode61 tokenizer has no delimiter to split CJK on, so an entire run of

  // ideographs folds into ONE token and no substring of it can ever match (#3801).

  // Queries in those scripts are answered by substring, the way searchUserPrompts

  // has always answered every query.

  describe("search in scripts FTS5 cannot segment", () => {
    let store: SessionStore;
    let search: SessionSearch;

    function seedObservation(sessionId: string, project: string, title: string, narrative: string): void {
      const sdkId = store.createSDKSession(sessionId, project, "prompt");
      store.ensureMemorySessionIdRegistered(sdkId, `${sessionId}-mem`);
      store.storeObservation(
        `${sessionId}-mem`,
        project,
        {
          type: "discovery",
          title,
          subtitle: null,
          facts: [],
          narrative,
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
      );
    }

    function seedSummary(memorySessionId: string, project: string, request: string): void {
      const sdkId = store.createSDKSession(`${memorySessionId}-raw`, project, "prompt");
      store.ensureMemorySessionIdRegistered(sdkId, memorySessionId);
      store.importSessionSummary({
        memory_session_id: memorySessionId,
        project,
        request,
        investigated: null,
        learned: null,
        completed: null,
        next_steps: null,
        files_read: null,
        files_edited: null,
        notes: null,
        prompt_number: 1,
        discovery_tokens: 0,
        created_at: new Date(1_700_000_000_000).toISOString(),
        created_at_epoch: 1_700_000_000_000,
      });
    }

    beforeEach(() => {
      store = new SessionStore(":memory:");
      search = new SessionSearch(store.db);
      seedObservation("cjk-1", "cjk-project", "用户身份验证流程", "这是关于用户身份的观察记录");
      seedObservation("cjk-2", "cjk-project", "数据库连接池配置", "调整数据库连接池的大小");
      seedObservation("jp-1", "cjk-project", "ユーザー認証の設計", "ユーザー認証をやり直した");
      seedObservation("ko-1", "cjk-project", "프로젝트 설정을 변경했습니다", "설정을 바꾼 기록");
      seedObservation("bpmf-1", "cjk-project", "ㄓㄨㄛ ㄖㄣ ㄊㄢ", "ㄓㄨㄛ 的紀錄");
      seedObservation("en-1", "cjk-project", "Database Path resolution", "the database path is resolved at startup");
      seedObservation("mix-1", "cjk-project", "claude-mem 队列积压排查", "worker 的 pending 队列在重启时被清空");
      seedObservation("glue-1", "cjk-project", "payload解析失败", "manifest文件在启动时读取");
      seedSummary("glue-2-mem", "cjk-project", "cache缓存重建流程");
      seedObservation(
        "fts-1",
        "cjk-project",
        "orphaned memory cleanup",
        "plugin hooks now track version metadata with ambient-total counters",
      );
      seedObservation("other-1", "other-project", "用户身份验证流程", "另一个项目里的同名观察");
      seedSummary("sum-cjk", "cjk-project", "重构用户身份验证的会话");
      seedSummary("sum-en", "cjk-project", "refactor the database path");
      seedSummary("sum-fts", "cjk-project", "orphaned plugin migration ambient-total version");
    });

    afterEach(() => {
      store.close();
    });

    it("finds a Chinese keyword that appears inside a longer run", () => {
      const results = search.searchObservations("用户身份", {
        project: "cjk-project",
      });
      expect(results.map((r) => r.title)).toEqual(["用户身份验证流程"]);
    });

    it("finds a two-character Chinese keyword, which a trigram index could not", () => {
      const results = search.searchObservations("数据", {
        project: "cjk-project",
      });
      expect(results.map((r) => r.title)).toEqual(["数据库连接池配置"]);
    });

    it("finds Japanese, which has no word delimiter either", () => {
      const results = search.searchObservations("ユーザー認証", {
        project: "cjk-project",
      });
      expect(results.map((r) => r.title)).toEqual(["ユーザー認証の設計"]);
    });

    // Korean spaces its words, so only the sub-word case breaks — but that case is every
    // partial-word query. Against tokenize='unicode61', 설정 inside 설정을 returns 0 rows
    // while the whole token 설정을 returns 1, which is the tokenizer folding the run.
    it("finds a Korean keyword inside a word, which the tokenizer folds", () => {
      const results = search.searchObservations("설정", {
        project: "cjk-project",
      });
      expect(results.map((r) => r.title)).toEqual(["프로젝트 설정을 변경했습니다"]);
    });

    // Bopomofo has no delimiters at all, the same as the ideographs.
    it("finds a Bopomofo keyword inside a longer run", () => {
      const results = search.searchObservations("ㄓㄨ", {
        project: "cjk-project",
      });
      expect(results.map((r) => r.title)).toEqual(["ㄓㄨㄛ ㄖㄣ ㄊㄢ"]);
    });

    it("searches session summaries the same way", () => {
      const results = search.searchSessions("用户身份", {
        project: "cjk-project",
      });
      expect(results.map((r) => r.request)).toEqual(["重构用户身份验证的会话"]);
    });

    it("still applies the project filter on this path", () => {
      expect(
        search.searchObservations("用户身份", { project: "other-project" }).map((r) => r.memory_session_id),
      ).toEqual(["other-1-mem"]);
      expect(search.searchObservations("用户身份", {}).length).toBe(2);
    });

    it("still applies the type filter on this path", () => {
      expect(
        search.searchObservations("用户身份", {
          project: "cjk-project",
          type: "discovery",
        }).length,
      ).toBe(1);
      expect(
        search.searchObservations("用户身份", {
          project: "cjk-project",
          type: "decision",
        }).length,
      ).toBe(0);
    });

    it("treats LIKE wildcards in the query as literal characters", () => {
      expect(search.searchObservations("用户%验证", { project: "cjk-project" })).toEqual([]);
      expect(search.searchObservations("用户_验证", { project: "cjk-project" })).toEqual([]);
    });

    // A mixed-script query is routed here by the presence of one ideograph, and the whole
    // string was then matched as one literal substring — so the Latin and the CJK halves
    // had to sit adjacent in the text to match at all. Term by term is the fix.
    it("finds a mixed-script query whose terms are not adjacent", () => {
      const results = search.searchObservations("claude 队列", {
        project: "cjk-project",
      });
      expect(results.map((r) => r.title)).toEqual(["claude-mem 队列积压排查"]);
    });

    it("does not care which order the mixed terms are given in", () => {
      const results = search.searchObservations("队列 claude", {
        project: "cjk-project",
      });
      expect(results.map((r) => r.title)).toEqual(["claude-mem 队列积压排查"]);
    });

    it("requires every term, not any of them", () => {
      expect(search.searchObservations("claude 数据库", { project: "cjk-project" })).toEqual([]);
    });

    // The tokenizer glues a Latin run to the ideographs touching it, so `payload优先使用LLM`
    // is one token that no FTS term can reach. When FTS finds nothing at all, the query is
    // answered by substring, term by term.
    it("finds a Latin word glued to the ideographs that follow it", () => {
      const results = search.searchObservations("payload", {
        project: "cjk-project",
      });
      expect(results.map((r) => r.title)).toEqual(["payload解析失败"]);
    });

    it("finds a glued Latin word in the narrative, not just the title", () => {
      const results = search.searchObservations("manifest", {
        project: "cjk-project",
      });
      expect(results.map((r) => r.title)).toEqual(["payload解析失败"]);
    });

    it("applies the same fallback to session summaries", () => {
      const results = search.searchSessions("cache", { project: "cjk-project" });
      expect(results.map((r) => r.request)).toEqual(["cache缓存重建流程"]);
    });

    it("finds a Latin word glued to the ideographs before it", () => {
      seedObservation("glue-3", "cjk-project", "优先使用LLM", "模型选择");
      const results = search.searchObservations("LLM", {
        project: "cjk-project",
      });
      expect(results.map((r) => r.title)).toEqual(["优先使用LLM"]);
    });

    it("pages through fallback results", () => {
      seedObservation("glue-4", "cjk-project", "payload重试", "第二条");
      const firstPage = search.searchObservations("payload", {
        project: "cjk-project",
        limit: 1,
      });
      const secondPage = search.searchObservations("payload", {
        project: "cjk-project",
        limit: 1,
        offset: 1,
      });
      expect(firstPage).toHaveLength(1);
      expect(secondPage).toHaveLength(1);
      expect(secondPage[0].id).not.toBe(firstPage[0].id);
    });

    it("does not widen an English query that FTS5 already answers", () => {
      const results = search.searchObservations("Database Path", {
        project: "cjk-project",
      });
      expect(results.map((r) => r.title)).toEqual(["Database Path resolution"]);
      expect(search.searchSessions("database path", { project: "cjk-project" }).map((r) => r.request)).toEqual([
        "refactor the database path",
      ]);
    });

    it("does not widen a word to the longer words it prefixes", () => {
      seedObservation("en-2", "cjk-project", "data pipeline stalls", "the ingest data queue backs up");
      const results = search.searchObservations("data", {
        project: "cjk-project",
      });
      expect(results.map((r) => r.title)).toEqual(["data pipeline stalls"]);
    });

    // Thai, Lao, Myanmar and Khmer put no spaces between words either, so a run folds into one
    // token. A query that equals a whole token somewhere must still find it inside longer runs.
    it("matches Thai and Khmer inside longer runs, not only where the query stands alone", () => {
      seedObservation("th-1", "sea-project", "ภาษาไทย", "หัวข้อสั้น");
      seedObservation("th-2", "sea-project", "ภาษาไทยเป็นภาษาที่สวยงาม", "บันทึกยาว");
      seedObservation("km-1", "sea-project", "ខ្មែរ", "ចំណងជើងខ្លី");
      seedObservation("km-2", "sea-project", "ភាសាខ្មែរស្រស់ស្អាត", "កំណត់ត្រាវែង");

      expect(
        search
          .searchObservations("ภาษาไทย", { project: "sea-project" })
          .map((r) => r.title)
          .sort(),
      ).toEqual(["ภาษาไทย", "ภาษาไทยเป็นภาษาที่สวยงาม"].sort());
      expect(
        search
          .searchObservations("ខ្មែរ", { project: "sea-project" })
          .map((r) => r.title)
          .sort(),
      ).toEqual(["ខ្មែរ", "ភាសាខ្មែរស្រស់ស្អាត"].sort());
    });

    it("treats FTS metacharacters in tokens literally when combined with other terms", () => {
      const query = "ambient-total orphaned plugin version";
      expect(() => search.searchObservations(query, { project: "cjk-project" })).not.toThrow();
      expect(search.searchObservations(query, { project: "cjk-project" }).map((r) => r.memory_session_id)).toContain(
        "fts-1-mem",
      );

      expect(() => search.searchSessions(query, { project: "cjk-project" })).not.toThrow();
      expect(search.searchSessions(query, { project: "cjk-project" }).map((r) => r.memory_session_id)).toContain(
        "sum-fts",
      );
    });
  });
});

describe("search-empty-input.test.ts", () => {
  // Each leg returns [] when none of the filters apply to it. Previously each leg threw a 400

  // on its own empty filter set, so a valid filter-only search such as obs_type-only or

  // concepts-only (which only the observations leg can apply) failed as a whole. A request

  // with no query and no filter at all is still rejected with a 400 at the request boundary

  // (SearchManager.search / SearchOrchestrator.search; see search-request-boundary.test.ts).

  describe("search with no query and no filters", () => {
    let store: SessionStore;
    let search: SessionSearch;

    beforeEach(() => {
      store = new SessionStore(":memory:");
      search = new SessionSearch(store.db);

      const sdkId = store.createSDKSession("sess", "empty-input-project", "prompt", undefined, "claude");
      store.ensureMemorySessionIdRegistered(sdkId, "mem");
      store.storeObservation(
        "mem",
        "empty-input-project",
        {
          type: "discovery",
          title: "Some finding",
          subtitle: null,
          facts: [],
          narrative: "a narrative",
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
      );
      store.saveUserPrompt("sess", 1, "a prompt", sdkId);
    });

    afterEach(() => {
      store.close();
    });

    it("searchObservations returns [] instead of throwing", () => {
      expect(search.searchObservations(undefined, {})).toEqual([]);
    });

    it("searchSessions returns [] instead of throwing", () => {
      expect(search.searchSessions(undefined, {})).toEqual([]);
    });

    it("searchUserPrompts returns [] instead of throwing", () => {
      expect(search.searchUserPrompts(undefined, {})).toEqual([]);
    });

    it("still applies filters on the no-query path (project filter)", () => {
      expect(search.searchObservations(undefined, { project: "empty-input-project" }).length).toBe(1);
      expect(search.searchUserPrompts(undefined, { project: "empty-input-project" }).length).toBe(1);
    });
  });
});

describe("search-extended-cjk.test.ts", () => {
  describe("extended CJK substring recall", () => {
    let store: SessionStore;
    let search: SessionSearch;
    beforeEach(() => {
      store = new SessionStore(":memory:");
      search = new SessionSearch(store.db);
    });
    afterEach(() => store.close());

    function seed(key: string, text: string, project = "extended-cjk") {
      const session = store.createSDKSession(key, project, "prompt");
      store.ensureMemorySessionIdRegistered(session, key + "-memory");
      store.storeObservation(
        key + "-memory",
        project,
        {
          type: "discovery",
          title: text,
          subtitle: null,
          narrative: null,
          facts: [],
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
      );
      store.importSessionSummary({
        memory_session_id: key + "-memory",
        project,
        request: text,
        investigated: null,
        learned: null,
        completed: null,
        next_steps: null,
        files_read: null,
        files_edited: null,
        notes: null,
        prompt_number: 1,
        discovery_tokens: 0,
        created_at: new Date(1000).toISOString(),
        created_at_epoch: 1000,
      });
    }

    for (const [name, query, longer] of [
      ["supplementary Han", "𠮷", "𠮷野家"],
      ["halfwidth Katakana", "ﾒﾓﾘ", "ﾒﾓﾘ設定"],
      ["Katakana phonetic extensions", "ㇰ", "アイヌㇰ語"],
    ]) {
      for (const kind of ["observations", "summaries"] as const) {
        it(`keeps substring hits alongside whole-token hits for ${name} ${kind}`, () => {
          seed("exact", query);
          seed("longer", longer);
          seed("other-project", longer, "other");
          const options = {
            project: "extended-cjk",
            orderBy: "date_asc" as const,
          };
          const find = (offset = 0, limit = 50) =>
            kind === "observations"
              ? search.searchObservations(query, { ...options, offset, limit }).map((row) => row.title)
              : search.searchSessions(query, { ...options, offset, limit }).map((row) => row.request);
          expect(find()).toEqual([query, longer]);
          expect(find(1, 1)).toEqual([longer]);
          expect(find(2, 1)).toEqual([]);
        });
      }
    }

    it("keeps mixed supplementary and BMP Han together as one substring term", () => {
      seed("together", "𠮷野家の記録");
      seed("apart", "𠮷 家 野");
      expect(search.searchObservations("𠮷野", { project: "extended-cjk" }).map((row) => row.title)).toEqual([
        "𠮷野家の記録",
      ]);
      expect(search.searchSessions("𠮷野", { project: "extended-cjk" }).map((row) => row.request)).toEqual([
        "𠮷野家の記録",
      ]);
    });

    it("splits Latin text from supplementary Han without splitting surrogate pairs", () => {
      seed("mixed", "cache changed for 𠮷野");
      expect(search.searchObservations("cache𠮷", { project: "extended-cjk" }).map((row) => row.title)).toEqual([
        "cache changed for 𠮷野",
      ]);
      expect(search.searchSessions("cache𠮷", { project: "extended-cjk" }).map((row) => row.request)).toEqual([
        "cache changed for 𠮷野",
      ]);
    });
  });
});

describe("search-file-json-admission.test.ts", () => {
  let store: SessionStore;

  afterEach(() => store?.close());

  function setup() {
    store = new SessionStore(":memory:");
    const session = store.createSDKSession("content", "project", "prompt");
    store.ensureMemorySessionIdRegistered(session, "memory");
    const id = store.storeObservation(
      "memory",
      "project",
      {
        type: "discovery",
        title: "wanted",
        subtitle: null,
        narrative: "file",
        facts: [],
        concepts: [],
        files_read: ["src/wanted.ts"],
        files_modified: [],
      },
      1,
    ).id;
    return { id, search: new SessionSearch(store.db) };
  }

  it("searches valid files despite an invalid neighboring JSON column", () => {
    const { id, search } = setup();
    store.db.run("UPDATE observations SET files_read = ?, files_modified = ? WHERE id = ?", [
      "broken JSON",
      '["src/wanted.ts"]',
      id,
    ]);
    expect(search.findByFile("wanted.ts", { project: "project" }).observations.map((row) => row.id)).toEqual([id]);
    expect(
      search
        .searchObservations(undefined, {
          project: "project",
          files: ["wanted.ts"],
        })
        .map((row) => row.id),
    ).toEqual([id]);
  });

  it("does not mistake an object property for a recorded file", () => {
    const { id, search } = setup();
    store.db.run("UPDATE observations SET files_read = ? WHERE id = ?", ['{"message":"src/wanted.ts"}', id]);
    expect(search.findByFile("wanted.ts", { project: "project" }).observations).toEqual([]);
  });

  it("keeps direct children after non-string entries in a file array", () => {
    const { id, search } = setup();
    store.db.run("UPDATE observations SET files_read = ? WHERE id = ?", ['[null, "src/wanted.ts"]', id]);
    expect(search.findByFile("src", { project: "project", isFolder: true }).observations.map((row) => row.id)).toEqual([
      id,
    ]);
  });

  it("handles invalid summary columns without losing the other file list", () => {
    const { search } = setup();
    const id = store.importSessionSummary({
      memory_session_id: "memory",
      project: "project",
      request: "summary",
      investigated: null,
      learned: null,
      completed: null,
      next_steps: null,
      notes: null,
      files_read: "broken JSON",
      files_edited: '[null,"src/wanted.ts"]',
      prompt_number: 1,
      discovery_tokens: 0,
      created_at: new Date(100).toISOString(),
      created_at_epoch: 100,
    }).id;
    expect(search.findByFile("src", { project: "project", isFolder: true }).sessions.map((row) => row.id)).toEqual([
      id,
    ]);
  });
});

describe("search-file-like-literals.test.ts", () => {
  describe("literal file names in search", () => {
    let store: SessionStore;
    afterEach(() => store?.close());
    function seed(file: string, suffix: string, modified = false): number {
      const sid = `memory-${suffix}`;
      const id = store.createSDKSession(`content-${suffix}`, "project", "prompt");
      store.ensureMemorySessionIdRegistered(id, sid);
      return store.storeObservation(
        sid,
        "project",
        {
          type: "discovery",
          title: suffix,
          subtitle: null,
          narrative: "file",
          facts: [],
          concepts: [],
          files_read: modified ? [] : [file],
          files_modified: modified ? [file] : [],
        },
        1,
      ).id;
    }
    const pathCases = [
      ["src/my_file.ts", "src/myXfile.ts"],
      ["src/100%.ts", "src/100XYZ.ts"],
      ["C:\\repo\\my_file.ts", "C:\\repo\\myXfile.ts"],
      ["src\\a_10%\\file.ts", "src\\ax10more\\file.ts", "src/a_10%/file.ts"],
      ["src/a_10%/file.ts", "src/ax10more/file.ts", "src\\a_10%\\file.ts"],
      ["C:\\repo\\my_file.ts", "C:\\repo\\myXfile.ts", "C:/repo/my_file.ts"],
    ];
    for (const [wanted, other, query = wanted] of pathCases) {
      it(`matches ${wanted} literally with ${query} in file and files-filter search`, () => {
        store = new SessionStore(":memory:");
        const search = new SessionSearch(store.db);
        const expected = seed(wanted, "wanted");
        seed(other, "other");
        expect(search.findByFile(query, { project: "project" }).observations.map((row) => row.id)).toEqual([expected]);
        for (const text of [undefined, "file"]) {
          expect(search.searchObservations(text, { project: "project", files: [query] }).map((row) => row.id)).toEqual([
            expected,
          ]);
        }
      });
    }
    for (const [wanted, other, query = wanted] of pathCases) {
      it(`filters ${wanted} literally with ${query} during actual Chroma result hydration`, async () => {
        store = new SessionStore(":memory:");
        const expected = seed(wanted, "wanted");
        const changed = seed(wanted, "modified", true);
        const unrelated = seed(other, "other");
        const ids = [unrelated, changed, expected];
        const vectorResults = {
          async queryChroma() {
            return {
              ids,
              distances: [0.1, 0.2, 0.3],
              metadatas: ids.map((id) => ({
                sqlite_id: id,
                doc_type: "observation",
                created_at_epoch: Date.now(),
                project: "project",
                memory_session_id: "memory",
              })),
            };
          },
        };
        const strategy = new ChromaSearchStrategy(vectorResults as any, store);
        const results = await strategy.search({
          query: "file",
          searchType: "observations",
          project: "project",
          files: query,
          orderBy: "relevance",
        });
        expect(results.results.observations.map((row) => row.id)).toEqual([changed, expected]);
        expect(store.getObservationsByIds(ids, { files: [query], orderBy: "relevance" }).map((row) => row.id)).toEqual([
          changed,
          expected,
        ]);
      });
    }
    it("keeps array filters disjunctive and filters read/modified paths before pagination", () => {
      store = new SessionStore(":memory:");
      const search = new SessionSearch(store.db);
      const read = seed("src\\a_10%\\file.ts", "read");
      const modified = seed("src/second.ts", "modified", true);
      const unrelated = seed("src\\ax10more\\file.ts", "unrelated");
      store.db.run("UPDATE observations SET created_at_epoch = id");
      const files = ["src/a_10%/file.ts", "src\\second.ts"];
      expect(
        search.searchObservations(undefined, { project: "project", files, limit: 1 }).map((row) => row.id),
      ).toEqual([modified]);
      expect(
        search
          .searchObservations(undefined, {
            project: "project",
            files,
            limit: 1,
            offset: 1,
          })
          .map((row) => row.id),
      ).toEqual([read]);
      expect(search.searchObservations(undefined, { project: "other-project", files }).map((row) => row.id)).toEqual(
        [],
      );
      expect(
        store
          .getObservationsByIds([unrelated, modified, read], {
            project: "project",
            files,
            limit: 1,
            orderBy: "relevance",
          })
          .map((row) => row.id),
      ).toEqual([modified]);
      expect(
        store
          .getObservationsByIds([unrelated, modified, read], {
            project: "project",
            files,
            orderBy: "relevance",
          })
          .map((row) => row.id),
      ).toEqual([modified, read]);
      expect(
        store
          .getObservationsByIds([unrelated, modified, read], {
            project: "other-project",
            files,
          })
          .map((row) => row.id),
      ).toEqual([]);
    });
  });
});

describe("search-file-order.test.ts", () => {
  let store: SessionStore;

  afterEach(() => store?.close());

  function seed(epoch: number) {
    const sid = `ordered-${epoch}`;
    const id = store.createSDKSession(`content-${epoch}`, "ordered-project", "prompt");
    store.ensureMemorySessionIdRegistered(id, sid);
    const observation = store.storeObservation(
      sid,
      "ordered-project",
      {
        type: "discovery",
        title: sid,
        subtitle: null,
        narrative: sid,
        facts: [],
        concepts: [],
        files_read: ["src/file.ts"],
        files_modified: [],
      },
      1,
      0,
      epoch,
    ).id;
    const summary = store.importSessionSummary({
      memory_session_id: sid,
      project: "ordered-project",
      request: sid,
      investigated: null,
      learned: null,
      completed: null,
      next_steps: null,
      notes: null,
      files_read: JSON.stringify(["src/file.ts"]),
      files_edited: null,
      prompt_number: 1,
      discovery_tokens: 0,
      created_at: new Date(epoch).toISOString(),
      created_at_epoch: epoch,
    }).id;
    return { observation, summary };
  }

  it.each([false, true])(
    "paginates file observations and summaries in requested ascending order (folder=%s)",
    async (isFolder) => {
      store = new SessionStore(":memory:");
      const search = new SessionSearch(store.db);
      const first = seed(1000);
      seed(2000);
      const last = seed(3000);
      const orchestrator = new SearchOrchestrator(search, store, null);
      const path = isFolder ? "src" : "src/file.ts";
      const options = {
        project: "ordered-project",
        isFolder,
        orderBy: "date_asc",
        limit: 1,
      };
      const page = await orchestrator.findByFile(path, options);
      expect(page.observations.map((row) => row.id)).toEqual([first.observation]);
      expect(page.sessions.map((row) => row.id)).toEqual([first.summary]);
      const final = await orchestrator.findByFile(path, {
        ...options,
        offset: 2,
      });
      expect(final.observations.map((row) => row.id)).toEqual([last.observation]);
      expect(final.sessions.map((row) => row.id)).toEqual([last.summary]);
      const descending = await orchestrator.findByFile(path, {
        ...options,
        orderBy: "date_desc",
      });
      expect(descending.observations.map((row) => row.id)).toEqual([last.observation]);
      expect(descending.sessions.map((row) => row.id)).toEqual([last.summary]);
    },
  );
});

describe("search-fts-any-term-bounded.test.ts", () => {
  // #4804: bound the FTS any-term fallback by prompt size. The current

  // `buildFTSAnyTermQuery` joins every whitespace token of the prompt with

  // OR -- a 27,700-character prompt is rendered as `token1 OR token2 OR ...`

  // and FTS5 scores every observation in the index that contains any of

  // those terms before the project filter can run, taking minutes. The fix

  // caps the term list at the prompt-size buckets the issue documents,

  // keeping recall on short prompts (96% of the top-5 kept) and bounding

  // the long case to a few hundred milliseconds.

  // Review follow-ups on #4824: the measured recipe from #4804, checked rule by rule.

  describe("bounded any-term query follows the measured #4804 recipe", () => {
    let store: SessionStore;
    let search: SessionSearch;

    function seed(project: string, title: string, narrative: string, key: string): void {
      const sdkId = store.createSDKSession(key, project, "prompt");
      store.ensureMemorySessionIdRegistered(sdkId, `${key}-mem`);
      store.storeObservation(
        `${key}-mem`,
        project,
        {
          type: "discovery",
          title,
          subtitle: null,
          facts: [],
          narrative,
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
      );
    }

    // 200 rows: "common" is in every row, "frequent" in 50 (25%), "zebrafish" in one.
    function seedCorpus(): void {
      for (let i = 0; i < 200; i++) {
        seed("proj", `common note ${i}`, i % 4 === 0 ? "frequent words here" : "plain words here", `row-${i}`);
      }
      seed("proj", "zebrafish fin regeneration", "common zebrafish experiment", "rare");
    }

    function build(query: string): string | null {
      return (
        search as unknown as {
          buildFTSAnyTermQuery: (q: string, t: string) => string | null;
        }
      ).buildFTSAnyTermQuery.call(search, query, "observations_fts");
    }

    function terms(query: string | null): string[] {
      return (query ?? "")
        .split(" OR ")
        .filter(Boolean)
        .map((term) => term.replace(/^"|"$/g, "").toLowerCase());
    }

    beforeAll(() => {
      store = new SessionStore(":memory:");
      search = new SessionSearch(store.db);
      seedCorpus();
    });

    afterAll(() => {
      store.close();
    });

    it("drops words that are in >= 2% of rows from a long prompt", () => {
      const prompt = `${"common frequent ".repeat(40)}zebrafish`;
      expect(prompt.length).toBeGreaterThanOrEqual(600);
      const picked = terms(build(prompt));
      expect(picked).toContain("zebrafish");
      expect(picked).not.toContain("common");
      expect(picked).not.toContain("frequent");
    });

    it("does not let words missing from the index crowd out a rare word late in a long prompt", () => {
      const filler = Array.from({ length: 120 }, (_, i) => `absentword${i}`).join(" ");
      const picked = terms(build(`${filler} zebrafish`));
      expect(picked).toEqual(["zebrafish"]);
    });

    it("drops words that are in >= 30% of rows from a short prompt", () => {
      const picked = terms(build("common zebrafish frequent note"));
      expect(picked).toContain("zebrafish");
      expect(picked).toContain("frequent");
      expect(picked).not.toContain("common");
    });

    it("deduplicates tokens case-insensitively, keeping the first spelling", () => {
      const built = build("Retry retry RETRY zebrafish");
      expect(built).not.toBeNull();
      const retries = (built ?? "").split(" OR ").filter((term) => term.toLowerCase() === '"retry"');
      expect(retries).toEqual(['"Retry"']);
    });

    it("leaves the database schema untouched", () => {
      build(`${"common ".repeat(100)}zebrafish`);
      const created = store.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%vocab%'").all();
      expect(created).toEqual([]);
    });
  });

  // Each cap, with more qualifying words than it allows. 300 rows: `aNN` (NN 0..69) is in NN + 1 rows, so it is

  // rarer the lower NN is and always under 30% (90 rows); `bNN` (NN 0..49) is in exactly one row, under 2% (6 rows).

  describe("bounded any-term query caps each prompt size (#4804)", () => {
    let store: SessionStore;
    let search: SessionSearch;

    const word = (prefix: string, n: number) => `${prefix}${String(n).padStart(2, "0")}`;
    const range = (count: number) => Array.from({ length: count }, (_, n) => n);

    function build(query: string): string[] {
      const built = (
        search as unknown as {
          buildFTSAnyTermQuery: (q: string, t: string) => string | null;
        }
      ).buildFTSAnyTermQuery.call(search, query, "observations_fts");
      return (built ?? "")
        .split(" OR ")
        .filter(Boolean)
        .map((term) => term.replace(/^"|"$/g, ""));
    }

    beforeAll(() => {
      store = new SessionStore(":memory:");
      search = new SessionSearch(store.db);
      for (let row = 0; row < 300; row++) {
        const aWords = range(70)
          .filter((n) => n >= row)
          .map((n) => word("a", n));
        const bWords = row < 50 ? [word("b", row)] : [];
        const sdkId = store.createSDKSession(`cap-${row}`, "proj", "prompt");
        store.ensureMemorySessionIdRegistered(sdkId, `cap-${row}-mem`);
        store.storeObservation(
          `cap-${row}-mem`,
          "proj",
          {
            type: "discovery",
            title: `row ${row}`,
            subtitle: null,
            facts: [],
            narrative: [...aWords, ...bWords].join(" ") || "filler",
            concepts: [],
            files_read: [],
            files_modified: [],
          },
          1,
        );
      }
    });

    afterAll(() => {
      store.close();
    });

    it("keeps the 40 rarest tokens of a short prompt", () => {
      const prompt = range(45)
        .map((n) => word("a", n))
        .reverse()
        .join(" ");
      expect(prompt.length).toBeLessThan(200);
      expect(build(prompt).sort()).toEqual(range(40).map((n) => word("a", n)));
    });

    it("keeps the 60 rarest tokens of a medium prompt", () => {
      const prompt = range(70)
        .map((n) => word("a", n))
        .reverse()
        .join(" ");
      expect(prompt.length).toBeGreaterThanOrEqual(200);
      expect(prompt.length).toBeLessThan(600);
      expect(build(prompt).sort()).toEqual(range(60).map((n) => word("a", n)));
    });

    it("keeps the first 40 qualifying words of a long prompt, in prompt order", () => {
      const rare = range(50)
        .map((n) => word("b", n))
        .reverse();
      const filler = range(40)
        .map((n) => `absentfiller${n}`)
        .join(" ");
      const prompt = `${rare.join(" ")} ${filler}`;
      expect(prompt.length).toBeGreaterThanOrEqual(600);
      expect(build(prompt)).toEqual(rare.slice(0, 40));
    });
  });

  describe("bounded any-term query on a store with a handful of rows (#4804)", () => {
    it("keeps a word that is in one row, however small the store", () => {
      const store = new SessionStore(":memory:");
      try {
        const search = new SessionSearch(store.db);
        const sdkId = store.createSDKSession("one", "proj", "prompt");
        store.ensureMemorySessionIdRegistered(sdkId, "one-mem");
        store.storeObservation(
          "one-mem",
          "proj",
          {
            type: "discovery",
            title: "zebrafish fin regeneration",
            subtitle: null,
            facts: [],
            narrative: "notes",
            concepts: [],
            files_read: [],
            files_modified: [],
          },
          1,
        );
        expect(
          search
            .searchObservations("what did we find about zebrafish", {
              project: "proj",
            })
            .map((r) => r.title),
        ).toEqual(["zebrafish fin regeneration"]);
        const long = `${"please tell me what we learned about ".repeat(20)}zebrafish`;
        expect(search.searchObservations(long, { project: "proj" }).map((r) => r.title)).toEqual([
          "zebrafish fin regeneration",
        ]);
      } finally {
        store.close();
      }
    });
  });

  describe("bounded any-term query on a read-only connection (#4804)", () => {
    it("answers a long question without throwing", () => {
      const dir = mkdtempSync(join(tmpdir(), "any-term-ro-"));
      const dbPath = join(dir, "memory.db");
      try {
        const writer = new SessionStore(dbPath);
        new SessionSearch(writer.db);
        const sdkId = writer.createSDKSession("ro", "proj", "prompt");
        writer.ensureMemorySessionIdRegistered(sdkId, "ro-mem");
        writer.storeObservation(
          "ro-mem",
          "proj",
          {
            type: "discovery",
            title: "zebrafish fin regeneration",
            subtitle: null,
            facts: [],
            narrative: "notes",
            concepts: [],
            files_read: [],
            files_modified: [],
          },
          1,
        );
        writer.close();

        const reader = new Database(dbPath, { readonly: true, create: false });
        try {
          const search = new SessionSearch(reader);
          const question = `${"please tell me what we learned about ".repeat(20)}zebrafish`;
          const results = search.searchObservations(question, {
            project: "proj",
          });
          expect(results.map((r) => r.title)).toEqual(["zebrafish fin regeneration"]);
        } finally {
          reader.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("search-fts-any-term-evidence.test.ts", () => {
  const question = "What was our Redis connection pool limit?";

  const decision = "Redis connection pool limit: 12 per process; 4 processes; total 48 connections.";

  describe("short any-term questions retain bounded matching evidence", () => {
    let store: SessionStore;
    let search: SessionSearch;
    let sequence: number;

    function seed(text: string, project = "billing-api", summary = false): void {
      const key = `evidence-${sequence++}`;
      const session = store.createSDKSession(key, project, "prompt");
      store.ensureMemorySessionIdRegistered(session, `${key}-mem`);
      if (summary) {
        store.importSessionSummary({
          memory_session_id: `${key}-mem`,
          project,
          request: text,
          investigated: null,
          learned: null,
          completed: null,
          next_steps: null,
          files_read: null,
          files_edited: null,
          notes: null,
          prompt_number: 1,
          discovery_tokens: 0,
          created_at: new Date(1_700_000_000_000).toISOString(),
          created_at_epoch: 1_700_000_000_000,
        });
      } else {
        store.storeObservation(
          `${key}-mem`,
          project,
          {
            type: "decision",
            title: text,
            subtitle: null,
            facts: [],
            narrative: null,
            concepts: [],
            files_read: [],
            files_modified: [],
          },
          1,
        );
      }
    }

    function seedMany(titles: string[]): void {
      seed(titles[0]);
      const memorySessionId = `evidence-${sequence - 1}-mem`;
      const epoch = Date.now();
      const insert = store.db.prepare(`
      INSERT INTO observations (memory_session_id, project, text, type, title, created_at, created_at_epoch)
      VALUES (?, 'billing-api', '', 'decision', ?, ?, ?)
    `);
      try {
        store.db.transaction(() => {
          for (const title of titles.slice(1)) insert.run(memorySessionId, title, new Date(epoch).toISOString(), epoch);
        })();
      } finally {
        insert.finalize();
      }
    }

    function build(query: string, table = "observations_fts"): string | null {
      return (
        search as unknown as {
          buildFTSAnyTermQuery(q: string, t: string): string | null;
        }
      ).buildFTSAnyTermQuery(query, table);
    }

    beforeEach(() => {
      sequence = 0;
      store = new SessionStore(":memory:");
      search = new SessionSearch(store.db);
    });

    afterEach(() => store.close());

    for (const summary of [false, true]) {
      it(`keeps the original ${summary ? "summary" : "observation"} discoverable as the topic grows`, () => {
        const results = () =>
          summary
            ? search.searchSessions(question, { project: "billing-api" }).map((row) => row.request)
            : search.searchObservations(question, { project: "billing-api" }).map((row) => row.title);
        seed(decision, "billing-api", summary);
        expect(results()).toEqual([decision]);
        seed("Redis connection pool limit reviewed during deployment", "billing-api", summary);
        expect(results()).toContain(decision);
        expect(results()).toHaveLength(2);
        for (let index = 0; index < 8; index++) seed(`Unrelated frontend layout ${index}`, "other", summary);
        expect(results()).toContain(decision);
        expect(results()).toHaveLength(2);
      });

      it(`preserves an existing non-ASCII ${summary ? "summary" : "observation"} match when admitting another term`, () => {
        seed("Αθήνα", "billing-api", summary);
        seed("Αθήνα", "billing-api", summary);
        seed("salvage", "billing-api", summary);
        seed("salvage", "billing-api", summary);
        const query = "missing Αθήνα salvage";
        const results = summary
          ? search.searchSessions(query).map((row) => row.request)
          : search.searchObservations(query).map((row) => row.title);
        expect(results.filter((text) => text === "Αθήνα")).toHaveLength(2);
        expect(results.filter((text) => text === "salvage")).toHaveLength(2);
      });
    }

    it("retrieves the decision from 40 same-topic observations among 100 rows, with filters and pagination", () => {
      seed(decision);
      for (let index = 1; index < 40; index++) seed(`Redis connection pool limit deployment note ${index}`);
      for (let index = 0; index < 60; index++) seed(`Unrelated frontend layout ${index}`);
      const all = search.searchObservations(question, {
        project: "billing-api",
        limit: 100,
      });
      expect(all).toHaveLength(40);
      expect(all.map((row) => row.title)).toContain(decision);
      expect(search.searchObservations(question, { project: "other" })).toEqual([]);
      expect(
        search
          .searchObservations(question, {
            project: "billing-api",
            limit: 1,
            offset: 1,
          })
          .map((row) => row.id),
      ).toEqual([all[1].id]);
      expect(
        search.searchObservations(question, {
          project: "billing-api",
          dateRange: { start: Date.now() + 60_000 },
        }),
      ).toEqual([]);
    });

    it("does not re-admit a term whose document count alone exceeds the candidate budget", () => {
      seedMany(Array.from({ length: 1025 }, (_, index) => `Redis connection pool limit note ${index}`));
      expect(build(question)).toBe('"What" OR "was" OR "our"');
      expect(search.searchObservations(question)).toEqual([]);
    });

    it("admits the least frequent excluded terms within the summed document budget", () => {
      seedMany(
        Array.from({ length: 1000 }, (_, index) =>
          ["ubiquitous", index < 400 ? "scarce" : "", index < 600 ? "shared" : ""].join(" "),
        ),
      );
      // All three indexed words exceed the 30% rule. 400 + 600 fits; adding 1000 does not.
      expect(build("missing ubiquitous shared scarce")).toBe('"missing" OR "scarce" OR "shared"');
    });

    it("admits a term at the exact candidate-document boundary", () => {
      seedMany(Array(1024).fill("Redis connection pool limit"));
      expect(build(question)).toBe('"What" OR "was" OR "our" OR "Redis"');
      expect(search.searchObservations(question, { limit: 1 })).toHaveLength(1);
    });

    it("does not undercount non-ASCII matches when vocabulary folding differs from unicode61", () => {
      seed("αθηνα salvage");
      const insert = store.db.prepare(`
      INSERT INTO observations (memory_session_id, project, text, type, title, created_at, created_at_epoch)
      VALUES ('evidence-0-mem', 'billing-api', '', 'decision', ?, '2026-10-21T00:00:00.000Z', 1792540800000)
    `);
      store.db.transaction(() => {
        for (let index = 1; index < 1000; index++) insert.run("αθηνα salvage");
        for (let index = 0; index < 2000; index++) insert.run("αθήνα");
      })();
      // The frequency helper folds Αθήνα to αθηνα (1000 rows), but unicode61 preserves the Greek accent:
      // the actual MATCH covers 2000 rows. Admission must not mistake that estimate for a <=1024 bound.
      expect(
        store.db.prepare("SELECT count(*) AS n FROM observations_fts WHERE observations_fts MATCH ?").get('"Αθήνα"'),
      ).toEqual({ n: 2000 });
      expect(build("missing absent Αθήνα")).toBe('"missing" OR "absent"');
      // A rejected non-ASCII term must not prevent a later affordable ASCII term from being admitted.
      expect(build("missing absent Αθήνα salvage")).toBe('"missing" OR "absent" OR "salvage"');
    });

    it("still admits non-ASCII evidence when the entire store fits within the candidate budget", () => {
      seed("αθηνα");
      seed("αθηνα");
      seed("αθήνα");
      seed("αθήνα");
      expect(build("missing absent Αθήνα")).toBe('"missing" OR "absent" OR "Αθήνα"');
      expect(search.searchObservations("missing absent Αθήνα").map((row) => row.title)).toEqual(["αθήνα", "αθήνα"]);
    });

    it("charges only new candidates while retaining an existing non-ASCII match above the budget", () => {
      seed("Αθήνα");
      seed("Αθήνα");
      seedMany(Array(1024).fill("salvage"));
      expect(build("missing Αθήνα salvage")).toBe('"missing" OR "Αθήνα" OR "salvage"');
      const results = search.searchObservations("missing Αθήνα salvage", {
        limit: 2000,
      });
      expect(results.filter((row) => row.title === "Αθήνα")).toHaveLength(2);
      expect(results.filter((row) => row.title === "salvage")).toHaveLength(1024);
    });

    for (const [cap, medium] of [
      [40, false],
      [60, true],
    ] as const) {
      it(`retains a full ${cap}-term baseline selection instead of replacing it with admitted terms`, () => {
        const tokens = Array.from({ length: cap }, (_, index) => `ά${String(index).padStart(medium ? 3 : 1, "0")}`);
        seed(tokens.join(" "));
        seed(tokens.join(" "));
        seed("salvage");
        seed("salvage");
        const query = `${tokens.join(" ")} salvage`;
        expect(query.length >= 200).toBe(medium);
        expect(query.length).toBeLessThan(600);
        expect(build(query)?.split(" OR ")).toEqual(tokens.map((token) => `"${token}"`));
        expect(search.searchObservations(query).map((row) => row.title)).toEqual([tokens.join(" "), tokens.join(" ")]);
      });
    }

    it("leaves a selection with an indexed rare term unchanged", () => {
      seed("raremarker Redis connection pool limit");
      for (let index = 0; index < 9; index++) seed("Redis connection pool limit");
      expect(build("missing raremarker Redis connection pool limit")).toBe('"missing" OR "raremarker"');
    });

    it("does not invent matches for a question with no indexed words", () => {
      seed(decision);
      expect(build("absent unknown missing")).toBe('"absent" OR "unknown" OR "missing"');
      expect(search.searchObservations("absent unknown missing")).toEqual([]);
    });

    for (const [count, cap, medium] of [
      [45, 40, false],
      [70, 60, true],
    ] as const) {
      it(`keeps the ${cap}-term cap when admitting matching ${medium ? "medium" : "short"} tokens`, () => {
        const tokens = Array.from(
          { length: count },
          (_, index) => `${medium ? "w" : ""}${String(index).padStart(2, "0")}`,
        );
        seed(tokens.join(" "));
        seed(tokens.join(" "));
        const query = tokens.join(" ");
        expect(query.length >= 200).toBe(medium);
        expect(query.length).toBeLessThan(600);
        expect(build(query)?.split(" OR ")).toHaveLength(cap);
      });
    }

    it("keeps long-prompt frequency policy unchanged", () => {
      seed(decision);
      seed("Redis connection pool limit reviewed");
      expect(build(`${"What was our ".repeat(60)}Redis connection pool limit`)).toBeNull();
    });

    it("retains the existing capped selection when vocabulary is unavailable", () => {
      seed(decision);
      seed("Redis connection pool limit reviewed");
      (search as unknown as { vocabLookups: Map<string, null> }).vocabLookups.set("observations_fts", null);
      expect(build(question)).toBe('"What" OR "was" OR "our" OR "Redis" OR "connection" OR "pool" OR "limit?"');
      expect(search.searchObservations(question).map((row) => row.title)).toContain(decision);
    });
  });
});

describe("search-fts-any-term.test.ts", () => {
  // buildFTSMatchQuery joins every query token with AND (#4130), which keeps keyword queries precise. A

  // natural-language question almost never has every one of its words in one row, so that form matches nothing.

  // When neither the AND form nor the substring fallback matches, the search widens to any term, ranked by bm25.

  describe("FTS5 any-term fallback for queries no row fully matches", () => {
    let store: SessionStore;
    let search: SessionSearch;

    function seedObservation(sessionId: string, title: string, narrative: string): void {
      const sdkId = store.createSDKSession(sessionId, "proj", "prompt");
      store.ensureMemorySessionIdRegistered(sdkId, `${sessionId}-mem`);
      store.storeObservation(
        `${sessionId}-mem`,
        "proj",
        {
          type: "discovery",
          title,
          subtitle: null,
          facts: [],
          narrative,
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
      );
    }

    function seedSummary(memorySessionId: string, request: string): void {
      const sdkId = store.createSDKSession(`${memorySessionId}-raw`, "proj", "prompt");
      store.ensureMemorySessionIdRegistered(sdkId, memorySessionId);
      store.importSessionSummary({
        memory_session_id: memorySessionId,
        project: "proj",
        request,
        investigated: null,
        learned: null,
        completed: null,
        next_steps: null,
        files_read: null,
        files_edited: null,
        notes: null,
        prompt_number: 1,
        discovery_tokens: 0,
        created_at: new Date(1_700_000_000_000).toISOString(),
        created_at_epoch: 1_700_000_000_000,
      });
    }

    beforeEach(() => {
      store = new SessionStore(":memory:");
      search = new SessionSearch(store.db);
      seedObservation(
        "retry",
        "Payment retry limit raised",
        "The charge retry limit went from three to five after the outage",
      );
      seedObservation("retry-only", "Retry backoff", "Exponential backoff between attempts");
      seedObservation("auth", "Login token lifetime", "Access tokens now expire after eight days");
      seedObservation("glued", "payload解析 retry重试 limit限制", "mixed-script note");
      seedSummary("sum-retry", "Raise the payment retry limit after the outage");
      seedSummary("sum-retry-only", "Retry policy review");
      seedSummary("sum-glued", "payload解析 retry重试 limit限制");
      seedSummary("sum-auth", "Shorten the login token lifetime");
    });

    afterEach(() => {
      store.close();
    });

    it("answers a natural-language question whose words never all appear in one observation", () => {
      const results = search.searchObservations("when did we change the payment retry limit", { project: "proj" });
      expect(results.length).toBeGreaterThan(0);
      expect(results[0].title).toBe("Payment retry limit raised");
    });

    it("prefers a complete substring match to a partial any-term match (Latin glued to ideographs)", () => {
      expect(search.searchObservations("payload retry limit", { project: "proj" }).map((r) => r.title)).toEqual([
        "payload解析 retry重试 limit限制",
      ]);
      expect(search.searchSessions("payload retry limit", { project: "proj" }).map((r) => r.request)).toEqual([
        "payload解析 retry重试 limit限制",
      ]);
    });

    it("does not widen a single-token query", () => {
      expect(search.searchObservations("nonexistentterm", { project: "proj" })).toEqual([]);
    });

    it("keeps a two-term keyword query strict even when one of its terms matches (#4130)", () => {
      expect(search.searchObservations("outage dashboards", { project: "proj" })).toEqual([]);
    });

    it("answers a natural-language question over session summaries the same way", () => {
      const results = search.searchSessions("why did we raise the payment retry limit", { project: "proj" });
      expect(results.length).toBeGreaterThan(0);
      expect(results[0].request).toBe("Raise the payment retry limit after the outage");
    });

    it("pages the widened results and keeps a page past the end empty", () => {
      const question = "when did the payment retry limit and backoff change";
      const all = search.searchObservations(question, { project: "proj" });
      expect(all.length).toBe(2);
      const second = search.searchObservations(question, {
        project: "proj",
        limit: 1,
        offset: 1,
      });
      expect(second.map((r) => r.id)).toEqual([all[1].id]);
      expect(
        search.searchObservations(question, {
          project: "proj",
          limit: 1,
          offset: 5,
        }),
      ).toEqual([]);
    });

    it("respects the project filter when widening", () => {
      expect(
        search.searchObservations("when did we change the payment retry limit", {
          project: "other",
        }),
      ).toEqual([]);
    });
  });
});

describe("search-fts-query-semantics.test.ts", () => {
  describe("search FTS query semantics", () => {
    let store: SessionStore;
    let search: SessionSearch;

    function seedObservation(sessionId: string, title: string, narrative: string): void {
      const sdkId = store.createSDKSession(sessionId, "fts-project", "prompt");
      store.ensureMemorySessionIdRegistered(sdkId, `${sessionId}-mem`);
      store.storeObservation(
        `${sessionId}-mem`,
        "fts-project",
        {
          type: "discovery",
          title,
          subtitle: null,
          facts: [],
          narrative,
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
      );
    }

    function seedSummary(memorySessionId: string, request: string): void {
      const sdkId = store.createSDKSession(`${memorySessionId}-raw`, "fts-project", "prompt");
      store.ensureMemorySessionIdRegistered(sdkId, memorySessionId);
      store.importSessionSummary({
        memory_session_id: memorySessionId,
        project: "fts-project",
        request,
        investigated: null,
        learned: null,
        completed: null,
        next_steps: null,
        files_read: null,
        files_edited: null,
        notes: null,
        prompt_number: 1,
        discovery_tokens: 0,
        created_at: new Date(1_700_000_000_000).toISOString(),
        created_at_epoch: 1_700_000_000_000,
      });
    }

    beforeEach(() => {
      store = new SessionStore(":memory:");
      search = new SessionSearch(store.db);

      seedObservation(
        "obs-1",
        "Plugin version cleanup",
        "We fixed the orphaned plugin version left behind by the installer.",
      );
      seedObservation("obs-2", "Plugin cleanup", "This mention has plugin and version but not the missing term.");
      seedSummary("sum-1", "Trace orphaned plugin version mismatch during startup");
    });

    afterEach(() => {
      store.close();
    });

    it("matches multi-word observation queries with token-level AND semantics", () => {
      const results = search.searchObservations("orphaned plugin version", {
        project: "fts-project",
      });
      expect(results.map((result) => result.title)).toEqual(["Plugin version cleanup"]);
    });

    it("matches multi-word observation queries without requiring an exact phrase", () => {
      const results = search.searchObservations("plugin orphaned version", {
        project: "fts-project",
      });
      expect(results.map((result) => result.title)).toEqual(["Plugin version cleanup"]);
    });

    it("matches multi-word session summary queries with token-level AND semantics", () => {
      const results = search.searchSessions("orphaned plugin version", {
        project: "fts-project",
      });
      expect(results.map((result) => result.request)).toEqual([
        "Trace orphaned plugin version mismatch during startup",
      ]);
    });

    // unicode61 indexes nothing for a token with no letter or digit, so a lone "-" or "&"
    // quoted as its own term is an empty phrase that matches no row — ANDed in, it would
    // zero out a query the old exact-phrase search still answered.
    it("ignores standalone punctuation between terms", () => {
      expect(
        search
          .searchObservations("orphaned - plugin & version", {
            project: "fts-project",
          })
          .map((r) => r.title),
      ).toEqual(["Plugin version cleanup"]);
      expect(
        search.searchSessions("orphaned — plugin version", { project: "fts-project" }).map((r) => r.request),
      ).toEqual(["Trace orphaned plugin version mismatch during startup"]);
    });

    // No row holds every word of a pasted wall of text, so the substring
    // fallback answers it. One LIKE group per word used to exceed SQLite's
    // expression-depth limit of 1000 ("Expression tree is too large").
    it("answers a query of a thousand words without overflowing SQLite, with every filter applied", () => {
      const wallOfText = Array.from({ length: 1000 }, (_, index) => `word${index}`).join(" ");
      // Every filter adds a WHERE term on top of the capped substring terms.
      expect(
        search.searchObservations(wallOfText, {
          project: "fts-project",
          platformSource: "claude",
          type: ["bugfix", "feature"],
          dateRange: { start: 0, end: Date.now() },
          concepts: ["search", "sqlite"],
          files: ["src/services/sqlite/SessionSearch.ts"],
        }),
      ).toEqual([]);
      expect(
        search.searchSessions(wallOfText, {
          project: "fts-project",
          platformSource: "claude",
        }),
      ).toEqual([]);
    });

    it("requires every word of a long query, not just the first few", () => {
      // Fragments of longer tokens, so FTS (whole tokens) finds nothing and the
      // substring fallback decides.
      const fragments = Array.from({ length: 40 }, (_, index) => `frag${index}x`);
      seedObservation("obs-long", "Long record", fragments.map((fragment) => `pre${fragment}post`).join(" "));

      expect(search.searchObservations(fragments.join(" "), { project: "fts-project" }).map((r) => r.title)).toEqual([
        "Long record",
      ]);
      expect(
        search.searchObservations([...fragments, "absentfragment"].join(" "), {
          project: "fts-project",
        }),
      ).toEqual([]);
    });

    it("matches by substring on each distinct term, up to a statement-size cap", () => {
      const buildSubstringClause = (
        SessionSearch as unknown as {
          buildSubstringClause(query: string, columns: string[]): { clause: string; params: string[] };
        }
      ).buildSubstringClause;

      // A repeated term adds nothing to an AND.
      expect(buildSubstringClause("plugin plugin version plugin", ["o.title"]).params).toEqual([
        "%plugin%",
        "%version%",
      ]);
      // Past the cap, the leading terms are kept.
      const termCount = SessionSearch.MAX_SUBSTRING_TERMS + 500;
      const capped = buildSubstringClause(Array.from({ length: termCount }, (_, index) => `w${index}`).join(" "), [
        "o.title",
      ]);
      expect(capped.params).toHaveLength(SessionSearch.MAX_SUBSTRING_TERMS);
      expect(capped.params[0]).toBe("%w0%");
    });
  });
});

describe("search-fts-unicode-frequency.test.ts", () => {
  const terms = [
    { label: "ASCII", word: "zebrafish" },
    { label: "Latin accent", word: "café" },
    { label: "Greek accent", word: "άλφα" },
    { label: "Greek final sigma", word: "κοσμος" },
    { label: "Cyrillic breve", word: "мой" },
    { label: "Vietnamese compound accent", word: "một" },
  ] as const;

  describe("native unicode61 tokenizer controls", () => {
    for (const mode of [0, 1, 2]) {
      it(`records actual terms with remove_diacritics=${mode}`, () => {
        const db = new Database(":memory:");
        try {
          db.run(`CREATE VIRTUAL TABLE tokens USING fts5(text, tokenize='unicode61 remove_diacritics ${mode}')`);
          db.run("CREATE VIRTUAL TABLE vocabulary USING fts5vocab(tokens, 'row')");
          for (const { word } of terms) {
            db.run("DELETE FROM tokens");
            db.run("INSERT INTO tokens(text) VALUES (?)", [word]);
            const indexed = db.query("SELECT term, doc FROM vocabulary ORDER BY term").all();
            const matched = db.query("SELECT text FROM tokens WHERE tokens MATCH ?").all(`"${word}"`);
            expect(matched).toEqual([{ text: word }]);
            const expected =
              word === "κοσμος"
                ? "κοσμοσ"
                : word === "café" && mode !== 0
                  ? "cafe"
                  : word === "một" && mode === 2
                    ? "mot"
                    : word;
            expect(indexed).toEqual([{ term: expected, doc: 1 }]);
          }
        } finally {
          db.close();
        }
      });
    }
  });

  describe("long memory questions use the indexed Unicode vocabulary", () => {
    let store: SessionStore;
    let search: SessionSearch;
    let manager: SearchManager;
    let sequence = 0;

    function seed(title: string, project: string): void {
      const key = `unicode-frequency-${sequence++}`;
      const session = store.createSDKSession(key, project, "fixture request");
      const memory = store.ensureMemorySessionIdRegistered(session, key + "-memory");
      store.storeObservation(
        memory,
        project,
        {
          type: "discovery",
          title,
          subtitle: null,
          facts: [],
          narrative: null,
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
      );
      store.importSessionSummary({
        memory_session_id: memory,
        project,
        request: title,
        investigated: null,
        learned: null,
        completed: null,
        next_steps: null,
        files_read: null,
        files_edited: null,
        notes: null,
        prompt_number: 1,
        discovery_tokens: 0,
        created_at: "2026-01-01T00:00:00.000Z",
        created_at_epoch: Date.UTC(2026, 0, 1),
      });
    }

    beforeAll(() => {
      store = new SessionStore(":memory:");
      for (let index = 0; index < 100; index++) seed(`Unrelated neutral background ${index}`, "vocabulary-project");
      for (const { word } of terms) {
        seed(`Saved token ${word}`, "vocabulary-project");
        seed(`Outside token ${word}`, "outside-project");
      }
      search = new SessionSearch(store.db);
      manager = new SearchManager(search, store, null, new FormattingService(), new TimelineService());
    });
    afterAll(() => store.close());

    for (const category of ["observations", "sessions"] as const) {
      for (const { label, word } of terms) {
        it(`recalls the rare ${label} ${category} term through the public long-query search`, async () => {
          const expected = [`Saved token ${word}`];
          const query = `missing ${word} absent ${"unmatched ".repeat(80)}`;
          expect([...query].length).toBeGreaterThanOrEqual(600);
          const ask = async (text: string): Promise<string[]> => {
            const response = await manager.search({
              query: text,
              project: "vocabulary-project",
              type: category,
              format: "json",
              limit: 50,
            });
            return category === "observations"
              ? response.observations.map((row: { title: string }) => row.title)
              : response.sessions.map((row: { request: string }) => row.request);
          };
          const keyword = await ask(word);
          const short = await ask(`missing ${word} absent`);
          const long = await ask(query);
          expect(keyword).toEqual(expected);
          expect(short).toEqual(expected);
          expect(long).toEqual(expected);
        });
      }
    }
  });

  describe("native long-query tokenization stays bounded and connection-local", () => {
    function save(store: SessionStore, title: string): void {
      const session = store.createSDKSession("readonly-unicode", "project", "fixture");
      store.ensureMemorySessionIdRegistered(session, "readonly-unicode-memory");
      store.storeObservation(
        "readonly-unicode-memory",
        "project",
        {
          type: "discovery",
          title,
          subtitle: null,
          facts: [],
          narrative: null,
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
      );
    }

    function build(search: SessionSearch, query: string): string[] {
      const result = (
        search as unknown as {
          buildFTSAnyTermQuery(query: string, table: string): string | null;
        }
      ).buildFTSAnyTermQuery(query, "observations_fts");
      return (result ?? "")
        .split(" OR ")
        .filter(Boolean)
        .map((term) => term.slice(1, -1));
    }

    it("reads a rare Unicode word after many absent words on a read-only database", () => {
      const directory = mkdtempSync(join(tmpdir(), "unicode-frequency-readonly-"));
      const path = join(directory, "memory.db");
      let writer: SessionStore | undefined;
      let reader: Database | undefined;
      try {
        writer = new SessionStore(path);
        save(writer, "άλφα");
        new SessionSearch(writer.db);
        const schema = writer.db.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
        writer.close();
        writer = undefined;

        reader = new Database(path, { readonly: true, create: false });
        const search = new SessionSearch(reader, { readOnly: true });
        const question = Array.from({ length: 100 }, (_, index) => "missingword" + index).join(" ") + " άλφα";
        expect(search.searchObservations(question, { project: "project" }).map((row) => row.title)).toEqual(["άλφα"]);
        expect(reader.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all()).toEqual(schema);
        // The tokenizer must not retain words from the previous query or persist a main-schema index.
        expect(build(search, "missing absent unknown ".repeat(40))).toEqual([]);
        expect(reader.query("SELECT name FROM sqlite_master WHERE name LIKE '_any_term%'").all()).toEqual([]);
        expect(reader.query("SELECT term FROM temp._any_term_words_vocab").all()).toEqual([]);
      } finally {
        reader?.close();
        writer?.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("keeps the first 40 distinct indexed Unicode words in prompt order", () => {
      const store = new SessionStore(":memory:");
      try {
        const words = Array.from({ length: 50 }, (_, index) => "άλφα" + String(index).padStart(2, "0")).reverse();
        save(store, words.join(" "));
        const search = new SessionSearch(store.db);
        const question = words.join(" ") + " " + "missing ".repeat(50);
        expect(build(search, question)).toEqual(words.slice(0, 40));
      } finally {
        store.close();
      }
    });

    it("deduplicates unicode61-equivalent words before applying the long-query cap", () => {
      const store = new SessionStore(":memory:");
      try {
        save(store, "κοσμοσ zebrafish");
        const search = new SessionSearch(store.db);
        expect(build(search, "κοσμος κοσμοσ ΚΟΣΜΟΣ zebrafish " + "missing ".repeat(80))).toEqual([
          "κοσμοσ",
          "zebrafish",
        ]);
      } finally {
        store.close();
      }
    });

    it("drops genuinely common accented words without confusing their unaccented neighbors", () => {
      const store = new SessionStore(":memory:");
      try {
        save(store, "άλφα");
        const insert = store.db.prepare(
          "INSERT INTO observations (memory_session_id, project, text, type, title, created_at, created_at_epoch) " +
            "VALUES ('readonly-unicode-memory', 'project', '', 'discovery', ?, '2026-01-01', 1767225600000)",
        );
        try {
          store.db.transaction(() => {
            for (let index = 0; index < 200; index++) insert.run("αλφα μία");
          })();
        } finally {
          insert.finalize();
        }
        const search = new SessionSearch(store.db);
        expect(build(search, "αλφα άλφα μία " + "missing ".repeat(80))).toEqual(["άλφα"]);
      } finally {
        store.close();
      }
    });
  });

  describe("native query tokenizer failure recovery", () => {
    function seed(store: SessionStore, title: string): void {
      const session = store.createSDKSession("tokenizer-fault", "project", "fixture");
      store.ensureMemorySessionIdRegistered(session, "tokenizer-fault-memory");
      store.storeObservation(
        "tokenizer-fault-memory",
        "project",
        {
          type: "discovery",
          title,
          subtitle: null,
          facts: [],
          narrative: null,
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
      );
    }

    function build(search: SessionSearch, query: string): string | null {
      return (
        search as unknown as {
          buildFTSAnyTermQuery(query: string, table: string): string | null;
        }
      ).buildFTSAnyTermQuery(query, "observations_fts");
    }

    it("rolls back inserted words if cleanup fails before a second reader uses the same connection", () => {
      const store = new SessionStore(":memory:");
      try {
        seed(store, "άλφα");
        seed(store, "zebrafish");
        const search = new SessionSearch(store.db);
        const ask = (word: string) => "missing " + word + " absent " + "unmatched ".repeat(80);
        expect(search.searchObservations(ask("άλφα")).map((row) => row.title)).toEqual(["άλφα"]);

        const reader = (
          search as unknown as {
            queryWordReader: { clear: { run: () => unknown } };
          }
        ).queryWordReader;
        const clear = reader.clear.run.bind(reader.clear);
        reader.clear.run = () => {
          throw new Error("injected tokenizer cleanup failure");
        };
        try {
          expect(() => build(search, ask("άλφα"))).not.toThrow();
        } finally {
          reader.clear.run = clear;
        }

        const remaining = store.db.query("SELECT term FROM temp._any_term_words_vocab").all();
        const next = new SessionSearch(store.db);
        const results = next.searchObservations(ask("zebrafish")).map((row) => row.title);
        expect({ remaining, results }).toEqual({
          remaining: [],
          results: ["zebrafish"],
        });
        expect(store.db.query("SELECT term FROM temp._any_term_words_vocab").all()).toEqual([]);
      } finally {
        store.close();
      }
    });

    it("falls back to the existing 40-token cap when query-only mode refuses the temporary tokenizer", () => {
      const store = new SessionStore(":memory:");
      try {
        seed(store, "zebrafish");
        const search = new SessionSearch(store.db);
        // Build only the vocabulary reader, then make the new tokenizer's writes unavailable.
        expect(build(search, "missing zebrafish absent")).toContain("zebrafish");
        store.db.run("PRAGMA query_only = ON");
        const words = Array.from({ length: 60 }, (_, index) => "missingword" + index);
        expect(build(search, words.join(" "))?.split(" OR ")).toEqual(
          words.slice(0, 40).map((word) => '"' + word + '"'),
        );
      } finally {
        store.close();
      }
    });
  });
});

describe("search-merged-project-fts.test.ts", () => {
  // #3641 — the FTS/filter path (buildFilterClause) must honor merged_into_project

  // like every other read path, so observations adopted into the parent project

  // stay reachable from search. Before the fix it filtered on `project = ?` only,

  // so adopted worktree observations were invisible to /api/search.

  describe("search honors merged_into_project (FTS + filter-only)", () => {
    let store: SessionStore;
    let search: SessionSearch;

    function seedObservation(
      memorySessionId: string,
      project: string,
      mergedInto: string | null,
      title: string,
      narrative: string,
    ): void {
      const sdkId = store.createSDKSession(memorySessionId, project, "prompt", undefined, "claude");
      store.ensureMemorySessionIdRegistered(sdkId, memorySessionId);
      store.storeObservation(
        memorySessionId,
        project,
        {
          type: "discovery",
          title,
          subtitle: null,
          facts: [],
          narrative,
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
      );
      if (mergedInto !== null) {
        store.db
          .prepare("UPDATE observations SET merged_into_project = ? WHERE memory_session_id = ?")
          .run(mergedInto, memorySessionId);
      }
    }

    beforeEach(() => {
      store = new SessionStore(":memory:");
      search = new SessionSearch(store.db);

      // Adopted worktree observation: filed under the compound name, merged into
      // the parent.
      seedObservation("wt-mem", "main-repo/feature-x", "main-repo", "Worktree finding", "shared adoption keyword");
      // Native parent observation.
      seedObservation("parent-mem", "main-repo", null, "Parent finding", "shared adoption keyword");
    });

    afterEach(() => {
      store.close();
    });

    it("FTS search by parent project returns adopted worktree observations", () => {
      const results = search.searchObservations("adoption", {
        project: "main-repo",
      });
      const sessions = results.map((r) => r.memory_session_id).sort();
      expect(sessions).toEqual(["parent-mem", "wt-mem"]);
    });
  });
});

describe("search-platform-source-scoping.test.ts", () => {
  // Read-side source-scoping (#2389): /api/search must honor platformSource so a

  // codex (or other-agent) search returns only codex-sourced rows and never

  // bleeds cross-platform / null-source memories.

  describe("search platform_source scoping", () => {
    let store: SessionStore;
    let search: SessionSearch;

    function seedObservation(
      contentSessionId: string,
      memorySessionId: string,
      platformSource: string,
      title: string,
      narrative: string,
    ): void {
      const sdkId = store.createSDKSession(contentSessionId, "scoping-project", "prompt", undefined, platformSource);
      store.ensureMemorySessionIdRegistered(sdkId, memorySessionId);
      store.storeObservation(
        memorySessionId,
        "scoping-project",
        {
          type: "discovery",
          title,
          subtitle: null,
          facts: [],
          narrative,
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
      );
    }

    function seedPrompt(contentSessionId: string, platformSource: string, promptText: string): void {
      const sdkId = store.createSDKSession(contentSessionId, "scoping-project", "prompt", undefined, platformSource);
      store.saveUserPrompt(contentSessionId, 1, promptText, sdkId);
    }

    function seedSummary(memorySessionId: string, request: string, createdAtEpoch: number): number {
      return store.importSessionSummary({
        memory_session_id: memorySessionId,
        project: "scoping-project",
        request,
        investigated: null,
        learned: null,
        completed: null,
        next_steps: null,
        files_read: JSON.stringify(["src/shared.ts"]),
        files_edited: null,
        notes: null,
        prompt_number: 1,
        discovery_tokens: 0,
        created_at: new Date(createdAtEpoch).toISOString(),
        created_at_epoch: createdAtEpoch,
      }).id;
    }

    beforeEach(() => {
      store = new SessionStore(":memory:");
      search = new SessionSearch(store.db);

      seedObservation("codex-sess", "codex-mem", "codex", "Codex finding", "shared scoping keyword from codex");
      seedObservation("claude-sess", "claude-mem", "claude", "Claude finding", "shared scoping keyword from claude");
      seedPrompt("shared-prompt-raw-id", "codex", "overlap prompt from codex");
      seedPrompt("shared-prompt-raw-id", "claude", "overlap prompt from claude");
    });

    afterEach(() => {
      store.close();
    });

    it("returns only codex-sourced rows when platformSource=codex", () => {
      const results = search.searchObservations("scoping", {
        platformSource: "codex",
        project: "scoping-project",
      });
      expect(results.length).toBe(1);
      expect(results[0].memory_session_id).toBe("codex-mem");
      expect(results[0].title).toBe("Codex finding");
    });

    it("returns all sources when platformSource is omitted", () => {
      const results = search.searchObservations("scoping", {
        project: "scoping-project",
      });
      expect(results.length).toBe(2);
    });

    it("applies the filter on the no-query (filter-only) path too", () => {
      const results = search.searchObservations(undefined, {
        platformSource: "codex",
        project: "scoping-project",
      });
      expect(results.length).toBe(1);
      expect(results[0].memory_session_id).toBe("codex-mem");
    });

    it("applies platformSource to prompt search when raw content ids overlap", () => {
      const results = search.searchUserPrompts("overlap", {
        platformSource: "codex",
        project: "scoping-project",
      });
      expect(results.length).toBe(1);
      expect(results[0].prompt_text).toBe("overlap prompt from codex");
      expect(results[0].platform_source).toBe("codex");
    });

    it("applies platformSource to observation ID hydration", () => {
      const allResults = search.searchObservations(undefined, {
        project: "scoping-project",
      });
      const results = store.getObservationsByIds(
        allResults.map((result) => result.id),
        {
          orderBy: "relevance",
          platformSource: "codex",
          project: "scoping-project",
        },
      );

      expect(results.length).toBe(1);
      expect(results[0].memory_session_id).toBe("codex-mem");
    });

    it("applies platformSource to summary ID hydration", () => {
      const codexSummaryId = seedSummary("codex-mem", "codex file summary", 1_700_000_000_000);
      const claudeSummaryId = seedSummary("claude-mem", "claude file summary", 1_700_000_001_000);

      const results = store.getSessionSummariesByIds([claudeSummaryId, codexSummaryId], {
        orderBy: "relevance",
        platformSource: "codex",
        project: "scoping-project",
      });

      expect(results.map((result) => result.id)).toEqual([codexSummaryId]);
      expect(results[0].memory_session_id).toBe("codex-mem");
    });

    it("applies platformSource to by-file session summary matches", () => {
      seedSummary("codex-mem", "codex file summary", 1_700_000_000_000);
      seedSummary("claude-mem", "claude file summary", 1_700_000_001_000);

      const results = search.findByFile("src/shared.ts", {
        platformSource: "codex",
        project: "scoping-project",
      });

      expect(results.sessions.length).toBe(1);
      expect(results.sessions[0].memory_session_id).toBe("codex-mem");
      expect(results.sessions[0].request).toBe("codex file summary");
    });

    it("writes platform_source metadata for Chroma prompt docs", () => {
      const sync = new ChromaSync("scoping-project");
      const doc = (sync as any).formatUserPromptDoc({
        id: 123,
        content_session_id: "shared-prompt-raw-id",
        prompt_number: 1,
        prompt_text: "overlap prompt from codex",
        created_at_epoch: Date.now(),
        memory_session_id: "codex-mem",
        project: "scoping-project",
        platform_source: "codex",
      });

      expect(doc.metadata.platform_source).toBe("codex");
    });

    it("writes platform_source metadata for Chroma observation docs", () => {
      const sync = new ChromaSync("scoping-project");
      const docs = (sync as any).formatObservationDocs({
        id: 124,
        memory_session_id: "codex-mem",
        project: "scoping-project",
        merged_into_project: null,
        platform_source: "codex",
        text: null,
        type: "discovery",
        title: "Codex observation",
        subtitle: null,
        facts: JSON.stringify(["fact"]),
        narrative: "codex narrative",
        concepts: JSON.stringify([]),
        files_read: JSON.stringify([]),
        files_modified: JSON.stringify([]),
        prompt_number: 1,
        created_at_epoch: Date.now(),
      });

      expect(docs.length).toBeGreaterThan(0);
      expect(docs.every((doc: any) => doc.metadata.platform_source === "codex")).toBe(true);
    });

    it("writes platform_source metadata for Chroma summary docs", () => {
      const sync = new ChromaSync("scoping-project");
      const docs = (sync as any).formatSummaryDocs({
        id: 125,
        memory_session_id: "codex-mem",
        project: "scoping-project",
        merged_into_project: null,
        platform_source: "codex",
        request: "codex summary request",
        investigated: null,
        learned: null,
        completed: null,
        next_steps: null,
        notes: null,
        prompt_number: 1,
        created_at_epoch: Date.now(),
      });

      expect(docs.length).toBeGreaterThan(0);
      expect(docs.every((doc: any) => doc.metadata.platform_source === "codex")).toBe(true);
    });
  });
});

describe("search-project-aliases.test.ts", () => {
  // Gate P2-5: a checkout reads several project keys (its current key plus the

  // ones it wrote under before a git-remote slug, an environment or a marker

  // re-keyed it), but search took a single project, so memory stored under the

  // older keys was missing from search. Search now takes the whole list.

  //

  // Gate P2-16: the by-file search matched summaries on `project` only, ignoring

  // merged_into_project, so an adopted worktree's summaries were missing.

  let store: SessionStore;

  let search: SessionSearch;

  function seedObservation(
    memorySessionId: string,
    project: string,
    title: string,
    mergedInto: string | null = null,
  ): void {
    const sessionDbId = store.createSDKSession(`content-${memorySessionId}`, project, `prompt about ${title}`);
    store.ensureMemorySessionIdRegistered(sessionDbId, memorySessionId);
    store.storeObservation(
      memorySessionId,
      project,
      {
        type: "discovery",
        title,
        subtitle: null,
        facts: [],
        narrative: `${title} alias keyword`,
        concepts: [],
        files_read: ["src/app.ts"],
        files_modified: [],
      },
      1,
    );
    store.saveUserPrompt(`content-${memorySessionId}`, 1, `alias keyword prompt for ${title}`, sessionDbId);
    if (mergedInto) {
      store.db
        .prepare("UPDATE observations SET merged_into_project = ? WHERE memory_session_id = ?")
        .run(mergedInto, memorySessionId);
    }
  }

  function seedSummary(memorySessionId: string, project: string, mergedInto: string | null = null): void {
    // Keep the session's key separate so only the summary can supply this alias.
    const sessionDbId = store.createSDKSession(`content-${memorySessionId}`, "summary-host", "summary prompt");
    store.ensureMemorySessionIdRegistered(sessionDbId, memorySessionId);
    store.storeSummary(
      memorySessionId,
      project,
      {
        request: "SUMMARY_KEY_RECORD",
        investigated: "project aliases",
        learned: "summary-only spelling",
        completed: "summary saved",
        next_steps: "read context",
        notes: null,
      },
      1,
    );
    if (mergedInto) {
      const statement = store.db.prepare(
        "UPDATE session_summaries SET merged_into_project = ? WHERE memory_session_id = ?",
      );
      try {
        statement.run(mergedInto, memorySessionId);
      } finally {
        statement.finalize();
      }
    }
  }

  beforeEach(() => {
    store = new SessionStore(":memory:");
    search = new SessionSearch(store.db);
    // The folder key the checkout wrote under before a slug renamed it.
    seedObservation("mem-folder", "api", "FOLDER_KEY_RECORD");
    // The slug key it writes under now.
    seedObservation("mem-slug", "acme/api", "SLUG_KEY_RECORD");
    seedObservation("mem-other", "other", "UNRELATED_RECORD");
  });

  afterEach(() => {
    store.close();
  });

  describe("search reads every key of a checkout (gate P2-5)", () => {
    it("matches observations under any of the projects, with and without a query", () => {
      const projects = ["api", "acme/api"];
      const withQuery = search
        .searchObservations("alias", { projects })
        .map((row) => row.title)
        .sort();
      const filterOnly = search
        .searchObservations(undefined, { projects })
        .map((row) => row.title)
        .sort();
      expect(withQuery).toEqual(["FOLDER_KEY_RECORD", "SLUG_KEY_RECORD"]);
      expect(filterOnly).toEqual(["FOLDER_KEY_RECORD", "SLUG_KEY_RECORD"]);
    });

    it("matches user prompts under any of the projects", () => {
      const prompts = search
        .searchUserPrompts(undefined, { projects: ["api", "acme/api"] })
        .map((row) => row.prompt_text)
        .sort();
      expect(prompts).toEqual([
        "alias keyword prompt for FOLDER_KEY_RECORD",
        "alias keyword prompt for SLUG_KEY_RECORD",
      ]);
    });

    it("matches by-ids lookups under any of the projects", () => {
      const ids = (
        store.db.prepare("SELECT id FROM observations").all() as Array<{
          id: number;
        }>
      ).map((row) => row.id);
      const titles = store
        .getObservationsByIds(ids, { projects: ["api", "acme/api"] })
        .map((row) => row.title)
        .sort();
      expect(titles).toEqual(["FOLDER_KEY_RECORD", "SLUG_KEY_RECORD"]);
    });
  });

  describe("by-file search follows merged_into_project for summaries (gate P2-16)", () => {
    it("returns an adopted worktree summary for its repository", () => {
      const sessionDbId = store.createSDKSession("content-wt", "repo/feature", "prompt");
      store.ensureMemorySessionIdRegistered(sessionDbId, "mem-wt");
      store.storeSummary(
        "mem-wt",
        "repo/feature",
        {
          request: "ADOPTED_SUMMARY",
          investigated: "investigated",
          learned: "learned",
          completed: "completed",
          next_steps: "next",
          notes: null,
          files_read: [],
          files_edited: ["src/feature.ts"],
        },
        1,
      );
      store.db
        .prepare("UPDATE session_summaries SET merged_into_project = ? WHERE memory_session_id = ?")
        .run("repo", "mem-wt");

      const { sessions } = search.findByFile("src/feature.ts", {
        project: "repo",
      });
      expect(sessions.map((row) => row.request)).toEqual(["ADOPTED_SUMMARY"]);
    });
  });

  describe("projectReadKeys", () => {
    it("preserves spellings found only in session metadata or summaries without duplicating requested keys", () => {
      store.createSDKSession("content-metadata-only", "Api", "metadata-only prompt");
      seedSummary("mem-summary-case", "aPI");

      expect(projectReadKeys(store.db, [" api ", "API", "api", "", "   "]).sort()).toEqual([
        " api ",
        "API",
        "Api",
        "aPI",
        "api",
      ]);
      expect(projectReadKeys(store.db, [" api "])).toEqual([" api "]);
      expect(projectReadKeys(store.db, [])).toEqual([]);
    });

    it("includes a source project represented only by summaries merged into the requested key", () => {
      seedSummary("mem-summary-merged", "old-summary-folder", "acme/api");

      expect(projectReadKeys(store.db, ["acme/api"]).sort()).toEqual(["acme/api", "old-summary-folder"]);
    });
  });
});

describe("search-scope-row-ids.test.ts", () => {
  /**
   * The rows ChromaSync's narrowed filtered fallback restricts chroma to (#5091).
   * A row missing from this list but kept by the get*ByIds hydration would drop
   * a search result without any error, so the scope must match the hydration's.
   */

  describe("SessionStore.getSearchScopeRowIds", () => {
    let store: SessionStore;
    let sessionCount = 0;

    const OBSERVATIONS = { observations: true, sessions: false, prompts: false };
    const SUMMARIES = { observations: false, sessions: true, prompts: false };
    const PROMPTS = { observations: false, sessions: false, prompts: true };
    const ALL = { observations: true, sessions: true, prompts: true };

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    function openSession(project: string, platformSource?: string) {
      sessionCount += 1;
      const contentSessionId = `content-${sessionCount}`;
      const memorySessionId = `memory-${sessionCount}`;
      const sdkSessionId = store.createSDKSession(contentSessionId, project, "prompt", undefined, platformSource);
      store.ensureMemorySessionIdRegistered(sdkSessionId, memorySessionId);
      return { contentSessionId, memorySessionId, sdkSessionId };
    }

    function seedObservation(project: string, platformSource?: string): number {
      const { memorySessionId } = openSession(project, platformSource);
      return store.storeObservations(
        memorySessionId,
        project,
        [
          {
            type: "discovery",
            title: "observation",
            subtitle: null,
            facts: [],
            narrative: "narrative",
            concepts: [],
            files_read: [],
            files_modified: [],
          },
        ],
        null,
        1,
        0,
        1_700_000_000_000,
      ).observationIds[0];
    }

    function seedSummary(project: string, platformSource?: string): number {
      const { memorySessionId } = openSession(project, platformSource);
      return store.importSessionSummary({
        memory_session_id: memorySessionId,
        project,
        request: "request",
        investigated: null,
        learned: null,
        completed: null,
        next_steps: null,
        files_read: null,
        files_edited: null,
        notes: null,
        prompt_number: 1,
        discovery_tokens: 0,
        created_at: new Date(1_700_000_000_000).toISOString(),
        created_at_epoch: 1_700_000_000_000,
      }).id;
    }

    function seedPrompt(project: string, platformSource?: string): number {
      const { contentSessionId, sdkSessionId } = openSession(project, platformSource);
      return store.saveUserPrompt(contentSessionId, 1, "prompt text", sdkSessionId);
    }

    const sorted = (ids: number[] | null) => (ids === null ? null : [...ids].sort((a, b) => a - b));

    it("lists a project's observations, including rows merged into it, and no other project's", () => {
      const own = seedObservation("small");
      const merged = seedObservation("small/worktree");
      store.db.prepare("UPDATE observations SET merged_into_project = ? WHERE id = ?").run("small", merged);
      seedObservation("big");

      expect(sorted(store.getSearchScopeRowIds(OBSERVATIONS, { project: "small" }, 10))).toEqual([own, merged]);
    });

    it("lists session summaries with the merged-project scope of summary hydration", () => {
      const own = seedSummary("small");
      const merged = seedSummary("small/worktree");
      store.db.prepare("UPDATE session_summaries SET merged_into_project = ? WHERE id = ?").run("small", merged);
      seedSummary("big");

      expect(sorted(store.getSearchScopeRowIds(SUMMARIES, { project: "small" }, 10))).toEqual([own, merged]);
    });

    it("lists prompts by their session's project, as prompt hydration does", () => {
      const own = seedPrompt("small");
      seedPrompt("big");

      expect(store.getSearchScopeRowIds(PROMPTS, { project: "small" }, 10)).toEqual([own]);
    });

    it("narrows by platform, reading an unset platform as claude", () => {
      const claude = seedObservation("p");
      const antigravity = seedObservation("p", "antigravity-cli");
      seedObservation("p", "codex");

      expect(store.getSearchScopeRowIds(OBSERVATIONS, { project: "p", platformSource: "antigravity-cli" }, 10)).toEqual(
        [antigravity],
      );
      expect(store.getSearchScopeRowIds(OBSERVATIONS, { project: "p", platformSource: "claude" }, 10)).toEqual([
        claude,
      ]);
    });

    it("never leaves out a row the hydration keeps for the same scope", () => {
      for (const project of ["p", "P", "p/worktree", "q"]) {
        for (const platformSource of [undefined, "codex", "antigravity-cli"]) {
          seedObservation(project, platformSource);
          seedSummary(project, platformSource);
          seedPrompt(project, platformSource);
        }
      }
      store.db.prepare(`UPDATE observations SET merged_into_project = 'p' WHERE project = 'p/worktree'`).run();
      store.db.prepare(`UPDATE session_summaries SET merged_into_project = 'p' WHERE project = 'p/worktree'`).run();
      const everyId = (table: string) =>
        (
          store.db.prepare(`SELECT id FROM ${table}`).all() as Array<{
            id: number;
          }>
        ).map((row) => row.id);

      const scopes = [
        { project: "p" },
        { projects: ["p", "P"] },
        { project: "p", platformSource: "codex" },
        { platformSource: "antigravity-cli" },
      ];
      // One category at a time: the tables share ids, so a row missing from one
      // category's list could hide behind another category's row with its id.
      const categories = [
        {
          only: OBSERVATIONS,
          kept: (scope: object) => store.getObservationsByIds(everyId("observations"), scope),
        },
        {
          only: SUMMARIES,
          kept: (scope: object) => store.getSessionSummariesByIds(everyId("session_summaries"), scope),
        },
        {
          only: PROMPTS,
          kept: (scope: object) => store.getUserPromptsByIds(everyId("user_prompts"), scope),
        },
      ];
      for (const scope of scopes) {
        for (const category of categories) {
          const listed = new Set(store.getSearchScopeRowIds(category.only, scope, 1000));
          const kept = category.kept(scope).map((row) => row.id);

          expect(kept.length).toBeGreaterThan(0);
          expect(kept.filter((id) => !listed.has(id))).toEqual([]);
        }
      }
      // The categories of one search share a single list.
      const union = store.getSearchScopeRowIds(ALL, { project: "p" }, 1000);
      for (const category of categories) {
        const own = store.getSearchScopeRowIds(category.only, { project: "p" }, 1000) ?? [];
        expect(own.filter((id) => !union?.includes(id))).toEqual([]);
      }
    });

    it("gives up once more than maxIds rows match", () => {
      const ids = [seedObservation("p"), seedObservation("p"), seedObservation("p")];

      expect(store.getSearchScopeRowIds(OBSERVATIONS, { project: "p" }, 2)).toBeNull();
      expect(sorted(store.getSearchScopeRowIds(OBSERVATIONS, { project: "p" }, 3))).toEqual(ids);
    });

    it("returns an empty list when no row is in scope", () => {
      seedObservation("p");

      expect(store.getSearchScopeRowIds(OBSERVATIONS, { project: "nobody" }, 10)).toEqual([]);
    });

    it("finalizes every statement it prepares, including when the row cap stops it early", () => {
      for (let i = 0; i < 3; i++) seedObservation("p");
      const prepare = store.db.prepare.bind(store.db);
      const finalized: boolean[] = [];
      (store.db as any).prepare = (sql: string) => {
        const statement = prepare(sql);
        const index = finalized.push(false) - 1;
        const finalize = statement.finalize.bind(statement);
        statement.finalize = () => {
          finalized[index] = true;
          finalize();
        };
        return statement;
      };

      expect(store.getSearchScopeRowIds(ALL, { project: "p" }, 10)).not.toBeNull();
      expect(store.getSearchScopeRowIds(OBSERVATIONS, { project: "p" }, 2)).toBeNull();

      expect(finalized.length).toBe(4);
      expect(finalized.every(Boolean)).toBe(true);
    });
  });
});

describe("search-substring-terms.test.ts", () => {
  describe("substring term selection", () => {
    test("retains the leading distinct terms while ignoring duplicates", () => {
      expect(substringTerms("first first second first third fourth", 3)).toEqual(["first", "second", "third"]);
    });

    test("keeps mixed-script runs intact at the term boundary", () => {
      expect(substringTerms("alpha数据库beta𠮷野gamma 数据库", 4)).toEqual(["alpha", "数据库", "beta", "𠮷野"]);
    });

    test("applies the default cap and allows one extra term for overflow detection", () => {
      const terms = Array.from({ length: MAX_SUBSTRING_TERMS + 20 }, (_, index) => `term${index}`);
      const query = terms.join(" ");
      expect(substringTerms(query)).toEqual(terms.slice(0, MAX_SUBSTRING_TERMS));
      expect(substringTerms(query, MAX_SUBSTRING_TERMS + 1)).toEqual(terms.slice(0, MAX_SUBSTRING_TERMS + 1));
    });

    test("starts a fresh scan after an earlier scan stops at its cap", () => {
      expect(substringTerms("one two three", 1)).toEqual(["one"]);
      expect(substringTerms("four five six", 2)).toEqual(["four", "five"]);
    });

    test("preserves empty queries and slice limit semantics", () => {
      expect(substringTerms(" \n\t ")).toEqual([]);
      for (const limit of [0, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(substringTerms("one two three", limit)).toEqual(["one", "two", "three"].slice(0, limit));
      }
    });
  });
});

describe("session-search-find-by-folder.test.ts", () => {
  // Folder lookups back the folder CLAUDE.md files (#3116). Stored paths are

  // absolute when they come from a tool's input and project-relative when they

  // come from the observer's output, so an absolute folder must find both.

  describe("SessionSearch.findByFile for a folder", () => {
    const project = "folder-project";
    const root = "/home/user/folder-project";
    let store: SessionStore;
    let search: SessionSearch;

    function session(memorySessionId: string): void {
      const sdkId = store.createSDKSession(`content-${memorySessionId}`, project, "prompt");
      store.ensureMemorySessionIdRegistered(sdkId, memorySessionId);
    }

    function seedObservation(
      memorySessionId: string,
      title: string,
      filesRead: string[],
      filesModified: string[] = [],
    ): number {
      session(memorySessionId);
      return store.storeObservation(
        memorySessionId,
        project,
        {
          type: "discovery",
          title,
          subtitle: null,
          facts: [],
          narrative: `${title} narrative`,
          concepts: [],
          files_read: filesRead,
          files_modified: filesModified,
        },
        1,
      ).id;
    }

    beforeEach(() => {
      store = new SessionStore(":memory:");
      search = new SessionSearch(store.db);
    });

    afterEach(() => {
      store.close();
    });

    it("finds direct children stored absolute or project-relative under an absolute folder", () => {
      const absoluteChild = seedObservation("mem-abs", "Absolute child", [`${root}/src/utils/a.ts`]);
      const relativeChild = seedObservation("mem-rel", "Relative child", [], ["src/utils/b.ts"]);
      seedObservation("mem-deeper", "Deeper file", ["src/utils/nested/c.ts"]);
      seedObservation("mem-sibling", "Sibling folder", ["src/other/d.ts"]);

      const { observations } = search.findByFile(`${root}/src/utils`, {
        project,
        isFolder: true,
      });

      expect(observations.map((obs) => obs.id).sort()).toEqual([absoluteChild, relativeChild].sort());
    });

    it("finds a session summary whose files are project-relative", () => {
      session("mem-summary");
      const summaryId = store.importSessionSummary({
        memory_session_id: "mem-summary",
        project,
        request: "Refactor utils",
        investigated: null,
        learned: null,
        completed: null,
        next_steps: null,
        files_read: null,
        files_edited: JSON.stringify(["src/utils/b.ts"]),
        notes: null,
        prompt_number: 1,
        discovery_tokens: 0,
        created_at: new Date().toISOString(),
        created_at_epoch: Date.now(),
      }).id;

      const { sessions } = search.findByFile(`${root}/src/utils`, {
        project,
        isFolder: true,
      });

      expect(sessions.map((summary) => summary.id)).toEqual([summaryId]);
    });

    it("matches project-relative children of a Windows folder in either separator", () => {
      const forwardSlashes = seedObservation("mem-forward", "Forward slashes", ["src/utils/a.ts"]);
      const backslashes = seedObservation("mem-back", "Backslashes", ["src\\utils\\b.ts"]);

      const { observations } = search.findByFile("C:\\Users\\user\\folder-project\\src\\utils", {
        project,
        isFolder: true,
      });

      expect(observations.map((obs) => obs.id).sort()).toEqual([forwardSlashes, backslashes].sort());
    });

    for (const folder of [".", "./", ".\\"]) {
      for (const surface of ["observations", "sessions"] as const) {
        it(`finds extensionless root ${surface} for ${JSON.stringify(folder)} without admitting nested files`, () => {
          const expected: number[] = [];
          const summaryIds: number[] = [];
          for (const [index, path] of [
            "Makefile",
            "LICENSE",
            "Dockerfile",
            "README.md",
            "./NOTICE",
            ".\\COPYING",
            "src/nested.ts",
            "src/LICENSE",
          ].entries()) {
            const memoryId = `root-${index}`;
            const modified = index % 2 === 1;
            const observation = seedObservation(memoryId, path, modified ? [] : [path], modified ? [path] : []);
            const epoch = 100 + index;
            store.db.run("UPDATE observations SET created_at_epoch = ? WHERE id = ?", [epoch, observation]);
            const summary = store.importSessionSummary({
              memory_session_id: memoryId,
              project,
              request: path,
              investigated: null,
              learned: null,
              completed: null,
              next_steps: null,
              notes: null,
              files_read: modified ? null : JSON.stringify([path]),
              files_edited: modified ? JSON.stringify([path]) : null,
              prompt_number: 1,
              discovery_tokens: 0,
              created_at: new Date(epoch).toISOString(),
              created_at_epoch: epoch,
            }).id;
            if (index < 6) {
              expected.unshift(observation);
              summaryIds.unshift(summary);
            }
          }

          const result = search.findByFile(folder, { project, isFolder: true });
          const wanted = surface === "observations" ? expected : summaryIds;
          expect(result[surface].map((row) => row.id)).toEqual(wanted);
          const page = search.findByFile(folder, {
            project,
            isFolder: true,
            limit: 2,
            offset: 3,
          });
          expect(page[surface].map((row) => row.id)).toEqual(wanted.slice(3, 5));
          expect(search.findByFile(folder, { project, isFolder: true, offset: 6 })).toEqual({
            observations: [],
            sessions: [],
          });
        });
      }
    }
  });
});

describe("session-search-path-matching.test.ts", () => {
  describe("isDirectChild path matching", () => {
    test.each([
      ["app/api/router.py", "app/api", true],
      ["/Users/dev/project/app/api/router.py", "/Users/dev/project/app/api", true],
      ["app/api/v1/router.py", "app/api", false],
      ["/Users/dev/project/app/api/v1/router.py", "/Users/dev/project/app/api", false],
      ["lib/utils/helper.py", "app/api", false],
      ["app/api/router.py", "/Users/dev/project/app/api", true],
      ["src/components/Button.tsx", "/home/user/project/src/components", true],
      ["app/api/v1/router.py", "/Users/dev/project/app/api", false],
      ["lib/api/router.py", "/Users/dev/project/app/api", false],
      ["app\\api\\router.py", "app\\api", true],
      ["app/api\\router.py", "app\\api", true],
      ["app/api/router.py", "app/api/", true],
      ["app//api/router.py", "app/api", true],
      ["app///api///router.py", "app//api//", true],
      ["router.py", "/Users/dev/project/app/api", false],
      ["", "app/api", false],
      ["app/api/router.py", "", false],
      ["src/file.ts", "/project/src", true],
      ["app/api-v2/router.py", "/Users/dev/project/app/api", false],
      ["src/components-old/Button.tsx", "/project/src/components", false],
    ] as const)("matches %j within %j: %j", (file, folder, expected) => {
      expect(isDirectChild(file, folder)).toBe(expected);
    });
  });

  describe("normalizePath", () => {
    test.each([
      ["app\\api\\router.py", "app/api/router.py"],
      ["app//api///router.py", "app/api/router.py"],
      ["app/api/", "app/api"],
      ["app/api///", "app/api"],
      ["\\\\server\\share\\file.txt", "/server/share/file.txt"],
      ["/Users/dev/project", "/Users/dev/project"],
    ] as const)("normalizes %j to %j", (path, expected) => {
      expect(normalizePath(path)).toBe(expected);
    });
  });
});

describe("session-store-mark-completed.test.ts", () => {
  describe("SessionStore.markSessionCompleted", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    it("leaves other sessions unaffected", () => {
      const id1 = store.createSDKSession("session-a", "project", "prompt");
      const id2 = store.createSDKSession("session-b", "project", "prompt");

      store.markSessionCompleted(id1);

      const row2 = store.db.prepare("SELECT status, completed_at FROM sdk_sessions WHERE id = ?").get(id2) as {
        status: string;
        completed_at: string | null;
      };

      expect(row2.status).toBe("active");
      expect(row2.completed_at).toBeNull();
    });
  });
});

describe("session-store-reopen-completed.test.ts", () => {
  /**
   * Issue #4080.
   *
   * Once finalizeSession marks an sdk_sessions row 'completed', nothing put it
   * back. A session that carried on — a `claude --resume`, or one finalized
   * while it was still live — kept the FIRST end's completed_at for good, while
   * new prompts landed under the same row and every later end was skipped.
   *
   * Each cell that asserts the fix pairs with the control that shows what the
   * same sequence does without the reopen, so a green file means the sequence
   * was repaired rather than the harness seeing nothing.
   */

  type Row = {
    status: string;
    completed_at: string | null;
    completed_at_epoch: number | null;
  };

  function readRow(store: SessionStore, id: number): Row {
    return store.db
      .prepare("SELECT status, completed_at, completed_at_epoch FROM sdk_sessions WHERE id = ?")
      .get(id) as Row;
  }

  describe("SessionStore.reopenCompletedSession (#4080)", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    it("reopening puts the row back to active and clears both completion stamps", () => {
      const id = store.createSDKSession("resumed", "project", "first prompt");
      store.markSessionCompleted(id);

      store.reopenCompletedSession(id);

      const row = readRow(store, id);
      expect(row.status).toBe("active");
      expect(row.completed_at).toBeNull();
      expect(row.completed_at_epoch).toBeNull();
    });

    it("touches only the row it is given", () => {
      const kept = store.createSDKSession("other", "project", "prompt");
      const reopened = store.createSDKSession("resumed", "project", "prompt");
      store.markSessionCompleted(kept);
      store.markSessionCompleted(reopened);

      store.reopenCompletedSession(reopened);

      expect(readRow(store, kept).status).toBe("completed");
      expect(readRow(store, kept).completed_at).not.toBeNull();
      expect(readRow(store, reopened).status).toBe("active");
    });

    it("leaves a failed row failed", () => {
      const id = store.createSDKSession("crashed", "project", "prompt");
      store.db.prepare("UPDATE sdk_sessions SET status = 'failed' WHERE id = ?").run(id);

      store.reopenCompletedSession(id);

      expect(readRow(store, id).status).toBe("failed");
    });
  });

  describe("finalizeSession after a reopen (#4080)", () => {
    let store: SessionStore;

    function buildHandler(): {
      handler: SessionCompletionHandler;
      broadcast: ReturnType<typeof mock>;
    } {
      const broadcast = mock(() => {});
      const handler = new SessionCompletionHandler(
        {} as unknown as SessionManager,
        {
          broadcastSessionCompleted: broadcast,
        } as unknown as SessionEventBroadcaster,
        { getSessionStore: () => store } as unknown as DatabaseManager,
      );
      return { handler, broadcast };
    }

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    it("the control: without a reopen the second end is skipped entirely", async () => {
      const id = store.createSDKSession("resumed", "project", "prompt");
      const { handler, broadcast } = buildHandler();

      await handler.finalizeSession(id);
      const firstEnd = readRow(store, id).completed_at_epoch;
      await Bun.sleep(2);
      await handler.finalizeSession(id);

      expect(readRow(store, id).completed_at_epoch).toBe(firstEnd);
      expect(broadcast).toHaveBeenCalledTimes(1);
    });

    it("after a reopen the second end completes the session again", async () => {
      const id = store.createSDKSession("resumed", "project", "prompt");
      const { handler, broadcast } = buildHandler();

      await handler.finalizeSession(id);
      const firstEnd = readRow(store, id).completed_at_epoch as number;
      await Bun.sleep(2);

      store.reopenCompletedSession(id);
      await handler.finalizeSession(id);

      const row = readRow(store, id);
      expect(row.status).toBe("completed");
      expect(row.completed_at_epoch as number).toBeGreaterThan(firstEnd);
      expect(broadcast).toHaveBeenCalledTimes(2);
    });
  });
});

describe("stream-rows.test.ts", () => {
  type Row = { id: number; direct: boolean };

  const rows: Row[] = [
    { id: 1, direct: false },
    { id: 2, direct: true },
    { id: 3, direct: false },
    { id: 4, direct: true },
    { id: 5, direct: true },
  ];

  /** A statement as bun:sqlite before v1.1.31 exposes it: no iterate(), only all(). */

  function legacyStatement() {
    const calls = { finalize: 0, all: [] as unknown[][] };
    const statement = {
      all: (...params: unknown[]) => {
        calls.all.push(params);
        return rows;
      },
      finalize: () => {
        calls.finalize++;
      },
    };
    return { statement, calls };
  }

  describe("pageMatchingRows", () => {
    it("pages the matching rows through the .all() fallback when iterate() is missing", () => {
      const { statement, calls } = legacyStatement();
      const page = pageMatchingRows<Row>(statement, ["project", 1], (row) => row.direct, { limit: "1", offset: "1" });
      expect(page.map((row) => row.id)).toEqual([4]);
      expect(calls.all).toEqual([["project", 1]]);
      expect(calls.finalize).toBe(1);
    });

    it("finalizes the statement even when the page arguments are rejected", () => {
      const { statement, calls } = legacyStatement();
      expect(() => pageMatchingRows<Row>(statement, [], (row) => row.direct, { limit: -1 })).toThrow(
        "limit must be a non-negative integer",
      );
      expect(() =>
        pageMatchingRows<Row>(statement, [], (row) => row.direct, {
          limit: 1,
          offset: 0.5,
        }),
      ).toThrow("offset must be an integer");
      expect(calls.all).toEqual([]);
      expect(calls.finalize).toBe(2);
    });
  });

  describe("streamRows", () => {
    it("passes the bound parameters to iterate() when the runtime has it", () => {
      const seen: unknown[][] = [];
      const statement = {
        iterate: (...params: unknown[]) => {
          seen.push(params);
          return rows[Symbol.iterator]();
        },
        all: () => [],
      };
      expect([...streamRows(statement, "a", 2)]).toEqual(rows);
      expect(seen).toEqual([["a", 2]]);
    });
  });
});

describe("timeline-anchor-tie-boundary.test.ts", () => {
  const PROJECT = "timeline-tie-boundary-test";

  const MEMORY_SESSION_ID = "mem-session-tie-boundary";

  const CONTENT_SESSION_ID = "content-tie-boundary";

  describe("getTimelineAroundTimestamp / getTimelineAroundObservation (epoch anchor)", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
      const sdkId = store.createSDKSession(CONTENT_SESSION_ID, PROJECT, "initial prompt");
      store.updateMemorySessionId(sdkId, MEMORY_SESSION_ID);
    });

    afterEach(() => {
      store.close();
    });

    const baseEpoch = Date.UTC(2024, 0, 1, 0, 0, 0);
    const stepMs = 60_000;

    function seed(title: string, promptNumber: number, epoch: number): number {
      return store.storeObservation(
        MEMORY_SESSION_ID,
        PROJECT,
        {
          type: "discovery",
          title,
          subtitle: null,
          facts: [],
          narrative: null,
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        promptNumber,
        0,
        epoch,
      ).id;
    }

    function seedSpaced(count: number): number[] {
      return Array.from({ length: count }, (_, i) =>
        seed(`Spaced observation #${i + 1}`, i + 1, baseEpoch + i * stepMs),
      );
    }

    it("returns exactly depthBefore/depthAfter real neighbors when a single row ties the anchor epoch", () => {
      // 3 real observations, then a 4th sharing the anchor epoch (like a
      // session summary written in the same batch as its last observation),
      // then 3 more real observations after.
      const before = seedSpaced(3);
      const tieEpoch = baseEpoch + 3 * stepMs;
      const tied = seed("Tied-at-anchor observation", 4, tieEpoch);
      const afterIds: number[] = [];
      for (let i = 0; i < 3; i++) {
        afterIds.push(seed(`After observation #${i + 1}`, 5 + i, tieEpoch + (i + 1) * stepMs));
      }

      const timeline = store.getTimelineAroundTimestamp(tieEpoch, 3, 3, PROJECT);
      const returnedIds = timeline.observations.map((o: any) => o.id).sort((a: number, b: number) => a - b);

      // All 3 real "before" rows, the tied anchor row itself, and all 3 real
      // "after" rows: 7 total, not 6 (the pre-fix bug consumed one before-side
      // slot on the tied row and returned only 2 real predecessors).
      expect(returnedIds).toEqual([...before, tied, ...afterIds].sort((a, b) => a - b));
      expect(returnedIds.filter((id) => before.includes(id)).length).toBe(3);
      expect(returnedIds.filter((id) => afterIds.includes(id)).length).toBe(3);
    });

    it("returns exactly depthBefore/depthAfter real neighbors when several rows tie the anchor epoch", () => {
      const before = seedSpaced(2);
      const tieEpoch = baseEpoch + 2 * stepMs;

      // Three observations sharing one timestamp, e.g. a turn that produced
      // multiple observations plus its session summary in one storeObservations() call.
      const tiedResult = store.storeObservations(
        MEMORY_SESSION_ID,
        PROJECT,
        [
          {
            type: "discovery",
            title: "Tied A",
            subtitle: null,
            facts: [],
            narrative: null,
            concepts: [],
            files_read: [],
            files_modified: [],
          },
          {
            type: "discovery",
            title: "Tied B",
            subtitle: null,
            facts: [],
            narrative: null,
            concepts: [],
            files_read: [],
            files_modified: [],
          },
          {
            type: "discovery",
            title: "Tied C",
            subtitle: null,
            facts: [],
            narrative: null,
            concepts: [],
            files_read: [],
            files_modified: [],
          },
        ],
        null,
        3,
        0,
        tieEpoch,
      );

      const afterIds: number[] = [];
      for (let i = 0; i < 2; i++) {
        afterIds.push(seed(`After #${i + 1}`, 4 + i, tieEpoch + (i + 1) * stepMs));
      }

      const timeline = store.getTimelineAroundTimestamp(tieEpoch, 2, 2, PROJECT);
      const returnedIds = timeline.observations.map((o: any) => o.id);

      // Both real "before" rows must be present even though 3 rows tie the
      // anchor epoch (the pre-fix +1 compensation only accounted for one tie).
      expect(before.every((id) => returnedIds.includes(id))).toBe(true);
      expect(tiedResult.observationIds.every((id) => returnedIds.includes(id))).toBe(true);
      expect(afterIds.every((id) => returnedIds.includes(id))).toBe(true);
    });

    it("surfaces rows tied at the anchor even when there is nothing strictly before or after", () => {
      const tieEpoch = baseEpoch;
      const tiedResult = store.storeObservations(
        MEMORY_SESSION_ID,
        PROJECT,
        [
          {
            type: "discovery",
            title: "Only A",
            subtitle: null,
            facts: [],
            narrative: null,
            concepts: [],
            files_read: [],
            files_modified: [],
          },
          {
            type: "discovery",
            title: "Only B",
            subtitle: null,
            facts: [],
            narrative: null,
            concepts: [],
            files_read: [],
            files_modified: [],
          },
        ],
        null,
        1,
        0,
        tieEpoch,
      );

      const timeline = store.getTimelineAroundTimestamp(tieEpoch, 3, 3, PROJECT);
      const returnedIds = timeline.observations.map((o: any) => o.id);

      expect(returnedIds.sort()).toEqual([...tiedResult.observationIds].sort());
    });

    it("does not over-count the after side by one when the anchor matches no real row", () => {
      // Anchor exactly between two spaced observations: no tie at all.
      const ids = seedSpaced(6);
      const anchorEpoch = baseEpoch + 2 * stepMs + stepMs / 2;

      const timeline = store.getTimelineAroundTimestamp(anchorEpoch, 2, 2, PROJECT);
      const returnedIds = timeline.observations.map((o: any) => o.id).sort((a: number, b: number) => a - b);

      // Exactly 2 before (ids[1], ids[2]) and 2 after (ids[3], ids[4]).
      expect(returnedIds).toEqual([ids[1], ids[2], ids[3], ids[4]]);
    });
  });
});

describe("timeline-bounded-hydration.test.ts", () => {
  const PROJECT = "bounded-timeline";

  const EPOCH = Date.UTC(2026, 0, 1);

  describe("timeline row hydration", () => {
    let store: SessionStore;
    let manager: SearchManager;
    let sessionId: number;

    beforeEach(() => {
      ModeManager.getInstance().loadMode("code");
      store = new SessionStore(":memory:");
      sessionId = store.createSDKSession("bounded-content", PROJECT, "request");
      store.ensureMemorySessionIdRegistered(sessionId, "bounded-memory");
      manager = new SearchManager(
        new SessionSearch(store.db),
        store,
        null,
        new FormattingService(),
        new TimelineService(),
      );
    });
    afterEach(() => store.close());

    function observation(offset: number, title = `ObservationAt${offset}`) {
      return store.storeObservation(
        "bounded-memory",
        PROJECT,
        {
          type: "discovery",
          title,
          subtitle: null,
          narrative: "context ".repeat(128),
          facts: [],
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
        0,
        EPOCH + offset,
      ).id;
    }

    function summary(offset: number, title = `SummaryAt${offset}`) {
      return store.storeSummary(
        "bounded-memory",
        PROJECT,
        {
          request: title,
          investigated: "",
          learned: "",
          completed: "",
          next_steps: "",
          notes: null,
        },
        1,
        0,
        EPOCH + offset,
      ).id;
    }

    it("does not hydrate dense history between sparse summary boundaries", async () => {
      const ids = store.db.transaction(() => Array.from({ length: 1000 }, (_, i) => observation(i + 1)))();
      summary(0);
      summary(1001);

      const rows = store.getTimelineAroundObservation(ids[499], EPOCH + 500, 1, 1, PROJECT);
      expect(rows.observations.map((row) => row.id)).toEqual(ids.slice(498, 501));
      expect(rows.sessions).toHaveLength(2);

      const result = await manager.timeline({
        anchor: ids[499],
        project: PROJECT,
        depth_before: 1,
        depth_after: 1,
      });
      const text = result.content[0].text;
      expect(text).toContain("**Items:** 3");
      expect(text).toContain("ObservationAt499");
      expect(text).toContain("ObservationAt500");
      expect(text).toContain("ObservationAt501");
      expect(text).not.toContain("SummaryAt");
      expect(text).not.toContain("ObservationAt498");
      expect(text).not.toContain("ObservationAt502");
    });

    it("selects stable ID neighbors at non-anchor timestamp ties", () => {
      const before = Array.from({ length: 5 }, (_, i) => observation(100, `Before${i}`));
      const anchor = observation(200, "Anchor");
      const after = Array.from({ length: 5 }, (_, i) => observation(300, `After${i}`));
      summary(0);
      summary(400);

      const rows = store.getTimelineAroundObservation(anchor, EPOCH + 200, 2, 2, PROJECT);
      expect(rows.observations.map((row) => row.id)).toEqual([...before.slice(-2), anchor, ...after.slice(0, 2)]);
    });

    it("retains the complete anchor epoch group with zero depth", async () => {
      observation(100, "Earlier");
      const tied = Array.from({ length: 4 }, (_, i) => observation(200, `TiedObservation${i}`));
      const anchor = summary(200, "TiedSummary");
      store.saveUserPrompt("bounded-content", 1, "TiedPrompt", sessionId, undefined, undefined, EPOCH + 200);
      observation(300, "Later");

      const rows = store.getTimelineAroundTimestamp(EPOCH + 200, 0, 0, PROJECT);
      expect(rows.observations.map((row) => row.id)).toEqual(tied);
      expect(rows.sessions.map((row) => row.id)).toEqual([anchor]);
      expect(rows.prompts).toHaveLength(1);
      const result = await manager.timeline({
        anchor: `S${anchor}`,
        project: PROJECT,
        depth_before: 0,
        depth_after: 0,
      });
      expect(result.content[0].text).toContain("**Items:** 6");
      expect(result.content[0].text).toContain("TiedPrompt");
      expect(result.content[0].text).not.toContain("Earlier");
      expect(result.content[0].text).not.toContain("Later");
    });
  });
});

describe("timeline-id-import-order.test.ts", () => {
  let store: SessionStore;

  afterEach(() => store?.close());

  function seed(epoch: number, label = String(epoch)) {
    return store.storeObservation(
      "ordered-memory",
      "ordered-project",
      {
        type: "discovery",
        title: `observation-${label}`,
        subtitle: null,
        narrative: null,
        facts: [],
        concepts: [],
        files_read: [],
        files_modified: [],
      },
      1,
      0,
      epoch,
    ).id;
  }

  it.each([false, true])(
    "keeps an ID anchor and chronological neighbors after out-of-order capture (reverse=%s)",
    (reverse) => {
      store = new SessionStore(":memory:");
      const sid = store.createSDKSession("ordered-content", "ordered-project", "prompt");
      store.ensureMemorySessionIdRegistered(sid, "ordered-memory");
      const epochs = reverse ? [3000, 1000, 2000] : [1000, 3000, 2000];
      const ids = new Map(epochs.map((epoch) => [epoch, seed(epoch)]));
      const before = store.getTimelineAroundObservation(ids.get(2000)!, 2000, 1, 0, "ordered-project");
      expect(before.observations.map((row) => row.id)).toEqual([ids.get(1000), ids.get(2000)]);
      const after = store.getTimelineAroundObservation(ids.get(2000)!, 2000, 0, 1, "ordered-project");
      expect(after.observations.map((row) => row.id)).toEqual([ids.get(2000), ids.get(3000)]);
      const anchorOnly = store.getTimelineAroundObservation(ids.get(2000)!, 2000, 0, 0, "ordered-project");
      expect(anchorOnly.observations.map((row) => row.id)).toEqual([ids.get(2000)]);
    },
  );

  it("keeps tied-epoch boundaries while using the existing timestamp index without a temporary sort", () => {
    store = new SessionStore(":memory:");
    const sid = store.createSDKSession("ordered-content", "ordered-project", "prompt");
    store.ensureMemorySessionIdRegistered(sid, "ordered-memory");
    const older = seed(1000);
    const tiedBefore = seed(2000, "tied-before");
    const anchor = seed(2000, "anchor");
    const later = seed(3000);
    const plans: Array<Array<{ detail: string }>> = [];
    const prepare = store.db.prepare.bind(store.db);
    (store.db as any).prepare = (sql: string, ...parameters: any[]) => {
      const statement = (prepare as any)(sql, ...parameters);
      if (sql.includes("SELECT o.id, o.created_at_epoch")) {
        const all = statement.all.bind(statement);
        statement.all = (...args: any[]) => {
          plans.push((prepare as any)(`EXPLAIN QUERY PLAN ${sql}`).all(...args));
          return all(...args);
        };
      }
      return statement;
    };
    expect(store.getTimelineAroundObservation(anchor, 2000, 0, 0).observations.map((row) => row.id)).toEqual([
      tiedBefore,
      anchor,
    ]);
    expect(store.getTimelineAroundObservation(anchor, 2000, 2, 0).observations.map((row) => row.id)).toEqual([
      older,
      tiedBefore,
      anchor,
    ]);
    expect(store.getTimelineAroundObservation(anchor, 2000, 0, 1).observations.map((row) => row.id)).toEqual([
      tiedBefore,
      anchor,
      later,
    ]);
    expect(plans).toHaveLength(6);
    for (const plan of plans) {
      expect(plan.some((row) => row.detail.includes("idx_observations_created"))).toBe(true);
      expect(plan.some((row) => row.detail.includes("TEMP B-TREE"))).toBe(false);
    }
  });
});
