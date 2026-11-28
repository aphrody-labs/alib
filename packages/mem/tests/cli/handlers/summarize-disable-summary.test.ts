import { describe, it, expect, beforeEach, afterEach, afterAll, mock } from "bun:test";

// CLAUDE_MEM_DISABLE_SUMMARY (#4734) is checked inside the summarize handler.
//
// bun's mock.module is process-global and sticky: snapshot each real module
// and re-register it in afterAll.
import * as realSpool from "#/cli/spool-hook-event.js";
import * as realHookSettings from "#/shared/hook-settings.js";
import * as realRuntimeSelector from "#/services/hooks/runtime-selector.js";
import * as realDeliverablesCapture from "#/cli/deliverables-capture.js";
const realSpoolSnapshot = { ...realSpool };
const realHookSettingsSnapshot = { ...realHookSettings };
const realRuntimeSelectorSnapshot = { ...realRuntimeSelector };
const realDeliverablesCaptureSnapshot = { ...realDeliverablesCapture };

const spooledEvents: string[] = [];
let observerEnabled = "true";
const capturedDeliverableSessions: string[] = [];

mock.module("../../../src/cli/spool-hook-event.js", () => ({
  ...realSpoolSnapshot,
  spoolHookEvent: (event: string) => {
    spooledEvents.push(event);
  },
}));

mock.module("../../../src/shared/hook-settings.js", () => ({
  ...realHookSettingsSnapshot,
  loadFromFileOnce: () => ({
    CLAUDE_MEM_EXCLUDED_PROJECTS: "",
    CLAUDE_MEM_CAPTURE_ADVISOR_CALLS: "false",
    CLAUDE_MEM_OBSERVER_ENABLED: observerEnabled,
  }),
}));

mock.module("../../../src/services/hooks/runtime-selector.js", () => ({
  ...realRuntimeSelectorSnapshot,
  resolveRuntimeContext: () => ({ runtime: "worker" }),
}));

mock.module("../../../src/cli/deliverables-capture.js", () => ({
  ...realDeliverablesCaptureSnapshot,
  captureDeliverables: (input: { sessionId?: string }) => {
    if (input.sessionId) capturedDeliverableSessions.push(input.sessionId);
  },
}));

afterAll(() => {
  mock.module("../../../src/cli/spool-hook-event.js", () => realSpoolSnapshot);
  mock.module("../../../src/shared/hook-settings.js", () => realHookSettingsSnapshot);
  mock.module("../../../src/services/hooks/runtime-selector.js", () => realRuntimeSelectorSnapshot);
  mock.module("../../../src/cli/deliverables-capture.js", () => realDeliverablesCaptureSnapshot);
});

const { summarizeHandler } = await import("#/cli/handlers/summarize.js");

describe("summarizeHandler with CLAUDE_MEM_DISABLE_SUMMARY (#4734)", () => {
  const previous = process.env.CLAUDE_MEM_DISABLE_SUMMARY;

  beforeEach(() => {
    spooledEvents.length = 0;
    observerEnabled = "true";
    capturedDeliverableSessions.length = 0;
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.CLAUDE_MEM_DISABLE_SUMMARY;
    else process.env.CLAUDE_MEM_DISABLE_SUMMARY = previous;
  });

  it("skips the summary on a Claude Code Stop when the flag is set", async () => {
    process.env.CLAUDE_MEM_DISABLE_SUMMARY = "1";

    const result = await summarizeHandler.execute({
      sessionId: "stop-disabled",
      cwd: process.cwd(),
      platform: "claude-code",
      lastAssistantMessage: "Done with the review.",
    });

    expect(result.continue).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(spooledEvents).toEqual([]);
    expect(capturedDeliverableSessions).toEqual([]);
  });

  it("skips the summary when memory capture is disabled in settings", async () => {
    observerEnabled = "false";

    const result = await summarizeHandler.execute({
      sessionId: "settings-disabled",
      cwd: process.cwd(),
      platform: "claude-code",
      lastAssistantMessage: "Done with the review.",
    });

    expect(result.exitCode).toBe(0);
    expect(spooledEvents).toEqual([]);
    expect(capturedDeliverableSessions).toEqual(["settings-disabled"]);
  });

  it("spools the summary as before when the flag is unset", async () => {
    delete process.env.CLAUDE_MEM_DISABLE_SUMMARY;

    await summarizeHandler.execute({
      sessionId: "stop-enabled",
      cwd: process.cwd(),
      platform: "claude-code",
      lastAssistantMessage: "Done with the review.",
    });

    expect(spooledEvents).toEqual(["summarize"]);
  });
});
