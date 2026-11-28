// Merged from 6 test files (claude-code-last-assistant-message.test.ts, claude-code-persisted-output.test.ts, claude-code-session-start.test.ts, claude-code-subagent.test.ts, claude-code-tool-failure.test.ts, raw.test.ts); each keeps its own describe block.
import { HOOKS } from "#/hooks.ts";
import { describe, it, expect, afterEach, beforeEach, afterAll, test } from "bun:test";
import { claudeCodeAdapter } from "#/cli/adapters/claude-code.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildObservationPrompt } from "#/sdk/prompts.js";
import { SESSION_START_CARD_FILE_KEY } from "#/shared/session-start-card-slot.js";
import { AdapterRejectedInput } from "#/cli/adapters/errors.js";
import { rawAdapter } from "#/cli/adapters/raw.js";

describe("claude-code-last-assistant-message.test.ts", () => {
  describe("claudeCodeAdapter.normalizeInput — last_assistant_message (#5445)", () => {
    const base = { session_id: "s1", cwd: "/tmp" };

    it("maps the field so the summarize handler can skip the transcript read", () => {
      expect(
        claudeCodeAdapter.normalizeInput({
          ...base,
          last_assistant_message: "Done.",
        }).lastAssistantMessage,
      ).toBe("Done.");
    });

    it("drops the empty string (a session ending mid-tool-call) so the handler falls back to the transcript", () => {
      expect(
        claudeCodeAdapter.normalizeInput({ ...base, last_assistant_message: "" }).lastAssistantMessage,
      ).toBeUndefined();
    });

    it("drops missing and non-string values", () => {
      expect(claudeCodeAdapter.normalizeInput(base).lastAssistantMessage).toBeUndefined();
      expect(
        claudeCodeAdapter.normalizeInput({ ...base, last_assistant_message: 42 }).lastAssistantMessage,
      ).toBeUndefined();
    });
  });
});

describe("claude-code-persisted-output.test.ts", () => {
  // Claude Code cuts a Bash result over `bashOutputMaxChars` (30,000 by default),

  // writes the whole output under <config>/projects/<project>/<session>/tool-results/,

  // and sends the cut stdout with persistedOutputPath and persistedOutputSize (#6282).

  const HARNESS_CAP = 30_000;

  const FINAL_LINE = "Tests: 3 failed, 412 passed";

  const fullOutput = `${"x".repeat(50_000)}\n${FINAL_LINE}\n`;

  let configDir: string;

  let savedConfigDir: string | undefined;

  beforeEach(() => {
    savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    configDir = mkdtempSync(join(tmpdir(), "claude-mem-persisted-output-"));
    process.env.CLAUDE_CONFIG_DIR = configDir;
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    rmSync(configDir, { recursive: true, force: true });
  });

  function writeOutput(dir: string): string {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "b3utdentl.txt");
    writeFileSync(file, fullOutput);
    return file;
  }

  function postToolUse(persistedOutputPath: string) {
    return {
      session_id: "s1",
      cwd: "/tmp",
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      tool_response: {
        stdout: fullOutput.slice(0, HARNESS_CAP),
        stderr: "",
        interrupted: false,
        isImage: false,
        persistedOutputPath,
        persistedOutputSize: fullOutput.length,
      },
    };
  }

  describe("claudeCodeAdapter.normalizeInput — persistedOutputPath", () => {
    it("ends stdout with the end of the persisted file and marks the cut", () => {
      const file = writeOutput(join(configDir, "projects", "-tmp", "s1", "tool-results"));
      const stdout = (
        claudeCodeAdapter.normalizeInput(postToolUse(file)).toolResponse as {
          stdout: string;
        }
      ).stdout;

      expect(stdout.endsWith(`${FINAL_LINE}\n`)).toBe(true);
      const note = stdout.match(/^<harness-cut [^>]*\/>\n/)![0];
      expect(note).toContain(`original_size_bytes="${fullOutput.length}"`);
      expect(stdout.slice(note.length).startsWith("x".repeat(1_000))).toBe(true);
      const marker = stdout.match(/\n\.\.\. <elided [^>]*reason="harness-cut" \/> \.\.\.\n/)![0];
      expect(stdout.length).toBe(HARNESS_CAP + note.length + marker.length);
      const elided = Number(marker.match(/bytes="(\d+)"/)![1]);
      expect(note).toContain(`elided_bytes="${elided}"`);
      expect(stdout.length - note.length - marker.length + elided).toBe(fullOutput.length);
    });

    it("puts the final line of the real output into the observer prompt", () => {
      const file = writeOutput(join(configDir, "projects", "-tmp", "s1", "tool-results"));
      const input = claudeCodeAdapter.normalizeInput(postToolUse(file));
      const prompt = buildObservationPrompt({
        id: 1,
        tool_name: "Bash",
        tool_input: JSON.stringify(input.toolInput),
        tool_output: JSON.stringify(input.toolResponse),
        created_at_epoch: Date.now(),
      });

      expect(prompt).toContain(FINAL_LINE);
      // The prompt drops the middle of the field, where the cut point is; the note on the cut survives at its head.
      expect(prompt).toContain(`original_size_bytes=\\"${fullOutput.length}\\"`);
      expect(prompt).toContain("<harness-cut ");
    });

    it("ignores a path outside Claude Code tool-results", () => {
      const file = writeOutput(join(configDir, "elsewhere", "tool-results"));
      const payload = postToolUse(file);
      expect(claudeCodeAdapter.normalizeInput(payload).toolResponse).toEqual(payload.tool_response);
    });

    it("keeps the cut stdout when the file is missing", () => {
      mkdirSync(join(configDir, "projects"), { recursive: true });
      const payload = postToolUse(join(configDir, "projects", "-tmp", "s1", "tool-results", "gone.txt"));
      expect(claudeCodeAdapter.normalizeInput(payload).toolResponse).toEqual(payload.tool_response);
    });
  });
});

