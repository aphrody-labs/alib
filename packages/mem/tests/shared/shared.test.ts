// Merged from 11 test files (date-bounds.test.ts, fetch-idle-timeout.test.ts, hook-spool.test.ts, local-api-token.test.ts, memory-retrieval-tools.test.ts, paths.test.ts, process-identity-spawn-result.test.ts, settings-document.test.ts, windows-listen-socket.test.ts, worker-utils-fail-loud.test.ts, worker-utils-local-api-token.test.ts); each keeps its own describe block.
import { describe, it, expect, afterEach, beforeEach, spyOn, setSystemTime } from "bun:test";
import { resolveDateBound } from "../../src/shared/date-bounds.js";
import {
  fetchStreamWithIdleTimeout,
  fetchWithIdleTimeout,
  workerHttpRequest,
  clearPortCache,
  withWorkerAuth,
  workerAuthHeaders,
} from "../../src/shared/worker-utils.js";
import { readSseEvents } from "../../src/shared/sse-reader.js";
import { createStreamFetchMock, trackLiveTimers, type LiveTimerTracker } from "../helpers/stream-fetch-mock.js";
import * as fs from "node:fs/promises";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  chmodSync,
  readFileSync,
  statSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { basename, join, dirname } from "node:path";
import {
  HookSpool,
  HOOK_SPOOL_RETRY_WINDOW_MS,
  migrateLegacySessionEndReplay,
  resolveHookSpoolDirectory,
  resolveLegacySessionEndReplayDirectory,
  retainOldestEntries,
} from "../../src/shared/hook-spool.js";
import { logger } from "../../src/utils/logger.js";
import {
  LOCAL_API_TOKEN_HEADER,
  decideLocalApiAccess,
  extractLocalApiToken,
  normalizeLocalApiToken,
  localApiTokenHeaders,
  localApiTokenHeadersFor,
  safeEqualSecret,
} from "../../src/shared/local-api-token.js";
import { isRecursiveMemoryTool, isExplicitMemoryWrite } from "../../src/shared/memory-retrieval-tools.js";
import { observationHandler } from "../../src/cli/handlers/observation.js";
import { paths, DATA_DIR, resolveDataDir, ensureObserverSessionsDir, expandHome } from "../../src/shared/paths.js";
import { startTokenFromSpawnResult } from "../../src/shared/process-identity.js";
import {
  classifySettingsDocument,
  ensureSettingsDocument,
  updateSettingsDocument,
} from "../../src/shared/settings-document.js";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { clearWindowsListenSocketInherit } from "../../src/shared/windows-listen-socket.js";
import { pathToFileURL } from "node:url";

describe("date-bounds.test.ts", () => {
  describe("resolveDateBound", () => {
    it("passes numeric epochs through unchanged", () => {
      expect(resolveDateBound(1735689600000, "start")).toBe(1735689600000);
      expect(resolveDateBound(1735689600000, "end")).toBe(1735689600000);
    });

    it("trims whitespace from digit-string epochs", () => {
      expect(resolveDateBound(" 1735689600000 ", "end")).toBe(1735689600000);
    });

    it("rejects non-dates", () => {
      for (const value of ["nope", "", "tomorrow-ish"]) {
        expect(() => resolveDateBound(value, "start")).toThrow(/Invalid date/);
      }
      expect(() => resolveDateBound(Number.NaN, "end")).toThrow(/Invalid date/);
    });

    it("rejects an epoch a Date cannot hold instead of returning Infinity", () => {
      for (const value of ["9".repeat(309), "99999999999999999", Number.POSITIVE_INFINITY, 8.64e15 + 1]) {
        expect(() => resolveDateBound(value, "start")).toThrow("Invalid date");
        expect(() => resolveDateBound(value, "end")).toThrow("Invalid date");
      }
      expect(resolveDateBound(String(8.64e15), "end")).toBe(8.64e15);
    });

    it("still reads a four-digit string as a year", () => {
      expect(resolveDateBound("2025", "start")).toBe(Date.parse("2025-01-01T00:00:00.000Z"));
    });

    it("resolves a date-only start bound to the start of the day", () => {
      expect(resolveDateBound("2025-01-01", "start")).toBe(Date.parse("2025-01-01T00:00:00.000Z"));
    });

    it("resolves a date-only end bound to the last millisecond of the day", () => {
      expect(resolveDateBound("2025-01-01", "end")).toBe(Date.parse("2025-01-01T23:59:59.999Z"));
    });

    it("rejects a date that is not on the calendar instead of rolling it over", () => {
      for (const value of ["2025-02-29", "2025-02-30", "2025-04-31", "2025-02-30T08:00:00Z"]) {
        expect(() => resolveDateBound(value, "start")).toThrow("Invalid date");
        expect(() => resolveDateBound(value, "end")).toThrow("Invalid date");
      }
      expect(resolveDateBound("2024-02-29", "end")).toBe(Date.parse("2024-02-29T23:59:59.999Z"));
    });

    it("leaves an end bound with an explicit time untouched", () => {
      const value = "2025-01-01T08:30:00.000Z";
      expect(resolveDateBound(value, "end")).toBe(Date.parse(value));
    });
  });

  describe("whitespace-padded date bounds", () => {
    it("normalizes both boundaries in a non-UTC timezone", () => {
      const previousTZ = process.env.TZ;
      process.env.TZ = "America/New_York";
      try {
        const midnight = Date.parse("2025-01-01T00:00:00.000Z");
        for (const value of [" 2025-01-01 ", "\t2025-01-01\n"]) {
          expect(resolveDateBound(value, "start")).toBe(midnight);
          expect(resolveDateBound(value, "end")).toBe(midnight + 86_400_000 - 1);
        }
      } finally {
        if (previousTZ === undefined) delete process.env.TZ;
        else process.env.TZ = previousTZ;
      }
    });
  });
});

describe("fetch-idle-timeout.test.ts", () => {
  const URL_UNDER_TEST = "http://127.0.0.1:1/test";

  const IDLE_MS = 80;

  describe("fetchWithIdleTimeout", () => {
    const originalFetch = globalThis.fetch;
    let timers: LiveTimerTracker;

    beforeEach(() => {
      timers = trackLiveTimers();
    });

    afterEach(() => {
      timers.restore();
      globalThis.fetch = originalFetch;
    });

    function useScript(...scripts: Parameters<typeof createStreamFetchMock>) {
      const mock = createStreamFetchMock(...scripts);
      globalThis.fetch = mock.fetch;
      return mock;
    }

    /** Let pending abort/cancel callbacks settle before counting timers. */
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

    it("returns status, headers and the full body text", async () => {
      useScript({
        status: 201,
        headers: { "x-test": "yes" },
        body: [{ chunk: "hel" }, { chunk: "lo", delayMs: 10 }],
      });
      const result = await fetchWithIdleTimeout(URL_UNDER_TEST, {}, { idleTimeoutMs: IDLE_MS });
      expect(result.status).toBe(201);
      expect(result.ok).toBe(true);
      expect(result.headers.get("x-test")).toBe("yes");
      expect(result.text).toBe("hello");
      await settle();
      expect(timers.liveCount()).toBe(0);
    });

    it("pings keep a request alive well past the idle window", async () => {
      // 4 pings × 30 ms outlast the 80 ms idle window.
      useScript({
        body: [{ pings: 4, intervalMs: 30 }, { chunk: "event: done\ndata: ok\n\n" }],
      });
      let chunkCount = 0;
      const startedAt = Date.now();
      const result = await fetchWithIdleTimeout(
        URL_UNDER_TEST,
        {},
        {
          idleTimeoutMs: IDLE_MS,
          onChunk: () => {
            chunkCount++;
          },
        },
      );
      expect(Date.now() - startedAt).toBeGreaterThan(IDLE_MS);
      expect(chunkCount).toBe(5);
      expect(result.text.endsWith("data: ok\n\n")).toBe(true);
      await settle();
      expect(timers.liveCount()).toBe(0);
    });

    it("silence before headers trips the idle timeout", async () => {
      useScript({ hangBeforeHeaders: true });
      await expect(fetchWithIdleTimeout(URL_UNDER_TEST, {}, { idleTimeoutMs: IDLE_MS })).rejects.toThrow(
        `Request timed out after ${IDLE_MS}ms idle`,
      );
      await settle();
      expect(timers.liveCount()).toBe(0);
    });

    it("silence mid-body trips the idle timeout", async () => {
      useScript({ body: [{ chunk: "partial" }, { hang: true }] });
      const error = await fetchWithIdleTimeout(URL_UNDER_TEST, {}, { idleTimeoutMs: IDLE_MS }).catch((err) => err);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe(`Request timed out after ${IDLE_MS}ms idle`);
      // Existing callers classify timeouts with this regex — keep it matching.
      expect(/timed out|timeout/i.test(error.message)).toBe(true);
      await settle();
      expect(timers.liveCount()).toBe(0);
    });

    it("absolute cap trips even while pings keep arriving", async () => {
      useScript({ body: [{ pings: 100, intervalMs: 20 }] });
      const startedAt = Date.now();
      await expect(
        fetchWithIdleTimeout(URL_UNDER_TEST, {}, { idleTimeoutMs: IDLE_MS, absoluteCapMs: 200 }),
      ).rejects.toThrow("Request timed out after 200ms");
      expect(Date.now() - startedAt).toBeLessThan(1000);
      await settle();
      expect(timers.liveCount()).toBe(0);
    });

    it("network failure before the first byte surfaces unchanged", async () => {
      useScript({ failBeforeHeaders: new TypeError("fetch failed") });
      await expect(fetchWithIdleTimeout(URL_UNDER_TEST, {}, { idleTimeoutMs: IDLE_MS })).rejects.toThrow(
        "fetch failed",
      );
      await settle();
      expect(timers.liveCount()).toBe(0);
    });

    it("body failure after the first byte surfaces unchanged", async () => {
      useScript({
        body: [{ chunk: "first" }, { fail: new Error("socket reset"), delayMs: 10 }],
      });
      await expect(fetchWithIdleTimeout(URL_UNDER_TEST, {}, { idleTimeoutMs: IDLE_MS })).rejects.toThrow(
        "socket reset",
      );
      await settle();
      expect(timers.liveCount()).toBe(0);
    });

    it("caller signal abort propagates and clears timers", async () => {
      useScript({ body: [{ pings: 100, intervalMs: 20 }] });
      const caller = new AbortController();
      const callerReason = new Error("caller gave up");
      setTimeout(() => caller.abort(callerReason), 60);
      const error = await fetchWithIdleTimeout(
        URL_UNDER_TEST,
        { signal: caller.signal },
        { idleTimeoutMs: IDLE_MS },
      ).catch((err) => err);
      expect(error).toBe(callerReason);
      await settle();
      expect(timers.liveCount()).toBe(0);
    });

    it("streaming variant feeds the SSE reader and pings count as activity", async () => {
      useScript({
        body: [{ pings: 5, intervalMs: 30 }, { chunk: "event: done\ndata: ok\n\n" }],
      });
      const streamed = await fetchStreamWithIdleTimeout(URL_UNDER_TEST, {}, { idleTimeoutMs: IDLE_MS });
      let activity = 0;
      const events = [];
      for await (const event of readSseEvents(streamed.chunks, {
        onActivity: () => {
          activity++;
        },
        terminalEventNames: ["done"],
      })) {
        events.push(event);
      }
      expect(activity).toBe(5);
      expect(events).toEqual([{ event: "done", data: "ok" }]);
      await settle();
      expect(timers.liveCount()).toBe(0);
    });

    it("time spent by the consumer between reads does not count as idle", async () => {
      useScript({ body: [{ chunk: "a" }, { chunk: "b" }] });
      const streamed = await fetchStreamWithIdleTimeout(URL_UNDER_TEST, {}, { idleTimeoutMs: IDLE_MS });
      const received: string[] = [];
      for await (const chunk of streamed.chunks) {
        received.push(new TextDecoder().decode(chunk));
        if (received.length === 1) await new Promise((resolve) => setTimeout(resolve, IDLE_MS * 2));
      }
      expect(received.join("")).toBe("ab");
      await settle();
      expect(timers.liveCount()).toBe(0);
    });

    it("cancel() releases an unread body and its timers", async () => {
      useScript({ body: [{ hang: true }] });
      const streamed = await fetchStreamWithIdleTimeout(URL_UNDER_TEST, {}, { idleTimeoutMs: IDLE_MS });
      // The tracker is not vacuous: the idle timer is armed while the body is pending.
      expect(timers.liveCount()).toBeGreaterThan(0);
      await streamed.cancel();
      await settle();
      expect(timers.liveCount()).toBe(0);
    });

    it("workerHttpRequest with idleTimeoutMs returns a re-wrapped Response", async () => {
      const mock = useScript({
        status: 202,
        headers: { "content-type": "application/json" },
        body: [{ chunk: '{"ok":true}' }],
      });
      const response = await workerHttpRequest("/api/health", {
        idleTimeoutMs: IDLE_MS,
      });
      expect(response.status).toBe(202);
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(await response.json()).toEqual({ ok: true });
      expect(mock.calls[0].url.endsWith("/api/health")).toBe(true);
      await settle();
      expect(timers.liveCount()).toBe(0);
    });

    it("workerHttpRequest with idleTimeoutMs times out on silence", async () => {
      useScript({ hangBeforeHeaders: true });
      await expect(workerHttpRequest("/api/health", { idleTimeoutMs: IDLE_MS })).rejects.toThrow(
        `Request timed out after ${IDLE_MS}ms idle`,
      );
      await settle();
      expect(timers.liveCount()).toBe(0);
    });
  });
});

