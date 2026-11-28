// Merged from 10 test files (cleanup-v12_4_3.test.ts, health-monitor-local-api-token.test.ts, health-monitor-version-timeout.test.ts, plugin-disabled-check.test.ts, shell-quote-pin.test.ts, tsconfig-module-resolution.test.ts, typescript-api-imports.test.ts, version-consistency.test.ts, windows-hide-regressions.test.ts, worker-json-status.test.ts); each keeps its own describe block.
import { describe, it, expect, beforeEach, afterEach, spyOn, afterAll, beforeAll } from "bun:test";
import * as fs from "node:fs";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import path, { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { runOneTimeV12_4_3Cleanup } from "../../src/services/infrastructure/CleanupV12_4_3.js";
import { SessionStore } from "../../src/services/sqlite/SessionStore.js";
import { OBSERVER_SESSIONS_PROJECT } from "../../src/shared/paths.js";
import { logger } from "../../src/utils/logger.js";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import net, { type AddressInfo } from "node:net";
import { httpShutdown, waitForReadiness } from "../../src/services/infrastructure/HealthMonitor.js";
import { SettingsDefaultsManager } from "../../src/shared/SettingsDefaultsManager.js";
import { checkVersionMatch } from "../../src/services/infrastructure/index.js";
import { isPluginDisabledInClaudeSettings } from "../../src/shared/plugin-state.js";
import { fileURLToPath } from "node:url";
import { quote } from "shell-quote";
import { spawnSync } from "node:child_process";
import { buildStatusOutput, formatDependencyHealthHint } from "../../src/services/worker-service.js";
import { DEPENDENCY_STATUS_LABELS, type DependencyName } from "../../src/shared/dependency-health.js";

describe("cleanup-v12_4_3.test.ts", () => {
  let loggerSpies: ReturnType<typeof spyOn>[] = [];

  function silenceLogger(): void {
    loggerSpies = [
      spyOn(logger, "info").mockImplementation(() => {}),
      spyOn(logger, "debug").mockImplementation(() => {}),
      spyOn(logger, "warn").mockImplementation(() => {}),
      spyOn(logger, "error").mockImplementation(() => {}),
    ];
  }

  function restoreLogger(): void {
    loggerSpies.forEach((s) => s.mockRestore());
    loggerSpies = [];
  }

  function makeObservation(title: string) {
    return {
      type: "discovery",
      title,
      subtitle: null,
      facts: [],
      narrative: title,
      concepts: [],
      files_read: [],
      files_modified: [],
    };
  }

  function seedDatabase(
    dbPath: string,
    opts: { observerSessions: number; stuckCount: number },
  ): { observerSessionDbIds: number[]; keepSessionDbId: number } {
    const store = new SessionStore(dbPath);
    const epoch = Date.now();

    const observerSessionDbIds: number[] = [];
    for (let i = 0; i < opts.observerSessions; i++) {
      const sessionDbId = store.createSDKSession(`obs-content-${i}`, OBSERVER_SESSIONS_PROJECT, `prompt ${i}`);
      // Cascade rows depend on memory_session_id being set: createSDKSession inserts NULL.
      store.updateMemorySessionId(sessionDbId, `obs-memory-${i}`);
      observerSessionDbIds.push(sessionDbId);
      store.saveUserPrompt(`obs-content-${i}`, 1, `prompt ${i}`);
      store.storeObservation(`obs-memory-${i}`, OBSERVER_SESSIONS_PROJECT, makeObservation(`obs ${i}`));
    }

    const keepSessionDbId = store.createSDKSession("keep-content", "real-project", "survives");
    store.updateMemorySessionId(keepSessionDbId, "keep-memory");
    store.saveUserPrompt("keep-content", 1, "survives");

    // pending_messages has no SessionStore store method — seed via the raw handle.
    const insertPending = store.db.prepare(
      `INSERT INTO pending_messages (session_db_id, content_session_id, message_type, status, created_at_epoch)
     VALUES (?, 'keep-content', 'observation', 'processing', ?)`,
    );
    for (let i = 0; i < opts.stuckCount; i++) {
      insertPending.run(keepSessionDbId, epoch);
    }

    store.close();
    return { observerSessionDbIds, keepSessionDbId };
  }

  describe("runOneTimeV12_4_3Cleanup", () => {
    let tmpDataDir: string;

    beforeEach(() => {
      tmpDataDir = mkdtempSync(path.join(tmpdir(), "cleanup-v12_4_3-"));
      silenceLogger();
    });

    afterEach(() => {
      restoreLogger();
      rmSync(tmpDataDir, { recursive: true, force: true });
    });

    it("writes a no-db marker when the DB is missing", () => {
      runOneTimeV12_4_3Cleanup(tmpDataDir);

      const markerPath = path.join(tmpDataDir, ".cleanup-v12.4.3-applied");
      expect(existsSync(markerPath)).toBe(true);

      const payload = JSON.parse(readFileSync(markerPath, "utf8"));
      expect(payload.skipped).toBe("no-db");
      expect(payload.backupPath).toBeNull();
      expect(payload.counts).toEqual({
        observerSessions: 0,
        observerCascadeRows: 0,
        stuckPendingMessages: 0,
      });
    });

    it("purges observer-sessions and stuck pending_messages, writes marker, wipes chroma", () => {
      const dbPath = path.join(tmpDataDir, "claude-mem.db");
      seedDatabase(dbPath, { observerSessions: 3, stuckCount: 12 });

      mkdirSync(path.join(tmpDataDir, "chroma"), { recursive: true });
      writeFileSync(path.join(tmpDataDir, "chroma", "collection.bin"), "opaque");
      writeFileSync(path.join(tmpDataDir, "chroma-sync-state.json"), "{}");

      runOneTimeV12_4_3Cleanup(tmpDataDir);

      const markerPath = path.join(tmpDataDir, ".cleanup-v12.4.3-applied");
      expect(existsSync(markerPath)).toBe(true);
      const payload = JSON.parse(readFileSync(markerPath, "utf8"));

      expect(payload.counts.observerSessions).toBe(3);
      expect(payload.counts.observerCascadeRows).toBe(6);
      expect(payload.counts.stuckPendingMessages).toBe(12);
      expect(payload.chromaWiped).toBe(true);
      expect(payload.chromaWipeError).toBeUndefined();
      expect(payload.backupPath).toBeTruthy();

      expect(existsSync(payload.backupPath)).toBe(true);

      expect(existsSync(path.join(tmpDataDir, "chroma"))).toBe(false);
      expect(existsSync(path.join(tmpDataDir, "chroma-sync-state.json"))).toBe(false);

      const verify = new Database(dbPath, { readonly: true });
      const observerCount = (
        verify.prepare("SELECT COUNT(*) AS n FROM sdk_sessions WHERE project = ?").get(OBSERVER_SESSIONS_PROJECT) as {
          n: number;
        }
      ).n;
      const realCount = (
        verify.prepare(`SELECT COUNT(*) AS n FROM sdk_sessions WHERE project = 'real-project'`).get() as { n: number }
      ).n;
      const survivingPrompts = (
        verify.prepare("SELECT COUNT(*) AS n FROM user_prompts").get() as {
          n: number;
        }
      ).n;
      const survivingPending = (
        verify.prepare("SELECT COUNT(*) AS n FROM pending_messages").get() as {
          n: number;
        }
      ).n;
      verify.close();

      expect(observerCount).toBe(0);
      expect(realCount).toBe(1);
      expect(survivingPrompts).toBe(1);
      expect(survivingPending).toBe(0);
    });

    it("preserves pending_messages when stuck count is below the threshold of 10", () => {
      const dbPath = path.join(tmpDataDir, "claude-mem.db");
      seedDatabase(dbPath, { observerSessions: 0, stuckCount: 9 });

      runOneTimeV12_4_3Cleanup(tmpDataDir);

      const markerPath = path.join(tmpDataDir, ".cleanup-v12.4.3-applied");
      const payload = JSON.parse(readFileSync(markerPath, "utf8"));
      expect(payload.counts.stuckPendingMessages).toBe(0);

      const verify = new Database(dbPath, { readonly: true });
      const survivingPending = (
        verify.prepare("SELECT COUNT(*) AS n FROM pending_messages").get() as {
          n: number;
        }
      ).n;
      verify.close();
      expect(survivingPending).toBe(9);
    });

    it("is idempotent: a second invocation does no work and does not create a second backup", () => {
      const dbPath = path.join(tmpDataDir, "claude-mem.db");
      seedDatabase(dbPath, { observerSessions: 1, stuckCount: 10 });

      runOneTimeV12_4_3Cleanup(tmpDataDir);
      const backupsAfterFirst = readdirSync(path.join(tmpDataDir, "backups"));
      expect(backupsAfterFirst.length).toBe(1);

      runOneTimeV12_4_3Cleanup(tmpDataDir);
      const backupsAfterSecond = readdirSync(path.join(tmpDataDir, "backups"));
      expect(backupsAfterSecond).toEqual(backupsAfterFirst);
    });

    it.each([
      { bsize: 0, bavail: 977028249 },
      { bsize: 4096, bavail: -1 },
    ])("proceeds with cleanup for non-credible statfs values %j", (values) => {
      const dbPath = path.join(tmpDataDir, "claude-mem.db");
      seedDatabase(dbPath, { observerSessions: 2, stuckCount: 10 });
      const statfsSpy = spyOn(fs, "statfsSync").mockReturnValue({
        type: 0,
        blocks: 4096,
        bfree: 1048576,
        files: 0,
        ffree: 0,
        ...values,
      } as ReturnType<typeof fs.statfsSync>);
      try {
        runOneTimeV12_4_3Cleanup(tmpDataDir);
        expect(statfsSpy).toHaveBeenCalled();
        const payload = JSON.parse(readFileSync(path.join(tmpDataDir, ".cleanup-v12.4.3-applied"), "utf8"));
        expect(payload.counts.observerSessions).toBe(2);
        expect(payload.counts.stuckPendingMessages).toBe(10);
        expect(payload.backupPath).toBeTruthy();
        expect(existsSync(payload.backupPath)).toBe(true);
      } finally {
        statfsSpy.mockRestore();
      }
    });

    it.each([
      ["absent", false],
      ["present", true],
    ] as const)("dry-run scans without deleting when marker is %s", (_label, markerExists) => {
      const dbPath = path.join(tmpDataDir, "claude-mem.db");
      seedDatabase(dbPath, { observerSessions: 2, stuckCount: 10 });
      const markerPath = path.join(tmpDataDir, ".cleanup-v12.4.3-applied");
      if (markerExists) writeFileSync(markerPath, "already applied");
      mkdirSync(path.join(tmpDataDir, "chroma"));
      writeFileSync(path.join(tmpDataDir, "chroma", "collection.bin"), "opaque");
      writeFileSync(path.join(tmpDataDir, "chroma-sync-state.json"), "{}");
      const before = readFileSync(dbPath);
      const runSpy = spyOn(Database.prototype, "run");
      try {
        expect(runOneTimeV12_4_3Cleanup(tmpDataDir, { dryRun: true })).toEqual({
          observerSessions: 2,
          observerCascadeRows: 4,
          stuckPendingMessages: 10,
        });
        expect(runSpy.mock.calls.some(([sql]) => /^\s*DELETE\b/i.test(String(sql)))).toBe(false);
        expect(readFileSync(dbPath)).toEqual(before);
        expect(existsSync(path.join(tmpDataDir, "backups"))).toBe(false);
        expect(readFileSync(path.join(tmpDataDir, "chroma", "collection.bin"), "utf8")).toBe("opaque");
        expect(readFileSync(path.join(tmpDataDir, "chroma-sync-state.json"), "utf8")).toBe("{}");
        expect(existsSync(markerPath)).toBe(markerExists);
        if (markerExists) expect(readFileSync(markerPath, "utf8")).toBe("already applied");
      } finally {
        runSpy.mockRestore();
      }
    });

    it("dry-run leaves a missing database and marker absent", () => {
      expect(runOneTimeV12_4_3Cleanup(tmpDataDir, { dryRun: true })).toEqual({
        observerSessions: 0,
        observerCascadeRows: 0,
        stuckPendingMessages: 0,
      });
      expect(readdirSync(tmpDataDir)).toEqual([]);
    });

    it.each(["insufficient disk", "both backups failed"])("returns before any DELETE when %s", (failure) => {
      const dbPath = path.join(tmpDataDir, "claude-mem.db");
      seedDatabase(dbPath, { observerSessions: 2, stuckCount: 10 });
      mkdirSync(path.join(tmpDataDir, "chroma"));
      writeFileSync(path.join(tmpDataDir, "chroma", "collection.bin"), "opaque");
      writeFileSync(path.join(tmpDataDir, "chroma-sync-state.json"), "{}");
      const before = readFileSync(dbPath);
      const statfsSpy = spyOn(fs, "statfsSync").mockReturnValue({
        type: 0,
        bsize: 4096,
        blocks: 4096,
        bfree: 1048576,
        bavail: failure === "insufficient disk" ? 0 : 1048576,
        files: 0,
        ffree: 0,
      } as ReturnType<typeof fs.statfsSync>);
      const originalRun = Database.prototype.run;
      const runSpy = spyOn(Database.prototype, "run").mockImplementation(function (sql, ...bindings) {
        if (failure === "both backups failed" && /^VACUUM INTO/.test(sql)) throw new Error("backup unavailable");
        return originalRun.call(this, sql, ...bindings);
      });
      const copySpy = spyOn(fs, "copyFileSync").mockImplementation(() => {
        throw new Error("copy unavailable");
      });
      try {
        runOneTimeV12_4_3Cleanup(tmpDataDir);
        expect(statfsSpy).toHaveBeenCalled();
        expect(runSpy.mock.calls.some(([sql]) => /^\s*DELETE\b/i.test(String(sql)))).toBe(false);
        if (failure === "both backups failed") {
          expect(runSpy.mock.calls.some(([sql]) => /^VACUUM INTO/.test(String(sql)))).toBe(true);
          expect(copySpy).toHaveBeenCalled();
        } else {
          expect(copySpy).not.toHaveBeenCalled();
        }
        expect(readFileSync(dbPath)).toEqual(before);
        expect(existsSync(path.join(tmpDataDir, ".cleanup-v12.4.3-applied"))).toBe(false);
        expect(readFileSync(path.join(tmpDataDir, "chroma", "collection.bin"), "utf8")).toBe("opaque");
        expect(readFileSync(path.join(tmpDataDir, "chroma-sync-state.json"), "utf8")).toBe("{}");
      } finally {
        copySpy.mockRestore();
        runSpy.mockRestore();
        statfsSpy.mockRestore();
      }
    });

    it("honors CLAUDE_MEM_SKIP_CLEANUP_V12_4_3=1 by exiting without writing the marker", () => {
      const dbPath = path.join(tmpDataDir, "claude-mem.db");
      seedDatabase(dbPath, { observerSessions: 1, stuckCount: 10 });

      const original = process.env.CLAUDE_MEM_SKIP_CLEANUP_V12_4_3;
      process.env.CLAUDE_MEM_SKIP_CLEANUP_V12_4_3 = "1";
      try {
        runOneTimeV12_4_3Cleanup(tmpDataDir);
      } finally {
        if (original === undefined) delete process.env.CLAUDE_MEM_SKIP_CLEANUP_V12_4_3;
        else process.env.CLAUDE_MEM_SKIP_CLEANUP_V12_4_3 = original;
      }

      expect(existsSync(path.join(tmpDataDir, ".cleanup-v12.4.3-applied"))).toBe(false);

      const verify = new Database(dbPath, { readonly: true });
      const observerCount = (
        verify.prepare("SELECT COUNT(*) AS n FROM sdk_sessions WHERE project = ?").get(OBSERVER_SESSIONS_PROJECT) as {
          n: number;
        }
      ).n;
      verify.close();
      expect(observerCount).toBe(1);
    });
  });
});

describe("health-monitor-local-api-token.test.ts", () => {
  // Local API token mode (#5141) and the CLI's worker controls. `claude-mem start` (the

  // SessionStart hook), the stdio MCP server, the installer and auto-update wait on

  // /api/readiness, and `claude-mem stop`/`restart` POST /api/admin/shutdown. Both take the

  // token, so HealthMonitor must send it to this machine's worker, and never to an explicit

  // CLAUDE_MEM_WORKER_URL.

  const TOKEN = "health-monitor-local-token";

  let server: Server;

  let port = 0;

  let seen: Array<{ method: string; url: string; headers: IncomingHttpHeaders }> = [];

  let token = TOKEN;

  let spies: Array<ReturnType<typeof spyOn>> = [];

  beforeAll(async () => {
    // A worker in local API token mode: everything but /api/health needs the header.
    server = createServer((req, res) => {
      seen.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
      });
      if (req.url !== "/api/health" && req.headers["x-claude-mem-token"] !== TOKEN) {
        res.writeHead(401, { "content-type": "application/json" }).end('{"error":"Unauthorized"}');
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end('{"status":"ok"}');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as AddressInfo).port;
    spies = [
      spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
        ...SettingsDefaultsManager.getAllDefaults(),
        CLAUDE_MEM_WORKER_HOST: "127.0.0.1",
        CLAUDE_MEM_LOCAL_API_TOKEN: token,
      })),
      spyOn(logger, "debug").mockImplementation(() => {}),
      spyOn(logger, "warn").mockImplementation(() => {}),
    ];
  });

  afterEach(() => {
    seen = [];
    token = TOKEN;
  });

  afterAll(async () => {
    spies.forEach((spy) => spy.mockRestore());
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  describe("HealthMonitor with a local API token set", () => {
    it("waits out readiness on a token-mode worker well within the budget", async () => {
      const startedAt = Date.now();
      expect(await waitForReadiness(port, 2000)).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(1000);
      expect(seen[0]?.headers["x-claude-mem-token"]).toBe(TOKEN);
    });

    it("stops the worker: the shutdown POST carries the token", async () => {
      expect(await httpShutdown(port)).toBe(true);
      expect(seen).toHaveLength(1);
      expect(seen[0].method).toBe("POST");
      expect(seen[0].url).toBe("/api/admin/shutdown");
      expect(seen[0].headers["x-claude-mem-token"]).toBe(TOKEN);
    });

    it("never sends the token to an explicit CLAUDE_MEM_WORKER_URL", async () => {
      expect(await waitForReadiness(port, 300, `http://127.0.0.1:${port}`)).toBe(false);
      expect(seen.length).toBeGreaterThan(0);
      for (const request of seen) expect(request.headers["x-claude-mem-token"]).toBeUndefined();
    });

    it("sends no token header when none is set", async () => {
      token = "";
      await waitForReadiness(port, 300);
      await httpShutdown(port);
      expect(seen.length).toBeGreaterThan(1);
      for (const request of seen) expect(request.headers["x-claude-mem-token"]).toBeUndefined();
    });
  });

  describe("HealthMonitor with a worker host on another machine", () => {
    it("never sends the token when CLAUDE_MEM_WORKER_HOST is not loopback", async () => {
      const restore = spies[0];
      restore.mockImplementation(() => ({
        ...SettingsDefaultsManager.getAllDefaults(),
        CLAUDE_MEM_WORKER_HOST: "worker.invalid",
        CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN,
      }));
      const sent: Array<HeadersInit | undefined> = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        sent.push(init?.headers);
        return new Response("{}");
      }) as typeof fetch;
      try {
        await waitForReadiness(port, 300);
        await httpShutdown(port);
      } finally {
        globalThis.fetch = originalFetch;
      }
      expect(sent.length).toBeGreaterThan(1);
      for (const headers of sent) expect(headers).toBeUndefined();
    });

    // #6390: a remote worker answers /api/health without a token, so readiness used to 401
    // until the caller gave up and reported a ready worker as "warming".
    it("sends the token to an explicit https worker URL that the opt-in names", async () => {
      const restore = spies[0];
      restore.mockImplementation(() => ({
        ...SettingsDefaultsManager.getAllDefaults(),
        CLAUDE_MEM_WORKER_HOST: "worker.example.com",
        CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN,
        CLAUDE_MEM_LOCAL_API_TOKEN_REMOTE_HOST: "worker.example.com",
      }));
      const sent: string[] = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get("x-claude-mem-token") ?? "");
        return new Response("{}");
      }) as typeof fetch;
      try {
        expect(await waitForReadiness(port, 300, "https://worker.example.com")).toBe(true);
      } finally {
        globalThis.fetch = originalFetch;
      }
      expect(sent.length).toBeGreaterThan(0);
      for (const header of sent) expect(header).toBe(TOKEN);
    });

    it("sends no token to that https worker without the opt-in", async () => {
      const restore = spies[0];
      restore.mockImplementation(() => ({
        ...SettingsDefaultsManager.getAllDefaults(),
        CLAUDE_MEM_WORKER_HOST: "worker.example.com",
        CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN,
      }));
      const sent: Array<string> = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get("x-claude-mem-token") ?? "");
        return new Response("{}");
      }) as typeof fetch;
      try {
        await waitForReadiness(port, 300, "https://worker.example.com");
      } finally {
        globalThis.fetch = originalFetch;
      }
      for (const header of sent) expect(header).toBe("");
    });
  });
});