describe("claude-code-session-start.test.ts", () => {
  const baseInput = {
    hook_event_name: "SessionStart",
    session_id: "session-start-source",
    cwd: process.cwd(),
  };

  describe("Claude Code SessionStart source", () => {
    for (const source of ["startup", "resume", "clear", "compact"]) {
      it(`preserves ${source} when normalizing the hook input`, () => {
        expect(claudeCodeAdapter.normalizeInput({ ...baseInput, source }).sessionSource).toBe(source);
      });
    }

    it("drops missing, unknown, and non-string sources", () => {
      for (const source of [undefined, null, "", "archive", 42, { source: "resume" }]) {
        expect(claudeCodeAdapter.normalizeInput({ ...baseInput, source }).sessionSource).toBeUndefined();
      }
    });
  });

  describe("Claude Code SessionStart card file", () => {
    it("carries the file the session-start card named, under the key the card uses", () => {
      const slotFile =
        "/home/ada/.claude/plugins/data/claude-mem/session-start-card/session-start-source.1794888786050.json";
      expect(
        claudeCodeAdapter.normalizeInput({
          ...baseInput,
          source: "startup",
          [SESSION_START_CARD_FILE_KEY]: slotFile,
        }).sessionStartCardFile,
      ).toBe(slotFile);
    });

    it("has none when Claude Code sent no such key, or not a filled string", () => {
      expect(
        claudeCodeAdapter.normalizeInput({ ...baseInput, source: "startup" }).sessionStartCardFile,
      ).toBeUndefined();
      for (const value of [null, "", 42, true, ["/a.json"], { path: "/a.json" }]) {
        expect(
          claudeCodeAdapter.normalizeInput({
            ...baseInput,
            source: "startup",
            [SESSION_START_CARD_FILE_KEY]: value,
          }).sessionStartCardFile,
        ).toBeUndefined();
      }
    });
  });

  interface SessionStartGroup {
    matcher?: string;
    hooks: Array<{ command: string; args?: string[] }>;
  }

  // the hook table packages/plugin generates hooks.json from; each entry runs `claude-mem <args>` (src/main.ts)
  const hooks: { SessionStart: SessionStartGroup[] } = {
    SessionStart: HOOKS.SessionStart!.map((h) => ({
      matcher: h.matcher,
      hooks: [{ command: "claude-mem", args: h.args }],
    })),
  };

  function commandsForSource(source: string): string[] {
    return hooks.SessionStart.filter((group) => !group.matcher || new RegExp(group.matcher).test(source)).flatMap(
      (group) => group.hooks.map((hook) => [hook.command, ...(hook.args ?? [])].join(" ")),
    );
  }

  describe("Claude Code SessionStart hook matchers", () => {
    it("starts the worker on resume without running timeline injection", () => {
      const commands = commandsForSource("resume");
      expect(commands.filter((command) => command === "claude-mem start")).toHaveLength(1);
      expect(commands.filter((command) => command === "claude-mem hook claude-code context")).toHaveLength(0);
    });

    for (const source of ["startup", "clear", "compact"]) {
      it(`keeps timeline injection and worker startup on ${source}`, () => {
        const commands = commandsForSource(source);
        expect(commands.filter((command) => command === "claude-mem start")).toHaveLength(1);
        expect(commands.filter((command) => command === "claude-mem hook claude-code context")).toHaveLength(1);
      });
    }
  });
});

