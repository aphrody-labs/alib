// Merged from 2 test files (generator-exit-handler.test.ts, output-recovery.test.ts); each keeps its own describe block.
import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from "bun:test";
import { logger } from "#/utils/logger.js";
import { handleGeneratorExit } from "#/services/worker/session/GeneratorExitHandler.js";
import { type ActiveSession } from "#/services/worker-types.js";
import { clearRejectedOutput, recordRejectedOutput } from "#/services/worker/session/OutputRecovery.js";

describe("generator-exit-handler.test.ts", () => {
  /**
   * #2756 — direct unit coverage of handleGeneratorExit's reason-branching.
   * getSdkProcessForSession (imported from the REAL process-registry.js, not
   * mocked) naturally returns undefined for these fake sessionDbIds — nothing
   * is ever registered under them in the shared singleton — so
   * ensureSdkProcessExit is skipped exactly like a generator that never
   * spawned a subprocess (the parked-in-waitForSlot case this exists for).
   */

  let loggerSpies: ReturnType<typeof spyOn>[] = [];

  beforeEach(() => {
    loggerSpies = [
      spyOn(logger, "info").mockImplementation(() => {}),
      spyOn(logger, "debug").mockImplementation(() => {}),
      spyOn(logger, "warn").mockImplementation(() => {}),
      spyOn(logger, "error").mockImplementation(() => {}),
      spyOn(logger, "failure").mockImplementation(() => {}),
    ];
  });

  afterEach(() => {
    loggerSpies.forEach((spy) => spy.mockRestore());
  });

  function makeSession(sessionDbId: number): ActiveSession {
    return {
      sessionDbId,
      contentSessionId: `content-${sessionDbId}`,
      memorySessionId: null,
      project: "test-project",
      platformSource: "claude-code",
      userPrompt: "test prompt",
      abortController: new AbortController(),
      generatorPromise: Promise.resolve(), // pre-exit placeholder; handleGeneratorExit always nulls it
      lastPromptNumber: 1,
      startTime: Date.now(),
      cumulativeInputTokens: 0,
      cumulativeOutputTokens: 0,
      earliestPendingTimestamp: null,
      claimedMessageIds: [1, 2, 3],
      conversationHistory: [{ role: "user", content: "hi" }],
      currentProvider: "claude",
      consecutiveRestarts: 0,
      consecutiveInvalidOutputs: 0,
      consecutiveContextOverflows: 0,
      lastGeneratorActivity: Date.now(),
    };
  }

  function makeDeps() {
    const messageBuffer = { getPendingCount: mock(() => 2) };
    const sessionManager = {
      getMessageBuffer: mock(() => messageBuffer),
      removeSessionImmediate: mock(() => {}),
      clearPendingForSession: mock(async () => 2),
      discardBufferedWork: mock(() => 2),
    };
    const completionHandler = { finalizeSession: mock(() => Promise.resolve()) };
    return { sessionManager, completionHandler, messageBuffer };
  }

  describe("handleGeneratorExit reason branching (#2756)", () => {
    it("quota: keeps session identity but discards the pending inputs", async () => {
      const session = makeSession(910001);
      const { sessionManager, completionHandler } = makeDeps();

      await handleGeneratorExit(session, "quota:rate limited until 14:00", {
        sessionManager: sessionManager as any,
        completionHandler: completionHandler as any,
      });

      expect(session.generatorPromise).toBeNull();
      expect(session.currentProvider).toBeNull();
      // discardBufferedWork also resets the claims; its own test covers that.
      expect(sessionManager.discardBufferedWork).toHaveBeenCalledWith(910001);
      expect(completionHandler.finalizeSession).not.toHaveBeenCalled();
      expect(sessionManager.removeSessionImmediate).not.toHaveBeenCalled();
    });

    it("provider_switch preserves the live buffer across a switch", async () => {
      const session = makeSession(910002);
      const { sessionManager, completionHandler } = makeDeps();

      await handleGeneratorExit(session, "provider_switch", {
        sessionManager: sessionManager as any,
        completionHandler: completionHandler as any,
      });

      expect(session.generatorPromise).toBeNull();
      expect(session.currentProvider).toBeNull();
      expect(session.pausedReason).toBe("provider_switch");
      expect(completionHandler.finalizeSession).not.toHaveBeenCalled();
      expect(sessionManager.removeSessionImmediate).not.toHaveBeenCalled();
    });

    it("any other reason (e.g. idle) still finalizes and removes the session, unlike quota/provider_switch", async () => {
      const session = makeSession(910003);
      const { sessionManager, completionHandler } = makeDeps();

      await handleGeneratorExit(session, "idle", {
        sessionManager: sessionManager as any,
        completionHandler: completionHandler as any,
      });

      expect(session.generatorPromise).toBeNull();
      expect(session.currentProvider).toBeNull();
      expect(completionHandler.finalizeSession).toHaveBeenCalledTimes(1);
      expect(completionHandler.finalizeSession).toHaveBeenCalledWith(910003);
      expect(sessionManager.removeSessionImmediate).toHaveBeenCalledTimes(1);
      expect(sessionManager.removeSessionImmediate).toHaveBeenCalledWith(910003);
    });

    it("a null reason (normal exit) still finalizes and removes the session", async () => {
      const session = makeSession(910004);
      const { sessionManager, completionHandler } = makeDeps();

      await handleGeneratorExit(session, null, {
        sessionManager: sessionManager as any,
        completionHandler: completionHandler as any,
      });

      expect(completionHandler.finalizeSession).toHaveBeenCalledTimes(1);
      expect(sessionManager.removeSessionImmediate).toHaveBeenCalledTimes(1);
    });

    it("finalizeSession throwing still removes the session in-memory (error path unchanged for a non-preserved reason)", async () => {
      const session = makeSession(910005);
      const { sessionManager, completionHandler } = makeDeps();
      (completionHandler.finalizeSession as ReturnType<typeof mock>).mockImplementation(() =>
        Promise.reject(new Error("boom")),
      );

      await handleGeneratorExit(session, "shutdown", {
        sessionManager: sessionManager as any,
        completionHandler: completionHandler as any,
      });

      expect(sessionManager.removeSessionImmediate).toHaveBeenCalledTimes(1);
    });
  });
});

