// Merged from 3 test files (chroma-search-strategy.test.ts, hybrid-search-strategy.test.ts, sqlite-search-strategy.test.ts); each keeps its own describe block.
import { describe, it, expect, mock, beforeEach } from "bun:test";
import { ChromaSearchStrategy } from "#/services/worker/search/strategies/ChromaSearchStrategy.js";
import {
  parseSearchRecencyWindowMs,
  type StrategySearchOptions,
  type ObservationSearchResult,
  type SessionSummarySearchResult,
  type UserPromptSearchResult,
} from "#/services/worker/search/types.js";
import { HybridSearchStrategy } from "#/services/worker/search/strategies/HybridSearchStrategy.js";
import { SQLiteSearchStrategy } from "#/services/worker/search/strategies/SQLiteSearchStrategy.js";

describe("chroma-search-strategy.test.ts", () => {
  const mockObservation: ObservationSearchResult = {
    id: 1,
    memory_session_id: "session-123",
    project: "test-project",
    text: "Test observation text",
    type: "decision",
    title: "Test Decision",
    subtitle: "A test subtitle",
    facts: '["fact1", "fact2"]',
    narrative: "Test narrative",
    concepts: '["concept1", "concept2"]',
    files_read: '["file1.ts"]',
    files_modified: '["file2.ts"]',
    prompt_number: 1,
    discovery_tokens: 100,
    created_at: "2025-01-01T12:00:00.000Z",
    created_at_epoch: Date.now() - 1000 * 60 * 60 * 24,
  };

  const mockSession: SessionSummarySearchResult = {
    id: 2,
    memory_session_id: "session-123",
    project: "test-project",
    request: "Test request",
    investigated: "Test investigated",
    learned: "Test learned",
    completed: "Test completed",
    next_steps: "Test next steps",
    files_read: '["file1.ts"]',
    files_edited: '["file2.ts"]',
    notes: "Test notes",
    prompt_number: 1,
    discovery_tokens: 500,
    created_at: "2025-01-01T12:00:00.000Z",
    created_at_epoch: Date.now() - 1000 * 60 * 60 * 24,
  };

  const mockPrompt: UserPromptSearchResult = {
    id: 3,
    content_session_id: "content-session-123",
    prompt_number: 1,
    prompt_text: "Test prompt text",
    created_at: "2025-01-01T12:00:00.000Z",
    created_at_epoch: Date.now() - 1000 * 60 * 60 * 24,
  };

  describe("ChromaSearchStrategy", () => {
    let strategy: ChromaSearchStrategy;
    let mockChromaSync: any;
    let mockSessionStore: any;

    beforeEach(() => {
      const recentEpoch = Date.now() - 1000 * 60 * 60 * 24;

      mockChromaSync = {
        queryChroma: mock(() =>
          Promise.resolve({
            ids: [1, 2, 3],
            distances: [0.1, 0.2, 0.3],
            metadatas: [
              {
                sqlite_id: 1,
                doc_type: "observation",
                created_at_epoch: recentEpoch,
              },
              {
                sqlite_id: 2,
                doc_type: "session_summary",
                created_at_epoch: recentEpoch,
              },
              {
                sqlite_id: 3,
                doc_type: "user_prompt",
                created_at_epoch: recentEpoch,
              },
            ],
          }),
        ),
      };

      mockSessionStore = {
        getObservationsByIds: mock(() => [mockObservation]),
        getSessionSummariesByIds: mock(() => [mockSession]),
        getUserPromptsByIds: mock(() => [mockPrompt]),
        getProjectReadKeys: mock((projects: string[]) => projects),
      };

      strategy = new ChromaSearchStrategy(mockChromaSync, mockSessionStore);
    });

    describe("search", () => {
      it("retains an explicit corpus budget larger than the interactive widening cap", async () => {
        const rows = Array.from({ length: 1700 }, (_, index) => ({
          ...mockObservation,
          id: index + 1,
        }));
        mockChromaSync.queryChroma = mock((_query: string, limit: number) =>
          Promise.resolve({
            ids: rows.slice(0, limit).map((row) => row.id),
            distances: rows.slice(0, limit).map(() => 0.1),
            metadatas: rows.slice(0, limit).map((row) => ({
              doc_type: "observation",
              created_at_epoch: row.created_at_epoch,
            })),
          }),
        );
        mockSessionStore.getObservationsByIds = mock((ids: number[]) => ids.map((id) => rows[id - 1]));
        const result = await strategy.search({
          query: "semantic corpus",
          searchType: "observations",
          limit: 1700,
        });
        expect(result.results.observations).toHaveLength(1700);
        expect(mockChromaSync.queryChroma).toHaveBeenCalledTimes(1);
      });

      it("should pass platformSource through all SQLite hydration calls", async () => {
        const options: StrategySearchOptions = {
          query: "test query",
          platformSource: "cursor",
          limit: 10,
        };

        await strategy.search(options);

        expect(mockSessionStore.getObservationsByIds).toHaveBeenCalledWith(
          [1],
          expect.objectContaining({
            platformSource: "cursor",
          }),
        );
        expect(mockSessionStore.getSessionSummariesByIds).toHaveBeenCalledWith(
          [2],
          expect.objectContaining({
            platformSource: "cursor",
          }),
        );
        expect(mockSessionStore.getUserPromptsByIds).toHaveBeenCalledWith(
          [3],
          expect.objectContaining({
            platformSource: "cursor",
          }),
        );
      });

      it.each<[string, StrategySearchOptions, Record<string, unknown>]>([
        ["observations", { searchType: "observations" }, { doc_type: "observation" }],
        ["sessions", { searchType: "sessions" }, { doc_type: "session_summary" }],
        ["prompts", { searchType: "prompts" }, { doc_type: "user_prompt" }],
        [
          "project",
          { project: "my-project" },
          {
            $or: [{ project: "my-project" }, { merged_into_project: "my-project" }],
          },
        ],
        [
          "observations and project",
          { searchType: "observations", project: "my-project" },
          {
            $and: [
              { doc_type: "observation" },
              {
                $or: [{ project: "my-project" }, { merged_into_project: "my-project" }],
              },
            ],
          },
        ],
        ["platform", { platformSource: "cursor" }, { platform_source: "cursor" }],
        [
          "observations, project and platform",
          {
            searchType: "observations",
            project: "my-project",
            platformSource: "cursor",
          },
          {
            $and: [
              { doc_type: "observation" },
              {
                $or: [{ project: "my-project" }, { merged_into_project: "my-project" }],
              },
              { platform_source: "cursor" },
            ],
          },
        ],
      ])("builds the Chroma where clause for %s", async (_name, options, where) => {
        await strategy.search({ query: "test query", ...options });
        // The sixth argument is the shared search deadline (#6323).
        expect(mockChromaSync.queryChroma).toHaveBeenCalledWith(
          "test query",
          100,
          where,
          expect.any(Object),
          expect.any(Function),
          expect.any(Number),
        );
      });

      it("should scope the project to every key it reads, in Chroma and in the hydration (#3531, gate P2-5)", async () => {
        mockSessionStore.getProjectReadKeys = mock(() => ["my-project", "My-Project", "old-folder"]);
        const options: StrategySearchOptions = {
          query: "test query",
          project: "my-project",
        };

        await strategy.search(options);

        const readKeys = ["my-project", "My-Project", "old-folder"];
        expect(mockSessionStore.getProjectReadKeys).toHaveBeenCalledWith(["my-project"]);
        expect(mockChromaSync.queryChroma).toHaveBeenCalledWith(
          "test query",
          100,
          {
            $or: [{ project: { $in: readKeys } }, { merged_into_project: { $in: readKeys } }],
          },
          expect.any(Object),
          expect.any(Function),
          expect.any(Number),
        );
        expect(mockSessionStore.getObservationsByIds).toHaveBeenCalledWith(
          [1],
          expect.objectContaining({ projects: readKeys }),
        );
      });

      it("lists the scope rows for a filtered fallback once per search, across widened windows (#5091)", async () => {
        mockSessionStore.getSearchScopeRowIds = mock(() => [1, 4]);
        const listed: Array<number[] | null> = [];
        mockChromaSync.queryChroma = mock(
          (
            _query: string,
            _limit: number,
            _where: unknown,
            progress: { exhausted?: boolean },
            rowIds: (maxIds: number) => number[] | null,
          ) => {
            // Every window falls back, so every window asks for the rows.
            listed.push(rowIds(5000));
            progress.exhausted = false;
            return Promise.resolve({ ids: [], distances: [], metadatas: [] });
          },
        );

        await strategy.search({
          query: "test query",
          searchType: "observations",
          project: "my-project",
          platformSource: "cursor",
        });

        expect(mockChromaSync.queryChroma.mock.calls.length).toBeGreaterThan(1);
        expect(listed.every((ids) => ids?.join() === "1,4")).toBe(true);
        expect(mockSessionStore.getSearchScopeRowIds).toHaveBeenCalledTimes(1);
        expect(mockSessionStore.getSearchScopeRowIds).toHaveBeenCalledWith(
          { observations: true, sessions: false, prompts: false },
          expect.objectContaining({
            project: "my-project",
            projects: ["my-project"],
            platformSource: "cursor",
          }),
          5000,
        );
      });

      it("should return empty result when no query provided", async () => {
        const options: StrategySearchOptions = {
          query: undefined,
        };

        const result = await strategy.search(options);

        expect(result.results.observations).toHaveLength(0);
        expect(result.results.sessions).toHaveLength(0);
        expect(result.results.prompts).toHaveLength(0);
        expect(mockChromaSync.queryChroma).not.toHaveBeenCalled();
      });

      it("should return empty result when Chroma returns no matches", async () => {
        mockChromaSync.queryChroma = mock(() =>
          Promise.resolve({
            ids: [],
            distances: [],
            metadatas: [],
          }),
        );

        const options: StrategySearchOptions = {
          query: "no matches query",
        };

        const result = await strategy.search(options);

        expect(result.results.observations).toHaveLength(0);
        expect(result.usedChroma).toBe(true);
      });

      it("should propagate Chroma errors (fail-fast, no silent fallback)", async () => {
        mockChromaSync.queryChroma = mock(() => Promise.reject(new Error("Chroma connection failed")));

        const options: StrategySearchOptions = {
          query: "test query",
        };

        await expect(strategy.search(options)).rejects.toThrow("Chroma connection failed");
      });

      it("should propagate SQLite hydration errors (fail-fast)", async () => {
        mockSessionStore.getObservationsByIds = mock(() => {
          throw new Error("SQLite error");
        });

        const options: StrategySearchOptions = {
          query: "test query",
          searchType: "observations",
        };

        await expect(strategy.search(options)).rejects.toThrow("SQLite error");
      });
    });

    // The implicit window date-less searches apply (#4770), evaluated against
    // hydrated row dates. These boundary cases run fully offline.
    describe("default recency window (#4770)", () => {
      const DAY_MS = 24 * 60 * 60 * 1000;

      interface Hit {
        id: number;
        docType: string;
        ageDays: number;
      }

      function makeResults(hits: Hit[]) {
        const now = Date.now();
        return hits.map((hit) => ({
          id: hit.id,
          created_at_epoch: now - hit.ageDays * DAY_MS,
        }));
      }

      function strategyWithWindow(defaultRecencyWindowMs?: number): ChromaSearchStrategy {
        const chromaSync: any = {
          queryChroma: mock(() => Promise.resolve({ ids: [], distances: [], metadatas: [] })),
        };
        const sessionStore: any = {
          getObservationsByIds: mock(() => []),
          getSessionSummariesByIds: mock(() => []),
          getUserPromptsByIds: mock(() => []),
          getProjectReadKeys: mock((projects: string[]) => projects),
        };
        return defaultRecencyWindowMs === undefined
          ? new ChromaSearchStrategy(chromaSync, sessionStore)
          : new ChromaSearchStrategy(chromaSync, sessionStore, defaultRecencyWindowMs);
      }

      const survivingIds = (strategy: ChromaSearchStrategy, hits: Hit[], dateRange?: any, ignoreWindow?: boolean) => {
        const kept = makeResults(hits).filter((strategy as any).recencyFilter(dateRange, ignoreWindow ?? false));
        return kept.map((item: { id: number }) => item.id);
      };

      it("keeps the shipped 90-day window when no window is configured", () => {
        const strategy = strategyWithWindow();
        const kept = survivingIds(strategy, [
          { id: 1, docType: "observation", ageDays: 1 },
          { id: 2, docType: "observation", ageDays: 91 },
        ]);
        expect(kept).toEqual([1]);
      });

      it("drops the window entirely when configured with 0 days", () => {
        const strategy = strategyWithWindow(0);
        const kept = survivingIds(strategy, [
          { id: 1, docType: "observation", ageDays: 1 },
          { id: 2, docType: "observation", ageDays: 365 },
        ]);
        expect(kept).toEqual([1, 2]);
      });

      it("honors a custom window of N days", () => {
        const strategy = strategyWithWindow(30 * DAY_MS);
        const kept = survivingIds(strategy, [
          { id: 1, docType: "observation", ageDays: 10 },
          { id: 2, docType: "observation", ageDays: 31 },
        ]);
        expect(kept).toEqual([1]);
      });

      it("applies an explicit dateRange instead of the configured window", () => {
        const strategy = strategyWithWindow(30 * DAY_MS);
        const now = Date.now();
        const kept = survivingIds(
          strategy,
          [
            { id: 1, docType: "observation", ageDays: 1 },
            { id: 2, docType: "observation", ageDays: 200 },
          ],
          { start: now - 300 * DAY_MS, end: now },
        );
        // The 200-day-old hit fails the 30-day window but sits inside the
        // requested range, so the range — not the window — decided.
        expect(kept).toEqual([1, 2]);
      });

      it("still bypasses the window for corpus builds (ignoreDefaultRecencyWindow)", () => {
        const strategy = strategyWithWindow(30 * DAY_MS);
        const kept = survivingIds(strategy, [{ id: 1, docType: "observation", ageDays: 365 }], undefined, true);
        expect(kept).toEqual([1]);
      });
    });

    describe("parseSearchRecencyWindowMs (#4770)", () => {
      const DAY_MS = 24 * 60 * 60 * 1000;

      it("keeps the 90-day default for an absent or empty value", () => {
        expect(parseSearchRecencyWindowMs(undefined)).toBe(90 * DAY_MS);
        expect(parseSearchRecencyWindowMs("")).toBe(90 * DAY_MS);
        expect(parseSearchRecencyWindowMs("  ")).toBe(90 * DAY_MS);
      });

      it('parses 0 as "window disabled"', () => {
        expect(parseSearchRecencyWindowMs("0")).toBe(0);
        expect(parseSearchRecencyWindowMs(" 0 ")).toBe(0);
      });

      it("parses a positive integer of days to milliseconds", () => {
        expect(parseSearchRecencyWindowMs("30")).toBe(30 * DAY_MS);
        expect(parseSearchRecencyWindowMs(" 365 ")).toBe(365 * DAY_MS);
      });

      it("rejects malformed values with null (caller keeps the default)", () => {
        expect(parseSearchRecencyWindowMs("abc")).toBe(null);
        expect(parseSearchRecencyWindowMs("1.5")).toBe(null);
        expect(parseSearchRecencyWindowMs("-3")).toBe(null);
        expect(parseSearchRecencyWindowMs("NaN")).toBe(null);
      });

      // settings.json is hand-editable JSON and SettingsDefaultsManager leaves
      // JSON numbers untouched, so a hand-written `0` arrives here as a real
      // number; these must parse like their string spelling, not throw.
      it("parses JSON-numeric values like their string spelling", () => {
        expect(parseSearchRecencyWindowMs(0)).toBe(0);
        expect(parseSearchRecencyWindowMs(30)).toBe(30 * DAY_MS);
        expect(parseSearchRecencyWindowMs(90)).toBe(90 * DAY_MS);
      });

      it("rejects malformed numeric values with null (caller keeps the default)", () => {
        expect(parseSearchRecencyWindowMs(-3)).toBe(null);
        expect(parseSearchRecencyWindowMs(1.5)).toBe(null);
      });

      it("rejects null and other non-string types with null (caller keeps the default)", () => {
        expect(parseSearchRecencyWindowMs(null)).toBe(null);
        expect(parseSearchRecencyWindowMs(false)).toBe(null);
        expect(parseSearchRecencyWindowMs({ days: 30 })).toBe(null);
        expect(parseSearchRecencyWindowMs(["30"])).toBe(null);
      });
    });
  });
});