describe("hook-spool.test.ts", () => {
  let dataDir: string;

  let savedDataDir: string | undefined;

  let loggerSpies: Array<ReturnType<typeof spyOn>> = [];

  function spoolFiles(spool: HookSpool): string[] {
    return readdirSync(spool.directory).filter((name) => name.endsWith(".json"));
  }

  beforeEach(() => {
    savedDataDir = process.env.CLAUDE_MEM_DATA_DIR;
    dataDir = mkdtempSync(join(tmpdir(), "claude-mem-hook-spool-"));
    process.env.CLAUDE_MEM_DATA_DIR = dataDir;
    loggerSpies = [
      spyOn(logger, "debug").mockImplementation(() => {}),
      spyOn(logger, "info").mockImplementation(() => {}),
      spyOn(logger, "warn").mockImplementation(() => {}),
      spyOn(logger, "error").mockImplementation(() => {}),
    ];
  });

  afterEach(() => {
    loggerSpies.forEach((spy) => spy.mockRestore());
    if (savedDataDir === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
    else process.env.CLAUDE_MEM_DATA_DIR = savedDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  describe("HookSpool", () => {
    it("resolves its directory from CLAUDE_MEM_DATA_DIR at use time", () => {
      const spool = new HookSpool();
      expect(spool.directory).toBe(join(dataDir, "state", "hook-spool"));
      expect(resolveHookSpoolDirectory()).toBe(spool.directory);
      spool.enqueue("session_end", {
        contentSessionId: "session-1",
        platformSource: "claude",
      });
      expect(spoolFiles(spool)).toHaveLength(1);
    });

    it("drains in enqueue order, across kinds", async () => {
      const spool = new HookSpool();
      spool.enqueue("session_end", { contentSessionId: "session-b", platformSource: "claude" }, 3000);
      spool.enqueue("session_end", { contentSessionId: "session-a", platformSource: "claude" }, 1000);
      spool.enqueue(
        "subagent_stop",
        {
          contentSessionId: "session-c",
          platformSource: "claude",
          agentId: "agent-1",
        },
        5000,
      );
      spool.enqueue("session_end", { contentSessionId: "session-d", platformSource: "claude" }, 6000);

      const seen: string[] = [];
      const result = await spool.drain((entry) => {
        seen.push(`${entry.kind}:${entry.payload.contentSessionId}`);
        return true;
      });

      expect(seen).toEqual([
        "session_end:session-a",
        "session_end:session-b",
        "subagent_stop:session-c",
        "session_end:session-d",
      ]);
      expect(result).toEqual({
        drained: 4,
        retained: 0,
        quarantined: 0,
        expired: 0,
      });
      expect(spoolFiles(spool)).toEqual([]);
    });

    it("retainOldestEntries keeps the oldest entries and counts the dropped ones", () => {
      const files = [
        { filename: "b-2.json", path: "", entry: { enqueuedAtEpochMs: 20 } },
        { filename: "a-1.json", path: "", entry: { enqueuedAtEpochMs: 10 } },
        { filename: "c-3.json", path: "", entry: { enqueuedAtEpochMs: 30 } },
        { filename: "d-3.json", path: "", entry: { enqueuedAtEpochMs: 30 } },
      ] as unknown as Parameters<typeof retainOldestEntries>[0];

      expect(retainOldestEntries(files, 3)).toBe(1);
      expect(files.map((file) => file.filename)).toEqual(["a-1.json", "b-2.json", "c-3.json"]);
    });

    it("drains only the oldest maxEntries and reports the rest as retained", async () => {
      const spool = new HookSpool();
      for (let index = 0; index < 40; index++) {
        spool.enqueue("session_end", { contentSessionId: `session-${index}`, platformSource: "claude" }, 1000 + index);
      }

      const seen: string[] = [];
      const result = await spool.drain(
        (entry) => {
          seen.push(entry.payload.contentSessionId);
          return true;
        },
        undefined,
        { maxEntries: 2 },
      );

      expect(seen).toEqual(["session-0", "session-1"]);
      expect(result).toEqual({
        drained: 2,
        retained: 38,
        quarantined: 0,
        expired: 0,
      });
    });

    it("reads a backlog in parallel batches of at most 64 files, and no more than maxEntries", async () => {
      const spool = new HookSpool();
      for (let index = 0; index < 200; index++) {
        spool.enqueue("session_end", { contentSessionId: `session-${index}`, platformSource: "claude" }, 1000 + index);
      }
      const realReadFile = fs.readFile;
      let inFlight = 0;
      let peakInFlight = 0;
      const readSpy = spyOn(fs, "readFile").mockImplementation((async (...args: Parameters<typeof realReadFile>) => {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return await realReadFile(...args);
        } finally {
          inFlight--;
        }
      }) as typeof realReadFile);

      try {
        const bounded = await spool.drain(() => true, undefined, {
          maxEntries: 16,
        });
        expect(bounded).toEqual({
          drained: 16,
          retained: 184,
          quarantined: 0,
          expired: 0,
        });
        expect(peakInFlight).toBeGreaterThan(1);
        expect(peakInFlight).toBeLessThanOrEqual(16);

        peakInFlight = 0;
        const unbounded = await spool.drain(() => true);
        expect(unbounded).toEqual({
          drained: 184,
          retained: 0,
          quarantined: 0,
          expired: 0,
        });
        expect(peakInFlight).toBeGreaterThan(16);
        expect(peakInFlight).toBeLessThanOrEqual(64);
      } finally {
        readSpy.mockRestore();
      }
    });

    it("keeps same-millisecond enqueues from one process in call order", async () => {
      const spool = new HookSpool();
      for (const contentSessionId of ["session-z", "session-y", "session-x"]) {
        spool.enqueue("session_end", {
          contentSessionId,
          platformSource: "claude",
        });
      }
      expect((await spool.entries()).map((entry) => entry.payload.contentSessionId)).toEqual([
        "session-z",
        "session-y",
        "session-x",
      ]);
    });

    it("dedupes a re-enqueued event by overwriting its file and keeping its original position", async () => {
      const spool = new HookSpool();
      const first = {
        contentSessionId: "session-first",
        platformSource: "claude",
      };
      const path = spool.enqueue("session_end", first, 10_000);
      spool.enqueue("session_end", { ...first, contentSessionId: "session-later" }, 20_000);
      expect(spool.enqueue("session_end", first, 30_000)).toBe(path);

      expect(spoolFiles(spool)).toHaveLength(2);
      expect((await spool.entries()).map((entry) => [entry.payload.contentSessionId, entry.enqueuedAtEpochMs])).toEqual(
        [
          ["session-first", 10_000],
          ["session-later", 20_000],
        ],
      );
    });

    it("dedupes events by a hash of kind + session + canonical payload", () => {
      const spool = new HookSpool();
      const stopped = {
        contentSessionId: "s",
        platformSource: "Claude Code",
        agentId: "agent-1",
      };
      spool.enqueue("subagent_stop", stopped);
      // Same content, different key order and platform spelling → same file.
      spool.enqueue("subagent_stop", {
        agentId: "agent-1",
        platformSource: "claude",
        contentSessionId: "s",
      });
      expect(spoolFiles(spool)).toHaveLength(1);
      expect(spoolFiles(spool)[0]).toMatch(/^subagent_stop-[a-f0-9]{64}\.json$/);

      spool.enqueue("subagent_stop", { ...stopped, agentId: "agent-2" });
      expect(spoolFiles(spool)).toHaveLength(2);

      // Different session, same agent → distinct entries.
      spool.enqueue("subagent_stop", { ...stopped, contentSessionId: "other" });
      expect(spoolFiles(spool)).toHaveLength(3);
    });

    it("keeps an entry the accept callback declines or throws on, and removes accepted ones", async () => {
      const spool = new HookSpool();
      const recentEpochMs = Date.now() - 60_000;
      spool.enqueue("session_end", { contentSessionId: "unknown", platformSource: "claude" }, recentEpochMs + 1);
      spool.enqueue("session_end", { contentSessionId: "throws", platformSource: "claude" }, recentEpochMs + 2);
      spool.enqueue("session_end", { contentSessionId: "known", platformSource: "claude" }, recentEpochMs + 3);

      const result = await spool.drain((entry) => {
        if (entry.payload.contentSessionId === "throws") throw new Error("db busy");
        return entry.payload.contentSessionId === "known";
      });

      expect(result).toEqual({
        drained: 1,
        retained: 2,
        quarantined: 0,
        expired: 0,
      });
      expect((await spool.entries()).map((entry) => entry.payload.contentSessionId)).toEqual(["unknown", "throws"]);
    });

    it("moves a declined or failing entry past the retry window to expired/ with an error log, never deleting it", async () => {
      const spool = new HookSpool();
      const pastWindowEpochMs = Date.now() - HOOK_SPOOL_RETRY_WINDOW_MS - 60_000;
      const declinedPath = spool.enqueue(
        "session_end",
        { contentSessionId: "never-known", platformSource: "claude" },
        pastWindowEpochMs,
      );
      const failingPath = spool.enqueue(
        "subagent_stop",
        {
          contentSessionId: "always-throws",
          platformSource: "claude",
          agentId: "agent-1",
        },
        pastWindowEpochMs + 1,
      );
      // Inside the window: still retried.
      spool.enqueue(
        "session_end",
        { contentSessionId: "recent-unknown", platformSource: "claude" },
        Date.now() - 60_000,
      );

      const result = await spool.drain((entry) => {
        if (entry.payload.contentSessionId === "always-throws") throw new Error("db busy");
        return false;
      });

      expect(result).toEqual({
        drained: 0,
        retained: 1,
        quarantined: 0,
        expired: 2,
      });
      expect((await spool.entries()).map((entry) => entry.payload.contentSessionId)).toEqual(["recent-unknown"]);
      expect(readdirSync(spool.expiredDirectory).sort()).toEqual(
        [basename(declinedPath), basename(failingPath)].sort(),
      );

      const expiryLogs = loggerSpies[3].mock.calls.filter((call) => String(call[1]).includes("retry window"));
      expect(expiryLogs).toHaveLength(2);
      expect(expiryLogs[0][2]).toMatchObject({
        kind: "session_end",
        contentSessionId: "never-known",
      });
      expect(expiryLogs[0][2].ageHours).toBeGreaterThanOrEqual(7 * 24);
      expect(expiryLogs[1][2]).toMatchObject({
        kind: "subagent_stop",
        contentSessionId: "always-throws",
      });
    });

    it("quarantines a corrupt file into corrupt/ with an error log instead of deleting it", async () => {
      const spool = new HookSpool();
      spool.enqueue("session_end", {
        contentSessionId: "session-ok",
        platformSource: "claude",
      });
      writeFileSync(join(spool.directory, "observation-garbage.json"), "{not json");
      writeFileSync(
        join(spool.directory, "mystery-kind.json"),
        JSON.stringify({
          kind: "mystery",
          payload: { contentSessionId: "s" },
          enqueuedAtEpochMs: 1,
        }),
      );
      // An interrupted atomic write's temp file is not an entry and is left alone.
      writeFileSync(join(spool.directory, ".observation-x.json.123.abc.tmp"), "partial");

      const accepted: string[] = [];
      const result = await spool.drain((entry) => {
        accepted.push(entry.kind);
        return true;
      });

      expect(accepted).toEqual(["session_end"]);
      expect(result).toEqual({
        drained: 1,
        retained: 0,
        quarantined: 2,
        expired: 0,
      });
      expect(readdirSync(spool.corruptDirectory).sort()).toEqual(["mystery-kind.json", "observation-garbage.json"]);
      expect(existsSync(join(spool.directory, ".observation-x.json.123.abc.tmp"))).toBe(true);
      const errorSpy = loggerSpies[3];
      expect(errorSpy).toHaveBeenCalledTimes(2);
      expect(errorSpy.mock.calls[0][1]).toBe("Quarantined corrupt hook spool entry");
    });

    it("skips a past-window entry a concurrent drain already moved, without an error log", async () => {
      const spool = new HookSpool();
      const entryPath = spool.enqueue(
        "session_end",
        { contentSessionId: "never-known", platformSource: "claude" },
        Date.now() - HOOK_SPOOL_RETRY_WINDOW_MS - 60_000,
      );

      const result = await spool.drain(() => {
        // Another worker process moves the file between the read and the expiry.
        unlinkSync(entryPath);
        return false;
      });

      expect(result).toEqual({
        drained: 0,
        retained: 0,
        quarantined: 0,
        expired: 1,
      });
      expect(loggerSpies[3]).not.toHaveBeenCalled();
    });

    it("skips a corrupt file a concurrent drain already quarantined, without an error log", async () => {
      const spool = new HookSpool();
      mkdirSync(spool.directory, { recursive: true });
      writeFileSync(
        join(spool.directory, "mystery-kind.json"),
        JSON.stringify({
          kind: "mystery",
          payload: { contentSessionId: "s" },
          enqueuedAtEpochMs: 1,
        }),
      );
      const renameSpy = spyOn(fs, "rename").mockImplementation(() => {
        throw Object.assign(new Error("ENOENT: no such file or directory"), {
          code: "ENOENT",
        });
      });

      try {
        const result = await spool.drain(() => true);
        expect(result).toEqual({
          drained: 0,
          retained: 0,
          quarantined: 0,
          expired: 0,
        });
      } finally {
        renameSpy.mockRestore();
      }
      expect(loggerSpies[3]).not.toHaveBeenCalled();
    });

    it("warns once per file, without an error log, when a locked corrupt file cannot be quarantined", async () => {
      const spool = new HookSpool();
      mkdirSync(spool.directory, { recursive: true });
      const lockedPath = join(spool.directory, "mystery-kind.json");
      writeFileSync(
        lockedPath,
        JSON.stringify({
          kind: "mystery",
          payload: { contentSessionId: "s" },
          enqueuedAtEpochMs: 1,
        }),
      );
      const realRename = fs.rename;
      let locked = true;
      const renameSpy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (locked) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
        return realRename(from, to);
      });

      try {
        for (let pass = 0; pass < 3; pass++) {
          expect(await spool.drain(() => true)).toEqual({
            drained: 0,
            retained: 0,
            quarantined: 0,
            expired: 0,
          });
        }
        expect(existsSync(lockedPath)).toBe(true);
        expect(loggerSpies[3]).not.toHaveBeenCalled();
        const lockedWarnings = loggerSpies[2].mock.calls.filter((call) => String(call[1]).includes("is locked"));
        expect(lockedWarnings).toHaveLength(1);
        expect(lockedWarnings[0][2]).toMatchObject({
          file: "mystery-kind.json",
          reason: 'unknown kind "mystery"',
        });

        locked = false;
        expect(await spool.drain(() => true)).toEqual({
          drained: 0,
          retained: 0,
          quarantined: 1,
          expired: 0,
        });
        expect(readdirSync(spool.corruptDirectory)).toEqual(["mystery-kind.json"]);
      } finally {
        renameSpy.mockRestore();
      }
    });

    it("warns again for a locked corrupt file that left the spool and came back", async () => {
      const spool = new HookSpool();
      mkdirSync(spool.directory, { recursive: true });
      const lockedPath = join(spool.directory, "mystery-kind.json");
      const corruptEntry = JSON.stringify({
        kind: "mystery",
        payload: { contentSessionId: "s" },
        enqueuedAtEpochMs: 1,
      });
      writeFileSync(lockedPath, corruptEntry);
      const renameSpy = spyOn(fs, "rename").mockImplementation(async () => {
        throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), {
          code: "EBUSY",
        });
      });
      const lockedWarnings = () => loggerSpies[2].mock.calls.filter((call) => String(call[1]).includes("is locked"));

      try {
        await spool.drain(() => true);
        expect(lockedWarnings()).toHaveLength(1);

        unlinkSync(lockedPath);
        await spool.drain(() => true);

        writeFileSync(lockedPath, corruptEntry);
        await spool.drain(() => true);
        expect(lockedWarnings()).toHaveLength(2);
      } finally {
        renameSpy.mockRestore();
      }
    });

    it("still reports a quarantine failure that is not a lock with an error log", async () => {
      const spool = new HookSpool();
      mkdirSync(spool.directory, { recursive: true });
      writeFileSync(
        join(spool.directory, "mystery-kind.json"),
        JSON.stringify({
          kind: "mystery",
          payload: { contentSessionId: "s" },
          enqueuedAtEpochMs: 1,
        }),
      );
      const renameSpy = spyOn(fs, "rename").mockImplementation(async () => {
        throw Object.assign(new Error("EROFS: read-only file system, rename"), {
          code: "EROFS",
        });
      });

      try {
        await spool.drain(() => true);
      } finally {
        renameSpy.mockRestore();
      }
      expect(loggerSpies[3]).toHaveBeenCalledTimes(1);
      expect(loggerSpies[3].mock.calls[0][1]).toBe(
        "Corrupt hook spool entry could not be quarantined; leaving it in place",
      );
    });
  });

  describe("migrateLegacySessionEndReplay", () => {
    it("moves retired SessionEnd replay files into the spool and removes the legacy directory", async () => {
      const legacyDirectory = resolveLegacySessionEndReplayDirectory();
      mkdirSync(legacyDirectory, { recursive: true });
      writeFileSync(
        join(legacyDirectory, `${"a".repeat(64)}.json`),
        JSON.stringify({
          contentSessionId: "legacy-session",
          platformSource: "Cursor",
          requestedAtEpoch: 1234,
        }),
      );
      writeFileSync(join(legacyDirectory, `${"b".repeat(64)}.json`), "garbage");

      const spool = new HookSpool();
      expect(migrateLegacySessionEndReplay(spool)).toBe(1);

      expect(existsSync(legacyDirectory)).toBe(false);
      expect(await spool.entries()).toEqual([
        {
          kind: "session_end",
          payload: {
            contentSessionId: "legacy-session",
            platformSource: "cursor",
          },
          enqueuedAtEpochMs: 1234,
        },
      ]);
      expect(readdirSync(spool.corruptDirectory)).toEqual([`legacy-session-end-${"b".repeat(64)}.json`]);
    });

    it("is a no-op when there is no legacy directory", () => {
      expect(migrateLegacySessionEndReplay(new HookSpool())).toBe(0);
    });
  });
});

