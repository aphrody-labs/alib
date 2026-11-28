// Merged from 2 test files (ingest-session-cwd.test.ts, session-message-buffer.test.ts); each keeps its own describe block.
import { afterEach, describe, expect, it, test, jest } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { ingestObservation, setIngestContext } from "#/services/worker/http/shared.js";
import { SessionStore } from "#/services/sqlite/SessionStore.js";
import { SessionMessageBuffer } from "#/services/worker/SessionMessageBuffer.js";
import { type PendingMessage, type PendingMessageWithId } from "#/services/worker-types.js";

describe("ingest-session-cwd.test.ts", () => {
  // #2864 / #2967: the adoption sweep needs to know which directories this

  // install actually works in. cwd arrives on every observation ingest but was

  // never persisted after the pending_messages queue was removed (61fe70a2,

  // v13.10.0), leaving the sweep with no repos to scan. Ingest now stamps it on

  // the session row.

  let tempRoot: string | undefined;

  let store: SessionStore | undefined;

  afterEach(() => {
    try {
      store?.close();
    } catch {}
    store = undefined;
    if (tempRoot) {
      try {
        rmSync(tempRoot, { recursive: true, force: true });
      } catch {}
    }
    tempRoot = undefined;
  });

  function wireIngest(sessionStore: SessionStore): void {
    setIngestContext({
      sessionManager: { queueObservation: async () => {} } as never,
      dbManager: { getSessionStore: () => sessionStore } as never,
      eventBroadcaster: { broadcastObservationQueued: () => {} } as never,
    });
  }

  describe("ingest persists session cwd (#2864)", () => {
    it("stamps the ingest cwd onto the session row", async () => {
      tempRoot = mkdtempSync(path.join(tmpdir(), "claude-mem-2864-ingest-"));
      const dataDirectory = path.join(tempRoot, "data");
      mkdirSync(dataDirectory, { recursive: true });
      store = new SessionStore(path.join(dataDirectory, "claude-mem.db"));
      wireIngest(store);

      const result = await ingestObservation({
        contentSessionId: "content-cwd-1",
        toolName: "Bash",
        toolInput: { command: "ls" },
        toolResponse: { stdout: "" },
        cwd: tempRoot,
      });

      expect(result.ok).toBe(true);
      const row = store.db
        .prepare("SELECT cwd FROM sdk_sessions WHERE content_session_id = ?")
        .get("content-cwd-1") as {
        cwd: string | null;
      };
      expect(row.cwd).toBe(tempRoot);
    });

    it("keeps the launch cwd when a later observation arrives from a subdirectory", async () => {
      tempRoot = mkdtempSync(path.join(tmpdir(), "claude-mem-2864-ingest-"));
      const dataDirectory = path.join(tempRoot, "data");
      const subdir = path.join(tempRoot, "packages", "api");
      mkdirSync(dataDirectory, { recursive: true });
      mkdirSync(subdir, { recursive: true });
      store = new SessionStore(path.join(dataDirectory, "claude-mem.db"));
      wireIngest(store);

      await ingestObservation({
        contentSessionId: "content-cwd-2",
        toolName: "Bash",
        toolInput: { command: "ls" },
        toolResponse: { stdout: "" },
        cwd: tempRoot,
      });
      await ingestObservation({
        contentSessionId: "content-cwd-2",
        toolName: "Bash",
        toolInput: { command: "ls" },
        toolResponse: { stdout: "" },
        cwd: subdir,
      });

      const row = store.db
        .prepare("SELECT cwd FROM sdk_sessions WHERE content_session_id = ?")
        .get("content-cwd-2") as {
        cwd: string | null;
      };
      expect(row.cwd).toBe(tempRoot);
    });

    // Gate P1-2: worktree adoption trusts a deleted checkout only for a
    // folder-derived key, so the checkout is recorded with how its key was derived.
    it("records how the project key was derived with the checkout", async () => {
      tempRoot = mkdtempSync(path.join(tmpdir(), "claude-mem-2864-ingest-"));
      const dataDirectory = path.join(tempRoot, "data");
      const folderProject = path.join(tempRoot, "plain-folder");
      const slugRepo = path.join(tempRoot, "api");
      mkdirSync(dataDirectory, { recursive: true });
      mkdirSync(folderProject, { recursive: true });
      mkdirSync(slugRepo, { recursive: true });
      execFileSync("git", ["init", "-q", slugRepo], { stdio: "ignore" });
      execFileSync("git", ["-C", slugRepo, "remote", "add", "origin", "git@github.com:acme/api.git"], {
        stdio: "ignore",
      });
      store = new SessionStore(path.join(dataDirectory, "claude-mem.db"));
      wireIngest(store);

      const savedNameSource = process.env.CLAUDE_MEM_PROJECT_NAME_SOURCE;
      process.env.CLAUDE_MEM_PROJECT_NAME_SOURCE = "git-remote";
      try {
        for (const [contentSessionId, cwd] of [
          ["content-folder", folderProject],
          ["content-slug", slugRepo],
        ]) {
          await ingestObservation({
            contentSessionId,
            toolName: "Bash",
            toolInput: { command: "ls" },
            toolResponse: { stdout: "" },
            cwd,
          });
        }
      } finally {
        if (savedNameSource === undefined) delete process.env.CLAUDE_MEM_PROJECT_NAME_SOURCE;
        else process.env.CLAUDE_MEM_PROJECT_NAME_SOURCE = savedNameSource;
      }

      const sources = store.db
        .prepare("SELECT content_session_id, project, project_key_source FROM sdk_sessions ORDER BY content_session_id")
        .all();
      expect(sources).toEqual([
        {
          content_session_id: "content-folder",
          project: "plain-folder",
          project_key_source: "path",
        },
        {
          content_session_id: "content-slug",
          project: "acme/api",
          project_key_source: "git-remote",
        },
      ]);
    });
  });
});