describe("hybrid-search-strategy.test.ts", () => {
  function obs(id: number, daysAgo: number): ObservationSearchResult {
    return {
      id,
      memory_session_id: id === 3 ? "session-456" : "session-123",
      project: "test-project",
      text: `Test observation ${id}`,
      type: ["decision", "bugfix", "feature"][id - 1],
      title: ["First Decision", "Second Bugfix", "Third Feature"][id - 1],
      subtitle: `Subtitle ${id}`,
      facts: JSON.stringify([`fact${id}`]),
      narrative: `Narrative ${id}`,
      concepts: JSON.stringify([`concept${id}`]),
      files_read: JSON.stringify([`file${id * 2 - 1}.ts`]),
      files_modified: JSON.stringify([`file${id * 2}.ts`]),
      prompt_number: id,
      discovery_tokens: 50 * (id + 1),
      created_at: `2025-01-0${id}T12:00:00.000Z`,
      created_at_epoch: Date.now() - 1000 * 60 * 60 * 24 * daysAgo,
    };
  }

  const mockObservation1 = obs(1, 1);

  const mockObservation2 = obs(2, 2);

  const mockObservation3 = obs(3, 3);

  const mockSession: SessionSummarySearchResult = {
    id: 1,
    memory_session_id: "session-123",
    project: "test-project",
    request: "Test request",
    investigated: "Test investigated",
    learned: "Test learned",
    completed: "Test completed",
    next_steps: "Test next steps",
    files_read: '["file1.ts"]',
    files_edited: '["file2.ts"]',
    notes: "Test notes",
    prompt_number: 1,
    discovery_tokens: 500,
    created_at: "2025-01-01T12:00:00.000Z",
    created_at_epoch: Date.now() - 1000 * 60 * 60 * 24,
  };

  describe("HybridSearchStrategy", () => {
    let strategy: HybridSearchStrategy;
    let mockChromaSync: any;
    let mockSessionStore: any;
    let mockSessionSearch: any;

    beforeEach(() => {
      mockChromaSync = {
        queryChroma: mock(() =>
          Promise.resolve({
            ids: [2, 1, 3], // Chroma returns in semantic relevance order
            distances: [0.1, 0.2, 0.3],
            metadatas: [],
          }),
        ),
      };

      mockSessionStore = {
        getObservationsByIds: mock((ids: number[]) => {
          const allObs = [mockObservation1, mockObservation2, mockObservation3];
          return allObs.filter((obs) => ids.includes(obs.id));
        }),
        getSessionSummariesByIds: mock(() => [mockSession]),
        getUserPromptsByIds: mock(() => []),
        getProjectReadKeys: mock((projects: string[]) => projects),
      };

      mockSessionSearch = {
        findByFile: mock(() => ({
          observations: [mockObservation1, mockObservation2],
          sessions: [mockSession],
        })),
      };

      strategy = new HybridSearchStrategy(mockChromaSync, mockSessionStore, mockSessionSearch);
    });

    describe("findByFile", () => {
      it("should preserve platformSource through by-file metadata search and hydration", async () => {
        const options: StrategySearchOptions = {
          limit: 10,
          platformSource: "cursor",
        };

        await strategy.findByFile("/path/to/file.ts", options);

        expect(mockSessionSearch.findByFile).toHaveBeenCalledWith(
          "/path/to/file.ts",
          expect.objectContaining({
            platformSource: "cursor",
          }),
        );
        expect(mockSessionStore.getObservationsByIds).toHaveBeenCalledWith(
          expect.any(Array),
          expect.objectContaining({
            platformSource: "cursor",
          }),
        );
      });

      it("falls back to scoped SQLite file observation matches when platform-scoped Chroma ranks zero ids", async () => {
        mockChromaSync.queryChroma = mock(() =>
          Promise.resolve({
            ids: [],
            distances: [],
            metadatas: [],
          }),
        );

        const result = await strategy.findByFile("/path/to/file.ts", {
          limit: 10,
          platformSource: "cursor",
        });

        expect(mockSessionStore.getObservationsByIds).not.toHaveBeenCalled();
        expect(result.usedChroma).toBe(false);
        expect(result.observations.map((obs) => obs.id)).toEqual([1, 2]);
        expect(result.sessions).toEqual([mockSession]);
      });

      it("keeps exact file matches Chroma did not rank, after the ranked ones", async () => {
        // Chroma only reorders the metadata matches; it never drops one.
        mockChromaSync.queryChroma = mock(() =>
          Promise.resolve({
            ids: [2],
            distances: [0.1],
            metadatas: [],
          }),
        );

        const result = await strategy.findByFile("/path/to/file.ts", {
          limit: 10,
        });

        expect(result.usedChroma).toBe(true);
        expect(result.observations.map((obs) => obs.id)).toEqual([2, 1]);
      });

      it("ranks with the project scoping SQLite matched by: every stored spelling, and merged projects", async () => {
        // SQLite's file lookup compares project and merged_into_project
        // case-insensitively (#3531, #3641); an exact { project } filter in
        // Chroma left those rows out of the ranking.
        mockSessionStore.getProjectReadKeys = mock(() => ["my-project", "My-Project"]);

        await strategy.findByFile("/path/to/file.ts", {
          limit: 10,
          project: "my-project",
        });

        const spellings = { $in: ["my-project", "My-Project"] };
        expect(mockSessionStore.getProjectReadKeys).toHaveBeenCalledWith(["my-project"]);
        expect(mockChromaSync.queryChroma).toHaveBeenCalledWith("/path/to/file.ts", expect.any(Number), {
          $and: [
            { doc_type: "observation" },
            {
              $or: [{ project: spellings }, { merged_into_project: spellings }],
            },
          ],
        });
      });

      it("scopes the SQLite file lookup and the hydration by the same read keys as the ranking", async () => {
        // The file lookup decides which rows match; without `projects` it
        // returned every project's rows for a checkout reading several keys.
        mockSessionStore.getProjectReadKeys = mock(() => ["api", "acme/api", "api-old"]);

        await strategy.findByFile("/path/to/file.ts", {
          limit: 10,
          projects: ["api", "acme/api"],
        });

        const readKeys = ["api", "acme/api", "api-old"];
        expect(mockSessionStore.getProjectReadKeys).toHaveBeenCalledTimes(1);
        expect(mockSessionSearch.findByFile).toHaveBeenCalledWith(
          "/path/to/file.ts",
          expect.objectContaining({ projects: readKeys }),
        );
        expect(mockSessionStore.getObservationsByIds).toHaveBeenCalledWith(
          expect.any(Array),
          expect.objectContaining({ projects: readKeys }),
        );
      });

      it("should return usedChroma: false when no observations to rank", async () => {
        mockSessionSearch.findByFile = mock(() => ({
          observations: [],
          sessions: [mockSession],
        }));

        const options: StrategySearchOptions = {
          limit: 10,
        };

        const result = await strategy.findByFile("/path/to/file.ts", options);

        expect(result.usedChroma).toBe(false);
        expect(result.sessions).toHaveLength(1);
      });

      it("should propagate Chroma error (fail-fast, no silent fallback)", async () => {
        mockChromaSync.queryChroma = mock(() => Promise.reject(new Error("Chroma down")));

        const options: StrategySearchOptions = {
          limit: 10,
        };

        await expect(strategy.findByFile("/path/to/file.ts", options)).rejects.toThrow("Chroma down");
      });
    });
  });
});

