// Merged from 11 test files (claude-mem-messages.test.ts, observation-spool-timing.test.ts, session-init-context.test.ts, session-init-event-time.test.ts, session-init-plugin-cache-skip.test.ts, session-init-qwen-absent-submitted-prompt.test.ts, session-init-record-prompt.test.ts, session-init-semantic-platform-source.test.ts, session-init-submitted-prompt.test.ts, session-init-timeout.test.ts, session-init-worker-outage.test.ts); each keeps its own describe block.
import { afterEach, beforeEach, describe, expect, it, afterAll, beforeAll, spyOn } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type NormalizedHookInput } from "#/cli/types.js";
import { createServer, type Server, type Socket } from "node:net";
import { pathToFileURL } from "node:url";
import { LIVE_OBSERVER_HANDOFF_TIMEOUT_MS } from "#/cli/live-observer-event.js";
import { getEventHandler } from "#/cli/handlers/index.js";
import {
  sessionInitHandler,
  setSessionInitDependenciesForTesting,
  recordSessionPrompt,
  SessionPromptNotRecordedError,
} from "#/cli/handlers/session-init.js";
import { contextHandler } from "#/cli/handlers/context.js";
import { CLAUDE_CONFIG_DIR } from "#/shared/paths.js";
import express from "#/services/server/http.js";
import { claudeCodeAdapter } from "#/cli/adapters/claude-code.js";
import { SessionStore } from "#/services/sqlite/SessionStore.js";
import { type DatabaseManager } from "#/services/worker/DatabaseManager.js";
import { SessionManager } from "#/services/worker/SessionManager.js";
import { SessionRoutes } from "#/services/worker/http/routes/SessionRoutes.js";
import { SettingsDefaultsManager, type SettingsDefaults } from "#/shared/SettingsDefaultsManager.js";
import { HOOK_TIMEOUTS } from "#/shared/hook-constants.js";

