// Merged from 4 test files (auto-clear-controller.test.ts, auto-clear-register.test.ts, auto-clear-settings.test.ts, session-start-card.test.ts); each keeps its own describe block.
import { describe, it, expect, afterAll, beforeAll } from "bun:test";
import {
  AutoClearController,
  CONTINUE_PROMPT,
  continuationBlanks,
  inTurnSaveRequest,
  savePrompt,
  type AutoClearHost,
} from "../../src/mods/auto-clear/controller.js";
import {
  type AutoClearSettings,
  AUTO_CLEAR_DEFAULT_PERCENT,
  defaultDataDir,
  expandHomePath,
  parseAutoClearPercent,
  parseSettingsJson,
  redirectedDataDir,
  resolveAutoClearSettings,
} from "../../src/mods/auto-clear/settings.js";
import { registerAutoClear } from "../../src/mods/auto-clear/register.js";
import { SettingsDefaultsManager } from "../../src/shared/SettingsDefaultsManager.js";
import { HOOKS } from "../../src/hooks.ts";
import { colors } from "../../src/services/context/types.js";
import {
  isSessionStartCardSource,
  parseAnsiLines,
  sessionStartCardLines,
  supportsSessionStartCard,
} from "../../src/mods/session-start-card/card.js";
import { type On } from "../../src/mods/session-start-card/mod-api.js";
import { registerSessionStartCard } from "../../src/mods/session-start-card/register.js";
import {
  isSessionStartCardRequestFileName,
  isSessionStartCardRequestStanding,
  isSessionStartCardSlotFileName,
  isSessionStartCardSlotFileNameOf,
  newestSessionStartCardSlotSince,
  SESSION_START_CARD_FILE_KEY,
  SESSION_START_CARD_REQUEST_LOOK_EVERY_MS,
  SESSION_START_CARD_REQUEST_WAIT_MS,
  SESSION_START_CARD_SOURCES,
  sessionStartCardRequestClockOf,
  sessionStartCardRequestPath,
  sessionStartCardSlotClockOf,
  sessionStartCardSlotPath,
} from "../../src/shared/session-start-card-slot.js";