describe("local-api-token.test.ts", () => {
  // Local API token mode (#5141): the policy both servers share.

  const TOKEN = "owner-test-secret-token";

  function decide(method: string, path: string, presentedToken: string | null, expectedToken = TOKEN) {
    return decideLocalApiAccess({ method, path, presentedToken, expectedToken });
  }

  describe("decideLocalApiAccess", () => {
    it("refuses a request with no token, and one with the wrong token", () => {
      expect(decide("GET", "/api/settings", null)).toEqual({
        allow: false,
        reason: "token",
      });
      expect(decide("GET", "/api/settings", "wrong")).toEqual({
        allow: false,
        reason: "token",
      });
      expect(decide("POST", "/api/admin/shutdown", "")).toEqual({
        allow: false,
        reason: "token",
      });
    });

    it("admits the right token on any route and method", () => {
      for (const [method, path] of [
        ["GET", "/api/settings"],
        ["POST", "/api/admin/shutdown"],
        ["DELETE", "/api/observation/1"],
      ]) {
        expect(decide(method, path, TOKEN)).toEqual({ allow: true });
      }
    });

    it("fails closed when the expected token is empty, even for an open route", () => {
      expect(decide("GET", "/api/settings", "anything", "")).toEqual({
        allow: false,
        reason: "token",
      });
      expect(decide("GET", "/api/health", null, "")).toEqual({
        allow: false,
        reason: "token",
      });
    });

    it("leaves exactly one route open without a token: the health probe", () => {
      expect(decide("GET", "/api/health", null)).toEqual({ allow: true });
      for (const [method, path] of [
        ["GET", "/api/readiness"],
        ["GET", "/api/ready"],
        ["POST", "/api/spool/ingest"],
      ]) {
        expect(decide(method, path, null)).toEqual({
          allow: false,
          reason: "token",
        });
      }
    });

    it("matches open routes exactly: method, case, trailing slash, prefix and extra segments all need the token", () => {
      for (const [method, path] of [
        ["POST", "/api/health"],
        ["HEAD", "/api/health"],
        ["GET", "/api/health/"],
        ["GET", "/API/health"],
        ["GET", "//api/health"],
        ["GET", "/api/health/details"],
        ["GET", "/api/readiness/x"],
        ["GET", "/api/spool/ingest"],
        ["PUT", "/api/spool/ingest"],
        ["GET", "/api/admin/doctor"],
      ]) {
        expect(decide(method, path, null)).toEqual({
          allow: false,
          reason: "token",
        });
      }
    });
  });

  describe("extractLocalApiToken", () => {
    it("reads X-Claude-Mem-Token", () => {
      expect(extractLocalApiToken({ [LOCAL_API_TOKEN_HEADER]: ` ${TOKEN} ` })).toBe(TOKEN);
    });

    it("reads Authorization: Bearer, in any case", () => {
      expect(extractLocalApiToken({ authorization: `Bearer ${TOKEN}` })).toBe(TOKEN);
      expect(extractLocalApiToken({ authorization: `bearer ${TOKEN}` })).toBe(TOKEN);
    });

    it("prefers the dedicated header over Authorization", () => {
      expect(
        extractLocalApiToken({
          [LOCAL_API_TOKEN_HEADER]: TOKEN,
          authorization: "Bearer other",
        }),
      ).toBe(TOKEN);
    });

    it("returns null for nothing, a blank value, a non-Bearer scheme, or a repeated header", () => {
      expect(extractLocalApiToken({})).toBeNull();
      expect(extractLocalApiToken({ [LOCAL_API_TOKEN_HEADER]: "   " })).toBeNull();
      expect(extractLocalApiToken({ authorization: `Basic ${TOKEN}` })).toBeNull();
      expect(extractLocalApiToken({ authorization: ["Bearer a", "Bearer b"] })).toBeNull();
    });
  });

  describe("normalizeLocalApiToken", () => {
    it("trims, and reads whitespace-only or a non-string as off", () => {
      expect(normalizeLocalApiToken(`  ${TOKEN}\n`)).toBe(TOKEN);
      expect(normalizeLocalApiToken("   ")).toBe("");
      expect(normalizeLocalApiToken(undefined)).toBe("");
      expect(normalizeLocalApiToken(42)).toBe("");
    });
  });

  describe("localApiTokenHeaders", () => {
    it("names the header when there is a token and adds nothing when there is not", () => {
      expect(localApiTokenHeaders(TOKEN)).toEqual({
        [LOCAL_API_TOKEN_HEADER]: TOKEN,
      });
      expect(localApiTokenHeaders("")).toEqual({});
    });
  });

  describe("safeEqualSecret", () => {
    it("compares by value, whatever the lengths", () => {
      expect(safeEqualSecret(TOKEN, TOKEN)).toBe(true);
      expect(safeEqualSecret(TOKEN, `${TOKEN}x`)).toBe(false);
      expect(safeEqualSecret("", TOKEN)).toBe(false);
    });
  });

  // #6390: one remote worker, named by the user, may receive the token. Every other

  // host still gets nothing, and the loopback rule is unchanged.

  describe("localApiTokenHeadersFor", () => {
    const CLIENTS = {
      localOrigin: "http://127.0.0.1:37777",
      configuredHost: "127.0.0.1",
    };
    const headers = (over: Partial<Parameters<typeof localApiTokenHeadersFor>[0]> = {}) =>
      localApiTokenHeadersFor({
        token: TOKEN,
        workerOrigin: CLIENTS.localOrigin,
        remoteTokenHost: "",
        ...CLIENTS,
        ...over,
      });

    it("sends the token to this machine's worker exactly as before when no remote host is named", () => {
      expect(headers()).toEqual({ [LOCAL_API_TOKEN_HEADER]: TOKEN });
    });

    it("adds nothing without a token, whatever the hosts say", () => {
      expect(
        headers({
          token: "",
          remoteTokenHost: "worker.example.com",
          configuredHost: "worker.example.com",
          workerOrigin: "https://worker.example.com",
        }),
      ).toEqual({});
      expect(headers({ token: "   " })).toEqual({});
    });

    it("still never sends the token to any other loopback address", () => {
      // An SSH forward to another machine's worker looks exactly like this.
      expect(headers({ workerOrigin: "http://127.0.0.1:9" })).toEqual({});
      expect(headers({ workerOrigin: "http://localhost:37777" })).toEqual({});
    });

    it("sends the token to the named remote host when it equals CLAUDE_MEM_WORKER_HOST", () => {
      expect(
        headers({
          configuredHost: "worker.example.com",
          remoteTokenHost: "worker.example.com",
          workerOrigin: "https://worker.example.com",
          localOrigin: "http://worker.example.com:37777",
        }),
      ).toEqual({ [LOCAL_API_TOKEN_HEADER]: TOKEN });
    });

    it("sends nothing when the setting and the configured host differ, even by case or whitespace", () => {
      expect(
        headers({
          configuredHost: "worker.example.com",
          remoteTokenHost: "other.example.com",
          workerOrigin: "https://other.example.com",
          localOrigin: "http://worker.example.com:37777",
        }),
      ).toEqual({});
      expect(
        headers({
          configuredHost: "worker.example.com",
          remoteTokenHost: " Worker.example.com",
          workerOrigin: "https://worker.example.com",
          localOrigin: "http://worker.example.com:37777",
        }),
      ).toEqual({});
    });

    it("sends nothing to a host the setting names unless the request actually goes there", () => {
      expect(
        headers({
          configuredHost: "worker.example.com",
          remoteTokenHost: "worker.example.com",
          workerOrigin: "https://attacker.example.com",
          localOrigin: "http://worker.example.com:37777",
        }),
      ).toEqual({});
    });

    it("treats a loopback URL as another local port, never as the remote host", () => {
      // Naming 127.0.0.1 as the remote host must not reopen the SSH-forward hole.
      expect(
        headers({
          configuredHost: "127.0.0.1",
          remoteTokenHost: "127.0.0.1",
          workerOrigin: "http://127.0.0.1:9",
        }),
      ).toEqual({});
    });

    // The #6390 spec: plain http to the named host works and warns; it is not refused.
    it("sends the token to the named remote host over plain HTTP, with a SECURITY warning", () => {
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        expect(
          headers({
            configuredHost: "lan-worker.example.com",
            remoteTokenHost: "lan-worker.example.com",
            workerOrigin: "http://lan-worker.example.com:37777",
            localOrigin: "http://lan-worker.example.com:37777",
          }),
        ).toEqual({ [LOCAL_API_TOKEN_HEADER]: TOKEN });
        const security = warn.mock.calls.filter(([component]) => component === "SECURITY");
        expect(security).toHaveLength(1);
        expect(String(security[0][1])).toContain("http://lan-worker.example.com:37777");
        expect(String(security[0][1])).toContain("plain HTTP");
        // The warning names the destination, never the credential.
        expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);

        // Once per origin, so a long-lived MCP server does not log it on every request.
        headers({
          configuredHost: "lan-worker.example.com",
          remoteTokenHost: "lan-worker.example.com",
          workerOrigin: "http://lan-worker.example.com:37777",
          localOrigin: "http://lan-worker.example.com:37777",
        });
        expect(warn.mock.calls.filter(([component]) => component === "SECURITY")).toHaveLength(1);
      } finally {
        warn.mockRestore();
      }
    });

    it("over plain HTTP, sends nothing to another port of the named host", () => {
      // Only the configured host and port is the http worker the user set up.
      expect(
        headers({
          configuredHost: "worker.example.com",
          remoteTokenHost: "worker.example.com",
          workerOrigin: "http://worker.example.com:8080",
          localOrigin: "http://worker.example.com:37777",
        }),
      ).toEqual({});
      // An explicit destination (HealthMonitor's) has no local origin to match.
      expect(
        headers({
          configuredHost: "worker.example.com",
          remoteTokenHost: "worker.example.com",
          workerOrigin: "http://worker.example.com:37777",
          localOrigin: "",
        }),
      ).toEqual({});
    });

    it("over plain HTTP, sends nothing to an unnamed host, a near-match, or without the opt-in", () => {
      const base = {
        workerOrigin: "http://worker.example.com:37777",
        localOrigin: "http://worker.example.com:37777",
      };
      expect(
        headers({
          ...base,
          configuredHost: "worker.example.com",
          remoteTokenHost: "",
        }),
      ).toEqual({});
      expect(
        headers({
          ...base,
          configuredHost: "worker.example.com",
          remoteTokenHost: "other.example.com",
        }),
      ).toEqual({});
      expect(
        headers({
          ...base,
          configuredHost: "worker.example.com",
          remoteTokenHost: "Worker.example.com",
        }),
      ).toEqual({});
      expect(
        headers({
          ...base,
          configuredHost: "worker.example.com",
          remoteTokenHost: "worker.example.co",
        }),
      ).toEqual({});
      expect(
        headers({
          configuredHost: "worker.example.com",
          remoteTokenHost: "worker.example.com",
          workerOrigin: "http://attacker.example.com:37777",
          localOrigin: "http://worker.example.com:37777",
        }),
      ).toEqual({});
    });

    it("sends nothing over any scheme other than http and https", () => {
      for (const workerOrigin of [
        "ws://worker.example.com:37777",
        "ftp://worker.example.com",
        "file:///worker.example.com",
      ]) {
        expect(
          headers({
            configuredHost: "worker.example.com",
            remoteTokenHost: "worker.example.com",
            workerOrigin,
            localOrigin: workerOrigin,
          }),
        ).toEqual({});
      }
    });

    it("sends nothing when the configured host is not a loopback address and no remote host is named", () => {
      expect(
        headers({
          configuredHost: "worker.example.com",
          workerOrigin: "https://worker.example.com",
          localOrigin: "http://worker.example.com:37777",
        }),
      ).toEqual({});
    });

    it("matches an IPv6 literal whether the setting brackets it or not", () => {
      // URL.hostname reports an IPv6 literal in brackets; a settings file holds it bare.
      for (const spelling of ["2001:db8::10", "[2001:db8::10]"]) {
        expect(
          headers({
            configuredHost: spelling,
            remoteTokenHost: spelling,
            workerOrigin: "https://[2001:db8::10]:37777",
            localOrigin: `http://${spelling}:37777`,
          }),
        ).toEqual({ [LOCAL_API_TOKEN_HEADER]: TOKEN });
      }
      // Brackets are the only spelling freedom: a different address still gets nothing.
      expect(
        headers({
          configuredHost: "2001:db8::10",
          remoteTokenHost: "2001:db8::10",
          workerOrigin: "https://[2001:db8::11]:37777",
          localOrigin: "http://2001:db8::10:37777",
        }),
      ).toEqual({});
    });
  });
});