describe("session-message-buffer.test.ts", () => {
  function obs(toolName: string, toolUseId?: string): PendingMessage {
    return {
      type: "observation",
      tool_name: toolName,
      tool_input: {},
      tool_response: {},
      toolUseId,
    };
  }

  /** Drain everything currently buffered, ending the iterator via a tiny idle timeout. */

  async function drainAll(buffer: SessionMessageBuffer, sessionDbId: number): Promise<PendingMessageWithId[]> {
    const controller = new AbortController();
    const collected: PendingMessageWithId[] = [];
    for await (const msg of buffer.drain({
      sessionDbId,
      signal: controller.signal,
      idleTimeoutMs: 30,
      onIdleTimeout: () => controller.abort(),
    })) {
      collected.push(msg);
    }
    return collected;
  }

  describe("SessionMessageBuffer (in-RAM observation buffer)", () => {
    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    test("enqueue assigns increasing ids and reports depth", () => {
      const buffer = new SessionMessageBuffer();
      const id1 = buffer.enqueue(1, obs("Read"));
      const id2 = buffer.enqueue(1, obs("Write"));
      expect(id2).toBeGreaterThan(id1);
      expect(buffer.getPendingCount(1)).toBe(2);
      expect(buffer.getTotalDepth()).toBe(2);
    });

    test("dedups observations by toolUseId within a session, but never dedups summarize/no-id", () => {
      const buffer = new SessionMessageBuffer();
      expect(buffer.enqueue(1, obs("Read", "tool-abc"))).toBeGreaterThan(0);
      expect(buffer.enqueue(1, obs("Read", "tool-abc"))).toBe(0); // duplicate suppressed
      expect(buffer.enqueue(1, obs("Read"))).toBeGreaterThan(0); // no id → not deduped
      expect(buffer.enqueue(1, obs("Read"))).toBeGreaterThan(0); // no id → not deduped
      // same toolUseId in a different session is independent
      expect(buffer.enqueue(2, obs("Read", "tool-abc"))).toBeGreaterThan(0);
    });

    test("drain yields buffered messages in FIFO order with id + timestamp", async () => {
      const buffer = new SessionMessageBuffer();
      buffer.enqueue(1, obs("Read", "a"));
      buffer.enqueue(1, obs("Write", "b"));
      const drained = await drainAll(buffer, 1);
      expect(drained.map((m) => m.tool_name)).toEqual(["Read", "Write"]);
      expect(drained[0]._persistentId).toBeGreaterThan(0);
      expect(typeof drained[0]._originalTimestamp).toBe("number");
    });

    test("confirm removes a message; resetClaimed makes claimed messages re-drainable", async () => {
      const buffer = new SessionMessageBuffer();
      const id = buffer.enqueue(1, obs("Read", "a"));
      buffer.enqueue(1, obs("Write", "b"));

      // First drain claims both.
      const first = await drainAll(buffer, 1);
      expect(first.length).toBe(2);
      // Nothing confirmed yet → still buffered.
      expect(buffer.getPendingCount(1)).toBe(2);

      // Confirm one → depth drops.
      expect(buffer.confirm(id)).toBe(1);
      expect(buffer.getPendingCount(1)).toBe(1);

      // resetClaimed re-yields the remaining (claimed-but-unconfirmed) one.
      expect(buffer.resetClaimed(1)).toBe(1);
      const second = await drainAll(buffer, 1);
      expect(second.map((m) => m.tool_name)).toEqual(["Write"]);
    });

    test("clear empties a session; dispose forgets it", () => {
      const buffer = new SessionMessageBuffer();
      buffer.enqueue(1, obs("Read", "a"));
      buffer.enqueue(1, obs("Write", "b"));
      expect(buffer.clear(1)).toBe(2);
      expect(buffer.getPendingCount(1)).toBe(0);
      // dispose also clears the dedup memory, so the same toolUseId can re-enter.
      buffer.enqueue(1, obs("Read", "a"));
      buffer.dispose(1);
      expect(buffer.enqueue(1, obs("Read", "a"))).toBeGreaterThan(0);
    });

    test("clear also resets the dedup set so a previously-seen toolUseId re-enters", () => {
      // Regression: clear() must drop seenToolUseIds like dispose() does.
      // Otherwise a clear() not followed by dispose() leaves the dedup set intact
      // and a later enqueue of a previously-seen toolUseId is silently lost (0).
      const buffer = new SessionMessageBuffer();
      expect(buffer.enqueue(1, obs("Read", "a"))).toBeGreaterThan(0);
      expect(buffer.clear(1)).toBe(1);
      expect(buffer.enqueue(1, obs("Read", "a"))).toBeGreaterThan(0); // not suppressed
    });

    test("clearUnclaimed preserves in-flight evidence and delivery identities", async () => {
      const buffer = new SessionMessageBuffer();
      const confirmedId = buffer.enqueue(1, obs("Read", "confirmed"));
      expect(buffer.confirm(confirmedId)).toBe(1);
      const claimedId = buffer.enqueue(1, obs("Read", "claimed"));
      buffer.enqueue(1, obs("Write", "unsent"));
      const controller = new AbortController();
      const iterator = buffer.drain({
        sessionDbId: 1,
        signal: controller.signal,
      });

      expect((await iterator.next()).value?._persistentId).toBe(claimedId);
      expect(buffer.clearUnclaimed(1)).toBe(1);
      expect(buffer.getMessagesByIds(1, [claimedId])).toHaveLength(1);
      expect(buffer.enqueue(1, obs("Read", "confirmed"))).toBe(0);
      expect(buffer.enqueue(1, obs("Read", "claimed"))).toBe(0);
      expect(buffer.enqueue(1, obs("Write", "unsent"))).toBe(0);
      expect(buffer.enqueue(1, obs("Write", "fresh"))).toBeGreaterThan(0);

      controller.abort();
      await iterator.return?.(undefined);
    });

    test("drain ends via idle timeout when no work arrives", async () => {
      const buffer = new SessionMessageBuffer();
      const controller = new AbortController();
      let idleFired = false;
      const start = Date.now();
      const iterated: PendingMessageWithId[] = [];
      for await (const msg of buffer.drain({
        sessionDbId: 99,
        signal: controller.signal,
        idleTimeoutMs: 25,
        onIdleTimeout: () => {
          idleFired = true;
          controller.abort();
        },
      })) {
        iterated.push(msg);
      }
      expect(idleFired).toBe(true);
      expect(iterated.length).toBe(0);
      expect(Date.now() - start).toBeGreaterThanOrEqual(20);
    });

    test("drain releases the idle slot early while slot waiters are parked (#5376)", async () => {
      jest.useFakeTimers();
      const buffer = new SessionMessageBuffer();
      const controller = new AbortController();
      let idleFired = false;
      const start = Date.now();
      const iterator = buffer.drain({
        sessionDbId: 100,
        signal: controller.signal,
        idleTimeoutMs: 6000,
        shouldReleaseIdleSlot: () => true,
        onIdleTimeout: () => {
          idleFired = true;
          controller.abort();
        },
      });
      const next = iterator.next();
      jest.advanceTimersByTime(999);
      await Promise.resolve();
      expect(idleFired).toBe(false);
      jest.advanceTimersByTime(1);
      expect((await next).done).toBe(true);
      expect(idleFired).toBe(true);
      // Ended on the contention recheck (~1s slices), not the 6s idle timeout.
      expect(Date.now() - start).toBeLessThan(3000);
    });

    test("drain keeps the full idle timeout while no slot waiters are parked (#5376)", async () => {
      jest.useFakeTimers();
      const buffer = new SessionMessageBuffer();
      const controller = new AbortController();
      let idleFired = false;
      const start = Date.now();
      const iterator = buffer.drain({
        sessionDbId: 101,
        signal: controller.signal,
        idleTimeoutMs: 300,
        shouldReleaseIdleSlot: () => false,
        onIdleTimeout: () => {
          idleFired = true;
          controller.abort();
        },
      });
      const next = iterator.next();
      jest.advanceTimersByTime(299);
      await Promise.resolve();
      expect(idleFired).toBe(false);
      jest.advanceTimersByTime(1);
      expect((await next).done).toBe(true);
      expect(idleFired).toBe(true);
      expect(Date.now() - start).toBeGreaterThanOrEqual(250);
    });

    test("drain starts the idle clock when the consumer returns, not when a message is claimed (#5376)", async () => {
      jest.useFakeTimers();
      const buffer = new SessionMessageBuffer();
      buffer.enqueue(102, obs("Read", "a"));
      const controller = new AbortController();
      let idleFiredAt: number | null = null;
      const iterator = buffer.drain({
        sessionDbId: 102,
        signal: controller.signal,
        idleTimeoutMs: 1500,
        onIdleTimeout: () => {
          idleFiredAt = Date.now();
        },
      });
      const first = await iterator.next();
      expect(first.done).toBe(false);
      // Simulate a slow reply: the consumer holds the message for 1.2s before
      // asking for the next one.
      jest.advanceTimersByTime(1200);
      const returnedAt = Date.now();
      const second = iterator.next();
      jest.advanceTimersByTime(1000);
      await Promise.resolve();
      expect(idleFiredAt).toBeNull();
      jest.advanceTimersByTime(1000);
      expect((await second).done).toBe(true);
      expect(idleFiredAt).not.toBeNull();
      // The full 1.5s idle window runs from the consumer's return. Waits are
      // sliced at 1s, so it fires on the second slice (~2s after the return).
      // A clock stamped at claim time would already fire on the first slice
      // (~1s after the return), its 1.2s of processing having counted as idle.
      expect(idleFiredAt! - returnedAt).toBeGreaterThanOrEqual(1800);
      controller.abort();
    });

    test("peekTypes reflects buffered message types", () => {
      const buffer = new SessionMessageBuffer();
      buffer.enqueue(1, obs("Read", "a"));
      buffer.enqueue(1, { type: "summarize", last_assistant_message: "done" });
      const types = buffer.peekTypes(1);
      expect(types).toEqual([
        { message_type: "observation", tool_name: "Read" },
        { message_type: "summarize", tool_name: null },
      ]);
    });

    describe("expiry", () => {
      const START_MS = 1_700_000_000_000;
      // A fixed clock: bufferedAt and the cutoff both read Date.now(), so a spy
      // advances the buffer's own notion of age without real waiting.
      const startClock = () => jest.spyOn(Date, "now").mockReturnValue(START_MS);

      test("expires an unclaimed input only after the default TTL and counts it", () => {
        const now = startClock();
        const buffer = new SessionMessageBuffer();
        buffer.enqueue(1, obs("Read", "a"));

        now.mockReturnValue(START_MS + 4 * 60_000);
        buffer.enqueue(1, obs("Write", "b"));
        expect(buffer.getPendingCount(1)).toBe(2);
        expect(buffer.getExpiredInputCount()).toBe(0);

        now.mockReturnValue(START_MS + 5 * 60_000 + 1);
        buffer.enqueue(1, obs("Edit", "c"));
        // Only the first input is past its age; the write from a minute ago and
        // the one that triggered the prune stay buffered.
        expect(buffer.getPendingCount(1)).toBe(2);
        expect(buffer.getExpiredInputCount()).toBe(1);
      });

      test("never expires claimed work: an in-flight paid request may finish", () => {
        const now = startClock();
        const buffer = new SessionMessageBuffer();
        buffer.enqueue(1, obs("Read", "a"));
        expect(buffer.claimNextMatching(1, () => true)?.tool_name).toBe("Read");

        now.mockReturnValue(START_MS + 6 * 60_000);
        buffer.enqueue(1, obs("Write", "b"));
        expect(buffer.getPendingCount(1)).toBe(2);
        expect(buffer.getExpiredInputCount()).toBe(0);
      });
    });
  });
});