describe("auto-clear-controller.test.ts", () => {
  const WRITE = "mcp__plugin_claude-mem_mcp-search__work_state_write";

  const READ = "mcp__plugin_claude-mem_mcp-search__work_state_read";

  const SAVED = 'Saved to "auth-refactor" in claude-mem. Still open in it:\n- [doing] wire the login route';

  /** A host that records what the controller asks of Claude Code; deferred tasks run when the test flushes them. */

  function fakeHost(
    options: {
      percent?: number;
      settings?: Partial<AutoClearSettings>;
      interactive?: boolean;
    } = {},
  ) {
    const calls: string[] = [];
    const notes: string[] = [];
    const deferred: Array<() => Promise<void>> = [];
    const state = {
      percent: options.percent as number | undefined,
      settings: {
        enabled: true,
        percent: 33,
        ...options.settings,
      } as AutoClearSettings,
      interactive: options.interactive ?? true,
      failClear: false,
      failAsUser: false,
    };
    const host: AutoClearHost = {
      settings: async () => state.settings,
      contextPercent: async () => state.percent,
      isInteractive: async () => state.interactive,
      submitPrompt: async (text) => {
        calls.push(`prompt:${text.split("\n")[0]}`);
      },
      clear: async () => {
        if (state.failClear) throw new Error("no /clear");
        calls.push("clear");
      },
      submitAsUser: async (text) => {
        if (state.failAsUser) throw new Error("no submit");
        calls.push(`user:${text}`);
      },
      note: (text) => {
        notes.push(text);
      },
      defer: (task) => {
        deferred.push(task);
      },
    };
    const flush = async () => {
      while (deferred.length > 0) await deferred.shift()!();
    };
    return { host, calls, notes, state, flush };
  }

  const answered = { isAborted: false, reason: "answer" };

  const tool = (name: string, text = "ok", extra: Partial<{ agentId: string; isError: boolean }> = {}) => ({
    tool: name,
    text,
    isError: false,
    ...extra,
  });

  /** Hold one host response after it has sampled the old conversation. */

  function holdRead(host: AutoClearHost, method: "settings" | "contextPercent" | "isInteractive") {
    const read = host[method];
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    Object.assign(host, {
      [method]: async () => {
        const value = await read();
        entered();
        await gate;
        return value;
      },
    });
    return { started, release };
  }

  describe("auto-clear controller", () => {
    it("does nothing below the threshold", async () => {
      const { host, calls, notes, flush } = fakeHost({ percent: 32 });
      const controller = new AutoClearController(host);
      expect(await controller.onToolCallEnd(tool("Bash"))).toBeNull();
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual([]);
      expect(notes).toEqual([]);
    });

    it('asks Claude to save mid-turn, then clears and sends "continue" once the save is the last thing it did', async () => {
      const { host, calls, notes, flush } = fakeHost({ percent: 34 });
      const controller = new AutoClearController(host);

      const note = await controller.onToolCallEnd(tool("Bash"));
      expect(note).toContain("34% of the context window");
      expect(note).toContain("work_state_write");
      expect(notes[0]).toContain("Context is at 34%");
      // Asked once per conversation, not on every later tool call.
      expect(await controller.onToolCallEnd(tool("Read"))).toBeNull();

      await controller.onToolCallEnd(tool(WRITE, SAVED));
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual(["clear", `user:${CONTINUE_PROMPT}`]);
    });

    it("counts a save followed only by reading the work state back", async () => {
      const { host, calls, flush } = fakeHost({ percent: 40 });
      const controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash"));
      await controller.onToolCallEnd(tool(WRITE, SAVED));
      await controller.onToolCallEnd(tool(READ, "open lists"));
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual(["clear", "user:continue"]);
    });

    it("treats a save followed by more work as stale and asks again in a turn of its own", async () => {
      const { host, calls, flush } = fakeHost({ percent: 40 });
      const controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash"));
      await controller.onToolCallEnd(tool(WRITE, SAVED));
      await controller.onToolCallEnd(tool("Edit"));
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toStartWith("prompt:This conversation now uses 40%");

      // The save prompt's turn writes the work state: now it clears.
      await controller.onToolCallEnd(tool(WRITE, SAVED));
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls.slice(1)).toEqual(["clear", "user:continue"]);
    });

    it("sends the save request as a prompt when the turn crossed the threshold without a tool call", async () => {
      const { host, calls, flush } = fakeHost({ percent: 50 });
      const controller = new AutoClearController(host);
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual([
        'prompt:This conversation now uses 50% of the context window, past the 33% auto-clear point set in claude-mem. When this turn ends, claude-mem clears the conversation and starts the fresh one with your open work state and this message, filled in from your last save: You are working on "<list>" and recently completed "<task>". Pick back up on our overarching goal "<goal>" from where you left off.',
      ]);

      await controller.onToolCallEnd(tool(WRITE, SAVED));
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls.slice(1)).toEqual(["clear", "user:continue"]);
    });

    it("never clears when nothing was saved, and waits for the next /clear", async () => {
      const { host, calls, notes, flush } = fakeHost({ percent: 50 });
      const controller = new AutoClearController(host);
      await controller.onTurnEnd(answered);
      await flush();
      await controller.onTurnEnd(answered); // the save prompt's turn, no write
      await flush();
      expect(calls).toHaveLength(1);
      expect(notes.at(-1)).toContain("did not save the work state, so the conversation was not cleared");

      // Paused: later turns ask nothing.
      await controller.onTurnEnd(answered);
      expect(await controller.onToolCallEnd(tool("Bash"))).toBeNull();
      await flush();
      expect(calls).toHaveLength(1);

      // The person's own /clear starts a new conversation, and auto-clear is back.
      controller.onConversationEnd();
      expect(await controller.onToolCallEnd(tool("Bash"))).not.toBeNull();
    });

    it("does not count a write that failed or was refused", async () => {
      for (const failed of [
        tool(WRITE, "Not saved: this project is excluded from claude-mem (CLAUDE_MEM_EXCLUDED_PROJECTS)."),
        tool(WRITE, "Worker API error (500)", { isError: true }),
        // A refused call is stored as an error result.
        tool(WRITE, "Permission denied.", { isError: true }),
        // An error result does not count even when its text reads like a save.
        tool(WRITE, SAVED, { isError: true }),
      ]) {
        const { host, calls, flush } = fakeHost({ percent: 40 });
        const controller = new AutoClearController(host);
        await controller.onToolCallEnd(tool("Bash"));
        await controller.onToolCallEnd(failed);
        await controller.onTurnEnd(answered);
        await flush();
        expect(calls.some((call) => call === "clear")).toBe(false);
      }
    });

    it("does not clear when the save result cannot be read (Code Mode), says so, and stays off after that", async () => {
      const { host, calls, notes, flush } = fakeHost({ percent: 40 });
      const controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash"));
      // A script's tool calls are stored with no result text, so a save looks like a blank success.
      await controller.onToolCallEnd(tool(WRITE, ""));
      expect(notes.at(-1)).toContain("(Code Mode)");
      expect(notes.at(-1)).toContain("did not clear the conversation");
      expect(notes.at(-1)).toContain("until Claude Code restarts");
      const notesAfterStop = notes.length;

      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual([]);

      // Nothing more is asked in this session, on a tool result or at a turn end, even past the threshold.
      expect(await controller.onToolCallEnd(tool("Bash"))).toBeNull();
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual([]);
      expect(notes).toHaveLength(notesAfterStop);

      // The person's own /clear does not bring it back: it stays off until Claude Code restarts.
      controller.onConversationEnd();
      expect(await controller.onToolCallEnd(tool("Bash"))).toBeNull();
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual([]);
    });

    it("drops a queued save prompt when the save result turns out to be unreadable", async () => {
      const { host, calls, flush } = fakeHost({ percent: 50 });
      const controller = new AutoClearController(host);
      await controller.onTurnEnd(answered); // queues the save prompt
      await controller.onToolCallEnd(tool(WRITE, "  \n"));
      await flush();
      expect(calls).toEqual([]);
    });

    it("leaves a blank write result alone while nothing was asked of Claude, or an error result", async () => {
      const { host, calls, notes, flush } = fakeHost({ percent: 40 });
      const controller = new AutoClearController(host);
      // Idle: a write nobody asked for says nothing about whether results can be read.
      await controller.onToolCallEnd(tool(WRITE, ""));
      expect(notes).toEqual([]);
      await controller.onToolCallEnd(tool("Bash"));
      // An error result is an error, not a blind session.
      await controller.onToolCallEnd(tool(WRITE, "", { isError: true }));
      expect(notes.every((note) => !note.includes("Code Mode"))).toBe(true);
      await controller.onToolCallEnd(tool(WRITE, SAVED));
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual(["clear", "user:continue"]);
    });

    it("does not clear when the person stops the turn, even after a save", async () => {
      const { host, calls, notes, flush } = fakeHost({ percent: 40 });
      const controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash"));
      await controller.onToolCallEnd(tool(WRITE, SAVED));
      await controller.onTurnEnd({ isAborted: true, reason: "aborted" });
      await flush();
      expect(calls).toEqual([]);
      expect(notes.at(-1)).toContain("stopped");
    });

    it("ignores subagents: their tool calls, saves and turns", async () => {
      const { host, calls, flush } = fakeHost({ percent: 60 });
      const controller = new AutoClearController(host);
      expect(await controller.onToolCallEnd(tool("Bash", "ok", { agentId: "a1" }))).toBeNull();
      await controller.onTurnEnd({ ...answered, agentId: "a1" });
      await flush();
      expect(calls).toEqual([]);

      await controller.onToolCallEnd(tool("Bash"));
      await controller.onToolCallEnd(tool(WRITE, SAVED, { agentId: "a1" }));
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toStartWith("prompt:");
    });

    it("stays out of -p runs and SDK sessions, and honors the settings", async () => {
      for (const options of [
        { percent: 90, interactive: false },
        { percent: 90, settings: { enabled: false } },
        { percent: 90, settings: { percent: 95 } },
        { percent: undefined },
      ]) {
        const { host, calls, flush } = fakeHost(options);
        const controller = new AutoClearController(host);
        expect(await controller.onToolCallEnd(tool("Bash"))).toBeNull();
        await controller.onTurnEnd(answered);
        await flush();
        expect(calls).toEqual([]);
      }
    });

    it("keeps going cycle after cycle while each fresh conversation starts below the threshold", async () => {
      const { host, calls, state, flush } = fakeHost({ percent: 40 });
      let controller!: AutoClearController;
      const clearing = host.clear;
      host.clear = async () => {
        await clearing();
        controller.onConversationEnd(); // our own /clear ends the old conversation
      };
      controller = new AutoClearController(host);
      for (let cycle = 0; cycle < 3; cycle += 1) {
        state.percent = 40;
        await controller.onToolCallEnd(tool("Bash"));
        await controller.onToolCallEnd(tool(WRITE, SAVED));
        await controller.onTurnEnd(answered);
        await flush();
        controller.onTurnStart(); // the "continue" turn
        // The fresh conversation's first reading is low.
        state.percent = 6;
        expect(await controller.onToolCallEnd(tool("Read"))).toBeNull();
      }
      expect(calls.filter((call) => call === "clear")).toHaveLength(3);
      expect(calls.filter((call) => call === "user:continue")).toHaveLength(3);
    });

    it("turns itself off when a fresh conversation already starts at the threshold, instead of clearing in a loop", async () => {
      const { host, calls, notes, state, flush } = fakeHost({ percent: 40 });
      const controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash"));
      await controller.onToolCallEnd(tool(WRITE, SAVED));
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual(["clear", "user:continue"]);

      state.percent = 35; // system prompt and context alone are past 33%
      expect(await controller.onToolCallEnd(tool("Read"))).toBeNull();
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual(["clear", "user:continue"]);
      expect(notes.at(-1)).toContain("auto-clear is off until Claude Code restarts");
    });

    it("lets a manual /clear cancel a request in flight", async () => {
      const { host, calls, flush } = fakeHost({ percent: 40 });
      const controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash"));
      await controller.onToolCallEnd(tool(WRITE, SAVED));
      controller.onConversationEnd(); // the person typed /clear mid-turn
      await controller.onTurnEnd({ ...answered });
      await flush();
      // The new conversation is measured afresh, and nothing from the old one is cleared again.
      expect(calls.filter((call) => call === "clear")).toHaveLength(0);
    });

    it("does not start the flow when a turn that crossed the threshold was stopped (Esc)", async () => {
      const { host, calls, flush } = fakeHost({ percent: 50 });
      const controller = new AutoClearController(host);
      await controller.onTurnEnd({ isAborted: true, reason: "aborted" });
      await controller.onTurnEnd({ isAborted: false, reason: "error" });
      await flush();
      expect(calls).toEqual([]);
      // The next turn that ends normally still starts it.
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toStartWith("prompt:");
    });

    it("drops a queued save prompt when the person clears before it is sent", async () => {
      const { host, calls, flush } = fakeHost({ percent: 50 });
      const controller = new AutoClearController(host);
      await controller.onTurnEnd(answered); // queues the save prompt
      controller.onConversationEnd(); // the person's /clear lands first
      await flush();
      expect(calls).toEqual([]);
    });

    for (const method of ["settings", "contextPercent", "isInteractive"] as const) {
      for (const event of ["tool", "turn"] as const) {
        for (const transition of ["conversation end", "turn start"] as const) {
          it(`ignores an old ${event} ${method} response after ${transition}`, async () => {
            const { host, calls, notes, state, flush } = fakeHost({
              percent: 50,
            });
            const controller = new AutoClearController(host);
            const blocked = holdRead(host, method);
            const pending = event === "tool" ? controller.onToolCallEnd(tool("Read")) : controller.onTurnEnd(answered);
            await blocked.started;
            if (transition === "conversation end") controller.onConversationEnd();
            else controller.onTurnStart();
            blocked.release();
            const result = await pending;
            if (event === "tool") expect(result).toBeNull();
            await flush();
            expect(calls).toEqual([]);
            expect(notes).toEqual([]);

            // Dropping a stale response must not pause or disable the current turn.
            state.percent = 10;
            expect(await controller.onToolCallEnd(tool("Read"))).toBeNull();
            state.percent = 40;
            expect(await controller.onToolCallEnd(tool("Edit"))).toContain("work_state_write");
            await controller.onToolCallEnd(tool(WRITE, SAVED));
            await controller.onTurnEnd(answered);
            await flush();
            expect(calls).toEqual(["clear", "user:continue"]);
          });
        }
      }

      for (const ending of [
        { isAborted: true, reason: "aborted" },
        { isAborted: false, reason: "error" },
      ]) {
        it(`ignores an old tool ${method} response after the turn was ${ending.reason}`, async () => {
          const { host, calls, notes, flush } = fakeHost({ percent: 50 });
          const controller = new AutoClearController(host);
          const blocked = holdRead(host, method);
          const pending = controller.onToolCallEnd(tool("Read"));
          await blocked.started;
          await controller.onTurnEnd(ending);
          blocked.release();
          expect(await pending).toBeNull();
          await flush();
          expect(calls).toEqual([]);
          expect(notes).toEqual([]);
          controller.onTurnStart();
          expect(await controller.onToolCallEnd(tool("Read"))).toContain("work_state_write");
        });
      }

      it(`uses the turn-end reading after an old tool ${method} response`, async () => {
        const { host, calls, flush } = fakeHost({ percent: 50 });
        const controller = new AutoClearController(host);
        const blocked = holdRead(host, method);
        const pending = controller.onToolCallEnd(tool("Read"));
        await blocked.started;
        const ending = controller.onTurnEnd(answered);
        blocked.release();
        expect(await pending).toBeNull();
        await ending;
        await flush();
        expect(calls).toHaveLength(1);
        expect(calls[0]).toStartWith("prompt:This conversation now uses 50%");
      });
    }

    it("drops the follow-up save prompt when its context read outlives the conversation", async () => {
      const { host, calls, state, flush } = fakeHost({ percent: 40 });
      const controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash")); // asks for a save, but no save follows
      const blocked = holdRead(host, "contextPercent");
      const pending = controller.onTurnEnd(answered);
      await blocked.started;
      controller.onConversationEnd();
      state.percent = 10;
      blocked.release();
      await pending;
      await flush();
      expect(calls).toEqual([]);
      expect(await controller.onToolCallEnd(tool("Read"))).toBeNull();
    });

    it("keeps a pending main-turn reading when a subagent turn ends", async () => {
      const { host, calls, flush } = fakeHost({ percent: 40 });
      const controller = new AutoClearController(host);
      const blocked = holdRead(host, "contextPercent");
      const pending = controller.onToolCallEnd(tool("Read"));
      await blocked.started;
      await controller.onTurnEnd({ ...answered, agentId: "subagent" });
      blocked.release();
      expect(await pending).toContain("work_state_write");
      await controller.onToolCallEnd(tool(WRITE, SAVED));
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual(["clear", "user:continue"]);
    });

    it("drops a pending clear when the person clears or resumes first, so the new conversation is left alone", async () => {
      const { host, calls, flush } = fakeHost({ percent: 40 });
      const controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash"));
      await controller.onToolCallEnd(tool(WRITE, SAVED));
      await controller.onTurnEnd(answered); // decides to clear; the clear is deferred
      controller.onConversationEnd(); // the person's /clear or /resume runs first
      await flush();
      expect(calls).toEqual([]);
    });

    it("waits when a prompt the person typed starts before the clear, and asks for a fresh save after it", async () => {
      const { host, calls, flush } = fakeHost({ percent: 40 });
      const controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash"));
      await controller.onToolCallEnd(tool(WRITE, SAVED));
      await controller.onTurnEnd(answered); // decides to clear
      controller.onTurnStart(); // the queued prompt the person typed runs first
      await flush();
      expect(calls).toEqual([]);

      // That turn works on; past the threshold it is asked to save again, and only then cleared.
      const note = await controller.onToolCallEnd(tool("Edit"));
      expect(note).toContain("work_state_write");
      await controller.onToolCallEnd(tool(WRITE, SAVED));
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual(["clear", "user:continue"]);
    });

    it('does not send "continue" when a prompt the person typed ran while /clear waited for the session', async () => {
      const { host, calls, notes, flush } = fakeHost({ percent: 40 });
      let controller!: AutoClearController;
      const clearing = host.clear;
      host.clear = async () => {
        // /clear queues behind a turn that starts in the meantime, then runs as our own clear.
        controller.onTurnStart();
        await clearing();
        controller.onConversationEnd();
      };
      controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash"));
      await controller.onToolCallEnd(tool(WRITE, SAVED));
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual(["clear"]);
      expect(notes.at(-1)).toContain("Tell Claude where to pick up");
    });

    it("reports a /clear that could not run and pauses", async () => {
      const { host, calls, notes, state, flush } = fakeHost({ percent: 40 });
      state.failClear = true;
      const controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash"));
      await controller.onToolCallEnd(tool(WRITE, SAVED));
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual([]);
      expect(notes.at(-1)).toContain("/clear could not run");
      expect(await controller.onToolCallEnd(tool("Bash"))).toBeNull();
    });

    it('tells the person to type "continue" when the conversation was cleared but the message could not be sent', async () => {
      const { host, calls, notes, state, flush } = fakeHost({ percent: 40 });
      state.failAsUser = true;
      const controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash"));
      await controller.onToolCallEnd(tool(WRITE, SAVED));
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual(["clear"]);
      expect(notes.at(-1)).toContain("Type it to pick the work back up");
    });
  });

  describe("auto-clear continuation prompt", () => {
    const SAVE_WITH_BLANKS = {
      list: "auth-refactor",
      fields: {
        continuation_recently_completed_task: "wire the login route",
        continuation_overarching_goal: "ship passwordless login",
      },
    };
    const SAVE_WITHOUT_BLANKS = {
      list: "auth-refactor",
      fields: { status: "doing" },
    };
    const CONTINUATION =
      'You are working on "auth-refactor" and recently completed "wire the login route". ' +
      'Pick back up on our overarching goal "ship passwordless login" from where you left off.';
    /** The model writes a save call; its result comes back under the same tool_use id. */
    const saveCall = async (
      controller: AutoClearController,
      toolUseId: string,
      input: unknown,
      result = tool(WRITE, SAVED),
    ) => {
      controller.onWorkStateWriteCall({ toolUseId, input });
      return controller.onToolCallEnd({ ...result, toolUseId });
    };

    it('sends the sentence built from the save that carried the blanks, not "continue"', async () => {
      const { host, calls, notes, flush } = fakeHost({ percent: 40 });
      const controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash"));
      await saveCall(controller, "w1", SAVE_WITHOUT_BLANKS);
      await saveCall(controller, "w2", SAVE_WITH_BLANKS);
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual(["clear", `user:${CONTINUATION}`]);
      expect(notes.join("\n")).not.toContain('"continue" is sent instead');
    });

    it("builds it the same way when the save was asked for in a turn of its own", async () => {
      const { host, calls, flush } = fakeHost({ percent: 50 });
      const controller = new AutoClearController(host);
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls[0]).toStartWith("prompt:");
      await saveCall(controller, "w1", SAVE_WITH_BLANKS);
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls.slice(1)).toEqual(["clear", `user:${CONTINUATION}`]);
    });

    it("matches each result to its own call when saves run side by side", async () => {
      const { host, calls, flush } = fakeHost({ percent: 40 });
      const controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash"));
      controller.onWorkStateWriteCall({
        toolUseId: "w1",
        input: SAVE_WITHOUT_BLANKS,
      });
      controller.onWorkStateWriteCall({
        toolUseId: "w2",
        input: SAVE_WITH_BLANKS,
      });
      await controller.onToolCallEnd({ ...tool(WRITE, SAVED), toolUseId: "w1" });
      await controller.onToolCallEnd({ ...tool(WRITE, SAVED), toolUseId: "w2" });
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual(["clear", `user:${CONTINUATION}`]);
    });

    it("never takes the blanks from a failed or refused save, even when a later save succeeds", async () => {
      const failedResults = [
        tool(WRITE, "HTTP 400: fields is over the 2000-character limit", {
          isError: true,
        }),
        tool(WRITE, "The user doesn't want to proceed with this tool use."),
      ];
      for (const failed of failedResults) {
        const { host, calls, flush } = fakeHost({ percent: 40 });
        const controller = new AutoClearController(host);
        await controller.onToolCallEnd(tool("Bash"));
        await saveCall(controller, "w1", SAVE_WITH_BLANKS, failed);
        await saveCall(controller, "w2", SAVE_WITHOUT_BLANKS);
        await controller.onTurnEnd(answered);
        await flush();
        expect(calls).toEqual(["clear", "user:continue"]);
      }
    });

    it('sends "continue" and tells the person why when no save carried all three blanks', async () => {
      const { host, calls, notes, flush } = fakeHost({ percent: 40 });
      const controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash"));
      await saveCall(controller, "w1", {
        list: "auth-refactor",
        fields: {
          continuation_recently_completed_task: "wire the login route",
          continuation_overarching_goal: "  ",
        },
      });
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual(["clear", "user:continue"]);
      expect(notes.at(-1)).toContain('"continue" is sent instead');
    });

    it("never takes the blanks from a subagent or from a save made before auto-clear asked", async () => {
      const { host, calls, flush } = fakeHost({ percent: 40 });
      const controller = new AutoClearController(host);
      await saveCall(controller, "w0", SAVE_WITH_BLANKS); // idle: auto-clear has asked for nothing yet
      await controller.onToolCallEnd(tool("Bash"));
      controller.onWorkStateWriteCall({
        agentId: "agent-1",
        toolUseId: "w1",
        input: SAVE_WITH_BLANKS,
      });
      await controller.onToolCallEnd({
        ...tool(WRITE, SAVED, { agentId: "agent-1" }),
        toolUseId: "w1",
      });
      await saveCall(controller, "w2", SAVE_WITHOUT_BLANKS);
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual(["clear", "user:continue"]);
    });

    it("drops the blanks of a stale save once a fresh save is asked for", async () => {
      const { host, calls, flush } = fakeHost({ percent: 40 });
      const controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash"));
      await saveCall(controller, "w1", SAVE_WITH_BLANKS);
      await controller.onToolCallEnd(tool("Edit")); // more work after the save: it is stale
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls[0]).toStartWith("prompt:");
      await saveCall(controller, "w2", SAVE_WITHOUT_BLANKS);
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls.slice(1)).toEqual(["clear", "user:continue"]);
    });

    it("shows the person the message it could not send, so they can type it", async () => {
      const { host, calls, notes, state, flush } = fakeHost({ percent: 40 });
      state.failAsUser = true;
      const controller = new AutoClearController(host);
      await controller.onToolCallEnd(tool("Bash"));
      await saveCall(controller, "w1", SAVE_WITH_BLANKS);
      await controller.onTurnEnd(answered);
      await flush();
      expect(calls).toEqual(["clear"]);
      expect(notes.at(-1)).toContain(`Type it to pick the work back up: ${CONTINUATION}`);
    });

    it("asks for the blanks in both save requests and shows the sentence they fill", () => {
      for (const request of [inTurnSaveRequest(40, 40), savePrompt(40, 40)]) {
        expect(request).toContain('"continuation_recently_completed_task"');
        expect(request).toContain('"continuation_overarching_goal"');
        expect(request).toContain(
          'You are working on "<list>" and recently completed "<task>". Pick back up on our overarching goal "<goal>" from where you left off.',
        );
        expect(request).not.toContain('sends "continue"');
      }
    });

    it("reads the list and the two fields, trimmed, and nothing less", () => {
      expect(
        continuationBlanks({
          list: " work ",
          fields: {
            continuation_recently_completed_task: " a ",
            continuation_overarching_goal: " b ",
          },
        }),
      ).toEqual({
        workStateList: "work",
        recentlyCompletedTask: "a",
        overarchingGoal: "b",
      });
      for (const input of [
        null,
        "text",
        {},
        { list: "work" },
        { list: "work", fields: null },
        {
          list: "",
          fields: {
            continuation_recently_completed_task: "a",
            continuation_overarching_goal: "b",
          },
        },
        { list: "work", fields: { continuation_recently_completed_task: "a" } },
        {
          list: "work",
          fields: {
            continuation_recently_completed_task: 3,
            continuation_overarching_goal: "b",
          },
        },
      ]) {
        expect(continuationBlanks(input)).toBeNull();
      }
    });
  });
});