describe("memory-retrieval-tools.test.ts", () => {
  describe("claude-mem retrieval and explicit note classifiers", () => {
    it("excludes normalized MCP retrieval names and native mem_search", () => {
      for (const name of [
        "claude_mem_search",
        "claude_mem_timeline",
        "claude_mem_get_observations",
        "dumb_search",
        "mcp__mcp_search__dumb_search",
        "mem_search",
        "get_summaries",
        "mcp__mcp_search__mem_search",
        "mcp__mcp-search__get_observations",
        "mcp__plugin_claude-mem_mcp-search__mem_search",
        "mcp__claude_mem_remote__get_summaries",
      ]) {
        expect(isRecursiveMemoryTool(name)).toBe(true);
        expect(isExplicitMemoryWrite(name)).toBe(false);
      }
    });
    it("keeps unrelated search tools and explicit writes out of the retrieval gate", () => {
      for (const name of [
        "search",
        "mcp__notion__search",
        "mcp__other__mem_search",
        "save_memory",
        "mcp__mcp_search__save_memory",
      ])
        expect(isRecursiveMemoryTool(name)).toBe(false);
      for (const name of ["save_memory", "mcp__mcp_search__save_memory"])
        expect(isExplicitMemoryWrite(name)).toBe(true);
      expect(isExplicitMemoryWrite("mcp__other__save_memory")).toBe(false);
    });
    it("drops retrieval hooks before any spool, runtime request or input logging", async () => {
      const dataIn = spyOn(logger, "dataIn").mockImplementation(() => {});
      try {
        const result = await observationHandler.execute({
          sessionId: "memory-read-fixture",
          cwd: "",
          toolName: "mcp__mcp_search__mem_search",
          toolInput: { continuation: "signed-memory-index" },
        });
        expect(result).toMatchObject({
          continue: true,
          suppressOutput: true,
          exitCode: 0,
        });
        expect(dataIn).not.toHaveBeenCalled();
      } finally {
        dataIn.mockRestore();
      }
    });
  });
});