describe("observation-spool-timing.test.ts", () => {
  // Hook wall-time contract: PostToolUse hands off once and exits. With the

  // worker down (refused) or wedged (accepts, never answers), the handler must

  // still return well inside a tool-call's latency budget.

  //

  // Each measurement runs in its own `bun` process, like a real hook. In a full

  // `bun test tests` run, other files' module mocks, `?fresh` worker-utils

  // imports and the process-wide settings memos (hook-settings, worker-utils port

  // cache) leaked into this file: the handler skipped capture, or every handoff

  // went to the default port 37777 (a live worker on a dev machine) instead of

  // the black hole below. A child process has none of that state.

  const HOOK_WALL_TIME_BUDGET_MS = 200;

  // Handler plus the bounded live handoff, with scheduler headroom on shared CI.

  const HOOK_EXIT_WORST_CASE_BUDGET_MS = LIVE_OBSERVER_HANDOFF_TIMEOUT_MS + 500;

  const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

  const moduleUrl = (relativePath: string) => pathToFileURL(join(REPO_ROOT, relativePath)).href;

  const tempDataDirs: string[] = [];

  let blackHole: { server: Server; sockets: Socket[] } | null = null;

  async function listen(server: Server): Promise<number> {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port bound");
    return address.port;
  }

  async function closedPort(): Promise<number> {
    const server = createServer();
    const port = await listen(server);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
  }

  async function blackHolePort(): Promise<number> {
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
    });
    blackHole = { server, sockets };
    return listen(server);
  }

  interface HookTiming {
    /** observationHandler.execute alone. */
    handlerMs: number;
    /** Handler plus settleHookSpoolNudges(), i.e. what hookCommand waits for before exit. */
    throughNudgeSettleMs: number;
    spooledToolUseIds: string[];
  }

  /** Run the observation hook once in a fresh process pointed at `workerPort`. */

  async function timeObservationHookInChild(workerPort: number): Promise<HookTiming> {
    const dataDir = mkdtempSync(join(tmpdir(), "claude-mem-hook-spool-timing-"));
    tempDataDirs.push(dataDir);
    const source = `
    const { observationHandler } = await import(${JSON.stringify(moduleUrl("src/cli/handlers/observation.ts"))});
    const { settleHookSpoolNudges } = await import(${JSON.stringify(moduleUrl("src/cli/spool-hook-event.ts"))});
    const { HookSpool } = await import(${JSON.stringify(moduleUrl("src/shared/hook-spool.ts"))});
    const startedAt = performance.now();
    const result = await observationHandler.execute({
      sessionId: 'timing-session',
      cwd: ${JSON.stringify(dataDir)},
      platform: 'claude-code',
      toolName: 'Bash',
      toolInput: { command: 'ls' },
      toolResponse: { stdout: '' },
      toolUseId: 'toolu_timing_1',
    });
    const handlerMs = performance.now() - startedAt;
    await settleHookSpoolNudges();
    const throughNudgeSettleMs = performance.now() - startedAt;
    if (result.continue !== true) throw new Error('handler did not continue: ' + JSON.stringify(result));
    const spooledToolUseIds = (await new HookSpool().entries())
      .filter(entry => entry.kind === 'observation')
      .map(entry => entry.payload.toolUseId);
    console.log(JSON.stringify({ handlerMs, throughNudgeSettleMs, spooledToolUseIds }));
  `;
    const child = Bun.spawn([process.execPath, "-e", source], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        CLAUDE_MEM_DATA_DIR: dataDir,
        CLAUDE_MEM_WORKER_PORT: String(workerPort),
        CLAUDE_MEM_WORKER_HOST: "127.0.0.1",
        CLAUDE_MEM_TELEMETRY: "0",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (exitCode !== 0) throw new Error(`timing child exited ${exitCode}: ${stderr}`);
    const resultLine = stdout.trim().split("\n").pop() ?? "";
    return JSON.parse(resultLine) as HookTiming;
  }

  afterEach(async () => {
    if (blackHole) {
      blackHole.sockets.forEach((socket) => socket.destroy());
      await new Promise<void>((resolve) => blackHole!.server.close(() => resolve()));
      blackHole = null;
    }
    for (const dataDir of tempDataDirs.splice(0)) rmSync(dataDir, { recursive: true, force: true });
  });

  describe("observation hook wall time with the worker unavailable", () => {
    it(`returns in < ${HOOK_WALL_TIME_BUDGET_MS}ms when the worker port refuses connections, and the event is skipped`, async () => {
      const timing = await timeObservationHookInChild(await closedPort());

      expect(timing.handlerMs).toBeLessThan(HOOK_WALL_TIME_BUDGET_MS);
      expect(timing.spooledToolUseIds).toEqual([]);
      expect(timing.throughNudgeSettleMs).toBeLessThan(HOOK_WALL_TIME_BUDGET_MS);
    });

    it(`returns in < ${HOOK_WALL_TIME_BUDGET_MS}ms when the worker accepts but never answers (wedged)`, async () => {
      const timing = await timeObservationHookInChild(await blackHolePort());

      expect(timing.handlerMs).toBeLessThan(HOOK_WALL_TIME_BUDGET_MS);
      expect(timing.spooledToolUseIds).toEqual([]);
      // Proves the handoff reached the wedged worker and waited out its timeout.
      expect(timing.throughNudgeSettleMs).toBeGreaterThanOrEqual(LIVE_OBSERVER_HANDOFF_TIMEOUT_MS - 50);
      expect(timing.throughNudgeSettleMs).toBeLessThan(HOOK_EXIT_WORST_CASE_BUDGET_MS);
    });
  });
});