describe("auto-clear-register.test.ts", () => {
  const WRITE = "mcp__plugin_claude-mem_mcp-search__work_state_write";

  const SAVED = 'Saved to "work" in demo.';

  type Hook = ($: unknown, e: any, next: (e: any) => Promise<any>) => Promise<any>;

  /**
   * registerAutoClear() against a stand-in for Claude Code's mods API: each hook
   * is kept by event and door (`session.append:tool-result`), and `$` records
   * what the mod asks for. Context use is fixed at 45%, past the default
   * threshold, with auto-clear turned on by the environment.
   */

  function harness() {
    const hooks = new Map<string, Hook>();
    const on = ((event: string, ...rest: unknown[]) => {
      const door = rest.length > 1 ? (rest[0] as { door?: string }).door : undefined;
      hooks.set(door ? `${event}:${door}` : event, rest[rest.length - 1] as Hook);
      return { catch: () => undefined };
    }) as any;
    registerAutoClear(on);

    const record = {
      commands: [] as string[],
      prompts: [] as string[],
      notes: [] as string[],
      appended: [] as string[],
    };
    const timers: Array<() => void> = [];
    const env: Record<string, string> = {
      HOME: "/home/ada",
      CLAUDE_MEM_AUTO_CLEAR_ENABLED: "true",
    };
    const $ = {
      env: { get: async (name: string) => env[name] },
      fs: { exists: async () => false, read: async () => "" },
      clock: {
        now: async () => 0,
        after: (_ms: number, callback: () => void) => {
          timers.push(callback);
        },
      },
      session: {
        usage: async () => ({
          context: { tokens: 90_000, window: 200_000, percent: 45 },
        }),
        surfaces: async () => ["terminal"],
        append: async (input: { message: { content: Array<{ text: string }> } }) => {
          record.appended.push(input.message.content.map((block) => block.text).join(""));
        },
      },
      prompt: {
        submit: async (input: { text: string }) => {
          record.prompts.push(input.text);
        },
      },
      command: {
        run: async (input: { command: string }) => {
          record.commands.push(input.command);
        },
      },
      ui: {
        log: (text: string) => {
          record.notes.push(text);
        },
      },
    };
    const settle = async () => {
      while (timers.length > 0) timers.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 5));
    };

    let rows = 0;
    /** Raises a tool-result row; `storedAs` is the content the rest of the chain kept, when it differs; `toolUseId` names the call it answers. */
    const toolResult = async (tool: string, content: unknown, storedAs?: unknown, toolUseId?: string) => {
      rows += 1;
      const row = (text: unknown) => ({
        message: {
          type: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: toolUseId ?? `toolu_${rows}`,
              content: text,
            },
          ],
        },
        door: "tool-result",
        origin: { kind: "tool", tool },
        uuid: `row-${rows}`,
      });
      const stored = row(storedAs === undefined ? content : storedAs);
      return hooks.get("session.append:tool-result")!($, row(content), async () => ({
        message: stored.message,
        uuid: stored.uuid,
      }));
    };
    /** Raises a response row as the rest of the chain stored it, with `content` as given (well formed or not). */
    const responseStoredAs = async (content: unknown) => {
      rows += 1;
      const row = {
        message: { type: "assistant", content },
        door: "response",
        origin: { kind: "model", model: "claude-test" },
        uuid: `row-${rows}`,
      };
      return hooks.get("session.append:response")!($, row, async () => ({
        message: row.message,
        uuid: row.uuid,
      }));
    };
    /** Raises a block of the model's response carrying one tool call. */
    const toolUse = async (tool: string, input: unknown, agentId?: string) => {
      rows += 1;
      const row = {
        message: {
          type: "assistant",
          content: [{ type: "tool_use", id: `toolu_${rows}`, name: tool, input }],
        },
        door: "response",
        origin: { kind: "model", model: "claude-test" },
        uuid: `row-${rows}`,
        ...(agentId ? { agentId } : {}),
      };
      return hooks.get("session.append:response")!($, row, async () => ({
        message: row.message,
        uuid: row.uuid,
      }));
    };
    const passThrough = async (e: unknown) => e;
    const start = () => hooks.get("session.start")!($, {}, passThrough);
    const turnDone = () =>
      hooks.get("turn.complete")!($, { turnId: "t1", isAborted: false, reason: "answer" }, passThrough);

    return {
      $,
      record,
      settle,
      toolResult,
      toolUse,
      responseStoredAs,
      start,
      turnDone,
    };
  }

  const BLANKS = {
    continuation_recently_completed_task: "wire the login route",
    continuation_overarching_goal: "ship passwordless login",
  };

  const CONTINUATION =
    'You are working on "work" and recently completed "wire the login route". ' +
    'Pick back up on our overarching goal "ship passwordless login" from where you left off.';

  describe("auto-clear register (session.append, door response)", () => {
    it("reads the blanks off the response row and sends the continuation prompt as the user after the clear", async () => {
      const { record, settle, toolResult, toolUse, start, turnDone } = harness();
      await start();
      await toolResult("Bash", "ok");
      const call = await toolUse(WRITE, { list: "work", fields: BLANKS });
      await toolResult(WRITE, [{ type: "text", text: SAVED }], undefined, call.message.content[0].id);
      await turnDone();
      await settle();
      await settle();
      expect(record.commands).toEqual(["clear"]);
      expect(record.prompts).toEqual([CONTINUATION]);
    });

    it("never uses the blanks of a save that failed, even when a later save succeeds", async () => {
      const { record, settle, toolResult, toolUse, start, turnDone } = harness();
      await start();
      await toolResult("Bash", "ok");
      const failed = await toolUse(WRITE, { list: "work", fields: BLANKS });
      await toolResult(
        WRITE,
        "HTTP 400: fields is over the 2000-character limit",
        undefined,
        failed.message.content[0].id,
      );
      const retried = await toolUse(WRITE, {
        list: "work",
        fields: { status: "doing" },
      });
      await toolResult(WRITE, [{ type: "text", text: SAVED }], undefined, retried.message.content[0].id);
      await turnDone();
      await settle();
      await settle();
      expect(record.commands).toEqual(["clear"]);
      expect(record.prompts).toEqual(["continue"]);
    });

    it("ignores a subagent's save and other tools' calls", async () => {
      const { record, settle, toolResult, toolUse, start, turnDone } = harness();
      await start();
      await toolResult("Bash", "ok");
      const subagentCall = await toolUse(WRITE, { list: "work", fields: BLANKS }, "agent-1");
      const otherTool = await toolUse("Bash", { list: "work", fields: BLANKS });
      await toolResult(WRITE, [{ type: "text", text: SAVED }], undefined, subagentCall.message.content[0].id);
      await toolResult(WRITE, [{ type: "text", text: SAVED }], undefined, otherTool.message.content[0].id);
      await turnDone();
      await settle();
      await settle();
      expect(record.prompts).toEqual(["continue"]);
    });

    it("says so in the transcript when a response row cannot be read, and still keeps the row", async () => {
      const { record, responseStoredAs, start } = harness();
      await start();
      const kept = await responseStoredAs(null);
      expect(kept.message.content).toBeNull();
      expect(record.notes.at(-1) ?? "").toContain("could not read a work_state_write call off the model's response");
    });

    it("returns the response row unchanged", async () => {
      const { toolUse, start } = harness();
      await start();
      const kept = await toolUse(WRITE, { list: "work", fields: BLANKS });
      expect(kept.message.content[0].input).toEqual({
        list: "work",
        fields: BLANKS,
      });
    });
  });

  describe("auto-clear register (session.append)", () => {
    it("clears after a save whose stored result reads as saved", async () => {
      const { record, settle, toolResult, start, turnDone } = harness();
      await start();
      await toolResult("Bash", "ok");
      expect(record.appended).toHaveLength(1);
      await toolResult(WRITE, [{ type: "text", text: SAVED }]);
      await turnDone();
      await settle();
      await settle();
      expect(record.commands).toEqual(["clear"]);
    });

    it("judges the save by the row as stored: a save another hook emptied stops auto-clear and never clears", async () => {
      const { record, settle, toolResult, start, turnDone } = harness();
      await start();
      await toolResult("Bash", "ok");
      // The event carries the save text, but the row the chain kept has none.
      await toolResult(WRITE, [{ type: "text", text: SAVED }], "");
      expect(record.notes.at(-1) ?? "").toContain("did not clear the conversation");
      await turnDone();
      await settle();
      await settle();
      expect(record.commands).toEqual([]);
    });

    it("returns the stored row unchanged", async () => {
      const { toolResult, start } = harness();
      await start();
      const kept = await toolResult("Bash", "from the event", "as stored");
      expect(kept.message.content[0].content).toBe("as stored");
    });

    it("says so in the transcript when the save request cannot be handed to Claude, and still keeps the row", async () => {
      const { $, record, toolResult, start } = harness();
      await start();
      $.session.append = async () => {
        throw new Error("append refused");
      };
      // Context is past the threshold, so this result is where auto-clear asks Claude to save.
      const kept = await toolResult("Bash", "ok");
      expect(kept.message.content[0].content).toBe("ok");
      expect(record.appended).toEqual([]);
      expect(record.notes.at(-1) ?? "").toContain(
        "could not check this tool result or hand Claude its request to save the work state",
      );
      expect(record.notes.at(-1) ?? "").toContain("append refused");
    });
  });
});