describe("claude-code-subagent.test.ts", () => {
  const CLAUDE_PROJECT_DIR_ENV = "CLAUDE_PROJECT_DIR";

  const SDK_TEMP_CWD = "/tmp/sdk-subagent";

  const DECLARED_PROJECT_DIR = "/tmp/declared-project";

  const NON_STRING_CWD = 42;

  const WHITESPACE_CWD = "   ";

  const savedClaudeProjectDir = process.env[CLAUDE_PROJECT_DIR_ENV];

  beforeEach(() => {
    delete process.env[CLAUDE_PROJECT_DIR_ENV];
  });

  afterAll(() => {
    if (savedClaudeProjectDir !== undefined) {
      process.env[CLAUDE_PROJECT_DIR_ENV] = savedClaudeProjectDir;
    } else {
      delete process.env[CLAUDE_PROJECT_DIR_ENV];
    }
  });

  describe("claudeCodeAdapter.normalizeInput — subagent fields", () => {
    it("anchors an SDK subagent cwd to CLAUDE_PROJECT_DIR", () => {
      process.env[CLAUDE_PROJECT_DIR_ENV] = DECLARED_PROJECT_DIR;

      const normalized = claudeCodeAdapter.normalizeInput({
        session_id: "sdk-session",
        cwd: SDK_TEMP_CWD,
        agent_id: "sdk-agent",
      });

      expect(normalized.cwd).toBe(DECLARED_PROJECT_DIR);
    });

    it("rejects a non-string cwd with the adapter error contract", () => {
      expect(() => claudeCodeAdapter.normalizeInput({ cwd: NON_STRING_CWD })).toThrow(AdapterRejectedInput);
    });

    it("rejects a whitespace-only cwd once the anchor resolves to nothing", () => {
      // No CLAUDE_PROJECT_DIR, so resolveHookProjectPath() returns null for a
      // blank cwd and the post-resolution isValidCwd guard rejects it.
      expect(() => claudeCodeAdapter.normalizeInput({ cwd: WHITESPACE_CWD })).toThrow(AdapterRejectedInput);
    });

    it.each([
      [undefined, undefined],
      [42, undefined],
      [{}, undefined],
      [{ kind: "Explore" }, undefined],
      ["", undefined],
      ["a".repeat(129), undefined],
      ["a".repeat(128), "a".repeat(128)],
      ["agent-only", "agent-only"],
    ])("normalizes both agent fields from %p", (value, expected) => {
      const normalized = claudeCodeAdapter.normalizeInput({
        session_id: "s1",
        cwd: process.cwd(),
        agent_id: value,
        agent_type: value,
      });
      expect(normalized.agentId).toBe(expected);
      expect(normalized.agentType).toBe(expected);
    });

    it("extracts agentId alone even when agent_type is missing", () => {
      const normalized = claudeCodeAdapter.normalizeInput({
        session_id: "s1",
        cwd: "/tmp",
        agent_id: "agent-only",
      });

      expect(normalized.agentId).toBe("agent-only");
      expect(normalized.agentType).toBeUndefined();
    });

    it("handles null/undefined raw input gracefully (SessionStart hook)", () => {
      const normalizedNull = claudeCodeAdapter.normalizeInput(null);
      const normalizedUndef = claudeCodeAdapter.normalizeInput(undefined);

      expect(normalizedNull.agentId).toBeUndefined();
      expect(normalizedNull.agentType).toBeUndefined();
      expect(normalizedUndef.agentId).toBeUndefined();
      expect(normalizedUndef.agentType).toBeUndefined();
    });
  });
});