describe("health-monitor-version-timeout.test.ts", () => {
  // #3434 / plan-17 step 3: the UserPromptSubmit session-init budget only holds

  // if every hook-side probe inside it is bounded. The version probe reaches the

  // same `/api/health` route as the liveness check, so a worker that answers the

  // first request and then stalls used to hold session-init open indefinitely —

  // past the 15 s host hook cap — instead of returning the graceful fallback.

  const STALLED_PROBE_TIMEOUT_MS = 300;

  // Generous enough to survive CI scheduling jitter, far below the stall.

  const DEADLINE_CEILING_MS = 3000;

  const WORKER_VERSION = "13.12.0";

  const LOOPBACK_HOST = "127.0.0.1";

  /**
   * A worker that accepts the connection and never answers, mirroring the
   * bound-but-wedged listener in the plan-17 test matrix.
   */

  function serveStalledHealth(): { port: number; stop: () => void } {
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = Bun.serve({
      port: 0,
      hostname: LOOPBACK_HOST,
      async fetch() {
        await released;
        return Response.json({ version: WORKER_VERSION });
      },
    });
    return {
      port: server.port,
      stop: () => {
        release();
        server.stop(true);
      },
    };
  }

  describe("worker version probe deadline (3434)", () => {
    it("gives up on a stalled /api/health instead of outliving the caller budget", async () => {
      const worker = serveStalledHealth();
      try {
        const startedAt = Date.now();
        const result = await checkVersionMatch(worker.port, WORKER_VERSION, STALLED_PROBE_TIMEOUT_MS);
        const elapsedMs = Date.now() - startedAt;

        expect(elapsedMs).toBeLessThan(DEADLINE_CEILING_MS);
        // An unreadable version is not a mismatch: the caller must not recycle
        // a worker it could not interrogate, it must fall through gracefully.
        expect(result.workerVersion).toBeNull();
        expect(result.matches).toBe(true);
      } finally {
        worker.stop();
      }
    });
  });
});