describe("auto-clear-settings.test.ts", () => {
  describe("auto-clear settings", () => {
    it("ships off, at 40%, matching SettingsDefaultsManager", () => {
      const defaults = SettingsDefaultsManager.getAllDefaults();
      expect(defaults.CLAUDE_MEM_AUTO_CLEAR_ENABLED).toBe("false");
      expect(defaults.CLAUDE_MEM_AUTO_CLEAR_PERCENT).toBe(String(AUTO_CLEAR_DEFAULT_PERCENT));
      expect(resolveAutoClearSettings({ env: {}, document: null })).toEqual({
        enabled: false,
        percent: 40,
      });
      expect(
        resolveAutoClearSettings({
          env: {},
          document: { CLAUDE_MEM_AUTO_CLEAR_PERCENT: "40" },
        }).enabled,
      ).toBe(false);
    });

    it("turns on only for an explicit true", () => {
      for (const value of ["true", "TRUE", " True ", true]) {
        expect(
          resolveAutoClearSettings({
            env: {},
            document: { CLAUDE_MEM_AUTO_CLEAR_ENABLED: value },
          }).enabled,
        ).toBe(true);
      }
      for (const value of ["false", "", "yes", "1", "on"]) {
        expect(
          resolveAutoClearSettings({
            env: {},
            document: { CLAUDE_MEM_AUTO_CLEAR_ENABLED: value },
          }).enabled,
        ).toBe(false);
      }
      expect(
        resolveAutoClearSettings({
          env: { CLAUDE_MEM_AUTO_CLEAR_ENABLED: "true" },
          document: null,
        }).enabled,
      ).toBe(true);
    });

    it("reads a flat settings.json and a nested one the way SettingsDefaultsManager does", () => {
      const flat = parseSettingsJson('{"CLAUDE_MEM_AUTO_CLEAR_PERCENT":"50","CLAUDE_MEM_AUTO_CLEAR_ENABLED":"true"}');
      expect(resolveAutoClearSettings({ env: {}, document: flat })).toEqual({
        enabled: true,
        percent: 50,
      });

      // Nested: the env block holds the CLAUDE_MEM_* keys, and root copies are stale.
      const nested = parseSettingsJson(
        JSON.stringify({
          CLAUDE_MEM_AUTO_CLEAR_PERCENT: "10",
          CLAUDE_MEM_AUTO_CLEAR_ENABLED: "false",
          env: {
            CLAUDE_MEM_AUTO_CLEAR_PERCENT: "60",
            CLAUDE_MEM_AUTO_CLEAR_ENABLED: "true",
            CLAUDE_MEM_MODEL: "haiku",
          },
        }),
      );
      expect(resolveAutoClearSettings({ env: {}, document: nested })).toEqual({
        enabled: true,
        percent: 60,
      });
    });

    it("lets an environment variable win over settings.json", () => {
      const document = parseSettingsJson(
        '{"CLAUDE_MEM_AUTO_CLEAR_PERCENT":"50","CLAUDE_MEM_AUTO_CLEAR_ENABLED":"true"}',
      );
      expect(
        resolveAutoClearSettings({
          env: {
            CLAUDE_MEM_AUTO_CLEAR_PERCENT: "25",
            CLAUDE_MEM_AUTO_CLEAR_ENABLED: "false",
          },
          document,
        }),
      ).toEqual({ enabled: false, percent: 25 });
    });

    it("is off when either auto-clear or work state is turned off", () => {
      expect(
        resolveAutoClearSettings({
          env: {},
          document: { CLAUDE_MEM_AUTO_CLEAR_ENABLED: "FALSE" },
        }).enabled,
      ).toBe(false);
      expect(
        resolveAutoClearSettings({
          env: {},
          document: {
            CLAUDE_MEM_AUTO_CLEAR_ENABLED: "true",
            CLAUDE_MEM_WORK_STATE_ENABLED: "false",
          },
        }).enabled,
      ).toBe(false);
      expect(
        resolveAutoClearSettings({
          env: {
            CLAUDE_MEM_AUTO_CLEAR_ENABLED: "true",
            CLAUDE_MEM_WORK_STATE_ENABLED: "false",
          },
          document: null,
        }).enabled,
      ).toBe(false);
    });

    it("accepts numbers and booleans written by hand", () => {
      expect(
        resolveAutoClearSettings({
          env: {},
          document: {
            CLAUDE_MEM_AUTO_CLEAR_PERCENT: 40,
            CLAUDE_MEM_AUTO_CLEAR_ENABLED: false,
          },
        }),
      ).toEqual({ enabled: false, percent: 40 });
    });

    it("falls back to 40% for a percent out of range or unreadable", () => {
      for (const value of [undefined, "", "0", "-5", "96", "100", "half", "NaN"]) {
        expect(parseAutoClearPercent(value)).toBe(40);
      }
      expect(parseAutoClearPercent(" 1 ")).toBe(1);
      expect(parseAutoClearPercent("95")).toBe(95);
      expect(parseAutoClearPercent("12.5")).toBe(12.5);
    });

    it("parses settings.json with a BOM, and refuses anything but an object", () => {
      expect(parseSettingsJson('\uFEFF{"a":"1"}')).toEqual({ a: "1" });
      expect(parseSettingsJson("[]")).toBeNull();
      expect(parseSettingsJson("null")).toBeNull();
      expect(parseSettingsJson("{broken")).toBeNull();
    });

    it("finds settings.json where resolveDataDir does", () => {
      expect(defaultDataDir(undefined, "/home/ada")).toBe("/home/ada/.claude-mem");
      expect(defaultDataDir("~/mem", "/home/ada")).toBe("/home/ada/mem");
      expect(defaultDataDir("/srv/mem", "/home/ada")).toBe("/srv/mem");
      expect(defaultDataDir(undefined, undefined)).toBeNull();
      expect(defaultDataDir(undefined, "C:\\Users\\ada")).toBe("C:\\Users\\ada/.claude-mem");

      // The home settings.json can move the data directory, unless the environment already did.
      const moved = { CLAUDE_MEM_DATA_DIR: "~/.claude-mem-work" };
      expect(redirectedDataDir(moved, undefined, "/home/ada")).toBe("/home/ada/.claude-mem-work");
      expect(redirectedDataDir(moved, "/srv/mem", "/home/ada")).toBeNull();
      expect(redirectedDataDir({ CLAUDE_MEM_DATA_DIR: "/home/ada/.claude-mem/" }, undefined, "/home/ada")).toBeNull();
      expect(redirectedDataDir({ CLAUDE_MEM_DATA_DIR: "" }, undefined, "/home/ada")).toBeNull();
      expect(redirectedDataDir(null, undefined, "/home/ada")).toBeNull();
    });

    it("expands ~ only at the start", () => {
      expect(expandHomePath("~", "/h")).toBe("/h");
      expect(expandHomePath("~/x", "/h")).toBe("/h/x");
      expect(expandHomePath("~\\x", "C:\\h")).toBe("C:\\h/x");
      expect(expandHomePath("/a/~/b", "/h")).toBe("/a/~/b");
      expect(expandHomePath("~/x", undefined)).toBe("~/x");
    });
  });
});