describe("output-recovery.test.ts", () => {
  function session(claimedMessageIds: number[]): ActiveSession {
    return {
      claimedMessageIds,
      consecutiveInvalidOutputs: 0,
      invalidOutputBatchKey: null,
    } as unknown as ActiveSession;
  }

  describe("recordRejectedOutput: one retry per batch", () => {
    it("retries a rejected batch once, then drops it", () => {
      const s = session([7, 8]);
      expect(recordRejectedOutput(s)).toBe("retry");
      expect(recordRejectedOutput(s)).toBe("drop");
    });

    // R4-12: Codex folds queued observations that arrived meanwhile into the
    // retry's turn, so the retried batch carries more ids than the rejected one.
    // Keyed on every id, each growth earned a fresh retry (up to the batch size,
    // each a full-history request). The head of the queue is what was retried.
    it("keeps the count when the retried batch grew behind the same head", () => {
      const s = session([7]);
      expect(recordRejectedOutput(s)).toBe("retry");
      s.claimedMessageIds = [7, 8, 9];
      expect(recordRejectedOutput(s)).toBe("drop");
    });

    it("starts a fresh count for a batch with a different head", () => {
      const s = session([7]);
      expect(recordRejectedOutput(s)).toBe("retry");
      s.claimedMessageIds = [10, 11];
      expect(recordRejectedOutput(s)).toBe("retry");
    });

    it("starts a fresh count once a valid answer cleared it", () => {
      const s = session([7]);
      expect(recordRejectedOutput(s)).toBe("retry");
      clearRejectedOutput(s);
      expect(recordRejectedOutput(s)).toBe("retry");
    });
  });
});