describe("claude-code-tool-failure.test.ts", () => {
  // Shape captured from Claude Code 2.1.287 for `ls ./does-not-exist`.

  const postToolUseFailurePayload = {
    session_id: "s1",
    cwd: "/tmp",
    hook_event_name: "PostToolUseFailure",
    tool_name: "Bash",
    tool_input: {
      command: "ls ./does-not-exist",
      description: "List nonexistent directory",
    },
    tool_use_id: "toolu_01TW23kr6AgmuFcagxiwvpC7",
    error: "Exit code 1\nls: ./does-not-exist: No such file or directory",
    is_interrupt: false,
    duration_ms: 2146,
  };

  describe("claudeCodeAdapter.normalizeInput — PostToolUseFailure", () => {
    it("records the error of a failed call as its tool response", () => {
      const input = claudeCodeAdapter.normalizeInput(postToolUseFailurePayload);

      expect(input.toolName).toBe("Bash");
      expect(input.toolInput).toEqual(postToolUseFailurePayload.tool_input);
      expect(input.toolUseId).toBe("toolu_01TW23kr6AgmuFcagxiwvpC7");
      expect(input.toolResponse).toEqual({
        is_error: true,
        error: "Exit code 1\nls: ./does-not-exist: No such file or directory",
        is_interrupt: false,
      });
    });

    it("keeps that the user interrupted the call, which the error text does not say", () => {
      const input = claudeCodeAdapter.normalizeInput({
        ...postToolUseFailurePayload,
        error: "Command failed",
        is_interrupt: true,
      });

      expect(input.toolResponse).toEqual({
        is_error: true,
        error: "Command failed",
        is_interrupt: true,
      });
    });

    it("keeps the interrupt of a failure that carries no error text", () => {
      const { error: _omittedError, ...withoutError } = postToolUseFailurePayload;
      const toolResponse = claudeCodeAdapter.normalizeInput({
        ...withoutError,
        is_interrupt: true,
      }).toolResponse as Record<string, unknown>;

      expect(toolResponse.is_interrupt).toBe(true);
      expect(toolResponse.error).toBeUndefined();
    });

    it("leaves a successful call's tool_response as it is", () => {
      const toolResponse = {
        stdout: "README.md\n",
        stderr: "",
        interrupted: false,
      };
      const input = claudeCodeAdapter.normalizeInput({
        session_id: "s1",
        cwd: "/tmp",
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command: "ls" },
        tool_response: toolResponse,
      });

      expect(input.toolResponse).toEqual(toolResponse);
    });

    it("has no tool response for an event that carries neither field", () => {
      expect(claudeCodeAdapter.normalizeInput({ session_id: "s1", cwd: "/tmp" }).toolResponse).toBeUndefined();
    });

    it("reads `error` as a failed call only on PostToolUseFailure", () => {
      const input = claudeCodeAdapter.normalizeInput({
        session_id: "s1",
        cwd: "/tmp",
        hook_event_name: "Stop",
        error: "unrelated",
      });

      expect(input.toolResponse).toBeUndefined();
    });
  });
});

describe("raw.test.ts", () => {
  describe("rawAdapter.normalizeInput", () => {
    // Hosts without a dedicated adapter (e.g. Devin CLI) send the final reply on
    // Stop with no transcript_path; without this mapping summarize skips (#4976).
    test("maps last_assistant_message from a Stop payload without a transcript", () => {
      const input = rawAdapter.normalizeInput({
        session_id: "devin-session",
        cwd: process.cwd(),
        stop_hook_active: false,
        last_assistant_message: "Done: fixed the failing test.",
      });
      expect(input.transcriptPath).toBeUndefined();
      expect(input.lastAssistantMessage).toBe("Done: fixed the failing test.");
    });

    test("accepts camelCase lastAssistantMessage", () => {
      const input = rawAdapter.normalizeInput({
        sessionId: "raw-session",
        cwd: process.cwd(),
        lastAssistantMessage: "All set.",
      });
      expect(input.lastAssistantMessage).toBe("All set.");
    });
  });
});
