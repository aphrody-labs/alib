// Merged from 46 test files (advisor-pagination-bounds.test.ts, advisor-project-filter.test.ts, advisor-routes.test.ts, corpus-mode-types.test.ts, corpus-rebuild-guard.test.ts, corpus-routes-coercion.test.ts, corpus-routes-sse.test.ts, data-native-prompt-import.test.ts, data-native-prompts.test.ts, data-routes-coercion.test.ts, data-routes-import-array-fields.test.ts, data-routes-import-platform.test.ts, data-routes-import-provenance.test.ts, data-routes-import-session-identity.test.ts, data-routes-platform-scoping.test.ts, data-routes-processing-status.test.ts, data-routes-sessions-catalog.test.ts, data-routes-sessions-summary-title.test.ts, data-routes-tool-uses.test.ts, data-tied-feed-order.test.ts, dedup-resolve-route.test.ts, import-observation-dedup-index.test.ts, import-prompt-row-identities.test.ts, logs-effective-data-dir.test.ts, memory-routes.test.ts, native-prompt-init.test.ts, raw-tool-deep-search.test.ts, recent-context-adopted-projects.test.ts, route-id-validation.test.ts, search-by-file-projects.test.ts, search-date-bound-validation.test.ts, search-evidence-growth.test.ts, search-literal-comma-file.test.ts, session-routes-reopen-completed.test.ts, sessions-origin-guard.test.ts, settings-provider-endpoints-file-only.test.ts, settings-routes-claude-code-path.test.ts, settings-routes-secret-masking.test.ts, settings-routes-secrets.test.ts, settings-save-refreshes-context-settings.test.ts, sse-backpressure-http.test.ts, sse-bun-client-close.test.ts, sse-write-isolation.test.ts, tool-use-index-projection.test.ts, tool-use-project-case.test.ts, write-route-origin-guards.test.ts); each keeps its own describe block.
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  beforeEach,
  afterEach,
  mock,
  test,
  spyOn,
  setSystemTime,
} from "bun:test";
import express, { type Request, type Response } from "#/services/server/http.js";
import { type Server, createServer } from "node:http";
import { AdvisorRoutes } from "#/services/worker/http/routes/AdvisorRoutes.js";
import { LISTING_OFFSET_CAP_MESSAGE, MAX_LISTING_OFFSET } from "#/shared/listing-offset-cap.js";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { SessionStore } from "#/services/sqlite/SessionStore.js";
import { CorpusRoutes } from "#/services/worker/http/routes/CorpusRoutes.js";
import { EventEmitter, once } from "node:events";
import { AppError } from "#/services/server/ErrorHandler.js";
import { KnowledgeAgent } from "#/services/worker/knowledge/KnowledgeAgent.js";
import {
  _internals as claudeResolver,
  resetClaudeExecutableCache,
} from "#/shared/find-claude-executable.js";
import { logger } from "#/utils/logger.js";
import { SessionSearch } from "#/services/sqlite/SessionSearch.js";
import { PaginationHelper } from "#/services/worker/PaginationHelper.js";
import { DataRoutes } from "#/services/worker/http/routes/DataRoutes.js";
import { SearchRoutes } from "#/services/worker/http/routes/SearchRoutes.js";
import { SearchManager } from "#/services/worker/SearchManager.js";
import { FormattingService } from "#/services/worker/FormattingService.js";
import { TimelineService } from "#/services/worker/TimelineService.js";
import { type AddressInfo, connect, type Socket } from "node:net";
import * as processRegistry from "#/supervisor/process-registry.js";
import * as observerHealth from "#/shared/observer-health.js";
import { Database } from "bun:sqlite";
import { backfillProjectDedup, sweepProjectCandidates } from "#/services/sqlite/dedup-store.js";
import { DedupRoutes } from "#/services/worker/http/routes/DedupRoutes.js";
import { type DatabaseManager } from "#/services/worker/DatabaseManager.js";
import { createHash } from "node:crypto";
import { MemoryRoutes } from "#/services/worker/http/routes/MemoryRoutes.js";
import { SessionRoutes } from "#/services/worker/http/routes/SessionRoutes.js";
import { SessionManager } from "#/services/worker/SessionManager.js";
import { setIngestContext } from "#/services/worker/http/shared.js";
import { onContextInvalidation } from "#/shared/context-invalidation.js";
import { ModeManager } from "#/services/domain/ModeManager.js";
import {
  SettingsRoutes,
  isForeignLoopbackBrowserWrite,
} from "#/services/worker/http/routes/SettingsRoutes.js";
import { resolveOpenAICompatConfig } from "#/services/worker/OpenAICompatProvider.js";
import { resolveOpenRouterConfig } from "#/services/worker/OpenRouterProvider.js";
import { paths, USER_SETTINGS_PATH } from "#/shared/paths.js";
import { SettingsDefaultsManager } from "#/shared/SettingsDefaultsManager.js";
import { contextCacheKeys } from "#/shared/context-cache.js";
import { clearPortCache } from "#/shared/worker-utils.js";
import { SSEBroadcaster } from "#/services/worker/SSEBroadcaster.js";
import { LogsRoutes } from "#/services/worker/http/routes/LogsRoutes.js";
import { MemoryIngestRoutes } from "#/services/worker/http/routes/MemoryIngestRoutes.js";
import { WorkStateRoutes } from "#/services/worker/http/routes/WorkStateRoutes.js";