describe("plugin-disabled-check.test.ts", () => {
  let tempDir: string;

  let originalClaudeConfigDir: string | undefined;

  beforeEach(() => {
    tempDir = join(tmpdir(), `plugin-disabled-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tempDir, { recursive: true });
    originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = tempDir;
  });

  afterEach(() => {
    if (originalClaudeConfigDir !== undefined) {
      process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
    } else {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe("isPluginDisabledInClaudeSettings (#781)", () => {
    it.each([
      ["missing settings", undefined, false],
      ["enabled plugin", JSON.stringify({ enabledPlugins: { "claude-mem@thedotmack": true } }), false],
      ["disabled plugin", JSON.stringify({ enabledPlugins: { "claude-mem@thedotmack": false } }), true],
      ["missing enabledPlugins", JSON.stringify({ permissions: { allow: [] } }), false],
      ["absent plugin", JSON.stringify({ enabledPlugins: { "other-plugin@marketplace": true } }), false],
      ["invalid JSON", "{ invalid json }}}", false],
      ["empty settings", "", false],
    ] as const)("%s", (_name, contents, expected) => {
      if (contents !== undefined) writeFileSync(join(tempDir, "settings.json"), contents);
      expect(isPluginDisabledInClaudeSettings()).toBe(expected);
    });
  });
});

describe("shell-quote-pin.test.ts", () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));

  const projectRoot = path.resolve(__dirname, "../..");

  function read(relativePath: string): string {
    return readFileSync(path.join(projectRoot, relativePath), "utf-8");
  }

  // shell-quote is pinned exactly in the package manifest (#4018): a range would let an affected version back.

  function pinnedShellQuoteVersions(): Record<string, string | undefined> {
    return {
      "package.json": JSON.parse(read("package.json")).dependencies?.["shell-quote"],
    };
  }

  function isBefore(version: string, minimum: string): boolean {
    const a = version.split(".").map(Number);
    const b = minimum.split(".").map(Number);
    for (let i = 0; i < 3; i++) {
      if (a[i] !== b[i]) return a[i] < b[i];
    }
    return false;
  }

  describe("shell-quote pin", () => {
    it("is the same exact version in every place that pins it", () => {
      const versions = pinnedShellQuoteVersions();
      const distinct = new Set(Object.values(versions));
      expect(distinct.size).toBe(1);
      const [version] = distinct;
      expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    });

    it("is outside the range affected by GHSA-pqg4-j6r4-53mv (CVE-2026-102422)", () => {
      const [version] = new Set(Object.values(pinnedShellQuoteVersions()));
      expect(isBefore(version!, "1.11.0")).toBe(false);
    });

    it("rejects a line terminator in a token after a comment", () => {
      // The advisory's reproduction. An affected version returns
      // "echo ok #x 'a\nid;#'", which a POSIX shell runs as `id`.
      const tokens = ["echo", "ok", { comment: "x" }, "a\nid;#"] as unknown as string[];
      expect(() => quote(tokens)).toThrow();
    });
  });
});

describe("tsconfig-module-resolution.test.ts", () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));

  const projectRoot = path.resolve(__dirname, "../..");

  // TypeScript 7.0 removes the legacy "node" (node10) moduleResolution strategy,

  // and TypeScript 6.x already fails with TS5107 unless ignoreDeprecations is set

  // (issue #3277).

  const REMOVED_MODULE_RESOLUTIONS = ["node", "node10"];

  describe("tsconfig moduleResolution", () => {
    it("tsconfig.json does not use a moduleResolution removed in TypeScript 7", () => {
      const config = JSON.parse(readFileSync(path.join(projectRoot, "tsconfig.json"), "utf-8"));
      const moduleResolution = String(config.compilerOptions?.moduleResolution ?? "").toLowerCase();
      expect(REMOVED_MODULE_RESOLUTIONS).not.toContain(moduleResolution);
    });
  });
});

describe("typescript-api-imports.test.ts", () => {
  const thisTestFile = fileURLToPath(import.meta.url);

  const __dirname = path.dirname(thisTestFile);

  const projectRoot = path.resolve(__dirname, "../..");

  // TypeScript 7 runs the typechecks, and its npm package no longer exports the

  // JavaScript compiler API (createSourceFile, ScriptTarget, ...). Code that parses

  // TypeScript imports the TypeScript 6 API through the `typescript-compiler-api`

  // alias in package.json instead (#6188). A plain import of the `typescript`

  // package still resolves, but every AST call on it throws at runtime.

  const SCANNED_DIRECTORIES = ["src", "tests"];

  const SKIPPED_DIRECTORY_NAMES = new Set(["node_modules", "dist", "build"]);

  const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);

  const TYPESCRIPT_PACKAGE_IMPORT = /\bfrom\s+['"]typescript['"]|\b(?:require|import)\(\s*['"]typescript['"]\s*\)/;

  function listSourceFiles(directory: string): string[] {
    const files: string[] = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORY_NAMES.has(entry.name)) files.push(...listSourceFiles(path.join(directory, entry.name)));
      } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
        files.push(path.join(directory, entry.name));
      }
    }
    return files;
  }

  describe("TypeScript compiler API imports", () => {
    it("go through the typescript-compiler-api alias, not the typescript package", () => {
      const offenders = SCANNED_DIRECTORIES.flatMap((directory) => listSourceFiles(path.join(projectRoot, directory)))
        // This file's own self-test below spells out the forbidden imports.
        .filter((file) => file !== thisTestFile)
        .filter((file) => TYPESCRIPT_PACKAGE_IMPORT.test(readFileSync(file, "utf-8")))
        .map((file) => path.relative(projectRoot, file));

      expect(offenders, `Import the compiler API from 'typescript-compiler-api' in: ${offenders.join(", ")}`).toEqual(
        [],
      );
    });

    it("recognises every import form it guards against", () => {
      for (const line of [
        "import ts from 'typescript';",
        'import * as ts from "typescript";',
        "const ts = require('typescript');",
        "const ts = await import('typescript');",
      ]) {
        expect(TYPESCRIPT_PACKAGE_IMPORT.test(line), line).toBe(true);
      }
      for (const line of [
        "import ts from 'typescript-compiler-api';",
        "import TypeScript from 'tree-sitter-typescript';",
        "const language = 'typescript';",
      ]) {
        expect(TYPESCRIPT_PACKAGE_IMPORT.test(line), line).toBe(false);
      }
    });
  });
});

describe("windows-hide-regressions.test.ts", () => {
  function readSource(...parts: string[]): string {
    return readFileSync(join(import.meta.dir, "..", "..", ...parts), "utf-8");
  }

  function expectWindowsHideNear(source: string, pattern: RegExp): void {
    expect(source).toMatch(pattern);
  }

  describe("windowsHide regression coverage (#2900)", () => {
    it("keeps windowsHide on the remaining live spawn sites", () => {
      expectWindowsHideNear(
        readSource("src", "services", "infrastructure", "ProcessManager.ts"),
        /spawnSync\("git",\s*\["-C",\s*cwd,\s*\.\.\.args\],\s*\{[\s\S]*?timeout:\s*5000,[\s\S]*?windowsHide:\s*true/s,
      );
      expectWindowsHideNear(
        readSource("src", "services", "infrastructure", "WorktreeAdoption.ts"),
        /spawn\("git",\s*\["-C",\s*cwd,\s*\.\.\.args\],\s*\{[\s\S]*?windowsHide:\s*true[^}]*\}/s,
      );
    });
  });
});

describe("worker-json-status.test.ts", () => {
  // The worker entry agentkit's plugin runs (`bun src/main.ts start`).
  const WORKER_SCRIPT = path.join(__dirname, "../../src/main.ts");

  describe("worker-json-status", () => {
    describe("buildStatusOutput", () => {
      it("matches the JSON structure for both statuses", () => {
        expect(JSON.parse(JSON.stringify(buildStatusOutput("ready")))).toEqual({
          continue: true,
          suppressOutput: true,
          status: "ready",
        });
        expect(JSON.parse(JSON.stringify(buildStatusOutput("error", "error msg")))).toEqual({
          continue: true,
          suppressOutput: true,
          status: "error",
          message: "error msg",
        });
      });

      it("omits an empty message", () => {
        expect(buildStatusOutput("error", "")).not.toHaveProperty("message");
      });
    });

    describe("formatDependencyHealthHint", () => {
      it("returns a short dependency degradation hint when health reports degraded dependencies", () => {
        const hint = formatDependencyHealthHint({
          dependencies: {
            degraded: true,
            statuses: [
              {
                dependency: "claude_cli",
                kind: "setup_required",
                message: "Claude executable not found",
                recordedAtMs: 123,
              },
              {
                dependency: "uvx",
                kind: "vector_search_unavailable",
                message: "uvx executable not found",
                recordedAtMs: 124,
              },
              {
                dependency: "chroma",
                kind: "vector_search_unavailable",
                message: "Chroma data dir already has a writer",
                recordedAtMs: 125,
              },
            ],
          },
        });

        expect(hint).toBe(
          "  Dependencies: degraded (Claude CLI setup required, uvx unavailable for vector search, Chroma unavailable for vector search). Run npx claude-mem doctor for remediation.",
        );
      });

      it("words every dependency the worker can report, never its raw identifier", () => {
        for (const [dependency, labels] of Object.entries(DEPENDENCY_STATUS_LABELS)) {
          const hint = formatDependencyHealthHint({
            dependencies: {
              degraded: true,
              statuses: [
                {
                  dependency: dependency as DependencyName,
                  kind: labels.kind,
                  message: "broken",
                  recordedAtMs: 1,
                },
              ],
            },
          });

          expect(hint).toBe(
            `  Dependencies: degraded (${labels.statusCommandHint}). Run npx claude-mem doctor for remediation.`,
          );
          expect(hint).not.toContain(`${dependency}: ${labels.kind}`);
        }
      });

      it("names the observer data directory in words", () => {
        const hint = formatDependencyHealthHint({
          dependencies: {
            degraded: true,
            statuses: [
              {
                dependency: "observer_dir",
                kind: "setup_required",
                message: "not writable",
                recordedAtMs: 1,
              },
            ],
          },
        });

        expect(hint).toContain("Observer data directory setup required");
      });

      it("shows a status from a newer worker under the worker’s own names", () => {
        const hint = formatDependencyHealthHint({
          dependencies: {
            degraded: true,
            statuses: [
              {
                dependency: "future_dependency",
                kind: "future_kind",
                message: "broken",
                recordedAtMs: 1,
              },
            ],
          },
        } as unknown as Parameters<typeof formatDependencyHealthHint>[0]);

        expect(hint).toContain("future_dependency: future_kind");
      });

      it("returns null when dependencies are healthy or absent", () => {
        expect(formatDependencyHealthHint({})).toBeNull();
        expect(
          formatDependencyHealthHint({
            dependencies: {
              degraded: false,
              statuses: [],
            },
          }),
        ).toBeNull();
      });
    });

    it("prints one hook JSON line and exits without autostarting a worker", async () => {
      const dataDir = mkdtempSync(path.join(tmpdir(), "claude-mem-worker-json-"));
      const server = net.createServer();
      let port: number;
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP address");
        port = address.port;
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      try {
        const result = spawnSync(process.execPath, [WORKER_SCRIPT, "start"], {
          encoding: "utf-8",
          timeout: 15_000,
          env: {
            ...process.env,
            CLAUDE_MEM_WORKER_AUTOSTART: "false",
            CLAUDE_MEM_WORKER_HOST: "127.0.0.1",
            CLAUDE_MEM_WORKER_PORT: String(port),
            CLAUDE_MEM_DATA_DIR: dataDir,
          },
        });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(0);
        const lines = result.stdout.trim().split("\n");
        expect(lines).toHaveLength(1);
        const parsed = JSON.parse(lines[0]);
        expect(parsed.continue).toBe(true);
        expect(parsed.suppressOutput).toBe(true);
        expect(["ready", "error"]).toContain(parsed.status);
        expect(existsSync(path.join(dataDir, "worker.pid"))).toBe(false);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    }, 20_000);
  });
});