describe("paths.test.ts", () => {
  describe("paths namespace", () => {
    it("every accessor returns a string starting with DATA_DIR", () => {
      for (const key of Object.keys(paths) as Array<keyof typeof paths>) {
        const value = paths[key]();
        expect(typeof value).toBe("string");
        expect(value.startsWith(DATA_DIR)).toBe(true);
      }
    });
  });

  describe("expandHome", () => {
    it("expands a leading ~/ on POSIX and Windows", () => {
      expect(expandHome("~/x", "linux")).toBe(join(homedir(), "x"));
      expect(expandHome("~/x", "win32")).toBe(join(homedir(), "x"));
    });

    it("expands a leading ~\\ on Windows", () => {
      expect(expandHome("~\\x", "win32")).toBe(join(homedir(), "x"));
    });

    it("leaves a leading ~\\ untouched on POSIX", () => {
      expect(expandHome("~\\x", "linux")).toBe("~\\x");
    });

    it("expands a bare ~ on POSIX and Windows", () => {
      expect(expandHome("~", "linux")).toBe(homedir());
      expect(expandHome("~", "win32")).toBe(homedir());
    });

    it("leaves an absolute path untouched", () => {
      const abs = join(homedir(), ".claude-mem");
      expect(expandHome(abs)).toBe(abs);
    });

    it("leaves a path with no tilde untouched on POSIX and Windows", () => {
      expect(expandHome("foo/bar", "linux")).toBe("foo/bar");
      expect(expandHome("foo\\bar", "win32")).toBe("foo\\bar");
    });

    it("does not expand ~ not at position 0", () => {
      // a tilde mid-path is a literal character, not a home reference
      expect(expandHome("foo/~bar")).toBe("foo/~bar");
    });

    it("does not touch a ~user/ form (out of scope)", () => {
      expect(expandHome("~someone/data")).toBe("~someone/data");
    });
  });

  describe("resolveDataDir tilde expansion", () => {
    // resolveDataDir consults process.env.CLAUDE_MEM_DATA_DIR first, so we can
    // exercise the expansion without touching the real settings.json on disk.
    const sentinel = "/__claude_mem_test_no_real_dir__";
    const origEnv = process.env.CLAUDE_MEM_DATA_DIR;

    afterEach(() => {
      if (origEnv === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
      else process.env.CLAUDE_MEM_DATA_DIR = origEnv;
    });

    it("returns an absolute path when the env var is a literal ~ (no stray ~ dir)", () => {
      process.env.CLAUDE_MEM_DATA_DIR = "~/.claude-mem";
      const resolved = resolveDataDir();
      expect(resolved).toBe(join(homedir(), ".claude-mem"));
      // the regression: a non-absolute, ~-prefixed value used to slip through and
      // become a cwd-relative path → a literal `~` directory on disk.
      expect(resolved.startsWith("~")).toBe(false);
      expect(join(resolved, "logs")).toBe(join(homedir(), ".claude-mem", "logs"));
    });

    it("returns the home dir when the env var is a bare ~", () => {
      process.env.CLAUDE_MEM_DATA_DIR = "~";
      expect(resolveDataDir()).toBe(homedir());
    });

    it("still returns a real env-var value when it is already absolute", () => {
      process.env.CLAUDE_MEM_DATA_DIR = sentinel;
      expect(resolveDataDir()).toBe(sentinel);
    });
  });

  describe("ensureObserverSessionsDir", () => {
    const created: string[] = [];

    afterEach(() => {
      for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    function makeTempBase(): string {
      const base = mkdtempSync(join(tmpdir(), "cmem-obs-"));
      created.push(base);
      return base;
    }

    it("creates the directory and returns it", () => {
      const dir = join(makeTempBase(), "observer-sessions");
      expect(ensureObserverSessionsDir(dir)).toBe(dir);
      expect(existsSync(dir)).toBe(true);
    });

    it("turns a permanent mkdir failure (data dir is a file) into the setup message", () => {
      const asFile = join(makeTempBase(), "data-is-a-file");
      writeFileSync(asFile, "x");
      // observer-sessions would sit under a file, so mkdir throws ENOTDIR.
      expect(() => ensureObserverSessionsDir(join(asFile, "observer-sessions"))).toThrow(
        /^Observer working directory could not be prepared: .* \(ENOTDIR\)/,
      );
    });

    it("rethrows a transient mkdir failure unchanged so it is retried, not parked", () => {
      for (const code of ["EMFILE", "ENFILE", "EIO", "ENOSPC"]) {
        const transient = Object.assign(new Error(`${code}: simulated`), {
          code,
        });
        let caught: unknown;
        try {
          ensureObserverSessionsDir("/unused", () => {
            throw transient;
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBe(transient);
      }
    });
  });
});

describe("process-identity-spawn-result.test.ts", () => {
  /**
   * Guard for the start-token probe's stdout read.
   *
   * A probe the OS kills (a timeout is the common way) returns a result whose
   * `stdout` is absent. The old code called `result.stdout.trim()` guarded only
   * by `status === 0`, so on Bun a killed probe threw "TypeError: undefined is
   * not a function" instead of degrading to a null token — and on Windows that
   * removed the PID-reuse guard the token exists to provide (#4145).
   *
   * The logging contract matters as much as the return value: a status-0 read
   * with no usable stdout is a silent loss of reuse protection, so it warns; a
   * status-0 empty read is the normal "process is gone" answer, so it stays
   * quiet. Both are asserted so a later change cannot drop the diagnostic or add
   * noise for ordinary process exit.
   */

  describe("startTokenFromSpawnResult", () => {
    let warnSpy: ReturnType<typeof spyOn>;

    beforeEach(() => {
      warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
      warnSpy.mockRestore();
    });

    it("returns null for a non-zero status, without warning", () => {
      expect(
        startTokenFromSpawnResult("ps-lstart", 123, {
          status: 1,
          stdout: "ignored",
        }),
      ).toBeNull();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("returns null and warns when a killed probe reports success with no stdout", () => {
      expect(
        startTokenFromSpawnResult("powershell-cim", 123, {
          status: 0,
          stdout: undefined,
        }),
      ).toBeNull();
      expect(startTokenFromSpawnResult("powershell-cim", 123, { status: 0 })).toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(2);
    });

    it("returns null and warns when stdout is a non-string (Buffer with no encoding)", () => {
      expect(
        startTokenFromSpawnResult("ps-lstart", 123, {
          status: 0,
          stdout: Buffer.from("x"),
        }),
      ).toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it("returns null WITHOUT warning for a status-0 empty read (process already gone)", () => {
      expect(
        startTokenFromSpawnResult("powershell-cim", 123, {
          status: 0,
          stdout: "   \n",
        }),
      ).toBeNull();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("returns the trimmed token for a successful read, without warning", () => {
      expect(
        startTokenFromSpawnResult("powershell-cim", 123, {
          status: 0,
          stdout: "20260921120000.123456\r\n",
        }),
      ).toBe("20260921120000.123456");
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });
});

describe("settings-document.test.ts", () => {
  const tempFile = (value?: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "settings-document-"));
    const path = join(dir, "settings.json");
    if (value !== undefined) writeFileSync(path, value);
    return path;
  };

  describe("settings document boundary", () => {
    it("classifies flat, nested, mixed, and unrelated env documents", () => {
      expect(classifySettingsDocument({ CLAUDE_MEM_MODEL: "flat" })).toBe("flat");
      expect(classifySettingsDocument({ env: { CLAUDE_MEM_MODEL: "nested" } })).toBe("nested");
      // An env block holding claude-mem's keys is where they live; root copies
      // beside it are the old viewer's stale (masked) writes.
      expect(
        classifySettingsDocument({
          CLAUDE_MEM_MODEL: "root",
          env: { CLAUDE_MEM_MODEL: "nested" },
        }),
      ).toBe("nested");
      // An env block without claude-mem's keys is Claude Code's own.
      expect(
        classifySettingsDocument({
          CLAUDE_MEM_MODEL: "root",
          env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8192" },
        }),
      ).toBe("flat");
      expect(classifySettingsDocument({ env: { CLAUDE_CODE_USE_BEDROCK: "1" } })).toBe("flat");
      expect(classifySettingsDocument({ env: { PATH: "/bin" }, hooks: [] })).toBe("flat");
    });

    it("drops the stale root copies an old viewer left beside a wrapped document, never merging them", () => {
      const path = tempFile(
        JSON.stringify({
          theme: "dark",
          CLAUDE_MEM_OPENROUTER_API_KEY: "****",
          CLAUDE_MEM_WORKER_INGEST_TOKEN: "",
          env: {
            CLAUDE_MEM_OPENROUTER_API_KEY: "sk-or-v1-real",
            CLAUDE_MEM_WORKER_INGEST_TOKEN: "sync-token",
          },
        }),
      );

      expect(updateSettingsDocument(path, { CLAUDE_MEM_MODEL: "new" }).status).toBe("updated");

      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        theme: "dark",
        env: {
          CLAUDE_MEM_OPENROUTER_API_KEY: "sk-or-v1-real",
          CLAUDE_MEM_WORKER_INGEST_TOKEN: "sync-token",
          CLAUDE_MEM_MODEL: "new",
        },
      });
    });

    it("writes at the root of a flat document and leaves the Claude Code env block beside it alone", () => {
      const path = tempFile(
        JSON.stringify({
          CLAUDE_MEM_MODEL: "old",
          env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8192" },
        }),
      );

      updateSettingsDocument(path, { CLAUDE_MEM_MODEL: "new" });

      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        CLAUDE_MEM_MODEL: "new",
        env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8192" },
      });
    });

    it("refuses invalid existing bytes and never rewrites them", () => {
      const path = tempFile('{"env":');
      const before = readFileSync(path, "utf8");
      expect(updateSettingsDocument(path, { CLAUDE_MEM_MODEL: "new" }).status).toBe("refused");
      expect(readFileSync(path, "utf8")).toBe(before);
    });

    it("preserves complete documents and uses explicit missing-file seeds", () => {
      const path = tempFile(JSON.stringify({ env: { CLAUDE_MEM_MODEL: "old" }, hooks: ["keep"] }));
      expect(updateSettingsDocument(path, { CLAUDE_MEM_MODEL: "new" }).status).toBe("updated");
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        env: { CLAUDE_MEM_MODEL: "new" },
        hooks: ["keep"],
      });

      const missing = tempFile();
      expect(ensureSettingsDocument(missing, { callerSeed: true }).status).toBe("created");
      expect(JSON.parse(readFileSync(missing, "utf8"))).toEqual({
        callerSeed: true,
      });
    });

    it("quarantines an unreadable file only when asked (installer), keeping its bytes", () => {
      const path = tempFile('{"CLAUDE_MEM_MODEL":"old"');
      const result = updateSettingsDocument(path, { CLAUDE_MEM_MODEL: "new" }, {}, undefined, {
        quarantineCorrupt: true,
      });
      expect(result.status).toBe("created");
      expect(result.quarantinedTo).toMatch(/settings\.json\.corrupt-\d+$/);
      expect(readFileSync(result.quarantinedTo!, "utf8")).toBe('{"CLAUDE_MEM_MODEL":"old"');
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        CLAUDE_MEM_MODEL: "new",
      });
    });

    it("gives a second quarantine in the same millisecond its own name instead of replacing the first", () => {
      setSystemTime(new Date("2026-09-30T12:00:00.000Z"));
      try {
        const path = tempFile('{"first":');
        const first = updateSettingsDocument(path, { CLAUDE_MEM_MODEL: "a" }, {}, undefined, {
          quarantineCorrupt: true,
        });
        writeFileSync(path, '{"second":');
        const second = updateSettingsDocument(path, { CLAUDE_MEM_MODEL: "b" }, {}, undefined, {
          quarantineCorrupt: true,
        });

        expect(first.status).toBe("created");
        expect(second.status).toBe("created");
        expect(second.quarantinedTo).not.toBe(first.quarantinedTo);
        expect(readFileSync(first.quarantinedTo!, "utf8")).toBe('{"first":');
        expect(readFileSync(second.quarantinedTo!, "utf8")).toBe('{"second":');
      } finally {
        setSystemTime();
      }
    });

    it("writes settings.json owner-only, including a previously world-readable file", () => {
      if (process.platform === "win32") return;
      const created = tempFile();
      ensureSettingsDocument(created, { CLAUDE_MEM_MODEL: "seed" });
      expect(statSync(created).mode & 0o777).toBe(0o600);

      const existing = tempFile(JSON.stringify({ CLAUDE_MEM_MODEL: "old" }));
      chmodSync(existing, 0o644);
      updateSettingsDocument(existing, { CLAUDE_MEM_MODEL: "new" });
      expect(statSync(existing).mode & 0o777).toBe(0o600);
    });

    it("moves the quarantined bytes back when the fresh write fails, so readers still find the file", () => {
      const path = tempFile('{"CLAUDE_MEM_MODEL":"old"');
      // A BigInt cannot be serialized, so the replacement write throws after the quarantine.
      const result = updateSettingsDocument(
        path,
        {},
        {},
        (target) => {
          target.CLAUDE_MEM_BAD = BigInt(1);
        },
        { quarantineCorrupt: true },
      );

      expect(result.status).toBe("refused");
      expect(result.quarantinedTo).toBeUndefined();
      expect(readFileSync(path, "utf8")).toBe('{"CLAUDE_MEM_MODEL":"old"');
      expect(readdirSync(dirname(path))).toEqual(["settings.json"]);
    });

    it("writes into the env block of a wrapped document and keeps its root peers", () => {
      const path = tempFile(
        JSON.stringify({
          theme: "dark",
          env: { CLAUDE_MEM_MODEL: "old", KEEP: "yes" },
        }),
      );
      updateSettingsDocument(path, {}, {}, (target) => {
        target.CLAUDE_MEM_MODEL = "new";
      });
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        theme: "dark",
        env: { CLAUDE_MEM_MODEL: "new", KEEP: "yes" },
      });
    });
  });
});

describe("windows-listen-socket.test.ts", () => {
  describe("windows-listen-socket — HANDLE_FLAG_INHERIT clear (#3300)", () => {
    it("is a no-op on non-Windows platforms", async () => {
      if (process.platform === "win32") return;

      const server = createServer((_req, res) => res.end("ok"));
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      try {
        expect(clearWindowsListenSocketInherit(server)).toBe(false);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("clears inherit on the listen socket under Bun on Windows", async () => {
      if (process.platform !== "win32") return;

      const server = createServer((_req, res) => res.end("ok"));
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      try {
        expect(clearWindowsListenSocketInherit(server)).toBe(true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("prevents a Windows child from keeping the port after the parent exits", async () => {
      if (process.platform !== "win32") return;

      const tempDir = mkdtempSync(join(tmpdir(), "claude-mem-listen-inherit-"));
      const markerPath = join(tempDir, "marker.json");
      const scriptPath = join(tempDir, "parent.mjs");

      // Subprocess: listen, clear inherit, spawn a long-lived child, hard-exit.
      // After parent death the port must be free even while the child lives.
      writeFileSync(
        scriptPath,
        `
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { clearWindowsListenSocketInherit } from ${JSON.stringify(
          join(process.cwd(), "src/shared/windows-listen-socket.ts").replace(/\\/g, "/"),
        )};

const marker = ${JSON.stringify(markerPath.replace(/\\/g, "/"))};
const server = createServer();
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const cleared = clearWindowsListenSocketInherit(server);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
    stdio: ['ignore', 'ignore', 'ignore'],
    detached: true,
    windowsHide: true,
  });
  child.unref();
  writeFileSync(marker, JSON.stringify({
    parent: process.pid,
    child: child.pid,
    port,
    cleared,
  }));
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), 200);
});
`,
      );

      try {
        const parent = spawn(process.execPath, [scriptPath], {
          stdio: "ignore",
          windowsHide: true,
        });
        await new Promise<void>((resolve) => parent.once("exit", () => resolve()));
        // Parent may die via SIGKILL before emitting exit on some hosts; poll marker.
        const deadline = Date.now() + 5000;
        while (!existsEventually(markerPath) && Date.now() < deadline) {
          await Bun.sleep(50);
        }
        expect(existsEventually(markerPath)).toBe(true);

        const marker = JSON.parse(readFileSync(markerPath, "utf-8")) as {
          parent: number;
          child: number;
          port: number;
          cleared: boolean;
        };
        expect(marker.cleared).toBe(true);
        expect(marker.port).toBeGreaterThan(0);

        await Bun.sleep(400);

        // Child still alive, but port must not stay LISTENING under the dead parent.
        try {
          process.kill(marker.child, 0);
        } catch {
          throw new Error(`expected long-lived child ${marker.child} to still be alive`);
        }

        const portFree = await canBindPort(marker.port);
        expect(portFree).toBe(true);

        try {
          process.kill(marker.child, "SIGKILL");
        } catch {
          // already gone
        }
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  function existsEventually(path: string): boolean {
    try {
      readFileSync(path);
      return true;
    } catch {
      return false;
    }
  }

  async function canBindPort(port: number): Promise<boolean> {
    const probe = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        probe.once("error", reject);
        probe.listen(port, "127.0.0.1", () => resolve());
      });
      return true;
    } catch {
      return false;
    } finally {
      await new Promise<void>((resolve) => probe.close(() => resolve()));
    }
  }
});

describe("worker-utils-fail-loud.test.ts", () => {
  // Eagerly evaluate paths.ts BEFORE any per-test env override: it freezes

  // DATA_DIR at first evaluation. The preload already pinned CLAUDE_MEM_DATA_DIR

  // to a per-run temp dir, so importing here keeps that stable root.

  const STATE_DIR = join(DATA_DIR, "state");

  const FAILURES_PATH = join(STATE_DIR, "hook-failures.json");

  function resetStateFile(): void {
    if (existsSync(FAILURES_PATH)) {
      rmSync(FAILURES_PATH);
    }
  }

  async function importWorkerUtilsFresh() {
    return import(`../../src/shared/worker-utils.js?worker-utils-fail-loud=${Date.now()}-${Math.random()}`);
  }

  describe("recordWorkerUnreachable — per-process dedupe", () => {
    const originalTelemetry = process.env.CLAUDE_MEM_TELEMETRY;
    let exitSpy: ReturnType<typeof spyOn>;
    let exitCalls: Array<number | undefined>;

    beforeEach(() => {
      process.env.CLAUDE_MEM_TELEMETRY = "0";
      mkdirSync(STATE_DIR, { recursive: true });
      resetStateFile();
      exitCalls = [];
      exitSpy = spyOn(process, "exit").mockImplementation((code?: number) => {
        exitCalls.push(code);
        // Prevent the test process from exiting.
        throw new Error(`process.exit(${code}) blocked`);
      });
    });

    afterEach(() => {
      exitSpy.mockRestore();
      if (originalTelemetry === undefined) {
        delete process.env.CLAUDE_MEM_TELEMETRY;
      } else {
        process.env.CLAUDE_MEM_TELEMETRY = originalTelemetry;
      }
    });

    it("increments the persisted counter once for two unreachable-worker calls in the same process", async () => {
      const workerUtils = await importWorkerUtilsFresh();
      workerUtils.resetWorkerUnreachableState();

      const first = await workerUtils.recordWorkerUnreachable();
      const second = await workerUtils.recordWorkerUnreachable();

      expect(first).toBe(1);
      expect(second).toBe(1);
    });

    it("increments again after resetWorkerUnreachableState (new hook process)", async () => {
      const workerUtils = await importWorkerUtilsFresh();
      workerUtils.resetWorkerUnreachableState();

      expect(await workerUtils.recordWorkerUnreachable()).toBe(1);

      workerUtils.resetWorkerUnreachableState();
      expect(await workerUtils.recordWorkerUnreachable()).toBe(2);
    });

    it("does not count deduped calls past the threshold and never exits", async () => {
      // Default threshold is 3; the third process crosses it. A worker outage
      // never blocks the hook (no process.exit), and a repeated call inside the
      // same process must not advance the counter.
      const workerUtils = await importWorkerUtilsFresh();

      for (let processNumber = 1; processNumber <= 3; processNumber++) {
        workerUtils.resetWorkerUnreachableState();
        expect(await workerUtils.recordWorkerUnreachable()).toBe(processNumber);
      }

      expect(await workerUtils.recordWorkerUnreachable()).toBe(3);
      expect(exitCalls).toHaveLength(0);
    });
  });
});

describe("worker-utils-local-api-token.test.ts", () => {
  // Local API token mode (#5141), client side: which requests carry the token, and where it comes from.

  const TOKEN = "client-owner-test-secret";

  const SETTINGS_ENV = [
    "CLAUDE_MEM_DATA_DIR",
    "CLAUDE_MEM_WORKER_URL",
    "CLAUDE_MEM_WORKER_HOST",
    "CLAUDE_MEM_WORKER_PORT",
    "CLAUDE_MEM_LOCAL_API_TOKEN",
    "CLAUDE_MEM_LOCAL_API_TOKEN_REMOTE_HOST",
  ] as const;

  let dataDir: string;

  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = Object.fromEntries(SETTINGS_ENV.map((key) => [key, process.env[key]]));
    for (const key of SETTINGS_ENV) delete process.env[key];
    dataDir = mkdtempSync(join(tmpdir(), "cm-owner-client-"));
    process.env.CLAUDE_MEM_DATA_DIR = dataDir;
    clearPortCache();
  });

  afterEach(() => {
    for (const key of SETTINGS_ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    clearPortCache();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function writeSettings(settings: Record<string, string>): void {
    writeFileSync(join(dataDir, "settings.json"), JSON.stringify(settings));
    clearPortCache();
  }

  describe("workerAuthHeaders", () => {
    it("adds nothing when settings.json has no token", () => {
      writeSettings({ CLAUDE_MEM_WORKER_HOST: "127.0.0.1" });
      expect(workerAuthHeaders()).toEqual({});
    });

    it("adds the token header for the local worker", () => {
      writeSettings({ CLAUDE_MEM_LOCAL_API_TOKEN: `  ${TOKEN} ` });
      expect(workerAuthHeaders()).toEqual({ [LOCAL_API_TOKEN_HEADER]: TOKEN });
    });

    it("adds the token for a worker URL that names this machine's own worker address", () => {
      writeSettings({
        CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN,
        CLAUDE_MEM_WORKER_HOST: "127.0.0.1",
        CLAUDE_MEM_WORKER_PORT: "41999",
        CLAUDE_MEM_WORKER_URL: "http://127.0.0.1:41999",
      });
      expect(workerAuthHeaders()).toEqual({ [LOCAL_API_TOKEN_HEADER]: TOKEN });
    });

    // An SSH forward to another machine's worker looks like loopback; the docs promise it never gets the token.
    it("never sends the token to an explicit worker URL on another address, loopback included", () => {
      writeSettings({
        CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN,
        CLAUDE_MEM_WORKER_HOST: "127.0.0.1",
        CLAUDE_MEM_WORKER_PORT: "41999",
        CLAUDE_MEM_WORKER_URL: "http://127.0.0.1:9",
      });
      expect(workerAuthHeaders()).toEqual({});
    });

    it("sends what settings.json says, whatever the environment says", () => {
      writeSettings({ CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN });
      process.env.CLAUDE_MEM_LOCAL_API_TOKEN = "from-the-environment";
      clearPortCache();
      expect(workerAuthHeaders()).toEqual({ [LOCAL_API_TOKEN_HEADER]: TOKEN });
      process.env.CLAUDE_MEM_LOCAL_API_TOKEN = "";
      clearPortCache();
      expect(workerAuthHeaders()).toEqual({ [LOCAL_API_TOKEN_HEADER]: TOKEN });
      writeSettings({});
      process.env.CLAUDE_MEM_LOCAL_API_TOKEN = "from-the-environment";
      clearPortCache();
      expect(workerAuthHeaders()).toEqual({});
    });

    it("never sends the token to a remote worker", () => {
      writeSettings({
        CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN,
        CLAUDE_MEM_WORKER_URL: "https://worker.example.com",
      });
      expect(workerAuthHeaders()).toEqual({});
    });
  });

  // #6390: one remote worker, named by the user, may receive the token. The default stays

  // loopback-only, so an install that sets nothing behaves exactly as before.

  describe("workerAuthHeaders with an opt-in remote host", () => {
    const REMOTE = "worker.example.com";

    it("sends the token to the named host when it is also CLAUDE_MEM_WORKER_HOST", () => {
      writeSettings({
        CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN,
        CLAUDE_MEM_WORKER_HOST: REMOTE,
        CLAUDE_MEM_LOCAL_API_TOKEN_REMOTE_HOST: REMOTE,
        CLAUDE_MEM_WORKER_URL: `https://${REMOTE}`,
      });
      expect(workerAuthHeaders()).toEqual({ [LOCAL_API_TOKEN_HEADER]: TOKEN });
    });

    it("sends nothing to that host without the opt-in", () => {
      writeSettings({
        CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN,
        CLAUDE_MEM_WORKER_HOST: REMOTE,
        CLAUDE_MEM_WORKER_URL: `https://${REMOTE}`,
      });
      expect(workerAuthHeaders()).toEqual({});
    });

    it("sends nothing when the opt-in names a different host than the configured worker", () => {
      writeSettings({
        CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN,
        CLAUDE_MEM_WORKER_HOST: REMOTE,
        CLAUDE_MEM_LOCAL_API_TOKEN_REMOTE_HOST: "other.example.com",
        CLAUDE_MEM_WORKER_URL: `https://${REMOTE}`,
      });
      expect(workerAuthHeaders()).toEqual({});
    });

    it("keeps the loopback rule: the opt-in does not unlock another local port", () => {
      writeSettings({
        CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN,
        CLAUDE_MEM_WORKER_HOST: "127.0.0.1",
        CLAUDE_MEM_WORKER_PORT: "41999",
        CLAUDE_MEM_LOCAL_API_TOKEN_REMOTE_HOST: "127.0.0.1",
        CLAUDE_MEM_WORKER_URL: "http://127.0.0.1:9",
      });
      expect(workerAuthHeaders()).toEqual({});
    });

    it("keeps sending to this machine's loopback worker when the opt-in is set", () => {
      writeSettings({
        CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN,
        CLAUDE_MEM_LOCAL_API_TOKEN_REMOTE_HOST: REMOTE,
      });
      expect(workerAuthHeaders()).toEqual({ [LOCAL_API_TOKEN_HEADER]: TOKEN });
    });

    // The reporter's setup: a worker on a private network reached by host and port, no https.
    it("sends the token to the named host over plain http by host and port, with the opt-in", () => {
      writeSettings({
        CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN,
        CLAUDE_MEM_WORKER_HOST: REMOTE,
        CLAUDE_MEM_WORKER_PORT: "37777",
        CLAUDE_MEM_LOCAL_API_TOKEN_REMOTE_HOST: REMOTE,
      });
      expect(workerAuthHeaders()).toEqual({ [LOCAL_API_TOKEN_HEADER]: TOKEN });
    });

    it("sends nothing to a host reached over plain http without the opt-in, or when it names another host", () => {
      writeSettings({
        CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN,
        CLAUDE_MEM_WORKER_HOST: REMOTE,
        CLAUDE_MEM_WORKER_PORT: "37777",
      });
      expect(workerAuthHeaders()).toEqual({});
      writeSettings({
        CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN,
        CLAUDE_MEM_WORKER_HOST: REMOTE,
        CLAUDE_MEM_WORKER_PORT: "37777",
        CLAUDE_MEM_LOCAL_API_TOKEN_REMOTE_HOST: "other.example.com",
      });
      expect(workerAuthHeaders()).toEqual({});
    });

    it("sends nothing to an https worker URL on a host other than the named one", () => {
      writeSettings({
        CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN,
        CLAUDE_MEM_WORKER_HOST: REMOTE,
        CLAUDE_MEM_LOCAL_API_TOKEN_REMOTE_HOST: REMOTE,
        CLAUDE_MEM_WORKER_URL: "https://attacker.example.com",
      });
      expect(workerAuthHeaders()).toEqual({});
    });

    // The token is file-only, and so is where it may go: an environment variable must not
    // opt a host in that settings.json does not name.
    it("ignores an environment opt-in, and an environment host", () => {
      writeSettings({ CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN });
      process.env.CLAUDE_MEM_WORKER_HOST = REMOTE;
      process.env.CLAUDE_MEM_WORKER_URL = `https://${REMOTE}`;
      process.env.CLAUDE_MEM_LOCAL_API_TOKEN_REMOTE_HOST = REMOTE;
      expect(workerAuthHeaders()).toEqual({});
    });
  });

  describe("withWorkerAuth", () => {
    it("returns the very same init when there is no token", () => {
      writeSettings({});
      const init = { method: "POST" };
      expect(withWorkerAuth(init)).toBe(init);
    });

    it("adds the header and keeps everything the caller set", () => {
      writeSettings({ CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN });
      const init = withWorkerAuth({
        method: "POST",
        body: "{}",
        headers: { "Content-Type": "application/json" },
      });
      const headers = new Headers(init.headers);
      expect(init.method).toBe("POST");
      expect(init.body).toBe("{}");
      expect(headers.get("content-type")).toBe("application/json");
      expect(headers.get(LOCAL_API_TOKEN_HEADER)).toBe(TOKEN);
    });

    it("lets a header the caller already set win", () => {
      writeSettings({ CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN });
      const headers = new Headers(withWorkerAuth({ headers: { [LOCAL_API_TOKEN_HEADER]: "explicit" } }).headers);
      expect(headers.get(LOCAL_API_TOKEN_HEADER)).toBe("explicit");
    });
  });

  describe("workerHttpRequest", () => {
    it("sends the token on a real request, beside the caller headers", async () => {
      const seen: Headers[] = [];
      const worker = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(req) {
          seen.push(req.headers);
          return Response.json({ ok: true });
        },
      });
      try {
        writeSettings({
          CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN,
          CLAUDE_MEM_WORKER_HOST: "127.0.0.1",
          CLAUDE_MEM_WORKER_PORT: String(worker.port),
        });
        const response = await workerHttpRequest("/api/anything", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        expect(response.status).toBe(200);
        expect(seen).toHaveLength(1);
        expect(seen[0].get(LOCAL_API_TOKEN_HEADER)).toBe(TOKEN);
        expect(seen[0].get("content-type")).toBe("application/json");
      } finally {
        worker.stop(true);
      }
    });

    it("sends no token header when settings.json has none", async () => {
      const seen: Headers[] = [];
      const worker = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(req) {
          seen.push(req.headers);
          return Response.json({ ok: true });
        },
      });
      try {
        writeSettings({
          CLAUDE_MEM_WORKER_HOST: "127.0.0.1",
          CLAUDE_MEM_WORKER_PORT: String(worker.port),
        });
        await workerHttpRequest("/api/anything");
        expect(seen).toHaveLength(1);
        expect(seen[0].has(LOCAL_API_TOKEN_HEADER)).toBe(false);
      } finally {
        worker.stop(true);
      }
    });
  });

  // USER_SETTINGS_PATH is fixed when paths.ts loads, so the servers' reader is checked in a child

  // process that starts with CLAUDE_MEM_DATA_DIR already set.

  describe("readLocalApiToken (what the worker and the MCP server read)", () => {
    const hookSettings = pathToFileURL(join(import.meta.dir, "../../src/shared/hook-settings.ts")).href;

    function readInChild(env: Record<string, string>): string {
      const child = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `import { readLocalApiToken } from '${hookSettings}'; process.stdout.write(JSON.stringify(readLocalApiToken()));`,
        ],
        {
          env: {
            ...(process.env as Record<string, string>),
            CLAUDE_MEM_DATA_DIR: dataDir,
            ...env,
          },
          stderr: "pipe",
        },
      );
      expect(child.exitCode).toBe(0);
      return JSON.parse(child.stdout.toString());
    }

    it("reads the token from settings.json, trimmed", () => {
      writeSettings({ CLAUDE_MEM_LOCAL_API_TOKEN: `  ${TOKEN}\n` });
      expect(readInChild({})).toBe(TOKEN);
    });

    it("ignores the environment: it cannot switch the mode on", () => {
      writeSettings({});
      expect(readInChild({ CLAUDE_MEM_LOCAL_API_TOKEN: "from-the-environment" })).toBe("");
    });

    it("ignores the environment: it cannot switch the mode off or change the token", () => {
      writeSettings({ CLAUDE_MEM_LOCAL_API_TOKEN: TOKEN });
      expect(readInChild({ CLAUDE_MEM_LOCAL_API_TOKEN: "" })).toBe(TOKEN);
      expect(readInChild({ CLAUDE_MEM_LOCAL_API_TOKEN: "from-the-environment" })).toBe(TOKEN);
    });

    it("reads whitespace-only as off, and does not create a missing settings file", () => {
      writeSettings({ CLAUDE_MEM_LOCAL_API_TOKEN: "   " });
      expect(readInChild({})).toBe("");
      rmSync(join(dataDir, "settings.json"));
      expect(readInChild({})).toBe("");
      expect(existsSync(join(dataDir, "settings.json"))).toBe(false);
    });
  });
});