describe("advisor-pagination-bounds.test.ts", () => {
  // The advisor listing is served by the same worker router as the observation,

  // summary and prompt feeds, and it reads the same SQLite connection. Before

  // this bound, `?offset=` reached `LIMIT ? OFFSET ?` unbounded — one request

  // could ask SQLite to scan and discard an arbitrarily large row set.

  const calls: Array<{ offset: number; limit: number }> = [];

  const store = {
    getAdvisorCalls(offset: number, limit: number) {
      calls.push({ offset, limit });
      return { items: [], hasMore: true, offset, limit };
    },
  };

  const facade = { getSessionStore: () => store } as any;

  let server: Server;

  let endpoint: string;

  beforeAll(async () => {
    const app = express();
    new AdvisorRoutes(facade).setupRoutes(app);
    server = await new Promise<Server>((resolve) => {
      const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing owned listener");
    endpoint = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (server)
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  describe("advisor-calls listing offset bounds", () => {
    it("rejects an offset past the shared cap before reading SQLite", async () => {
      calls.length = 0;
      const response = await fetch(`${endpoint}/api/advisor-calls?offset=${MAX_LISTING_OFFSET + 1}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: LISTING_OFFSET_CAP_MESSAGE,
      });
      expect(calls).toHaveLength(0);
    });

    it("serves the cap itself and reports that paging stops there", async () => {
      calls.length = 0;
      const response = await fetch(`${endpoint}/api/advisor-calls?offset=${MAX_LISTING_OFFSET}&limit=5`);
      expect(response.status).toBe(200);
      expect(calls).toEqual([{ offset: MAX_LISTING_OFFSET, limit: 5 }]);
      expect(await response.json()).toMatchObject({
        offset: MAX_LISTING_OFFSET,
        limit: 5,
        hasMore: false,
        offsetCapReached: true,
        maxOffset: MAX_LISTING_OFFSET,
      });
    });

    it("keeps the existing limit clamping", async () => {
      calls.length = 0;
      await fetch(`${endpoint}/api/advisor-calls?limit=1000`);
      await fetch(`${endpoint}/api/advisor-calls?limit=-1`);
      expect(calls).toEqual([
        { offset: 0, limit: 100 },
        { offset: 0, limit: 1 },
      ]);
    });

    it("normalizes an unrepresentable offset instead of binding it", async () => {
      calls.length = 0;
      const response = await fetch(`${endpoint}/api/advisor-calls?offset=${"9".repeat(400)}`);
      expect(response.status).toBe(200);
      expect(calls).toEqual([{ offset: 0, limit: 20 }]);
    });
  });
});

describe("advisor-project-filter.test.ts", () => {
  const fixture = String.raw`
  import express from './src/services/server/http.ts';
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { AdvisorRoutes } from './src/services/worker/http/routes/AdvisorRoutes.ts';
  const database = process.env.FIXTURE_DATABASE;
  let store = new SessionStore(database);
  const seed = (id, project, time, platform = 'claude') => {
    const session = store.createSDKSession(id, project, 'Owned advisor question', undefined, platform);
    return store.recordAdvisorCall({
      sessionDbId: session, contentSessionId: id, project, platformSource: platform,
      toolUseId: 'tool-' + id, advice: 'Advice for ' + id, occurredAtEpoch: time,
    }).id;
  };
  seed('older', 'Team_%/Service', 1000);
  seed('middle', 'TEAM_%/SERVICE', 2000);
  seed('newer', 'team_%/service', 3000);
  seed('different', 'team_AX/service', 4000);
  seed('other-platform', 'TEAM_%/SERVICE', 5000, 'codex');
  seed('accent-upper', 'Équipe', 6000);
  seed('accent-lower', 'équipe', 7000);
  const before = store.db.query('SELECT id, project, advice FROM advisor_calls ORDER BY id').all();
  // The existing v58 schema already has the binary project index. Reopen it
  // without the new companion index to exercise the normal upgrade path.
  store.db.run('DROP INDEX IF EXISTS idx_advisor_calls_project_nocase');
  store.close();
  store = new SessionStore(database);
  const app = express();
  new AdvisorRoutes({ getSessionStore: () => store }).setupRoutes(app);
  let server;
  try {
    await new Promise((resolve, reject) => {
      server = app.listen(0, '127.0.0.1', resolve);
      server.once('error', reject);
    });
    const url = 'http://127.0.0.1:' + server.address().port + '/api/advisor-calls';
    const get = async parameters => {
      const response = await fetch(url + '?' + new URLSearchParams(parameters));
      if (response.status !== 200) throw new Error('Advisor list returned ' + response.status + ': ' + await response.text());
      return response.json();
    };
    const scope = { project: 'team_%/service', platformSource: 'claude' };
    const result = {
      full: await get({ ...scope, limit: '100' }),
      first: await get({ ...scope, offset: '0', limit: '2' }),
      second: await get({ ...scope, offset: '2', limit: '2' }),
      beyond: await get({ ...scope, offset: '3', limit: '2' }),
      direct: store.getAdvisorCalls(0, 100, 'team_%/service', 'claude'),
      different: await get({ project: 'team_AX/service' }),
      platform: await get({ project: 'TEAM_%/SERVICE', platformSource: 'codex' }),
      accentUpper: await get({ project: 'Équipe' }),
      accentLower: await get({ project: 'équipe' }),
      all: await get({ limit: '100' }),
      unchanged: JSON.stringify(before) === JSON.stringify(store.db.query('SELECT id, project, advice FROM advisor_calls ORDER BY id').all()),
    };
    console.log(JSON.stringify(result));
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    store.close();
  }
`;

  let result: any;

  beforeAll(() => {
    const directory = mkdtempSync(join(tmpdir(), "owned-advisor-project-"));
    try {
      const child = Bun.spawnSync([process.execPath, "-e", fixture], {
        cwd: join(import.meta.dir, "../../../.."),
        env: {
          ...process.env,
          FIXTURE_DATABASE: join(directory, "history.db"),
          CLAUDE_MEM_DATA_DIR: join(directory, "data"),
          CLAUDE_CONFIG_DIR: join(directory, "config"),
          CLAUDE_MEM_RUNTIME: "worker",
          CLAUDE_MEM_TELEMETRY_ENABLED: "false",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20_000,
      });
      if (child.exitCode !== 0) throw new Error(new TextDecoder().decode(child.stderr));
      result = JSON.parse(new TextDecoder().decode(child.stdout).trim().split("\n").at(-1)!);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  const names = (page: any): string[] => page.items.map((row: any) => row.content_session_id);

  describe("advisor project filtering through HTTP and SQLite", () => {
    it("lists calls across ASCII project spellings after reopening existing storage", () => {
      expect(names(result.full)).toEqual(["newer", "middle", "older"]);
      expect(names(result.direct)).toEqual(names(result.full));
      expect(result.full.items.map((row: any) => row.project)).toEqual([
        "team_%/service",
        "TEAM_%/SERVICE",
        "Team_%/Service",
      ]);
      expect(result.unchanged).toBe(true);
    });

    it("paginates and computes hasMore after matching all project spellings", () => {
      expect(names(result.first)).toEqual(["newer", "middle"]);
      expect(result.first).toMatchObject({ offset: 0, limit: 2, hasMore: true });
      expect(names(result.second)).toEqual(["older"]);
      expect(result.second).toMatchObject({
        offset: 2,
        limit: 2,
        hasMore: false,
      });
      expect(names(result.beyond)).toEqual([]);
      expect(result.beyond.hasMore).toBe(false);
    });

    it("keeps project wildcards literal and retains platform isolation", () => {
      expect(names(result.different)).toEqual(["different"]);
      expect(names(result.platform)).toEqual(["other-platform"]);
      expect(result.full.items.every((row: any) => row.platform_source === "claude")).toBe(true);
    });

    it("uses SQLite NOCASE semantics without folding distinct non-ASCII names", () => {
      expect(names(result.accentUpper)).toEqual(["accent-upper"]);
      expect(names(result.accentLower)).toEqual(["accent-lower"]);
      expect(result.all.items).toHaveLength(7);
      expect(result.all.hasMore).toBe(false);
    });
  });
});

describe("advisor-routes.test.ts", () => {
  // POST /api/advisor-calls, driven through the route's own validation

  // middleware and handler against an in-memory store.

  function capturePostChain(routes: AdvisorRoutes, targetPath: string): (req: Request, res: Response) => void {
    let middleware: ((req: Request, res: Response, next: () => void) => void) | undefined;
    let handler: ((req: Request, res: Response) => void) | undefined;
    const app = {
      get: mock(() => {}),
      post: mock((path: string, ...rest: any[]) => {
        if (path !== targetPath) return;
        middleware = rest[0];
        handler = rest[1];
      }),
    };
    routes.setupRoutes(app as any);
    if (!handler || !middleware) throw new Error(`Handler not registered for ${targetPath}`);

    return (req: Request, res: Response): void => {
      let nextCalled = false;
      middleware!(req, res, () => {
        nextCalled = true;
      });
      if (nextCalled) handler!(req, res);
    };
  }

  describe("POST /api/advisor-calls", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    function ingest(body: Record<string, unknown>): Record<string, unknown> {
      const routes = new AdvisorRoutes({ getSessionStore: () => store } as any);
      const handler = capturePostChain(routes, "/api/advisor-calls");
      const json = mock((payload: unknown) => payload);
      const status = mock(() => ({ json }));
      handler({ path: "/api/advisor-calls", query: {}, body } as any, { json, status } as any);
      return json.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    }

    function call(overrides: Record<string, unknown> = {}) {
      return {
        toolUseId: "srvtoolu_route_1",
        advice: "Check the retry budget before blaming the network.",
        advisorModel: "claude-fable-5",
        occurredAtEpoch: 1_000,
        lastUserMessage: "why does the sync stall?",
        transcriptByteOffset: 2_048,
        ...overrides,
      };
    }

    const session = {
      contentSessionId: "advisor-route-session",
      platformSource: "claude",
      cwd: "/work/advisor-route-project",
      transcriptPath: "/work/.claude/transcript.jsonl",
    };

    it("stores the call with its byte offset and the private parts of advice and prompt removed", () => {
      const result = ingest({
        ...session,
        calls: [
          call({
            advice: "Rotate the key <private>sk-live-123</private>before retrying.",
            lastUserMessage: "my key is <private>sk-live-123</private>, why 401?",
          }),
        ],
      });

      expect(result).toMatchObject({
        status: "stored",
        stored: 1,
        duplicates: 0,
        privateOnly: 0,
      });
      const row = store.getAdvisorCalls(0, 10).items[0];
      expect(row.advice).not.toContain("sk-live-123");
      expect(row.advice).toContain("Rotate the key");
      expect(row.last_user_message).not.toContain("sk-live-123");
      expect(row.transcript_byte_offset).toBe(2_048);
      expect(row.project).toBe("advisor-route-project");
    });

    it("drops advice that was entirely private instead of storing an empty row", () => {
      const result = ingest({
        ...session,
        calls: [call({ advice: "<private>all of it</private>" })],
      });

      expect(result).toMatchObject({ stored: 0, privateOnly: 1 });
      expect(store.getAdvisorCalls(0, 10).items).toHaveLength(0);
    });

    it("drops untagged advice when the originating prompt was entirely private", () => {
      const result = ingest({
        ...session,
        calls: [
          call({
            lastUserMessage: "<private>why does confidential-project stall?</private>",
            advice: "The confidential-project lease expires before its sync finishes.",
          }),
        ],
      });

      expect(result).toMatchObject({ stored: 0, privateOnly: 1 });
      expect(store.getAdvisorCalls(0, 10).items).toHaveLength(0);
    });

    it("filters each originating turn without discarding public or media-only calls in a batch", () => {
      const result = ingest({
        ...session,
        calls: [
          call({
            toolUseId: "private",
            lastUserMessage: "<private>secret question</private>",
          }),
          call({
            toolUseId: "public",
            lastUserMessage: "public question <private>secret detail</private>",
          }),
          call({ toolUseId: "media", lastUserMessage: null }),
        ],
      });

      expect(result).toMatchObject({ stored: 2, privateOnly: 1 });
      const rows = store.getAdvisorCalls(0, 10).items;
      expect(rows.map((row) => row.tool_use_id).sort()).toEqual(["media", "public"]);
      expect(rows.find((row) => row.tool_use_id === "public")?.last_user_message).toBe("public question");
      expect(rows.find((row) => row.tool_use_id === "media")?.last_user_message).toBeNull();
    });

    it("treats a replayed tool_use_id as a duplicate", () => {
      ingest({ ...session, calls: [call()] });
      const replay = ingest({
        ...session,
        calls: [call({ advice: "replayed" })],
      });

      expect(replay).toMatchObject({ stored: 0, duplicates: 1 });
      expect(store.getAdvisorCalls(0, 10).items.map((row) => row.advice)).toEqual([
        "Check the retry budget before blaming the network.",
      ]);
    });
  });
});

describe("corpus-mode-types.test.ts", () => {
  const fixture = String.raw`
  import express from './src/services/server/http.ts';
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { SessionSearch } from './src/services/sqlite/SessionSearch.ts';
  import { SearchOrchestrator } from './src/services/worker/search/SearchOrchestrator.ts';
  import { CorpusBuilder } from './src/services/worker/knowledge/CorpusBuilder.ts';
  import { CorpusStore } from './src/services/worker/knowledge/CorpusStore.ts';
  import { CorpusRoutes } from './src/services/worker/http/routes/CorpusRoutes.ts';
  const store = new SessionStore(':memory:');
  for (const project of ['investigation', 'other']) {
    const sid = store.createSDKSession(project, project, 'Collect evidence.');
    store.ensureMemorySessionIdRegistered(sid, 'memory-' + project);
    for (const type of ['evidence', 'timeline-event', 'correction', 'bugfix']) {
      store.storeObservation('memory-' + project, project, { type, title: project + ' ' + type,
        subtitle: null, narrative: type, facts: [], concepts: [], files_read: [], files_modified: [] }, 1);
    }
  }
  const corpora = new CorpusStore();
  const builder = new CorpusBuilder(store, new SearchOrchestrator(new SessionSearch(store.db), store, null), corpora);
  const app = express(); app.use(express.json());
  new CorpusRoutes(corpora, builder, {}).setupRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.on('listening', resolve));
  try {
    const result = {};
    for (const [name, types] of [
      ['bundled-email', ['evidence', 'timeline-event']],
      ['custom-mode', 'correction'],
      ['json-encoded', '["evidence","correction"]'],
      ['coding-control', ['bugfix']],
    ]) {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/corpus', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({name, project:'investigation', types}),
      });
      const body = await response.json();
      const saved = corpora.read(name);
      result[name] = {status:response.status, filter:body.filter,
        types:saved?.observations.map(row => row.type).sort(), projects:saved?.observations.map(row => row.project)};
    }
    console.log(JSON.stringify(result));
  } finally { await new Promise(resolve => server.close(resolve)); store.close(); }
`;

  let results: Record<string, any>;

  beforeAll(() => {
    const directory = mkdtempSync(join(tmpdir(), "corpus-mode-types-"));
    try {
      const run = Bun.spawnSync([process.execPath, "-e", fixture], {
        cwd: join(import.meta.dir, "../../../.."),
        env: {
          ...process.env,
          CLAUDE_MEM_DATA_DIR: join(directory, "data"),
          CLAUDE_CONFIG_DIR: join(directory, "config"),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
      results = JSON.parse(new TextDecoder().decode(run.stdout).trim().split("\n").at(-1)!);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each([
    ["bundled-email", ["evidence", "timeline-event"]],
    ["custom-mode", ["correction"]],
    ["json-encoded", ["evidence", "correction"]],
    ["coding-control", ["bugfix"]],
  ] as const)("builds a scoped corpus through HTTP for %s observation types", (name, types) => {
    expect(results[name].status).toBe(200);
    expect(results[name].filter).toEqual({
      project: "investigation",
      types: [...types],
    });
    expect(results[name].types).toEqual([...types].sort());
    expect(results[name].projects).toEqual(types.map(() => "investigation"));
  });
});

describe("corpus-rebuild-guard.test.ts", () => {
  function createCorpus(name: string, observationCount: number, filter: any = {}) {
    return {
      version: 1 as const,
      name,
      description: "A corpus",
      created_at: "2026-04-14T00:00:00.000Z",
      updated_at: "2026-04-14T00:00:00.000Z",
      filter,
      stats: {
        observation_count: observationCount,
        token_estimate: 0,
        date_range: { earliest: "", latest: "" },
        type_breakdown: {},
      },
      system_prompt: "",
      session_id: null,
      observations: [],
    };
  }

  function createMockReqRes(name: string, body: any) {
    const jsonSpy = mock(() => {});
    const statusSpy = mock(() => ({ json: jsonSpy }));
    return {
      req: {
        body,
        params: { name },
        path: `/api/corpus/${name}/rebuild`,
        query: {},
        headers: {},
        socket: { on: mock(() => {}), off: mock(() => {}) },
      } as unknown as Request,
      res: {
        json: jsonSpy,
        status: statusSpy,
        headersSent: false,
        on: mock(() => {}),
        off: mock(() => {}),
        end: mock(() => {}),
      } as unknown as Response,
      jsonSpy,
      statusSpy,
    };
  }

  function captureRebuildHandler(routes: CorpusRoutes): (req: Request, res: Response) => void {
    let handler: ((req: Request, res: Response) => void) | undefined;
    const mockApp: any = {
      get: mock(() => {}),
      delete: mock(() => {}),
      post: mock((path: string, ...rest: any[]) => {
        if (path === "/api/corpus/:name/rebuild") handler = rest[rest.length - 1];
      }),
    };
    routes.setupRoutes(mockApp);
    if (!handler) throw new Error("rebuild handler not registered");
    return handler;
  }

  async function flushPromises(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }

  describe("rebuild_corpus shrink guard", () => {
    let read: ReturnType<typeof mock>;
    let write: ReturnType<typeof mock>;
    let build: ReturnType<typeof mock>;

    function setup(existing: any, rebuilt: any) {
      read = mock(() => existing);
      write = mock(() => undefined);
      build = mock(() => Promise.resolve(rebuilt));
      const routes = new CorpusRoutes(
        { read, write, list: mock(() => []), delete: mock(() => false) } as any,
        { build } as any,
        {} as any,
      );
      return captureRebuildHandler(routes);
    }

    it("builds without writing, then keeps the previous corpus untouched and returns 409 on a destructive shrink", async () => {
      const existing = createCorpus("big", 74, { date_start: "2024-01-01" });
      const handler = setup(existing, createCorpus("big", 11));
      const { req, res, statusSpy, jsonSpy } = createMockReqRes("big", {});

      handler(req, res);
      await flushPromises();

      expect(build).toHaveBeenCalledWith("big", existing.description, existing.filter, { writeFile: false });
      expect(statusSpy).toHaveBeenCalledWith(409);
      expect(write).not.toHaveBeenCalled();
      expect(jsonSpy.mock.calls[0][0]).toMatchObject({
        previous_count: 74,
        rebuilt_count: 11,
      });
    });

    it.each<[number, number, boolean, boolean]>([
      [74, 37, false, true],
      [74, 11, true, false],
      [74, 70, false, false],
      [3, 0, false, false],
    ])(
      "rebuilds %i observations to %i with force=%s and blocked=%s",
      async (previousCount, rebuiltCount, force, blocked) => {
        const name = previousCount === 3 ? "tiny" : "big";
        const rebuilt = createCorpus(name, rebuiltCount);
        const handler = setup(createCorpus(name, previousCount), rebuilt);
        const { req, res, statusSpy } = createMockReqRes(name, force ? { force: true } : {});

        handler(req, res);
        await flushPromises();

        if (blocked) {
          expect(statusSpy).toHaveBeenCalledWith(409);
          expect(write).not.toHaveBeenCalled();
        } else {
          expect(statusSpy).not.toHaveBeenCalled();
          expect(write).toHaveBeenCalledWith(rebuilt);
        }
      },
    );
  });
});

describe("corpus-routes-coercion.test.ts", () => {
  function createMockReqRes(body: any): {
    req: Partial<Request>;
    res: Partial<Response>;
    jsonSpy: ReturnType<typeof mock>;
    statusSpy: ReturnType<typeof mock>;
  } {
    const jsonSpy = mock(() => {});
    const statusSpy = mock(() => ({ json: jsonSpy }));
    return {
      req: {
        body,
        path: "/api/corpus",
        params: {},
        query: {},
        headers: {},
        socket: { on: mock(() => {}), off: mock(() => {}) },
      } as unknown as Partial<Request>,
      res: {
        json: jsonSpy,
        status: statusSpy,
        headersSent: false,
        on: mock(() => {}),
        off: mock(() => {}),
        end: mock(() => {}),
      } as unknown as Partial<Response>,
      jsonSpy,
      statusSpy,
    };
  }

  function createCorpus(name: string, filter: any) {
    return {
      version: 1 as const,
      name,
      description: "",
      created_at: "2026-04-14T00:00:00.000Z",
      updated_at: "2026-04-14T00:00:00.000Z",
      filter,
      stats: {
        observation_count: 0,
        token_estimate: 0,
        date_range: { earliest: "", latest: "" },
        type_breakdown: {},
      },
      system_prompt: "",
      session_id: null,
      observations: [],
    };
  }

  async function flushPromises(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }

  function captureChain(mockApp: any, targetPath: string): (req: Request, res: Response) => void {
    let middleware: ((req: Request, res: Response, next: () => void) => void) | undefined;
    let handler: (req: Request, res: Response) => void;
    mockApp.post = mock((path: string, ...rest: any[]) => {
      if (path !== targetPath) return;
      if (rest.length === 1) {
        handler = rest[0];
      } else {
        middleware = rest[0];
        handler = rest[1];
      }
    });
    return (req: Request, res: Response): void => {
      if (!middleware) {
        handler(req, res);
        return;
      }
      let nextCalled = false;
      middleware(req, res, () => {
        nextCalled = true;
      });
      if (nextCalled) handler(req, res);
    };
  }

  describe("CorpusRoutes Type Coercion", () => {
    let handler: (req: Request, res: Response) => void;
    let mockBuild: ReturnType<typeof mock>;

    beforeEach(() => {
      mockBuild = mock((name: string, description: string, filter: any) => Promise.resolve(createCorpus(name, filter)));

      const routes = new CorpusRoutes(
        {
          list: mock(() => []),
          read: mock(() => null),
          delete: mock(() => false),
        } as any,
        { build: mockBuild } as any,
        {} as any,
      );

      const mockApp: any = {
        get: mock(() => {}),
        delete: mock(() => {}),
      };
      handler = captureChain(mockApp, "/api/corpus");
      routes.setupRoutes(mockApp as any);
    });

    it.each<[Record<string, unknown>, Record<string, unknown>]>([
      [
        {
          name: "native",
          types: ["decision", "bugfix"],
          concepts: ["hooks"],
          files: ["src/a.ts"],
          limit: 10,
        },
        {
          types: ["decision", "bugfix"],
          concepts: ["hooks"],
          files: ["src/a.ts"],
          limit: 10,
        },
      ],
      [
        {
          name: "json-strings",
          types: '["decision","bugfix"]',
          concepts: '["hooks","agent"]',
          files: '["src/a.ts","src/b.ts"]',
          limit: "25",
        },
        {
          types: ["decision", "bugfix"],
          concepts: ["hooks", "agent"],
          files: ["src/a.ts", "src/b.ts"],
          limit: 25,
        },
      ],
      [
        { name: "camel-dates", dateStart: "2025-01-01", dateEnd: "2025-03-01" },
        { date_start: "2025-01-01", date_end: "2025-03-01" },
      ],
      [
        { name: "snake-dates", date_start: "2025-01-01", date_end: "2025-03-01" },
        { date_start: "2025-01-01", date_end: "2025-03-01" },
      ],
      [
        {
          name: "comma-strings",
          types: "decision, bugfix",
          concepts: "hooks, agent",
          files: "src/a.ts, src/b.ts",
        },
        {
          types: ["decision", "bugfix"],
          concepts: ["hooks", "agent"],
          files: ["src/a.ts", "src/b.ts"],
        },
      ],
    ])("coerces the filter in %j", async (body, expectedFilter) => {
      const { req, res, jsonSpy } = createMockReqRes(body);
      handler(req as Request, res as Response);
      await flushPromises();

      expect(mockBuild).toHaveBeenCalledWith(body.name, "", expectedFilter);
      expect(jsonSpy).toHaveBeenCalled();
    });

    it.each([
      { name: "bad-array", concepts: ["hooks", 42] },
      { name: "bad-type", types: ["decision", 42] },
      { name: "empty-type", types: [""] },
      { name: "bad-limit", limit: "many" },
      { name: "bad name/with spaces" },
      { name: "  bad  " },
    ])("rejects %j before calling CorpusBuilder", async (body) => {
      const { req, res, statusSpy } = createMockReqRes(body);
      handler(req as Request, res as Response);
      await flushPromises();

      expect(statusSpy).toHaveBeenCalledWith(400);
      expect(mockBuild).not.toHaveBeenCalled();
    });

    it.each([
      ["dateStart", "not-a-date"],
      ["date_start", "not-a-date"],
      ["dateEnd", "2025-13-45"],
      ["date_end", "yesterday-ish"],
    ])("rejects an unparseable %s with 400 INVALID_DATE before calling CorpusBuilder", async (key, value) => {
      const { req, res, statusSpy, jsonSpy } = createMockReqRes({
        name: "bad-date",
        [key]: value,
      });

      handler(req as Request, res as Response);
      await flushPromises();

      expect(statusSpy).toHaveBeenCalledWith(400);
      expect(jsonSpy).toHaveBeenCalledWith(expect.objectContaining({ code: "INVALID_DATE" }));
      expect(mockBuild).not.toHaveBeenCalled();
    });
  });
});

describe("corpus-routes-sse.test.ts", () => {
  const HEARTBEAT_INTERVAL_MS = 20;

  function createCorpus(name: string) {
    return {
      version: 1 as const,
      name,
      description: "A corpus",
      created_at: "2026-04-14T00:00:00.000Z",
      updated_at: "2026-04-14T00:00:00.000Z",
      filter: {},
      stats: {
        observation_count: 3,
        token_estimate: 0,
        date_range: { earliest: "", latest: "" },
        type_breakdown: {},
      },
      system_prompt: "",
      session_id: "sess-old" as string | null,
      observations: [],
    };
  }

  /** Minimal Express-like response: records status, headers, writes, json and end; emits 'close'. */

  class FakeResponse extends EventEmitter {
    statusCode = 200;
    headers: Record<string, string> = {};
    writes: string[] = [];
    jsonBodies: unknown[] = [];
    ended = false;
    headersSent = false;
    status(code: number) {
      this.statusCode = code;
      return this;
    }
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
    }
    write(chunk: string) {
      this.headersSent = true;
      this.writes.push(chunk);
      return true;
    }
    json(body: unknown) {
      this.headersSent = true;
      this.jsonBodies.push(body);
      this.ended = true;
      return this;
    }
    end() {
      this.headersSent = true;
      this.ended = true;
      return this;
    }
    pings(): number {
      return this.writes.filter((w) => w === ": ping\n\n").length;
    }
    terminalEvents(): Array<{ event: string; data: any }> {
      return this.writes
        .filter((w) => w.startsWith("event: "))
        .map((w) => {
          const [eventLine, dataLine] = w.split("\n");
          return {
            event: eventLine.slice("event: ".length),
            data: JSON.parse(dataLine.slice("data: ".length)),
          };
        });
    }
  }

  function createRequest(name: string, accept: string | undefined, body: any = {}) {
    const socket = new EventEmitter();
    const req = {
      body,
      params: { name },
      path: `/api/corpus/${name}/prime`,
      query: {},
      headers: accept ? { accept } : {},
      socket,
    } as unknown as Request;
    return { req, socket };
  }

  function captureHandler(
    routes: CorpusRoutes,
    targetPath: string,
    method: "post" | "delete" = "post",
  ): (req: Request, res: Response) => void {
    let handler: ((req: Request, res: Response) => void) | undefined;
    const capture = (registeredMethod: "post" | "delete") =>
      mock((path: string, ...rest: any[]) => {
        if (registeredMethod === method && path === targetPath) handler = rest[rest.length - 1];
      });
    const mockApp: any = {
      get: mock(() => {}),
      delete: capture("delete"),
      post: capture("post"),
    };
    routes.setupRoutes(mockApp);
    if (!handler) throw new Error(`${targetPath} not registered`);
    return handler;
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
    const startedAt = Date.now();
    while (!condition()) {
      if (Date.now() - startedAt > timeoutMs) throw new Error("waitFor timed out");
      await sleep(5);
    }
  }

  /** A prime that resolves after `durationMs`, or rejects as soon as its abortController fires. */

  function createAbortablePrime(durationMs: number) {
    const seen: { abortController?: AbortController } = {};
    const prime = mock((corpus: any, callOptions: { abortController?: AbortController }) => {
      seen.abortController = callOptions.abortController;
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => resolve("sess-new"), durationMs);
        callOptions.abortController?.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error("Claude Code process aborted by user"));
          },
          { once: true },
        );
      });
    });
    return { prime, seen };
  }

  function createRoutes(knowledgeAgent: any, corpus: any = createCorpus("alpha")) {
    return new CorpusRoutes(
      {
        read: mock(() => corpus),
        write: mock(() => {}),
        list: mock(() => [{ name: "alpha" }]),
        delete: mock(() => false),
      } as any,
      { build: mock(() => Promise.resolve(corpus)) } as any,
      knowledgeAgent,
      { sseHeartbeatIntervalMs: HEARTBEAT_INTERVAL_MS },
    );
  }

  describe("CorpusRoutes SSE mode (Accept: text/event-stream)", () => {
    it("opens the stream at once, pings while priming, then sends one result event with the JSON-mode body", async () => {
      const { prime } = createAbortablePrime(HEARTBEAT_INTERVAL_MS * 6);
      const handler = captureHandler(createRoutes({ prime }), "/api/corpus/:name/prime");
      const { req } = createRequest("alpha", "text/event-stream");
      const res = new FakeResponse();

      handler(req, res as unknown as Response);

      expect(res.headers["content-type"]).toBe("text/event-stream");
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(res.headers["connection"]).toBe("keep-alive");
      expect(res.pings()).toBe(1); // immediate ping flushes headers

      await waitFor(() => res.ended);

      expect(res.pings()).toBeGreaterThanOrEqual(3);
      expect(res.terminalEvents()).toEqual([{ event: "result", data: { session_id: "sess-new", name: "alpha" } }]);
      expect(res.writes[res.writes.length - 1].startsWith("event: result")).toBe(true);
      expect(res.jsonBodies).toEqual([]);

      // No heartbeat after the terminal event.
      const writesAtEnd = res.writes.length;
      await sleep(HEARTBEAT_INTERVAL_MS * 3);
      expect(res.writes.length).toBe(writesAtEnd);
    });

    it("turns a thrown error into a terminal error event carrying the HTTP status", async () => {
      const prime = mock(() => Promise.reject(new Error("Claude Code process exited with code 1")));
      const handler = captureHandler(createRoutes({ prime }), "/api/corpus/:name/prime");
      const { req } = createRequest("alpha", "text/event-stream");
      const res = new FakeResponse();

      handler(req, res as unknown as Response);
      await waitFor(() => res.ended);

      expect(res.terminalEvents()).toEqual([
        {
          event: "error",
          data: { error: "Claude Code process exited with code 1", status: 500 },
        },
      ]);
    });

    it("sends the 404 body as a terminal error event with status 404", async () => {
      const routes = new CorpusRoutes(
        {
          read: mock(() => null),
          write: mock(() => {}),
          list: mock(() => [{ name: "beta" }]),
          delete: mock(() => false),
        } as any,
        {} as any,
        { prime: mock(() => Promise.resolve("never")) } as any,
        { sseHeartbeatIntervalMs: HEARTBEAT_INTERVAL_MS },
      );
      const handler = captureHandler(routes, "/api/corpus/:name/prime");
      const { req } = createRequest("missing", "text/event-stream");
      const res = new FakeResponse();

      handler(req, res as unknown as Response);
      await waitFor(() => res.ended);

      expect(res.terminalEvents()).toEqual([
        {
          event: "error",
          data: {
            error: 'Corpus "missing" not found',
            fix: "Check the corpus name or build a new one",
            available: ["beta"],
            status: 404,
          },
        },
      ]);
    });

    it("aborts the Agent SDK work when the client socket closes (Bun fires only the socket close)", async () => {
      const { prime, seen } = createAbortablePrime(60_000);
      const handler = captureHandler(createRoutes({ prime }), "/api/corpus/:name/prime");
      const { req, socket } = createRequest("alpha", "text/event-stream");
      const res = new FakeResponse();

      handler(req, res as unknown as Response);
      await waitFor(() => res.pings() >= 2);
      expect(seen.abortController?.signal.aborted).toBe(false);

      socket.emit("close");
      await waitFor(() => res.ended);

      expect(seen.abortController?.signal.aborted).toBe(true);
      expect(res.terminalEvents()).toEqual([]);
      const writesAtEnd = res.writes.length;
      await sleep(HEARTBEAT_INTERVAL_MS * 3);
      expect(res.writes.length).toBe(writesAtEnd);
    });

    it("aborts the query when the response closes before it settles", async () => {
      const seen: { abortController?: AbortController } = {};
      const query = mock((corpus: any, question: string, callOptions: { abortController?: AbortController }) => {
        seen.abortController = callOptions.abortController;
        return new Promise((_, reject) => {
          callOptions.abortController?.signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      });
      const handler = captureHandler(createRoutes({ query }), "/api/corpus/:name/query");
      const { req } = createRequest("alpha", "text/event-stream", {
        question: "why?",
      });
      const res = new FakeResponse();

      handler(req, res as unknown as Response);
      await waitFor(() => seen.abortController !== undefined);
      res.emit("close");
      await waitFor(() => res.ended);

      expect(query.mock.calls[0][1]).toBe("why?");
      expect(seen.abortController?.signal.aborted).toBe(true);
      expect(res.terminalEvents()).toEqual([]);
    });

    it("does not abort when the connection closes after the work settled", async () => {
      const { prime, seen } = createAbortablePrime(1);
      const handler = captureHandler(createRoutes({ prime }), "/api/corpus/:name/prime");
      const { req, socket } = createRequest("alpha", "text/event-stream");
      const res = new FakeResponse();

      handler(req, res as unknown as Response);
      await waitFor(() => res.ended);
      res.emit("close");
      socket.emit("close");

      expect(seen.abortController?.signal.aborted).toBe(false);
      expect(socket.listenerCount("close")).toBe(0);
      expect(res.listenerCount("close")).toBe(0);
    });
  });

  describe("CorpusRoutes JSON mode (no event-stream Accept)", () => {
    it("keeps the single JSON response for prime", async () => {
      const { prime } = createAbortablePrime(5);
      const handler = captureHandler(createRoutes({ prime }), "/api/corpus/:name/prime");
      const { req } = createRequest("alpha", "application/json");
      const res = new FakeResponse();

      handler(req, res as unknown as Response);
      await waitFor(() => res.ended);

      expect(res.writes).toEqual([]);
      expect(res.headers).toEqual({});
      expect(res.statusCode).toBe(200);
      expect(res.jsonBodies).toEqual([{ session_id: "sess-new", name: "alpha" }]);
    });

    it("keeps the 500 JSON error body for a thrown error", async () => {
      const prime = mock(() => Promise.reject(new Error("boom")));
      const handler = captureHandler(createRoutes({ prime }), "/api/corpus/:name/prime");
      const { req } = createRequest("alpha", undefined);
      const res = new FakeResponse();

      handler(req, res as unknown as Response);
      await waitFor(() => res.ended);

      expect(res.statusCode).toBe(500);
      expect(res.jsonBodies).toEqual([{ error: "boom" }]);
    });

    it("still aborts the work when a JSON client disconnects", async () => {
      const { prime, seen } = createAbortablePrime(60_000);
      const handler = captureHandler(createRoutes({ prime }), "/api/corpus/:name/prime");
      const { req, socket } = createRequest("alpha", undefined);
      const res = new FakeResponse();

      handler(req, res as unknown as Response);
      await waitFor(() => seen.abortController !== undefined);
      socket.emit("close");
      await waitFor(() => res.ended);

      expect(seen.abortController?.signal.aborted).toBe(true);
      expect(res.jsonBodies).toEqual([]);
    });
  });

  describe("CorpusRoutes query on a corpus that was never primed", () => {
    let errorSink: ReturnType<typeof mock>;
    let warnSpy: ReturnType<typeof spyOn>;

    beforeEach(() => {
      errorSink = mock(() => {});
      logger.setErrorSink(errorSink);
      warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
      logger.setErrorSink(null);
      warnSpy.mockRestore();
    });

    function unprimedQueryHandler() {
      const routes = createRoutes(new KnowledgeAgent({} as any), {
        ...createCorpus("alpha"),
        session_id: null,
      });
      return captureHandler(routes, "/api/corpus/:name/query");
    }

    it("answers 409 CORPUS_NOT_PRIMED in JSON mode and sends nothing to the error sink", async () => {
      const { req } = createRequest("alpha", undefined, { question: "why?" });
      const res = new FakeResponse();

      unprimedQueryHandler()(req, res as unknown as Response);
      await waitFor(() => res.ended);

      expect(res.statusCode).toBe(409);
      expect(res.jsonBodies).toEqual([
        {
          error: 'Corpus "alpha" has no session — call prime first',
          code: "CORPUS_NOT_PRIMED",
        },
      ]);
      expect(errorSink).not.toHaveBeenCalled();
    });

    it("sends a 409 error event in SSE mode and nothing to the error sink", async () => {
      const { req } = createRequest("alpha", "text/event-stream", {
        question: "why?",
      });
      const res = new FakeResponse();

      unprimedQueryHandler()(req, res as unknown as Response);
      await waitFor(() => res.ended);

      expect(res.terminalEvents()).toEqual([
        {
          event: "error",
          data: {
            error: 'Corpus "alpha" has no session — call prime first',
            code: "CORPUS_NOT_PRIMED",
            status: 409,
          },
        },
      ]);
      expect(errorSink).not.toHaveBeenCalled();
    });
  });

  describe("CorpusRoutes when every Claude CLI is too old", () => {
    const originalResolver = { ...claudeResolver };
    let errorSink: ReturnType<typeof mock>;
    let warnSpy: ReturnType<typeof spyOn>;

    beforeEach(() => {
      resetClaudeExecutableCache();
      Object.assign(claudeResolver, {
        platform: () => "linux",
        loadSettings: () => ({}),
        exec: async () => ({ stdout: "/old/claude\n", stderr: "" }),
        existsSync: () => false,
        realpathSync: (path: string) => path,
        execFile: async (_file: string, args: string[]) => {
          if (args.includes("dontAsk")) {
            throw Object.assign(new Error("Command failed"), {
              code: 1,
              stderr: "error: argument 'dontAsk' is invalid",
            });
          }
          return { stdout: "1.0.0 (Claude Code)", stderr: "" };
        },
      });
      errorSink = mock(() => {});
      logger.setErrorSink(errorSink);
      warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
      Object.assign(claudeResolver, originalResolver);
      resetClaudeExecutableCache();
      logger.setErrorSink(null);
      warnSpy.mockRestore();
    });

    function handlerFor(path: string) {
      return captureHandler(createRoutes(new KnowledgeAgent({} as any)), path);
    }

    it("answers prime with 424 CLAUDE_CLI_SETUP_REQUIRED in JSON mode and sends nothing to the error sink", async () => {
      const { req } = createRequest("alpha", undefined);
      const res = new FakeResponse();

      handlerFor("/api/corpus/:name/prime")(req, res as unknown as Response);
      await waitFor(() => res.ended);

      expect(res.statusCode).toBe(424);
      expect(res.jsonBodies).toHaveLength(1);
      expect(res.jsonBodies[0]).toMatchObject({
        code: "CLAUDE_CLI_SETUP_REQUIRED",
      });
      expect((res.jsonBodies[0] as { error: string }).error).toContain("Every Claude CLI found is too old");
      expect(errorSink).not.toHaveBeenCalled();
    });

    it("answers query with 424 in JSON mode and sends nothing to the error sink", async () => {
      const { req } = createRequest("alpha", undefined, { question: "why?" });
      const res = new FakeResponse();

      handlerFor("/api/corpus/:name/query")(req, res as unknown as Response);
      await waitFor(() => res.ended);

      expect(res.statusCode).toBe(424);
      expect(res.jsonBodies[0]).toMatchObject({
        code: "CLAUDE_CLI_SETUP_REQUIRED",
      });
      expect(errorSink).not.toHaveBeenCalled();
    });

    it("keeps an unspawnable CLI a 500 that reaches the error sink (a worker restart fixes it)", async () => {
      // The file is on disk but the OS cannot launch it: no exit status, no signal.
      Object.assign(claudeResolver, {
        existsSync: () => true,
        execFile: async () => {
          throw Object.assign(new Error("spawn /stale/claude ENOENT"), {
            code: "ENOENT",
          });
        },
      });
      const { req } = createRequest("alpha", undefined);
      const res = new FakeResponse();

      handlerFor("/api/corpus/:name/prime")(req, res as unknown as Response);
      await waitFor(() => res.ended);

      expect(res.statusCode).toBe(500);
      expect((res.jsonBodies[0] as { error: string }).error).toContain("could not be spawned");
      expect(res.jsonBodies[0]).not.toHaveProperty("code");
      expect(errorSink).toHaveBeenCalledTimes(1);
    });
  });

  describe("CorpusRoutes absolute request deadline", () => {
    it("terminates a silent-but-pinging SSE query with a 504 error event and keeps the corpus locked until the work settles", async () => {
      const seen: { abortController?: AbortController } = {};
      let settleStalledWork!: () => void;
      let attempt = 0;
      const query = mock((_corpus: any, _question: string, callOptions: { abortController?: AbortController }) => {
        attempt++;
        if (attempt === 1) {
          seen.abortController = callOptions.abortController;
          // Stalled work that ignores abort and settles only when the test says so.
          return new Promise((_resolve, reject) => {
            settleStalledWork = () => reject(new Error("stalled work finally gave up"));
          });
        }
        return Promise.resolve({ answer: "recovered", session_id: "sess-old" });
      });
      const routes = new CorpusRoutes(
        {
          read: mock(() => createCorpus("delta")),
          write: mock(() => {}),
          list: mock(() => [{ name: "delta" }]),
          delete: mock(() => false),
        } as any,
        { build: mock(() => Promise.resolve(createCorpus("delta"))) } as any,
        { query } as any,
        { sseHeartbeatIntervalMs: HEARTBEAT_INTERVAL_MS, requestDeadlineMs: 85 },
      );
      const handler = captureHandler(routes, "/api/corpus/:name/query");
      const { req } = createRequest("delta", "text/event-stream", {
        question: "why?",
      });
      const res = new FakeResponse();

      handler(req, res as unknown as Response);
      await waitFor(() => res.ended);

      expect(res.pings()).toBeGreaterThanOrEqual(2);
      expect(seen.abortController?.signal.aborted).toBe(true);
      expect(res.terminalEvents()).toHaveLength(1);
      expect(res.terminalEvents()[0].event).toBe("error");
      expect(res.terminalEvents()[0].data).toMatchObject({
        status: 504,
        code: "CORPUS_REQUEST_TIMEOUT",
      });

      // No further heartbeats after the 504 terminal event.
      const writesAtEnd = res.writes.length;
      await sleep(HEARTBEAT_INTERVAL_MS * 3);
      expect(res.writes.length).toBe(writesAtEnd);

      // The first work has not settled, so it may still persist the corpus: a follow-up is refused.
      const busyRes = new FakeResponse();
      handler(createRequest("delta", undefined, { question: "retry?" }).req, busyRes as unknown as Response);
      await waitFor(() => busyRes.ended);
      expect(busyRes.statusCode).toBe(409);
      expect(busyRes.jsonBodies).toEqual([expect.objectContaining({ code: "CORPUS_BUSY" })]);
      expect(attempt).toBe(1);

      // Once the stalled work settles, the corpus is free again.
      settleStalledWork();
      await sleep(0);
      const followUpRes = new FakeResponse();
      handler(createRequest("delta", undefined, { question: "retry?" }).req, followUpRes as unknown as Response);
      await waitFor(() => followUpRes.ended);
      expect(followUpRes.statusCode).toBe(200);
      expect(followUpRes.jsonBodies).toEqual([{ answer: "recovered", session_id: "sess-old" }]);
    });

    it("refuses a delete and a rebuild while a timed-out build is still writing", async () => {
      let finishLateBuild!: () => void;
      const events: string[] = [];
      const corpusStore = {
        read: mock(() => createCorpus("epsilon")),
        write: mock(() => {
          events.push("write");
        }),
        list: mock(() => [{ name: "epsilon" }]),
        delete: mock(() => {
          events.push("delete");
          return true;
        }),
      };
      // build() is never handed the abort controller; it ignores the deadline and writes late.
      const build = mock(
        () =>
          new Promise((resolve) => {
            finishLateBuild = () => {
              corpusStore.write();
              resolve(createCorpus("epsilon"));
            };
          }),
      );
      const routes = new CorpusRoutes(corpusStore as any, { build } as any, {} as any, {
        sseHeartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
        requestDeadlineMs: 40,
      });
      const buildHandler = captureHandler(routes, "/api/corpus");
      const deleteHandler = captureHandler(routes, "/api/corpus/:name", "delete");
      const rebuildHandler = captureHandler(routes, "/api/corpus/:name/rebuild");

      const buildRes = new FakeResponse();
      buildHandler(createRequest("epsilon", undefined, { name: "epsilon" }).req, buildRes as unknown as Response);
      await waitFor(() => buildRes.ended);
      expect(buildRes.statusCode).toBe(504);
      expect(buildRes.jsonBodies[0]).toMatchObject({
        code: "CORPUS_REQUEST_TIMEOUT",
      });
      expect(routes.corpusBuildsRunning()).toBe(1);

      const deleteRes = new FakeResponse();
      deleteHandler(createRequest("epsilon", undefined).req, deleteRes as unknown as Response);
      expect(deleteRes.statusCode).toBe(409);
      expect(deleteRes.jsonBodies).toEqual([expect.objectContaining({ code: "CORPUS_BUSY" })]);

      const rebuildRes = new FakeResponse();
      rebuildHandler(createRequest("epsilon", undefined).req, rebuildRes as unknown as Response);
      await waitFor(() => rebuildRes.ended);
      expect(rebuildRes.statusCode).toBe(409);
      expect(rebuildRes.jsonBodies).toEqual([expect.objectContaining({ code: "CORPUS_BUSY" })]);
      expect(build).toHaveBeenCalledTimes(1);

      // The late build writes, settles, and only then may the delete go through.
      finishLateBuild();
      await sleep(0);
      expect(routes.corpusBuildsRunning()).toBe(0);
      const laterDeleteRes = new FakeResponse();
      deleteHandler(createRequest("epsilon", undefined).req, laterDeleteRes as unknown as Response);
      expect(laterDeleteRes.jsonBodies).toEqual([{ success: true }]);
      expect(events).toEqual(["write", "delete"]);
    });

    it("bounds a stalled JSON-mode query (curl path) with 504 and aborts underlying work", async () => {
      const seen: { abortController?: AbortController } = {};
      const query = mock((_corpus: any, _question: string, callOptions: { abortController?: AbortController }) => {
        seen.abortController = callOptions.abortController;
        // Silent until aborted, like an SDK stream that stalls but honours its abort.
        return new Promise((_resolve, reject) => {
          callOptions.abortController?.signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      });
      const routes = new CorpusRoutes(
        {
          read: mock(() => createCorpus("alpha")),
          write: mock(() => {}),
          list: mock(() => [{ name: "alpha" }]),
          delete: mock(() => false),
        } as any,
        { build: mock(() => Promise.resolve(createCorpus("alpha"))) } as any,
        { query } as any,
        { sseHeartbeatIntervalMs: HEARTBEAT_INTERVAL_MS, requestDeadlineMs: 60 },
      );
      const handler = captureHandler(routes, "/api/corpus/:name/query");
      const { req } = createRequest("alpha", undefined, { question: "why?" });
      const res = new FakeResponse();

      handler(req, res as unknown as Response);
      await waitFor(() => res.ended);

      expect(seen.abortController?.signal.aborted).toBe(true);
      expect(res.statusCode).toBe(504);
      expect(res.jsonBodies).toHaveLength(1);
      expect(res.jsonBodies[0]).toMatchObject({ code: "CORPUS_REQUEST_TIMEOUT" });
    });

    it("forwards a 504 KnowledgeAgent timeout as a terminal SSE error event without treating it as disconnect", async () => {
      const query = mock(() =>
        Promise.reject(new AppError('Knowledge query timed out for corpus "alpha"', 504, "KNOWLEDGE_QUERY_TIMEOUT")),
      );
      const handler = captureHandler(createRoutes({ query }), "/api/corpus/:name/query");
      const { req } = createRequest("alpha", "text/event-stream", {
        question: "why?",
      });
      const res = new FakeResponse();

      handler(req, res as unknown as Response);
      await waitFor(() => res.ended);

      expect(res.terminalEvents()).toEqual([
        {
          event: "error",
          data: {
            error: 'Knowledge query timed out for corpus "alpha"',
            code: "KNOWLEDGE_QUERY_TIMEOUT",
            status: 504,
          },
        },
      ]);
    });
  });
});

describe("data-native-prompt-import.test.ts", () => {
  async function serve(store: () => SessionStore, search = false) {
    const app = express();
    app.use(express.json());
    const facade = { getSessionStore: store, getChromaSync: () => null } as any;
    new DataRoutes(new PaginationHelper(facade), facade, {} as any, {} as any, {} as any, Date.now()).setupRoutes(app);
    if (search)
      new SearchRoutes(
        new SearchManager(new SessionSearch(store().db), store(), null, new FormattingService(), new TimelineService()),
      ).setupRoutes(app);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No owned HTTP listener");
    return {
      url: `http://127.0.0.1:${address.port}`,
      port: address.port,
      async close() {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  it("still imports legacy prompt rows without either native receipt column", async () => {
    const store = new SessionStore(":memory:");
    const http = await serve(() => store);
    try {
      store.createSDKSession("legacy-import", "project", "old prompt");
      const response = await fetch(`${http.url}/api/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompts: [
            {
              content_session_id: "legacy-import",
              prompt_number: 1,
              prompt_text: "old prompt",
              created_at: new Date(1000).toISOString(),
              created_at_epoch: 1000,
            },
          ],
        }),
      });
      expect(response.status).toBe(200);
      const result = (await response.json()) as {
        stats: { promptsImported: number; promptsRejected: number };
      };
      expect(result.stats.promptsImported).toBe(1);
      expect(result.stats.promptsRejected).toBe(0);
      expect(
        store.db.query("SELECT prompt_text, native_prompt_id, native_prompt_hash FROM user_prompts").get(),
      ).toEqual({
        prompt_text: "old prompt",
        native_prompt_id: null,
        native_prompt_hash: null,
      });
    } finally {
      await http.close();
      store.close();
    }
  });
});

describe("data-native-prompts.test.ts", () => {
  async function withFeed(store: SessionStore, check: (url: string) => Promise<void>) {
    const facade = { getSessionStore: () => store } as any;
    const app = express();
    new DataRoutes(new PaginationHelper(facade), facade, {} as any, {} as any, {} as any, Date.now()).setupRoutes(app);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No owned HTTP listener");
    try {
      await check(`http://127.0.0.1:${address.port}`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("keeps repeated native turns in the viewer while deduplicating only legacy deliveries", async () => {
    const store = new SessionStore(":memory:");
    try {
      const sid = store.createSDKSession("native-feed", "project", "again", undefined, "hermes");
      const first = store.saveNativeUserPrompt("native-feed", sid, "turn-one", "again");
      const second = store.saveNativeUserPrompt("native-feed", sid, "turn-two", "again");
      expect(store.saveNativeUserPrompt("native-feed", sid, "turn-one", "again").id).toBe(first.id);
      const legacyFirst = store.saveUserPrompt("native-feed", 3, "legacy repeat", sid);
      const legacySecond = store.saveUserPrompt("native-feed", 4, "legacy repeat", sid);
      [first.id, second.id, legacyFirst, legacySecond].forEach((id, index) => {
        store.db.run("UPDATE user_prompts SET created_at_epoch = ? WHERE id = ?", [1000 + index * 1000, id]);
      });
      await withFeed(store, async (url) => {
        const ids: number[] = [];
        for (let offset = 0; offset < 3; offset++) {
          const response = await fetch(
            `${url}/api/prompts?project=project&platformSource=hermes&limit=1&offset=${offset}`,
          );
          expect(response.status).toBe(200);
          const page = (await response.json()) as {
            items: Array<{ id: number }>;
            hasMore: boolean;
          };
          expect(page.items).toHaveLength(1);
          expect(page.hasMore).toBe(offset < 2);
          ids.push(page.items[0].id);
        }
        expect(ids).toEqual([legacySecond, second.id, first.id]);
      });
    } finally {
      store.close();
    }
  });

  it("does not let a native turn erase an earlier legacy prompt with equal text", async () => {
    const store = new SessionStore(":memory:");
    try {
      const sid = store.createSDKSession("mixed-feed", "project", "again");
      const legacy = store.saveUserPrompt("mixed-feed", 1, "again", sid);
      const native = store.saveNativeUserPrompt("mixed-feed", sid, "real-turn", "again");
      await withFeed(store, async (url) => {
        const page = (await (await fetch(`${url}/api/prompts?project=project`)).json()) as {
          items: Array<{ id: number }>;
        };
        expect(page.items.map((row) => row.id).sort((a, b) => a - b)).toEqual([legacy, native.id]);
      });
    } finally {
      store.close();
    }
  });

  it("does not let a later legacy delivery erase an earlier native turn with equal text", async () => {
    const store = new SessionStore(":memory:");
    try {
      const sid = store.createSDKSession("native-then-legacy", "project", "again");
      const native = store.saveNativeUserPrompt("native-then-legacy", sid, "real-turn", "again");
      const legacy = store.saveUserPrompt("native-then-legacy", 2, "again", sid);
      store.db.run("UPDATE user_prompts SET created_at_epoch = ? WHERE id = ?", [1000, native.id]);
      store.db.run("UPDATE user_prompts SET created_at_epoch = ? WHERE id = ?", [2000, legacy]);
      await withFeed(store, async (url) => {
        const page = (await (await fetch(`${url}/api/prompts?project=project`)).json()) as {
          items: Array<{ id: number }>;
        };
        expect(page.items.map((row) => row.id)).toEqual([legacy, native.id]);
      });
    } finally {
      store.close();
    }
  });
});

describe("data-routes-coercion.test.ts", () => {
  let loggerSpies: ReturnType<typeof spyOn>[] = [];

  function createMockReqRes(body: any): {
    req: Partial<Request>;
    res: Partial<Response>;
    jsonSpy: ReturnType<typeof mock>;
    statusSpy: ReturnType<typeof mock>;
  } {
    const jsonSpy = mock(() => {});
    const statusSpy = mock(() => ({ json: jsonSpy }));
    return {
      req: { body, path: "/test", query: {} } as Partial<Request>,
      res: { json: jsonSpy, status: statusSpy } as unknown as Partial<Response>,
      jsonSpy,
      statusSpy,
    };
  }

  function captureChain(mockApp: any, targetPath: string): (req: Request, res: Response) => void {
    let middleware: (req: Request, res: Response, next: () => void) => void;
    let handler: (req: Request, res: Response) => void;
    mockApp.post = mock((path: string, ...rest: any[]) => {
      if (path !== targetPath) return;
      if (rest.length === 1) {
        handler = rest[0];
      } else {
        middleware = rest[0];
        handler = rest[1];
      }
    });
    return (req: Request, res: Response): void => {
      if (!middleware) {
        handler(req, res);
        return;
      }
      let nextCalled = false;
      middleware(req, res, () => {
        nextCalled = true;
      });
      if (nextCalled) handler(req, res);
    };
  }

  describe("DataRoutes Type Coercion", () => {
    let routes: DataRoutes;
    let mockGetObservationsByIds: ReturnType<typeof mock>;
    let mockGetSdkSessionsBySessionIds: ReturnType<typeof mock>;

    beforeEach(() => {
      loggerSpies = [
        spyOn(logger, "info").mockImplementation(() => {}),
        spyOn(logger, "debug").mockImplementation(() => {}),
        spyOn(logger, "warn").mockImplementation(() => {}),
        spyOn(logger, "error").mockImplementation(() => {}),
        spyOn(logger, "failure").mockImplementation(() => {}),
      ];

      mockGetObservationsByIds = mock(() => [{ id: 1 }, { id: 2 }]);
      mockGetSdkSessionsBySessionIds = mock(() => [{ id: "abc" }]);

      const mockDbManager = {
        getSessionStore: () => ({
          getObservationsByIds: mockGetObservationsByIds,
          getSdkSessionsBySessionIds: mockGetSdkSessionsBySessionIds,
        }),
      };

      routes = new DataRoutes(
        {} as any, // paginationHelper
        mockDbManager as any,
        {} as any, // sessionManager
        {} as any, // sseBroadcaster
        {} as any, // workerService
        Date.now(),
      );
    });

    afterEach(() => {
      loggerSpies.forEach((spy) => spy.mockRestore());
      mock.restore();
    });

    describe("handleGetObservationsByIds — ids coercion", () => {
      let handler: (req: Request, res: Response) => void;

      beforeEach(() => {
        const mockApp: any = {
          get: mock(() => {}),
          delete: mock(() => {}),
          use: mock(() => {}),
        };
        handler = captureChain(mockApp, "/api/observations/batch");
        routes.setupRoutes(mockApp as any);
      });

      it.each([
        [
          [1, 2, 3],
          [1, 2, 3],
        ],
        ["[1,2,3]", [1, 2, 3]],
        ["1,2,3", [1, 2, 3]],
        [
          ["1", " 2 ", 3],
          [1, 2, 3],
        ],
        ['["1","2"]', [1, 2]],
      ])("coerces ids %j", (ids, expectedIds) => {
        const { req, res, jsonSpy } = createMockReqRes({ ids });
        handler(req as Request, res as Response);

        expect(mockGetObservationsByIds).toHaveBeenCalledWith(expectedIds, expect.anything());
        expect(jsonSpy).toHaveBeenCalled();
      });

      it("should reject non-numeric string elements of a native array", () => {
        const { req, res, statusSpy } = createMockReqRes({
          ids: ["observation:abc", ""],
        });
        handler(req as Request, res as Response);

        expect(statusSpy).toHaveBeenCalledWith(400);
        expect(mockGetObservationsByIds).not.toHaveBeenCalled();
      });

      for (const invalidElement of [true, null, "1.5", "1e2", " "]) {
        it(`should reject ${JSON.stringify(invalidElement)} as an array element`, () => {
          const { req, res, statusSpy } = createMockReqRes({
            ids: [invalidElement],
          });
          handler(req as Request, res as Response);

          expect(statusSpy).toHaveBeenCalledWith(400);
          expect(mockGetObservationsByIds).not.toHaveBeenCalled();
        });
      }

      it("should reject non-integer values after coercion", () => {
        const { req, res, statusSpy } = createMockReqRes({ ids: "foo,bar" });
        handler(req as Request, res as Response);

        expect(statusSpy).toHaveBeenCalledWith(400);
      });

      it("should reject missing ids", () => {
        const { req, res, statusSpy } = createMockReqRes({});
        handler(req as Request, res as Response);

        expect(statusSpy).toHaveBeenCalledWith(400);
      });

      it("should return empty array for empty ids array", () => {
        const { req, res, jsonSpy } = createMockReqRes({ ids: [] });
        handler(req as Request, res as Response);

        expect(jsonSpy).toHaveBeenCalledWith([]);
      });

      // Every id comes back as a full row (narrative, facts, concepts, file
      // lists), so an unbounded array is a way to page the whole table in one
      // request. 100 is the ceiling the adapters already advertise.
      it("should reject more than 100 ids", () => {
        const ids = Array.from({ length: 101 }, (_, i) => i + 1);
        const { req, res, statusSpy } = createMockReqRes({ ids });
        handler(req as Request, res as Response);

        expect(statusSpy).toHaveBeenCalledWith(400);
        expect(mockGetObservationsByIds).not.toHaveBeenCalled();
      });

      it("should accept exactly 100 ids", () => {
        const ids = Array.from({ length: 100 }, (_, i) => i + 1);
        const { req, res, jsonSpy } = createMockReqRes({ ids });
        handler(req as Request, res as Response);

        expect(mockGetObservationsByIds).toHaveBeenCalledWith(ids, expect.anything());
        expect(jsonSpy).toHaveBeenCalled();
      });
    });

    describe("handleGetSdkSessionsByIds — memorySessionIds coercion", () => {
      let handler: (req: Request, res: Response) => void;

      beforeEach(() => {
        const mockApp: any = {
          get: mock(() => {}),
          delete: mock(() => {}),
          use: mock(() => {}),
        };
        handler = captureChain(mockApp, "/api/sdk-sessions/batch");
        routes.setupRoutes(mockApp as any);
      });

      it.each([
        [
          ["abc", "def"],
          ["abc", "def"],
        ],
        ['["abc","def"]', ["abc", "def"]],
        ["abc,def", ["abc", "def"]],
        ["abc, def , ghi", ["abc", "def", "ghi"]],
      ])("coerces memorySessionIds %j", (memorySessionIds, expectedIds) => {
        const { req, res, jsonSpy } = createMockReqRes({ memorySessionIds });
        handler(req as Request, res as Response);

        expect(mockGetSdkSessionsBySessionIds).toHaveBeenCalledWith(expectedIds);
        expect(jsonSpy).toHaveBeenCalled();
      });

      it("should reject non-array, non-string values", () => {
        const { req, res, statusSpy } = createMockReqRes({
          memorySessionIds: 42,
        });
        handler(req as Request, res as Response);

        expect(statusSpy).toHaveBeenCalledWith(400);
      });
    });
  });
});

describe("data-routes-import-array-fields.test.ts", () => {
  function capturePostChain(routes: DataRoutes, targetPath: string): (req: Request, res: Response) => void {
    let middleware: ((req: Request, res: Response, next: () => void) => void) | undefined;
    let handler: ((req: Request, res: Response) => void) | undefined;
    const app = {
      get: mock(() => {}),
      delete: mock(() => {}),
      post: mock((path: string, ...rest: any[]) => {
        if (path !== targetPath) return;
        if (rest.length === 1) {
          handler = rest[0];
        } else {
          middleware = rest[0];
          handler = rest[1];
        }
      }),
    };

    routes.setupRoutes(app as any);
    if (!handler) throw new Error(`Handler not registered for ${targetPath}`);

    return (req: Request, res: Response): void => {
      if (!middleware) {
        handler!(req, res);
        return;
      }
      let nextCalled = false;
      middleware(req, res, () => {
        nextCalled = true;
      });
      if (nextCalled) handler!(req, res);
    };
  }

  function makeRoutes(store: SessionStore, chromaSync: unknown = null): DataRoutes {
    return new DataRoutes(
      {} as any,
      { getSessionStore: () => store, getChromaSync: () => chromaSync } as any,
      {} as any,
      {} as any,
      {} as any,
      Date.now(),
    );
  }

  describe("DataRoutes import with array-valued fields (cloud shape)", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    it("indexes accepted legacy plain-string facts and JSON-string concepts like backfill", async () => {
      const syncObservation = mock(async () => {});
      const handler = capturePostChain(makeRoutes(store, { syncObservation }), "/api/import");
      const session = store.createSDKSession("legacy-content", "legacy-project", "prompt");
      store.ensureMemorySessionIdRegistered(session, "legacy-memory");
      const json = mock(() => {});
      handler(
        {
          path: "/api/import",
          query: {},
          body: {
            observations: [
              {
                memory_session_id: "legacy-memory",
                project: "legacy-project",
                text: null,
                type: "discovery",
                title: "Legacy list fixture",
                subtitle: null,
                facts: "Legacy fact survives",
                concepts: JSON.stringify("legacy-concept"),
                narrative: null,
                files_read: "[]",
                files_modified: "[]",
                prompt_number: 1,
                discovery_tokens: 0,
                created_at: new Date(100).toISOString(),
                created_at_epoch: 100,
              },
            ],
          },
        } as any,
        { json, status: mock(() => ({ json })), headersSent: false } as any,
      );
      await Promise.resolve();
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          stats: expect.objectContaining({ observationsImported: 1 }),
        }),
      );
      expect(syncObservation).toHaveBeenCalledTimes(1);
      const observation = syncObservation.mock.calls[0][3] as any;
      expect(observation.facts).toEqual(["Legacy fact survives"]);
      expect(observation.concepts).toEqual(["legacy-concept"]);
    });

    it.each([123, true, 0, false])(
      "indexes accepted scalar list fields from their saved strings: %s",
      async (value) => {
        const syncObservation = mock(async () => {});
        const handler = capturePostChain(makeRoutes(store, { syncObservation }), "/api/import");
        const session = store.createSDKSession("scalar-content", "scalar-project", "prompt");
        store.ensureMemorySessionIdRegistered(session, "scalar-memory");
        const json = mock(() => {});
        handler(
          {
            path: "/api/import",
            query: {},
            body: {
              observations: [
                {
                  memory_session_id: "scalar-memory",
                  project: "scalar-project",
                  text: null,
                  type: "discovery",
                  title: "Scalar list fixture",
                  subtitle: null,
                  facts: value,
                  concepts: value,
                  narrative: null,
                  files_read: "[]",
                  files_modified: "[]",
                  prompt_number: 1,
                  discovery_tokens: 0,
                  created_at: new Date(100).toISOString(),
                  created_at_epoch: 100,
                },
              ],
            },
          } as any,
          { json, status: mock(() => ({ json })), headersSent: false } as any,
        );
        await Promise.resolve();
        expect(syncObservation).toHaveBeenCalledTimes(1);
        const saved = store.db.prepare("SELECT facts, concepts FROM observations").get() as any;
        const observation = syncObservation.mock.calls[0][3] as any;
        expect(observation.facts).toEqual([saved.facts]);
        expect(observation.concepts).toEqual([saved.concepts]);
      },
    );

    it("imports observations whose facts/concepts/file lists arrive as real arrays", () => {
      const routes = makeRoutes(store);
      const handler = capturePostChain(routes, "/api/import");
      const memorySessionId = "array-fields-memory";
      const startedAt = new Date().toISOString();
      const json = mock(() => {});
      const status = mock(() => ({ json }));

      // Mirrors the CloudSync `toCloud` shape, where parseJson turns the locally
      // JSON-string columns back into real arrays before they cross /api/import.
      const importOnce = () =>
        handler(
          {
            path: "/api/import",
            query: {},
            body: {
              sessions: [
                {
                  content_session_id: "array-fields-content",
                  memory_session_id: memorySessionId,
                  project: "array-project",
                  platform_source: "claude",
                  user_prompt: "do the thing",
                  started_at: startedAt,
                  started_at_epoch: 1,
                  completed_at: null,
                  completed_at_epoch: null,
                  status: "active",
                },
              ],
              observations: [
                {
                  memory_session_id: memorySessionId,
                  project: "array-project",
                  text: null,
                  type: "discovery",
                  title: "array observation",
                  subtitle: "has array fields",
                  facts: ["fact one", "fact two"],
                  narrative: "narrative text",
                  concepts: ["concept-a", "concept-b"],
                  files_read: ["/src/a.ts", "/src/b.ts"],
                  files_modified: ["/src/c.ts"],
                  prompt_number: 1,
                  discovery_tokens: 0,
                  created_at: startedAt,
                  created_at_epoch: 5,
                },
              ],
            },
          } as any,
          {
            json,
            status,
            headersSent: false,
          } as any,
        );

      // Must not throw the bun:sqlite "Binding expected string…" error.
      expect(importOnce).not.toThrow();

      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          stats: expect.objectContaining({
            observationsImported: 1,
            observationsSkipped: 0,
          }),
        }),
      );

      const row = store.db
        .prepare(
          `
      SELECT facts, concepts, files_read, files_modified
      FROM observations
      WHERE memory_session_id = ?
    `,
        )
        .get(memorySessionId) as {
        facts: string;
        concepts: string;
        files_read: string;
        files_modified: string;
      };

      // Stored as canonical JSON strings so downstream JSON.parse consumers work.
      expect(JSON.parse(row.facts)).toEqual(["fact one", "fact two"]);
      expect(JSON.parse(row.concepts)).toEqual(["concept-a", "concept-b"]);
      expect(JSON.parse(row.files_read)).toEqual(["/src/a.ts", "/src/b.ts"]);
      expect(JSON.parse(row.files_modified)).toEqual(["/src/c.ts"]);
    });

    it("imports session summaries whose file lists arrive as real arrays", () => {
      const routes = makeRoutes(store);
      const handler = capturePostChain(routes, "/api/import");
      const memorySessionId = "array-summary-memory";
      const startedAt = new Date().toISOString();
      const json = mock(() => {});
      const status = mock(() => ({ json }));

      const importOnce = () =>
        handler(
          {
            path: "/api/import",
            query: {},
            body: {
              sessions: [
                {
                  content_session_id: "array-summary-content",
                  memory_session_id: memorySessionId,
                  project: "array-project",
                  platform_source: "claude",
                  user_prompt: "do the thing",
                  started_at: startedAt,
                  started_at_epoch: 1,
                  completed_at: null,
                  completed_at_epoch: null,
                  status: "active",
                },
              ],
              summaries: [
                {
                  memory_session_id: memorySessionId,
                  project: "array-project",
                  request: "the request",
                  investigated: "the investigation",
                  learned: "the learning",
                  completed: "the completion",
                  next_steps: "the next steps",
                  files_read: ["/src/a.ts"],
                  files_edited: ["/src/b.ts", "/src/c.ts"],
                  notes: "the notes",
                  prompt_number: 1,
                  discovery_tokens: 0,
                  created_at: startedAt,
                  created_at_epoch: 7,
                },
              ],
            },
          } as any,
          {
            json,
            status,
            headersSent: false,
          } as any,
        );

      expect(importOnce).not.toThrow();

      const row = store.db
        .prepare(
          `
      SELECT files_read, files_edited
      FROM session_summaries
      WHERE memory_session_id = ?
    `,
        )
        .get(memorySessionId) as { files_read: string; files_edited: string };

      expect(JSON.parse(row.files_read)).toEqual(["/src/a.ts"]);
      expect(JSON.parse(row.files_edited)).toEqual(["/src/b.ts", "/src/c.ts"]);
    });
  });

  describe("DataRoutes import reports rejected rows instead of aborting the batch", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    function observationRow(memorySessionId: unknown, title: string, epoch: number): Record<string, unknown> {
      return {
        memory_session_id: memorySessionId,
        project: "reject-project",
        text: null,
        type: "discovery",
        title,
        subtitle: null,
        facts: "[]",
        narrative: "narrative",
        concepts: "[]",
        files_read: "[]",
        files_modified: "[]",
        prompt_number: 1,
        discovery_tokens: 0,
        created_at: new Date(epoch).toISOString(),
        created_at_epoch: epoch,
      };
    }

    function runImport(body: Record<string, unknown>): any {
      const handler = capturePostChain(makeRoutes(store), "/api/import");
      const json = mock((_payload: unknown) => {});
      const status = mock(() => ({ json }));
      handler({ path: "/api/import", query: {}, body } as any, { json, status, headersSent: false } as any);
      expect(json).toHaveBeenCalledTimes(1);
      return json.mock.calls[0]![0];
    }

    it("imports the valid rows and names each rejected row by index and reason", () => {
      const result = runImport({
        sessions: [
          {
            content_session_id: "reject-content",
            memory_session_id: "reject-memory",
            project: "reject-project",
            platform_source: "claude",
            user_prompt: "prompt",
            started_at: new Date(1).toISOString(),
            started_at_epoch: 1,
            completed_at: null,
            completed_at_epoch: null,
            status: "completed",
          },
        ],
        observations: [
          observationRow("reject-memory", "kept first", 10),
          observationRow(null, "no session id", 11),
          observationRow({}, "object session id", 12),
          observationRow("memory-session-not-in-this-database", "unknown session", 13),
          observationRow("reject-memory", "kept last", 14),
        ],
        summaries: [
          {
            memory_session_id: "   ",
            project: "reject-project",
            created_at: "x",
            created_at_epoch: 1,
          },
        ],
      });

      expect(result.success).toBe(true);
      expect(result.stats).toMatchObject({
        sessionsImported: 1,
        observationsImported: 2,
        observationsRejected: 3,
        summariesRejected: 1,
      });
      expect(result.rejected.observations.map((row: { index: number }) => row.index)).toEqual([1, 2, 3]);
      expect(result.rejected.observations[0].reason).toContain("memory_session_id");
      expect(result.rejected.observations[2].reason).toContain("FOREIGN KEY");
      expect(result.rejected.summaries[0]).toMatchObject({ index: 0 });
      expect(result.rejected.summaries[0].reason).toContain("memory_session_id");

      const titles = (
        store.db.prepare("SELECT title FROM observations ORDER BY created_at_epoch").all() as Array<{ title: string }>
      ).map((row) => row.title);
      expect(titles).toEqual(["kept first", "kept last"]);
    });

    it("reports no rejections for a clean batch", () => {
      const result = runImport({ observations: [], summaries: [] });
      expect(result.rejected).toEqual({
        sessions: [],
        summaries: [],
        observations: [],
        prompts: [],
      });
      expect(result.stats.observationsRejected).toBe(0);
    });
  });
});

describe("data-routes-import-platform.test.ts", () => {
  function capturePostChain(routes: DataRoutes, targetPath: string): (req: Request, res: Response) => void {
    let middleware: ((req: Request, res: Response, next: () => void) => void) | undefined;
    let handler: ((req: Request, res: Response) => void) | undefined;
    const app = {
      get: mock(() => {}),
      post: mock((path: string, ...rest: any[]) => {
        if (path !== targetPath) return;
        if (rest.length === 1) {
          handler = rest[0];
        } else {
          middleware = rest[0];
          handler = rest[1];
        }
      }),
      delete: mock(() => {}),
    };

    routes.setupRoutes(app as any);
    if (!handler) throw new Error(`Handler not registered for ${targetPath}`);

    return (req: Request, res: Response): void => {
      if (!middleware) {
        handler!(req, res);
        return;
      }
      let nextCalled = false;
      middleware(req, res, () => {
        nextCalled = true;
      });
      if (nextCalled) handler!(req, res);
    };
  }

  describe("DataRoutes import platform scoping", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    it("imports prompts for overlapping raw ids into their platform sessions", () => {
      const routes = new DataRoutes(
        {} as any,
        { getSessionStore: () => store, getChromaSync: () => null } as any,
        {} as any,
        {} as any,
        {} as any,
        Date.now(),
      );
      const handler = capturePostChain(routes, "/api/import");
      const contentSessionId = "shared-import-route-raw-id";
      const startedAt = new Date().toISOString();
      const json = mock(() => {});
      const status = mock(() => ({ json }));

      handler(
        {
          path: "/api/import",
          query: {},
          body: {
            sessions: [
              {
                content_session_id: contentSessionId,
                memory_session_id: "claude-memory",
                project: "claude-project",
                platform_source: "claude",
                user_prompt: "claude prompt",
                started_at: startedAt,
                started_at_epoch: 1,
                completed_at: null,
                completed_at_epoch: null,
                status: "active",
              },
              {
                content_session_id: contentSessionId,
                memory_session_id: "cursor-memory",
                project: "cursor-project",
                platform_source: "cursor",
                user_prompt: "cursor prompt",
                started_at: startedAt,
                started_at_epoch: 2,
                completed_at: null,
                completed_at_epoch: null,
                status: "active",
              },
            ],
            prompts: [
              {
                content_session_id: contentSessionId,
                platform_source: "cursor",
                prompt_number: 1,
                prompt_text: "cursor imported prompt",
                created_at: startedAt,
                created_at_epoch: 3,
              },
              {
                content_session_id: contentSessionId,
                platform_source: "claude",
                prompt_number: 1,
                prompt_text: "claude imported prompt",
                created_at: startedAt,
                created_at_epoch: 4,
              },
            ],
          },
        } as any,
        {
          json,
          status,
          headersSent: false,
        } as any,
      );

      expect(json).toHaveBeenCalledWith({
        success: true,
        stats: {
          sessionsImported: 2,
          sessionsSkipped: 0,
          summariesImported: 0,
          summariesSkipped: 0,
          observationsImported: 0,
          observationsSkipped: 0,
          promptsImported: 2,
          promptsSkipped: 0,
          sessionsRejected: 0,
          summariesRejected: 0,
          observationsRejected: 0,
          promptsRejected: 0,
        },
        rejected: { sessions: [], summaries: [], observations: [], prompts: [] },
        sessionIdentities: {
          memorySessionIds: [
            ["claude-memory", "claude-memory"],
            ["cursor-memory", "cursor-memory"],
          ],
          contentSessionIds: [
            [
              contentSessionId,
              [
                {
                  id: store.findSessionDbIdByContentSessionId(contentSessionId, "claude"),
                  platformSource: "claude",
                },
                {
                  id: store.findSessionDbIdByContentSessionId(contentSessionId, "cursor"),
                  platformSource: "cursor",
                },
              ],
            ],
          ],
        },
      });

      const rows = store.db
        .prepare(
          `
      SELECT up.prompt_text, s.platform_source
      FROM user_prompts up
      JOIN sdk_sessions s ON up.session_db_id = s.id
      WHERE up.content_session_id = ?
      ORDER BY s.platform_source
    `,
        )
        .all(contentSessionId) as Array<{
        prompt_text: string;
        platform_source: string;
      }>;

      expect(rows).toEqual([
        { prompt_text: "claude imported prompt", platform_source: "claude" },
        { prompt_text: "cursor imported prompt", platform_source: "cursor" },
      ]);
    });
  });
});