describe("session-init-event-time.test.ts", () => {
  // The UserPromptSubmit hook stamps the prompt's source time, and the

  // transcript anchor forwards its line's own time (null when it has none), so

  // the worker can tell new work in a deleted session from content that

  // predates the deletion. Runs in its own process: other suites mock this module.

  describe("session-init sends eventOccurredAtEpochMs", () => {
    it("stamps the hook clock for a live hook and forwards the transcript line time unchanged", () => {
      const script = `
      const initBodies = [];
      const { sessionInitHandler, recordSessionPrompt, setSessionInitDependenciesForTesting } = await import('./src/cli/handlers/session-init.ts');
      setSessionInitDependenciesForTesting({
        loadFromFileOnce: () => ({ CLAUDE_MEM_EXCLUDED_PROJECTS: '', CLAUDE_MEM_RUNTIME: 'worker',
          CLAUDE_MEM_SEMANTIC_INJECT: 'false', CLAUDE_MEM_SEMANTIC_INJECT_LIMIT: '5' }),
        resolveRuntimeContext: () => ({ runtime: 'worker' }),
        shouldTrackProject: () => true,
        getSessionInitRequestTimeoutMs: () => 12000,
        executeWithWorkerFallback: async (apiPath, method, body) => {
          if (apiPath === '/api/sessions/init') initBodies.push(body);
          return { sessionDbId: 42, promptNumber: 1 };
        },
        isWorkerFallback: () => false,
      });
      const before = Date.now();
      await sessionInitHandler.execute({ sessionId: 'hook', cwd: process.cwd(), platform: 'claude-code', prompt: 'hello' });
      const after = Date.now();
      await recordSessionPrompt({ sessionId: 'line', cwd: process.cwd(), platform: 'codex', prompt: 'timed', eventOccurredAtEpochMs: 1234 });
      await recordSessionPrompt({ sessionId: 'untimed', cwd: process.cwd(), platform: 'codex', prompt: 'untimed', eventOccurredAtEpochMs: null });
      const [hook, line, untimed] = initBodies.map(body => body.eventOccurredAtEpochMs);
      if (!(typeof hook === 'number' && hook >= before && hook <= after)) throw new Error('hook time ' + hook);
      if (line !== 1234) throw new Error('line time ' + line);
      if (untimed !== null) throw new Error('untimed ' + untimed);
    `;
      const result = Bun.spawnSync({
        cmd: [process.execPath, "--eval", script],
        cwd: process.cwd(),
        env: { ...process.env, CLAUDE_MEM_INTERNAL: undefined },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(new TextDecoder().decode(result.stderr)).toBe("");
      expect(result.exitCode).toBe(0);
    });
  });
});

describe("session-init-plugin-cache-skip.test.ts", () => {
  const PLUGINS_DIR_NAME = "plugins";

  const PLUGIN_CACHE_DIR_NAME = "cache";

  const CLAUDE_MEM_PLUGIN_OWNER = "thedotmack";

  const CLAUDE_MEM_PLUGIN_NAME = "claude-mem";

  const PLUGIN_VERSION_DIR_NAME = "13.12.4";

  describe("sessionInitHandler plugin cache self-capture guard", () => {
    afterEach(() => {
      setSessionInitDependenciesForTesting();
    });

    it("skips session init when the SDK hook cwd is inside the installed plugin cache", async () => {
      const workerCalls: Array<{
        apiPath: string;
        method: string;
        body: unknown;
      }> = [];
      setSessionInitDependenciesForTesting({
        executeWithWorkerFallback: async (apiPath, method, body) => {
          workerCalls.push({ apiPath, method, body });
          return { sessionDbId: 42, promptNumber: 1 };
        },
      });

      const cwd = join(
        CLAUDE_CONFIG_DIR,
        PLUGINS_DIR_NAME,
        PLUGIN_CACHE_DIR_NAME,
        CLAUDE_MEM_PLUGIN_OWNER,
        CLAUDE_MEM_PLUGIN_NAME,
        PLUGIN_VERSION_DIR_NAME,
      );
      const savedInternal = process.env.CLAUDE_MEM_INTERNAL;
      delete process.env.CLAUDE_MEM_INTERNAL;
      try {
        const result = await sessionInitHandler.execute({
          sessionId: "observer-sdk-session",
          cwd,
          platform: "claude-code",
          prompt: "observer prompt",
        });

        expect(result.continue).toBe(true);
        expect(result.suppressOutput).toBe(true);
        expect(workerCalls).toEqual([]);
      } finally {
        if (savedInternal === undefined) {
          delete process.env.CLAUDE_MEM_INTERNAL;
        } else {
          process.env.CLAUDE_MEM_INTERNAL = savedInternal;
        }
      }
    });
  });
});

describe("session-init-record-prompt.test.ts", () => {
  // The transcript watcher anchors each turn through recordSessionPrompt (#3653).

  // Unlike the fail-open hook handler, it must report a prompt the worker did not

  // record, or the watcher checkpoints past a turn that was never anchored (R5-2).

  const turn = {
    sessionId: "transcript-session",
    cwd: "/tmp/session-init-record-prompt",
    platform: "codex",
    prompt: "a transcript turn that must be anchored",
  };

  /** The worker answers every init call with `reply`; `fallback` marks it as executeWithWorkerFallback's fallback. */

  function useWorkerReply(reply: unknown, fallback: boolean): void {
    setSessionInitDependenciesForTesting({
      loadFromFileOnce: () => ({ CLAUDE_MEM_SEMANTIC_INJECT: "false" }) as unknown as SettingsDefaults,
      resolveRuntimeContext: () => ({ runtime: "worker" }),
      shouldTrackProject: () => true,
      getSessionInitRequestTimeoutMs: () => 10_000,
      executeWithWorkerFallback: async () => reply as never,
      isWorkerFallback: () => fallback,
      consumeWorkerOutageNotice: async () => null,
    });
  }

  describe("recordSessionPrompt (the transcript anchor)", () => {
    afterEach(() => {
      setSessionInitDependenciesForTesting();
    });

    for (const reason of ["worker_unreachable", "worker_api_503", "worker_api_429"]) {
      it(`throws when the worker call fell back (${reason}); the hook handler stays fail-open`, async () => {
        useWorkerReply({ continue: true, reason }, true);

        const failure = await recordSessionPrompt(turn).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(SessionPromptNotRecordedError);
        expect((failure as SessionPromptNotRecordedError).reason).toBe(reason);

        const hookResult = await sessionInitHandler.execute(turn);
        expect(hookResult.continue).toBe(true);
      });
    }

    it("does not throw on a reply it cannot read: a retry could never succeed", async () => {
      useWorkerReply({ unexpected: true }, false);
      await expect(recordSessionPrompt(turn)).resolves.toMatchObject({
        continue: true,
      });
    });

    it("returns normally once the prompt is recorded", async () => {
      useWorkerReply({ sessionDbId: 7, promptNumber: 1 }, false);
      await expect(recordSessionPrompt(turn)).resolves.toMatchObject({
        continue: true,
      });
    });

    it("treats a deliberate skip as a skip, not a failure", async () => {
      useWorkerReply({ skipped: true, reason: "project_excluded" }, false);
      await expect(recordSessionPrompt(turn)).resolves.toMatchObject({
        continue: true,
      });

      useWorkerReply({ sessionDbId: 7, promptNumber: 1, skipped: true, reason: "private" }, false);
      await expect(recordSessionPrompt(turn)).resolves.toMatchObject({
        continue: true,
      });
    });
  });
});

describe("session-init-semantic-platform-source.test.ts", () => {
  const SESSION_INIT_TIMEOUT_MS = HOOK_TIMEOUTS.SESSION_INIT_REQUEST;

  describe("sessionInitHandler semantic injection platform source", () => {
    it("includes normalized platformSource in semantic context request payload", async () => {
      const env = { ...process.env };
      delete env.CLAUDE_MEM_INTERNAL;
      const prompt = "Please restore the platform-specific context for semantic injection.";
      const script = `
      const workerCallLog = [];
      const { sessionInitHandler, setSessionInitDependenciesForTesting } = await import('./src/cli/handlers/session-init.ts');
      setSessionInitDependenciesForTesting({
        loadFromFileOnce: () => ({
          CLAUDE_MEM_EXCLUDED_PROJECTS: '',
          CLAUDE_MEM_RUNTIME: 'worker',
          CLAUDE_MEM_SEMANTIC_INJECT: 'true',
          CLAUDE_MEM_SEMANTIC_INJECT_LIMIT: '7',
        }),
        resolveRuntimeContext: () => ({ runtime: 'worker' }),
        // Stubbed with its siblings: the real reader touches settings.json,
        // which prints a creation notice on stderr in a fresh data dir.
        getSessionInitRequestTimeoutMs: () => ${SESSION_INIT_TIMEOUT_MS},
        shouldTrackProject: () => true,
        executeWithWorkerFallback: async (apiPath, method, body, options) => {
          workerCallLog.push({ path: apiPath, method, body, options });
          if (apiPath === '/api/sessions/init') return { sessionDbId: 42, promptNumber: 1 };
          if (apiPath === '/api/context/semantic') return { context: 'semantic context', count: 1 };
          throw new Error('Unexpected worker call: ' + apiPath);
        },
        isWorkerFallback: () => false,
      });
      const result = await sessionInitHandler.execute({
        sessionId: 'session-semantic-platform',
        cwd: '/tmp/session-init-semantic-platform-test',
        platform: 'claude-code',
        prompt: ${JSON.stringify(prompt)},
      });
      const semanticCall = workerCallLog.find(call => call.path === '/api/context/semantic');
      const initCall = workerCallLog.find(call => call.path === '/api/sessions/init');
      if (!result.continue || !result.suppressOutput) throw new Error('unexpected result ' + JSON.stringify(result));
      if (!semanticCall) throw new Error('semantic call missing: ' + JSON.stringify(workerCallLog));
      if (!initCall) throw new Error('init call missing: ' + JSON.stringify(workerCallLog));
      if (semanticCall.method !== 'POST') throw new Error('semantic method mismatch: ' + semanticCall.method);
      const body = semanticCall.body;
      if (body.q !== ${JSON.stringify(prompt)} || body.limit !== '7' || body.platformSource !== 'claude') {
        throw new Error('semantic body mismatch: ' + JSON.stringify(body));
      }
    `;

      const result = Bun.spawnSync({
        cmd: [process.execPath, "--eval", script],
        cwd: process.cwd(),
        env,
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(new TextDecoder().decode(result.stderr)).toBe("");
      expect(new TextDecoder().decode(result.stdout)).toBe("");
      expect(result.exitCode).toBe(0);
    });
  });
});

describe("session-init-timeout.test.ts", () => {
  const SESSION_INIT_REQUEST_TIMEOUT_MS = 12000;

  describe("sessionInitHandler request timeout", () => {
    it("passes the dedicated session-init timeout to the worker request (#3434)", () => {
      const env = { ...process.env };
      delete env.CLAUDE_MEM_INTERNAL;
      const script = `
      const workerCallLog = [];
      const { sessionInitHandler, setSessionInitDependenciesForTesting } = await import('./src/cli/handlers/session-init.ts');
      setSessionInitDependenciesForTesting({
        loadFromFileOnce: () => ({
          CLAUDE_MEM_EXCLUDED_PROJECTS: '',
          CLAUDE_MEM_RUNTIME: 'worker',
          CLAUDE_MEM_SEMANTIC_INJECT: 'false',
          CLAUDE_MEM_SEMANTIC_INJECT_LIMIT: '5',
        }),
        resolveRuntimeContext: () => ({ runtime: 'worker' }),
        shouldTrackProject: () => true,
        getSessionInitRequestTimeoutMs: () => ${SESSION_INIT_REQUEST_TIMEOUT_MS},
        executeWithWorkerFallback: async (apiPath, method, body, options) => {
          workerCallLog.push({ path: apiPath, method, body, options });
          return { sessionDbId: 42, promptNumber: 1 };
        },
        isWorkerFallback: () => false,
      });
      await sessionInitHandler.execute({
        sessionId: 'session-init-timeout',
        cwd: '/tmp/session-init-timeout-test',
        platform: 'claude-code',
        prompt: 'Please initialize this session without blocking the prompt loop.',
      });
      const initCall = workerCallLog.find(call => call.path === '/api/sessions/init');
      if (!initCall) throw new Error('session init worker call missing');
      if (typeof initCall.options?.timeoutMs !== 'number' || initCall.options.timeoutMs <= 0 || initCall.options.timeoutMs > ${SESSION_INIT_REQUEST_TIMEOUT_MS}) {
        throw new Error('timeout mismatch: ' + JSON.stringify(initCall.options));
      }
    `;

      const result = Bun.spawnSync({
        cmd: [process.execPath, "--eval", script],
        cwd: process.cwd(),
        env,
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(new TextDecoder().decode(result.stderr)).toBe("");
      expect(new TextDecoder().decode(result.stdout)).toBe("");
      expect(result.exitCode).toBe(0);
    });

    it("passes the dedicated session-init timeout to the server runtime request (#3434)", () => {
      const env = { ...process.env };
      delete env.CLAUDE_MEM_INTERNAL;
      const script = `
      const serverCalls = [];
      const { sessionInitHandler, setSessionInitDependenciesForTesting } = await import('./src/cli/handlers/session-init.ts');
      setSessionInitDependenciesForTesting({
        loadFromFileOnce: () => ({
          CLAUDE_MEM_EXCLUDED_PROJECTS: '',
          CLAUDE_MEM_RUNTIME: 'server',
          CLAUDE_MEM_SEMANTIC_INJECT: 'false',
          CLAUDE_MEM_SEMANTIC_INJECT_LIMIT: '5',
        }),
        resolveRuntimeContext: () => ({
          runtime: 'server',
          projectId: 'server-project-1',
          serverBaseUrl: 'http://server.test',
          client: {
            startSession: async (input, options) => {
              serverCalls.push({ input, options });
              return { session: { id: 'server-session-1' } };
            },
          },
        }),
        shouldTrackProject: () => true,
        getSessionInitRequestTimeoutMs: () => ${SESSION_INIT_REQUEST_TIMEOUT_MS},
        executeWithWorkerFallback: async () => {
          throw new Error('worker fallback should not be called in server success path');
        },
        isWorkerFallback: () => false,
        logServerFallback: () => {},
      });
      await sessionInitHandler.execute({
        sessionId: 'server-session-init-timeout',
        cwd: '/tmp/server-session-init-timeout-test',
        platform: 'claude-code',
        prompt: 'Please initialize the server runtime without blocking the prompt loop.',
      });
      if (serverCalls.length !== 1) throw new Error('server startSession count mismatch: ' + serverCalls.length);
      if (serverCalls[0].options?.timeoutMs !== Math.floor(${SESSION_INIT_REQUEST_TIMEOUT_MS} / 2)) {
        throw new Error('server timeout mismatch: ' + JSON.stringify(serverCalls[0].options));
      }
    `;

      const result = Bun.spawnSync({
        cmd: [process.execPath, "--eval", script],
        cwd: process.cwd(),
        env,
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(new TextDecoder().decode(result.stderr)).toBe("");
      expect(new TextDecoder().decode(result.stdout)).toBe("");
      expect(result.exitCode).toBe(0);
    });

    it("does not reset the full timeout budget after server fallback (#3434)", () => {
      const env = { ...process.env };
      delete env.CLAUDE_MEM_INTERNAL;
      const fallbackTimeoutMs = 8000;
      const script = `
      const workerCalls = [];
      const serverCalls = [];
      const { sessionInitHandler, setSessionInitDependenciesForTesting } = await import('./src/cli/handlers/session-init.ts');
      const { ServerClientError } = await import('./src/services/hooks/server-client.ts');
      setSessionInitDependenciesForTesting({
        loadFromFileOnce: () => ({
          CLAUDE_MEM_EXCLUDED_PROJECTS: '',
          CLAUDE_MEM_RUNTIME: 'server',
          CLAUDE_MEM_SEMANTIC_INJECT: 'false',
          CLAUDE_MEM_SEMANTIC_INJECT_LIMIT: '5',
        }),
        resolveRuntimeContext: () => ({
          runtime: 'server',
          projectId: 'server-project-1',
          serverBaseUrl: 'http://server.test',
          client: {
            startSession: async (input, options) => {
              serverCalls.push({ input, options });
              await new Promise(resolve => setTimeout(resolve, 50));
              throw new ServerClientError('timeout', 'simulated server timeout');
            },
          },
        }),
        shouldTrackProject: () => true,
        getSessionInitRequestTimeoutMs: () => ${fallbackTimeoutMs},
        executeWithWorkerFallback: async (apiPath, method, body, options) => {
          workerCalls.push({ apiPath, method, body, options });
          return { sessionDbId: 42, promptNumber: 1 };
        },
        isWorkerFallback: () => false,
        logServerFallback: () => {},
      });
      await sessionInitHandler.execute({
        sessionId: 'server-fallback-budget',
        cwd: '/tmp/server-fallback-budget-test',
        platform: 'claude-code',
        prompt: 'Please initialize through server fallback without exceeding the host deadline.',
      });
      if (serverCalls[0].options?.timeoutMs !== Math.floor(${fallbackTimeoutMs} / 2)) {
        throw new Error('server timeout mismatch: ' + JSON.stringify(serverCalls[0].options));
      }
      const initCall = workerCalls.find(call => call.apiPath === '/api/sessions/init');
      if (!initCall) throw new Error('worker init call missing');
      if (typeof initCall.options?.timeoutMs !== 'number' || initCall.options.timeoutMs <= 0 || initCall.options.timeoutMs >= ${fallbackTimeoutMs}) {
        throw new Error('worker fallback timeout reused full budget: ' + JSON.stringify(initCall.options));
      }
    `;

      const result = Bun.spawnSync({
        cmd: [process.execPath, "--eval", script],
        cwd: process.cwd(),
        env,
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(new TextDecoder().decode(result.stderr)).toBe("");
      expect(new TextDecoder().decode(result.stdout)).toBe("");
      expect(result.exitCode).toBe(0);
    });
  });
});

describe("session-init-worker-outage.test.ts", () => {
  const OUTAGE_NOTICE =
    "claude-mem worker unreachable for 3 consecutive hooks — memory features are degraded, but your prompts are not blocked.";

  /** Worker down: every worker call falls back, and the notice store answers with `pendingNotice`. */

  function useUnreachableWorker(pendingNotice: string | null): Array<string | undefined> {
    const noticeRequests: Array<string | undefined> = [];
    setSessionInitDependenciesForTesting({
      loadFromFileOnce: () => ({ CLAUDE_MEM_SEMANTIC_INJECT: "false" }) as unknown as SettingsDefaults,
      resolveRuntimeContext: () => ({ runtime: "worker" }),
      shouldTrackProject: () => true,
      executeWithWorkerFallback: async () => ({ continue: true, reason: "worker_unreachable" }) as never,
      isWorkerFallback: () => true,
      consumeWorkerOutageNotice: async (sessionId) => {
        noticeRequests.push(sessionId);
        return pendingNotice;
      },
    });
    return noticeRequests;
  }

  async function submitPrompt() {
    return sessionInitHandler.execute({
      sessionId: "session-outage",
      cwd: "/tmp/session-init-worker-outage",
      platform: "claude-code",
      prompt: "a prompt that must never be blocked",
    });
  }

  describe("sessionInitHandler during a worker outage (plan-17 step 2)", () => {
    afterEach(() => {
      setSessionInitDependenciesForTesting();
    });

    it("lets the prompt through and shows the pending outage notice as systemMessage", async () => {
      const noticeRequests = useUnreachableWorker(OUTAGE_NOTICE);

      const result = await submitPrompt();

      expect(result.continue).toBe(true);
      expect(result.exitCode).toBe(0);
      expect(result.systemMessage).toBe(OUTAGE_NOTICE);
      expect(noticeRequests).toEqual(["session-outage"]);
    });

    it("lets the prompt through silently when no notice is pending", async () => {
      useUnreachableWorker(null);

      const result = await submitPrompt();

      expect(result.continue).toBe(true);
      expect(result.exitCode).toBe(0);
      expect(result.systemMessage).toBeUndefined();
    });
  });
});