describe("session-start-card.test.ts", () => {
  const plain = { color: undefined, isBold: false, isDim: false };

  describe("session-start card: the banner as styled lines", () => {
    it("draws every code the context renderer colors the banner with", () => {
      const expectedStyles: Record<keyof typeof colors, object> = {
        reset: plain,
        bright: { ...plain, isBold: true },
        dim: { ...plain, isDim: true },
        cyan: { ...plain, color: "cyan" },
        green: { ...plain, color: "green" },
        yellow: { ...plain, color: "yellow" },
        blue: { ...plain, color: "blue" },
        magenta: { ...plain, color: "magenta" },
        gray: { ...plain, color: "gray" },
        red: { ...plain, color: "red" },
      };
      // A color added to the renderer fails here until the card can draw it.
      expect(Object.keys(expectedStyles).sort()).toEqual(Object.keys(colors).sort());
      for (const [name, code] of Object.entries(colors)) {
        const [[styled, afterReset]] = parseAnsiLines(`${code}styled${colors.reset}after`);
        expect(styled).toEqual({
          text: "styled",
          ...expectedStyles[name as keyof typeof colors],
        });
        expect(afterReset).toEqual({ text: "after", ...plain });
      }
    });

    it("splits a timeline row into its runs and keeps blank lines", () => {
      const row = `  ${colors.dim}#241301${colors.reset}  ${colors.dim}11:55a${colors.reset}  ${colors.bright}${colors.cyan}Test suite survey${colors.reset}`;
      expect(parseAnsiLines(`${row}\n\nplain line`)).toEqual([
        [
          { text: "  ", ...plain },
          { text: "#241301", ...plain, isDim: true },
          { text: "  ", ...plain },
          { text: "11:55a", ...plain, isDim: true },
          { text: "  ", ...plain },
          {
            text: "Test suite survey",
            color: "cyan",
            isBold: true,
            isDim: false,
          },
        ],
        [],
        [{ text: "plain line", ...plain }],
      ]);
    });

    it("keeps a style across a line break until it is reset, as a terminal does", () => {
      expect(parseAnsiLines(`${colors.red}first\r\nsecond${colors.reset}\nthird`)).toEqual([
        [{ text: "first", ...plain, color: "red" }],
        [{ text: "second", ...plain, color: "red" }],
        [{ text: "third", ...plain }],
      ]);
    });

    it("takes out every character Claude Code refuses in drawn text, since one makes it skip the row", () => {
      const refused = "\x00\x07\x08\x0b\x0c\x0e\x1b\x1f\x7f\x85\x9f\uD83D\u{10EEEE}";
      const [[run]] = parseAnsiLines(`a${refused}b\tc 😀 ⠀d`);
      // Tab, an emoji (a surrogate pair) and ordinary text stay; a braille blank draws as a space.
      expect(run.text).toBe("ab\tc 😀  d");
      expect(parseAnsiLines(refused)).toEqual([[]]);
    });

    it("reads a slot file, and draws nothing from one that holds no banner", () => {
      expect(sessionStartCardLines(JSON.stringify({ text: "one\ntwo" }))).toEqual([
        [{ text: "one", ...plain }],
        [{ text: "two", ...plain }],
      ]);
      for (const notABanner of ["", "{", "null", "[]", "{}", '{"text":42}', '{"text":"  \\n "}']) {
        expect(sessionStartCardLines(notABanner)).toBeNull();
      }
    });
  });

  describe("session-start card: which sessions get one", () => {
    it("draws from Claude Code 2.1.326 on, the first with every call it makes", () => {
      for (const version of ["2.1.326", "2.1.326-dev.20261101", "2.1.327", "2.2.0", "3.0.0", "10.0.1"]) {
        expect(supportsSessionStartCard(version)).toBe(true);
      }
      for (const version of [
        "2.1.325",
        "2.1.314",
        "2.1.312",
        "2.1.287",
        "2.0.999",
        "1.9.999",
        "",
        "latest",
        undefined,
      ]) {
        expect(supportsSessionStartCard(version)).toBe(false);
      }
    });

    it("follows exactly the sources the context hook runs on", () => {
      // the hook table packages/plugin generates hooks.json from
      const hooks = {
        SessionStart: HOOKS.SessionStart!.map((h) => ({ matcher: h.matcher!, hooks: [{ args: h.args }] })),
      };
      const contextGroup = hooks.SessionStart.find((group) =>
        group.hooks.some((hook) => hook.args?.join(" ") === "hook claude-code context"),
      );
      expect(contextGroup!.matcher.split("|").sort()).toEqual([...SESSION_START_CARD_SOURCES].sort());
      for (const source of SESSION_START_CARD_SOURCES) expect(isSessionStartCardSource(source)).toBe(true);
      for (const source of ["resume", "fork", "", undefined, 42]) expect(isSessionStartCardSource(source)).toBe(false);
    });

    it("names one slot file per session start, and tells one session's from another's", () => {
      const slotPath = sessionStartCardSlotPath(
        "/data/claude-mem//",
        "0b6f6e0c-11aa-4c1e-9d5e-2f3b6a7c8d9e",
        1794888786050,
      );
      expect(slotPath).toBe(
        "/data/claude-mem/session-start-card/0b6f6e0c-11aa-4c1e-9d5e-2f3b6a7c8d9e.1794888786050.json",
      );

      expect(isSessionStartCardSlotFileNameOf("abc-123.42.json", "abc-123")).toBe(true);
      expect(isSessionStartCardSlotFileName("abc-123.42.json")).toBe(true);
      for (const [fileName, sessionId] of [
        ["abc-123.42.json", "abc"],
        ["abc-123.42.json", "abc-1234"],
        ["abc-123.42.json.tmp", "abc-123"],
        ["abc-123.4x2.json", "abc-123"],
        ["abc-123..json", "abc-123"],
        ["abc-123.1.2.json", "abc-123"],
        ["../abc-123.42.json", "abc-123"],
        ["sub/abc-123.42.json", "abc-123"],
        ["a.b.42.json", "a.b"],
      ]) {
        expect(isSessionStartCardSlotFileNameOf(fileName, sessionId)).toBe(false);
      }
      for (const fileName of ["settings.json", "abc-123.json", ".42.json", "abc 123.42.json"]) {
        expect(isSessionStartCardSlotFileName(fileName)).toBe(false);
      }
    });

    it("names one request file per process start, apart from every slot", () => {
      const requestPath = sessionStartCardRequestPath("/data/claude-mem//", "abc-123", 1794888786050);
      expect(requestPath).toBe("/data/claude-mem/session-start-card/abc-123.1794888786050.request");
      expect(isSessionStartCardRequestFileName("abc-123.42.request")).toBe(true);
      expect(isSessionStartCardSlotFileName("abc-123.42.request")).toBe(false);
      expect(isSessionStartCardRequestFileName("abc-123.42.json")).toBe(false);

      expect(sessionStartCardRequestClockOf("abc-123.42.request", "abc-123")).toBe(42);
      for (const [fileName, sessionId] of [
        ["abc-123.42.request", "abc"],
        ["abc-123.42.request", "abc-1234"],
        ["abc-123.42.json", "abc-123"],
        ["abc-123.4x2.request", "abc-123"],
        ["abc-123.1.2.request", "abc-123"],
        ["abc-123.42.request.tmp", "abc-123"],
        ["../abc-123.42.request", "abc-123"],
        ["a.b.42.request", "a.b"],
      ]) {
        expect([fileName, sessionId, sessionStartCardRequestClockOf(fileName, sessionId)]).toEqual([
          fileName,
          sessionId,
          null,
        ]);
      }
    });

    it("lets a request stand for 8 seconds less one look, so the card's last look still finds the slot", () => {
      expect([SESSION_START_CARD_REQUEST_LOOK_EVERY_MS, SESSION_START_CARD_REQUEST_WAIT_MS]).toEqual([200, 8_000]);
      const askedAt = 1_000_000;
      for (const ageMs of [0, 300, 7_800])
        expect([ageMs, isSessionStartCardRequestStanding(askedAt, askedAt + ageMs)]).toEqual([ageMs, true]);
      // Past the last look's margin, and a request from a clock that was set back.
      for (const ageMs of [7_801, 8_000, 3_600_000, -1])
        expect([ageMs, isSessionStartCardRequestStanding(askedAt, askedAt + ageMs)]).toEqual([ageMs, false]);
    });

    it("picks the newest slot of the session that was named at or after the request, and no earlier one", () => {
      expect(sessionStartCardSlotClockOf("abc-123.42.json", "abc-123")).toBe(42);
      expect(sessionStartCardSlotClockOf("abc-123.42.json", "abc")).toBeNull();
      const fileNames = [
        "abc-123.999.json",
        "abc-123.1000.json",
        "abc-123.1300.json",
        "abc-123.1000.request",
        "other.5000.json",
        "notes.txt",
      ];
      expect(newestSessionStartCardSlotSince(fileNames, "abc-123", 1_000)).toEqual({
        fileName: "abc-123.1300.json",
        clockEpochMs: 1_300,
      });
      expect(newestSessionStartCardSlotSince(fileNames, "abc-123", 1_300)).toEqual({
        fileName: "abc-123.1300.json",
        clockEpochMs: 1_300,
      });
      // Every slot of the session is from an earlier start.
      expect(newestSessionStartCardSlotSince(fileNames, "abc-123", 1_301)).toBeNull();
      expect(newestSessionStartCardSlotSince(fileNames, "other", 0)).toEqual({
        fileName: "other.5000.json",
        clockEpochMs: 5_000,
      });
      expect(newestSessionStartCardSlotSince([], "abc-123", 0)).toBeNull();
    });
  });

  type Hook = ($: unknown, e: any, next: (e: any) => Promise<unknown>) => Promise<unknown>;

  /** What the fake element factory builds: enough to read a drawing back. */

  interface DrawnNode {
    element: string;
    props: Record<string, unknown> | null;
    children: unknown[];
  }

  function drawnText(node: unknown): string {
    if (typeof node === "string") return node;
    if (Array.isArray(node)) return node.map(drawnText).join("");
    return (node as DrawnNode).children.map(drawnText).join("");
  }

  /**
   * The card's hooks under a stand-in for Claude Code: `next` at SessionStart
   * plays the command hooks, so `writeSlot` is what the context hook does with
   * the file the card named, and `hookRowsKept` is Claude Code keeping the last
   * row of that start's hooks once the SessionStart hooks have returned.
   */

  function cardInSession(
    options: {
      entrypoint?: string;
      version?: { version: string; base?: string } | "throws";
      hookEnv?: "throws";
      pluginDataDirectory?: string;
      placeResult?: () => unknown;
      /** What `$.session.id()` answers at `session.start`. */
      sessionId?: string;
      writeFails?: boolean;
      /** Holds every folder listing until `releaseListings()`. */
      holdsListings?: boolean;
      /** Every folder listing settles this long after it was asked for, by the session's clock. */
      listingTakesMs?: number;
    } = {},
  ) {
    const hooks = new Map<string, Hook>();
    const matchers = new Map<string, unknown>();
    registerSessionStartCard(((event: string, ...rest: unknown[]) => {
      hooks.set(event, rest.at(-1) as Hook);
      if (rest.length > 1) matchers.set(event, rest[0]);
      return { catch() {} };
    }) as unknown as On);

    const files = new Map<string, string>();
    const record = {
      placedRowIds: [] as string[],
      /** Lines in the transcript, and lines in the debug log alone. */
      logs: [] as string[],
      debugLogs: [] as string[],
      invalidations: 0,
      eventsSentOn: [] as any[],
      hookEnvCalls: 0,
      sessionIdCalls: 0,
      listings: 0,
    };
    let clockMs = 1_000;
    let keptRowCount = 0;
    /** The `$.clock.every` timers that are not cancelled. */
    const timers = new Set<{ everyMs: number; dueAt: number; fn: () => void }>();
    const heldListings: Array<() => void> = [];
    /** While true, every reading of the clock is held until `releaseClockReadings()`. */
    let holdsClockReadings = false;
    const heldClockReadings: Array<() => void> = [];
    /** The listings that take time (`listingTakesMs`) and have not settled yet. */
    const slowListings: Array<{ settlesAt: number; settle: () => void }> = [];
    /** Lets every promise chain a timer started run as far as it can. */
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const $ = {
      plugin: { name: "claude-mem" },
      env: {
        get: async (name: string) => (name === "CLAUDE_CODE_ENTRYPOINT" ? (options.entrypoint ?? "cli") : undefined),
      },
      fs: {
        exists: async (filePath: string) => files.has(filePath),
        read: async (filePath: string) => files.get(filePath)!,
        write: async (filePath: string, text: string) => {
          if (options.writeFails) throw new Error("EACCES: could not write the request");
          files.set(filePath, text);
        },
        list: async (folder: string) => {
          record.listings += 1;
          if (options.holdsListings) await new Promise<void>((resolve) => heldListings.push(resolve));
          if (options.listingTakesMs !== undefined) {
            const settlesAt = clockMs + options.listingTakesMs;
            await new Promise<void>((resolve) => slowListings.push({ settlesAt, settle: resolve }));
          }
          return [...files.keys()]
            .filter((filePath) => filePath.startsWith(`${folder}/`))
            .map((filePath) => ({ name: filePath.slice(folder.length + 1) }));
        },
      },
      session: {
        version: async () => {
          if (options.version === "throws") throw new TypeError("$.session.version is not a function");
          return options.version ?? { version: "2.1.326" };
        },
        id: async () => {
          record.sessionIdCalls += 1;
          return options.sessionId ?? "session-1";
        },
      },
      process: {
        hookEnv: async () => {
          record.hookEnvCalls += 1;
          if (options.hookEnv === "throws") throw new Error("EACCES: could not make the plugin data folder");
          return "pluginDataDirectory" in options
            ? { CLAUDE_PLUGIN_DATA: options.pluginDataDirectory }
            : { CLAUDE_PLUGIN_DATA: "/data/claude-mem" };
        },
      },
      clock: {
        now: async () => {
          if (holdsClockReadings) await new Promise<void>((resolve) => heldClockReadings.push(resolve));
          return clockMs;
        },
        every: (everyMs: number, fn: () => void) => {
          const timer = { everyMs, dueAt: clockMs + everyMs, fn };
          timers.add(timer);
          return {
            cancel: () => {
              timers.delete(timer);
            },
          };
        },
      },
      ui: {
        place: async (row: { id: string }) => {
          record.placedRowIds.push(row.id);
          return options.placeResult ? options.placeResult() : { isPlaced: true, requestId: `request-${row.id}` };
        },
        invalidate: () => {
          record.invalidations += 1;
        },
        log: (text: string, logOptions?: { to: string }) => {
          (logOptions?.to === "debug" ? record.debugLogs : record.logs).push(text);
        },
        resolve: () => ({ Box: "Box", Text: "Text", Raster: "Raster" }),
      },
    };

    return {
      record,
      files,
      matchers,
      /** A SessionStart of `source`; `writeSlot` is the banner the context hook writes, or null when it writes none. */
      async classicSessionStart(source: string, writeSlot: string | null, sessionId: unknown = "session-1") {
        const event = {
          session_id: sessionId,
          source,
          hook_event_name: "SessionStart",
        };
        const result = await hooks.get("classic.SessionStart")!($, event, async (sent) => {
          record.eventsSentOn.push(sent);
          const slotFile = sent[SESSION_START_CARD_FILE_KEY];
          if (slotFile && writeSlot !== null) files.set(slotFile, writeSlot);
          return { additionalContext: ["context"] };
        });
        expect(result).toEqual({ additionalContext: ["context"] });
        return event;
      },
      /** Claude Code keeps the combined-context row of the latest start's hooks; the hook relays the kept row unchanged. */
      async hookRowsKept() {
        keptRowCount += 1;
        const keptRow = {
          message: {
            type: "attachment",
            name: "hook_additional_context",
            content: [],
          },
          uuid: `row-${keptRowCount}`,
        };
        const relayed = await hooks.get("session.append")!(
          $,
          {
            ...keptRow,
            door: "hook-context",
            origin: { kind: "hook", event: "SessionStart" },
          },
          async (appended) => ({
            message: appended.message,
            uuid: appended.uuid,
          }),
        );
        expect(relayed).toEqual(keptRow);
      },
      /** A drawing of a placed row; `isFullscreen` is what the surface's viewport says, left out where it says nothing. */
      async render(
        id: string,
        plugin = "claude-mem",
        where: {
          surface?: string;
          isFullscreen?: boolean;
          columns?: number;
          rows?: number;
        } = {},
      ) {
        const { surface = "terminal", ...dimensions } = where;
        const viewport = Object.keys(dimensions).length ? dimensions : undefined;
        return hooks.get("ui.render")!($, { surface, viewport, props: { id, plugin } }, async () => "not this card");
      },
      advanceClock(ms: number) {
        clockMs += ms;
      },
      /** `session.start`: the Claude Code process has loaded the plugin. On a Team account it is the only start event the card gets. */
      async sessionStart() {
        const result = await hooks.get("session.start")!(
          $,
          { cwd: "/work", surface: "terminal", isInteractive: true },
          async (sent) => ({ cwd: sent.cwd }),
        );
        expect(result).toEqual({ cwd: "/work" });
      },
      /** Time passes: every timer that comes due on the way runs, in order, and what it started settles. */
      async passTime(ms: number) {
        const until = clockMs + ms;
        /** Settles the slow listings that are due by `byMs`, each at its own time. */
        const settleSlowListingsDue = async (byMs: number) => {
          for (;;) {
            const due = slowListings
              .filter((listing) => listing.settlesAt <= byMs)
              .sort((a, b) => a.settlesAt - b.settlesAt)[0];
            if (!due) break;
            slowListings.splice(slowListings.indexOf(due), 1);
            clockMs = Math.max(clockMs, due.settlesAt);
            due.settle();
            await settle();
          }
        };
        for (;;) {
          const next = [...timers].sort((a, b) => a.dueAt - b.dueAt)[0];
          if (!next || next.dueAt > until) break;
          // A listing that settles at the time of a tick has settled when the tick runs.
          await settleSlowListingsDue(next.dueAt);
          // Settling a listing can cancel the timer.
          if (!timers.has(next)) continue;
          clockMs = next.dueAt;
          next.dueAt += next.everyMs;
          next.fn();
          await settle();
        }
        await settleSlowListingsDue(until);
        clockMs = until;
      },
      async releaseListings() {
        for (const release of heldListings.splice(0)) release();
        await settle();
      },
      /** From here on a reading of the clock stays pending until `releaseClockReadings()`. */
      holdClockReadings() {
        holdsClockReadings = true;
      },
      async releaseClockReadings() {
        holdsClockReadings = false;
        for (const release of heldClockReadings.splice(0)) release();
        await settle();
      },
      /** The context hook names a slot by its own clock and writes the banner there. */
      contextHookWritesSlot(text: string, sessionId = "session-1") {
        const slotFile = sessionStartCardSlotPath("/data/claude-mem", sessionId, clockMs);
        files.set(slotFile, text);
        return slotFile;
      },
      timerCount: () => timers.size,
    };
  }

  describe("session-start card: the hooks", () => {
    const realH = (globalThis as { h?: unknown }).h;
    beforeAll(() => {
      (globalThis as { h?: unknown }).h = (
        element: string,
        props: Record<string, unknown> | null,
        ...children: unknown[]
      ): DrawnNode => ({ element, props, children });
    });
    afterAll(() => {
      (globalThis as { h?: unknown }).h = realH;
    });

    const slot = (text: string) => JSON.stringify({ text });
    const reason = "claude-mem: the session-start card is not shown: ";

    it("names a file for the banner only where the card can draw, and passes every other start on untouched", async () => {
      const here = cardInSession();
      const event = await here.classicSessionStart("startup", null);
      expect(here.record.eventsSentOn).toEqual([
        {
          ...event,
          [SESSION_START_CARD_FILE_KEY]: "/data/claude-mem/session-start-card/session-1.1000.json",
        },
      ]);

      const untouched: Array<[string, ReturnType<typeof cardInSession>, string, unknown?]> = [
        ["a resumed session", cardInSession(), "resume"],
        ["a forked session", cardInSession(), "fork"],
        ["a -p run", cardInSession({ entrypoint: "sdk-cli" }), "startup"],
        ["the Desktop app", cardInSession({ entrypoint: "claude-desktop" }), "startup"],
        ["a Claude Code older than the card needs", cardInSession({ version: { version: "2.1.325" } }), "startup"],
        ["a session id that cannot name a file", cardInSession(), "startup", "../../etc/passwd"],
        ["a compaction before any drawing said the layout", cardInSession(), "compact"],
      ];
      for (const [name, session, source, sessionId] of untouched) {
        const sent = await session.classicSessionStart(source, slot("banner"), sessionId ?? "session-1");
        await session.hookRowsKept();
        expect([name, session.record.eventsSentOn]).toEqual([name, [sent]]);
        expect(session.record.eventsSentOn[0]).toBe(sent);
        expect([name, session.record.placedRowIds, session.record.logs]).toEqual([name, [], []]);
      }
    });

    it("says why, in one line, when it cannot name a file, and passes the start on untouched so the hook sends the whole banner", async () => {
      const failures: Array<[string, ReturnType<typeof cardInSession>, string]> = [
        [
          "the version call fails",
          cardInSession({ version: "throws" }),
          `${reason}$.session.version is not a function`,
        ],
        [
          "the hook-environment call fails",
          cardInSession({ hookEnv: "throws" }),
          `${reason}EACCES: could not make the plugin data folder`,
        ],
        [
          "Claude Code names no plugin data folder",
          cardInSession({ pluginDataDirectory: undefined }),
          `${reason}Claude Code named no plugin data folder`,
        ],
      ];
      for (const [name, session, line] of failures) {
        const sent = await session.classicSessionStart("startup", slot("banner"));
        expect([name, session.record.eventsSentOn]).toEqual([name, [sent]]);
        expect(session.record.eventsSentOn[0]).toBe(sent);
        // The line waits for the start's hook rows, like the card: said any earlier, it keeps them off the main screen.
        expect([name, session.record.logs]).toEqual([name, []]);
        await session.hookRowsKept();
        expect([name, session.record.placedRowIds, session.record.logs]).toEqual([name, [], [line]]);
      }
    });

    it("goes by the version a build is based on", async () => {
      const devBuild = cardInSession({
        version: { version: "0.0.0-dev", base: "2.1.326" },
      });
      await devBuild.classicSessionStart("startup", null);
      expect(devBuild.record.eventsSentOn[0][SESSION_START_CARD_FILE_KEY]).toBeDefined();
    });

    it("never makes the hook-environment call on a Claude Code that lacks it", async () => {
      const olderBuild = cardInSession({ version: { version: "2.1.325" } });
      await olderBuild.classicSessionStart("startup", null);
      expect(olderBuild.record.hookEnvCalls).toBe(0);

      const firstBuildWithIt = cardInSession({ version: { version: "2.1.326" } });
      await firstBuildWithIt.classicSessionStart("startup", null);
      expect(firstBuildWithIt.record.hookEnvCalls).toBe(1);
    });

    it("waits for the combined-context row of the SessionStart hooks, the last row Claude Code keeps for them", () => {
      expect(cardInSession().matchers.get("session.append")).toEqual({
        door: "hook-context",
        origin: { kind: "hook", event: "SessionStart" },
        message: { name: "hook_additional_context" },
      });
    });

    it("places the card once Claude Code has kept the start's last hook row, and draws the banner in a frame", async () => {
      const session = cardInSession();
      await session.classicSessionStart(
        "startup",
        slot(
          `${colors.dim}Access Claude-Mem Rules + Tools${colors.reset}\n\n  ${colors.cyan}#12${colors.reset}  newest row`,
        ),
      );
      expect(session.record.placedRowIds).toEqual([]);
      await session.hookRowsKept();
      expect(session.record.placedRowIds).toEqual(["session-start-1000"]);
      expect(session.record.logs).toEqual([]);

      const drawing = (await session.render("session-start-1000")) as DrawnNode;
      expect(drawing.element).toBe("Box");
      expect(drawing.props).toMatchObject({
        borderStyle: "round",
        flexDirection: "column",
      });
      const [title, lines] = drawing.children as [DrawnNode, DrawnNode[]];
      expect(drawnText(title)).toBe("claude-mem");
      expect(lines.map(drawnText)).toEqual(["Access Claude-Mem Rules + Tools", " ", "  #12  newest row"]);
      const [dimRun] = lines[0].children[0] as DrawnNode[];
      expect(dimRun.props).toMatchObject({ dimColor: true });
      const [, cyanRun] = lines[2].children[0] as DrawnNode[];
      expect(cyanRun.props).toMatchObject({ color: "cyan" });
    });

    it("draws the right-hand mark at terminal widths that leave room for the banner", async () => {
      const session = cardInSession();
      await session.classicSessionStart("startup", slot(`first line\n\n${colors.cyan}last line${colors.reset}`));
      await session.hookRowsKept();
      const row = "session-start-1000";
      const original = (await session.render(row)) as DrawnNode;

      for (const [columns, viewportRows, width, height] of [
        [64, 11, 14, 7],
        [99, 24, 14, 7],
        [100, 15, 14, 7],
        [100, 16, 24, 12],
        [160, undefined, 24, 12],
      ] as const) {
        const drawing = (await session.render(row, "claude-mem", {
          columns,
          rows: viewportRows,
        })) as DrawnNode;
        expect(drawing.props).toMatchObject({
          flexDirection: "column",
          borderStyle: "round",
          borderColor: "claude",
        });
        const [header] = drawing.children as DrawnNode[];
        expect(header.props).toMatchObject({
          flexDirection: "row",
          columnGap: 2,
        });
        const [copy, mark] = header.children as DrawnNode[];
        expect(copy.props).toMatchObject({ minWidth: 0, flexGrow: 1 });
        expect(copy.children).toEqual(original.children);
        expect(mark.props).toMatchObject({
          width,
          flexShrink: 0,
          alignSelf: "center",
        });
        const [raster] = mark.children as DrawnNode[];
        expect(raster.element).toBe("Raster");
        expect(raster.props).toMatchObject({
          columns: width,
          rows: height,
          key: "brand-mark",
        });
        expect(drawnText(mark)).toBe("");
        const bytes = Buffer.from(raster.props!.cells as string, "base64");
        expect(bytes.length).toBe(width * height * 12);
        const glyphs = [];
        for (let cell = 0; cell < bytes.length; cell += 12) {
          glyphs.push(String.fromCharCode(bytes.readUInt32LE(cell)));
          expect(bytes.readUInt32LE(cell + 4)).toBe(0xd86441);
          expect(bytes.readUInt32LE(cell + 8)).toBe(0x01000000);
        }
        expect(glyphs.join("")).toMatch(/^[ \u2801-\u28ff]+$/u);
        expect(glyphs).toContain("⣿");
      }
      expect(await session.render(row, "claude-mem", { columns: 63 })).toEqual(original);
      expect(await session.render(row, "claude-mem", { columns: 118, rows: 10 })).toEqual(original);
      expect(
        await session.render(row, "claude-mem", {
          columns: 120,
          surface: "desktop",
        }),
      ).toEqual(original);
      expect(session.record.placedRowIds).toEqual([row]);
    });

    it("keeps the mark near the top and gives the rest of a long timeline the full width", async () => {
      const session = cardInSession();
      const history = Array.from({ length: 80 }, (_, i) => `#${i} 🔎 追跡 · src/services/context/render.ts`);
      await session.classicSessionStart("startup", slot(history.join("\n")));
      await session.hookRowsKept();
      const drawing = (await session.render("session-start-1000", "claude-mem", {
        columns: 80,
        rows: 24,
      })) as DrawnNode;
      const [header, fullWidth] = drawing.children as [DrawnNode, DrawnNode[]];
      const [copy] = header.children as DrawnNode[];
      const [, besideMark] = copy.children as [DrawnNode, DrawnNode[]];
      expect(besideMark.map(drawnText)).toEqual(history.slice(0, 15));
      expect(fullWidth.map(drawnText)).toEqual(history.slice(15));
    });

    it("places a start's card once, and nothing for a start a later one overtook", async () => {
      const session = cardInSession();
      await session.classicSessionStart("startup", slot("banner"));
      await session.hookRowsKept();
      await session.hookRowsKept();
      expect(session.record.placedRowIds).toEqual(["session-start-1000"]);

      // A start whose rows never came is not the next start's to show: a resume names no file.
      const overtaken = cardInSession();
      await overtaken.classicSessionStart("startup", slot("banner"));
      await overtaken.classicSessionStart("resume", null);
      await overtaken.hookRowsKept();
      expect([overtaken.record.placedRowIds, overtaken.record.logs]).toEqual([[], []]);
    });

    it("leaves every other placed row to whoever placed it", async () => {
      const session = cardInSession();
      expect(await session.render("session-start-1000")).toBe("not this card");
      await session.classicSessionStart("startup", slot("banner"));
      await session.hookRowsKept();
      expect(await session.render("session-start-1000", "another-plugin")).toBe("not this card");
      expect(await session.render("some-other-row")).toBe("not this card");
    });

    it("draws a new card after /clear and stops drawing the old one", async () => {
      const session = cardInSession();
      await session.classicSessionStart("startup", slot("first banner"));
      await session.hookRowsKept();
      session.advanceClock(5_000);
      await session.classicSessionStart("clear", slot("second banner"), "session-2");
      await session.hookRowsKept();
      expect(session.record.eventsSentOn[1][SESSION_START_CARD_FILE_KEY]).toBe(
        "/data/claude-mem/session-start-card/session-2.6000.json",
      );
      expect(session.record.placedRowIds).toEqual(["session-start-1000", "session-start-6000"]);
      expect(await session.render("session-start-1000")).toBe("not this card");
      expect(drawnText(await session.render("session-start-6000"))).toBe("claude-memsecond banner");
      // The old row is asked again, so it stops drawing the first banner.
      expect(session.record.invalidations).toBe(2);
    });

    it("draws nothing and says nothing when the context hook wrote no file: it sent its own message", async () => {
      const session = cardInSession();
      await session.classicSessionStart("startup", null);
      await session.hookRowsKept();
      expect(session.record.placedRowIds).toEqual([]);
      expect(session.record.logs).toEqual([]);
    });

    it("keeps drawing the card before it when a compaction sends no banner: the kept history shows it like any earlier row", async () => {
      const session = cardInSession();
      await session.render("any-row", "another-plugin", { isFullscreen: true });
      await session.classicSessionStart("startup", slot("first banner"));
      await session.hookRowsKept();
      // The worker did not answer in time, or the terminal output was turned off: the context hook wrote no file.
      session.advanceClock(5_000);
      await session.classicSessionStart("compact", null);
      expect([session.record.placedRowIds, session.record.logs, session.record.invalidations]).toEqual([
        ["session-start-1000"],
        [],
        1,
      ]);
      expect(
        drawnText(
          await session.render("session-start-1000", "claude-mem", {
            isFullscreen: true,
          }),
        ),
      ).toBe("claude-memfirst banner");
    });

    it("says so, once, when the banner cannot be shown, and keeps drawing the card before it", async () => {
      let placeAnswer: unknown = { isPlaced: true, requestId: "r0" };
      const session = cardInSession({ placeResult: () => placeAnswer });
      await session.classicSessionStart("startup", slot("first banner"));
      await session.hookRowsKept();
      placeAnswer = {
        isPlaced: false,
        reason: "no conversation to place a row in",
      };
      session.advanceClock(5_000);
      await session.classicSessionStart("clear", slot("second banner"), "session-2");
      await session.hookRowsKept();
      expect(session.record.logs).toEqual([`${reason}no conversation to place a row in`]);
      expect(drawnText(await session.render("session-start-1000"))).toBe("claude-memfirst banner");

      const unreadable = cardInSession();
      await unreadable.classicSessionStart("startup", '{"text":');
      expect(unreadable.record.logs).toEqual([]);
      await unreadable.hookRowsKept();
      expect(unreadable.record.placedRowIds).toEqual([]);
      expect(unreadable.record.logs).toEqual([
        `${reason}/data/claude-mem/session-start-card/session-1.1000.json holds no banner`,
      ]);
    });

    it("counts a row that stands with no screen drawing it yet as placed", async () => {
      const session = cardInSession({
        placeResult: () => ({
          isPlaced: false,
          requestId: "r1",
          reason: "no attached surface draws placed rows yet",
        }),
      });
      await session.classicSessionStart("startup", slot("banner"));
      await session.hookRowsKept();
      expect(session.record.logs).toEqual([]);
    });

    it("gives a compaction a card, placed at once, only once a terminal drawing said fullscreen", async () => {
      const mainScreen = cardInSession();
      await mainScreen.render("any-row", "another-plugin", {
        isFullscreen: false,
      });
      const sentOnMainScreen = await mainScreen.classicSessionStart("compact", slot("banner"));
      expect(mainScreen.record.eventsSentOn[0]).toBe(sentOnMainScreen);

      const otherSurface = cardInSession();
      await otherSurface.render("any-row", "another-plugin", {
        surface: "desktop",
        isFullscreen: true,
      });
      const sentOnOtherSurface = await otherSurface.classicSessionStart("compact", slot("banner"));
      expect(otherSurface.record.eventsSentOn[0]).toBe(sentOnOtherSurface);

      // Any plugin's row drawn on the fullscreen terminal says so, the card's own included.
      const fullscreen = cardInSession();
      await fullscreen.render("any-row", "another-plugin", {
        isFullscreen: true,
      });
      await fullscreen.classicSessionStart("compact", slot("compacted banner"));
      expect(fullscreen.record.eventsSentOn[0][SESSION_START_CARD_FILE_KEY]).toBe(
        "/data/claude-mem/session-start-card/session-1.1000.json",
      );
      // No row comes after a compaction's hook rows, so the card does not wait for one.
      expect(fullscreen.record.placedRowIds).toEqual(["session-start-1000"]);
      expect(
        drawnText(
          await fullscreen.render("session-start-1000", "claude-mem", {
            isFullscreen: true,
          }),
        ),
      ).toBe("claude-memcompacted banner");
      await fullscreen.hookRowsKept();
      expect([fullscreen.record.placedRowIds, fullscreen.record.logs]).toEqual([["session-start-1000"], []]);

      // A later drawing on the main screen sends compactions back to the whole message.
      await fullscreen.render("session-start-1000", "claude-mem", {
        isFullscreen: false,
      });
      fullscreen.advanceClock(5_000);
      await fullscreen.classicSessionStart("compact", slot("banner"));
      expect(Object.keys(fullscreen.record.eventsSentOn[1]).includes(SESSION_START_CARD_FILE_KEY)).toBe(false);
    });

    it("says at once why a compaction on the fullscreen layout has no card", async () => {
      const session = cardInSession({
        placeResult: () => ({
          isPlaced: false,
          reason: "a plugin holds at most 500 placed rows",
        }),
      });
      await session.render("any-row", "another-plugin", { isFullscreen: true });
      await session.classicSessionStart("compact", slot("banner"));
      expect(session.record.logs).toEqual([`${reason}a plugin holds at most 500 placed rows`]);
    });
  });

  /**
   * A Team or Enterprise account: the organization's plugin runs first and sends
   * `classic.SessionStart` and `session.append` past the card's hooks (#6314).
   * `session.start` still arrives when the process starts.
   */

  describe("session-start card: a start whose SessionStart event never reaches the card", () => {
    const realH = (globalThis as { h?: unknown }).h;
    beforeAll(() => {
      (globalThis as { h?: unknown }).h = (
        element: string,
        props: Record<string, unknown> | null,
        ...children: unknown[]
      ): DrawnNode => ({ element, props, children });
    });
    afterAll(() => {
      (globalThis as { h?: unknown }).h = realH;
    });

    const slot = (text: string) => JSON.stringify({ text });
    const reason = "claude-mem: the session-start card is not shown: ";
    const requestFile = "/data/claude-mem/session-start-card/session-1.1000.request";

    it("hooks session.start under a matcher, beside auto-clear's hook without one", () => {
      expect(cardInSession().matchers.get("session.start")).toEqual({
        isInteractive: true,
      });
    });

    it("asks for the banner with a request file, and draws the slot the context hook names in answer", async () => {
      const session = cardInSession();
      await session.sessionStart();
      expect([...session.files]).toEqual([[requestFile, ""]]);

      await session.passTime(200);
      expect([session.record.listings, session.record.placedRowIds]).toEqual([1, []]);

      // As measured for #6314: the slot is there 0.3 s after session.start, so the second look finds it.
      await session.passTime(100);
      const slotFile = session.contextHookWritesSlot(
        slot(
          `${colors.dim}Access Claude-Mem Rules + Tools${colors.reset}\n\n  ${colors.cyan}#12${colors.reset}  newest row`,
        ),
      );
      expect(slotFile).toBe("/data/claude-mem/session-start-card/session-1.1300.json");
      await session.passTime(100);
      expect(session.record.placedRowIds).toEqual(["session-start-1300"]);
      expect(session.record.invalidations).toBe(1);

      const drawing = (await session.render("session-start-1300")) as DrawnNode;
      expect(drawnText(drawing)).toContain("Access Claude-Mem Rules + Tools");
      expect(drawnText(drawing)).toContain("newest row");

      // It stops looking once it has drawn.
      await session.passTime(SESSION_START_CARD_REQUEST_WAIT_MS);
      expect([session.record.listings, session.timerCount(), session.record.placedRowIds]).toEqual([
        2,
        0,
        ["session-start-1300"],
      ]);
      expect([session.record.logs, session.record.debugLogs]).toEqual([[], []]);
    });

    it("never draws a slot named before it asked: that banner is an earlier start's", async () => {
      const session = cardInSession();
      // A slot of this session from before the process started (the session is resumed, or the plugin reloaded).
      session.files.set(
        "/data/claude-mem/session-start-card/session-1.999.json",
        slot("the banner of an earlier start"),
      );
      session.files.set(
        "/data/claude-mem/session-start-card/session-2.1500.json",
        slot("the banner of another session"),
      );
      await session.sessionStart();
      await session.passTime(SESSION_START_CARD_REQUEST_WAIT_MS);
      expect([session.record.listings, session.record.placedRowIds, session.record.logs]).toEqual([
        SESSION_START_CARD_REQUEST_WAIT_MS / SESSION_START_CARD_REQUEST_LOOK_EVERY_MS,
        [],
        [],
      ]);
      expect(await session.render("session-start-999")).toBe("not this card");

      // With this start's slot beside the earlier one, this start's is drawn.
      const again = cardInSession();
      again.files.set("/data/claude-mem/session-start-card/session-1.999.json", slot("the banner of an earlier start"));
      await again.sessionStart();
      again.contextHookWritesSlot(slot("the banner of this start"));
      await again.passTime(200);
      expect(again.record.placedRowIds).toEqual(["session-start-1000"]);
      expect(drawnText(await again.render("session-start-1000"))).toContain("the banner of this start");
    });

    it("leaves the card to the SessionStart hook where that hook runs: one start, one card", async () => {
      // An account without the organization's plugin: both events arrive, session.start first.
      const session = cardInSession();
      await session.sessionStart();
      await session.classicSessionStart("startup", slot("banner"));
      // The slot the SessionStart hook named is one this request would take for its answer.
      expect([...session.files.keys()]).toEqual([
        requestFile,
        "/data/claude-mem/session-start-card/session-1.1000.json",
      ]);
      await session.hookRowsKept();
      expect(session.record.placedRowIds).toEqual(["session-start-1000"]);

      await session.passTime(SESSION_START_CARD_REQUEST_WAIT_MS);
      expect(session.record.placedRowIds).toEqual(["session-start-1000"]);
      expect([session.record.listings, session.timerCount()]).toEqual([0, 0]);
      expect([session.record.logs, session.record.debugLogs]).toEqual([[], []]);

      // The other order: the SessionStart hook has named the slot before session.start asks.
      const classicFirst = cardInSession();
      await classicFirst.classicSessionStart("startup", slot("banner"));
      await classicFirst.sessionStart();
      await classicFirst.hookRowsKept();
      await classicFirst.passTime(SESSION_START_CARD_REQUEST_WAIT_MS);
      expect(classicFirst.record.placedRowIds).toEqual(["session-start-1000"]);
      expect(
        [...classicFirst.files.keys()].filter((filePath) =>
          isSessionStartCardRequestFileName(filePath.split("/").at(-1)!),
        ),
      ).toEqual([]);
      expect([classicFirst.record.listings, classicFirst.timerCount()]).toEqual([0, 0]);
    });

    it("leaves the card to the SessionStart hook even when that hook names the slot while a look is under way", async () => {
      const session = cardInSession({ holdsListings: true });
      await session.sessionStart();
      await session.passTime(200);
      expect(session.record.listings).toBe(1);
      // The look is waiting for its listing when the SessionStart hook names the slot and the context hook writes it.
      await session.classicSessionStart("startup", slot("banner"));
      await session.releaseListings();
      await session.hookRowsKept();
      // One row, the SessionStart hook's own (its clock stood at 1200).
      expect(session.record.placedRowIds).toEqual(["session-start-1200"]);
      expect(session.timerCount()).toBe(0);
    });

    it("does not start a second look while one is under way", async () => {
      const session = cardInSession({ holdsListings: true });
      await session.sessionStart();
      await session.passTime(1_000);
      expect(session.record.listings).toBe(1);
      session.contextHookWritesSlot(slot("banner"));
      await session.releaseListings();
      expect(session.record.placedRowIds).toEqual(["session-start-2000"]);
    });

    it("stops looking after 8 seconds and says so once, in the debug log", async () => {
      const session = cardInSession();
      await session.sessionStart();
      await session.passTime(SESSION_START_CARD_REQUEST_WAIT_MS - SESSION_START_CARD_REQUEST_LOOK_EVERY_MS);
      expect([session.record.listings, session.timerCount(), session.record.debugLogs]).toEqual([39, 1, []]);

      await session.passTime(SESSION_START_CARD_REQUEST_LOOK_EVERY_MS);
      expect([session.record.listings, session.timerCount()]).toEqual([40, 0]);
      expect(session.record.debugLogs).toEqual([
        "claude-mem: the session-start card found no banner in the 8 s after the session started, and stopped looking",
      ]);

      // A slot that comes after the last look is not drawn, and nothing more is said.
      session.contextHookWritesSlot(slot("a late banner"));
      await session.passTime(60_000);
      expect([session.record.listings, session.record.placedRowIds, session.record.debugLogs.length]).toEqual([
        40,
        [],
        1,
      ]);
      // The transcript stays as it is: a resumed session ends here on every start.
      expect(session.record.logs).toEqual([]);
    });

    const noBannerFoundLine =
      "claude-mem: the session-start card found no banner in the 8 s after the session started, and stopped looking";

    it("stops at 8 seconds by its clock when a listing is still pending, and says so once", async () => {
      // The first listing takes 9 seconds: it is pending at every tick up to the end of the wait.
      const session = cardInSession({ listingTakesMs: 9_000 });
      await session.sessionStart();
      await session.passTime(SESSION_START_CARD_REQUEST_WAIT_MS - SESSION_START_CARD_REQUEST_LOOK_EVERY_MS);
      expect([session.record.listings, session.timerCount(), session.record.debugLogs]).toEqual([1, 1, []]);

      // The tick 8 seconds after the card asked ends the looks, with the listing still pending.
      await session.passTime(SESSION_START_CARD_REQUEST_LOOK_EVERY_MS);
      expect([session.record.listings, session.timerCount(), session.record.debugLogs]).toEqual([
        1,
        0,
        [noBannerFoundLine],
      ]);

      // The listing settles after that and shows no slot: nothing more is said, and nothing looks again.
      await session.passTime(60_000);
      expect([session.record.listings, session.timerCount(), session.record.placedRowIds]).toEqual([1, 0, []]);
      expect([session.record.debugLogs, session.record.logs]).toEqual([[noBannerFoundLine], []]);
    });

    it("still places the card when the listing that was pending at 8 seconds shows the slot", async () => {
      const session = cardInSession({ listingTakesMs: 9_000 });
      await session.sessionStart();
      await session.passTime(300);
      // The context hook answered the request in time, and sent its one-line message.
      session.contextHookWritesSlot(slot("banner"));
      await session.passTime(SESSION_START_CARD_REQUEST_WAIT_MS - 300);
      expect([session.timerCount(), session.record.placedRowIds, session.record.debugLogs]).toEqual([
        0,
        [],
        [noBannerFoundLine],
      ]);

      // The pending listing is the last look: the banner is not lost with it.
      await session.passTime(2_000);
      expect(session.record.placedRowIds).toEqual(["session-start-1300"]);
      expect([session.record.listings, session.record.debugLogs, session.record.logs]).toEqual([
        1,
        [noBannerFoundLine],
        [],
      ]);
    });

    it("stops at 8 seconds by its clock when a listing never settles, and says so once", async () => {
      const session = cardInSession({ holdsListings: true });
      await session.sessionStart();
      await session.passTime(SESSION_START_CARD_REQUEST_WAIT_MS - SESSION_START_CARD_REQUEST_LOOK_EVERY_MS);
      expect([session.record.listings, session.timerCount(), session.record.debugLogs]).toEqual([1, 1, []]);

      await session.passTime(SESSION_START_CARD_REQUEST_LOOK_EVERY_MS);
      expect([session.record.listings, session.timerCount(), session.record.debugLogs]).toEqual([
        1,
        0,
        [noBannerFoundLine],
      ]);

      // No tick comes for the rest of the session.
      await session.passTime(3_600_000);
      expect([session.record.listings, session.timerCount(), session.record.placedRowIds]).toEqual([1, 0, []]);
      expect([session.record.debugLogs, session.record.logs]).toEqual([[noBannerFoundLine], []]);
    });

    it("stops by its clock when every listing takes longer than the time between two looks", async () => {
      // A listing of 500 ms keeps two ticks of three from looking: 40 such listings would take 24 seconds.
      const session = cardInSession({ listingTakesMs: 500 });
      await session.sessionStart();
      await session.passTime(SESSION_START_CARD_REQUEST_WAIT_MS - SESSION_START_CARD_REQUEST_LOOK_EVERY_MS);
      expect([session.record.listings, session.timerCount(), session.record.debugLogs]).toEqual([13, 1, []]);

      // No listing is pending at the tick 8 seconds after the card asked, so the card looks once more there.
      await session.passTime(SESSION_START_CARD_REQUEST_LOOK_EVERY_MS);
      expect([session.record.listings, session.record.debugLogs]).toEqual([14, []]);
      // That last look is pending at the next tick, which ends the looks.
      await session.passTime(SESSION_START_CARD_REQUEST_LOOK_EVERY_MS);
      expect([session.record.listings, session.timerCount(), session.record.debugLogs]).toEqual([
        14,
        0,
        [noBannerFoundLine],
      ]);

      await session.passTime(60_000);
      expect([
        session.record.listings,
        session.record.placedRowIds,
        session.record.debugLogs,
        session.record.logs,
      ]).toEqual([14, [], [noBannerFoundLine], []]);
    });

    it("makes its last look 8 seconds after it asked, so a slot the context hook wrote one look before is drawn", async () => {
      const session = cardInSession();
      await session.sessionStart();
      // The latest answer the context hook gives: 7.8 seconds after the card asked (isSessionStartCardRequestStanding).
      await session.passTime(SESSION_START_CARD_REQUEST_WAIT_MS - SESSION_START_CARD_REQUEST_LOOK_EVERY_MS);
      expect(isSessionStartCardRequestStanding(1_000, 8_800)).toBe(true);
      session.contextHookWritesSlot(slot("banner"));
      await session.passTime(SESSION_START_CARD_REQUEST_LOOK_EVERY_MS);
      expect([session.record.listings, session.record.placedRowIds, session.timerCount()]).toEqual([
        40,
        ["session-start-8800"],
        0,
      ]);

      await session.passTime(60_000);
      expect([session.record.debugLogs, session.record.logs]).toEqual([[], []]);
    });

    it("says nothing about the wait, and does not look again, once a card is placed while a tick was reading the clock", async () => {
      const session = cardInSession({ listingTakesMs: 300 });
      await session.sessionStart();
      // The first tick's listing is under way, and settles at 1500.
      await session.passTime(SESSION_START_CARD_REQUEST_LOOK_EVERY_MS);
      // The second tick is still reading the clock when that listing shows the slot.
      session.holdClockReadings();
      await session.passTime(SESSION_START_CARD_REQUEST_LOOK_EVERY_MS);
      session.contextHookWritesSlot(slot("banner"));
      await session.passTime(SESSION_START_CARD_REQUEST_LOOK_EVERY_MS);
      expect([session.record.listings, session.record.placedRowIds, session.timerCount()]).toEqual([
        1,
        ["session-start-1400"],
        0,
      ]);

      // The clock answers the second tick 9 seconds after the card asked: the looks have stopped, so it does nothing.
      await session.passTime(SESSION_START_CARD_REQUEST_WAIT_MS);
      await session.releaseClockReadings();
      await session.passTime(60_000);
      expect([session.record.listings, session.record.placedRowIds]).toEqual([1, ["session-start-1400"]]);
      expect([session.record.debugLogs, session.record.logs]).toEqual([[], []]);
    });

    it("asks for nothing where the card cannot draw", async () => {
      // The control: a terminal session on a Claude Code with every call the card makes asks.
      const asking = cardInSession();
      await asking.sessionStart();
      expect([[...asking.files.keys()], asking.timerCount()]).toEqual([[requestFile], 1]);

      const quiet: Array<[string, ReturnType<typeof cardInSession>]> = [
        ["a -p run", cardInSession({ entrypoint: "sdk-cli" })],
        ["the Desktop app", cardInSession({ entrypoint: "claude-desktop" })],
        ["a Claude Code older than the card needs", cardInSession({ version: { version: "2.1.325" } })],
        ["a session id that cannot name a file", cardInSession({ sessionId: "../../not-a-session" })],
        ["no plugin data folder", cardInSession({ pluginDataDirectory: undefined })],
      ];
      for (const [name, session] of quiet) {
        await session.sessionStart();
        await session.passTime(SESSION_START_CARD_REQUEST_WAIT_MS);
        expect([name, [...session.files], session.timerCount(), session.record.listings]).toEqual([name, [], 0, 0]);
        expect([name, session.record.logs, session.record.debugLogs]).toEqual([name, [], []]);
      }
      // An older Claude Code is never asked for a call it lacks.
      expect([quiet[2][1].record.hookEnvCalls, quiet[2][1].record.sessionIdCalls]).toEqual([0, 0]);
    });

    it("says why in the debug log when it cannot ask, and lets the session start", async () => {
      const failures: Array<[string, ReturnType<typeof cardInSession>, string]> = [
        [
          "the version call fails",
          cardInSession({ version: "throws" }),
          `${reason}$.session.version is not a function`,
        ],
        [
          "the hook-environment call fails",
          cardInSession({ hookEnv: "throws" }),
          `${reason}EACCES: could not make the plugin data folder`,
        ],
        [
          "the request cannot be written",
          cardInSession({ writeFails: true }),
          `${reason}EACCES: could not write the request`,
        ],
      ];
      for (const [name, session, line] of failures) {
        // sessionStart() checks that the event went on and its result came back.
        await session.sessionStart();
        expect([name, [...session.files], session.timerCount()]).toEqual([name, [], 0]);
        // The SessionStart hook reports the same failure in the transcript where it runs: one line there, not two.
        expect([name, session.record.logs, session.record.debugLogs]).toEqual([name, [], [line]]);
      }
    });

    it("says so, once, when the slot it found cannot be shown, and stops looking", async () => {
      const noBanner = cardInSession();
      await noBanner.sessionStart();
      const slotFile = noBanner.contextHookWritesSlot("not a slot");
      await noBanner.passTime(SESSION_START_CARD_REQUEST_WAIT_MS);
      expect([noBanner.record.placedRowIds, noBanner.record.logs, noBanner.timerCount()]).toEqual([
        [],
        [`${reason}${slotFile} holds no banner`],
        0,
      ]);
      expect(noBanner.record.listings).toBe(1);

      const notPlaced = cardInSession({
        placeResult: () => ({
          isPlaced: false,
          reason: "no conversation to place a row in",
        }),
      });
      await notPlaced.sessionStart();
      notPlaced.contextHookWritesSlot(slot("banner"));
      await notPlaced.passTime(SESSION_START_CARD_REQUEST_WAIT_MS);
      expect([notPlaced.record.logs, notPlaced.timerCount(), notPlaced.record.invalidations]).toEqual([
        [`${reason}no conversation to place a row in`],
        0,
        0,
      ]);
      // The card that was not placed is not drawn.
      expect(await notPlaced.render("session-start-1000")).toBe("not this card");
    });
  });
});