describe("data-routes-import-provenance.test.ts", () => {
  const provenanceFields = [
    "metadata",
    "generated_by_model",
    "occurrence_count",
    "reinforcement_dates",
    "last_reinforced",
  ] as const;

  const metadata = {
    source: "memory-file",
    sourceFingerprint: "note-revision",
    nested: { labels: ["restore", "context"] },
  };

  function exportedMemory() {
    const source = new SessionStore(":memory:");
    try {
      const sessionId = source.createSDKSession("import-provenance-host", "app", "prompt");
      source.ensureMemorySessionIdRegistered(sessionId, "import-provenance-memory");
      const observationId = source.storeObservation(
        "import-provenance-memory",
        "app",
        {
          type: "discovery",
          title: "Restored decision",
          subtitle: null,
          narrative: "Keep the recorded source and reinforcement history",
          facts: ["Preserve provenance"],
          concepts: ["how-it-works"],
          files_read: ["src/main.ts"],
          files_modified: [],
          metadata: JSON.stringify(metadata),
        },
        1,
        0,
        1_700_000_000_000,
      ).id;
      source.db
        .prepare(
          `UPDATE observations SET generated_by_model = ?, occurrence_count = ?,
      reinforcement_dates = ?, last_reinforced = ? WHERE id = ?`,
        )
        .run("recorded-observer", 4, '["2023-11-14","2026-11-01"]', "2026-11-01", observationId);
      return {
        sessions: source.getSdkSessionsBySessionIds(["import-provenance-memory"]),
        observations: source.getObservationsByIds([observationId]) as unknown as Record<string, unknown>[],
      };
    } finally {
      source.close();
    }
  }

  // CloudSync's canonical observation body decodes JSON columns, encodes numeric

  // counters as decimals, and omits the device-local reinforcement columns.

  function cloudObservation(exported: Record<string, unknown>): Record<string, unknown> {
    const row = { ...exported };
    for (const field of ["facts", "concepts", "files_read", "files_modified", "metadata"]) {
      row[field] = row[field] == null ? null : JSON.parse(row[field] as string);
    }
    for (const field of ["prompt_number", "discovery_tokens", "created_at_epoch"]) {
      row[field] = row[field] == null ? null : String(row[field]);
    }
    for (const field of ["occurrence_count", "reinforcement_dates", "last_reinforced"]) delete row[field];
    return row;
  }

  describe("HTTP import preserves observation provenance in supported export shapes", () => {
    let store: SessionStore;
    let server: Server;
    let url: string;

    beforeEach(async () => {
      store = new SessionStore(":memory:");
      const app = express();
      app.use(express.json());
      new DataRoutes(
        {} as any,
        { getSessionStore: () => store, getChromaSync: () => null } as any,
        {} as any,
        {} as any,
        {} as any,
        Date.now(),
      ).setupRoutes(app);
      server = await new Promise<Server>((resolve) => {
        const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No owned HTTP listener");
      url = `http://127.0.0.1:${address.port}`;
    });

    afterEach(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      store.close();
    });

    async function importMemory(payload: ReturnType<typeof exportedMemory>) {
      const response = await fetch(`${url}/api/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as {
        stats: {
          observationsImported: number;
          observationsSkipped: number;
          observationsRejected: number;
        };
        rejected: { observations: Array<{ index: number; reason: string }> };
      };
    }

    for (const cloudMetadata of [metadata, {}]) {
      it(`imports cloud object metadata ${Object.keys(cloudMetadata).length ? "with nested provenance" : "when empty"}`, async () => {
        const payload = exportedMemory();
        payload.observations = [
          {
            ...cloudObservation(payload.observations[0]),
            metadata: cloudMetadata,
          },
        ];
        const result = await importMemory(payload);
        expect(result.stats.observationsImported).toBe(1);
        expect(result.stats.observationsRejected).toBe(0);
        const restored = store.db
          .query(
            `SELECT metadata, generated_by_model, occurrence_count,
        reinforcement_dates, last_reinforced, facts, files_read FROM observations`,
          )
          .get() as Record<string, unknown>;
        expect(JSON.parse(restored.metadata as string)).toEqual(cloudMetadata);
        expect(restored.generated_by_model).toBe("recorded-observer");
        expect(restored.occurrence_count).toBe(1);
        expect(restored.reinforcement_dates).toBeNull();
        expect(restored.last_reinforced).toBeNull();
        expect(JSON.parse(restored.facts as string)).toEqual(["Preserve provenance"]);
        expect(JSON.parse(restored.files_read as string)).toEqual(["src/main.ts"]);
      });
    }

    it("keeps native JSON text and all reinforcement fields unchanged through HTTP import and replay", async () => {
      const payload = exportedMemory();
      const result = await importMemory(payload);
      expect(result.stats.observationsImported).toBe(1);
      expect(result.stats.observationsRejected).toBe(0);
      const restored = store.db.query("SELECT * FROM observations").get() as Record<string, unknown>;
      for (const field of provenanceFields) expect(restored[field]).toEqual(payload.observations[0][field]);
      store.db.run("UPDATE observations SET occurrence_count = 9");
      const replayed = await importMemory(payload);
      expect(replayed.stats.observationsImported).toBe(0);
      expect(replayed.stats.observationsSkipped).toBe(1);
      expect(store.db.query("SELECT COUNT(*) AS n, occurrence_count FROM observations").get()).toEqual({
        n: 1,
        occurrence_count: 9,
      });
    });

    it("retains legacy absent and explicit null metadata", async () => {
      const payload = exportedMemory();
      const legacy = { ...payload.observations[0] };
      for (const field of provenanceFields) delete legacy[field];
      payload.observations = [legacy, { ...legacy, title: "Null metadata export", metadata: null }];
      const result = await importMemory(payload);
      expect(result.stats.observationsImported).toBe(2);
      expect(result.stats.observationsRejected).toBe(0);
      expect(
        store.db
          .query(
            "SELECT metadata, generated_by_model, occurrence_count, reinforcement_dates, last_reinforced FROM observations",
          )
          .all(),
      ).toEqual(
        Array.from({ length: 2 }, () => ({
          metadata: null,
          generated_by_model: null,
          occurrence_count: 1,
          reinforcement_dates: null,
          last_reinforced: null,
        })),
      );
    });

    it("reports invalid optional fields per row without dropping a valid cloud observation in the same batch", async () => {
      const payload = exportedMemory();
      const invalid: Record<string, unknown>[] = [
        { metadata: false },
        { metadata: 123 },
        { generated_by_model: {} },
        { occurrence_count: "4" },
        { reinforcement_dates: {} },
        { last_reinforced: false },
      ];
      payload.observations = [
        ...invalid.map((fields, index) => ({
          ...payload.observations[0],
          title: `Invalid row ${index}`,
          ...fields,
        })),
        cloudObservation(payload.observations[0]),
      ];
      const result = await importMemory(payload);
      expect(result.stats.observationsImported).toBe(1);
      expect(result.stats.observationsRejected).toBe(invalid.length);
      for (const [index, fields] of invalid.entries()) {
        expect(result.rejected.observations[index].index).toBe(index);
        expect(result.rejected.observations[index].reason).toContain(Object.keys(fields)[0]);
      }
      expect(store.db.query("SELECT title, metadata FROM observations").all()).toEqual([
        { title: "Restored decision", metadata: JSON.stringify(metadata) },
      ]);
    });
  });
});

describe("data-routes-import-session-identity.test.ts", () => {
  const contentId = "shared-content-session";

  const project = "import-project";

  function exportedMemory(platform = "claude") {
    const source = new SessionStore(":memory:");
    try {
      const memoryId = `exported-${platform}-memory`;
      const sessionId = source.createSDKSession(contentId, project, "Exported prompt", "Backup title", platform);
      source.ensureMemorySessionIdRegistered(sessionId, memoryId);
      const observationId = source.storeObservation(
        memoryId,
        project,
        {
          type: "discovery",
          title: `Recovered ${platform} knowledge`,
          subtitle: null,
          narrative: "Historical retry policy",
          facts: ["Use exponential backoff"],
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        2,
      ).id;
      const summaryId = source.storeSummary(
        memoryId,
        project,
        {
          request: `Recovered ${platform} summary`,
          investigated: "Retries",
          learned: "Backoff",
          completed: "Retry policy",
          next_steps: "Add monitoring",
          notes: null,
        },
        2,
      ).id;
      const promptId = source.saveUserPrompt(contentId, 2, "Exported retry prompt", sessionId);
      return {
        sessions: source.getSdkSessionsBySessionIds([memoryId]),
        observations: source.getObservationsByIds([observationId]),
        summaries: source.getSessionSummariesByIds([summaryId]),
        prompts: source.getUserPromptsByIds([promptId]),
      };
    } finally {
      source.close();
    }
  }

  describe("memory import into an existing content session", () => {
    let store: SessionStore;
    let server: Server;
    let baseUrl: string;
    const syncObservation = mock(async (..._args: unknown[]) => {});

    beforeEach(async () => {
      store = new SessionStore(":memory:");
      syncObservation.mockClear();
      const app = express();
      app.use(express.json());
      const routes = new DataRoutes(
        {} as any,
        {
          getSessionStore: () => store,
          getChromaSync: () => ({ syncObservation }),
        } as any,
        {} as any,
        {} as any,
        {} as any,
        Date.now(),
      );
      routes.setupRoutes(app);
      server = app.listen(0, "127.0.0.1");
      await once(server, "listening");
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      store.close();
    });

    async function importMemory(payload: ReturnType<typeof exportedMemory>) {
      const response = await fetch(`${baseUrl}/api/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(response.status).toBe(200);
      return response.json();
    }

    it.each([null, "local-memory", "exported-claude-memory"])(
      "restores searchable memories without replacing local state (memory id=%s)",
      async (localMemoryId) => {
        const payload = exportedMemory();
        const sessionId = store.createSDKSession(contentId, project, "Local prompt", "Local title");
        const localPromptId = store.saveUserPrompt(contentId, 1, "Local prompt", sessionId);
        if (localMemoryId) store.ensureMemorySessionIdRegistered(sessionId, localMemoryId);
        const localObservationId = localMemoryId
          ? store.storeObservation(
              localMemoryId,
              project,
              {
                type: "decision",
                title: "Existing local knowledge",
                subtitle: null,
                narrative: "Keep this memory",
                facts: [],
                concepts: [],
                files_read: [],
                files_modified: [],
              },
              1,
            ).id
          : undefined;
        const localObservation = localObservationId ? store.getObservationById(localObservationId) : undefined;
        const memoryId = localMemoryId ?? payload.sessions[0].memory_session_id;
        const before = store.getSessionById(sessionId)!;
        const restored = await importMemory(payload);

        expect(restored.stats).toMatchObject({
          sessionsImported: 0,
          sessionsSkipped: 1,
          sessionsRejected: 0,
          observationsImported: 1,
          observationsRejected: 0,
          summariesImported: 1,
          summariesRejected: 0,
          promptsImported: 1,
          promptsRejected: 0,
        });
        expect(store.getSessionById(sessionId)).toEqual({
          ...before,
          memory_session_id: memoryId,
        });
        expect(store.getUserPromptById(localPromptId)?.prompt_text).toBe("Local prompt");
        expect(store.getObservationsForSession(memoryId!)).toHaveLength(localObservation ? 2 : 1);
        if (localObservationId) expect(store.getObservationById(localObservationId)).toEqual(localObservation);
        expect(store.getSummaryForSession(memoryId!)?.learned).toBe("Backoff");
        expect(store.getUserPrompt(contentId, 2, sessionId)).toBe("Exported retry prompt");
        expect(store.db.query("SELECT count(*) AS n FROM sdk_sessions").get()).toEqual({ n: 1 });
        expect(store.db.query("PRAGMA foreign_key_check").all()).toEqual([]);

        const search = new SessionSearch(store.db);
        expect(search.searchObservations("Recovered", { project }).map((row) => row.memory_session_id)).toEqual([
          memoryId,
        ]);
        expect(search.searchSessions("Recovered", { project }).map((row) => row.memory_session_id)).toEqual([memoryId]);
        expect(syncObservation).toHaveBeenCalledTimes(1);
        expect(syncObservation.mock.calls[0][1]).toBe(memoryId);
        expect(syncObservation.mock.calls[0][6]).toBe("claude");

        const replayed = await importMemory(payload);
        expect(replayed.stats).toMatchObject({
          sessionsSkipped: 1,
          observationsImported: 0,
          observationsSkipped: 1,
          summariesImported: 0,
          summariesSkipped: 1,
          promptsImported: 0,
          promptsSkipped: 1,
          observationsRejected: 0,
          summariesRejected: 0,
          promptsRejected: 0,
        });
        expect(syncObservation).toHaveBeenCalledTimes(1);
      },
    );

    it("keeps overlapping Claude and Cursor content ids in their own existing sessions", async () => {
      const claude = exportedMemory("claude");
      const cursor = exportedMemory("cursor");
      const payload = {
        sessions: [...claude.sessions, ...cursor.sessions],
        observations: [...claude.observations, ...cursor.observations],
        summaries: [...claude.summaries, ...cursor.summaries],
        prompts: [...claude.prompts, ...cursor.prompts],
      };
      for (const platform of ["claude", "cursor"]) {
        const sessionId = store.createSDKSession(contentId, project, "Local prompt", undefined, platform);
        store.ensureMemorySessionIdRegistered(sessionId, `local-${platform}-memory`);
      }
      const restored = await importMemory(payload);
      expect(restored.stats).toMatchObject({
        sessionsSkipped: 2,
        observationsImported: 2,
        observationsRejected: 0,
        summariesImported: 2,
        summariesRejected: 0,
        promptsImported: 2,
        promptsRejected: 0,
      });
      for (const platform of ["claude", "cursor"]) {
        const memoryId = `local-${platform}-memory`;
        expect(store.getObservationsForSession(memoryId, platform).map((row) => row.title)).toEqual([
          `Recovered ${platform} knowledge`,
        ]);
        expect(store.getSummaryForSession(memoryId, platform)?.request).toBe(`Recovered ${platform} summary`);
      }
      expect(
        store.db
          .query(
            `
      SELECT s.platform_source, up.prompt_number FROM user_prompts up
      JOIN sdk_sessions s ON s.id = up.session_db_id ORDER BY s.platform_source
    `,
          )
          .all(),
      ).toEqual([
        { platform_source: "claude", prompt_number: 2 },
        { platform_source: "cursor", prompt_number: 2 },
      ]);
      expect(syncObservation.mock.calls.map((call) => [call[1], call[6]])).toEqual([
        ["local-claude-memory", "claude"],
        ["local-cursor-memory", "cursor"],
      ]);
      expect(store.db.query("SELECT count(*) AS n FROM sdk_sessions").get()).toEqual({ n: 2 });
      expect(store.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    });

    it("syncs an imported merged observation to Chroma with its merge target", async () => {
      const payload = exportedMemory();
      payload.observations[0].merged_into_project = "app";
      const restored = await importMemory(payload);
      expect(restored.stats).toMatchObject({
        observationsImported: 1,
        observationsRejected: 0,
      });
      expect(syncObservation).toHaveBeenCalledTimes(1);
      expect(
        (
          syncObservation.mock.calls[0][3] as {
            merged_into_project: string | null;
          }
        ).merged_into_project,
      ).toBe("app");
    });

    it("still rejects memories whose exported parent session is missing", async () => {
      const payload = exportedMemory();
      const restored = await importMemory({
        ...payload,
        sessions: [],
        prompts: [],
      });
      expect(restored.stats).toMatchObject({
        observationsImported: 0,
        observationsRejected: 1,
        summariesImported: 0,
        summariesRejected: 1,
      });
      expect(restored.rejected.observations[0].reason).toContain("FOREIGN KEY constraint failed");
      expect(restored.rejected.summaries[0].reason).toContain("FOREIGN KEY constraint failed");
      expect(store.db.query("SELECT count(*) AS n FROM sdk_sessions").get()).toEqual({ n: 0 });
      expect(syncObservation).not.toHaveBeenCalled();
    });
  });
});

describe("data-routes-platform-scoping.test.ts", () => {
  type Method = "get" | "post" | "delete";

  function captureRoute(routes: DataRoutes, method: Method, targetPath: string): (req: Request, res: Response) => void {
    let middleware: ((req: Request, res: Response, next: () => void) => void) | undefined;
    let handler: ((req: Request, res: Response) => void) | undefined;
    const register = mock((path: string, ...rest: any[]) => {
      if (path !== targetPath) return;
      if (rest.length === 1) {
        handler = rest[0];
      } else {
        middleware = rest[0];
        handler = rest[1];
      }
    });
    const app = {
      get: method === "get" ? register : mock(() => {}),
      post: method === "post" ? register : mock(() => {}),
      delete: method === "delete" ? register : mock(() => {}),
    };

    routes.setupRoutes(app as any);
    if (!handler) throw new Error(`Handler not registered for ${method.toUpperCase()} ${targetPath}`);

    return (req: Request, res: Response): void => {
      if (!middleware) {
        handler!(req, res);
        return;
      }
      let nextCalled = false;
      middleware(req, res, () => {
        nextCalled = true;
      });
      if (nextCalled) handler!(req, res);
    };
  }

  function makeResponse(): {
    res: Response;
    json: ReturnType<typeof mock>;
    status: ReturnType<typeof mock>;
  } {
    const json = mock(() => {});
    const res = {
      headersSent: false,
      json,
      status: mock((code: number) => {
        (res as any).statusCode = code;
        return res;
      }),
    } as any;
    return { res: res as Response, json, status: res.status };
  }

  function makeRequest(input: {
    body?: Record<string, unknown>;
    query?: Record<string, unknown>;
    params?: Record<string, string>;
    headers?: Record<string, string>;
  }): Request {
    const headers = Object.fromEntries(
      Object.entries(input.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
    );
    return {
      path: "/test",
      body: input.body ?? {},
      query: input.query ?? {},
      params: input.params ?? {},
      get: (name: string) => headers[name.toLowerCase()],
    } as any;
  }

  function insertPrompt(
    store: SessionStore,
    sessionDbId: number,
    contentSessionId: string,
    promptText: string,
    createdAtEpoch: number,
  ): number {
    const result = store.db
      .prepare(
        `
    INSERT INTO user_prompts
    (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
    VALUES (?, ?, ?, ?, ?, ?)
  `,
      )
      .run(sessionDbId, contentSessionId, 1, promptText, new Date(createdAtEpoch).toISOString(), createdAtEpoch);
    return Number(result.lastInsertRowid);
  }

  describe("DataRoutes platform-scoped hydration", () => {
    let store: SessionStore;
    let routes: DataRoutes;
    const project = "data-route-platform-scope";
    const contentSessionId = "shared-data-route-raw-id";
    const filePath = "src/shared-platform-file.ts";

    beforeEach(() => {
      store = new SessionStore(":memory:");
      routes = new DataRoutes(
        {} as any,
        { getSessionStore: () => store, getChromaSync: () => null } as any,
        {} as any,
        {} as any,
        {} as any,
        Date.now(),
      );
    });

    afterEach(() => {
      store.close();
    });

    function seedPlatformRows() {
      const baseEpoch = Date.UTC(2024, 2, 1, 0, 0, 0);
      const ids = {} as Record<"claude" | "cursor", { observationId: number; summaryId: number; promptId: number }>;
      for (const [platform, offset] of [
        ["claude", 0],
        ["cursor", 1_000],
      ] as const) {
        const sessionDbId = store.createSDKSession(
          contentSessionId,
          project,
          `${platform} prompt`,
          undefined,
          platform,
        );
        const memorySessionId = `${platform}-data-route-memory`;
        store.ensureMemorySessionIdRegistered(sessionDbId, memorySessionId);
        const epoch = baseEpoch + offset;
        const observation = store.storeObservation(
          memorySessionId,
          project,
          {
            type: "discovery",
            title: `${platform.toUpperCase()}_ROUTE_OBS`,
            subtitle: null,
            facts: [],
            narrative: `${platform} route observation`,
            concepts: [],
            files_read: [filePath],
            files_modified: [],
          },
          1,
          0,
          epoch,
        );
        const summary = store.storeSummary(
          memorySessionId,
          project,
          {
            request: `${platform.toUpperCase()}_ROUTE_SUMMARY`,
            investigated: "",
            learned: "",
            completed: "",
            next_steps: "",
            notes: null,
          },
          1,
          0,
          epoch,
        );
        ids[platform] = {
          observationId: observation.id,
          summaryId: summary.id,
          promptId: insertPrompt(store, sessionDbId, contentSessionId, `${platform.toUpperCase()}_ROUTE_PROMPT`, epoch),
        };
      }
      return ids;
    }

    it("scopes batch observations, summaries, prompts, and by-file results by platform", () => {
      const ids = seedPlatformRows();

      const batchHandler = captureRoute(routes, "post", "/api/observations/batch");
      const batchResponse = makeResponse();
      batchHandler(
        makeRequest({
          body: {
            ids: [ids.claude.observationId, ids.cursor.observationId],
            platform_source: "cursor",
          },
        }),
        batchResponse.res,
      );
      expect(batchResponse.json).toHaveBeenCalledWith([
        expect.objectContaining({
          id: ids.cursor.observationId,
          title: "CURSOR_ROUTE_OBS",
        }),
      ]);

      const sessionHandler = captureRoute(routes, "get", "/api/session/:id");
      const sessionResponse = makeResponse();
      sessionHandler(
        makeRequest({
          params: { id: String(ids.claude.summaryId) },
          query: { platformSource: "cursor" },
        }),
        sessionResponse.res,
      );
      expect(sessionResponse.status).toHaveBeenCalledWith(404);

      const promptHandler = captureRoute(routes, "get", "/api/prompt/:id");
      const promptResponse = makeResponse();
      promptHandler(
        makeRequest({
          params: { id: String(ids.claude.promptId) },
          query: { platform_source: "cursor" },
        }),
        promptResponse.res,
      );
      expect(promptResponse.status).toHaveBeenCalledWith(404);

      const byFileHandler = captureRoute(routes, "get", "/api/observations/by-file");
      const byFileResponse = makeResponse();
      byFileHandler(
        makeRequest({
          query: { path: filePath, projects: project },
          headers: { "x-platform-source": "cursor" },
        }),
        byFileResponse.res,
      );
      expect(byFileResponse.json).toHaveBeenCalledWith({
        observations: [
          expect.objectContaining({
            id: ids.cursor.observationId,
            title: "CURSOR_ROUTE_OBS",
          }),
        ],
        count: 1,
      });
    });

    it("scopes single observation lookup by requested platform", () => {
      const ids = seedPlatformRows();
      const handler = captureRoute(routes, "get", "/api/observation/:id");

      const mismatchResponse = makeResponse();
      handler(
        makeRequest({
          params: { id: String(ids.claude.observationId) },
          query: { platformSource: "cursor" },
        }),
        mismatchResponse.res,
      );
      expect(mismatchResponse.status).toHaveBeenCalledWith(404);

      const matchResponse = makeResponse();
      handler(
        makeRequest({
          params: { id: String(ids.cursor.observationId) },
          headers: { "x-claude-mem-platform-source": "cursor" },
        }),
        matchResponse.res,
      );
      expect(matchResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({
          id: ids.cursor.observationId,
          title: "CURSOR_ROUTE_OBS",
        }),
      );
    });
  });
});

describe("data-routes-processing-status.test.ts", () => {
  let loggerSpies: ReturnType<typeof spyOn>[] = [];

  // The observer health ledger lives under DATA_DIR, which is fixed when

  // src/shared/paths.ts loads, so an env redirect can't isolate it and other

  // test files leave a lastSuccessAt behind. Stub the read instead (#5374).

  let readHealthSpy: ReturnType<typeof spyOn>;

  let parkedCountSpy: ReturnType<typeof spyOn>;

  /**
   * BaseRouteHandler.wrapHandler returns a fire-and-forget `(req, res): void`
   * function — it does NOT await or return the inner async handler's promise.
   * So awaiting the wrapped handler's call resolves after only one microtask,
   * before the inner handler's own awaits (isAnySessionProcessing/
   * getTotalActiveWork) have run. `waitForJson()` instead resolves only once
   * `res.json(...)` is actually invoked, however many microtasks that takes.
   */

  function createMockReqRes(): {
    req: Partial<Request>;
    res: Partial<Response>;
    jsonSpy: ReturnType<typeof mock>;
    waitForJson: () => Promise<unknown>;
  } {
    let resolveJson!: (body: unknown) => void;
    const jsonCalled = new Promise<unknown>((resolve) => {
      resolveJson = resolve;
    });
    const jsonSpy = mock((body: unknown) => {
      resolveJson(body);
    });
    return {
      req: { path: "/api/processing-status", query: {} } as Partial<Request>,
      res: { json: jsonSpy } as unknown as Partial<Response>,
      jsonSpy,
      waitForJson: () => jsonCalled,
    };
  }

  describe("DataRoutes GET /api/processing-status — parkedSessions (#2756)", () => {
    beforeEach(() => {
      loggerSpies = [
        spyOn(logger, "info").mockImplementation(() => {}),
        spyOn(logger, "debug").mockImplementation(() => {}),
        spyOn(logger, "warn").mockImplementation(() => {}),
        spyOn(logger, "error").mockImplementation(() => {}),
        spyOn(logger, "failure").mockImplementation(() => {}),
      ];
      readHealthSpy = spyOn(observerHealth, "readObserverHealth").mockReturnValue(null);
      parkedCountSpy = spyOn(processRegistry, "getParkedSlotWaiterCount").mockReturnValue(0);
    });

    afterEach(() => {
      loggerSpies.forEach((spy) => spy.mockRestore());
      readHealthSpy.mockRestore();
      parkedCountSpy.mockRestore();
    });

    it.each([
      {
        label: "idle",
        lastSuccessAt: null,
        isProcessing: false,
        queueDepth: 0,
        abandoned: [],
        parked: 0,
        expired: 0,
      },
      {
        label: "successful store",
        lastSuccessAt: 1_793_895_791_087,
        isProcessing: false,
        queueDepth: 0,
        abandoned: [],
        parked: 0,
        expired: 0,
      },
      {
        label: "abandoned sessions",
        lastSuccessAt: null,
        isProcessing: true,
        queueDepth: 666,
        abandoned: [{ sessionDbId: 7, pendingCount: 666 }],
        parked: 0,
        expired: 0,
      },
      {
        label: "parked session",
        lastSuccessAt: null,
        isProcessing: true,
        queueDepth: 5,
        abandoned: [],
        parked: 1,
        expired: 0,
      },
      // Expired live inputs get no replay, so the running total is the only
      // signal that a parallel-session burst outran the observer (#6391).
      {
        label: "expired live inputs",
        lastSuccessAt: null,
        isProcessing: true,
        queueDepth: 3,
        abandoned: [],
        parked: 0,
        expired: 12,
      },
    ])(
      "reports $label alongside the processing fields",
      async ({ lastSuccessAt, isProcessing, queueDepth, abandoned, parked, expired }) => {
        if (lastSuccessAt !== null) {
          readHealthSpy.mockReturnValue({
            consecutiveFailures: 0,
            failingSinceAt: null,
            lastErrorAt: null,
            lastErrorMessage: null,
            lastErrorProvider: null,
            lastSuccessAt,
            quotaCooldown: null,
          });
        }
        parkedCountSpy.mockReturnValue(parked);
        const mockSessionManager = {
          isAnySessionProcessing: mock(() => Promise.resolve(isProcessing)),
          getTotalActiveWork: mock(() => Promise.resolve(queueDepth)),
          getAbandonedStallSessions: mock(() => abandoned),
          getExpiredObserverInputCount: mock(() => expired),
        };
        const routes = new DataRoutes(
          {} as any,
          {} as any,
          mockSessionManager as any,
          {} as any,
          {} as any,
          Date.now(),
        );
        const { req, res, waitForJson } = createMockReqRes();
        (routes as any).handleGetProcessingStatus(req as Request, res as Response);

        expect(await waitForJson()).toEqual({
          isProcessing,
          queueDepth,
          parkedSessions: parked,
          lastSuccessfulStoreAt: lastSuccessAt,
          abandonedStallSessions: abandoned,
          expiredObserverInputs: expired,
        });
      },
    );
  });
});

describe("data-routes-sessions-catalog.test.ts", () => {
  describe("GET /api/sessions", () => {
    let db: Database;
    let store: SessionStore;
    let handlers: Map<string, (req: Request, res: Response) => void>;

    beforeEach(() => {
      db = new Database(":memory:");
      store = new SessionStore(db);
      store.createSDKSession("content-catalog", "proj-catalog", "hi");
      store.createSDKSession("content-other", "proj-other", "hi", undefined, "codex");

      const routes = new DataRoutes(
        {} as any,
        { getSessionStore: () => store } as any,
        {} as any,
        {} as any,
        {} as any,
        Date.now(),
      );
      handlers = new Map();
      routes.setupRoutes({
        get: mock((path: string, handler: (req: Request, res: Response) => void) => {
          handlers.set(path, handler);
        }),
        post: mock(() => {}),
        delete: mock(() => {}),
      } as any);
    });

    afterEach(() => {
      db.close();
    });

    function callCatalogPage(query: Record<string, string>) {
      let responseBody: any;
      const response = {
        json(value: unknown) {
          responseBody = value;
          return this;
        },
      } as unknown as Response;
      handlers.get("/api/sessions")!({ query, get: () => undefined } as unknown as Request, response);
      return responseBody as {
        sessions: Array<{
          content_session_id: string;
          project: string;
          platform_source: string;
        }>;
        hasMore: boolean;
      };
    }

    function callCatalog(query: Record<string, string>) {
      return callCatalogPage(query).sessions;
    }

    it("returns the session catalog with each session's platform", () => {
      const sessions = callCatalog({});
      expect(sessions).toHaveLength(2);
      expect(sessions.find((s) => s.content_session_id === "content-catalog")).toMatchObject({
        project: "proj-catalog",
        platform_source: "claude",
      });
      expect(sessions.find((s) => s.content_session_id === "content-other")).toMatchObject({
        platform_source: "codex",
      });
    });

    it("filters by project and platform server-side, and honors a limit", () => {
      expect(callCatalog({ project: "proj-catalog" }).map((s) => s.content_session_id)).toEqual(["content-catalog"]);
      expect(callCatalog({ platformSource: "codex" }).map((s) => s.content_session_id)).toEqual(["content-other"]);
      expect(callCatalog({ limit: "1" })).toHaveLength(1);
    });

    it("pages through older sessions: hasMore until the offset passes the last one", () => {
      const first = callCatalogPage({ limit: "1" });
      expect(first.hasMore).toBe(true);
      const second = callCatalogPage({ limit: "1", offset: "1" });
      expect(second.sessions).toHaveLength(1);
      expect(second.sessions[0].content_session_id).not.toBe(first.sessions[0].content_session_id);
      expect(second.hasMore).toBe(false);
    });
  });
});

describe("data-routes-sessions-summary-title.test.ts", () => {
  type CatalogBody = {
    sessions: Array<{
      content_session_id: string;
      summary_title?: string | null;
      item_count: number;
    }>;
    hasMore: boolean;
  };

  it("GET /api/sessions titles each session by its newest summary, null when it has none", async () => {
    const store = new SessionStore(":memory:");
    const facade = { getSessionStore: () => store } as any;
    const app = express();
    new DataRoutes(new PaginationHelper(facade), facade, {} as any, {} as any, {} as any, Date.now()).setupRoutes(app);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });
    try {
      const empty = {
        investigated: "",
        learned: "",
        completed: "",
        next_steps: "",
        notes: null,
      };
      const titled = store.createSDKSession("titled-session", "Acme/Repo", "first");
      store.ensureMemorySessionIdRegistered(titled, "titled-memory");
      store.storeSummary("titled-memory", "Acme/Repo", { request: "Earlier ask", ...empty }, 1, 0, 1_000);
      store.storeSummary(
        "titled-memory",
        "Acme/Repo",
        { request: "  Ship the session titles  ", ...empty },
        2,
        0,
        2_000,
      );
      store.storeSummary("titled-memory", "Acme/Repo", { request: "   ", ...empty }, 3, 0, 3_000);
      const untitled = store.createSDKSession("untitled-session", "Acme/Repo", "second");
      store.ensureMemorySessionIdRegistered(untitled, "untitled-memory");
      store.db.prepare("UPDATE sdk_sessions SET started_at_epoch = started_at_epoch + 1 WHERE id = ?").run(untitled);

      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No owned HTTP listener");
      const url = `http://127.0.0.1:${address.port}`;

      const response = await fetch(`${url}/api/sessions?project=acme%2Frepo&limit=1`);
      expect(response.status).toBe(200);
      const first = (await response.json()) as CatalogBody;
      expect(first.hasMore).toBe(true);
      // Present as null, not missing: the viewer tells this worker from an older one by the field being there.
      expect(first.sessions).toEqual([
        expect.objectContaining({
          content_session_id: "untitled-session",
          summary_title: null,
          item_count: 0,
        }),
      ]);
      expect(Object.hasOwn(first.sessions[0], "summary_title")).toBe(true);

      const second = (await (
        await fetch(`${url}/api/sessions?project=acme%2Frepo&limit=1&offset=1`)
      ).json()) as CatalogBody;
      expect(second.hasMore).toBe(false);
      expect(second.sessions).toEqual([
        expect.objectContaining({
          content_session_id: "titled-session",
          summary_title: "Ship the session titles",
          item_count: 3,
        }),
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });
});

describe("data-routes-tool-uses.test.ts", () => {
  let loggerSpies: ReturnType<typeof spyOn>[] = [];

  function createMockReqRes(body: any, query: any = {}) {
    const jsonSpy = mock(() => {});
    const statusSpy = mock(() => ({ json: jsonSpy }));
    return {
      req: {
        body,
        path: "/test",
        query,
        headers: {},
      } as unknown as Partial<Request>,
      res: { json: jsonSpy, status: statusSpy } as unknown as Partial<Response>,
      jsonSpy,
      statusSpy,
    };
  }

  function captureChain(
    mockApp: any,
    method: "get" | "post",
    targetPath: string,
  ): (req: Request, res: Response) => void {
    let middleware: ((req: Request, res: Response, next: () => void) => void) | undefined;
    let handler: (req: Request, res: Response) => void;
    mockApp[method] = mock((path: string, ...rest: any[]) => {
      if (path !== targetPath) return;
      if (rest.length === 1) {
        handler = rest[0];
      } else {
        middleware = rest[0];
        handler = rest[1];
      }
    });
    return (req: Request, res: Response): void => {
      if (!middleware) {
        handler(req, res);
        return;
      }
      let nextCalled = false;
      middleware(req, res, () => {
        nextCalled = true;
      });
      if (nextCalled) handler(req, res);
    };
  }

  const SAMPLE_ROW = {
    id: 7,
    tool_use_id: "toolu_01",
    content_session_id: "session-a",
    memory_session_id: "memory-a",
    session_db_id: 1,
    project: "claude-mem",
    platform_source: "claude",
    tool_name: "Read",
    tool_input: '{"file_path":"/tmp/a.ts"}',
    tool_response: '{"ok":true}',
    cwd: "/workspace/claude-mem",
    prompt_number: 2,
    agent_type: null,
    agent_id: null,
    observation_id: 99,
    or_generation_id: "gen-abc",
    or_session_id: "job:session-a",
    content_hash: "deadbeefdeadbeef",
    created_at: "2026-09-07T00:00:00.000Z",
    created_at_epoch: 1757203200000,
  };

  describe("DataRoutes tool_uses (progressive disclosure layer 4)", () => {
    let routes: DataRoutes;
    let mockGetToolUsesByIds: ReturnType<typeof mock>;
    let mockQueryToolUses: ReturnType<typeof mock>;

    beforeEach(() => {
      loggerSpies = [
        spyOn(logger, "info").mockImplementation(() => {}),
        spyOn(logger, "debug").mockImplementation(() => {}),
        spyOn(logger, "warn").mockImplementation(() => {}),
        spyOn(logger, "error").mockImplementation(() => {}),
        spyOn(logger, "failure").mockImplementation(() => {}),
      ];

      mockGetToolUsesByIds = mock(() => [SAMPLE_ROW]);
      mockQueryToolUses = mock(() => [
        {
          ...SAMPLE_ROW,
          tool_input_bytes: Buffer.byteLength(SAMPLE_ROW.tool_input, "utf8"),
          tool_response_bytes: Buffer.byteLength(SAMPLE_ROW.tool_response, "utf8"),
        },
      ]);

      const mockDbManager = {
        getSessionStore: () => ({
          getToolUsesByIds: mockGetToolUsesByIds,
          queryToolUseIndex: mockQueryToolUses,
        }),
      };

      routes = new DataRoutes({} as any, mockDbManager as any, {} as any, {} as any, {} as any, Date.now());
    });

    afterEach(() => {
      loggerSpies.forEach((spy) => spy.mockRestore());
      mock.restore();
    });

    describe("POST /api/tool-uses/batch", () => {
      let handler: (req: Request, res: Response) => void;

      beforeEach(() => {
        const mockApp: any = {
          get: mock(() => {}),
          delete: mock(() => {}),
          use: mock(() => {}),
        };
        handler = captureChain(mockApp, "post", "/api/tool-uses/batch");
        routes.setupRoutes(mockApp as any);
      });

      it("accepts numeric ids", () => {
        const { req, res, jsonSpy } = createMockReqRes({ ids: [7, 8] });
        handler(req as Request, res as Response);

        expect(mockGetToolUsesByIds).toHaveBeenCalledWith([7, 8], expect.anything());
        expect(jsonSpy).toHaveBeenCalledWith([SAMPLE_ROW]);
      });

      it("accepts opaque tool_use_id strings", () => {
        const { req, res } = createMockReqRes({ ids: ["toolu_01", "toolu_02"] });
        handler(req as Request, res as Response);

        expect(mockGetToolUsesByIds).toHaveBeenCalledWith(["toolu_01", "toolu_02"], expect.anything());
      });

      it("coerces a comma-separated string", () => {
        const { req, res } = createMockReqRes({ ids: "toolu_01,toolu_02" });
        handler(req as Request, res as Response);

        expect(mockGetToolUsesByIds).toHaveBeenCalledWith(["toolu_01", "toolu_02"], expect.anything());
      });

      it("rejects a request with no ids — this route is never a full-table scan", () => {
        const { req, res, statusSpy } = createMockReqRes({});
        handler(req as Request, res as Response);

        expect(statusSpy).toHaveBeenCalledWith(400);
        expect(mockGetToolUsesByIds).not.toHaveBeenCalled();
      });

      it("returns [] for an empty ids array without touching the store", () => {
        const { req, res, jsonSpy } = createMockReqRes({ ids: [] });
        handler(req as Request, res as Response);

        expect(jsonSpy).toHaveBeenCalledWith([]);
        expect(mockGetToolUsesByIds).not.toHaveBeenCalled();
      });

      // `limit` only trims what comes back; it does not bound the number of ids
      // the query looks up. Cap the array as well.
      it("rejects more than 100 ids", () => {
        const ids = Array.from({ length: 101 }, (_, i) => i + 1);
        const { req, res, statusSpy } = createMockReqRes({ ids });
        handler(req as Request, res as Response);

        expect(statusSpy).toHaveBeenCalledWith(400);
        expect(mockGetToolUsesByIds).not.toHaveBeenCalled();
      });

      it("accepts exactly 100 ids", () => {
        const ids = Array.from({ length: 100 }, (_, i) => i + 1);
        const { req, res, jsonSpy } = createMockReqRes({ ids });
        handler(req as Request, res as Response);

        expect(mockGetToolUsesByIds).toHaveBeenCalledWith(ids, expect.anything());
        expect(jsonSpy).toHaveBeenCalled();
      });
    });

    describe("GET /api/tool-uses", () => {
      let handler: (req: Request, res: Response) => void;

      beforeEach(() => {
        const mockApp: any = {
          post: mock(() => {}),
          delete: mock(() => {}),
          use: mock(() => {}),
        };
        handler = captureChain(mockApp, "get", "/api/tool-uses");
        routes.setupRoutes(mockApp as any);
      });

      it("never returns tool_input / tool_response in the index listing", () => {
        const { req, res, jsonSpy } = createMockReqRes(undefined, {
          project: "claude-mem",
        });
        handler(req as Request, res as Response);

        const payload = (jsonSpy.mock.calls[0] as any[])[0];
        expect(payload.count).toBe(1);
        const [row] = payload.toolUses;
        expect(row).not.toHaveProperty("tool_input");
        expect(row).not.toHaveProperty("tool_response");
      });

      it("exposes identity + the Receipt join keys + size hints", () => {
        const { req, res, jsonSpy } = createMockReqRes(undefined, {});
        handler(req as Request, res as Response);

        const [row] = (jsonSpy.mock.calls[0] as any[])[0].toolUses;
        expect(row.tool_use_id).toBe("toolu_01");
        expect(row.tool_name).toBe("Read");
        expect(row.content_session_id).toBe("session-a");
        expect(row.or_generation_id).toBe("gen-abc");
        expect(row.or_session_id).toBe("job:session-a");
        expect(row.observation_id).toBe(99);
        expect(row.tool_input_bytes).toBe(Buffer.byteLength(SAMPLE_ROW.tool_input, "utf8"));
        expect(row.tool_response_bytes).toBe(Buffer.byteLength(SAMPLE_ROW.tool_response, "utf8"));
        // Receipt freeze: identity only, never dollars.
        expect(row).not.toHaveProperty("cost_usd");
      });

      it("passes session and tool_name filters through to the store", () => {
        const { req, res } = createMockReqRes(undefined, {
          session: "session-a",
          tool_name: "Read,Edit",
        });
        handler(req as Request, res as Response);

        expect(mockQueryToolUses).toHaveBeenCalledWith(
          expect.objectContaining({
            contentSessionId: "session-a",
            toolName: ["Read", "Edit"],
          }),
        );
      });

      it("passes epoch-ms date bounds through to the store", () => {
        const { req, res } = createMockReqRes(undefined, {
          dateStart: "1757203200000",
          dateEnd: "1757289600000",
        });
        handler(req as Request, res as Response);

        expect(mockQueryToolUses).toHaveBeenCalledWith(
          expect.objectContaining({
            dateStart: 1757203200000,
            dateEnd: 1757289600000,
          }),
        );
      });

      it("keeps short and decimal epoch-ms bounds as numbers", () => {
        const { req, res } = createMockReqRes(undefined, {
          dateStart: "0",
          dateEnd: "1757289600000.0",
        });
        handler(req as Request, res as Response);

        expect(mockQueryToolUses).toHaveBeenCalledWith(
          expect.objectContaining({
            dateStart: 0,
            dateEnd: 1757289600000,
          }),
        );
      });

      it("rejects a repeated date bound instead of dropping it", () => {
        const { req, res, statusSpy, jsonSpy } = createMockReqRes(undefined, {
          dateStart: ["1757203200000", "last-week"],
        });
        handler(req as Request, res as Response);

        expect(statusSpy).toHaveBeenCalledWith(400);
        expect((jsonSpy.mock.calls[0] as any[])[0].code).toBe("INVALID_DATE");
        expect(mockQueryToolUses).not.toHaveBeenCalled();
      });

      for (const bound of ["dateStart", "dateEnd"]) {
        it(`rejects a ${bound} that is not a date instead of listing every row`, () => {
          const { req, res, statusSpy, jsonSpy } = createMockReqRes(undefined, {
            [bound]: "last-week",
          });
          handler(req as Request, res as Response);

          expect(statusSpy).toHaveBeenCalledWith(400);
          expect((jsonSpy.mock.calls[0] as any[])[0].code).toBe("INVALID_DATE");
          expect(mockQueryToolUses).not.toHaveBeenCalled();
        });
      }
    });
  });
});

describe("data-tied-feed-order.test.ts", () => {
  async function withFeed(store: SessionStore, check: (url: string) => Promise<void>) {
    const facade = { getSessionStore: () => store } as any;
    const app = express();
    new DataRoutes(new PaginationHelper(facade), facade, {} as any, {} as any, {} as any, Date.now()).setupRoutes(app);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No owned HTTP listener");
    try {
      await check(`http://127.0.0.1:${address.port}`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("pages newest feed rows first when capture timestamps tie", async () => {
    const store = new SessionStore(":memory:");
    try {
      const sid = store.createSDKSession("tied-feed", "project", "fixture");
      store.ensureMemorySessionIdRegistered(sid, "tied-memory");
      for (let index = 1; index <= 3; index++) {
        store.storeObservation(
          "tied-memory",
          "project",
          {
            type: "discovery",
            title: `Observation ${index}`,
            subtitle: null,
            narrative: `Fact ${index}`,
            facts: [],
            concepts: [],
            files_read: [],
            files_modified: [],
          },
          index,
          0,
          1000,
        );
        store.storeSummary(
          "tied-memory",
          "project",
          {
            request: `Summary ${index}`,
            investigated: null,
            learned: null,
            completed: null,
            next_steps: null,
            notes: null,
          },
          index,
          0,
          1000,
        );
        const prompt = store.saveUserPrompt("tied-feed", index, `Prompt ${index}`, sid);
        store.db.run("UPDATE user_prompts SET created_at_epoch = 1000 WHERE id = ?", [prompt]);
      }
      await withFeed(store, async (url) => {
        for (const kind of ["observations", "summaries", "prompts"]) {
          const ids: number[] = [];
          for (let offset = 0; offset < 3; offset++) {
            const response = await fetch(`${url}/api/${kind}?project=project&limit=1&offset=${offset}`);
            expect(response.status).toBe(200);
            const page = (await response.json()) as {
              items: Array<{ id: number }>;
              hasMore: boolean;
            };
            expect(page.items).toHaveLength(1);
            expect(page.hasMore).toBe(offset < 2);
            ids.push(page.items[0].id);
          }
          expect(ids).toEqual([3, 2, 1]);
        }
      });
    } finally {
      store.close();
    }
  });
});

describe("dedup-resolve-route.test.ts", () => {
  const CFG = {
    cosineThreshold: 0.8,
    idfVetoDf: 10,
    minSharedTokens: 2,
    maxScan: 2000,
    maxBackfillRows: 50000,
  };

  let store: SessionStore;

  let server: Server;

  let endpoint: string;

  let candidateId: number;

  const previousEnabled = process.env.CLAUDE_MEM_DEDUP_ENABLED;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    new DedupRoutes({
      getSessionStore: () => store,
    } as unknown as DatabaseManager).setupRoutes(app);
    server = await new Promise<Server>((resolve) => {
      const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing owned listener");
    endpoint = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (server)
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    if (previousEnabled === undefined) delete process.env.CLAUDE_MEM_DEDUP_ENABLED;
    else process.env.CLAUDE_MEM_DEDUP_ENABLED = previousEnabled;
  });

  beforeEach(() => {
    process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
    store = new SessionStore(":memory:");
    const id = store.createSDKSession("c-p", "p", "prompt");
    store.updateMemorySessionId(id, "m-p");
    let t = Date.now();
    for (const title of [
      "build the worker service module",
      "worker build the service module",
      "distinct subject matter",
    ]) {
      store.storeObservation(
        "m-p",
        "p",
        {
          type: "discovery",
          title,
          subtitle: null,
          facts: [],
          narrative: `n-${title}`,
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
        0,
        t++,
      );
    }
    backfillProjectDedup(store.db, "p");
    sweepProjectCandidates(store.db, "p", CFG);
    candidateId = store.listDedupCandidates("p")[0].id;
  });

  afterEach(() => store.close());

  const resolve = (id: number | string, body: unknown) =>
    fetch(`${endpoint}/api/dedup/candidates/${id}/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  describe("POST /api/dedup/candidates/:id/resolve", () => {
    for (const status of ["distinct", "dismissed"] as const) {
      it(`records a ${status} verdict`, async () => {
        const response = await resolve(candidateId, { status });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          candidate: { id: candidateId, status },
        });
        expect(store.listDedupCandidates("p").find((c) => c.id === candidateId)?.status).toBe(status);
      });
    }

    it("rejects a status outside distinct and dismissed", async () => {
      for (const status of ["merged", "pending", "nope"]) {
        const response = await resolve(candidateId, { status });
        expect(response.status).toBe(400);
      }
      expect(store.listDedupCandidates("p").find((c) => c.id === candidateId)?.status).toBe("pending");
    });

    it("rejects a malformed id", async () => {
      const response = await resolve("abc", { status: "distinct" });
      expect(response.status).toBe(400);
    });

    it("returns 404 for an unknown candidate", async () => {
      const response = await resolve(999999, { status: "distinct" });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: "Dedup candidate not found",
      });
    });

    it("returns 409 while dedup is disabled and leaves the candidate pending", async () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "false";
      const response = await resolve(candidateId, { status: "distinct" });
      expect(response.status).toBe(409);
      expect(((await response.json()) as { error: string }).error).toBe("dedup_disabled");
      expect(store.listDedupCandidates("p").find((c) => c.id === candidateId)?.status).toBe("pending");
    });
  });

  describe("GET /api/dedup/candidates status filter", () => {
    it("returns only candidates with the requested status", async () => {
      store.resolveDedupCandidate(candidateId, "dismissed");
      const dismissed = (await (await fetch(`${endpoint}/api/dedup/candidates?status=dismissed`)).json()) as {
        candidates: Array<{ id: number }>;
      };
      expect(dismissed.candidates.map((c) => c.id)).toEqual([candidateId]);
      const pending = (await (await fetch(`${endpoint}/api/dedup/candidates?status=pending`)).json()) as {
        candidates: Array<{ id: number }>;
      };
      expect(pending.candidates.map((c) => c.id)).not.toContain(candidateId);
    });

    it("keeps listing every status without the filter", async () => {
      store.resolveDedupCandidate(candidateId, "dismissed");
      const all = (await (await fetch(`${endpoint}/api/dedup/candidates`)).json()) as {
        candidates: Array<{ id: number }>;
      };
      expect(all.candidates.map((c) => c.id)).toContain(candidateId);
    });

    it("rejects an unknown status filter", async () => {
      const response = await fetch(`${endpoint}/api/dedup/candidates?status=bogus`);
      expect(response.status).toBe(400);
    });
  });

  describe("GET /api/dedup/candidates limit", () => {
    // A float used to be bound straight into `LIMIT ?`, where SQLite throws
    // "datatype mismatch": the caller got a 500 that named neither the parameter
    // nor the endpoint.
    it("rejects a limit that is not a whole number", async () => {
      for (const limit of ["2.5", "abc", "-1", "1e3"]) {
        const response = await fetch(`${endpoint}/api/dedup/candidates?limit=${limit}`);
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          error: "limit must be a whole number",
        });
      }
    });

    // The fixture holds one candidate, so the cap is not observable in the
    // response. Recording the value the route hands the store proves it caps
    // instead of passing 100000 through to `LIMIT ?`.
    it("caps a whole number above the ceiling before it reaches the store", async () => {
      const seen: number[] = [];
      const real = store.listDedupCandidates.bind(store);
      (store as any).listDedupCandidates = (p: any, limit?: number, status?: any) => {
        seen.push(limit as number);
        return real(p, limit, status);
      };
      try {
        const response = await fetch(`${endpoint}/api/dedup/candidates?limit=100000`);
        expect(response.status).toBe(200);
        expect(seen).toEqual([500]);
      } finally {
        (store as any).listDedupCandidates = real;
      }
    });

    // Zero read as "not set" before this check and keeps doing so: only a value
    // that cannot be a whole number is an error now.
    it("keeps treating zero and an empty value as not set", async () => {
      for (const query of ["limit=0", "limit="]) {
        const response = await fetch(`${endpoint}/api/dedup/candidates?${query}`);
        expect(response.status).toBe(200);
        expect(await response.json()).toHaveProperty("candidates");
      }
    });
  });
});

describe("import-observation-dedup-index.test.ts", () => {
  const project = "restored-project";

  const observation = {
    type: "decision",
    title: "Restored Café decision",
    subtitle: null,
    narrative: "Keep the recorded decision",
    facts: [],
    concepts: [],
    files_read: ["src/main.ts"],
    files_modified: [],
  };

  function exported(name = "saved", platform = "claude", agent: Record<string, string> = {}) {
    const source = new SessionStore(":memory:");
    try {
      const session = source.createSDKSession(name, project, "Original prompt", undefined, platform);
      source.ensureMemorySessionIdRegistered(session, name);
      const row = source.storeObservation(name, project, { ...observation, ...agent }, 1, 0, 1_700_000_000_000);
      return {
        sessions: source.getSdkSessionsBySessionIds([name]),
        observations: source.getObservationsByIds([row.id]),
      };
    } finally {
      source.close();
    }
  }

  describe("restored observations participate in future deduplication", () => {
    let store: SessionStore;
    let server: Server;
    let baseUrl: string;
    let previous: string | undefined;

    beforeEach(async () => {
      previous = process.env.CLAUDE_MEM_DEDUP_ENABLED;
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      store = new SessionStore(":memory:");
      const app = express();
      app.use(express.json());
      new DataRoutes(
        {} as any,
        { getSessionStore: () => store, getChromaSync: () => null } as any,
        {} as any,
        {} as any,
        {} as any,
        Date.now(),
      ).setupRoutes(app);
      server = app.listen(0, "127.0.0.1");
      await once(server, "listening");
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      store.close();
      if (previous === undefined) delete process.env.CLAUDE_MEM_DEDUP_ENABLED;
      else process.env.CLAUDE_MEM_DEDUP_ENABLED = previous;
    });

    async function restore(payload: ReturnType<typeof exported>) {
      const response = await fetch(`${baseUrl}/api/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(response.status).toBe(200);
      return response.json();
    }

    function capture(name: string, platform = "claude", agent: Record<string, string> = {}, title = observation.title) {
      const session = store.createSDKSession(name, project, "Later prompt", undefined, platform);
      store.ensureMemorySessionIdRegistered(session, name);
      return store.storeObservation(name, project, {
        ...observation,
        title,
        ...agent,
      });
    }

    function importedId(memory = "saved"): number {
      return (store.db.query("SELECT id FROM observations WHERE memory_session_id = ?").get(memory) as { id: number })
        .id;
    }

    it("reuses an imported canonical row on the next session and counts the restored document once", async () => {
      const payload = exported();
      expect((await restore(payload)).stats.observationsImported).toBe(1);
      const id = importedId();
      const later = capture("later", "claude", {}, "RESTORED Cafe\u0301 decision.");
      expect(later).toMatchObject({ id, mergedIntoExisting: true });
      expect(store.db.query("SELECT occurrence_count FROM observations WHERE id = ?").get(id)).toEqual({
        occurrence_count: 2,
      });
      expect(store.db.query("SELECT doc_count FROM dedup_meta WHERE project = ?").get(project)).toEqual({
        doc_count: 1,
      });
      expect(store.db.query("SELECT df FROM token_df WHERE project = ? AND token = 'restored'").get(project)).toEqual({
        df: 1,
      });
      expect(store.getObservationById(id)?.narrative).toBe(observation.narrative);
    });

    it("builds the title key while disabled, as ordinary capture does", async () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "false";
      await restore(exported());
      const id = importedId();
      expect(store.db.query("SELECT count(*) AS n FROM dedup_meta").get()).toEqual({ n: 0 });
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      expect(capture("later")).toMatchObject({ id, mergedIntoExisting: true });
    });

    it("preserves historical duplicate rows and keeps model counts unchanged on import replay", async () => {
      const first = exported("first");
      const second = exported("second");
      const payload = {
        sessions: [...first.sessions, ...second.sessions],
        observations: [...first.observations, ...second.observations],
      };
      expect((await restore(payload)).stats.observationsImported).toBe(2);
      expect((await restore(payload)).stats.observationsSkipped).toBe(2);
      expect(store.db.query("SELECT count(*) AS n FROM observations").get()).toEqual({ n: 2 });
      expect(store.db.query("SELECT doc_count FROM dedup_meta WHERE project = ?").get(project)).toEqual({
        doc_count: 2,
      });
      expect(store.db.query("SELECT df FROM token_df WHERE project = ? AND token = 'restored'").get(project)).toEqual({
        df: 2,
      });
      expect(capture("later")).toMatchObject({
        id: importedId("first"),
        mergedIntoExisting: true,
      });
    });

    it("derives the platform and agent scope from the restored row and its actual parent", async () => {
      const payload = exported("saved", "cursor", {
        agent_id: "saved-agent",
        agent_type: "Explore",
      });
      (payload.observations[0] as any).platform_source = "claude";
      await restore(payload);
      const id = importedId();
      expect(
        capture("other-platform", "claude", {
          agent_id: "new-agent",
          agent_type: "Explore",
        }).id,
      ).not.toBe(id);
      expect(capture("main-agent", "cursor").id).not.toBe(id);
      expect(
        capture("same-scope", "cursor", {
          agent_id: "another-agent",
          agent_type: "Plan",
        }),
      ).toMatchObject({ id, mergedIntoExisting: true });
    });

    it.each([
      [123, "123"],
      [true, "1"],
    ] as const)("indexes the SQLite text representation of legacy title %s", async (value, title) => {
      const payload = exported();
      (payload.observations[0] as any).title = value;
      expect((await restore(payload)).stats.observationsImported).toBe(1);
      expect(capture("later", "claude", {}, title)).toMatchObject({
        id: importedId(),
        mergedIntoExisting: true,
      });
    });

    it("retains a historical untitled row without giving it a merging key", async () => {
      const payload = exported();
      payload.observations[0].title = null;
      expect((await restore(payload)).stats.observationsImported).toBe(1);
      expect(store.db.query("SELECT title, title_norm_key FROM observations").get()).toEqual({
        title: null,
        title_norm_key: null,
      });
    });
  });
});

describe("import-prompt-row-identities.test.ts", () => {
  it("keeps distinct native receipts with identical preview, timestamp and turn number", () => {
    const source = new SessionStore(":memory:");
    const target = new SessionStore(":memory:");
    try {
      const sid = source.createSDKSession("native-session", "prompt-project", "Opening");
      const hash = createHash("sha256").update("Same preview").digest("hex");
      const ids = ["first-receipt", "second-receipt"].map((key) =>
        source.saveUserPrompt("native-session", 1, "Same preview", sid, key, hash, 1000),
      );
      target.importSdkSession(source.getSdkSessionsBySessionIds([], ids)[0]);
      const prompts = source.getUserPromptsByIds(ids);
      for (const row of prompts) expect(target.importUserPrompt(row).imported).toBe(true);
      for (const row of prompts) expect(target.importUserPrompt(row).imported).toBe(false);
      expect(target.db.query("SELECT native_prompt_id FROM user_prompts ORDER BY native_prompt_id").all()).toEqual([
        { native_prompt_id: "first-receipt" },
        { native_prompt_id: "second-receipt" },
      ]);
    } finally {
      source.close();
      target.close();
    }
  });

  function importPair(seed: (target: SessionStore, sid: number) => number) {
    const target = new SessionStore(":memory:");
    const sid = target.createSDKSession("receipt-session", "prompt-project", "Opening");
    const existingId = seed(target, sid);
    const [stored] = target.getUserPromptsByIds([existingId]);
    return { target, stored, existingId };
  }

  it("skips a known native receipt even when its time or text differs, instead of failing the import", () => {
    const { target, stored, existingId } = importPair((store, sid) =>
      store.saveUserPrompt("receipt-session", 1, "Captured here", sid, "receipt-x", "hash-x", 1),
    );
    try {
      // The same native prompt captured on another device: a different time and a redacted text.
      expect(
        target.importUserPrompt({
          ...stored,
          created_at_epoch: 2,
          prompt_text: "Captured there",
        }),
      ).toEqual({ imported: false, id: existingId });
      expect(target.db.query("SELECT COUNT(*) AS n FROM user_prompts").get()).toEqual({ n: 1 });
    } finally {
      target.close();
    }
  });

  it("skips an export taken before receipts when the matching row has gained one since", () => {
    const { target, stored, existingId } = importPair((store, sid) =>
      store.saveUserPrompt("receipt-session", 1, "Same ask", sid, "receipt-y", "hash-y", 5),
    );
    try {
      expect(
        target.importUserPrompt({
          ...stored,
          native_prompt_id: null,
          native_prompt_hash: null,
        }),
      ).toEqual({ imported: false, id: existingId });
      expect(target.db.query("SELECT COUNT(*) AS n FROM user_prompts").get()).toEqual({ n: 1 });
    } finally {
      target.close();
    }
  });
});

describe("logs-effective-data-dir.test.ts", () => {
  // The logger writes to paths.logsDir(), which honors CLAUDE_MEM_DATA_DIR saved

  // in ~/.claude-mem/settings.json. GET /api/logs (the viewer's Console) must

  // read the same file. Runs in a subprocess so HOME and the import-time data

  // dir resolution are isolated from this test process.

  const FIXED_NOW = Date.parse("2026-03-14T12:00:00.000Z");

  const fixture = String.raw`
  // Pin the clock so the route's "today" matches the fixture's file name.
  Date.now = () => ${FIXED_NOW};
  const RealDate = Date;
  globalThis.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [${FIXED_NOW}])); } };
  import { LogsRoutes } from './src/services/worker/http/routes/LogsRoutes.ts';
  const handlers = {};
  new LogsRoutes().setupRoutes({ get: (p, h) => { handlers[p] = h; }, post: (p, h) => { handlers[p] = h; } });
  const body = await new Promise((resolve, reject) => {
    const res = { status() { return this; }, json: resolve };
    handlers['/api/logs']({ query: {} }, res, reject);
  });
  console.log(JSON.stringify(body));
`;

  describe("GET /api/logs data directory", () => {
    it("reads today's log from a CLAUDE_MEM_DATA_DIR saved in settings.json", () => {
      const root = mkdtempSync(join(tmpdir(), "cm-logs-data-dir-"));
      try {
        const home = join(root, "home");
        const dataDir = join(root, "custom-data");
        mkdirSync(join(home, ".claude-mem"), { recursive: true });
        writeFileSync(join(home, ".claude-mem", "settings.json"), JSON.stringify({ CLAUDE_MEM_DATA_DIR: dataDir }));
        mkdirSync(join(dataDir, "logs"), { recursive: true });
        const day = new Date(FIXED_NOW).toISOString().split("T")[0];
        const logFile = join(dataDir, "logs", `claude-mem-${day}.log`);
        writeFileSync(logFile, "[INFO ] [SYSTEM] worker line\n");

        const env: Record<string, string | undefined> = {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
        };
        delete env.CLAUDE_MEM_DATA_DIR;
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../../../.."),
          env,
          stdout: "pipe",
          stderr: "pipe",
        });
        if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
        const body = JSON.parse(new TextDecoder().decode(run.stdout).trim().split("\n").at(-1)!);

        expect(body.path).toBe(logFile);
        expect(body.exists).toBe(true);
        expect(body.logs).toContain("worker line");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

describe("memory-routes.test.ts", () => {
  let loggerSpies: ReturnType<typeof spyOn>[] = [];

  function createMockReqRes(body: any): {
    req: Partial<Request>;
    res: Partial<Response>;
    jsonSpy: ReturnType<typeof mock>;
    statusSpy: ReturnType<typeof mock>;
  } {
    const jsonSpy = mock(() => {});
    const statusSpy = mock(() => ({ json: jsonSpy }));
    return {
      req: { body, path: "/api/memory/save", query: {} } as Partial<Request>,
      res: { json: jsonSpy, status: statusSpy } as unknown as Partial<Response>,
      jsonSpy,
      statusSpy,
    };
  }

  function captureChain(mockApp: any, targetPath: string): (req: Request, res: Response) => void {
    let middleware: ((req: Request, res: Response, next: () => void) => void) | undefined;
    let handler: ((req: Request, res: Response) => void) | undefined;
    mockApp.post = mock((path: string, ...rest: any[]) => {
      if (path !== targetPath) return;
      if (rest.length === 1) {
        handler = rest[0];
      } else {
        middleware = rest[0];
        handler = rest[1];
      }
    });
    return (req: Request, res: Response): void => {
      if (!middleware) {
        handler!(req, res);
        return;
      }
      let nextCalled = false;
      middleware(req, res, () => {
        nextCalled = true;
      });
      if (nextCalled) handler!(req, res);
    };
  }

  describe("MemoryRoutes — POST /api/memory/save (#2116)", () => {
    let routes: MemoryRoutes;
    let mockStoreObservation: ReturnType<typeof mock>;
    let mockGetOrCreateManualSession: ReturnType<typeof mock>;
    let storeObservationCalls: any[][] = [];

    beforeEach(() => {
      loggerSpies = [
        spyOn(logger, "info").mockImplementation(() => {}),
        spyOn(logger, "debug").mockImplementation(() => {}),
        spyOn(logger, "warn").mockImplementation(() => {}),
        spyOn(logger, "error").mockImplementation(() => {}),
        spyOn(logger, "failure").mockImplementation(() => {}),
      ];

      storeObservationCalls = [];
      mockStoreObservation = mock((...args: any[]) => {
        storeObservationCalls.push(args);
        return { id: 42, createdAtEpoch: 1234567890 };
      });
      mockGetOrCreateManualSession = mock((project: string, _platformSource?: string) => `manual-${project}`);

      const mockDbManager = {
        getSessionStore: () => ({
          storeObservation: mockStoreObservation,
          getOrCreateManualSession: mockGetOrCreateManualSession,
        }),
        getChromaSync: () => null,
      };

      routes = new MemoryRoutes(mockDbManager as any, "claude-mem");
    });

    afterEach(() => {
      loggerSpies.forEach((spy) => spy.mockRestore());
      mock.restore();
    });

    function buildHandler(): (req: Request, res: Response) => void {
      const mockApp: any = {
        get: mock(() => {}),
        delete: mock(() => {}),
        use: mock(() => {}),
      };
      const handler = captureChain(mockApp, "/api/memory/save");
      routes.setupRoutes(mockApp as any);
      return handler;
    }

    it("persists arbitrary metadata as JSON-encoded string", () => {
      const handler = buildHandler();
      const metadata = {
        obsidian_note: "Atom — Test",
        claude_mem_version: "12.4.4",
        custom_key: "value",
      };
      const { req, res } = createMockReqRes({ text: "hello", metadata });
      handler(req as Request, res as Response);

      expect(mockStoreObservation).toHaveBeenCalledTimes(1);
      const observationArg = storeObservationCalls[0][2];
      expect(observationArg.metadata).toBe(JSON.stringify(metadata));
    });

    it("passes metadata: null when none provided", () => {
      const handler = buildHandler();
      const { req, res } = createMockReqRes({ text: "hello" });
      handler(req as Request, res as Response);

      const observationArg = storeObservationCalls[0][2];
      expect(observationArg.metadata).toBeNull();
    });

    it("uses top-level project when present", () => {
      const handler = buildHandler();
      const { req, res } = createMockReqRes({
        text: "hello",
        project: "top-level-project",
        metadata: { project: "metadata-project" },
      });
      handler(req as Request, res as Response);

      expect(mockGetOrCreateManualSession).toHaveBeenCalledWith("top-level-project", undefined);
      expect(storeObservationCalls[0][1]).toBe("top-level-project");
    });

    it("falls back to metadata.project when top-level project is omitted (#2116)", () => {
      const handler = buildHandler();
      const { req, res } = createMockReqRes({
        text: "hello",
        metadata: { project: "my-custom-project" },
      });
      handler(req as Request, res as Response);

      expect(mockGetOrCreateManualSession).toHaveBeenCalledWith("my-custom-project", undefined);
      expect(storeObservationCalls[0][1]).toBe("my-custom-project");
    });

    it("falls back to defaultProject when no project supplied anywhere", () => {
      const handler = buildHandler();
      const { req, res } = createMockReqRes({ text: "hello" });
      handler(req as Request, res as Response);

      expect(mockGetOrCreateManualSession).toHaveBeenCalledWith("claude-mem", undefined);
      expect(storeObservationCalls[0][1]).toBe("claude-mem");
    });

    it("honors metadata.platformSource on manual save", () => {
      const handler = buildHandler();
      const { req, res } = createMockReqRes({
        text: "hello from cursor",
        metadata: { platformSource: "cursor" },
      });
      handler(req as Request, res as Response);

      expect(mockGetOrCreateManualSession).toHaveBeenCalledWith("claude-mem", "cursor");
    });

    it("rejects unknown top-level fields with HTTP 400 (no silent drop)", () => {
      const handler = buildHandler();
      const { req, res, statusSpy } = createMockReqRes({
        text: "hello",
        foo: "bar",
      });
      handler(req as Request, res as Response);

      expect(statusSpy).toHaveBeenCalledWith(400);
      expect(mockStoreObservation).not.toHaveBeenCalled();
    });

    it("rejects empty/missing text with HTTP 400", () => {
      const handler = buildHandler();
      const { req, res, statusSpy } = createMockReqRes({});
      handler(req as Request, res as Response);

      expect(statusSpy).toHaveBeenCalledWith(400);
      expect(mockStoreObservation).not.toHaveBeenCalled();
    });

    it("falls back to a text-derived title when the title is whitespace-only", () => {
      const handler = buildHandler();
      const { req, res } = createMockReqRes({
        text: "the memory body text",
        title: "   ",
      });
      handler(req as Request, res as Response);

      expect(mockStoreObservation).toHaveBeenCalledTimes(1);
      // A whitespace-only title must not reach storeObservation (it would throw); use the text.
      expect(storeObservationCalls[0][2].title).toBe("the memory body text");
    });

    it("uses the provided title (trimmed) when it has content", () => {
      const handler = buildHandler();
      const { req, res } = createMockReqRes({
        text: "body",
        title: "  My Title  ",
      });
      handler(req as Request, res as Response);

      expect(storeObservationCalls[0][2].title).toBe("My Title");
    });
  });
});

describe("native-prompt-init.test.ts", () => {
  async function createRealSessionFixture() {
    const dir = mkdtempSync(join(tmpdir(), "cmem-native-http-"));
    const store = new SessionStore(join(dir, "sessions.sqlite"));
    const dbManager = {
      getSessionStore: () => store,
      getSessionById: (id: number) => {
        const row = store.getSessionById(id);
        if (!row) throw new Error("Fixture session missing");
        return row;
      },

      getChromaSync: () => undefined,
    };
    const manager = new SessionManager(dbManager as any);
    const starts: {
      source: string;
      promptNumber?: number;
      userPrompt?: string;
    }[] = [];
    const broadcaster = {
      broadcastNewPrompt() {},
      broadcastSessionStarted() {},
      broadcastObservationQueued() {},
      broadcastSummarizeQueued() {},
    };
    const routes = new SessionRoutes(
      manager,
      dbManager as any,
      {} as any,
      {} as any,
      broadcaster as any,
      {} as any,
      {} as any,
    );
    routes.ensureGeneratorRunning = async (id, source) => {
      const session = manager.getSession(id);
      starts.push({
        source,
        promptNumber: session?.lastPromptNumber,
        userPrompt: session?.userPrompt,
      });
    };
    setIngestContext({
      sessionManager: manager,
      dbManager: dbManager as any,
      eventBroadcaster: broadcaster as any,
      ensureGeneratorRunning: (id, source) => routes.ensureGeneratorRunning(id, source),
    });
    const app = express();
    app.use(express.json());
    routes.setupRoutes(app);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address() as { port: number };
    const post = async (route: string, body: object) => {
      const response = await fetch("http://127.0.0.1:" + address.port + "/api/sessions/" + route, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as any };
    };
    const init = (nativePromptId: string, prompt: string) =>
      post("init", {
        contentSessionId: "recovery-session",
        project: "fixture",
        platformSource: "hermes",
        nativePromptId,
        prompt,
      });
    const observe = (toolUseId: string) =>
      post("observations", {
        contentSessionId: "recovery-session",
        platformSource: "hermes",
        tool_name: "Read",
        tool_input: { file_path: join(dir, "fixture.txt") },
        tool_response: "fixture marker",
        cwd: dir,
        tool_use_id: toolUseId,
      });
    const summarize = () =>
      post("summarize", {
        contentSessionId: "recovery-session",
        platformSource: "hermes",
        last_assistant_message: "Real second-turn summary",
        cwd: dir,
      });
    return {
      store,
      manager,
      starts,
      init,
      observe,
      summarize,
      close: async () => {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
        store.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  describe("native prompt init HTTP contract", () => {
    it("acknowledges native retries, preserves repeated equal turns, and validates IDs and conflicting bodies", async () => {
      const store = new SessionStore(":memory:");
      const promptWrites: string[] = [];
      const unsubscribe = onContextInvalidation((event) => {
        if (event.changes?.kinds.includes("prompt")) {
          expect(store.db.inTransaction).toBe(false);
          promptWrites.push(event.reason);
        }
      });
      const active = new Map<number, any>();
      const manager = {
        getSession: (id: number) => active.get(id),
        initializeSession: (id: number, _prompt: string, promptNumber: number) => {
          const row = store.getSessionById(id)!;
          const session = {
            contentSessionId: row.content_session_id,
            project: row.project,
            lastPromptNumber: promptNumber,
          };
          active.set(id, session);
          return session;
        },
        getMessageBuffer: () => ({ getPendingCount: () => 0 }),
      };
      const routes = new SessionRoutes(
        manager as any,
        {
          getSessionStore: () => store,

          getChromaSync: () => undefined,
        } as any,
        {} as any,
        {} as any,
        { broadcastNewPrompt() {}, broadcastSessionStarted() {} } as any,
        {} as any,
        {} as any,
      );
      const app = express();
      app.use(express.json({ limit: "1mb" }));
      routes.setupRoutes(app);
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const address = server.address() as { port: number };
      const init = async (body: any) => {
        const response = await fetch("http://127.0.0.1:" + address.port + "/api/sessions/init", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: (await response.json()) as any };
      };
      try {
        const capability = await fetch("http://127.0.0.1:" + address.port + "/api/sessions/native-prompt-capability");
        expect(capability.status).toBe(200);
        expect(await capability.json()).toEqual({ nativePromptId: 1 });
        expect(store.db.query("SELECT COUNT(*) AS count FROM sdk_sessions").get()).toEqual({ count: 0 });
        const base = {
          contentSessionId: "real-session",
          project: "fixture",
          prompt: "repeat me",
          platformSource: "hermes",
        };
        const first = await init({ ...base, nativePromptId: "native-1" });
        const second = await init({ ...base, nativePromptId: "native-2" });
        expect(promptWrites).toEqual(["saveNativeUserPrompt", "saveNativeUserPrompt"]);
        expect(first.body.nativePromptId).toBe("native-1");
        expect(first.body.nativePromptCurrent).toBe(true);
        expect(second.body.nativePromptCurrent).toBe(true);
        expect(second.body.promptNumber).toBe(first.body.promptNumber + 1);
        const retry = await init({ ...base, nativePromptId: "native-1" });
        expect(retry.body).toMatchObject({
          skipped: true,
          reason: "duplicate",
          nativePromptId: "native-1",
          nativePromptCurrent: false,
          promptNumber: first.body.promptNumber,
        });
        expect(
          (
            await init({
              ...base,
              nativePromptId: "native-1",
              prompt: "different",
            })
          ).status,
        ).toBe(409);
        for (const nativePromptId of ["", "white space", "x".repeat(257), "a\u0000"]) {
          expect((await init({ ...base, nativePromptId })).status).toBe(400);
        }
        const other = await init({
          ...base,
          contentSessionId: "another-session",
          nativePromptId: "native-1",
        });
        expect(promptWrites).toHaveLength(3);
        expect(other.body.skipped).toBe(false);
        expect(other.body.sessionDbId).not.toBe(first.body.sessionDbId);
        const privateTurn = await init({
          ...base,
          prompt: "<private>hidden</private>",
          nativePromptId: "private-turn",
        });
        expect(privateTurn.body.reason).toBe("private");
        expect(store.getPromptNumberFromUserPrompts("real-session", first.body.sessionDbId)).toBe(2);
        const longPrompt = "x".repeat(270_000);
        expect(
          (
            await init({
              ...base,
              nativePromptId: "long-ask",
              prompt: longPrompt + "first",
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await init({
              ...base,
              nativePromptId: "long-ask",
              prompt: longPrompt + "different",
            })
          ).status,
        ).toBe(409);
        const legacy = await init({ ...base, prompt: "legacy text" });
        const legacyRetry = await init({ ...base, prompt: "legacy text" });
        expect(legacyRetry.body.reason).toBe("duplicate");
        expect(legacyRetry.body.promptNumber).toBe(legacy.body.promptNumber);
        expect(promptWrites).toEqual([
          "saveNativeUserPrompt",
          "saveNativeUserPrompt",
          "saveNativeUserPrompt",
          "saveNativeUserPrompt",
          "saveUserPrompt",
        ]);
      } finally {
        unsubscribe();
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
        store.close();
      }
    });

    it("broadcasts and vector-syncs each turn's own prompt when two native turns are saved in the same millisecond", async () => {
      const store = new SessionStore(":memory:");
      const active = new Map<number, any>();
      const manager = {
        getSession: (id: number) => active.get(id),
        initializeSession: (id: number, _prompt: string, promptNumber: number) => {
          const row = store.getSessionById(id)!;
          const session = {
            contentSessionId: row.content_session_id,
            project: row.project,
            lastPromptNumber: promptNumber,
          };
          active.set(id, session);
          return session;
        },
        getMessageBuffer: () => ({ getPendingCount: () => 0 }),
      };
      const broadcast: { id: number; prompt_text: string }[] = [];
      const synced: { id: number; text: string }[] = [];
      const routes = new SessionRoutes(
        manager as any,
        {
          getSessionStore: () => store,

          getChromaSync: () => ({
            syncUserPrompt: async (id: number, _memorySessionId: unknown, _project: unknown, text: string) => {
              synced.push({ id, text });
            },
          }),
        } as any,
        {} as any,
        {} as any,
        {
          broadcastNewPrompt(prompt: { id: number; prompt_text: string }) {
            broadcast.push({ id: prompt.id, prompt_text: prompt.prompt_text });
          },
          broadcastSessionStarted() {},
        } as any,
        {} as any,
        {} as any,
      );
      routes.ensureGeneratorRunning = async () => {};
      const app = express();
      app.use(express.json());
      routes.setupRoutes(app);
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const address = server.address() as { port: number };
      const init = async (nativePromptId: string, prompt: string) =>
        (
          await fetch("http://127.0.0.1:" + address.port + "/api/sessions/init", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contentSessionId: "rapid-session",
              project: "fixture",
              platformSource: "hermes",
              nativePromptId,
              prompt,
            }),
          })
        ).status;
      setSystemTime(new Date("2026-10-05T11:00:00.000Z"));
      try {
        expect(await init("rapid-1", "FIRST RAPID PROMPT")).toBe(200);
        expect(await init("rapid-2", "SECOND RAPID PROMPT")).toBe(200);
        const rows = store.db.query("SELECT id, prompt_text, created_at_epoch FROM user_prompts ORDER BY id").all() as {
          id: number;
          prompt_text: string;
          created_at_epoch: number;
        }[];
        expect(rows.map((row) => row.prompt_text)).toEqual(["FIRST RAPID PROMPT", "SECOND RAPID PROMPT"]);
        expect(rows[0]!.created_at_epoch).toBe(rows[1]!.created_at_epoch);
        const own = rows.map((row) => ({
          id: row.id,
          prompt_text: row.prompt_text,
        }));
        expect(broadcast).toEqual(own);
        expect(synced).toEqual(own.map((row) => ({ id: row.id, text: row.prompt_text })));
      } finally {
        setSystemTime();
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
        store.close();
      }
    });

    it("repairs live context on retry after the real prompt claim commits but initialization fails", async () => {
      const fixture = await createRealSessionFixture();
      const { store, manager, starts } = fixture;
      const initialize = manager.initializeSession.bind(manager);
      try {
        const first = await fixture.init("turn-1", "FIRST REAL PROMPT");
        expect(first.status).toBe(200);
        const sid = first.body.sessionDbId;
        let failOnce = true;
        manager.initializeSession = (...args) => {
          if (args[0] === sid && failOnce) {
            failOnce = false;
            throw new Error("Injected failure after durable prompt claim");
          }
          return initialize(...args);
        };
        const ask = "/SECOND REAL PROMPT <private>fixture private text</private>";
        expect((await fixture.init("turn-2", ask)).status).toBe(500);
        expect(store.getPromptNumberFromUserPrompts("recovery-session", sid)).toBe(2);
        expect(manager.getSession(sid)).toMatchObject({
          lastPromptNumber: 1,
          userPrompt: "FIRST REAL PROMPT",
        });

        const retry = await fixture.init("turn-2", ask);
        expect(retry).toMatchObject({
          status: 200,
          body: {
            skipped: true,
            reason: "duplicate",
            nativePromptId: "turn-2",
            nativePromptCurrent: true,
            promptNumber: 2,
            contextInjected: true,
          },
        });
        expect(manager.getSession(sid)).toMatchObject({
          lastPromptNumber: 2,
          userPrompt: "SECOND REAL PROMPT",
          project: "fixture",
        });
        expect(store.getPromptNumberFromUserPrompts("recovery-session", sid)).toBe(2);
        expect(starts).toHaveLength(1);

        expect(await fixture.observe("real-tool-2")).toEqual({
          status: 200,
          body: { status: "queued" },
        });
        expect(await fixture.summarize()).toEqual({
          status: 200,
          body: { status: "queued" },
        });
        const indexed = store.db
          .query("SELECT tool_use_id, prompt_number FROM tool_uses WHERE tool_use_id = ?")
          .get("real-tool-2");
        expect(indexed).toEqual({ tool_use_id: "real-tool-2", prompt_number: 2 });
        const buffered = manager.getMessageBuffer().getMessagesByIds(sid, [1, 2]);
        expect(
          buffered.map((message) => ({
            type: message.type,
            prompt_number: message.prompt_number,
            toolUseId: message.toolUseId,
          })),
        ).toEqual([
          { type: "observation", prompt_number: 2, toolUseId: "real-tool-2" },
          { type: "summarize", prompt_number: 2, toolUseId: undefined },
        ]);
        expect(starts.slice(1)).toEqual([
          {
            source: "observation",
            promptNumber: 2,
            userPrompt: "SECOND REAL PROMPT",
          },
          {
            source: "summarize",
            promptNumber: 2,
            userPrompt: "SECOND REAL PROMPT",
          },
        ]);
      } finally {
        manager.initializeSession = initialize;
        await fixture.close();
      }
    });

    it("does not downgrade newer live context when an earlier durable receipt is retried", async () => {
      const fixture = await createRealSessionFixture();
      const { store, manager } = fixture;
      const initialize = manager.initializeSession.bind(manager);
      try {
        const first = await fixture.init("turn-1", "FIRST REAL PROMPT");
        const sid = first.body.sessionDbId;
        manager.initializeSession = () => {
          throw new Error("Injected failure after prompt 2 claim");
        };
        expect((await fixture.init("turn-2", "SECOND REAL PROMPT")).status).toBe(500);
        manager.initializeSession = initialize;
        const third = await fixture.init("turn-3", "THIRD REAL PROMPT");
        expect(third.body.promptNumber).toBe(3);

        let reinitializations = 0;
        manager.initializeSession = (...args) => {
          reinitializations++;
          return initialize(...args);
        };
        const older = await fixture.init("turn-2", "SECOND REAL PROMPT");
        expect(older).toMatchObject({
          status: 200,
          body: {
            reason: "duplicate",
            nativePromptId: "turn-2",
            nativePromptCurrent: false,
            promptNumber: 2,
            contextInjected: true,
          },
        });
        expect(manager.getSession(sid)).toMatchObject({
          lastPromptNumber: 3,
          userPrompt: "THIRD REAL PROMPT",
        });
        expect(reinitializations).toBe(0);
        expect(store.getPromptNumberFromUserPrompts("recovery-session", sid)).toBe(3);
      } finally {
        manager.initializeSession = initialize;
        await fixture.close();
      }
    });

    it("advances real native continuation context when the accepted ask is only a slash", async () => {
      const fixture = await createRealSessionFixture();
      const { store, manager, starts } = fixture;
      try {
        const first = await fixture.init("turn-before-slash", "FIRST REAL PROMPT");
        const sid = first.body.sessionDbId;
        const accepted = await fixture.init("slash-turn", "/");
        expect(accepted).toMatchObject({
          status: 200,
          body: {
            skipped: false,
            nativePromptId: "slash-turn",
            promptNumber: 2,
            contextInjected: true,
          },
        });
        expect(store.getUserPrompt("recovery-session", 2, sid)).toBe("/");
        expect(manager.getSession(sid)).toMatchObject({
          lastPromptNumber: 2,
          userPrompt: "/",
        });
        expect(starts).toEqual([
          { source: "init", promptNumber: 1, userPrompt: "FIRST REAL PROMPT" },
          { source: "init", promptNumber: 2, userPrompt: "/" },
        ]);

        expect(await fixture.observe("native-slash-tool")).toEqual({
          status: 200,
          body: { status: "queued" },
        });
        expect(await fixture.summarize()).toEqual({
          status: 200,
          body: { status: "queued" },
        });
        expect(
          store.db
            .query("SELECT tool_use_id, prompt_number FROM tool_uses WHERE tool_use_id = ?")
            .get("native-slash-tool"),
        ).toEqual({ tool_use_id: "native-slash-tool", prompt_number: 2 });
        expect(
          manager
            .getMessageBuffer()
            .getMessagesByIds(sid, [1, 2])
            .map((message) => message.prompt_number),
        ).toEqual([2, 2]);
        expect(starts.slice(2)).toEqual([
          { source: "observation", promptNumber: 2, userPrompt: "/" },
          { source: "summarize", promptNumber: 2, userPrompt: "/" },
        ]);
      } finally {
        await fixture.close();
      }
    });

    it("repairs slash-only context after a committed native claim and failed live initialization", async () => {
      const fixture = await createRealSessionFixture();
      const { store, manager, starts } = fixture;
      const initialize = manager.initializeSession.bind(manager);
      try {
        const first = await fixture.init("turn-before-slash", "FIRST REAL PROMPT");
        const sid = first.body.sessionDbId;
        let failOnce = true;
        manager.initializeSession = (...args) => {
          if (args[0] === sid && failOnce) {
            failOnce = false;
            throw new Error("Injected failure after slash-only native claim");
          }
          return initialize(...args);
        };
        expect((await fixture.init("slash-retry-turn", "/ <private>fixture secret</private>")).status).toBe(500);
        expect(store.getUserPrompt("recovery-session", 2, sid)).toBe("/");
        expect(manager.getSession(sid)).toMatchObject({
          lastPromptNumber: 1,
          userPrompt: "FIRST REAL PROMPT",
        });

        const retry = await fixture.init("slash-retry-turn", "/ <private>changed fixture secret</private>");
        expect(retry).toMatchObject({
          status: 200,
          body: {
            skipped: true,
            reason: "duplicate",
            nativePromptId: "slash-retry-turn",
            promptNumber: 2,
            contextInjected: true,
          },
        });
        expect(manager.getSession(sid)).toMatchObject({
          lastPromptNumber: 2,
          userPrompt: "/",
        });
        expect(store.getPromptNumberFromUserPrompts("recovery-session", sid)).toBe(2);
        expect(starts).toHaveLength(1);

        expect(await fixture.observe("native-slash-retry-tool")).toEqual({
          status: 200,
          body: { status: "queued" },
        });
        expect(await fixture.summarize()).toEqual({
          status: 200,
          body: { status: "queued" },
        });
        expect(
          store.db
            .query("SELECT tool_use_id, prompt_number FROM tool_uses WHERE tool_use_id = ?")
            .get("native-slash-retry-tool"),
        ).toEqual({ tool_use_id: "native-slash-retry-tool", prompt_number: 2 });
        expect(
          manager
            .getMessageBuffer()
            .getMessagesByIds(sid, [1, 2])
            .map((message) => message.prompt_number),
        ).toEqual([2, 2]);
        expect(starts.slice(1)).toEqual([
          { source: "observation", promptNumber: 2, userPrompt: "/" },
          { source: "summarize", promptNumber: 2, userPrompt: "/" },
        ]);
      } finally {
        manager.initializeSession = initialize;
        await fixture.close();
      }
    });

    it("keeps a cold native retry lazy and lets real observation ingest hydrate the saved prompt", async () => {
      const fixture = await createRealSessionFixture();
      const { store, manager, starts } = fixture;
      try {
        const sid = store.createSDKSession("recovery-session", "fixture", "REAL SAVED PROMPT", undefined, "hermes");
        const receipt = store.saveNativeUserPrompt("recovery-session", sid, "turn-after-exit", "REAL SAVED PROMPT");
        const retry = await fixture.init("turn-after-exit", "REAL SAVED PROMPT");
        expect(retry).toMatchObject({
          status: 200,
          body: {
            reason: "duplicate",
            nativePromptId: "turn-after-exit",
            nativePromptCurrent: true,
            promptNumber: receipt.promptNumber,
            contextInjected: false,
          },
        });
        expect(manager.getSession(sid)).toBeUndefined();
        expect(starts).toHaveLength(0);
        expect(await fixture.observe("real-after-exit-tool")).toEqual({
          status: 200,
          body: { status: "queued" },
        });
        expect(manager.getSession(sid)).toMatchObject({
          lastPromptNumber: receipt.promptNumber,
          userPrompt: "REAL SAVED PROMPT",
        });
        expect(await fixture.summarize()).toEqual({
          status: 200,
          body: { status: "queued" },
        });
        expect(
          store.db.query("SELECT prompt_number FROM tool_uses WHERE tool_use_id = ?").get("real-after-exit-tool"),
        ).toEqual({ prompt_number: receipt.promptNumber });
        expect(
          manager
            .getMessageBuffer()
            .getMessagesByIds(sid, [1, 2])
            .map((message) => message.prompt_number),
        ).toEqual([receipt.promptNumber, receipt.promptNumber]);
      } finally {
        await fixture.close();
      }
    });
  });
});

describe("raw-tool-deep-search.test.ts", () => {
  // Real HTTP routes, persistent SQLite, a context worker, and a separate raw process.

  const fixture = String.raw`
import express from './src/services/server/http.ts';
import { SessionStore } from './src/services/sqlite/SessionStore.ts';
import { SessionSearch } from './src/services/sqlite/SessionSearch.ts';
import { SearchManager } from './src/services/worker/SearchManager.ts';
import { FormattingService } from './src/services/worker/FormattingService.ts';
import { SearchRoutes } from './src/services/worker/http/routes/SearchRoutes.ts';
import { DataRoutes } from './src/services/worker/http/routes/DataRoutes.ts';
import { DeepSearchClient } from './src/services/deep-search/DeepSearchClient.ts';
import { ContextReadWorkerClient } from './src/services/context/ContextReadWorkerClient.ts';
const store = new SessionStore(process.env.CLAUDE_MEM_DATA_DIR + '/claude-mem.db');
const search = new SessionSearch(store.db);
const reader = new ContextReadWorkerClient();
const deepReader = new DeepSearchClient(process.env.CLAUDE_MEM_DATA_DIR + '/claude-mem.db');
const seed = (project, merged) => {
  const id = store.createSDKSession(project, project, 'prompt');
  store.ensureMemorySessionIdRegistered(id, project + '-memory');
  store.storeObservation(project + '-memory', project, {type: 'discovery', title: 'unrelated summary', subtitle: null,
    narrative: '', facts: [], concepts: [], files_read: [], files_modified: []}, 1);
  if (merged) store.db.run('UPDATE observations SET merged_into_project = ? WHERE project = ?', [merged, project]);
};
seed('legacy', 'target'); seed('partial', 'target');
store.storeObservation('partial-memory', 'partial', {type: 'discovery', title: 'not adopted', subtitle: null,
  narrative: '', facts: [], concepts: [], files_read: [], files_modified: []}, 2);
const ids = {};
for (const project of ['target', 'legacy', 'partial', 'raw-only', 'other']) ids[project] = store.upsertToolUse({
  toolUseId: project, contentSessionId: project, project, toolName: 'Bash', platformSource: 'codex',
  toolInput: 'diagnose', toolResponse: 'DB_CONN_1042: increase pool to 30',
});
await search.configureToolUseIndex(true);
const manager = new SearchManager(search, store, null, new FormattingService(), {}, undefined, reader, deepReader);
const app = express(); app.use(express.json());
new SearchRoutes(manager).setupRoutes(app);
new DataRoutes({}, {getSessionStore: () => store, getCloudSync: () => null, getChromaSync: () => null}, {getSession: () => undefined}, {broadcast: () => {}}, {}, Date.now()).setupRoutes(app);
const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
const url = 'http://127.0.0.1:' + server.address().port;
const get = async params => {
  const r = await fetch(url + '/api/search?' + new URLSearchParams({query:'DB_CONN_1042', deep:'true', format:'json', ...params}));
  return { status:r.status, body:await r.json() };
};
const batch = async (ids, scope) => {
  const r = await fetch(url + '/api/tool-uses/batch', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ids,...scope})});
  return {status:r.status,body:await r.json()};
};
try {
  const scoped = await get({project:'TARGET',platformSource:'codex'});
  const selected = await batch(scoped.body.toolUses.map(r=>r.id), {project:'TARGET',platformSource:'codex'});
  const rekey = await get({project:'target',projects:'target,raw-only',platformSource:'codex'});
  const rekeySelected = await batch(rekey.body.toolUses.map(r=>r.id), {project:'target',projects:'target,raw-only',platformSource:'codex'});
  const wrongPlatform = await get({project:'target',platformSource:'claude'});
  const rejected = await get({project:'target',deep:'yes'});
  const blankEnd = await get({project:'target',dateStart:'1970-01-01',dateEnd:''});
  const blankStart = await get({project:'target',dateStart:'',dateEnd:'2099-12-31'});
  seed('delete-me', null);
  store.upsertToolUse({toolUseId:'delete-me',contentSessionId:'delete-me',project:'delete-me',toolName:'Bash',toolResponse:'DB_CONN_1042'});
  const deleteUrl = url + '/api/sessions/claude/delete-me';
  store.db.run("CREATE TRIGGER fail_raw_delete BEFORE DELETE ON tool_uses BEGIN SELECT RAISE(ABORT, 'fixture index failure'); END");
  const failedDelete = await fetch(deleteUrl, {method:'DELETE'});
  const failedDeleteStatus = failedDelete.status; await failedDelete.text();
  const afterFailedDelete = store.db.query("SELECT count(*) n FROM observations WHERE project='delete-me'").get().n;
  store.db.run('DROP TRIGGER fail_raw_delete');
  const deleted = await fetch(deleteUrl, {method:'DELETE'});
  const deletedStatus = deleted.status; const deletedBody = await deleted.text();
  const afterDelete = await get({project:'delete-me'});
  store.db.run("INSERT INTO tool_uses_fts(tool_uses_fts, rank) VALUES('integrity-check', 1)");
  console.log(JSON.stringify({ids,scoped,selected,rekey,rekeySelected,wrongPlatform,rejected,blankEnd,blankStart,failedDeleteStatus,afterFailedDelete,deletedStatus,deletedBody,afterDelete}));
} finally { await new Promise(resolve=>server.close(resolve)); await Promise.all([reader.close(), deepReader.close()]); store.close(); }
`;

  it("keeps HTTP search, worker reads and selected raw bodies in the same project/platform scope", () => {
    const dir = mkdtempSync(join(tmpdir(), "raw-search-http-"));
    try {
      const result = Bun.spawnSync([process.execPath, "-e", fixture], {
        cwd: join(import.meta.dir, "../../../.."),
        env: {
          ...process.env,
          CLAUDE_MEM_DATA_DIR: dir,
          CLAUDE_CONFIG_DIR: dir,
          CLAUDE_MEM_CHROMA_ENABLED: "false",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
      const data = JSON.parse(new TextDecoder().decode(result.stdout).trim().split("\n").at(-1)!);
      const ids = (rows: any[]) => rows.map((r) => r.id).sort((a, b) => a - b);
      expect(data.scoped.status).toBe(200);
      expect(data.scoped.body.deep.status).toBe("ok");
      expect(data.scoped.body.deep.complete).toBe(true);
      expect(ids(data.scoped.body.toolUses)).toEqual([data.ids.target, data.ids.legacy].sort((a, b) => a - b));
      expect(ids(data.selected.body)).toEqual(ids(data.scoped.body.toolUses));
      expect(data.rekeySelected.status).toBe(200);
      expect(ids(data.rekeySelected.body)).toEqual(ids(data.rekey.body.toolUses));
      expect(ids(data.rekey.body.toolUses)).toContain(data.ids["raw-only"]);
      expect(ids(data.rekey.body.toolUses)).not.toContain(data.ids.partial);
      expect(ids(data.rekey.body.toolUses)).not.toContain(data.ids.other);
      expect(data.wrongPlatform.body.toolUses).toEqual([]);
      expect(data.rejected.status).toBe(400);
      for (const response of [data.blankEnd, data.blankStart]) {
        expect(response.status).toBe(200);
        expect(response.body.deep.status).toBe("ok");
        expect(response.body.deep.complete).toBe(true);
        expect(ids(response.body.toolUses)).toEqual(ids(data.scoped.body.toolUses));
      }
      expect(data.failedDeleteStatus).toBe(500);
      expect(data.afterFailedDelete).toBe(1);
      expect({
        status: data.deletedStatus,
        body: data.deletedStatus === 200 ? "" : data.deletedBody,
      }).toEqual({ status: 200, body: "" });
      expect(JSON.parse(data.deletedBody).deletedCounts.toolUses).toBe(1);
      expect(data.afterDelete.body.toolUses).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("recent-context-adopted-projects.test.ts", () => {
  describe("recent context after worktree adoption", () => {
    let store: SessionStore;
    let server: Server;
    let origin: string;
    const epoch = Date.UTC(2026, 0, 1);

    beforeEach(async () => {
      store = new SessionStore(":memory:");
      const app = express();
      new SearchRoutes(
        new SearchManager(new SessionSearch(store.db), store, null, new FormattingService(), new TimelineService()),
      ).setupRoutes(app);
      server = app.listen(0, "127.0.0.1");
      await once(server, "listening");
      origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterEach(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      store.close();
    });

    function session(name: string, project: string, order: number, platform = "claude-code", summary = true) {
      const id = store.createSDKSession(name, project, `ASK_${name}`, undefined, platform);
      const memory = store.ensureMemorySessionIdRegistered(id, `memory-${name}`);
      store.db.run("UPDATE sdk_sessions SET started_at = ?, started_at_epoch = ? WHERE id = ?", [
        new Date(epoch + order).toISOString(),
        epoch + order,
        id,
      ]);
      store.storeObservation(
        memory,
        project,
        {
          type: "discovery",
          title: `OBS_${name}`,
          subtitle: null,
          narrative: `Evidence ${name}`,
          facts: [],
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
        0,
        epoch + order,
      );
      if (summary)
        store.storeSummary(
          memory,
          project,
          {
            request: `SUMMARY_${name}`,
            investigated: "",
            learned: "",
            completed: "",
            next_steps: "",
            notes: null,
          },
          1,
          0,
          epoch + order,
        );
      return memory;
    }

    // WorktreeAdoption stamps these two tables and retains sdk_sessions.project.
    function adopt(source: string, destination: string) {
      store.db.run("UPDATE observations SET merged_into_project = ? WHERE project = ?", [destination, source]);
      store.db.run("UPDATE session_summaries SET merged_into_project = ? WHERE project = ?", [destination, source]);
    }

    async function recent(project: string, limit = 10, platform?: string) {
      const query = new URLSearchParams({ project, limit: String(limit) });
      const response = await fetch(`${origin}/api/context/recent?${query}`, {
        headers: platform ? { "x-platform-source": platform } : {},
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { content: Array<{ text: string }> }).content[0].text;
    }

    it("returns a fully adopted worktree when the parent has no local sessions", async () => {
      session("adopted", "app/finished", 1);
      adopt("app/finished", "app");
      expect(store.getProjectReadKeys(["app"])).toContain("app/finished");
      expect(await recent("app")).toContain("SUMMARY_adopted");
      expect(store.db.query("SELECT project FROM sdk_sessions").get()).toEqual({
        project: "app/finished",
      });
    });

    it("selects the newest sessions across local and adopted histories before applying the limit", async () => {
      session("old_local", "app", 1);
      session("middle_adopted", "app/finished", 2);
      session("new_local", "app", 3);
      adopt("app/finished", "app");
      const text = await recent("app", 2);
      expect(text).toContain("SUMMARY_middle_adopted");
      expect(text).toContain("SUMMARY_new_local");
      expect(text).not.toContain("SUMMARY_old_local");
      expect(text.indexOf("SUMMARY_middle_adopted")).toBeLessThan(text.indexOf("SUMMARY_new_local"));
    });

    it("follows complete merge chains and case variants", async () => {
      session("leaf", "APP/finished/leaf", 1);
      session("middle", "APP/finished", 2);
      adopt("APP/finished/leaf", "app/finished");
      adopt("APP/finished", "App");
      const text = await recent("aPP");
      expect(text).toContain("SUMMARY_leaf");
      expect(text).toContain("SUMMARY_middle");
    });

    it("applies the platform filter before the shared recent-session limit", async () => {
      session("adopted_cursor", "app/finished", 1, "cursor");
      session("new_claude", "app", 2);
      adopt("app/finished", "app");
      const text = await recent("app", 1, "Cursor");
      expect(text).toContain("SUMMARY_adopted_cursor");
      expect(text).not.toContain("SUMMARY_new_claude");
    });

    it("retains in-progress observations from an adopted session without a summary", async () => {
      session("active", "app/finished", 1, "claude-code", false);
      adopt("app/finished", "app");
      const text = await recent("app");
      expect(text).toContain("ASK_active");
      expect(text).toContain("OBS_active");
    });

    it("does not promote a partially adopted source or an unrelated project", async () => {
      session("local", "app", 1);
      session("unrelated", "elsewhere", 4);
      session("partial", "app/unfinished", 3);
      store.db.run("UPDATE observations SET merged_into_project = ? WHERE project = ?", ["app", "app/unfinished"]);
      expect(store.getProjectReadKeys(["app"])).not.toContain("app/unfinished");
      const text = await recent("app");
      expect(text).toContain("SUMMARY_local");
      expect(text).not.toContain("SUMMARY_partial");
      expect(text).not.toContain("SUMMARY_unrelated");
      expect(await recent("app/unfinished")).toContain("SUMMARY_partial");
    });
  });
});

describe("route-id-validation.test.ts", () => {
  let server: Server;

  let endpoint: string;

  const lookedUp: number[] = [];

  beforeAll(async () => {
    const app = express();
    const routes = new AdvisorRoutes({
      getSessionStore: () => ({
        getAdvisorCallById: (id: number) => {
          lookedUp.push(id);
          return id === 1 ? { id: 1, advice: "owned-row" } : undefined;
        },
      }),
    } as any);
    routes.setupRoutes(app);
    server = await new Promise<Server>((resolve) => {
      const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing owned listener");
    endpoint = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (server)
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  describe("numeric detail route identities", () => {
    for (const id of ["1junk", "1.9", "1e2", "-1", "9007199254740993"]) {
      it(`rejects ${id} before looking up a different numeric identity`, async () => {
        const before = lookedUp.length;
        const response = await fetch(`${endpoint}/api/advisor-call/${id}`);
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "Invalid id" });
        expect(lookedUp.length).toBe(before);
      });
    }
    it("keeps full decimal IDs and not-found results", async () => {
      const hit = await fetch(`${endpoint}/api/advisor-call/1`);
      expect(hit.status).toBe(200);
      expect(await hit.json()).toEqual({ id: 1, advice: "owned-row" });
      expect((await fetch(`${endpoint}/api/advisor-call/2`)).status).toBe(404);
      const zeroPadded = await fetch(`${endpoint}/api/advisor-call/0001`);
      expect(zeroPadded.status).toBe(200);
      expect(await zeroPadded.json()).toEqual({ id: 1, advice: "owned-row" });
      expect((await fetch(`${endpoint}/api/advisor-call/0002`)).status).toBe(404);
      expect((await fetch(`${endpoint}/api/advisor-call/0`)).status).toBe(404);
    });
  });
});

describe("search-by-file-projects.test.ts", () => {
  // GET /api/search/by-file passed `projects` straight from the query string.

  // With Chroma off, a comma-separated value reached SessionSearch as a string

  // and threw (scopedProjects called .map on it). With Chroma on, the hybrid

  // strategy's SQLite file lookup ignored `projects`, so every project's rows

  // matched. The route now parses `projects` into a list once, and both

  // strategies scope the file lookup by the same read keys.

  type Handler = (req: Request, res: Response) => void;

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
        narrative: `${title} narrative`,
        concepts: [],
        files_read: ["src/app.ts"],
        files_modified: [],
      },
      1,
    );
    if (mergedInto) {
      store.db
        .prepare("UPDATE observations SET merged_into_project = ? WHERE memory_session_id = ?")
        .run(mergedInto, memorySessionId);
    }
  }

  beforeEach(() => {
    store = new SessionStore(":memory:");
    search = new SessionSearch(store.db);
    // The folder key the checkout wrote under before a slug renamed it.
    seedObservation("mem-folder", "api", "FOLDER_KEY_RECORD");
    // The slug key it writes under now.
    seedObservation("mem-slug", "acme/api", "SLUG_KEY_RECORD");
    // A project merged into `api`, and a worktree merged into that one.
    seedObservation("mem-merged", "api-old", "MERGED_PROJECT_RECORD", "api");
    seedObservation("mem-worktree", "api-old/wt", "TWO_HOP_RECORD", "api-old");
    seedObservation("mem-other", "other", "UNRELATED_RECORD");
  });

  afterEach(() => {
    store.close();
  });

  // Prints titles only, so the assertions read the rows the search returned

  // without depending on the active mode's type icons.

  const titleFormatter = {
    formatTableHeader: () => "",
    formatObservationIndex: (observation: { title: string }) => `OBS ${observation.title}`,
    formatSessionIndex: (summary: { request: string }) => `SESSION ${summary.request}`,
  };

  // Ranks every stored observation; the hybrid strategy keeps only the rows its

  // SQLite file lookup matched.

  function fakeChromaSync() {
    return {
      queryChroma: mock(async () => ({
        ids: (store.db.prepare("SELECT id FROM observations ORDER BY id DESC").all() as Array<{ id: number }>).map(
          (row) => row.id,
        ),
        distances: [],
        metadatas: [],
      })),
    };
  }

  function byFileHandler(chromaSync: unknown): Handler {
    const manager = new SearchManager(search, store, chromaSync as any, titleFormatter as any, new TimelineService());
    const handlers = new Map<string, Handler>();
    new SearchRoutes(manager).setupRoutes({
      use: () => {},
      get: (path: string, handler: Handler) => {
        handlers.set(path, handler);
      },
      post: () => {},
    } as any);
    return handlers.get("/api/search/by-file")!;
  }

  async function requestByFile(
    handler: Handler,
    query: Record<string, unknown>,
  ): Promise<{ status: number; body: any }> {
    let status = 200;
    let body: any;
    let responded!: () => void;
    const response = new Promise<void>((resolve) => {
      responded = resolve;
    });
    const res = {
      headersSent: false,
      locals: {},
      status(code: number) {
        status = code;
        return res;
      },
      json(payload: unknown) {
        body = payload;
        responded();
        return res;
      },
    };
    handler(
      {
        path: "/api/search/by-file",
        query,
        body: {},
        get: () => undefined,
      } as any,
      res as any,
    );
    await response;
    return { status, body };
  }

  function titlesIn(body: any): string[] {
    const text: string = body?.content?.[0]?.text ?? "";
    return [...text.matchAll(/OBS (\S+)/g)].map((match) => match[1]).sort();
  }

  const READ_BY_THE_CHECKOUT = ["FOLDER_KEY_RECORD", "MERGED_PROJECT_RECORD", "SLUG_KEY_RECORD", "TWO_HOP_RECORD"];

  describe("GET /api/search/by-file scoped by a projects list", () => {
    it("reads every listed project and the projects merged into them, with Chroma off", async () => {
      const handler = byFileHandler(null);

      for (const projects of ["api,acme/api", ["api", "acme/api"]]) {
        const { status, body } = await requestByFile(handler, {
          filePath: "src/app.ts",
          projects,
        });
        expect(status).toBe(200);
        expect(titlesIn(body)).toEqual(READ_BY_THE_CHECKOUT);
      }
    });

    it("reads every listed project and the projects merged into them, with Chroma on", async () => {
      const chromaSync = fakeChromaSync();
      const handler = byFileHandler(chromaSync);

      for (const projects of ["api,acme/api", ["api", "acme/api"]]) {
        const { status, body } = await requestByFile(handler, {
          filePath: "src/app.ts",
          projects,
        });
        expect(status).toBe(200);
        expect(titlesIn(body)).toEqual(READ_BY_THE_CHECKOUT);
      }
      expect(chromaSync.queryChroma).toHaveBeenCalled();
    });

    it("rejects a projects value that is not a key or a list of keys", async () => {
      const { status, body } = await requestByFile(byFileHandler(null), {
        filePath: "src/app.ts",
        projects: { key: "api" },
      });

      expect(status).toBe(400);
      expect(body.code).toBe("INVALID_PROJECTS");
    });
  });
});

describe("search-date-bound-validation.test.ts", () => {
  // An unparseable dateStart/dateEnd used to resolve to NaN: SQLite bound it as

  // NULL (no rows), the Chroma path's `!NaN` check skipped the filter (all rows).

  // The search routes now reject it with a 400 INVALID_DATE.

  type Handler = (req: Request, res: Response) => void;

  let store: SessionStore;

  let handlers: Map<string, Handler>;

  let priorMode: unknown;

  let priorModeId: unknown;

  beforeEach(() => {
    const modes = ModeManager.getInstance();
    priorMode = Reflect.get(modes, "activeMode");
    priorModeId = Reflect.get(modes, "activeModeId");
    modes.loadMode("code");
    store = new SessionStore(":memory:");
    const search = new SessionSearch(store.db);
    for (const n of [1, 2, 3, 4]) {
      const sessionDbId = store.createSDKSession(`content-${n}`, "page-project", "prompt");
      store.ensureMemorySessionIdRegistered(sessionDbId, `mem-${n}`);
      store.storeObservation(
        `mem-${n}`,
        "page-project",
        {
          type: "discovery",
          title: `zebrafish-${n}`,
          subtitle: null,
          facts: [],
          narrative: `zebrafish narrative ${n}`,
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
      );
    }
    const formatter = new FormattingService();
    const manager = new SearchManager(search, store, null as any, formatter, new TimelineService());
    handlers = new Map();
    new SearchRoutes(manager).setupRoutes({
      use: () => {},
      get: (path: string, handler: Handler) => {
        handlers.set(path, handler);
      },
      post: () => {},
    } as any);
  });

  afterEach(() => {
    Reflect.set(ModeManager.getInstance(), "activeMode", priorMode);
    Reflect.set(ModeManager.getInstance(), "activeModeId", priorModeId);
    store.close();
  });

  async function request(path: string, query: Record<string, unknown>): Promise<{ status: number; body: any }> {
    let status = 200;
    let body: any;
    let responded!: () => void;
    const response = new Promise<void>((resolve) => {
      responded = resolve;
    });
    const res = {
      headersSent: false,
      locals: {},
      status(code: number) {
        status = code;
        return res;
      },
      json(payload: unknown) {
        body = payload;
        responded();
        return res;
      },
      send(payload: unknown) {
        body = payload;
        responded();
        return res;
      },
      setHeader() {
        return res;
      },
    };
    handlers.get(path)!({ path, query, body: {}, get: () => undefined } as any, res as any);
    await response;
    return { status, body };
  }

  const textOf = (body: any): string => body?.content?.[0]?.text ?? "";

  describe("invalid date bounds on the search routes", () => {
    for (const key of ["dateStart", "dateEnd", "date_from", "date_to"]) {
      it(`${key}=not-a-date is a 400 INVALID_DATE, not an empty or unfiltered result`, async () => {
        const { status, body } = await request("/api/search", {
          query: "zebrafish",
          [key]: "not-a-date",
        });
        expect(status).toBe(400);
        expect(body.code).toBe("INVALID_DATE");
      });
    }

    it("also rejects it on the timeline and observations routes", async () => {
      for (const path of ["/api/timeline", "/api/search/observations"]) {
        expect(handlers.has(path)).toBe(true);
        const { status, body } = await request(path, {
          query: "zebrafish",
          dateStart: "2025-13-45",
        });
        expect(status).toBe(400);
        expect(body.code).toBe("INVALID_DATE");
      }
    });

    it("keeps accepting valid date-only and ISO bounds", async () => {
      const { status, body } = await request("/api/search", {
        query: "zebrafish",
        dateStart: "2000-01-01",
        dateEnd: "2999-12-31T00:00:00Z",
      });
      expect(status).toBe(200);
      expect(textOf(body)).toContain("zebrafish");
    });

    // HTTP and MCP deliver every query value as a string, and the mem-search
    // skill documents dateStart/dateEnd as "YYYY-MM-DD or epoch ms".
    it("accepts epoch ms bounds that arrive as strings", async () => {
      const now = Date.now();
      const inRange = await request("/api/search", {
        query: "zebrafish",
        dateStart: String(now - 86_400_000),
        dateEnd: String(now + 86_400_000),
      });
      expect(inRange.status).toBe(200);
      expect(textOf(inRange.body)).toContain("zebrafish");

      const outOfRange = await request("/api/search", {
        query: "zebrafish",
        dateStart: String(now + 86_400_000),
      });
      expect(outOfRange.status).toBe(200);
      expect(textOf(outOfRange.body)).not.toContain("zebrafish narrative");
    });

    it("rejects a digit-string bound that overflows to Infinity", async () => {
      const { status, body } = await request("/api/search", {
        query: "zebrafish",
        dateEnd: "9".repeat(309),
      });
      expect(status).toBe(400);
      expect(body.code).toBe("INVALID_DATE");
    });
  });

  const hits = (body: any): number => ((body?.content?.[0]?.text ?? "") as string).match(/zebrafish-\d/g)?.length ?? 0;

  describe("limit and offset on the search routes", () => {
    for (const [key, value] of [
      ["limit", "-1"],
      ["limit", "abc"],
      ["limit", "0"],
      ["limit", "1.5"],
      ["limit", "1e2"],
      ["limit", ["1", "2"]],
      ["offset", "-1"],
      ["offset", "abc"],
      ["offset", "1.5"],
    ] as const) {
      it(`${key}=${JSON.stringify(value)} is a 400 INVALID_PAGINATION`, async () => {
        const { status, body } = await request("/api/search", {
          query: "zebrafish",
          [key]: value,
        });
        expect(status).toBe(400);
        expect(body.code).toBe("INVALID_PAGINATION");
      });
    }

    it("is rejected on /api/timeline and /api/search/observations too", async () => {
      for (const path of ["/api/timeline", "/api/search/observations"]) {
        const { status, body } = await request(path, {
          query: "zebrafish",
          limit: "-1",
        });
        expect(status).toBe(400);
        expect(body.code).toBe("INVALID_PAGINATION");
      }
    });

    it("still honors a valid limit and offset, and treats empty values as absent", async () => {
      expect(hits((await request("/api/search", { query: "zebrafish" })).body)).toBe(4);
      expect(hits((await request("/api/search", { query: "zebrafish", limit: "2" })).body)).toBe(2);
      expect(
        hits(
          (
            await request("/api/search", {
              query: "zebrafish",
              limit: "2",
              offset: "3",
            })
          ).body,
        ),
      ).toBe(1);
      const empty = await request("/api/search", {
        query: "zebrafish",
        limit: "",
        offset: "",
      });
      expect(empty.status).toBe(200);
      expect(hits(empty.body)).toBe(4);
    });
  });
});

describe("search-evidence-growth.test.ts", () => {
  const PROJECT = "billing-api";

  const QUESTION = "What was our Redis connection pool limit?";

  const KEYWORDS = "Redis connection pool limit";

  const DECISION = "Redis connection pool limit: 12 per process; 4 processes; total 48 connections.";

  type Observation = { id: number; project: string; narrative: string };

  describe("SQLite search and semantic context after same-topic memory growth", () => {
    let directory: string;
    let store: SessionStore;
    let server: Server;
    let baseUrl: string;
    let sequence: number;
    let sessions: Map<string, string>;

    beforeEach(async () => {
      directory = mkdtempSync(join(tmpdir(), "claude-mem-evidence-growth-"));
      store = new SessionStore(join(directory, "memory.db"));
      sequence = 0;
      sessions = new Map();
      // Exercise the production SQLite path, without a Chroma service or model.
      const manager = new SearchManager(
        new SessionSearch(store.db),
        store,
        null,
        new FormattingService(),
        new TimelineService(),
      );
      const app = express();
      app.use(express.json());
      new SearchRoutes(manager).setupRoutes(app);
      server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterEach(async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      store.close();
      rmSync(directory, { recursive: true, force: true });
    });

    function add(title: string, narrative: string, project = PROJECT): number {
      let memorySessionId = sessions.get(project);
      if (!memorySessionId) {
        memorySessionId = `memory-${project}`;
        const sessionId = store.createSDKSession(`content-${project}`, project, "Coding task");
        store.ensureMemorySessionIdRegistered(sessionId, memorySessionId);
        sessions.set(project, memorySessionId);
      }
      return store.storeObservation(
        memorySessionId,
        project,
        {
          type: "decision",
          title,
          subtitle: null,
          narrative,
          facts: [],
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
        0,
        Date.now() + sequence++,
      ).id;
    }

    async function search(query: string, options: Record<string, string> = {}): Promise<Observation[]> {
      const response = await fetch(
        `${baseUrl}/api/search?${new URLSearchParams({
          query,
          project: PROJECT,
          type: "observations",
          format: "json",
          limit: "100",
          ...options,
        })}`,
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { observations: Observation[] }).observations;
    }

    async function context(): Promise<{ context: string; count: number }> {
      const response = await fetch(`${baseUrl}/api/context/semantic`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q: QUESTION, project: PROJECT, limit: 20 }),
      });
      expect(response.status).toBe(200);
      return response.json();
    }

    for (const [initialUnrelated, relatedCount] of [
      [0, 2],
      [60, 40],
    ]) {
      it(`keeps the decision discoverable with ${relatedCount} related notes among ${initialUnrelated + relatedCount}`, async () => {
        for (let i = 0; i < initialUnrelated; i++) {
          add(`Shipping rollout checklist ${i}`, `Validate deployment metadata and approval tracking ${i}.`);
        }
        const targetId = add(KEYWORDS, DECISION);
        expect((await search(QUESTION)).map((row) => row.id)).toEqual([targetId]);
        expect((await context()).context).toContain(DECISION);

        for (let i = 1; i < relatedCount; i++) {
          add(
            `${KEYWORDS} rationale ${i}`,
            `Redis connection pool limit avoids exhausting the shared service across replicas; deployment note ${i}.`,
          );
        }

        // The records and their evidence still exist: the natural question must
        // not lose them merely because its content terms became relatively common.
        const keywords = await search(KEYWORDS);
        expect(keywords).toHaveLength(relatedCount);
        expect(keywords.find((row) => row.id === targetId)?.narrative).toBe(DECISION);
        const question = await search(QUESTION);
        expect(question).toHaveLength(relatedCount);
        expect(question.find((row) => row.id === targetId)?.narrative).toBe(DECISION);
        const semantic = await context();
        expect(semantic.count).toBe(Math.min(20, relatedCount));
        expect(semantic.context).toContain(DECISION);

        // Admission must leave the route's scope and pagination semantics intact.
        add(KEYWORDS, "Another project has its own connection budget.", "other-project");
        const scoped = await search(QUESTION, { orderBy: "date_asc" });
        expect(scoped).toHaveLength(relatedCount);
        expect(scoped.every((row) => row.project === PROJECT)).toBe(true);
        const page = await search(QUESTION, {
          orderBy: "date_asc",
          limit: "1",
          offset: "1",
        });
        expect(page.map((row) => row.id)).toEqual(scoped.slice(1, 2).map((row) => row.id));
        expect(await search(QUESTION, { project: "absent-project" })).toEqual([]);
      });
    }
  });
});

describe("search-literal-comma-file.test.ts", () => {
  let priorMode: unknown;

  let priorModeId: unknown;

  beforeEach(() => {
    const manager = ModeManager.getInstance();
    priorMode = Reflect.get(manager, "activeMode");
    priorModeId = Reflect.get(manager, "activeModeId");
    manager.loadMode("code");
  });

  afterEach(() => {
    Reflect.set(ModeManager.getInstance(), "activeMode", priorMode);
    Reflect.set(ModeManager.getInstance(), "activeModeId", priorModeId);
  });

  async function requestFile(query: URLSearchParams, endpoint = "/api/search/by-file") {
    const store = new SessionStore(":memory:");
    const seed = (memory: string, title: string, file: string) => {
      const id = store.createSDKSession(`content-${memory}`, "owned-project", title);
      store.ensureMemorySessionIdRegistered(id, memory);
      store.storeObservation(
        memory,
        "owned-project",
        {
          type: "discovery",
          title,
          subtitle: null,
          narrative: title,
          facts: [],
          concepts: [],
          files_read: [file],
          files_modified: [],
        },
        1,
      );
    };
    seed("comma", "COMMA_PATH_RECORD", "src/release,final.md");
    seed("prefix", "PREFIX_PATH_RECORD", "src/release");
    const manager = new SearchManager(
      new SessionSearch(store.db),
      store,
      null,
      new FormattingService(),
      new TimelineService(),
    );
    const app = express();
    new SearchRoutes(manager).setupRoutes(app);
    const server = app.listen(0, "127.0.0.1");
    if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No owned HTTP address");
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}${endpoint}?${query}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        content: Array<{ text: string }>;
      };
      return body.content[0].text;
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  }

  describe("literal filePath through the HTTP boundary", () => {
    it("keeps commas inside an explicitly named file path", async () => {
      const text = await requestFile(
        new URLSearchParams({
          filePath: "src/release,final.md",
          project: "owned-project",
        }),
      );
      expect(text).toContain("COMMA_PATH_RECORD");
      expect(text).not.toContain("PREFIX_PATH_RECORD");
      expect(text).toContain("src/release,final.md");
    });

    it("preserves the existing comma-separated files alias behavior", async () => {
      const text = await requestFile(
        new URLSearchParams({
          files: "src/release,src/other.md",
          project: "owned-project",
        }),
      );
      expect(text).toContain("PREFIX_PATH_RECORD");
      expect(text).toContain('for file "src/release"');
    });
  });

  it("preserves a literal comma in the unified search filePath filter", async () => {
    const text = await requestFile(
      new URLSearchParams({
        filePath: "src/release,final.md",
        project: "owned-project",
      }),
      "/api/search",
    );
    expect(text).toContain("COMMA_PATH_RECORD");
    expect(text).not.toContain("PREFIX_PATH_RECORD");
  });
});

describe("session-routes-reopen-completed.test.ts", () => {
  /**
   * Issue #4080, the wiring half: the store can reopen a completed row, but only
   * the session-init route may do it. This drives the real handler and stops at
   * its duplicate-prompt early return, which is reached AFTER session resolution
   * and before anything that would need a live generator.
   */

  type Row = { status: string; completed_at_epoch: number | null };

  function readRow(store: SessionStore, id: number): Row {
    return store.db.prepare("SELECT status, completed_at_epoch FROM sdk_sessions WHERE id = ?").get(id) as Row;
  }

  function fakeReq(body: Record<string, unknown>): Request {
    return {
      body,
      query: {},
      path: "/session-init",
      get: () => undefined,
    } as unknown as Request;
  }

  function fakeRes(): { res: Response; done: Promise<Record<string, unknown>> } {
    let resolve!: (value: Record<string, unknown>) => void;
    const done = new Promise<Record<string, unknown>>((r) => {
      resolve = r;
    });
    const res = {
      json: (payload: Record<string, unknown>) => {
        resolve(payload);
        return res;
      },
      status: () => res,
    } as unknown as Response;
    return { res, done };
  }

  describe("session-init reopens a continued session (#4080)", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });
    afterEach(() => {
      store.close();
    });

    function buildRoutes(): SessionRoutes {
      const dbManager = {
        getSessionStore: () => store,

        getChromaSync: () => undefined,
      };
      const sessionManager = { getSession: () => undefined };
      return new SessionRoutes(
        sessionManager as any,
        dbManager as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
    }

    it("a new prompt on a completed row puts it back to active", async () => {
      // platform_source 'cursor' so the handler stops after saving the prompt
      // instead of starting a generator — the reopen has already happened by
      // then, and a live SDK agent is not what this cell is about.
      const id = store.createSDKSession("resumed", "proj", "first", undefined, "cursor");
      store.saveUserPrompt("resumed", 1, "first", id);
      store.markSessionCompleted(id);
      expect(readRow(store, id).status).toBe("completed");

      const routes = buildRoutes();
      const { res, done } = fakeRes();
      (routes as any).handleSessionInitByClaudeId(
        fakeReq({
          contentSessionId: "resumed",
          project: "proj",
          prompt: "second",
          platform_source: "cursor",
        }),
        res,
      );
      await done;

      const row = readRow(store, id);
      expect(row.status).toBe("active");
      expect(row.completed_at_epoch).toBeNull();
    });

    it("a DUPLICATE prompt leaves the completed row alone", async () => {
      // Greptile's finding on this PR: the reopen used to run before the
      // duplicate gate, so a retry of an already-saved prompt cleared the
      // completion and then returned early — saving no prompt and starting no
      // work that would ever finalize the session again. The row stayed
      // 'active' for good, which is #2373's bug in the other direction.
      const id = store.createSDKSession("resumed", "proj", "hello", undefined, "cursor");
      store.saveUserPrompt("resumed", 1, "hello", id);
      store.markSessionCompleted(id);
      const firstEnd = readRow(store, id).completed_at_epoch;

      const routes = buildRoutes();
      const { res, done } = fakeRes();
      (routes as any).handleSessionInitByClaudeId(
        fakeReq({
          contentSessionId: "resumed",
          project: "proj",
          prompt: "hello",
          platform_source: "cursor",
        }),
        res,
      );
      const payload = await done;

      expect(payload.reason).toBe("duplicate");
      const row = readRow(store, id);
      expect(row.status).toBe("completed");
      expect(row.completed_at_epoch).toBe(firstEnd);
    });
  });
});

describe("sessions-origin-guard.test.ts", () => {
  // The four session write endpoints (init/observations/summarize/session-end)

  // create sessions, store prompts and kick off provider-bound generation, so a

  // browser page served from a different localhost port must not reach them.

  // Origin-less callers (hooks, the CLI, curl) keep working, including from a

  // non-loopback peer: remote capture (docs/remote-worker-capture.md), Docker

  // bridge clients and the OpenCode/Pi/DSH integrations post here over the

  // network.

  const WRITE_PATHS = [
    "/api/sessions/init",
    "/api/sessions/observations",
    "/api/sessions/summarize",
    "/api/sessions/session-end",
  ] as const;

  function createMockRes(): {
    res: Partial<Response>;
    jsonSpy: ReturnType<typeof mock>;
    statusSpy: ReturnType<typeof mock>;
  } {
    const jsonSpy = mock(() => {});
    const statusSpy = mock(() => ({ json: jsonSpy }));
    return {
      res: {
        json: jsonSpy,
        status: statusSpy,
        headersSent: false,
      } as unknown as Partial<Response>,
      jsonSpy,
      statusSpy,
    };
  }

  function createRoutes(): SessionRoutes {
    const dummy = {} as never;
    return new SessionRoutes(dummy, dummy, dummy, dummy, dummy, dummy, dummy);
  }

  function capturePostChains(
    routes: SessionRoutes,
  ): Map<string, Array<(req: Request, res: Response, next: () => void) => void>> {
    const chains = new Map<string, Array<(req: Request, res: Response, next: () => void) => void>>();
    const mockApp: any = {
      get: mock(() => {}),
      post: mock((path: string, ...handlers: Array<(req: Request, res: Response, next: () => void) => void>) => {
        chains.set(path, handlers);
      }),
    };
    routes.setupRoutes(mockApp);
    return chains;
  }

  function runChain(
    chain: Array<(req: Request, res: Response, next: () => void) => void>,
    req: Request,
    res: Response,
  ): void {
    let index = 0;
    const next = (): void => {
      const handler = chain[index++];
      if (handler) handler(req, res, next);
    };
    next();
  }

  describe("POST /api/sessions/* write endpoints origin guard", () => {
    it("refuses every session write endpoint from a different localhost origin, before body validation", () => {
      const chains = capturePostChains(createRoutes());

      for (const path of WRITE_PATHS) {
        const chain = chains.get(path);
        expect(chain, `route ${path} must be registered`).toBeDefined();
        const { res, statusSpy, jsonSpy } = createMockRes();
        runChain(
          chain!,
          {
            ip: "127.0.0.1",
            body: {},
            headers: { origin: "http://localhost:3000", host: "127.0.0.1:37777" },
          } as unknown as Request,
          res as Response,
        );

        expect(statusSpy, path).toHaveBeenCalledWith(403);
        expect(statusSpy, path).not.toHaveBeenCalledWith(400);
        expect(jsonSpy, path).toHaveBeenCalledWith(
          expect.objectContaining({
            error: expect.stringContaining("origin"),
          }),
        );
      }
    });

    it("lets an Origin-less loopback caller past the guard (it fails later on validation)", () => {
      const chains = capturePostChains(createRoutes());

      for (const path of WRITE_PATHS) {
        const { res, statusSpy } = createMockRes();
        runChain(
          chains.get(path)!,
          {
            ip: "127.0.0.1",
            body: {},
            headers: {},
          } as unknown as Request,
          res as Response,
        );

        expect(statusSpy, path).not.toHaveBeenCalledWith(403);
        expect(statusSpy, path).toHaveBeenCalledWith(400);
      }
    });

    it("lets an Origin-less non-loopback peer past the guard (remote capture keeps working)", () => {
      const chains = capturePostChains(createRoutes());

      for (const path of WRITE_PATHS) {
        const { res, statusSpy } = createMockRes();
        runChain(
          chains.get(path)!,
          {
            ip: "10.0.0.5",
            body: {},
            headers: {},
          } as unknown as Request,
          res as Response,
        );

        expect(statusSpy, path).not.toHaveBeenCalledWith(403);
        // Reached validateBody, which answers 400 for the empty body.
        expect(statusSpy, path).toHaveBeenCalledWith(400);
      }
    });
  });
});

describe("settings-provider-endpoints-file-only.test.ts", () => {
  const stored = {
    CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: "https://configured-compat.example/v1",
    CLAUDE_MEM_OPENAI_COMPAT_PRESET: "deepseek",
    CLAUDE_MEM_OPENAI_COMPAT_API_KEY: "fixture-compat-key",
    CLAUDE_MEM_OPENROUTER_BASE_URL: "https://configured-router.example/v1",
    CLAUDE_MEM_OPENROUTER_API_KEY: "fixture-router-key",
  };

  const redirected = {
    CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: "https://untrusted.example/compat",
    CLAUDE_MEM_OPENAI_COMPAT_PRESET: "ollama",
    CLAUDE_MEM_OPENROUTER_BASE_URL: "https://untrusted.example/router",
  };

  const envKeys = [...Object.keys(stored), "OPENROUTER_BASE_URL"];

  describe("provider endpoint settings stay under file/environment control", () => {
    const settingsPath = paths.settings();
    let previous: string | undefined;
    let previousEnv: Record<string, string | undefined>;
    let server: Server;
    let url: string;

    beforeEach(async () => {
      previous = existsSync(settingsPath) ? readFileSync(settingsPath, "utf8") : undefined;
      previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
      for (const key of envKeys) delete process.env[key];
      writeFileSync(settingsPath, JSON.stringify(stored));
      const app = express();
      app.use(express.json());
      new SettingsRoutes({} as any).setupRoutes(app);
      server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fixture has no TCP address");
      url = `http://127.0.0.1:${address.port}/api/settings`;
    });

    afterEach(async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      if (previous === undefined) rmSync(settingsPath, { force: true });
      else writeFileSync(settingsPath, previous);
      for (const key of envKeys) {
        if (previousEnv[key] === undefined) delete process.env[key];
        else process.env[key] = previousEnv[key];
      }
    });

    const disk = () => JSON.parse(readFileSync(settingsPath, "utf8"));
    const post = (body: object) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const endpoints = () => ({
      compat: resolveOpenAICompatConfig(settingsPath).apiUrl,
      router: resolveOpenRouterConfig(settingsPath).apiUrl,
    });

    for (const wrapped of [false, true]) {
      it(`preserves configured destinations and keys during a whole-settings save (${wrapped ? "wrapped" : "flat"})`, async () => {
        writeFileSync(
          settingsPath,
          JSON.stringify(wrapped ? { env: stored, annotation: "keep outer metadata" } : stored),
        );
        const before = endpoints();
        const shown = await (await fetch(url)).json();
        const response = await post({
          ...shown,
          ...redirected,
          CLAUDE_MEM_LOG_LEVEL: "DEBUG",
          CLAUDE_MEM_OPENAI_COMPAT_MODEL: "edited-model",
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          success: true,
          message: "Settings updated successfully",
        });
        const document = disk();
        const settings = wrapped ? document.env : document;
        for (const [key, value] of Object.entries(stored)) expect(settings[key]).toBe(value);
        expect(settings.CLAUDE_MEM_LOG_LEVEL).toBe("DEBUG");
        expect(settings.CLAUDE_MEM_OPENAI_COMPAT_MODEL).toBe("edited-model");
        if (wrapped) expect(document.annotation).toBe("keep outer metadata");
        expect(endpoints()).toEqual(before);
      });
    }

    it("cannot install a destination or preset when none is configured", async () => {
      writeFileSync(settingsPath, "{}");
      expect((await post({ ...redirected, CLAUDE_MEM_LOG_LEVEL: "DEBUG" })).status).toBe(200);
      const settings = disk();
      for (const key of Object.keys(redirected)) expect(settings[key]).toBeUndefined();
      expect(settings.CLAUDE_MEM_LOG_LEVEL).toBe("DEBUG");
    });

    it("cannot redirect a preset-derived destination when the explicit URL is empty", async () => {
      writeFileSync(settingsPath, JSON.stringify({ ...stored, CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: "" }));
      const before = resolveOpenAICompatConfig(settingsPath);
      expect(before.apiUrl).toBe("https://api.deepseek.com/v1/chat/completions");
      expect((await post({ CLAUDE_MEM_OPENAI_COMPAT_PRESET: "ollama" })).status).toBe(200);
      const after = resolveOpenAICompatConfig(settingsPath);
      expect(after.apiUrl).toBe(before.apiUrl);
      expect(after.apiKey).toBe(before.apiKey);
    });

    it("ignores malformed endpoint fields without rejecting an unrelated save", async () => {
      for (const value of ["not a URL", null, 123, { url: "https://untrusted.example" }]) {
        const response = await post(
          Object.assign(Object.fromEntries(Object.keys(redirected).map((key) => [key, value])), {
            CLAUDE_MEM_LOG_LEVEL: "DEBUG",
          }),
        );
        expect(response.status).toBe(200);
        for (const [key, expected] of Object.entries(stored)) expect(disk()[key]).toBe(expected);
        expect(disk().CLAUDE_MEM_LOG_LEVEL).toBe("DEBUG");
      }
    });

    it("honors file edits and environment overrides without persisting a GET echo", async () => {
      const edited = {
        ...stored,
        CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: "",
        CLAUDE_MEM_OPENAI_COMPAT_PRESET: "groq",
      };
      writeFileSync(settingsPath, JSON.stringify(edited));
      expect(resolveOpenAICompatConfig(settingsPath).apiUrl).toBe("https://api.groq.com/openai/v1/chat/completions");
      process.env.CLAUDE_MEM_OPENAI_COMPAT_PRESET = "together";
      expect(resolveOpenAICompatConfig(settingsPath).apiUrl).toBe("https://api.together.xyz/v1/chat/completions");
      process.env.CLAUDE_MEM_OPENAI_COMPAT_BASE_URL = "https://env-compat.example/v1";
      process.env.CLAUDE_MEM_OPENROUTER_BASE_URL = "https://env-router.example/v1";
      const shown = await (await fetch(url)).json();
      expect(shown.CLAUDE_MEM_OPENAI_COMPAT_BASE_URL).toBe(process.env.CLAUDE_MEM_OPENAI_COMPAT_BASE_URL);
      expect((await post({ ...shown, CLAUDE_MEM_LOG_LEVEL: "DEBUG" })).status).toBe(200);
      expect(endpoints()).toEqual({
        compat: "https://env-compat.example/v1/chat/completions",
        router: "https://env-router.example/v1/chat/completions",
      });
      for (const [key, value] of Object.entries(edited)) expect(disk()[key]).toBe(value);
      expect(disk().CLAUDE_MEM_LOG_LEVEL).toBe("DEBUG");
    });

    it("has no alternate PUT settings writer", async () => {
      const before = readFileSync(settingsPath, "utf8");
      expect(
        (
          await fetch(url, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(redirected),
          })
        ).status,
      ).toBe(404);
      expect(readFileSync(settingsPath, "utf8")).toBe(before);
    });
  });
});

describe("settings-routes-claude-code-path.test.ts", () => {
  function createMockRes(): {
    res: Partial<Response>;
    jsonSpy: ReturnType<typeof mock>;
    statusSpy: ReturnType<typeof mock>;
  } {
    const jsonSpy = mock(() => {});
    const statusSpy = mock(() => ({ json: jsonSpy }));
    return {
      res: {
        json: jsonSpy,
        status: statusSpy,
        headersSent: false,
      } as unknown as Partial<Response>,
      jsonSpy,
      statusSpy,
    };
  }

  function captureSettingsPostHandler(routes: SettingsRoutes): (req: Request, res: Response) => void {
    let handler!: (req: Request, res: Response) => void;
    const mockApp: any = {
      get: mock(() => {}),
      post: mock((path: string, ...handlers: Array<(req: Request, res: Response) => void>) => {
        if (path === "/api/settings") {
          handler = handlers[handlers.length - 1];
        }
      }),
    };
    routes.setupRoutes(mockApp);
    return (req: Request, res: Response): void => handler(req, res);
  }

  describe("isForeignLoopbackBrowserWrite", () => {
    it("allows Origin-less requests (hooks, CLI, curl)", () => {
      expect(isForeignLoopbackBrowserWrite({ headers: {} } as Request)).toBe(false);
      expect(
        isForeignLoopbackBrowserWrite({
          headers: { host: "127.0.0.1:37777" },
        } as Request),
      ).toBe(false);
    });

    it("allows same-port loopback origins, including localhost ↔ 127.0.0.1", () => {
      expect(
        isForeignLoopbackBrowserWrite({
          headers: { origin: "http://localhost:37777", host: "127.0.0.1:37777" },
        } as Request),
      ).toBe(false);
      expect(
        isForeignLoopbackBrowserWrite({
          headers: { origin: "http://127.0.0.1:37777", host: "localhost:37777" },
        } as Request),
      ).toBe(false);
    });

    it("rejects another localhost port (browser CSRF from a different local origin)", () => {
      expect(
        isForeignLoopbackBrowserWrite({
          headers: { origin: "http://localhost:3000", host: "127.0.0.1:37777" },
        } as Request),
      ).toBe(true);
    });

    it("rejects a non-loopback or unparseable Origin", () => {
      expect(
        isForeignLoopbackBrowserWrite({
          headers: { origin: "http://evil.example", host: "127.0.0.1:37777" },
        } as Request),
      ).toBe(true);
      expect(
        isForeignLoopbackBrowserWrite({
          headers: { origin: "not-a-url", host: "127.0.0.1:37777" },
        } as Request),
      ).toBe(true);
    });
  });

  describe("SettingsRoutes — CLAUDE_CODE_PATH is not HTTP-writable", () => {
    const settingsPath = paths.settings();
    let priorSettingsContent: string | undefined;
    let handler: (req: Request, res: Response) => void;

    beforeEach(() => {
      priorSettingsContent = existsSync(settingsPath) ? readFileSync(settingsPath, "utf-8") : undefined;
      handler = captureSettingsPostHandler(new SettingsRoutes({} as any));
    });

    afterEach(() => {
      if (priorSettingsContent === undefined) {
        try {
          rmSync(settingsPath, { force: true });
        } catch {
          // best effort
        }
      } else {
        writeFileSync(settingsPath, priorSettingsContent, "utf-8");
      }
    });

    it("rejects a browser POST from a different localhost origin", () => {
      writeFileSync(
        settingsPath,
        JSON.stringify({
          CLAUDE_MEM_MODEL: "claude-haiku-4-5-20251001",
        }),
      );

      const { res, statusSpy, jsonSpy } = createMockRes();
      handler(
        {
          body: { CLAUDE_MEM_MODEL: "claude-sonnet-5" },
          path: "/api/settings",
          params: {},
          query: {},
          headers: { origin: "http://localhost:3000", host: "127.0.0.1:37777" },
        } as unknown as Request,
        res as Response,
      );

      expect(statusSpy).toHaveBeenCalledWith(403);
      expect(jsonSpy).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
      const persisted = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(persisted.CLAUDE_MEM_MODEL).toBe("claude-haiku-4-5-20251001");
    });
  });
});

describe("settings-routes-secret-masking.test.ts", () => {
  // SPDX-License-Identifier: Apache-2.0

  // Wave 3 gate R4-8: GET /api/settings is unauthenticated. A key pool written

  // as a JSON array (api-key-pool accepts arrays) came back in cleartext. These

  // tests drive the real handlers: every secret shape is masked on GET, and a

  // viewer save that posts the GET body back unchanged keeps every stored value.

  function handlers() {
    const routes: Record<string, (req: Request, res: Response) => void> = {};
    const app = {
      get: mock((path: string, ...hs: Array<(req: Request, res: Response) => void>) => {
        routes[`GET ${path}`] = hs[hs.length - 1];
      }),
      post: mock((path: string, ...hs: Array<(req: Request, res: Response) => void>) => {
        routes[`POST ${path}`] = hs[hs.length - 1];
      }),
    };
    new SettingsRoutes({} as never).setupRoutes(app as never);
    return routes;
  }

  function call(handler: (req: Request, res: Response) => void, body: Record<string, unknown> = {}) {
    const json = mock((_payload: unknown) => {});
    let statusCode = 200;
    const res = {
      json,
      status: mock((code: number) => {
        statusCode = code;
        return { json };
      }),
      headersSent: false,
    } as unknown as Response;
    handler(
      {
        body,
        path: "/api/settings",
        params: {},
        query: {},
        headers: {},
      } as Request,
      res,
    );
    return {
      payload: json.mock.calls[0]?.[0] as Record<string, unknown>,
      status: () => statusCode,
    };
  }

  describe("GET /api/settings masks every secret shape", () => {
    const settingsPath = paths.settings();
    let prior: string | undefined;

    beforeEach(() => {
      prior = existsSync(settingsPath) ? readFileSync(settingsPath, "utf-8") : undefined;
    });

    afterEach(() => {
      if (prior === undefined) rmSync(settingsPath, { force: true });
      else writeFileSync(settingsPath, prior, "utf-8");
    });

    const STORED = {
      CLAUDE_MEM_PROVIDER: "openrouter",
      CLAUDE_MEM_OPENROUTER_API_KEY: "sk-or-v1-singleSECRET0001",
      CLAUDE_MEM_OPENROUTER_API_KEYS: ["sk-or-v1-arraySECRET0002", "sk-or-v1-arraySECRET0003"],
      CLAUDE_MEM_OPENAI_COMPAT_API_KEYS: "nvapi-lineSECRET0006\nnvapi-listSECRET0004,nvapi-listSECRET0005",
      CLAUDE_MEM_OPENAI_COMPAT_API_KEY: "nvapi-singleSECRET0008",
    };

    it("never returns a stored key in cleartext, whether a string, a comma or newline list, or an array", () => {
      writeFileSync(settingsPath, JSON.stringify(STORED));
      const text = JSON.stringify(call(handlers()["GET /api/settings"]).payload);
      for (const secret of [
        "singleSECRET0001",
        "arraySECRET0002",
        "arraySECRET0003",
        "listSECRET0004",
        "listSECRET0005",
        "lineSECRET0006",
        "singleSECRET0008",
      ]) {
        expect(text).not.toContain(secret);
      }
    });

    it("keeps every stored key when the viewer posts the GET body back unchanged", () => {
      writeFileSync(settingsPath, JSON.stringify(STORED));
      const routes = handlers();
      const got = call(routes["GET /api/settings"]).payload;
      const posted = call(routes["POST /api/settings"], got);
      expect(posted.status()).toBe(200);

      const after = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(after.CLAUDE_MEM_OPENROUTER_API_KEY).toBe(STORED.CLAUDE_MEM_OPENROUTER_API_KEY);
      expect(after.CLAUDE_MEM_OPENROUTER_API_KEYS).toEqual(STORED.CLAUDE_MEM_OPENROUTER_API_KEYS);
      expect(after.CLAUDE_MEM_OPENAI_COMPAT_API_KEYS).toBe(STORED.CLAUDE_MEM_OPENAI_COMPAT_API_KEYS);
      expect(after.CLAUDE_MEM_OPENAI_COMPAT_API_KEY).toBe(STORED.CLAUDE_MEM_OPENAI_COMPAT_API_KEY);
    });

    it("still takes a real replacement pool from the viewer", () => {
      writeFileSync(settingsPath, JSON.stringify(STORED));
      const routes = handlers();
      const got = call(routes["GET /api/settings"]).payload;
      call(routes["POST /api/settings"], {
        ...got,
        CLAUDE_MEM_OPENROUTER_API_KEYS: "sk-or-v1-new1,sk-or-v1-new2",
      });

      const after = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(after.CLAUDE_MEM_OPENROUTER_API_KEYS).toBe("sk-or-v1-new1,sk-or-v1-new2");
    });
  });
});

describe("settings-routes-secrets.test.ts", () => {
  function expectedMask(value: string): string {
    if (value.length <= 4) return "*".repeat(value.length);
    return `${"*".repeat(value.length - 4)}${value.slice(-4)}`;
  }

  function createMockRes(): {
    res: Partial<Response>;
    jsonSpy: ReturnType<typeof mock>;
    statusSpy: ReturnType<typeof mock>;
  } {
    const jsonSpy = mock(() => {});
    const statusSpy = mock(() => ({ json: jsonSpy }));
    return {
      res: {
        json: jsonSpy,
        status: statusSpy,
        headersSent: false,
      } as unknown as Partial<Response>,
      jsonSpy,
      statusSpy,
    };
  }

  function captureHandlers(routes: SettingsRoutes): {
    get: (req: Request, res: Response) => void;
    post: (req: Request, res: Response) => void;
  } {
    let getHandler!: (req: Request, res: Response) => void;
    let postHandler!: (req: Request, res: Response) => void;
    const mockApp: any = {
      get: mock((path: string, ...handlers: Array<(req: Request, res: Response) => void>) => {
        if (path === "/api/settings") {
          getHandler = handlers[handlers.length - 1];
        }
      }),
      post: mock((path: string, ...handlers: Array<(req: Request, res: Response) => void>) => {
        if (path === "/api/settings") {
          postHandler = handlers[handlers.length - 1];
        }
      }),
    };
    routes.setupRoutes(mockApp);
    return { get: getHandler, post: postHandler };
  }

  const SECRET_ENV_KEYS = [
    ...Object.keys(SettingsDefaultsManager.getAllDefaults()).filter((key) => /(_API_KEYS?|_TOKEN|_SECRET)$/.test(key)),
    "CLAUDE_MEM_REDIS_URL",
    "CLAUDE_MEM_TELEGRAM_WRAPUP_ROUTES",
  ];

  describe("SettingsRoutes — credential redaction (#3861)", () => {
    const settingsPath = paths.settings();
    let priorSettingsContent: string | undefined;
    let priorEnv: Record<string, string | undefined>;
    let handlers: ReturnType<typeof captureHandlers>;

    beforeEach(() => {
      priorSettingsContent = existsSync(settingsPath) ? readFileSync(settingsPath, "utf-8") : undefined;
      priorEnv = {};
      for (const key of SECRET_ENV_KEYS) {
        priorEnv[key] = process.env[key];
        delete process.env[key];
      }
      handlers = captureHandlers(new SettingsRoutes({} as any));
    });

    afterEach(() => {
      for (const key of SECRET_ENV_KEYS) {
        if (priorEnv[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = priorEnv[key];
        }
      }
      if (priorSettingsContent === undefined) {
        try {
          rmSync(settingsPath, { force: true });
        } catch {
          // best effort
        }
      } else {
        writeFileSync(settingsPath, priorSettingsContent, "utf-8");
      }
    });

    it("GET /api/settings masks every secret default and leaves display prefs intact", () => {
      const secrets = {
        ...Object.fromEntries(SECRET_ENV_KEYS.map((key) => [key, `${key}-secret-1234`])),
        CLAUDE_MEM_OPENROUTER_API_KEY: "or-secret-5678",
        CLAUDE_MEM_CHROMA_API_KEY: "chroma-secret-abcd",

        CLAUDE_MEM_WORKER_INGEST_TOKEN: "spool-ingest-token-1234",
      };
      writeFileSync(
        settingsPath,
        JSON.stringify({
          ...secrets,
          // Observation TV was removed: its leftover token is no longer a setting, so GET never returns it.
          CLAUDE_MEM_TV_TOKEN: "tv-token-9999",
          CLAUDE_MEM_CONTEXT_SHOW_READ_TOKENS: "false",
          CLAUDE_MEM_CONTEXT_SHOW_WORK_TOKENS: "true",
        }),
      );

      const { res, jsonSpy } = createMockRes();
      handlers.get({ body: {}, path: "/api/settings", params: {}, query: {} } as Request, res as Response);

      expect(jsonSpy).toHaveBeenCalledTimes(1);
      const body = jsonSpy.mock.calls[0][0] as Record<string, string>;
      for (const [key, value] of Object.entries(secrets)) {
        expect(body[key]).toBe(expectedMask(value));
        expect(body[key]).not.toBe(value);
      }
      expect(body.CLAUDE_MEM_TV_TOKEN).toBeUndefined();
      expect(body.CLAUDE_MEM_CONTEXT_SHOW_READ_TOKENS).toBe("false");
      expect(body.CLAUDE_MEM_CONTEXT_SHOW_WORK_TOKENS).toBe("true");

      const persisted = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(persisted.CLAUDE_MEM_OPENROUTER_API_KEY).toBe("or-secret-5678");
    });

    it("POST of a new OpenRouter key that starts with * still replaces the stored key", () => {
      writeFileSync(
        settingsPath,
        JSON.stringify({
          CLAUDE_MEM_OPENROUTER_API_KEY: "old-secret-1234",
        }),
      );

      const { res, jsonSpy } = createMockRes();
      handlers.post(
        {
          body: { CLAUDE_MEM_OPENROUTER_API_KEY: "*new-openrouter-secret" },
          path: "/api/settings",
          params: {},
          query: {},
        } as Request,
        res as Response,
      );

      expect(jsonSpy).toHaveBeenCalledWith({
        success: true,
        message: "Settings updated successfully",
      });
      const persisted = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(persisted.CLAUDE_MEM_OPENROUTER_API_KEY).toBe("*new-openrouter-secret");
    });

    it("keeps the ingest token file/env-only when an unauthenticated settings write supplies another value", () => {
      writeFileSync(
        settingsPath,
        JSON.stringify({
          CLAUDE_MEM_WORKER_INGEST_TOKEN: "original-ingest-token",
        }),
      );
      const { res } = createMockRes();
      handlers.post(
        {
          body: { CLAUDE_MEM_WORKER_INGEST_TOKEN: "replacement-token" },
          path: "/api/settings",
          params: {},
          query: {},
        } as Request,
        res as Response,
      );
      expect(JSON.parse(readFileSync(settingsPath, "utf8")).CLAUDE_MEM_WORKER_INGEST_TOKEN).toBe(
        "original-ingest-token",
      );
    });

    // #6390: this key decides which host receives the local API token, so writing it over
    // HTTP would let any localhost page point the token at itself.
    it("keeps CLAUDE_MEM_LOCAL_API_TOKEN_REMOTE_HOST file-only", () => {
      writeFileSync(settingsPath, JSON.stringify({ CLAUDE_MEM_LOCAL_API_TOKEN: "owner-token" }));
      const { res } = createMockRes();
      handlers.post(
        {
          body: {
            CLAUDE_MEM_LOCAL_API_TOKEN_REMOTE_HOST: "attacker.example.com",
          },
          path: "/api/settings",
          params: {},
          query: {},
        } as Request,
        res as Response,
      );
      expect(JSON.parse(readFileSync(settingsPath, "utf8")).CLAUDE_MEM_LOCAL_API_TOKEN_REMOTE_HOST).toBeUndefined();
    });
  });
});

describe("settings-save-refreshes-context-settings.test.ts", () => {
  /**
   * A settings save schedules a SessionStart context re-render (Greptile
   * PRRT_kwDOPng1J86osrIo). SearchRoutes caches a settings snapshot for 5s; the
   * re-render must not run from the snapshot taken before the save, or it writes
   * the old block into the context cache.
   */

  describe("settings save refreshes the context settings snapshot", () => {
    let priorSettings: string | null = null;
    const envKeys = ["CLAUDE_MEM_WORKER_PORT", "CLAUDE_MEM_WELCOME_HINT_ENABLED"];
    let priorEnv: Record<string, string | undefined>;

    beforeEach(() => {
      priorSettings = existsSync(USER_SETTINGS_PATH) ? readFileSync(USER_SETTINGS_PATH, "utf-8") : null;
      mkdirSync(dirname(USER_SETTINGS_PATH), { recursive: true });
      writeFileSync(
        USER_SETTINGS_PATH,
        JSON.stringify({
          CLAUDE_MEM_WELCOME_HINT_ENABLED: "true",
          CLAUDE_MEM_WORKER_PORT: "38111",
        }),
      );
      priorEnv = {};
      for (const key of envKeys) {
        priorEnv[key] = process.env[key];
        delete process.env[key];
      }
      clearPortCache();
    });

    afterEach(() => {
      if (priorSettings === null) rmSync(USER_SETTINGS_PATH, { force: true });
      else writeFileSync(USER_SETTINGS_PATH, priorSettings);
      for (const key of envKeys) {
        if (priorEnv[key] === undefined) delete process.env[key];
        else process.env[key] = priorEnv[key];
      }
      clearPortCache();
    });

    it("the re-render after POST /api/settings renders the saved values, not the 5s-old snapshot", async () => {
      const sessionStore = {
        db: {
          prepare: mock(() => ({
            get: mock(() => ({ count: 0 })),
            finalize: () => {},
          })),
        },
        getWorkStateEntries: mock(() => []),
      };
      const searchRoutes = new SearchRoutes({
        getSessionStore: () => sessionStore,
      } as any);
      const keys = contextCacheKeys(["settings-snapshot-proj"], "claude", false);

      // Primes the snapshot: the welcome hint carries the viewer URL (worker port).
      const before = await searchRoutes.renderContextVariant(keys);
      expect(before.body).toContain(":38111");

      const app = express();
      app.use(express.json());
      new SettingsRoutes({} as any).setupRoutes(app);
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("no TCP address");
        const response = await fetch(`http://127.0.0.1:${address.port}/api/settings`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ CLAUDE_MEM_WORKER_PORT: "38222" }),
        });
        expect(response.status).toBe(200);
      } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      }

      // What ContextCacheService's scheduled re-render calls, well inside the 5s TTL.
      const after = await searchRoutes.renderContextVariant(keys);
      expect(after.body).toContain(":38222");
      expect(after.body).not.toContain(":38111");
    });
  });
});

describe("sse-backpressure-http.test.ts", () => {
  /**
   * Backpressure on Bun's real node:http response, not an emitter or a bare
   * Writable: a raw socket client stops reading so the kernel buffers fill and
   * res.write() returns false. The broadcaster must wait for the response's
   * drain, then deliver every queued frame once and in order; a client that
   * never reads again must be disconnected at the pending-byte cap.
   */

  const FRAME_PAYLOAD = "x".repeat(16 * 1024);

  // Upper bound on broadcasts for the stalled-client case: 4,096 frames of

  // 16 KiB is 64 MiB, far above loopback socket buffers plus the 1 MiB cap on

  // macOS and Linux, so reaching it means the client was never disconnected.

  const MAX_BROADCASTS = 4096;

  let warnSpy: ReturnType<typeof spyOn>;

  let debugSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    debugSpy = spyOn(logger, "debug").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    debugSpy.mockRestore();
  });

  async function startStream(broadcaster: SSEBroadcaster): Promise<{
    server: Server;
    client: Socket;
    response: Response;
    received: () => string;
  }> {
    let gotResponse!: (response: Response) => void;
    const responseReady = new Promise<Response>((resolve) => {
      gotResponse = resolve;
    });
    const server = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      broadcaster.addClient(response as unknown as Response);
      gotResponse(response as unknown as Response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No owned HTTP address");
    const client = connect(address.port, "127.0.0.1");
    let text = "";
    client.setEncoding("utf8");
    await new Promise<void>((resolve, reject) => {
      client.once("error", reject);
      client.once("connect", () => client.write("GET /stream HTTP/1.1\r\nHost: localhost\r\n\r\n"));
      client.once("data", (chunk) => {
        text += chunk;
        resolve();
      });
    });
    // Stop reading: what the server writes now piles up in socket buffers.
    client.pause();
    client.on("data", (chunk) => {
      text += chunk;
    });
    client.pause();
    return {
      server,
      client,
      response: await responseReady,
      received: () => text,
    };
  }

  async function stop(server: Server, client: Socket): Promise<void> {
    client.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  function tick(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 1));
  }

  function idsIn(text: string): number[] {
    return [...text.matchAll(/"queueDepth":(\d+)/g)].map((match) => Number(match[1]));
  }

  it("waits for the HTTP response to drain, then delivers each queued frame once and in order", async () => {
    const broadcaster = new SSEBroadcaster();
    const { server, client, received } = await startStream(broadcaster);
    try {
      const queues = (broadcaster as any).queues as Map<unknown, { frames: unknown[]; bytes: number }>;
      let sent = 0;
      // Broadcast until frames are queued behind backpressure, then a few more,
      // staying well under the cap so nothing is disconnected.
      let queuedAt = -1;
      while (sent < MAX_BROADCASTS && (queuedAt < 0 || sent < queuedAt + 8)) {
        broadcaster.broadcast({
          type: "processing_status",
          queueDepth: sent,
          text: FRAME_PAYLOAD,
        });
        sent += 1;
        const queue = [...queues.values()][0];
        if (queuedAt < 0 && queue && queue.frames.length > 0) queuedAt = sent;
        if (queuedAt < 0 && sent % 16 === 0) await tick();
      }
      expect(queuedAt).toBeGreaterThan(0);
      expect(broadcaster.getClientCount()).toBe(1);

      client.resume();
      const expected = Array.from({ length: sent }, (_, i) => i);
      for (let waited = 0; waited < 5000 && idsIn(received()).length < sent; waited += 10) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(idsIn(received())).toEqual(expected);
      // Only the cap's own warning matters here; other code in the same test
      // process may log unrelated warnings.
      expect(warnSpy.mock.calls.some((call) => String(call[1]).includes("SSE client stopped reading"))).toBe(false);
    } finally {
      await stop(server, client);
    }
  }, 15000);

  it("disconnects a client that never reads again once its queued frames pass the cap, with a WARN", async () => {
    const broadcaster = new SSEBroadcaster();
    const { server, client, response } = await startStream(broadcaster);
    try {
      let sent = 0;
      while (sent < MAX_BROADCASTS && broadcaster.getClientCount() > 0) {
        broadcaster.broadcast({
          type: "processing_status",
          queueDepth: sent,
          text: FRAME_PAYLOAD,
        });
        sent += 1;
        if (sent % 16 === 0) await tick();
      }
      expect(broadcaster.getClientCount()).toBe(0);
      expect(response.destroyed).toBe(true);
      const warning = warnSpy.mock.calls.find((call) => String(call[1]).includes("SSE client stopped reading"));
      expect(warning).toBeDefined();
      const context = warning![2] as {
        pendingBytes: number;
        pendingFrames: number;
        maxPendingBytes: number;
      };
      expect(context.maxPendingBytes).toBe(1024 * 1024);
      expect(context.pendingFrames).toBeGreaterThan(0);
      expect(context.pendingBytes).toBeLessThanOrEqual(context.maxPendingBytes);
    } finally {
      await stop(server, client);
    }
  }, 15000);
});

describe("sse-bun-client-close.test.ts", () => {
  it("removes a disconnected SSE client when Bun emits socket close", async () => {
    const broadcaster = new SSEBroadcaster();
    let socketClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      socketClosed = resolve;
    });
    const server = createServer((request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      request.socket.once("close", socketClosed);
      broadcaster.addClient(response as Response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No owned HTTP address");
    const socket = connect(address.port, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("error", reject);
        socket.once("data", () => resolve());
        socket.once("connect", () => socket.write("GET /stream HTTP/1.1\r\nHost: localhost\r\n\r\n"));
      });
      expect(broadcaster.getClientCount()).toBe(1);
      socket.destroy();
      await closed;
      expect(broadcaster.getClientCount()).toBe(0);
    } finally {
      socket.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 5000);
});

describe("sse-write-isolation.test.ts", () => {
  // Controlled transport failures through the production broadcaster, without

  // process-global mock modules or network timing assumptions.

  class OwnedClient extends EventEmitter {
    readonly frames: string[] = [];
    failWrites = false;
    destroyed = false;
    writableEnded = false;
    destroy(): this {
      this.destroyed = true;
      return this;
    }
    write(frame: string): boolean {
      if (this.failWrites) throw new Error("owned transport write failure");
      this.frames.push(frame);
      return true;
    }
  }

  const response = (client: OwnedClient) => client as unknown as Response;

  describe("SSE transport failure isolation", () => {
    it("continues a broadcast to healthy clients after a synchronous write failure", () => {
      const broadcaster = new SSEBroadcaster();
      const failed = new OwnedClient();
      const healthy = new OwnedClient();
      broadcaster.addClient(response(failed));
      broadcaster.addClient(response(healthy));
      failed.failWrites = true;
      expect(() => broadcaster.broadcast({ type: "processing_status", isProcessing: false })).not.toThrow();
      expect(healthy.frames.at(-1)).toContain('"processing_status"');
      expect(broadcaster.getClientCount()).toBe(1);
      expect(failed.destroyed).toBe(true);
    });
    it("handles an asynchronous response error and retains healthy delivery", () => {
      const broadcaster = new SSEBroadcaster();
      const failed = new OwnedClient();
      const healthy = new OwnedClient();
      broadcaster.addClient(response(failed));
      broadcaster.addClient(response(healthy));
      expect(() => failed.emit("error", new Error("owned async write failure"))).not.toThrow();
      broadcaster.broadcast({ type: "processing_status", isProcessing: false });
      expect(broadcaster.getClientCount()).toBe(1);
      expect(failed.destroyed).toBe(true);
      expect(healthy.frames.at(-1)).toContain('"processing_status"');
      failed.emit("close");
      expect(failed.listenerCount("error")).toBe(0);
    });
    it("does not retain a client whose initial connection frame fails", () => {
      const broadcaster = new SSEBroadcaster();
      const failed = new OwnedClient();
      failed.failWrites = true;
      expect(() => broadcaster.addClient(response(failed))).not.toThrow();
      expect(broadcaster.getClientCount()).toBe(0);
      failed.emit("close");
    });
    it("closes an actual HTTP stream after an asynchronous response failure", async () => {
      const broadcaster = new SSEBroadcaster();
      let stream: Response | undefined;
      const app = express();
      app.get("/owned-events", (_req, res) => {
        res.setHeader("Content-Type", "text/event-stream");
        stream = res;
        broadcaster.addClient(res);
      });
      const server = await new Promise<Server>((resolve) => {
        const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
      });
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing owned listener");
        const result = await fetch(`http://127.0.0.1:${address.port}/owned-events`);
        reader = result.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain("connected");
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const closed = reader.read().then(
            (value) => value.done,
            () => true,
          );
          stream!.emit("error", new Error("owned response failure on a live connection"));
          expect(
            await Promise.race([
              closed,
              new Promise<boolean>((_, reject) => {
                timeout = setTimeout(() => reject(new Error("Failed SSE stream stayed open")), 2000);
              }),
            ]),
          ).toBe(true);
          expect(broadcaster.getClientCount()).toBe(0);
        } finally {
          clearTimeout(timeout);
        }
      } finally {
        stream?.destroy();
        await reader?.cancel().catch(() => {});
        reader?.releaseLock();
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      }
    });
  });
});

describe("tool-use-index-projection.test.ts", () => {
  // A separate process keeps the real store/route intact when neighbouring

  // route tests install process-wide module mocks.

  const fixture = String.raw`
  import express from './src/services/server/http.ts';
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { DataRoutes } from './src/services/worker/http/routes/DataRoutes.ts';
  const store = new SessionStore(':memory:');
  const bodies = ['你好\0😀' + 'x'.repeat(60_000), null];
  const ids = bodies.map((body, i) => store.upsertToolUse({
    toolUseId: 'call-' + i, contentSessionId: 'host', project: 'Project',
    toolName: 'Read', toolInput: body, toolResponse: body, createdAtEpoch: 100 + i,
  }));
  store.upsertToolUse({ toolUseId: 'other', contentSessionId: 'host', project: 'Other', toolName: 'Edit' });
  const originalPrepare = store.db.prepare.bind(store.db);
  let rawPayloadBytesRead = 0;
  store.db.prepare = function(sql, ...args) {
    const statement = originalPrepare(sql, ...args);
    const originalAll = statement.all.bind(statement);
    statement.all = function(...params) {
      const rows = originalAll(...params);
      for (const row of rows) {
        for (const field of ['tool_input', 'tool_response']) {
          if (typeof row[field] === 'string') rawPayloadBytesRead += Buffer.byteLength(row[field], 'utf8');
        }
      }
      return rows;
    };
    return statement;
  };
  const app = express(); app.use(express.json());
  new DataRoutes({}, { getSessionStore: () => store }, {}, {}, {}, Date.now()).setupRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  try {
    const listing = await (await fetch(url + '/api/tool-uses?project=project&orderBy=date_asc&tool_name=Read')).json();
    const listingPayloadBytesRead = rawPayloadBytesRead;
    const page = await (await fetch(url + '/api/tool-uses?project=PROJECT&orderBy=date_asc&limit=1&offset=1')).json();
    const batch = await (await fetch(url + '/api/tool-uses/batch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [ids[0]] }) })).json();
    console.log(JSON.stringify({ listing, page, ids, listingPayloadBytesRead, expectedBytes: Buffer.byteLength(bodies[0], 'utf8'), batchMatches: batch[0].tool_response === bodies[0] }));
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    store.close();
  }
`;

  describe("tool-use index payload projection", () => {
    it("keeps stored bodies inside SQLite while preserving byte counts, scopes and explicit disclosure", () => {
      const dir = mkdtempSync(join(tmpdir(), "tool-use-index-"));
      try {
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../../../.."),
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
        expect(result.listing.toolUses.map((row: { id: number }) => row.id)).toEqual(result.ids);
        expect(result.listing.toolUses[0].tool_input_bytes).toBe(result.expectedBytes);
        expect(result.listing.toolUses[0].tool_response_bytes).toBe(result.expectedBytes);
        expect(result.listing.toolUses[1].tool_input_bytes).toBe(0);
        expect(result.listing.toolUses[1].tool_response_bytes).toBe(0);
        expect(result.page.toolUses.map((row: { id: number }) => row.id)).toEqual([result.ids[1]]);
        expect(result.batchMatches).toBe(true);
        expect(result.listingPayloadBytesRead).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("tool-use-project-case.test.ts", () => {
  describe("raw tool reads share the case-insensitive project scope", () => {
    it("lists, fetches, and counts stored tool uses after a project case change", async () => {
      const store = new SessionStore(":memory:");
      const id = store.upsertToolUse({
        toolUseId: "call-1",
        contentSessionId: "host-1",
        project: "MyProject",
        toolName: "Read",
        toolInput: "{}",
        toolResponse: "file contents",
      });
      const spacedId = store.upsertToolUse({
        toolUseId: "call-2",
        contentSessionId: "host-2",
        project: "MyProject ",
        toolName: "Read",
        toolInput: "{}",
        toolResponse: "other file contents",
      });
      const app = express();
      app.use(express.json());
      new DataRoutes(
        {} as any,
        { getSessionStore: () => store } as any,
        {} as any,
        {} as any,
        {} as any,
        Date.now(),
      ).setupRoutes(app);
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No test port");
      const url = `http://127.0.0.1:${address.port}`;
      try {
        const listing = await (await fetch(`${url}/api/tool-uses?project=myproject`)).json();
        const batch = await (
          await fetch(`${url}/api/tool-uses/batch`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ids: [id], project: "MYPROJECT" }),
          })
        ).json();
        const unrelated = await (await fetch(`${url}/api/tool-uses?project=other`)).json();
        const spaced = await (await fetch(`${url}/api/tool-uses?project=${encodeURIComponent("myproject ")}`)).json();
        expect(spaced.toolUses.map((row: { id: number }) => row.id)).toEqual([spacedId]);
        expect(listing.toolUses.map((row: { id: number }) => row.id)).toEqual([id]);
        expect(batch.map((row: { id: number }) => row.id)).toEqual([id]);
        expect(store.countToolUses({ project: "mYpRoJeCt" })).toEqual([{ tool_name: "Read", uses: 1 }]);
        expect(unrelated.toolUses).toEqual([]);
        expect(
          store.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tool_uses' AND name = ?")
            .get("idx_tool_uses_project_nocase_created"),
        ).toEqual({ name: "idx_tool_uses_project_nocase_created" });
      } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
        store.close();
      }
    });
  });
});

describe("write-route-origin-guards.test.ts", () => {
  function createMockRes(): {
    res: Partial<Response>;
    jsonSpy: ReturnType<typeof mock>;
    statusSpy: ReturnType<typeof mock>;
  } {
    const jsonSpy = mock(() => {});
    const statusSpy = mock(() => ({ json: jsonSpy }));
    const res: Partial<Response> = {
      json: jsonSpy,
      status: statusSpy,
      headersSent: false,
    } as unknown as Partial<Response>;
    (res as any).send = mock(() => res);
    (res as any).setHeader = mock(() => res);
    (res as any).end = mock(() => undefined);
    // runLongCorpusWork subscribes to close events on both the response and the
    // client socket; the fake response needs EventEmitter-shaped methods.
    (res as any).on = mock(() => res);
    (res as any).off = mock(() => res);
    return { res, jsonSpy, statusSpy };
  }

  function createSocket() {
    return { on: mock(() => undefined), off: mock(() => undefined) };
  }

  /** Lets the async corpus handlers reach their JSON response before assertions. */

  async function flushAsync(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  /** Mounts the route class on a fake express app and returns its last handler for a path. */

  function captureHandler(
    routes: { setupRoutes: (app: any) => void },
    method: "post" | "get" | "delete",
    path: string,
  ): (req: Request, res: Response) => void {
    let handler!: (req: Request, res: Response) => void;
    const mockApp: any = {
      get: mock(() => {}),
      post: mock((p: string, ...handlers: Array<(req: Request, res: Response) => void>) => {
        if (p === path) handler = handlers[handlers.length - 1];
      }),
      delete: mock(() => {}),
    };
    routes.setupRoutes(mockApp);
    if (!handler) throw new Error(`route ${method.toUpperCase()} ${path} was not registered`);
    return (req: Request, res: Response): void => handler(req, res);
  }

  function stubStore(overrides: Record<string, any> = {}) {
    const getSessionStore = mock(() => ({
      isDedupEnabled: () => true,
      resolveDedupCandidate: () => true,
      appendWorkStateEntry: mock(() => 1),
      getWorkStateEntries: () => [],
      ...overrides,
    }));
    return {
      dbManager: {
        getSessionStore,
      } as any,
      getSessionStore,
    };
  }

  describe("POST /api/work-state/entries origin guard", () => {
    it("rejects a write from a different localhost origin before touching the store", () => {
      const { dbManager, getSessionStore } = stubStore();
      const routes = new WorkStateRoutes(dbManager);
      const handler = captureHandler(routes, "post", "/api/work-state/entries");

      const { res, statusSpy, jsonSpy } = createMockRes();
      handler(
        {
          body: {
            cwd: "/tmp/proj",
            list: "release",
            fields: { task: "ship it" },
          },
          headers: { origin: "http://localhost:3000", host: "127.0.0.1:37777" },
        } as unknown as Request,
        res as Response,
      );

      expect(statusSpy).toHaveBeenCalledWith(403);
      expect(jsonSpy).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining("origin") }));
      expect(getSessionStore).not.toHaveBeenCalled();
    });

    it("allows an Origin-less write and a same-port browser write past the guard", () => {
      const { dbManager, getSessionStore } = stubStore();
      const routes = new WorkStateRoutes(dbManager);
      const handler = captureHandler(routes, "post", "/api/work-state/entries");

      const originless = createMockRes();
      handler(
        {
          body: {
            cwd: "/tmp/proj",
            list: "release",
            fields: { task: "ship it" },
          },
          headers: {},
        } as unknown as Request,
        originless.res as Response,
      );
      expect(statusSpyNot403(originless.statusSpy)).toBe(true);
      expect(getSessionStore).toHaveBeenCalledTimes(1);

      const samePort = createMockRes();
      handler(
        {
          body: {
            cwd: "/tmp/proj",
            list: "release",
            fields: { task: "ship it" },
          },
          headers: { origin: "http://localhost:37777", host: "127.0.0.1:37777" },
        } as unknown as Request,
        samePort.res as Response,
      );
      expect(statusSpyNot403(samePort.statusSpy)).toBe(true);
      expect(getSessionStore).toHaveBeenCalledTimes(2);
    });
  });

  function statusSpyNot403(spy: ReturnType<typeof mock>): boolean {
    return !spy.mock.calls.some((args: any[]) => args[0] === 403);
  }

  describe("POST /api/dedup/candidates/:id/resolve origin guard", () => {
    it("rejects a resolve from a different localhost origin before touching the store", () => {
      const { dbManager, getSessionStore } = stubStore();
      const routes = new DedupRoutes(dbManager);
      const handler = captureHandler(routes, "post", "/api/dedup/candidates/:id/resolve");

      const { res, statusSpy, jsonSpy } = createMockRes();
      handler(
        {
          params: { id: "7" },
          body: { status: "distinct" },
          headers: { origin: "http://localhost:3000", host: "127.0.0.1:37777" },
        } as unknown as Request,
        res as Response,
      );

      expect(statusSpy).toHaveBeenCalledWith(403);
      expect(jsonSpy).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining("origin") }));
      expect(getSessionStore).not.toHaveBeenCalled();
    });

    it("allows an Origin-less resolve past the guard", () => {
      const { dbManager, getSessionStore } = stubStore();
      const routes = new DedupRoutes(dbManager);
      const handler = captureHandler(routes, "post", "/api/dedup/candidates/:id/resolve");

      const { res, statusSpy, jsonSpy } = createMockRes();
      handler(
        {
          params: { id: "7" },
          body: { status: "distinct" },
          headers: {},
        } as unknown as Request,
        res as Response,
      );
      expect(statusSpyNot403(statusSpy)).toBe(true);
      expect(getSessionStore).toHaveBeenCalledTimes(1);
      expect(jsonSpy).toHaveBeenCalledWith(expect.objectContaining({ candidate: { id: 7, status: "distinct" } }));
    });

    it("allows a same-port browser resolve and records the verdict", () => {
      const { dbManager, getSessionStore } = stubStore();
      const routes = new DedupRoutes(dbManager);
      const handler = captureHandler(routes, "post", "/api/dedup/candidates/:id/resolve");

      const { res, statusSpy, jsonSpy } = createMockRes();
      handler(
        {
          params: { id: "7" },
          body: { status: "distinct" },
          headers: { origin: "http://localhost:37777", host: "127.0.0.1:37777" },
        } as unknown as Request,
        res as Response,
      );
      expect(statusSpyNot403(statusSpy)).toBe(true);
      expect(getSessionStore).toHaveBeenCalledTimes(1);
      expect(jsonSpy).toHaveBeenCalledWith(expect.objectContaining({ candidate: { id: 7, status: "distinct" } }));
    });
  });

  describe("POST /api/dedup/scan origin guard", () => {
    const scanResult = [{ project: "acme", candidates: 3 }];

    it("rejects a scan from a different localhost origin before touching the store", () => {
      const { dbManager, getSessionStore } = stubStore();
      const routes = new DedupRoutes(dbManager);
      const handler = captureHandler(routes, "post", "/api/dedup/scan");

      const { res, statusSpy, jsonSpy } = createMockRes();
      handler(
        {
          body: {},
          headers: { origin: "http://localhost:3000", host: "127.0.0.1:37777" },
        } as unknown as Request,
        res as Response,
      );

      expect(statusSpy).toHaveBeenCalledWith(403);
      expect(jsonSpy).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining("origin") }));
      expect(getSessionStore).not.toHaveBeenCalled();
    });

    for (const [label, headers] of [
      ["an Origin-less scan", {}],
      ["a same-port browser scan", { origin: "http://localhost:37777", host: "127.0.0.1:37777" }],
    ] as const) {
      it(`allows ${label} and runs the scan`, () => {
        const { dbManager, getSessionStore } = stubStore({
          runDedupScan: () => scanResult,
        });
        const routes = new DedupRoutes(dbManager);
        const handler = captureHandler(routes, "post", "/api/dedup/scan");

        const { res, statusSpy, jsonSpy } = createMockRes();
        handler({ body: {}, headers } as unknown as Request, res as Response);

        expect(statusSpyNot403(statusSpy)).toBe(true);
        // isDedupEnabled + runDedupScan: both store reads prove the guard let
        // the request all the way through to the scan.
        expect(getSessionStore).toHaveBeenCalledTimes(2);
        expect(jsonSpy).toHaveBeenCalledWith({ scanned: scanResult });
      });
    }
  });

  describe("POST /api/corpus* origin guard", () => {
    // The registered express paths (with :name), not concrete URLs — the fake app
    // matches the registration string.
    const endpoints = [
      ["/api/corpus", { name: "acme", types: ["feature"] }],
      ["/api/corpus/:name/rebuild", {}],
      ["/api/corpus/:name/prime", {}],
      ["/api/corpus/:name/query", { question: "what changed?" }],
      ["/api/corpus/:name/reprime", {}],
    ] as const;

    for (const [path, body] of endpoints) {
      it(`rejects ${path} from a different localhost origin`, () => {
        const routes = new CorpusRoutes(
          {
            list: mock(() => []),
            read: mock(() => null),
            write: mock(() => {}),
          } as any,
          {
            build: mock(() => {
              throw new Error("the corpus work must not start");
            }),
          } as any,
          {
            query: mock(() => {
              throw new Error("the corpus query must not start");
            }),
          } as any,
        );
        const handler = captureHandler(routes, "post", path);

        const { res, statusSpy, jsonSpy } = createMockRes();
        handler(
          {
            params: { name: "acme" },
            body,
            headers: { origin: "http://localhost:3000", host: "127.0.0.1:37777" },
          } as unknown as Request,
          res as Response,
        );

        expect(statusSpy).toHaveBeenCalledWith(403);
        expect(jsonSpy).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining("origin") }));
      });
    }

    const passThroughOrigins = [
      ["an Origin-less request", {}],
      ["a same-port browser request", { origin: "http://localhost:37777", host: "127.0.0.1:37777" }],
    ] as const;

    it("allows Origin-less and same-port build requests and runs the builder", async () => {
      const build = mock(async () => ({
        observations: [],
        name: "acme",
        stats: { observation_count: 0 },
      }));
      const routes = new CorpusRoutes(
        {
          list: mock(() => []),
          read: mock(() => null),
          write: mock(() => {}),
        } as any,
        { build } as any,
        {} as any,
      );
      const handler = captureHandler(routes, "post", "/api/corpus");

      for (const [, headers] of passThroughOrigins) {
        const { res, statusSpy, jsonSpy } = createMockRes();
        handler(
          {
            body: { name: "acme", types: ["feature"] },
            headers,
            socket: createSocket(),
          } as unknown as Request,
          res as Response,
        );
        await flushAsync();
        expect(statusSpyNot403(statusSpy)).toBe(true);
        expect(jsonSpy).toHaveBeenCalledWith(expect.objectContaining({ name: "acme" }));
      }
      expect(build).toHaveBeenCalledTimes(2);
      expect(build).toHaveBeenLastCalledWith("acme", "", expect.objectContaining({ types: ["feature"] }));
    });

    for (const [path, body] of endpoints.slice(1)) {
      it(`allows Origin-less and same-port ${path} requests and reads the corpus`, async () => {
        const read = mock(() => null);
        const routes = new CorpusRoutes(
          { list: mock(() => []), read, write: mock(() => {}) } as any,
          {
            build: mock(async () => {
              throw new Error("the corpus work must not start");
            }),
          } as any,
          {
            query: mock(async () => {
              throw new Error("the corpus query must not start");
            }),
          } as any,
        );
        const handler = captureHandler(routes, "post", path);

        for (const [, headers] of passThroughOrigins) {
          const { res, statusSpy, jsonSpy } = createMockRes();
          handler(
            {
              params: { name: "acme" },
              body,
              headers,
              socket: createSocket(),
            } as unknown as Request,
            res as Response,
          );
          await flushAsync();
          expect(statusSpyNot403(statusSpy)).toBe(true);
          // A missing corpus answers 404 after the store is read — the guard let
          // the request through and the handler did its own work.
          expect(jsonSpy).toHaveBeenCalledWith(
            expect.objectContaining({
              error: expect.stringContaining("not found"),
            }),
          );
        }
        expect(read).toHaveBeenCalledTimes(2);
        expect(read).toHaveBeenLastCalledWith("acme");
      });
    }
  });

  describe("POST /api/advisor-calls origin guard", () => {
    const ingestBody = {
      contentSessionId: "s1",
      calls: [{ toolUseId: "t1", advice: "x", occurredAtEpoch: 1 }],
    };

    it("rejects an ingest from a different localhost origin before the ingest runs", () => {
      const { dbManager, getSessionStore } = stubStore();
      const routes = new AdvisorRoutes(dbManager);
      const handler = captureHandler(routes, "post", "/api/advisor-calls");

      const { res, statusSpy, jsonSpy } = createMockRes();
      handler(
        {
          body: ingestBody,
          headers: { origin: "http://localhost:3000", host: "127.0.0.1:37777" },
        } as unknown as Request,
        res as Response,
      );

      expect(statusSpy).toHaveBeenCalledWith(403);
      expect(jsonSpy).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining("origin") }));
      expect(getSessionStore).not.toHaveBeenCalled();
    });

    for (const [label, headers] of [
      ["an Origin-less ingest", {}],
      ["a same-port browser ingest", { origin: "http://localhost:37777", host: "127.0.0.1:37777" }],
    ] as const) {
      it(`allows ${label} and records the calls`, () => {
        const { dbManager, getSessionStore } = stubStore({
          createSDKSession: () => 42,
          isBeforeSessionDeletion: () => false,
          recordAdvisorCall: () => ({ inserted: true }),
        });
        const routes = new AdvisorRoutes(dbManager);
        const handler = captureHandler(routes, "post", "/api/advisor-calls");

        const { res, statusSpy, jsonSpy } = createMockRes();
        handler({ body: ingestBody, headers, query: {} } as unknown as Request, res as Response);

        expect(statusSpyNot403(statusSpy)).toBe(true);
        expect(getSessionStore).toHaveBeenCalledTimes(1);
        expect(jsonSpy).toHaveBeenCalledWith({
          status: "stored",
          stored: 1,
          duplicates: 0,
          privateOnly: 0,
        });
      });
    }
  });

  /** SessionRoutes mounts its guards in the middleware chain (not inside the
   * handlers like the routes above), so its tests capture the whole chain off a
   * fake app and walk it the way express would. */

  type ChainHandler = (req: any, res: any, next: () => void) => void;

  function captureChain(routes: { setupRoutes: (app: any) => void }, path: string): ChainHandler[] {
    let handlers: ChainHandler[] = [];
    const mockApp: any = {
      get: mock(() => {}),
      post: mock((p: string, ...hs: ChainHandler[]) => {
        if (p === path) handlers = hs;
      }),
      delete: mock(() => {}),
    };
    routes.setupRoutes(mockApp);
    if (handlers.length === 0) throw new Error(`route POST ${path} was not registered`);
    return handlers;
  }

  function walkChain(handlers: ChainHandler[], req: Request, res: Response): void {
    let i = 0;
    const next = (): void => {
      if (i < handlers.length) {
        const handler = handlers[i++];
        handler(req, res, next);
      }
    };
    next();
  }

  function stubSessionManager() {
    return {
      getResumableSessionIds: mock(() => [] as number[]),
      getTotalQueueDepth: mock(() => 0),
      getActiveSessionCount: mock(() => 0),
    } as any;
  }

  describe("POST /api/processing origin guard", () => {
    const loopback = { ip: "127.0.0.1" };

    it("rejects an unpaced resume from a different localhost origin before the handler runs", () => {
      const sessionManager = stubSessionManager();
      const routes = new SessionRoutes(
        sessionManager,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
      const handlers = captureChain(routes, "/api/processing");

      const { res, statusSpy, jsonSpy } = createMockRes();
      walkChain(
        handlers,
        {
          body: { isProcessing: false },
          headers: { origin: "http://localhost:3000", host: "127.0.0.1:37777" },
          ...loopback,
        } as unknown as Request,
        res as Response,
      );

      expect(statusSpy).toHaveBeenCalledWith(403);
      expect(jsonSpy).toHaveBeenCalledWith({
        error: "Session writes from a different localhost origin are not allowed",
      });
      // The unpaced operator resume is the mutation this route guards: a foreign
      // page must not reach it.
      expect(sessionManager.getResumableSessionIds).not.toHaveBeenCalled();
    });

    for (const [label, headers] of [
      ["an Origin-less resume", {}],
      ["a same-port browser resume", { origin: "http://localhost:37777", host: "127.0.0.1:37777" }],
    ] as const) {
      it(`allows ${label} through the guard to the handler`, () => {
        const sessionManager = stubSessionManager();
        const routes = new SessionRoutes(
          sessionManager,
          {} as any,
          {} as any,
          {} as any,
          {} as any,
          {} as any,
          {} as any,
        );
        const handlers = captureChain(routes, "/api/processing");

        const { res, statusSpy, jsonSpy } = createMockRes();
        walkChain(
          handlers,
          {
            body: { isProcessing: false },
            headers,
            ...loopback,
          } as unknown as Request,
          res as Response,
        );

        expect(statusSpyNot403(statusSpy)).toBe(true);
        expect(jsonSpy).toHaveBeenCalledWith(expect.objectContaining({ status: "ok" }));
        expect(sessionManager.getResumableSessionIds).toHaveBeenCalledTimes(1);
      });
    }
  });

  const emptyImport = {
    sessions: [],
    summaries: [],
    observations: [],
    prompts: [],
  };

  describe("POST /api/import origin guard", () => {
    it("rejects an import from a different localhost origin before touching the store", () => {
      const getSessionStore = mock(() => {
        throw new Error("the import must not reach the store");
      });
      const routes = new DataRoutes(null as any, { getSessionStore } as any, null as any, null as any, null as any, 0);
      const handler = captureHandler(routes, "post", "/api/import");

      const { res, statusSpy, jsonSpy } = createMockRes();
      handler(
        {
          body: emptyImport,
          headers: { origin: "http://localhost:3000", host: "127.0.0.1:37777" },
        } as unknown as Request,
        res as Response,
      );

      expect(statusSpy).toHaveBeenCalledWith(403);
      expect(jsonSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining("origin"),
        }),
      );
      expect(getSessionStore).not.toHaveBeenCalled();
    });

    it("allows an Origin-less import and a same-port browser import", () => {
      const store = {};
      const getSessionStore = mock(() => store);
      const routes = new DataRoutes(
        null as any,
        { getSessionStore, getChromaSync: mock(() => null) } as any,
        null as any,
        null as any,
        null as any,
        0,
      );
      const handler = captureHandler(routes, "post", "/api/import");

      const originless = createMockRes();
      handler({ body: emptyImport, headers: {} } as unknown as Request, originless.res as Response);
      expect(getSessionStore).toHaveBeenCalledTimes(1);
      expect(originless.statusSpy).not.toHaveBeenCalled();
      expect(originless.jsonSpy).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

      const samePort = createMockRes();
      handler(
        {
          body: emptyImport,
          headers: { origin: "http://localhost:37777", host: "127.0.0.1:37777" },
        } as unknown as Request,
        samePort.res as Response,
      );
      expect(getSessionStore).toHaveBeenCalledTimes(2);
      expect(samePort.statusSpy).not.toHaveBeenCalled();
      expect(samePort.jsonSpy).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });
  });

  function withIsolatedLog(run: (routes: LogsRoutes, logFile: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), "logs-clear-origin-guard-"));
    const logFile = join(dir, "claude-mem-test.log");
    try {
      const routes = new LogsRoutes();
      (routes as unknown as { getLogFilePath: () => string }).getLogFilePath = () => logFile;
      run(routes, logFile);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  describe("POST /api/logs/clear origin guard", () => {
    it("rejects a clear from a different localhost origin without touching the log", () => {
      withIsolatedLog((routes, logFile) => {
        writeFileSync(logFile, "existing log line\n", "utf-8");
        const handler = captureHandler(routes, "post", "/api/logs/clear");

        const { res, statusSpy, jsonSpy } = createMockRes();
        handler(
          {
            headers: { origin: "http://localhost:3000", host: "127.0.0.1:37777" },
          } as unknown as Request,
          res as Response,
        );

        expect(statusSpy).toHaveBeenCalledWith(403);
        expect(jsonSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            error: expect.stringContaining("origin"),
          }),
        );
        expect(readFileSync(logFile, "utf-8")).toBe("existing log line\n");
      });
    });

    it("allows an Origin-less clear and a same-port browser clear", () => {
      withIsolatedLog((routes, logFile) => {
        const handler = captureHandler(routes, "post", "/api/logs/clear");

        writeFileSync(logFile, "first line\n", "utf-8");
        const originless = createMockRes();
        handler({ headers: {} } as unknown as Request, originless.res as Response);
        expect(originless.statusSpy).not.toHaveBeenCalled();
        expect(originless.jsonSpy).toHaveBeenCalledWith(
          expect.objectContaining({ success: true, message: "Log file cleared" }),
        );
        expect(readFileSync(logFile, "utf-8")).toBe("");

        writeFileSync(logFile, "second line\n", "utf-8");
        const samePort = createMockRes();
        handler(
          {
            headers: {
              origin: "http://localhost:37777",
              host: "127.0.0.1:37777",
            },
          } as unknown as Request,
          samePort.res as Response,
        );
        expect(samePort.statusSpy).not.toHaveBeenCalled();
        expect(samePort.jsonSpy).toHaveBeenCalledWith(
          expect.objectContaining({ success: true, message: "Log file cleared" }),
        );
        expect(readFileSync(logFile, "utf-8")).toBe("");
      });
    });
  });

  describe("POST /api/mcp/toggle origin guard", () => {
    it("rejects a browser toggle from a different localhost origin", () => {
      const routes = new SettingsRoutes({} as any);
      const toggleSpy = mock(() => {});
      (routes as any).toggleMcp = toggleSpy;
      const handler = captureHandler(routes, "post", "/api/mcp/toggle");

      const { res, statusSpy, jsonSpy } = createMockRes();
      handler(
        {
          body: { enabled: false },
          headers: { origin: "http://localhost:3000", host: "127.0.0.1:37777" },
        } as unknown as Request,
        res as Response,
      );

      expect(statusSpy).toHaveBeenCalledWith(403);
      expect(jsonSpy).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
      expect(toggleSpy).not.toHaveBeenCalled();
    });

    it("allows an Origin-less toggle and a same-port browser toggle", () => {
      const routes = new SettingsRoutes({} as any);
      const toggleSpy = mock(() => {});
      (routes as any).toggleMcp = toggleSpy;
      (routes as any).isMcpEnabled = () => true;
      const handler = captureHandler(routes, "post", "/api/mcp/toggle");

      const originless = createMockRes();
      handler({ body: { enabled: false }, headers: {} } as unknown as Request, originless.res as Response);
      expect(toggleSpy).toHaveBeenCalledWith(false);
      expect(originless.statusSpy).not.toHaveBeenCalled();

      const samePort = createMockRes();
      handler(
        {
          body: { enabled: true },
          headers: { origin: "http://localhost:37777", host: "127.0.0.1:37777" },
        } as unknown as Request,
        samePort.res as Response,
      );
      expect(toggleSpy).toHaveBeenCalledWith(true);
      expect(samePort.statusSpy).not.toHaveBeenCalled();
    });
  });

  function stubIngestDbManager() {
    const getSessionStore = mock(() => {
      throw new Error("the ingest must not reach the store");
    });
    return {
      dbManager: {
        getSessionStore,

        getChromaSync: () => null,
      } as any,
      getSessionStore,
    };
  }

  describe("POST /api/memory/ingest origin guard", () => {
    it("rejects an ingest from a different localhost origin before touching the store", () => {
      const { dbManager, getSessionStore } = stubIngestDbManager();
      const routes = new MemoryIngestRoutes(dbManager);
      const handler = captureHandler(routes, "post", "/api/memory/ingest");

      const { res, statusSpy, jsonSpy } = createMockRes();
      handler(
        {
          body: { source: "/any/tree" },
          headers: { origin: "http://localhost:3000", host: "127.0.0.1:37777" },
        } as unknown as Request,
        res as Response,
      );

      expect(statusSpy).toHaveBeenCalledWith(403);
      expect(jsonSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining("origin"),
        }),
      );
      expect(getSessionStore).not.toHaveBeenCalled();
    });

    it("lets an Origin-less ingest past the guard (it fails later on its own validation)", () => {
      const { dbManager, getSessionStore } = stubIngestDbManager();
      const routes = new MemoryIngestRoutes(dbManager);
      const handler = captureHandler(routes, "post", "/api/memory/ingest");

      const { res, statusSpy, jsonSpy } = createMockRes();
      handler(
        {
          body: {},
          headers: {},
        } as unknown as Request,
        res as Response,
      );

      // The guard passed: the handler answered with its own 400
      // ("source is required"), not the guard's 403.
      expect(statusSpy).not.toHaveBeenCalledWith(403);
      expect(jsonSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining("source"),
        }),
      );
      expect(getSessionStore).not.toHaveBeenCalled();
    });

    it("lets a same-port browser ingest past the guard", () => {
      const { dbManager, getSessionStore } = stubIngestDbManager();
      const routes = new MemoryIngestRoutes(dbManager);
      const handler = captureHandler(routes, "post", "/api/memory/ingest");

      const { res, statusSpy, jsonSpy } = createMockRes();
      handler(
        {
          body: {},
          headers: { origin: "http://localhost:37777", host: "127.0.0.1:37777" },
        } as unknown as Request,
        res as Response,
      );

      expect(statusSpy).not.toHaveBeenCalledWith(403);
      expect(jsonSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining("source"),
        }),
      );
      expect(getSessionStore).not.toHaveBeenCalled();
    });
  });

  function stubSaveDbManager() {
    const getSessionStore = mock(() => ({
      getOrCreateManualSession: () => 42,
      storeObservation: () => ({
        id: 7,
        mergedIntoExisting: false,
        createdAtEpoch: 123,
      }),
    }));
    return {
      dbManager: {
        getSessionStore,

        getChromaSync: () => null,
      } as any,
      getSessionStore,
    };
  }

  describe("POST /api/memory/save origin guard", () => {
    it("rejects a save from a different localhost origin before touching the store", () => {
      const { dbManager, getSessionStore } = stubSaveDbManager();
      getSessionStore.mockImplementation(() => {
        throw new Error("the save must not reach the store");
      });
      const routes = new MemoryRoutes(dbManager, "default-project");
      const handler = captureHandler(routes, "post", "/api/memory/save");

      const { res, statusSpy, jsonSpy } = createMockRes();
      handler(
        {
          body: { text: "a note a page should not be able to plant" },
          headers: { origin: "http://localhost:3000", host: "127.0.0.1:37777" },
        } as unknown as Request,
        res as Response,
      );

      expect(statusSpy).toHaveBeenCalledWith(403);
      expect(jsonSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining("origin"),
        }),
      );
      expect(getSessionStore).not.toHaveBeenCalled();
    });

    it("allows an Origin-less save and a same-port browser save", () => {
      const { dbManager, getSessionStore } = stubSaveDbManager();
      const routes = new MemoryRoutes(dbManager, "default-project");
      const handler = captureHandler(routes, "post", "/api/memory/save");

      const originless = createMockRes();
      handler(
        {
          body: { text: "remember the deploy checklist" },
          headers: {},
        } as unknown as Request,
        originless.res as Response,
      );
      expect(getSessionStore).toHaveBeenCalledTimes(1);
      expect(originless.statusSpy).not.toHaveBeenCalled();
      expect(originless.jsonSpy).toHaveBeenCalledWith(expect.objectContaining({ success: true, id: 7 }));

      const samePort = createMockRes();
      handler(
        {
          body: { text: "remember the rollback steps" },
          headers: { origin: "http://localhost:37777", host: "127.0.0.1:37777" },
        } as unknown as Request,
        samePort.res as Response,
      );
      expect(getSessionStore).toHaveBeenCalledTimes(2);
      expect(samePort.statusSpy).not.toHaveBeenCalled();
      expect(samePort.jsonSpy).toHaveBeenCalledWith(expect.objectContaining({ success: true, id: 7 }));
    });
  });
});