describe("sqlite-search-strategy.test.ts", () => {
  const mockObservation: ObservationSearchResult = {
    id: 1,
    memory_session_id: "session-123",
    project: "test-project",
    text: "Test observation text",
    type: "decision",
    title: "Test Decision",
    subtitle: "A test subtitle",
    facts: '["fact1", "fact2"]',
    narrative: "Test narrative",
    concepts: '["concept1", "concept2"]',
    files_read: '["file1.ts"]',
    files_modified: '["file2.ts"]',
    prompt_number: 1,
    discovery_tokens: 100,
    created_at: "2025-01-01T12:00:00.000Z",
    created_at_epoch: 1735732800000,
  };

  const mockSession: SessionSummarySearchResult = {
    id: 1,
    memory_session_id: "session-123",
    project: "test-project",
    request: "Test request",
    investigated: "Test investigated",
    learned: "Test learned",
    completed: "Test completed",
    next_steps: "Test next steps",
    files_read: '["file1.ts"]',
    files_edited: '["file2.ts"]',
    notes: "Test notes",
    prompt_number: 1,
    discovery_tokens: 500,
    created_at: "2025-01-01T12:00:00.000Z",
    created_at_epoch: 1735732800000,
  };

  const mockPrompt: UserPromptSearchResult = {
    id: 1,
    content_session_id: "content-session-123",
    prompt_number: 1,
    prompt_text: "Test prompt text",
    created_at: "2025-01-01T12:00:00.000Z",
    created_at_epoch: 1735732800000,
  };

  describe("SQLiteSearchStrategy", () => {
    let strategy: SQLiteSearchStrategy;
    let mockSessionSearch: any;

    beforeEach(() => {
      mockSessionSearch = {
        searchObservations: mock(() => [mockObservation]),
        searchSessions: mock(() => [mockSession]),
        searchUserPrompts: mock(() => [mockPrompt]),
        findByFile: mock(() => ({
          observations: [mockObservation],
          sessions: [mockSession],
        })),
      };
      strategy = new SQLiteSearchStrategy(mockSessionSearch);
    });

    describe("search", () => {
      it("should search all types by default", async () => {
        const options: StrategySearchOptions = {
          limit: 10,
        };

        const result = await strategy.search(options);

        expect(result.usedChroma).toBe(false);
        expect(result.strategy).toBe("sqlite");
        expect(result.results.observations).toHaveLength(1);
        expect(result.results.sessions).toHaveLength(1);
        expect(result.results.prompts).toHaveLength(1);
        expect(mockSessionSearch.searchObservations).toHaveBeenCalled();
        expect(mockSessionSearch.searchSessions).toHaveBeenCalled();
        expect(mockSessionSearch.searchUserPrompts).toHaveBeenCalled();
      });

      it.each(["observations", "sessions", "prompts"] as const)("searches only %s", async (searchType) => {
        const result = await strategy.search({ searchType, limit: 10 });
        for (const [category, search] of [
          ["observations", mockSessionSearch.searchObservations],
          ["sessions", mockSessionSearch.searchSessions],
          ["prompts", mockSessionSearch.searchUserPrompts],
        ] as const) {
          const calls = category === searchType ? 1 : 0;
          expect(result.results[category]).toHaveLength(calls);
          expect(search).toHaveBeenCalledTimes(calls);
        }
      });

      it("should pass orderBy to search methods", async () => {
        const options: StrategySearchOptions = {
          orderBy: "date_asc",
          limit: 10,
        };

        await strategy.search(options);

        const callArgs = mockSessionSearch.searchObservations.mock.calls[0];
        expect(callArgs[1].orderBy).toBe("date_asc");
      });

      it("should propagate search errors to the caller", async () => {
        mockSessionSearch.searchObservations = mock(() => {
          throw new Error("Database error");
        });

        const options: StrategySearchOptions = {
          limit: 10,
        };

        await expect(strategy.search(options)).rejects.toThrow("Database error");
      });
    });

    describe("findByFile", () => {
      it("should pass filter options to findByFile", () => {
        const options: StrategySearchOptions = {
          limit: 25,
          project: "file-project",
          dateRange: { end: "2025-12-31" },
          orderBy: "date_desc",
        };

        strategy.findByFile("/src/index.ts", options);

        expect(mockSessionSearch.findByFile).toHaveBeenCalledWith("/src/index.ts", {
          limit: 25,
          project: "file-project",
          dateRange: { end: "2025-12-31" },
          orderBy: "date_desc",
        });
      });

      it("should pass platformSource to findByFile", () => {
        const options: StrategySearchOptions = {
          platformSource: "cursor",
        };

        strategy.findByFile("/src/index.ts", options);

        expect(mockSessionSearch.findByFile).toHaveBeenCalledWith(
          "/src/index.ts",
          expect.objectContaining({
            platformSource: "cursor",
          }),
        );
      });
    });
  });
});
