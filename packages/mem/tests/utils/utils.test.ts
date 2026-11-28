// Merged from 16 test files (claude-md-partial-cleanup.test.ts, logger-format-context.test.ts, logger-format-tool.test.ts, logger-initialization-recovery.test.ts, logger-log-injection.test.ts, logger-null-observation.test.ts, logger-slow-fs.test.ts, project-environments.test.ts, project-filter.test.ts, project-name-environments.test.ts, redaction-coverage.test.ts, redaction.test.ts, skill-docs-placement.test.ts, tag-stripping-quadratic.test.ts, tag-stripping.test.ts, worktree-bare-repo.test.ts); each keeps its own describe block.
import { expect, it, spyOn, describe, afterAll, beforeAll, afterEach, beforeEach, setSystemTime, mock } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  realpathSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { cleanClaudeMd } from "../../src/cli/claude-md-commands.js";
import { logger, LogLevel } from "../../src/utils/logger.js";
import { paths } from "../../src/shared/paths.js";
import { spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runWithSlowFs } from "../helpers/slow-fs.js";
import { matchProjectEnvironment, parseProjectEnvironments } from "../../src/utils/project-environments.js";
import { isProjectExcluded, matchesAnyGlob } from "../../src/utils/project-filter.js";
import { getProjectContext, getProjectName, getPathModeProjectContext } from "../../src/utils/project-name.js";
import {
  _resetRedactionConfigCache,
  getRedactionConfig,
  redactForLog,
  redactJsonStrings,
  redactSensitive,
  loadRedactionConfig,
  hasRedactionMarker,
  OVERSIZE_MARKER,
} from "../../src/utils/redaction.js";
import { SettingsDefaultsManager } from "../../src/shared/SettingsDefaultsManager.js";
import { summarizeRequestBody } from "../../src/services/worker/http/middleware.js";
import { observationHandler } from "../../src/cli/handlers/observation.js";
import { createHash } from "node:crypto";
import {
  stripMemoryTagsFromJsonStrings,
  stripSystemReminderBlocks,
  stripMemoryTags,
  isInternalProtocolPayload,
} from "../../src/utils/tag-stripping.js";
import { detectWorktree } from "../../src/utils/worktree.js";

describe("claude-md-partial-cleanup.test.ts", () => {
  it("reports partial cleanup failure while processing the remaining files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cmem-clean-status-"));
    const previousCwd = process.cwd();
    const removed = join(dir, "left", "CLAUDE.md");
    const remaining = join(dir, "right", "CLAUDE.md");
    for (const side of ["left", "right"]) {
      mkdirSync(join(dir, side));
      writeFileSync(join(dir, side, "CLAUDE.md"), "<claude-mem-context>\nbody\n</claude-mem-context>\n");
    }
    const log = spyOn(logger, "info").mockImplementation((_category, message) => {
      // Reproduce a file disappearing between discovery and the cleanup pass.
      if (message.startsWith("Found 2 CLAUDE.md")) unlinkSync(removed);
    });
    try {
      process.chdir(dir);
      expect(await cleanClaudeMd(false)).toBe(1);
      expect(existsSync(remaining)).toBe(false);
    } finally {
      process.chdir(previousCwd);
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("logger-format-context.test.ts", () => {
  /**
   * Drives the real logger.info() and reads back the line it wrote to today's
   * log file under CLAUDE_MEM_DATA_DIR (pinned to a safe temp dir by
   * tests/preload.ts), matching the convention used by other tests that
   * exercise process-wide singletons via their real file output rather than a
   * hand-copied replica of private formatting logic.
   */

  function lastLoggedLineFor(marker: string): string {
    const date = new Date().toISOString().split("T")[0];
    const logPath = `${paths.logsDir()}/claude-mem-${date}.log`;
    const content = readFileSync(logPath, "utf8");
    const lines = content.split("\n").filter((line) => line.includes(marker));
    return lines[lines.length - 1];
  }

  describe("logger context formatting", () => {
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    const when = new Date(0);

    it.each<[string, Record<string, unknown>, string]>([
      [
        "object",
        { synced: { observationDocs: 3, summaryDocs: 1, promptDocs: 2 } },
        '{synced={"observationDocs":3,"summaryDocs":1,"promptDocs":2}}',
      ],
      ["number array", { items: [1, 2, 3] }, "{items=[1,2,3]}"],
      ["string array", { args: ["--version", "--foo"] }, '{args=["--version","--foo"]}'],
      ["object array", { records: [{ a: 1 }, { b: 2 }] }, '{records=[{"a":1},{"b":2}]}'],
      ["empty array", { items: [] }, "{items=[]}"],
      ["circular array", { items: [circular] }, '{items=[{"a":1,"self":"[Circular]"}]}'],
      ["string", { project: "my-project" }, "{project=my-project}"],
      ["number", { count: 42 }, "{count=42}"],
      ["boolean", { enabled: true }, "{enabled=true}"],
      ["null", { value: null }, "{value=null}"],
      ["undefined", { value: undefined }, "{value=undefined}"],
      ["Error", { err: new Error("boom") }, "{err=Error: boom}"],
      ["Date", { when }, `{when=${when}}`],
      ["circular object", { circular }, '{circular={"a":1,"self":"[Circular]"}}'],
      ["BigInt", { withBigInt: { n: BigInt(5) } }, '{withBigInt={"n":"5n"}}'],
    ])("renders %s context", (name, context, expected) => {
      const marker = `ctx-table-${name}`;
      expect(() => logger.info("SYSTEM", marker, context)).not.toThrow();
      const line = lastLoggedLineFor(marker);
      expect(line).toContain(expected);
      expect(line).not.toContain("[object Object]");
      expect(line.split("\n").length).toBe(1);
    });

    it("should render each Keychain command diagnostic in a warning line", () => {
      const marker = "oauth-keychain-diagnostic-1";
      logger.warn("OAUTH", marker, {
        service: "Claude Code-credentials",
        account: "kirat",
        exitCode: 36,
        errorCode: null,
        signal: "SIGTERM",
        stderr: "User interaction is not allowed.",
      });
      const line = lastLoggedLineFor(marker);
      expect(line).toContain(
        "{service=Claude Code-credentials, account=kirat, exitCode=36, errorCode=null, signal=SIGTERM, stderr=User interaction is not allowed.}",
      );
      expect(line).not.toContain("keys:");
    });

    it("should render both Keychain attempts in a warning line", () => {
      const marker = "oauth-keychain-diagnostic-2";
      logger.warn("OAUTH", marker, {
        service: "Claude Code-credentials",
        account: "kirat",
        exitCode: 36,
        errorCode: null,
        signal: null,
        stderr: "User interaction is not allowed.",
        searchListExitCode: 44,
        searchListErrorCode: null,
        searchListSignal: null,
        searchListStderr: "The specified item could not be found in the keychain.",
      });
      const line = lastLoggedLineFor(marker);
      expect(line).toContain("exitCode=36");
      expect(line).toContain("stderr=User interaction is not allowed.");
      expect(line).toContain("searchListExitCode=44");
      expect(line).toContain("searchListStderr=The specified item could not be found in the keychain.");
      expect(line).not.toContain("keys:");
    });
  });
});

describe("logger-format-tool.test.ts", () => {
  const formatTool = (toolName: string, toolInput?: any): string => logger.formatTool(toolName, toolInput);

  describe("logger.formatTool()", () => {
    it.each<[string, string, unknown, string]>([
      ["should parse JSON string and extract command for Bash", "Bash", '{"command": "ls -la"}', "Bash(ls -la)"],
      [
        "should parse JSON string and extract file_path",
        "Read",
        '{"file_path": "/path/to/file.ts"}',
        "Read(/path/to/file.ts)",
      ],
      ["should parse JSON string and extract pattern for Glob", "Glob", '{"pattern": "**/*.ts"}', "Glob(**/*.ts)"],
      [
        "should parse JSON string and extract pattern for Grep",
        "Grep",
        '{"pattern": "TODO|FIXME"}',
        "Grep(TODO|FIXME)",
      ],
      ["should handle raw command string without crashing", "Bash", "raw command string", "Bash"],
      ["should handle malformed JSON gracefully", "Read", "{file_path: broken}", "Read"],
      ["should handle partial JSON gracefully", "Write", '{"file_path":', "Write"],
      ["should handle empty string input", "Bash", "", "Bash"],
      ["should handle string with special characters", "Bash", 'echo "hello world" && ls', "Bash"],
      ["should handle numeric string input", "Task", "12345", "Task"],
      ["should extract command from Bash object input", "Bash", { command: "echo hello" }, "Bash(echo hello)"],
      [
        "should extract file_path from Read object input",
        "Read",
        { file_path: "/src/index.ts" },
        "Read(/src/index.ts)",
      ],
      [
        "should extract file_path from Write object input",
        "Write",
        { file_path: "/output/result.json", content: "data" },
        "Write(/output/result.json)",
      ],
      [
        "should extract file_path from Edit object input",
        "Edit",
        { file_path: "/src/utils.ts", old_string: "foo", new_string: "bar" },
        "Edit(/src/utils.ts)",
      ],
      [
        "should extract pattern from Glob object input",
        "Glob",
        { pattern: "src/**/*.test.ts" },
        "Glob(src/**/*.test.ts)",
      ],
      [
        "should extract pattern from Grep object input",
        "Grep",
        { pattern: "function\\s+\\w+", path: "/src" },
        "Grep(function\\s+\\w+)",
      ],
      [
        "should extract notebook_path from NotebookEdit object input",
        "NotebookEdit",
        { notebook_path: "/notebooks/analysis.ipynb" },
        "NotebookEdit(/notebooks/analysis.ipynb)",
      ],
      ["should return just tool name when toolInput is undefined", "Bash", undefined, "Bash"],
      ["should return just tool name when toolInput is null", "Bash", null, "Bash"],
      ["should return just tool name when toolInput is undefined explicitly", "Bash", undefined, "Bash"],
      ["should return just tool name when toolInput is empty object", "Bash", {}, "Bash"],
      ["should return just tool name when toolInput is 0", "Task", 0, "Task"],
      ["should return just tool name when toolInput is false", "Task", false, "Task"],
      ["should extract command from object", "Bash", { command: "npm install" }, "Bash(npm install)"],
      ["should extract command from JSON string", "Bash", '{"command":"git status"}', "Bash(git status)"],
      ["should return just Bash when command is missing", "Bash", { description: "some action" }, "Bash"],
      ["should extract file_path", "Read", { file_path: "/Users/test/file.ts" }, "Read(/Users/test/file.ts)"],
      [
        "should extract file_path",
        "Write",
        { file_path: "/tmp/output.txt", content: "hello" },
        "Write(/tmp/output.txt)",
      ],
      [
        "should extract file_path",
        "Edit",
        { file_path: "/src/main.ts", old_string: "a", new_string: "b" },
        "Edit(/src/main.ts)",
      ],
      ["should extract pattern", "Grep", { pattern: "import.*from" }, "Grep(import.*from)"],
      [
        "should prioritize pattern over other fields",
        "Grep",
        { pattern: "search", path: "/src", type: "ts" },
        "Grep(search)",
      ],
      ["should extract pattern", "Glob", { pattern: "**/*.md" }, "Glob(**/*.md)"],
      ["should extract subagent_type when present", "Task", { subagent_type: "code_review" }, "Task(code_review)"],
      [
        "should extract description when subagent_type is missing",
        "Task",
        { description: "Analyze the codebase structure" },
        "Task(Analyze the codebase structure)",
      ],
      [
        "should prefer subagent_type over description",
        "Task",
        { subagent_type: "research", description: "Find docs" },
        "Task(research)",
      ],
      ["should return just Task when neither field is present", "Task", { timeout: 5000 }, "Task"],
      ["should extract url", "WebFetch", { url: "https://example.com/api" }, "WebFetch(https://example.com/api)"],
      [
        "should extract query",
        "WebSearch",
        { query: "typescript best practices" },
        "WebSearch(typescript best practices)",
      ],
      ["should extract skill name", "Skill", { skill: "commit" }, "Skill(commit)"],
      ["should return just Skill when skill is missing", "Skill", { args: "--help" }, "Skill"],
      [
        "should extract operation",
        "LSP",
        { operation: "goToDefinition", filePath: "/src/main.ts" },
        "LSP(goToDefinition)",
      ],
      ["should return just LSP when operation is missing", "LSP", { filePath: "/src/main.ts", line: 10 }, "LSP"],
      [
        "should extract notebook_path",
        "NotebookEdit",
        { notebook_path: "/docs/demo.ipynb", cell_number: 3 },
        "NotebookEdit(/docs/demo.ipynb)",
      ],
      [
        "should return just tool name for unknown tools with unrecognized fields",
        "CustomTool",
        { foo: "bar", baz: 123 },
        "CustomTool",
      ],
      [
        "should extract url from unknown tools if present",
        "CustomFetch",
        { url: "https://api.custom.com" },
        "CustomFetch(https://api.custom.com)",
      ],
      [
        "should extract query from unknown tools if present",
        "CustomSearch",
        { query: "find something" },
        "CustomSearch(find something)",
      ],
      [
        "should extract file_path from unknown tools if present",
        "CustomFileTool",
        { file_path: "/some/path.txt" },
        "CustomFileTool(/some/path.txt)",
      ],
      [
        "should handle JSON string with nested objects",
        "Bash",
        '{"command":"echo test","options":{"verbose":true}}',
        "Bash(echo test)",
      ],
      [
        "should handle very long command strings",
        "Bash",
        {
          command: "npm run build && npm run test && npm run lint && npm run format",
        },
        "Bash(npm run build && npm run test && npm run lint && npm run format)",
      ],
      [
        "should handle file paths with spaces",
        "Read",
        { file_path: "/Users/test/My Documents/file.ts" },
        "Read(/Users/test/My Documents/file.ts)",
      ],
      [
        "should handle file paths with special characters",
        "Write",
        { file_path: "/tmp/test-file_v2.0.ts" },
        "Write(/tmp/test-file_v2.0.ts)",
      ],
      [
        "should handle patterns with regex special characters",
        "Grep",
        { pattern: "\\[.*\\]|\\(.*\\)" },
        "Grep(\\[.*\\]|\\(.*\\))",
      ],
      ["should handle unicode in strings", "Bash", { command: 'echo "Hello, World!"' }, 'Bash(echo "Hello, World!")'],
      ["should handle number values in fields correctly", "Bash", { command: 123 }, "Bash(123)"],
      ["should handle JSON array as input", "Unknown", ["item1", "item2"], "Unknown"],
      ["should handle JSON string that parses to a primitive", "Task", '"a plain string"', "Task"],
    ])("%s", (_name, tool, input, expected) => {
      expect(formatTool(tool, input)).toBe(expected);
    });
  });

  // safeStringify is the depth-guarded serializer the DEBUG log path uses instead

  // of a plain JSON.stringify, which overflows the stack on deeply nested or

  // self-referential payloads ("RangeError: Maximum call stack size exceeded").

  const safeStringify = (data: unknown, indent?: number): string => (logger as any).safeStringify(data, indent);

  describe("logger.safeStringify()", () => {
    it("serializes ordinary objects like JSON.stringify", () => {
      expect(safeStringify({ a: 1, b: "x" })).toBe(JSON.stringify({ a: 1, b: "x" }));
      expect(safeStringify({ a: 1 }, 2)).toBe(JSON.stringify({ a: 1 }, null, 2));
    });

    it("truncates a nested object past the depth cap instead of recursing into it", () => {
      // Depth far beyond the serializer's cap: prune stops early, so it never
      // walks the whole chain (which is how a plain JSON.stringify overflows).
      let deep: any = {};
      let cursor = deep;
      for (let i = 0; i < 50; i++) {
        cursor.next = {};
        cursor = cursor.next;
      }
      let out = "";
      expect(() => {
        out = safeStringify(deep, 2);
      }).not.toThrow();
      expect(out).toContain("[Object]"); // truncated past the depth cap
    });

    it("truncates a nested array past the depth cap", () => {
      let arr: any = [];
      let cursor = arr;
      for (let i = 0; i < 50; i++) {
        const child: any[] = [];
        cursor.push(child);
        cursor = child;
      }
      let out = "";
      expect(() => {
        out = safeStringify(arr, 2);
      }).not.toThrow();
      expect(out).toContain("[Array]");
    });

    it("serializes toJSON values (Date, URL) the way JSON.stringify does, not as {}", () => {
      const payload = {
        at: new Date(0),
        url: new URL("https://example.com/a?b=1"),
      };
      expect(safeStringify(payload)).toBe(JSON.stringify(payload));
    });

    it("survives a throwing getter", () => {
      const obj = {
        get boom(): string {
          throw new Error("nope");
        },
        ok: 1,
      };
      let out = "";
      expect(() => {
        out = safeStringify(obj);
      }).not.toThrow();
      expect(out).toContain("[unreadable]");
      expect(out).toContain('"ok":1');
    });
  });

  describe("logger.formatTool() parsed null input", () => {
    for (const toolName of ["Bash", "Read", "mcp__fixture__no_args"]) {
      it(`formats JSON null for ${toolName} as no arguments`, () => {
        expect(formatTool(toolName, "null")).toBe(toolName);
        expect(formatTool(toolName, "  null  ")).toBe(toolName);
      });
    }
  });
});

describe("logger-initialization-recovery.test.ts", () => {
  // A separate real Bun process gives each case its own logger singleton and

  // frozen data-directory settings. Directory failures and repairs use real FS.

  const loggerUrl = pathToFileURL(fileURLToPath(new URL("../../src/utils/logger.ts", import.meta.url))).href;

  function runLogger(mode: "repaired" | "happy" | "persistent") {
    const root = mkdtempSync(join(tmpdir(), "claude-mem-logger-recovery-"));
    try {
      const home = join(root, "home");
      mkdirSync(home);
      const driver = join(root, "driver.ts");
      writeFileSync(
        driver,
        `
      import { logger } from ${JSON.stringify(loggerUrl)};
      import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const data = process.env.CLAUDE_MEM_DATA_DIR!;
      const mode = process.env.LOGGER_TEST_MODE;
      if (mode !== 'happy') writeFileSync(data, 'owned blocking file');
      logger.info('SYSTEM', 'logger-owned-first');
      if (mode === 'repaired') {
        rmSync(data);
        mkdirSync(data);
      }
      logger.info('SYSTEM', 'logger-owned-second');
      logger.info('SYSTEM', 'logger-owned-third');
      const logs = join(data, 'logs');
      const files = existsSync(logs) ? readdirSync(logs) : [];
      const text = files.map(file => readFileSync(join(logs, file), 'utf8')).join('');
      console.log(JSON.stringify({ files, text }));
    `,
      );
      const child = spawnSync(process.execPath, [driver], {
        cwd: root,
        env: {
          PATH: dirname(process.execPath),
          HOME: home,
          USERPROFILE: home,
          TMPDIR: root,
          TEMP: root,
          TMP: root,
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          CLAUDE_MEM_DATA_DIR: join(root, "data"),
          CLAUDE_MEM_TELEMETRY_ENABLED: "false",
          CLAUDE_MEM_TRACE_ENABLED: "false",
          LOGGER_TEST_MODE: mode,
        },
        encoding: "utf8",
        timeout: 3000,
      });
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(0);
      return {
        ...(JSON.parse(child.stdout) as { files: string[]; text: string }),
        stderr: child.stderr,
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  describe("logger initialization recovery", () => {
    it("resumes file logging after the same process repairs its data directory", () => {
      const result = runLogger("repaired");
      expect(result.files.length).toBe(1);
      expect(result.text).not.toContain("logger-owned-first");
      expect(result.text).toContain("logger-owned-second");
      expect(result.text).toContain("logger-owned-third");
      expect(result.stderr).toContain("logger-owned-first");
      expect(result.stderr).not.toContain("logger-owned-second");
      expect(result.stderr.match(/Failed to initialize log file:/g)?.length).toBe(1);
    });

    it("writes every message when initial directory creation succeeds", () => {
      const result = runLogger("happy");
      expect(result.files.length).toBe(1);
      expect(result.text).toContain("logger-owned-first");
      expect(result.text).toContain("logger-owned-second");
      expect(result.text).toContain("logger-owned-third");
      expect(result.stderr).toBe("");
    });

    it("keeps stderr fallback and one initialization diagnostic for persistent failure", () => {
      const result = runLogger("persistent");
      expect(result.files).toEqual([]);
      expect(result.text).toBe("");
      expect(result.stderr).toContain("logger-owned-first");
      expect(result.stderr).toContain("logger-owned-second");
      expect(result.stderr).toContain("logger-owned-third");
      expect(result.stderr.match(/Failed to initialize log file:/g)?.length).toBe(1);
    });
  });
});

describe("logger-log-injection.test.ts", () => {
  /**
   * A log value must never be able to start a second record. Tool input is
   * model/attacker-controlled text (a `Bash` command, a file path, a URL), and it
   * reaches `logger.info` through `formatTool`, through a context value, and as a
   * plain string payload. A raw line break in any of those split one record into
   * two, and the second one — a complete `[timestamp] [LEVEL] [COMPONENT]` line —
   * parses as a genuine entry in the viewer (LogsModal.parseLogLine) with an
   * attacker-chosen level and timestamp.
   *
   * Drives the real logger and reads back today's file, following the convention
   * in tests/utils/logger-format-context.test.ts.
   */

  function linesMentioning(marker: string): string[] {
    const date = new Date().toISOString().split("T")[0];
    const logPath = `${paths.logsDir()}/claude-mem-${date}.log`;
    return readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => line.includes(marker));
  }

  const FORGED_PREFIX = "[2026-01-01 00:00:00] [ERROR] [WORKER] ";

  /** Each marker is unique per run, so a persistent CLAUDE_MEM_DATA_DIR can't hold an earlier run's lines. */

  function uniqueMarker(label: string): string {
    return `logforge-${label}-${crypto.randomUUID()}`;
  }

  function forgedRecordsMentioning(forgedText: string): string[] {
    return linesMentioning(forgedText).filter((line) => line.startsWith(FORGED_PREFIX));
  }

  function atDebugLevel(run: () => void): void {
    const levelHolder = logger as unknown as { level: LogLevel | null };
    const previousLevel = levelHolder.level;
    levelHolder.level = LogLevel.DEBUG;
    try {
      run();
    } finally {
      levelHolder.level = previousLevel;
    }
  }

  describe("logger keeps one record per call", () => {
    it("escapes a line break in a tool summary instead of starting a second record", () => {
      const marker = uniqueMarker("tool");
      const command = `echo ${marker}\n[2026-01-01 00:00:00] [ERROR] [WORKER] FORGED_TOOL`;
      logger.info("HOOK", `PostToolUse: ${logger.formatTool("Bash", { command })}`);

      const matching = linesMentioning(marker);
      expect(matching).toHaveLength(1);
      expect(matching[0]).toContain("FORGED_TOOL");
      expect(matching[0]).toStartWith("[");
      // The forged text stayed inside the real record, escaped, rather than
      // becoming a line that begins with its own timestamp.
      expect(matching[0]).toContain("\\n");
    });

    it("escapes a line break in a context value", () => {
      const marker = uniqueMarker("context");
      logger.info("DB", marker, {
        detail: `x\n[2026-01-01 00:00:00] [ERROR] [WORKER] FORGED_CTX`,
      });

      const matching = linesMentioning(marker);
      expect(matching).toHaveLength(1);
      expect(matching[0]).toContain("FORGED_CTX");
      expect(matching[0]).toContain("\\n");
    });

    it("escapes a line break in a string payload", () => {
      const marker = uniqueMarker("payload");
      logger.info("DB", marker, undefined, `x\n[2026-01-01 00:00:00] [ERROR] [WORKER] FORGED_PAYLOAD`);

      const matching = linesMentioning(marker);
      expect(matching).toHaveLength(1);
      expect(matching[0]).toContain("FORGED_PAYLOAD");
      expect(matching[0]).toContain("\\n");
    });

    it("escapes a line break in a key of a context object with more than 3 keys", () => {
      const marker = uniqueMarker("context-keys");
      const forged = `${marker}-FORGED`;
      logger.info("DB", "context keys", {
        detail: {
          [`first\n${FORGED_PREFIX}${forged}`]: 1,
          second: 2,
          third: 3,
          fourth: 4,
        },
      });

      expect(forgedRecordsMentioning(forged)).toEqual([]);
      expect(linesMentioning(forged)).toHaveLength(1);
    });

    it("keeps an Error message with a line break inside its record at DEBUG", () => {
      const forged = `${uniqueMarker("debug-error")}-FORGED`;
      atDebugLevel(() => {
        logger.error("DB", "debug error", undefined, new Error(`first\n${FORGED_PREFIX}${forged}`));
      });

      expect(forgedRecordsMentioning(forged)).toEqual([]);
    });

    it("keeps an Error message that only looks like a record inside its record at DEBUG", () => {
      const forged = `${uniqueMarker("debug-error-prefix")}-FORGED`;
      atDebugLevel(() => {
        logger.error("DB", "debug error", undefined, new Error(`${FORGED_PREFIX}${forged}`));
      });

      expect(forgedRecordsMentioning(forged)).toEqual([]);
    });

    it("keeps a stack that starts with a record prefix from posing as a record at DEBUG", () => {
      const forged = `${uniqueMarker("debug-stack")}-FORGED`;
      const error = new Error("plain message");
      error.stack = `${FORGED_PREFIX}${forged}\n${FORGED_PREFIX}${forged}\n    at realFrame (real.ts:1:1)`;
      atDebugLevel(() => {
        logger.error("DB", "debug stack", undefined, error);
      });

      expect(forgedRecordsMentioning(forged)).toEqual([]);
    });

    it("keeps the frames of a stack on their own lines at DEBUG", () => {
      const marker = uniqueMarker("debug-frames");
      const error = new Error(marker);
      error.stack = `Error: ${marker}\n    at ${marker}Frame (real.ts:1:1)\n    at ${marker}Caller (real.ts:2:2)`;
      atDebugLevel(() => {
        logger.error("DB", "debug frames", undefined, error);
      });

      const frames = linesMentioning(marker).filter((line) => line.startsWith("    at "));
      expect(frames).toEqual([`    at ${marker}Frame (real.ts:1:1)`, `    at ${marker}Caller (real.ts:2:2)`]);
    });
  });
});

describe("logger-null-observation.test.ts", () => {
  const sourceRoot = resolve(import.meta.dir, "../..");

  describe("JSON null observation capture", () => {
    it("hands parsed-null input off live alongside ordinary input controls, without a disk spool", () => {
      const fixture = mkdtempSync(join(tmpdir(), "cmem-null-observation-"));
      const home = join(fixture, "home");
      mkdirSync(home);
      const childPath = join(fixture, "consumer.ts");
      writeFileSync(
        childPath,
        `
      import { mkdirSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { pathToFileURL } from 'node:url';
      const data = process.env.CLAUDE_MEM_DATA_DIR;
      mkdirSync(data, { recursive: true });
      const requests = [];
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
        requests.push({ path: new URL(request.url).pathname, body: await request.json().catch(() => null) });
        return new Response('{}', { headers: { 'content-type': 'application/json' } });
      } });
      writeFileSync(join(data, 'settings.json'), JSON.stringify({
        CLAUDE_MEM_RUNTIME: 'worker', CLAUDE_MEM_WORKER_HOST: '127.0.0.1',
        CLAUDE_MEM_WORKER_PORT: String(server.port), CLAUDE_MEM_LOG_LEVEL: 'ERROR',
      }));
      try {
        const load = path => import(pathToFileURL(join(process.env.SOURCE, path)).href);
        const { rawAdapter } = await load('src/cli/adapters/raw.ts');
        const { observationHandler } = await load('src/cli/handlers/observation.ts');
        const { settleHookSpoolNudges } = await load('src/cli/spool-hook-event.ts');
        const { resolveHookSpoolDirectory } = await load('src/shared/hook-spool.ts');
        const results = [];
        const count = () => {
          try { return readdirSync(resolveHookSpoolDirectory()).filter(x => x.endsWith('.json')).length; }
          catch { return 0; }
        };
        for (const [name, toolInput] of [
          ['json-null', 'null'], ['json-object', '{"command":"owned"}'],
          ['direct-null', null], ['json-number', '12345'],
        ]) {
          const input = rawAdapter.normalizeInput({
            sessionId: name, cwd: process.cwd(), toolName: 'Bash',
            toolInput, toolResponse: 'owned result',
          });
          const before = requests.length;
          const output = await observationHandler.execute(input);
          await settleHookSpoolNudges();
          results.push({ name, output, handoffs: requests.length - before });
        }
        console.log(JSON.stringify({ results, requests, spooled: count(), runtime: Bun.version }));
      } finally { server.stop(true); }
    `,
      );
      try {
        const child = spawnSync(process.execPath, [childPath], {
          cwd: fixture,
          env: {
            HOME: home,
            PATH: dirname(process.execPath),
            SOURCE: sourceRoot,
            CLAUDE_MEM_DATA_DIR: join(home, "data"),
            CLAUDE_MEM_TELEMETRY: "0",
            CLAUDE_MEM_TELEMETRY_ERRORS: "0",
            DO_NOT_TRACK: "1",
            BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          },
          timeout: 10_000,
          maxBuffer: 1024 * 1024,
          shell: false,
        });
        expect(child.error).toBeUndefined();
        expect(child.status).toBe(0);
        expect(child.stderr.toString()).toBe("");
        const receipt = JSON.parse(child.stdout.toString());
        expect(receipt.runtime).toBe(Bun.version);
        expect(receipt.results.map((r: { handoffs: number }) => r.handoffs)).toEqual([1, 1, 1, 1]);
        expect(receipt.results.every((r: { output: { continue: boolean } }) => r.output.continue)).toBe(true);
        expect(receipt.requests.map((r: { path: string }) => r.path)).toEqual(
          Array(4).fill("/api/sessions/observations"),
        );
        expect(receipt.spooled).toBe(0);
        const captured = receipt.requests.find(
          (r: { body: { contentSessionId: string } }) => r.body.contentSessionId === "json-null",
        ).body;
        expect(captured.tool_input).toBe("null");
        expect(captured.tool_response).toBe("owned result");
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    }, 15_000);
  });
});

describe("logger-slow-fs.test.ts", () => {
  // On-access antivirus gates every file open (Defender on macOS: 0.2-2 s per

  // open of a busy log). A logger that re-opens the day log for every line

  // blocks the worker's event loop once per line; /api/health shares that loop,

  // goes silent, and hooks reclaim the worker as wedged. These tests run the

  // real logger in a child process on the slow-fs harness and assert the

  // platform effect: how many times the day log is opened and how long the loop

  // is blocked.

  const loggerUrl = pathToFileURL(fileURLToPath(new URL("../../src/utils/logger.ts", import.meta.url))).href;

  // The driver controls the clock through this Date subclass, so the UTC-midnight

  // rollover can be crossed without waiting a day.

  const FAKE_CLOCK = `
  const RealDate = Date;
  let offsetMs = 0;
  globalThis.Date = class extends RealDate {
    constructor(...args) { if (args.length) super(...args); else super(RealDate.now() + offsetMs); }
    static now() { return RealDate.now() + offsetMs; }
  };
  const advanceDays = n => { offsetMs += n * 86_400_000; };
  const logPath = () => join(dataDir, 'logs', 'claude-mem-' + new Date().toISOString().split('T')[0] + '.log');
  const sleep = ms => new Promise(r => setTimeout(r, ms));
`;

  function driver(steps: string, beforeImport = ""): string {
    // beforeImport runs first: Bun snapshots a builtin's named exports at the
    // first ESM import of it, so an fs patch made after that is not seen.
    return `
    ${beforeImport}
    const { join } = await import('path');
    const { writeFileSync, renameSync, rmSync } = await import('fs');
    ${FAKE_CLOCK}
    const { logger } = await import(${JSON.stringify(loggerUrl)});
    await sleep(30);
    ${steps}
  `;
  }

  function logLines(dataDir: string): string[] {
    const logs = join(dataDir, "logs");
    if (!existsSync(logs)) return [];
    return readdirSync(logs)
      .sort()
      .flatMap((f) => readFileSync(join(logs, f), "utf8").split("\n").filter(Boolean));
  }

  describe("logger on a slow filesystem", () => {
    it("opens the day log at most once for a burst of lines", () => {
      const run = runWithSlowFs({
        openDelayMs: 20,
        body: driver(`
        for (let i = 0; i < 50; i++) logger.info('SYSTEM', 'burst line ' + i);
        return logPath();
      `),
      });
      try {
        expect(run.opens[run.result as string]).toBe(1);
        const lines = logLines(run.dataDir);
        expect(lines.length).toBe(50);
        expect(lines[49]).toContain("burst line 49");
      } finally {
        run.cleanup();
      }
    });

    it("keeps the event loop responsive while lines arrive over time", () => {
      const run = runWithSlowFs({
        openDelayMs: 100,
        body: driver(`
        for (let i = 0; i < 20; i++) { logger.info('SYSTEM', 'spaced line ' + i); await sleep(20); }
        return logPath();
      `),
      });
      try {
        // The loop is held once, by the day's first open (100 ms). A re-open per
        // line would hold it 20 times (2000 ms). Measured by the harness, not by
        // wall-clock lag, which a loaded CI machine inflates.
        expect(run.opens[run.result as string]).toBe(1);
        expect(run.blockedMs).toBe(100);
        expect(logLines(run.dataDir).length).toBe(20);
      } finally {
        run.cleanup();
      }
    });

    it("moves to the new day file after UTC midnight", () => {
      const run = runWithSlowFs({
        openDelayMs: 1,
        body: driver(`
        logger.info('SYSTEM', 'day one');
        const first = logPath();
        advanceDays(1);
        logger.info('SYSTEM', 'day two');
        return [first, logPath()];
      `),
      });
      try {
        const [first, second] = run.result as [string, string];
        expect(first).not.toBe(second);
        expect(readFileSync(first, "utf8")).toContain("day one");
        expect(readFileSync(first, "utf8")).not.toContain("day two");
        expect(readFileSync(second, "utf8")).toContain("day two");
        expect(run.opens[first]).toBe(1);
        expect(run.opens[second]).toBe(1);
      } finally {
        run.cleanup();
      }
    });

    it("writes to a fresh file when the day log is renamed away (external rotation)", () => {
      const run = runWithSlowFs({
        openDelayMs: 1,
        body: driver(`
        logger.info('SYSTEM', 'before rotation');
        renameSync(logPath(), logPath() + '.rotated');
        logger.info('SYSTEM', 'after rotation');
        return logPath();
      `),
      });
      try {
        const path = run.result as string;
        expect(readFileSync(path, "utf8")).toContain("after rotation");
        expect(readFileSync(path + ".rotated", "utf8")).toContain("before rotation");
        expect(readFileSync(path + ".rotated", "utf8")).not.toContain("after rotation");
      } finally {
        run.cleanup();
      }
    });

    it("recreates the logs directory when it is deleted while running", () => {
      const run = runWithSlowFs({
        openDelayMs: 1,
        body: driver(`
        logger.info('SYSTEM', 'before delete');
        rmSync(join(dataDir, 'logs'), { recursive: true, force: true });
        logger.info('SYSTEM', 'after delete');
        return logPath();
      `),
      });
      try {
        const path = run.result as string;
        expect(readFileSync(path, "utf8")).toContain("after delete");
      } finally {
        run.cleanup();
      }
    });

    it("keeps writing after the day log is cleared in place (the viewer clear-logs route)", () => {
      const run = runWithSlowFs({
        openDelayMs: 1,
        body: driver(`
        logger.info('SYSTEM', 'before clear');
        writeFileSync(logPath(), '', 'utf-8');
        logger.info('SYSTEM', 'after clear');
        return logPath();
      `),
      });
      try {
        const text = readFileSync(run.result as string, "utf8");
        expect(text).not.toContain("before clear");
        expect(text).toContain("after clear");
        // Appending must start at the new end of file, not leave a hole of NUL bytes.
        expect(text.startsWith("[")).toBe(true);
      } finally {
        run.cleanup();
      }
    });

    it("writes whole lines when the kernel accepts only part of a write", () => {
      const run = runWithSlowFs({
        openDelayMs: 1,
        body: driver(
          `
        logger.info('SYSTEM', 'a line long enough to need several short writes');
        logger.info('SYSTEM', 'second line');
        return globalThis.shortWrites;
      `,
          `
        // A regular-file write may return fewer bytes than asked (full disk, signal).
        const fs = require('fs');
        const realWriteSync = fs.writeSync;
        globalThis.shortWrites = 0;
        fs.writeSync = (fd, data) => {
          globalThis.shortWrites++;
          return realWriteSync(fd, typeof data === 'string' ? data.slice(0, 10) : data.subarray(0, 10));
        };
      `,
        ),
      });
      try {
        const lines = logLines(run.dataDir);
        expect(lines.length).toBe(2);
        expect(lines[0]).toContain("a line long enough to need several short writes");
        expect(lines[1]).toContain("second line");
        // The patch really cut the writes: two lines took many 10-byte writes.
        expect(run.result as number).toBeGreaterThan(10);
      } finally {
        run.cleanup();
      }
    });

    it("gives up on a line instead of spinning when the kernel writes nothing", () => {
      const run = runWithSlowFs({
        openDelayMs: 1,
        timeoutMs: 10_000,
        body: driver(
          `
        logger.info('SYSTEM', 'never written');
        return 'returned';
      `,
          `
        const fs = require('fs');
        fs.writeSync = () => 0;
      `,
        ),
      });
      try {
        expect(run.result).toBe("returned");
      } finally {
        run.cleanup();
      }
    });
  });
});

describe("project-environments.test.ts", () => {
  describe("parseProjectEnvironments", () => {
    it("accepts the JSON-string form and a native array", () => {
      const environments = [{ name: "work", patterns: ["~/work/acme/**"] }];
      expect(parseProjectEnvironments(JSON.stringify(environments))).toEqual(environments);
      expect(parseProjectEnvironments(environments)).toEqual(environments);
    });

    it("preserves explicit empty inheritance and normalizes a selected project list", () => {
      const environments = [
        { name: "isolated", patterns: ["/a/**"], inherit: [] },
        {
          name: "shared",
          patterns: ["/b/**"],
          inherit: [" common ", "common", "archive"],
        },
      ];
      const expected = [environments[0], { name: "shared", patterns: ["/b/**"], inherit: ["common", "archive"] }];
      expect(parseProjectEnvironments(environments)).toEqual(expected);
      expect(parseProjectEnvironments(JSON.stringify(environments))).toEqual(expected);
    });

    it.each([
      ["null", null],
      ["undefined", undefined],
      ["boolean", false],
      ["string", "parent"],
      ["object", {}],
      ["number entry", [42]],
      ["empty key", [""]],
      ["blank key", [" "]],
      ["mixed entries", ["shared", false]],
      ["comma-separated key", ["shared,private"]],
    ])("rejects invalid explicit inheritance (%s) instead of restoring derived reads", (_label, inherit) => {
      expect(() => parseProjectEnvironments([{ name: "isolated", patterns: ["/a/**"], inherit }])).toThrow("inherit");
    });

    it("treats empty, invalid JSON and non-arrays as no environments", () => {
      expect(parseProjectEnvironments("")).toEqual([]);
      expect(parseProjectEnvironments("[]")).toEqual([]);
      expect(parseProjectEnvironments("{not json")).toEqual([]);
      expect(parseProjectEnvironments('{"name":"work"}')).toEqual([]);
      expect(parseProjectEnvironments(undefined)).toEqual([]);
    });

    it("skips entries without a name or patterns, keeping the valid ones", () => {
      expect(
        parseProjectEnvironments([
          { name: "", patterns: ["/a/**"] },
          { name: "no-patterns", patterns: [] },
          { name: "bad-patterns", patterns: [42, " "] },
          { name: " work ", patterns: ["/work/**", 7] },
        ]),
      ).toEqual([{ name: "work", patterns: ["/work/**"] }]);
    });
  });

  describe("matchProjectEnvironment", () => {
    let tmp: string;

    beforeAll(() => {
      tmp = realpathSync(mkdtempSync(join(tmpdir(), "cm-environments-")));
      mkdirSync(join(tmp, "work", "acme", "api"), { recursive: true });
      mkdirSync(join(tmp, "work", "acme-docs"), { recursive: true });
      mkdirSync(join(tmp, "play"), { recursive: true });
      symlinkSync(join(tmp, "work"), join(tmp, "work-link"));
    });

    afterAll(() => {
      rmSync(tmp, { recursive: true, force: true });
    });

    it("matches a directory below a `dir/**` pattern, and the directory itself", () => {
      const environments = [{ name: "acme", patterns: [`${tmp}/work/acme/**`] }];
      expect(matchProjectEnvironment(join(tmp, "work", "acme", "api"), environments)?.name).toBe("acme");
      expect(matchProjectEnvironment(join(tmp, "work", "acme"), environments)?.name).toBe("acme");
      expect(matchProjectEnvironment(join(tmp, "play"), environments)).toBeNull();
    });

    it("matches a direct child through an intermediate globstar directory", () => {
      const environments = [{ name: "acme", patterns: [`${tmp}/**/work/acme/**`] }];
      expect(matchProjectEnvironment(join(tmp, "work", "acme"), environments)?.name).toBe("acme");
      expect(matchProjectEnvironment(join(tmp, "work", "acme", "api"), environments)?.name).toBe("acme");
      expect(matchProjectEnvironment(join(tmp, "work", "acme-docs"), environments)).toBeNull();
    });

    it("returns the first matching environment", () => {
      const environments = [
        { name: "docs", patterns: [`${tmp}/work/acme-docs`] },
        { name: "work", patterns: [`${tmp}/work/**`] },
      ];
      expect(matchProjectEnvironment(join(tmp, "work", "acme-docs"), environments)?.name).toBe("docs");
      expect(matchProjectEnvironment(join(tmp, "work", "acme", "api"), environments)?.name).toBe("work");
    });

    it("matches through a symlinked path whichever form the pattern uses", () => {
      const viaLink = join(tmp, "work-link", "acme", "api");
      expect(matchProjectEnvironment(viaLink, [{ name: "real", patterns: [`${tmp}/work/**`] }])?.name).toBe("real");
      expect(matchProjectEnvironment(viaLink, [{ name: "link", patterns: [`${tmp}/work-link/**`] }])?.name).toBe(
        "link",
      );
    });

    it("expands a leading ~ in patterns", () => {
      const environments = [{ name: "home-work", patterns: ["~/claude-mem-env-test-nonexistent/**"] }];
      expect(matchProjectEnvironment(join(homedir(), "claude-mem-env-test-nonexistent", "x"), environments)?.name).toBe(
        "home-work",
      );
    });

    it("never matches with no environments configured", () => {
      expect(matchProjectEnvironment(join(tmp, "work"), [])).toBeNull();
    });
  });
});

describe("project-filter.test.ts", () => {
  describe("Project Filter", () => {
    describe("isProjectExcluded", () => {
      describe("with empty patterns", () => {
        it("returns false for empty pattern string", () => {
          expect(isProjectExcluded("/Users/test/project", "")).toBe(false);
          expect(isProjectExcluded("/Users/test/project", "   ")).toBe(false);
        });
      });

      describe("with exact path matching", () => {
        it("matches exact paths", () => {
          expect(isProjectExcluded("/tmp/secret", "/tmp/secret")).toBe(true);
          expect(isProjectExcluded("/tmp/public", "/tmp/secret")).toBe(false);
        });
      });

      describe("with * wildcard (single directory level)", () => {
        it("matches any directory name", () => {
          expect(isProjectExcluded("/tmp/secret", "/tmp/*")).toBe(true);
          expect(isProjectExcluded("/tmp/anything", "/tmp/*")).toBe(true);
        });

        it("does not match across directory boundaries", () => {
          expect(isProjectExcluded("/tmp/a/b", "/tmp/*")).toBe(false);
        });
      });

      describe("with ** wildcard (any path depth)", () => {
        it("matches any path depth", () => {
          expect(isProjectExcluded("/Users/test/kunden/client1/project", "/Users/*/kunden/**")).toBe(true);
          expect(isProjectExcluded("/Users/test/kunden/deep/nested/project", "/Users/*/kunden/**")).toBe(true);
        });

        for (const [name, separator] of [
          ["LF", "\n"],
          ["CR", "\r"],
          ["line separator", "\u2028"],
          ["paragraph separator", "\u2029"],
        ]) {
          it(`matches ${name} inside path components for exclusions and deny-lists`, () => {
            const folder = `/workspace/team${separator}one/private`;
            for (const pattern of ["/workspace/**", "/workspace/**/private", "**/private"]) {
              expect(isProjectExcluded(folder, pattern)).toBe(true);
              expect(matchesAnyGlob(folder, [pattern])).toBe(true);
            }
            expect(isProjectExcluded(`${folder}/cache`, "/workspace/**/private/**")).toBe(true);
            expect(matchesAnyGlob(`${folder}/cache`, ["/workspace/**/private/**"])).toBe(true);
            expect(isProjectExcluded(`${folder}-copy`, "/workspace/**/private")).toBe(false);
            expect(matchesAnyGlob(`${folder}-copy`, ["/workspace/**/private"])).toBe(false);
            expect(isProjectExcluded(folder, "/workspace/*")).toBe(false);
            expect(matchesAnyGlob(folder, ["/workspace/*"])).toBe(false);
          });
        }
      });

      describe("with **/ matching zero or more directories", () => {
        it("excludes direct children as well as nested matches", () => {
          for (const project of ["/workspace/private", "/workspace/team/private", "/workspace/a/b/private"]) {
            expect(isProjectExcluded(project, "/workspace/**/private")).toBe(true);
          }
          expect(isProjectExcluded("/workspace/private-copy", "/workspace/**/private")).toBe(false);
          expect(isProjectExcluded("/workspace/not-private", "/workspace/**/private")).toBe(false);
        });

        it("supports leading and consecutive globstar directory segments", () => {
          expect(isProjectExcluded("private", "**/private")).toBe(true);
          expect(isProjectExcluded("/workspace/private", "/workspace/**/**/private")).toBe(true);
          expect(isProjectExcluded("/workspace/a/b/private", "/workspace/**/**/private")).toBe(true);
        });

        it("normalizes home and Windows paths before matching directory segments", () => {
          expect(isProjectExcluded(`${homedir()}/private`, "~/**/private")).toBe(true);
          expect(isProjectExcluded("C:\\work\\private", "C:\\work\\**\\private")).toBe(true);
          expect(isProjectExcluded("/workspace/private", "/workspace/*/private")).toBe(false);
        });

        it("uses the same zero-directory match for the shared deny-list matcher", () => {
          expect(matchesAnyGlob("/workspace/private", ["/workspace/**/private/**"])).toBe(true);
          expect(matchesAnyGlob("/workspace/private/cache", ["/workspace/**/private/**"])).toBe(true);
          expect(matchesAnyGlob("/workspace/private-copy", ["/workspace/**/private/**"])).toBe(false);
        });
      });

      describe("with a trailing /** (the directory itself)", () => {
        it("excludes the directory itself as well as everything under it", () => {
          expect(isProjectExcluded("/Users/test/kunden", "/Users/*/kunden/**")).toBe(true);
          expect(isProjectExcluded("/Users/test/kunden/", "/Users/*/kunden/**")).toBe(true);
          expect(isProjectExcluded("/Users/test/kunden/client1", "/Users/*/kunden/**")).toBe(true);
          expect(isProjectExcluded(`${homedir()}/customers`, "~/customers/**")).toBe(true);
          expect(isProjectExcluded("C:\\Users\\test\\kunden", "C:\\Users\\test\\kunden\\**")).toBe(true);
        });

        it("does not exclude siblings that merely share the prefix", () => {
          expect(isProjectExcluded("/Users/test/kunden-archive", "/Users/*/kunden/**")).toBe(false);
          expect(isProjectExcluded("/Users/test", "/Users/*/kunden/**")).toBe(false);
        });

        it("leaves single-star patterns unchanged", () => {
          expect(isProjectExcluded("/tmp", "/tmp/*")).toBe(false);
        });
      });

      describe("with ? wildcard (single character)", () => {
        it("matches single character", () => {
          expect(isProjectExcluded("/tmp/a", "/tmp/?")).toBe(true);
          expect(isProjectExcluded("/tmp/ab", "/tmp/?")).toBe(false);
        });
      });

      describe("with ~ home directory expansion", () => {
        it("expands ~ to home directory", () => {
          const home = homedir();
          expect(isProjectExcluded(`${home}/secret`, "~/secret")).toBe(true);
          expect(isProjectExcluded(`${home}/projects/secret`, "~/projects/*")).toBe(true);
        });

        it("expands a Windows-form ~\\ pattern", () => {
          const home = homedir();
          // `expandHome` recognises `~` and `~/`, not `~\` on POSIX. Expanding before
          // normalising separators left a Windows-written exclusion as a literal `~/...`,
          // which matches no absolute path — so the entry silently stopped excluding.
          expect(isProjectExcluded(`${home}/projects/secret`, "~\\projects\\secret")).toBe(true);
          expect(isProjectExcluded(`${home}/projects/secret`, "~\\projects\\*")).toBe(true);
          expect(isProjectExcluded(home, "~\\")).toBe(true);
        });

        it("does not glue the home directory onto a ~name pattern", () => {
          const home = homedir();
          // `~backup/*` used to expand by concatenation to `<home>backup/*`, a path with no
          // separator between the home directory and the pattern. That excluded a sibling of
          // the home directory nobody named, and left a real `~backup` directory unexcluded.
          expect(isProjectExcluded(`${home}backup/thing`, "~backup/*")).toBe(false);
          expect(isProjectExcluded("/opt/~backup/thing", "~backup/*")).toBe(false);
        });
      });

      describe("with multiple patterns", () => {
        it("returns true if any pattern matches", () => {
          const patterns = "/tmp/*,~/kunden/*,/var/secret";
          expect(isProjectExcluded("/tmp/test", patterns)).toBe(true);
          expect(isProjectExcluded(`${homedir()}/kunden/client`, patterns)).toBe(true);
          expect(isProjectExcluded("/var/secret", patterns)).toBe(true);
          expect(isProjectExcluded("/home/user/public", patterns)).toBe(false);
        });
      });

      describe("with Windows-style paths", () => {
        it("normalizes backslashes to forward slashes", () => {
          expect(isProjectExcluded("C:\\Users\\test\\secret", "C:/Users/*/secret")).toBe(true);
        });
      });

      describe("real-world patterns", () => {
        it("excludes customer projects", () => {
          const patterns = "~/kunden/*,~/customers/**";
          const home = homedir();

          expect(isProjectExcluded(`${home}/kunden/acme-corp`, patterns)).toBe(true);
          expect(isProjectExcluded(`${home}/customers/bigco/project1`, patterns)).toBe(true);
          expect(isProjectExcluded(`${home}/projects/opensource`, patterns)).toBe(false);
        });

        it("excludes temporary directories", () => {
          const patterns = "/tmp/*,/var/tmp/*";

          expect(isProjectExcluded("/tmp/scratch", patterns)).toBe(true);
          expect(isProjectExcluded("/var/tmp/test", patterns)).toBe(true);
          expect(isProjectExcluded("/home/user/tmp", patterns)).toBe(false);
        });
      });
    });
  });
});

describe("project-name-environments.test.ts", () => {
  // #2737 — named environments: several directories that share one memory

  // bucket. A matching environment names the project outright; the keys those

  // directories were stored under before stay readable.

  const ENVIRONMENTS_ENV = "CLAUDE_MEM_PROJECT_ENVIRONMENTS";

  const savedEnvironments = process.env[ENVIRONMENTS_ENV];

  let tmp: string;

  let repo: string;

  let docs: string;

  let outside: string;

  beforeAll(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "cm-2737-")));
    repo = join(tmp, "work", "acme", "api");
    docs = join(tmp, "work", "acme", "docs");
    outside = join(tmp, "play");
    for (const dir of [repo, docs, outside]) mkdirSync(dir, { recursive: true });

    const run = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
    run("init", "-q", "-b", "main");
    run("config", "user.email", "test@example.com");
    run("config", "user.name", "Test");
    writeFileSync(join(repo, "README.md"), "base\n");
    run("add", "README.md");
    run("commit", "-q", "-m", "base");

    process.env[ENVIRONMENTS_ENV] = JSON.stringify([{ name: "acme", patterns: [`${tmp}/work/acme/**`] }]);
  }, 30_000);

  afterAll(() => {
    if (savedEnvironments === undefined) delete process.env[ENVIRONMENTS_ENV];
    else process.env[ENVIRONMENTS_ENV] = savedEnvironments;
    rmSync(tmp, { recursive: true, force: true });
  });

  describe("#2737 — named environments", () => {
    it("names every matching directory, git or not, after the environment", () => {
      expect(getProjectName(repo)).toBe("acme");
      expect(getProjectName(docs)).toBe("acme");
      expect(getProjectName(join(tmp, "work", "acme"))).toBe("acme");
      expect(getProjectName(outside)).toBe("play");
    });

    it("writes under the environment and keeps the derived key readable", () => {
      const ctx = getProjectContext(repo);
      expect(ctx.primary).toBe("acme");
      expect(ctx.parent).toBeNull();
      expect(ctx.allProjects).toEqual(["api", "acme"]);
      expect(ctx.keySource).toBe("environment");
      expect(getProjectContext(outside).keySource).toBe("path");
    });

    it("falls back to the derived names when the setting is invalid", () => {
      process.env[ENVIRONMENTS_ENV] = "{not json";
      try {
        expect(getProjectName(repo)).toBe("api");
        expect(getProjectContext(docs).allProjects).toEqual(["docs"]);
      } finally {
        process.env[ENVIRONMENTS_ENV] = JSON.stringify([{ name: "acme", patterns: [`${tmp}/work/acme/**`] }]);
      }
    });

    // Resolving a project name runs inside every hook, so it must never write
    // files: with no settings.json yet, it reads the defaults instead of creating
    // one (and announcing that on stderr).
    it("never creates settings.json while resolving a project name", () => {
      const dataDir = mkdtempSync(join(tmpdir(), "cm-2737-settings-"));
      try {
        const env: Record<string, string | undefined> = {
          ...process.env,
          CLAUDE_MEM_DATA_DIR: dataDir,
        };
        delete env[ENVIRONMENTS_ENV];
        delete env.CLAUDE_MEM_PROJECT_NAME_SOURCE;
        const result = Bun.spawnSync({
          cmd: [
            process.execPath,
            "--eval",
            `
          const { getProjectName, getProjectContext } = await import('./src/utils/project-name.ts');
          if (getProjectName(${JSON.stringify(outside)}) !== 'play') throw new Error('unexpected name');
          if (getProjectContext(${JSON.stringify(repo)}).primary !== 'api') throw new Error('unexpected context');
        `,
          ],
          cwd: process.cwd(),
          env,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(new TextDecoder().decode(result.stderr)).toBe("");
        expect(result.exitCode).toBe(0);
        expect(existsSync(join(dataDir, "settings.json"))).toBe(false);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });

    it("wins over a git-remote slug, keeping both derived keys readable", () => {
      execFileSync("git", ["-C", repo, "remote", "add", "origin", "git@github.com:acme/api.git"], { stdio: "ignore" });
      const SOURCE_ENV = "CLAUDE_MEM_PROJECT_NAME_SOURCE";
      const savedSource = process.env[SOURCE_ENV];
      process.env[SOURCE_ENV] = "git-remote";
      try {
        const ctx = getProjectContext(repo);
        expect(ctx.primary).toBe("acme");
        expect(ctx.allProjects).toEqual(["api", "acme/api", "acme"]);
      } finally {
        if (savedSource === undefined) delete process.env[SOURCE_ENV];
        else process.env[SOURCE_ENV] = savedSource;
      }
    });
  });
});

describe("redaction-coverage.test.ts", () => {
  const OPENAI_KEY = "sk-ABCDEFGHIJ1234567890abcdef";

  const MARKER = "<redacted type='openai_key'/>";

  function settingsFile(contents: string): string {
    const path = join(mkdtempSync(join(tmpdir(), "redaction-settings-")), "settings.json");
    writeFileSync(path, contents);
    return path;
  }

  describe("an unreadable settings.json does not silently turn redaction off", () => {
    let warnSpy: ReturnType<typeof spyOn>;

    beforeEach(() => {
      _resetRedactionConfigCache();
      warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => {
      warnSpy.mockRestore();
      setSystemTime();
      _resetRedactionConfigCache();
    });

    it("keeps the built-in patterns on when the broken file still asks for redaction", () => {
      const config = getRedactionConfig(settingsFile('{"CLAUDE_MEM_REDACT_ENABLED": "true",, }'));
      expect(config.enabled).toBe(true);
      expect(config.disabledBuiltinPatterns).toEqual([]);
    });

    it("stays off when the broken file never asked for it", () => {
      expect(getRedactionConfig(settingsFile('{"CLAUDE_MEM_LOG_LEVEL": "INFO",, }')).enabled).toBe(false);
    });

    it("keeps the last configuration that loaded, custom patterns included, when the file breaks later", () => {
      setSystemTime(new Date("2026-10-01T00:00:00.000Z"));
      const customPatterns = [{ name: "internal", regex: "INTERNAL-[0-9]{4}" }];
      const path = settingsFile(
        JSON.stringify({
          CLAUDE_MEM_REDACT_ENABLED: "true",
          CLAUDE_MEM_REDACT_CUSTOM_PATTERNS: JSON.stringify(customPatterns),
        }),
      );
      expect(getRedactionConfig(path).customPatterns).toEqual(customPatterns);

      writeFileSync(path, '{ "CLAUDE_MEM_LOG_LEVEL": ');
      setSystemTime(new Date("2026-10-01T00:00:10.000Z")); // past the 5 s config cache
      const config = getRedactionConfig(path);
      expect(config.enabled).toBe(true);
      expect(config.customPatterns).toEqual(customPatterns);
    });

    it("still honors a readable file that leaves redaction off", () => {
      expect(getRedactionConfig(settingsFile(JSON.stringify({ CLAUDE_MEM_REDACT_ENABLED: "false" }))).enabled).toBe(
        false,
      );
    });
  });

  describe("redactJsonStrings (server runtime event payloads)", () => {
    it("redacts every string in a JSON payload, at any depth, and keeps its shape", () => {
      const payload = {
        tool_name: "Bash",
        tool_input: { command: `curl -H "Authorization: Bearer ${OPENAI_KEY}"` },
        tool_response: [`out ${OPENAI_KEY}`, 3, null, true],
      };
      expect(redactJsonStrings(payload, { enabled: true })).toEqual({
        tool_name: "Bash",
        tool_input: { command: `curl -H "Authorization: Bearer ${MARKER}"` },
        tool_response: [`out ${MARKER}`, 3, null, true],
      });
      expect(payload.tool_input.command).toContain(OPENAI_KEY); // the caller's object is not mutated
    });

    it("returns the payload itself while redaction is off", () => {
      const payload = { token: OPENAI_KEY };
      expect(redactJsonStrings(payload, { enabled: false })).toBe(payload);
    });
  });

  describe("tool summaries in logs are redacted while redaction is on", () => {
    let loadSpy: ReturnType<typeof spyOn>;

    beforeEach(() => {
      loadSpy = spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
        ...SettingsDefaultsManager.getAllDefaults(),
        CLAUDE_MEM_REDACT_ENABLED: "true",
      }));
      _resetRedactionConfigCache();
    });
    afterEach(() => {
      loadSpy.mockRestore();
      _resetRedactionConfigCache();
    });

    it("redactForLog replaces a secret in a log line", () => {
      expect(redactForLog(`Bash(curl -H "Authorization: Bearer ${OPENAI_KEY}")`)).toBe(
        `Bash(curl -H "Authorization: Bearer ${MARKER}")`,
      );
    });

    it("the worker request log summarizes a Bash command without its secret", () => {
      const summary = summarizeRequestBody("POST", "/api/sessions/observations", {
        tool_name: "Bash",
        tool_input: { command: `export OPENAI_API_KEY=${OPENAI_KEY}` },
      });
      expect(summary).toBe(`tool=Bash(export OPENAI_API_KEY=${MARKER})`);
    });

    it("the PostToolUse hook logs the Bash command without its secret", async () => {
      const infoSpy = spyOn(logger, "info").mockImplementation(() => {});
      try {
        // No cwd: the handler logs the tool line, then refuses the input.
        await expect(
          observationHandler.execute({
            sessionId: "session-1",
            toolName: "Bash",
            toolInput: {
              command: `curl -H "Authorization: Bearer ${OPENAI_KEY}" https://api.example.com`,
            },
            platform: "claude-code",
          } as never),
        ).rejects.toThrow("Missing cwd");
        const logged = infoSpy.mock.calls.map((call) => String(call[1])).join("\n");
        expect(logged).toContain(MARKER);
        expect(logged).not.toContain(OPENAI_KEY);
      } finally {
        infoSpy.mockRestore();
      }
    });
  });
});

describe("redaction.test.ts", () => {
  describe("redactSensitive", () => {
    it("returns input unchanged when config.enabled is false", () => {
      const input = "plain text AKIAIOSFODNN7EXAMPLE more text";
      const result = redactSensitive(input, { enabled: false });
      expect(result.redacted).toBe(input);
      expect(result.counts).toEqual({});
      expect(result.oversize).toBe(false);
    });

    it("returns empty string and empty counts for empty input", () => {
      const result = redactSensitive("", { enabled: true });
      expect(result.redacted).toBe("");
      expect(result.counts).toEqual({});
      expect(result.oversize).toBe(false);
    });
  });

  describe("redactSensitive built-in patterns", () => {
    const cfg = { enabled: true };

    it.each([
      ["aws_access_key", "export X=AKIAIOSFODNN7EXAMPLE done", "<redacted type='aws_access_key'/>"],
      ["aws_access_key", "export AWS_ACCESS_KEY_ID=ASIAIOSFODNN7EXAMPLE done", "<redacted type='aws_access_key'/>"],
      ["github_pat", "token: ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 trailing", "<redacted type='github_pat'/>"],
      ["github_pat", "oauth: gho_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 tail", "<redacted type='github_pat'/>"],
      ["github_pat", "refresh: ghr_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 tail", "<redacted type='github_pat'/>"],
      ["github_pat", "app user: ghu_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 tail", "<redacted type='github_pat'/>"],
      ["openai_key", "Authorization: Bearer sk-ABCDEFGHIJ1234567890abcdef", "<redacted type='openai_key'/>"],
      ["anthropic_key", "key=sk-ant-api03-abcdef1234567890ABCDEF", "<redacted type='anthropic_key'/>"],
      // Split string literals here and below so GitHub's secret-push-protection
      // scanner doesn't flag these fake test fixtures as real secrets.
      ["slack_token", "Slack: " + "xox" + "b-1234567890-0987654321-abcdefghijklmnop", "<redacted type='slack_token'/>"],
      ["jwt", "auth: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.AbCdEf0123456789", "<redacted type='jwt'/>"],
      ["stripe_key", "Stripe " + "sk" + "_live_abcdefghijklmnopqrstuvwx", "<redacted type='stripe_key'/>"],
      [
        "stripe_key",
        "STRIPE_WEBHOOK_SECRET=" + "wh" + "sec_aBcDeFgHiJkLmNoPqRsTuVwXyZ012345 tail",
        "<redacted type='stripe_key'/>",
      ],
      ["google_api_key", "key=AIzaSyA-0123456789abcdefghijklmnopqrstu", "<redacted type='google_api_key'/>"],
    ])("redacts %s", (name, input, marker) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain(marker);
      expect(Object.keys(result.counts)).toEqual([name]);
    });

    // A closing `\b` after a trailing `-` needs a word character to follow, so
    // these keys were missed entirely (Google) or kept their final `-`.
    it.each([
      ["google_api_key", "key=AIzaSyA-0123456789abcdefghijklmnopqrst- tail", "<redacted type='google_api_key'/>"],
      ["google_api_key", '"AIzaSyA-0123456789abcdefghijklmnopqrst-"', "<redacted type='google_api_key'/>"],
      ["openai_key", "key=sk-ABCDEFGHIJ1234567890abcdef- tail", "<redacted type='openai_key'/>"],
      ["anthropic_key", "key=sk-ant-api03-abcdef1234567890ABCDEF- tail", "<redacted type='anthropic_key'/>"],
      [
        "slack_token",
        "Slack: " + "xox" + "b-1234567890-0987654321-abcdefghijklmnop- tail",
        "<redacted type='slack_token'/>",
      ],
      ["jwt", "auth: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.AbCdEf0123456789- tail", "<redacted type='jwt'/>"],
    ])("redacts a %s whose last character is a dash", (name, input, marker) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain(marker);
      expect(result.redacted).not.toContain("-" + " tail");
      expect(result.redacted).not.toMatch(/'\/>-/);
      expect(Object.keys(result.counts)).toEqual([name]);
    });

    // Slack also issues app-level tokens (`xapp-`, Socket Mode) and refresh
    // tokens (`xoxe-`, token rotation); both grant access like a bot token.
    it.each([
      ["app-level", "SLACK_APP_TOKEN=" + "xa" + "pp-1-A0123456789-1234567890123-abcdef0123456789abcdef0123456789"],
      ["refresh", "refresh_token: " + "xo" + "xe-1-My0xLTEyMzQ1Njc4OTAtMTIzNDU2Nzg5MDEyMy1hYmNkZWY"],
    ])("redacts a Slack %s token", (_kind, input) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain("<redacted type='slack_token'/>");
      expect(result.redacted).not.toMatch(/x(?:app|oxe)-1-/);
      expect(Object.keys(result.counts)).toEqual(["slack_token"]);
    });

    // Access tokens of the registries a coding agent talks to; fixtures are
    // split so push protection doesn't flag them.
    it.each([
      ["gitlab_token", "GITLAB_TOKEN=" + "glp" + "at-aBcDeFgHiJkLmNoPqRsT tail"],
      ["gitlab_token", "token " + "glp" + "at-aBcDeFgHiJkLmNoPqRsT_-9.01.0abcdefgh1 tail"],
      ["gitlab_token", "GITLAB_DEPLOY_TOKEN=" + "gl" + "dt-aBcDeFgHiJkLmNoPqRsT tail"],
      ["gitlab_token", "GITLAB_RUNNER_TOKEN=" + "gl" + "rt-aBcDeFgHiJkLmNoPqRsT tail"],
      ["huggingface_token", "HF_TOKEN=" + "h" + "f_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 tail"],
      ["npm_token", "//registry.npmjs.org/:_authToken=" + "np" + "m_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 tail"],
      ["docker_pat", "DOCKER_PAT=" + "dckr_" + "pat_aBcDeFgHiJkLmNoPqRsTuVwXyZ0 tail"],
      ["docker_pat", "docker login -u user -p " + "dckr_" + "pat_aBcDeFgHiJkLmNoPqRsTuVwXyZ0 tail"],
    ])("redacts a %s", (name, input) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain(`<redacted type='${name}'/>`);
      expect(result.redacted).toMatch(/^.*'\/> tail$/);
      expect(result.redacted).not.toMatch(/gl(?:pat|dt|rt)-|hf_a|npm_a|dckr_pat_/);
      expect(Object.keys(result.counts)).toEqual([name]);
    });

    // A PyPI token is the macaroon after `pypi-`; split for push protection too.
    const pypiMacaroon = "AgE" + "IcHlwaS5vcmcCJGQ1ZjE2NzBkLTk0NWUtNGNhYS1iMDhkLTI5ZDc2ZTA1MWQ2YwACKlsz-_9";
    it.each([
      ["password = " + "pyp" + "i-" + pypiMacaroon + " tail"],
      ["UV_PUBLISH_TOKEN=" + "pyp" + "i-" + pypiMacaroon + " tail"],
      ["twine upload -u __token__ -p " + "pyp" + "i-" + pypiMacaroon + " tail"],
    ])("redacts a pypi_token in %s", (input) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain("<redacted type='pypi_token'/> tail");
      expect(result.redacted).not.toContain("AgEIcHlwaS5vcmc");
      expect(Object.keys(result.counts)).toEqual(["pypi_token"]);
    });

    // Databricks PATs (`dapi` + 32 hex) and HashiCorp Vault service/batch
    // tokens (`hvs.` / `hvb.` + base64url). Fixtures are split for push
    // protection too.
    const DATABRICKS_HEX = "0123456789abcdef".repeat(2);
    const VAULT_SERVICE_BODY = "CAESIJ" + "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789_-".repeat(2) + "aBcDeFgHiJkLmNo";
    const VAULT_BATCH_BODY = "AAAAAQ" + "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789_-".repeat(4);
    it.each([
      ["databricks_token", "DATABRICKS_TOKEN=" + "da" + "pi" + DATABRICKS_HEX + " tail"],
      ["databricks_token", "token = " + "da" + "pi" + DATABRICKS_HEX + "-2 tail"],
      ["databricks_token", '{"token_value": "' + "da" + "pi" + DATABRICKS_HEX + '"} tail'],
      ["vault_token", "VAULT_TOKEN=" + "hv" + "s." + VAULT_SERVICE_BODY + " tail"],
      ["vault_token", "token                  " + "hv" + "s." + VAULT_SERVICE_BODY + " tail"],
      ["vault_token", "export VAULT_TOKEN=" + "hv" + "b." + VAULT_BATCH_BODY + " tail"],
    ])("redacts a %s", (name, input) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain(`<redacted type='${name}'/>`);
      expect(result.redacted).toMatch(/'\/>(?:"\})? tail$/);
      expect(result.redacted).not.toMatch(/dapi0123|hv[sb]\.[A-Z]/);
      expect(Object.keys(result.counts)).toEqual([name]);
    });

    it.each([
      "dapi" + "short",
      "the dapi" + "deadbeef helper",
      "da" + "pi" + DATABRICKS_HEX + "ff",
      "hv" + "s." + "short",
      "hv" + "s." + VAULT_SERVICE_BODY.repeat(2),
      "hv" + "b." + "aBcDeFgHiJkLmNo",
    ])("leaves %s alone", (input) => {
      expect(redactSensitive(input, cfg).redacted).toBe(input);
    });

    // Two providers claude-mem's own OpenAI-compatible presets onboard users for
    // (src/shared/openai-compat-presets.ts): the NVIDIA NIM hint says the key
    // starts with `nvapi-`, Runcrate's says `rc_live_`. Neither prefix was
    // claimed by openai_key (`sk-`), so such a key pasted into a session was
    // stored verbatim. Fixtures are split for push protection too.
    const NVAPI_BODY = "aBcDeFgHiJkLmNoPqRsTuVwXyZ" + "0123456789aBcDeFgHiJkLmNoP";
    const RUNCRATE_BODY = "aBcDeFgHiJkLmNoPqRsTuVwXyZ" + "0123456789aBcDeF";
    it.each([
      ["nvidia_nim_key", "CLAUDE_MEM_OPENAI_COMPAT_API_KEY=" + "nva" + "pi-" + NVAPI_BODY + " tail"],
      ["nvidia_nim_key", 'curl -H "Authorization: Bearer ' + "nva" + "pi-" + NVAPI_BODY + '" tail'],
      ["runcrate_key", "OPENAI_COMPAT_API_KEY=" + "rc_" + "live_" + RUNCRATE_BODY + " tail"],
      ["runcrate_key", '{"apiKey":"' + "rc_" + "live_" + RUNCRATE_BODY + '"} tail'],
    ])("redacts a %s", (name, input) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain(`<redacted type='${name}'/>`);
      expect(result.redacted).toMatch(/ tail$/);
      expect(result.redacted).not.toContain("aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789");
      expect(Object.keys(result.counts)).toEqual([name]);
    });

    // Linear and Notion keys; split for push protection too.
    const LINEAR_BODY = "aBcDeFgHiJkLmNoPqRsT" + "uVwXyZ0123456789aBcD";
    const NOTION_BODY = "1234567890aBcDeFgHiJkLmNoPqRsT" + "uVwXyZ0123456789";
    const NOTION_LEGACY_BODY = "aBcDeFgHiJkLmNoPqRsTuVw" + "XyZ0123456789aBcDeFg";
    it.each([
      ["linear_key", "export LINEAR_API_KEY=" + "lin_" + "api_" + LINEAR_BODY + " tail", LINEAR_BODY],
      ["linear_key", 'curl -H "Authorization: ' + "lin_" + "api_" + LINEAR_BODY + '" tail', LINEAR_BODY],
      ["notion_token", "NOTION_TOKEN=" + "nt" + "n_" + NOTION_BODY + " tail", NOTION_BODY],
      ["notion_token", '{"OPENAPI_MCP_HEADERS":"Bearer ' + "nt" + "n_" + NOTION_BODY + '"} tail', NOTION_BODY],
      ["notion_token", "NOTION_API_KEY=" + "sec" + "ret_" + NOTION_LEGACY_BODY + " tail", NOTION_LEGACY_BODY],
    ])("redacts a %s in %s", (name, input, body) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain(`<redacted type='${name}'/>`);
      expect(result.redacted).toMatch(/ tail$/);
      expect(result.redacted).not.toContain(body);
      expect(Object.keys(result.counts)).toEqual([name]);
    });

    it.each([
      "lin_api_short",
      "ntn_short",
      "secret_sauce",
      "the secret_key_base setting",
      "lin_api_" + "aBcDeFgHiJkLmNoPqRsTuVwXyZ",
    ])("leaves %s alone", (input) => {
      expect(redactSensitive(input, cfg).redacted).toBe(input);
    });

    // Groq and xAI API keys; split for push protection too.
    const GROQ_BODY = "aBcDeFgHiJkLmNoPqRsTuVwXyZ" + "0123456789aBcDeFgHiJkLmNoP";
    const XAI_BODY = "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789aBcD" + "eFgHiJkLmNoPqRsTuVwXyZ0123456789aBcDeFgH";
    it.each([
      ["groq_key", "export GROQ_API_KEY=" + "gs" + "k_" + GROQ_BODY + " tail"],
      ["groq_key", 'curl -H "Authorization: Bearer ' + "gs" + "k_" + GROQ_BODY + '" tail'],
      ["xai_key", "XAI_API_KEY=" + "xa" + "i-" + XAI_BODY + " tail"],
      ["xai_key", '{"apiKey":"' + "xa" + "i-" + XAI_BODY + '"} tail'],
    ])("redacts a %s in %s", (name, input) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain(`<redacted type='${name}'/>`);
      expect(result.redacted).toMatch(/ tail$/);
      expect(result.redacted).not.toContain("aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789");
      expect(Object.keys(result.counts)).toEqual([name]);
    });

    it.each(["gsk_short", "xai-short", "the xai-sdk package", "gsk_" + "aBcDeFgHiJkLmNoPqRsTuVwXyZ"])(
      "leaves %s alone",
      (input) => {
        expect(redactSensitive(input, cfg).redacted).toBe(input);
      },
    );

    // Perplexity API keys (`pplx-` + 48 alphanumerics); split for push
    // protection like the fixtures above.
    const PPLX_BODY = "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789" + "AbCdEfGhIjKl";
    it.each([
      ["perplexity_key", "export PERPLEXITY_API_KEY=" + "ppl" + "x-" + PPLX_BODY + " tail"],
      ["perplexity_key", 'curl -H "Authorization: Bearer ' + "ppl" + "x-" + PPLX_BODY + '" tail'],
      ["perplexity_key", '{"api_key":"' + "ppl" + "x-" + PPLX_BODY + '"} tail'],
    ])("redacts a %s in %s", (name, input) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain(`<redacted type='${name}'/>`);
      expect(result.redacted).toMatch(/ tail$/);
      expect(result.redacted).not.toContain("aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789");
      expect(Object.keys(result.counts)).toEqual([name]);
    });

    // Every vendor key printed at the start of a line: the worker scans
    // JSON.stringify(toolResponse), where that newline (or a tab/CR) arrives as
    // the two characters `\n`, which a bare `\b` can't match after. Split
    // literals keep GitHub push protection off these fake fixtures.
    const A36 = "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789";
    const HEX64 = "0123456789abcdef".repeat(4);
    const AFTER_NEWLINE_KEYS: [string, string][] = [
      ["github_pat", "gh" + "p_" + A36],
      ["openai_key", "s" + "k-ABCDEFGHIJ1234567890abcdef"],
      ["anthropic_key", "s" + "k-ant-api03-abcdef1234567890ABCDEF"],
      ["slack_token", "xox" + "b-1234567890-0987654321-abcdefghijklmnop"],
      ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.AbCdEf0123456789"],
      ["stripe_key", "sk" + "_live_abcdefghijklmnopqrstuvwx"],
      ["google_api_key", "AI" + "zaSyA-0123456789abcdefghijklmnopqrstu"],
      ["google_oauth_token", "ya" + "29." + A36],
      ["gitlab_token", "gl" + "pat-" + "aBcDeFgHiJkLmNoPqRsT"],
      ["huggingface_token", "h" + "f_" + "aBcDeFgHiJkLmNoPqRsTuVwXyZ01234567"],
      ["npm_token", "np" + "m_" + A36],
      ["docker_pat", "dckr" + "_pat_" + "aBcDeFgHiJkLmNoPqRsTuVwXyZ0"],
      ["linear_key", "lin_" + "api_" + A36 + "abcd"],
      ["notion_token", "nt" + "n_" + "1234567890" + A36],
      ["sendgrid_key", "S" + "G." + "aBcDeFgHiJkLmNoPqRsTuV" + "." + A36 + "aBcDeFg"],
      ["digitalocean_token", "do" + "p_v1_" + HEX64],
      ["shopify_token", "shp" + "at_" + HEX64.slice(0, 32)],
      ["pypi_token", "py" + "pi-AgE" + A36 + A36],
      ["databricks_token", "da" + "pi" + HEX64.slice(0, 32)],
      ["vault_token", "hv" + "s." + A36.repeat(3)],
      ["nvidia_nim_key", "nv" + "api-" + A36],
      ["runcrate_key", "rc_" + "live_" + A36],
      ["groq_key", "gs" + "k_" + A36 + "aBcDeFgHiJkLmNoP"],
      ["xai_key", "xa" + "i-" + A36 + A36 + "aBcDeFgH"],
      ["perplexity_key", "ppl" + "x-" + A36 + "AbCdEfGhIjKl"],
      ["supabase_token", "sb" + "p_" + HEX64.slice(0, 40)],
      ["sentry_token", "sntr" + "yu_" + HEX64],
    ];
    it.each(AFTER_NEWLINE_KEYS)("redacts a %s printed right after a newline, raw and JSON-escaped", (name, key) => {
      for (const separator of ["\n", "\t", "\r\n"]) {
        const output = `Deployment ready.${separator}${key}`;
        for (const text of [output, JSON.stringify({ stdout: output })]) {
          const result = redactSensitive(text, cfg);
          expect(result.counts[name]).toBe(1);
          expect(result.redacted).not.toContain(key);
        }
        const stored = redactSensitive(JSON.stringify({ stdout: output }), cfg).redacted;
        expect(JSON.parse(stored).stdout).toBe(`Deployment ready.${separator}<redacted type='${name}'/>`);
      }
    });

    it("still leaves a key-shaped run inside a longer word alone", () => {
      const word = "xgh" + "p_" + A36;
      expect(redactSensitive(word, cfg).redacted).toBe(word);
      expect(redactSensitive(JSON.stringify({ stdout: `a ${word}` }), cfg).redacted).toBe(
        JSON.stringify({ stdout: `a ${word}` }),
      );
    });

    // Perplexity model ids share the `pplx-` prefix; their `-`/`.` separators
    // and short bodies keep them out of the 48-alphanumeric key pattern.
    it.each([
      "pplx-embed-v1-4b",
      "pplx-decider-v1.2",
      "the pplx- prefix",
      "pplx_" + "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789AbCdEfGhIjKl",
    ])("leaves %s alone", (input) => {
      expect(redactSensitive(input, cfg).redacted).toBe(input);
    });

    // Supabase and Sentry tokens; split for push protection too.
    const SUPABASE_BODY = "0123456789abcdef0123" + "456789abcdef01234567";
    const SENTRY_USER_BODY = "0123456789abcdef0123456789abcdef" + "0123456789abcdef0123456789abcdef";
    const SENTRY_ORG_PAYLOAD =
      "eyJpYXQiOjE3MDAwMDAwMDAuMDAwMDAwLCJ1cmwiOiJodHRwczovL3NlbnRyeS5pbyIs" + "Im9yZyI6ImV4YW1wbGUtb3JnIn0=";
    const SENTRY_ORG_SECRET = "aBcDeFgHiJkLmNoPqRsTuVwXy" + "Z0123456789+/aBcDe";
    it.each([
      ["supabase_token", "export SUPABASE_ACCESS_TOKEN=" + "sb" + "p_" + SUPABASE_BODY + " tail", SUPABASE_BODY],
      ["supabase_token", '{"env":{"SUPABASE_ACCESS_TOKEN":"' + "sb" + "p_" + SUPABASE_BODY + '"}} tail', SUPABASE_BODY],
      ["sentry_token", "SENTRY_AUTH_TOKEN=" + "sntr" + "yu_" + SENTRY_USER_BODY + " tail", SENTRY_USER_BODY],
      [
        "sentry_token",
        "sentry-cli sourcemaps upload --auth-token " +
          "sntr" +
          "ys_" +
          SENTRY_ORG_PAYLOAD +
          "_" +
          SENTRY_ORG_SECRET +
          " tail",
        SENTRY_ORG_SECRET,
      ],
      [
        "sentry_token",
        "[auth]\ntoken=" + "sntr" + "ys_" + SENTRY_ORG_PAYLOAD + "_" + SENTRY_ORG_SECRET + " tail",
        SENTRY_ORG_PAYLOAD,
      ],
    ])("redacts a %s in %s", (name, input, body) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain(`<redacted type='${name}'/>`);
      expect(result.redacted).toMatch(/ tail$/);
      expect(result.redacted).not.toContain(body);
      expect(Object.keys(result.counts)).toEqual([name]);
    });

    it.each([
      "sbp_short",
      "sntryu_short",
      "sntrys_short_token",
      "sbp_" + "0123456789abcdef0123456789abcdef",
      "sntryu_" + "0123456789abcdef0123456789abcdef",
      "the sntrys_ prefix",
    ])("leaves %s alone", (input) => {
      expect(redactSensitive(input, cfg).redacted).toBe(input);
    });

    // Grafana service account / Cloud tokens and Postman API keys; split for
    // push protection too.
    const GRAFANA_SA_BODY = "aBcDeFgHiJkLmNoP" + "qRsTuVwXyZ012345";
    const GRAFANA_SA_CHECK = "0a1b" + "2c3d";
    const GRAFANA_CLOUD_BODY =
      "eyJvIjoiMTIzNDU2IiwibiI6InN0YWNr" + "LWRlcGxveSIsImsiOiJhQmNEZUZnSGlK" + "a0xtTm9QcVJzVHUifQ==";
    const POSTMAN_ID = "0123456789abcdef" + "01234567";
    const POSTMAN_SECRET = "0123456789abcdef0" + "123456789abcdef01";
    it.each([
      [
        "grafana_token",
        "export GRAFANA_SERVICE_ACCOUNT_TOKEN=" + "gl" + "sa_" + GRAFANA_SA_BODY + "_" + GRAFANA_SA_CHECK + " tail",
        GRAFANA_SA_BODY,
      ],
      [
        "grafana_token",
        'curl -H "Authorization: Bearer ' + "gl" + "sa_" + GRAFANA_SA_BODY + "_" + GRAFANA_SA_CHECK + '" tail',
        GRAFANA_SA_BODY,
      ],
      ["grafana_token", "GRAFANA_CLOUD_TOKEN=" + "gl" + "c_" + GRAFANA_CLOUD_BODY + " tail", GRAFANA_CLOUD_BODY],
      ["postman_key", "POSTMAN_API_KEY=" + "PM" + "AK-" + POSTMAN_ID + "-" + POSTMAN_SECRET + " tail", POSTMAN_SECRET],
      ["postman_key", '{"apiKey": "' + "PM" + "AK-" + POSTMAN_ID + "-" + POSTMAN_SECRET + '"} tail', POSTMAN_SECRET],
    ])("redacts a %s in %s", (name, input, body) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain(`<redacted type='${name}'/>`);
      expect(result.redacted).toMatch(/ tail$/);
      expect(result.redacted).not.toContain(body);
      expect(Object.keys(result.counts)).toEqual([name]);
    });

    it.each([
      "glsa_short",
      "gl" + "sa_" + "aBcDeFgHiJkLmNoP" + "_0a1b2c3d",
      "gl" + "sa_" + "aBcDeFgHiJkLmNoPqRsTuVwXyZ012345" + "_nothexhex",
      "glc_short",
      "the glc_ prefix",
      "PMAK-short",
      "PM" + "AK-" + "0123456789abcdef01234567" + "-0123",
    ])("leaves %s alone", (input) => {
      expect(redactSensitive(input, cfg).redacted).toBe(input);
    });

    // Pulumi access tokens and Doppler personal tokens; split for push
    // protection too.
    const PULUMI_BODY = "0123456789abcdef0123" + "456789abcdef01234567";
    const DOPPLER_BODY = "aBcDeFgHiJkLmNoPqRsTu" + "VwXyZ0123456789aBcDeFg";
    it.each([
      ["pulumi_token", "export PULUMI_ACCESS_TOKEN=" + "pu" + "l-" + PULUMI_BODY + " tail", PULUMI_BODY],
      ["pulumi_token", '{"accessToken": "' + "pu" + "l-" + PULUMI_BODY + '"} tail', PULUMI_BODY],
      ["doppler_token", "DOPPLER_TOKEN=" + "dp" + ".pt." + DOPPLER_BODY + " tail", DOPPLER_BODY],
      ["doppler_token", "doppler configure set token " + "dp" + ".pt." + DOPPLER_BODY + " tail", DOPPLER_BODY],
    ])("redacts a %s in %s", (name, input, body) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain(`<redacted type='${name}'/>`);
      expect(result.redacted).toMatch(/ tail$/);
      expect(result.redacted).not.toContain(body);
      expect(Object.keys(result.counts)).toEqual([name]);
    });

    it.each([
      "pul-short",
      "pu" + "l-" + "0123456789abcdef0123456789abcdef0123456G",
      "pu" + "l-" + "0123456789abcdef0123456789abcdef012345678",
      "dp.pt.short",
      "dp" + ".pt." + "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789aBcDeF",
      "dp" + ".st." + "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789aBcDeFg",
    ])("leaves %s alone", (input) => {
      expect(redactSensitive(input, cfg).redacted).toBe(input);
    });

    // Heroku API keys and Atlassian API tokens; split for push protection too.
    const HEROKU_BODY = "aBcDeFgHiJkLmNoPqRsTuVwXyZ01234" + "56789_-aBcDeFgHiJkLmNoPqRsS";
    const ATLASSIAN_BODY =
      ("xYz0123456789_-aBcDeFgHiJkLmNoPqRsTuVw" + "XyZ0123456789").repeat(3) + "aBcDeFgHiJkLmNoPqRsTuVwXyZ=0A1B2C";
    it.each([
      ["heroku_key", "export HEROKU_API_KEY=" + "HR" + "KU-AA" + HEROKU_BODY + " tail", HEROKU_BODY],
      [
        "heroku_key",
        "machine api.heroku.com login me@example.com password " + "HR" + "KU-AA" + HEROKU_BODY + " tail",
        HEROKU_BODY,
      ],
      ["atlassian_token", "JIRA_API_TOKEN=" + "ATA" + "TT3" + ATLASSIAN_BODY + " tail", ATLASSIAN_BODY],
      ["atlassian_token", "curl -u me@example.com:" + "ATA" + "TT3" + ATLASSIAN_BODY + " tail", ATLASSIAN_BODY],
    ])("redacts a %s in %s", (name, input, body) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain(`<redacted type='${name}'/>`);
      expect(result.redacted).toMatch(/ tail$/);
      expect(result.redacted).not.toContain(body);
      expect(Object.keys(result.counts)).toEqual([name]);
    });

    it.each([
      "HRKU-short",
      "HR" + "KU-AA" + "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789",
      "HR" + "KU-BB" + "aBcDeFgHiJkLmNoPqRsTuVwXyZ01234" + "56789_-aBcDeFgHiJkLmNoPqRs",
      "ATATT3short",
      "ATA" + "TT3" + "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789",
    ])("leaves %s alone", (input) => {
      expect(redactSensitive(input, cfg).redacted).toBe(input);
    });

    it.each([
      "glpat-short",
      "gldt-short",
      "glrt-short",
      "hf_short",
      "npm_short",
      "dckr_pat_short",
      "the hf_transformers module",
      "npm_config_cache=/tmp/x",
      "pypi-AgEshort",
      "pypi-simple index",
    ])("leaves %s alone", (input) => {
      expect(redactSensitive(input, cfg).redacted).toBe(input);
    });

    // Provider API keys that CLIs and `.env` files print; fixtures are split so
    // push protection doesn't flag them.
    it.each([
      [
        "sendgrid_key",
        "SENDGRID_API_KEY=" + "S" + "G.aBcDeFgHiJkLmNoPqRsTuV.aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789_-aBcDe tail",
      ],
      ["digitalocean_token", "DIGITALOCEAN_TOKEN=" + "do" + "p_v1_" + "0123456789abcdef".repeat(4) + " tail"],
      ["digitalocean_token", "refresh_token: " + "do" + "r_v1_" + "fedcba9876543210".repeat(4) + " tail"],
      ["shopify_token", "SHOPIFY_ACCESS_TOKEN=" + "sh" + "pat_" + "0123456789abcdef".repeat(2) + " tail"],
      ["shopify_token", "secret " + "sh" + "pss_" + "ABCDEF0123456789".repeat(2) + " tail"],
    ])("redacts a %s", (name, input) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain(`<redacted type='${name}'/>`);
      expect(result.redacted).toMatch(/^.*'\/> tail$/);
      expect(result.redacted).not.toMatch(/SG\.a|_v1_|shp(?:at|ss)_/);
      expect(Object.keys(result.counts)).toEqual([name]);
    });

    // Google OAuth 2.0 access tokens (`ya29.`), what `gcloud auth
    // print-access-token` and the metadata server print. Split for push
    // protection like the fixtures above.
    it.each([
      ["$ gcloud auth print-access-token\n" + "ya" + "29.a0AfB_byC1x2Y3z4-W5v6U7t8S9r0QpOnMlKjIhGfEdCbA tail"],
      ['curl -H "Authorization: Bearer ' + "ya" + '29.a0AfB_byC1x2Y3z4-W5v6U7t8S9r0QpOnMlKjIhGfEdCbA" tail'],
      ['{"access_token":"' + "ya" + '29.c.Elt0BxAbCdEfGhIjKlMnOpQrStUvWxYz0123456789","expires_in":3599} tail'],
    ])("redacts a google_oauth_token in %s", (input) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain("<redacted type='google_oauth_token'/>");
      expect(result.redacted).toMatch(/ tail$/);
      expect(result.redacted).not.toMatch(/a0AfB_|Elt0Bx/);
      expect(Object.keys(result.counts)).toEqual(["google_oauth_token"]);
    });

    it.each(["ya29.short", "the ya29. prefix"])("leaves %s alone", (input) => {
      expect(redactSensitive(input, cfg).redacted).toBe(input);
    });

    it.each(["SG.short.key", "dop_v1_short", "shpat_short", "the shpat_ prefix"])("leaves %s alone", (input) => {
      expect(redactSensitive(input, cfg).redacted).toBe(input);
    });

    // Incoming webhook URLs hold their secret in the last path segment; only
    // that segment is replaced. Fixtures are split so push protection doesn't
    // flag them.
    const SLACK_SECRET = "aBcDeFgHiJkLmNoP" + "qRsTuVwX";
    const DISCORD_TOKEN = "aBcDeFgHiJkLmNoPqRsTuVwXyZ" + "0123456789_-aBcDeFgHiJkLmNoPqRsTuVwXyZ01234";
    it.each([
      [
        "slack_webhook",
        "SLACK_WEBHOOK_URL=https://" + "hooks.slack" + ".com/services/T01ABCDEF/B02GHIJKL/" + SLACK_SECRET + " tail",
        "SLACK_WEBHOOK_URL=https://hooks.slack.com/services/T01ABCDEF/B02GHIJKL/<redacted type='slack_webhook'/> tail",
      ],
      [
        "slack_webhook",
        "curl -X POST https://" +
          "hooks.slack" +
          ".com/workflows/T01ABCDEF/A02GHIJKL/123456789012345678/" +
          SLACK_SECRET +
          " tail",
        "curl -X POST https://hooks.slack.com/workflows/T01ABCDEF/A02GHIJKL/123456789012345678/<redacted type='slack_webhook'/> tail",
      ],
      [
        "discord_webhook",
        '{"url":"https://' + "discord" + ".com/api/webhooks/123456789012345678/" + DISCORD_TOKEN + '"} tail',
        `{"url":"https://discord.com/api/webhooks/123456789012345678/<redacted type='discord_webhook'/>"} tail`,
      ],
      [
        "discord_webhook",
        "https://" + "canary.discordapp" + ".com/api/v10/webhooks/123456789012345678/" + DISCORD_TOKEN + " tail",
        "https://canary.discordapp.com/api/v10/webhooks/123456789012345678/<redacted type='discord_webhook'/> tail",
      ],
      // DNS host names are case-insensitive, so an upper-case host still posts.
      [
        "slack_webhook",
        "https://" + "HOOKS.Slack" + ".COM/services/T01ABCDEF/B02GHIJKL/" + SLACK_SECRET,
        "https://HOOKS.Slack.COM/services/T01ABCDEF/B02GHIJKL/<redacted type='slack_webhook'/>",
      ],
      [
        "discord_webhook",
        "https://" + "Discord" + ".com/api/webhooks/123456789012345678/" + DISCORD_TOKEN,
        "https://Discord.com/api/webhooks/123456789012345678/<redacted type='discord_webhook'/>",
      ],
    ])("redacts the secret of a %s URL", (name, input, expected) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toBe(expected);
      expect(Object.keys(result.counts)).toEqual([name]);
    });

    it.each([
      "https://hooks.slack.com/services/T01ABCDEF/B02GHIJKL/short",
      "https://hooks.slack.com/services/",
      "https://discord.com/api/webhooks/123456789012345678/short",
      "https://discord.com/api/webhooks/123456789012345678",
      "https://example.com/services/T01ABCDEF/B02GHIJKL/" + "aBcDeFgHiJkLmNoPqRsTuVwX",
      // The provider host inside another URL's path is not a webhook host.
      "https://example.com/" + "hooks.slack" + ".com/services/T01ABCDEF/B02GHIJKL/" + "aBcDeFgHiJkLmNoPqRsTuVwX",
      "https://example.com/proxy/" +
        "discord" +
        ".com/api/webhooks/123456789012345678/" +
        "aBcDeFgHiJkLmNoPqRsTuVwXyZ" +
        "0123456789_-aBcDeFgHiJkLmNoPqRsTuVwXyZ01234",
      "https://mirror." + "hooks.slack" + ".com.example.net/x",
    ])("leaves %s alone", (input) => {
      expect(redactSensitive(input, cfg).redacted).toBe(input);
    });

    // A password in a URL's userinfo is what `git remote -v` and a DATABASE_URL
    // print; only the password is replaced.
    it.each([
      [
        "postgres://app:hunter2pass@db.internal:5432/prod",
        "postgres://app:<redacted type='url_credentials'/>@db.internal:5432/prod",
      ],
      [
        "origin https://alice:s3cr3t%21x@git.example.com/org/repo.git (fetch)",
        "origin https://alice:<redacted type='url_credentials'/>@git.example.com/org/repo.git (fetch)",
      ],
      ["redis://:hunter2pass@localhost:6379/0", "redis://:<redacted type='url_credentials'/>@localhost:6379/0"],
      // A vendor-shaped start must not split the password and leave the rest visible.
      [
        "https://app:" + "cm_" + "pro_abcdefgh!suffix@host/repo",
        "https://app:<redacted type='url_credentials'/>@host/repo",
      ],
      [
        '{"url":"mongodb+srv://u:p4ss.w0rd@c0.example.net/db"}',
        `{"url":"mongodb+srv://u:<redacted type='url_credentials'/>@c0.example.net/db"}`,
      ],
    ])("redacts only the password of %s", (input, expected) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toBe(expected);
      expect(Object.keys(result.counts)).toEqual(["url_credentials"]);
    });

    it.each([
      "https://example.com:8080/path",
      "https://user@example.com/repo.git",
      "http://localhost:3000/@scope/pkg",
      "postgres://app:${DB_PASS}@db/prod",
      "postgres://app:<password>@db/prod",
    ])("leaves %s alone", (input) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toBe(input);
      expect(result.counts.url_credentials).toBeUndefined();
    });

    it("still requires a Google key to end after its 35 characters", () => {
      const result = redactSensitive("AIzaSyA-0123456789abcdefghijklmnopqrstuv", cfg);
      expect(result.counts.google_api_key).toBeUndefined();
    });

    it("redacts a full PEM private key block", () => {
      const input = `text before
-----BEGIN RSA PRIVATE KEY-----
MIIEowIBAAKCAQEAxxxx
yyyy
-----END RSA PRIVATE KEY-----
text after`;
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain("<redacted type='private_key_pem'/>");
      expect(result.redacted).toContain("text before");
      expect(result.redacted).toContain("text after");
      expect(result.counts.private_key_pem).toBe(1);
    });

    it("redacts a PGP private key block and an encrypted PKCS#8 key", () => {
      const pgp =
        "-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nlQOYBF8wP0sBCADH\n=abcd\n-----END PGP PRIVATE KEY BLOCK-----";
      const pkcs8 = "-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIFHDBOBgkqhkiG\n-----END ENCRYPTED PRIVATE KEY-----";
      for (const block of [pgp, pkcs8]) {
        const result = redactSensitive(`text before\n${block}\ntext after`, cfg);
        expect(result.redacted).toBe("text before\n<redacted type='private_key_pem'/>\ntext after");
        expect(result.counts.private_key_pem).toBe(1);
      }
    });

    it("redacts aws_secret_key only when anchored to AWS_SECRET_ACCESS_KEY", () => {
      const anchored = "AWS_SECRET_ACCESS_KEY=abcdefghijklmnopqrstuvwxyz0123456789ABCD";
      const r1 = redactSensitive(anchored, cfg);
      expect(r1.counts.aws_secret_key).toBe(1);

      const standalone = "random base64 abcdefghijklmnopqrstuvwxyz0123456789ABCD here";
      const r2 = redactSensitive(standalone, cfg);
      expect(r2.counts.aws_secret_key).toBeUndefined();
    });

    it("redacts aws_secret_key under the lowercase key of the AWS credentials file", () => {
      const credentials =
        "[default]\naws_access_key_id = AKIAIOSFODNN7EXAMPLE\naws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\n";
      const result = redactSensitive(credentials, cfg);
      expect(result.redacted).toBe(
        "[default]\naws_access_key_id = <redacted type='aws_access_key'/>\naws_secret_access_key = <redacted type='aws_secret_key'/>\n",
      );

      const sdkArgument = "boto3.client('s3', aws_secret_access_key='wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')";
      expect(redactSensitive(sdkArgument, cfg).counts.aws_secret_key).toBe(1);
    });

    it("redacts the SecretAccessKey of aws sts JSON output", () => {
      const marker = "<redacted type='aws_secret_key'/>";
      const stsJson =
        '{"Credentials": {"AccessKeyId": "ASIAIOSFODNN7EXAMPLE", "SecretAccessKey": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "Expiration": "2026-10-26T00:00:00Z"}}';
      const result = redactSensitive(stsJson, cfg);
      expect(result.redacted).toBe(
        `{"Credentials": {"AccessKeyId": "<redacted type='aws_access_key'/>", "SecretAccessKey": "${marker}", "Expiration": "2026-10-26T00:00:00Z"}}`,
      );
      expect(result.counts.aws_secret_key).toBe(1);

      // JSON-escaped, as the worker scans JSON.stringify(toolInput), and the
      // env-style key written as a JSON property.
      expect(redactSensitive(JSON.stringify(stsJson), cfg).counts.aws_secret_key).toBe(1);
      expect(
        redactSensitive('{"AWS_SECRET_ACCESS_KEY": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"}', cfg).redacted,
      ).toBe(`{"AWS_SECRET_ACCESS_KEY": "${marker}"}`);
    });

    it("redacts a SecretAccessKey value stored apart from its key", () => {
      const secret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
      const marker = "<redacted type='aws_secret_key'/>";
      expect(redactJsonStrings({ Credentials: { SecretAccessKey: secret } }, cfg)).toEqual({
        Credentials: { SecretAccessKey: marker },
      });
      expect(redactJsonStrings({ env: { AWS_SECRET_ACCESS_KEY: secret } }, cfg)).toEqual({
        env: { AWS_SECRET_ACCESS_KEY: marker },
      });
      expect(redactJsonStrings({ SecretAccessKey: "changeme" }, cfg)).toEqual({
        SecretAccessKey: "changeme",
      });
      const disabled = {
        enabled: true,
        disabledBuiltinPatterns: ["aws_secret_key"],
      };
      expect(redactJsonStrings({ SecretAccessKey: secret }, disabled)).toEqual({
        SecretAccessKey: secret,
      });
    });

    it("redacts the AWS session token of temporary credentials", () => {
      const token =
        "IQoJb3JpZ2luX2VjEJr//////////wEaCXVzLWVhc3QtMSJHMEUCIQDexample+sessiontokenvalue0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij==";
      const marker = "<redacted type='aws_session_token'/>";

      const env = `export AWS_SESSION_TOKEN=${token}\n`;
      expect(redactSensitive(env, cfg).redacted).toBe(`export AWS_SESSION_TOKEN=${marker}\n`);

      const credentials = `[default]\naws_session_token = ${token}\n`;
      expect(redactSensitive(credentials, cfg).redacted).toBe(`[default]\naws_session_token = ${marker}\n`);

      const stsJson = `{"Credentials": {"SessionToken": "${token}", "Expiration": "2026-10-26T00:00:00Z"}}`;
      const result = redactSensitive(stsJson, cfg);
      expect(result.redacted).toBe(
        `{"Credentials": {"SessionToken": "${marker}", "Expiration": "2026-10-26T00:00:00Z"}}`,
      );
      expect(result.counts.aws_session_token).toBe(1);

      // JSON-escaped, as the worker scans JSON.stringify(toolInput).
      expect(redactSensitive(JSON.stringify(stsJson), cfg).counts.aws_session_token).toBe(1);

      // Short placeholders and unanchored base64 stay as written.
      expect(redactSensitive("AWS_SESSION_TOKEN=changeme", cfg).counts.aws_session_token).toBeUndefined();
      expect(redactSensitive(`random ${token} here`, cfg).counts.aws_session_token).toBeUndefined();
    });

    describe("AWS session token in structured payloads (generic patterns off)", () => {
      const token =
        "IQoJb3JpZ2luX2VjEJr//////////wEaCXVzLWVhc3QtMSJHMEUCIQDexample+sessiontokenvalue0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij==";
      const marker = "<redacted type='aws_session_token'/>";

      it("redacts a nested SessionToken value stored apart from its key", () => {
        const event = {
          Credentials: {
            AccessKeyId: "not-a-key",
            SessionToken: token,
            Expiration: "2026-10-26T00:00:00Z",
          },
        };
        expect(redactJsonStrings(event, cfg)).toEqual({
          Credentials: {
            AccessKeyId: "not-a-key",
            SessionToken: marker,
            Expiration: "2026-10-26T00:00:00Z",
          },
        });
      });

      it("redacts aws_session_token and AWS_SESSION_TOKEN keys", () => {
        expect(redactJsonStrings({ profile: { aws_session_token: token } }, cfg)).toEqual({
          profile: { aws_session_token: marker },
        });
        expect(redactJsonStrings({ env: { AWS_SESSION_TOKEN: token } }, cfg)).toEqual({
          env: { AWS_SESSION_TOKEN: marker },
        });
      });

      it("keeps a short value under the same key as written", () => {
        expect(redactJsonStrings({ SessionToken: "changeme" }, cfg)).toEqual({
          SessionToken: "changeme",
        });
      });

      it("keeps the value as written when aws_session_token is a disabled built-in", () => {
        const disabled = {
          enabled: true,
          disabledBuiltinPatterns: ["aws_session_token"],
        };
        expect(redactJsonStrings({ SessionToken: token }, disabled)).toEqual({
          SessionToken: token,
        });
      });
    });

    it("does NOT match near-miss strings", () => {
      const negatives = [
        "sk-short", // openai_key too short
        "AKIA12345", // aws_access_key too short
        "ghp_short", // github_pat too short
        "whsec_xxx", // stripe_key webhook placeholder under the 32-char floor
        "eyJhbGciOiJIUzI1NiJ9 some text", // jwt missing 2nd/3rd segment
        "-----BEGIN PUBLIC KEY-----\nfoo\n-----END PUBLIC KEY-----", // PEM but not PRIVATE
      ];
      for (const input of negatives) {
        const result = redactSensitive(input, cfg);
        expect(Object.keys(result.counts)).toHaveLength(0);
      }
    });
  });

  // Issue #4745: the vendor-shaped built-ins missed generic credentials such as

  // `password=…`, `*_TOKEN=…` / `*_SECRET=…` / `*_API_KEY=…` and

  // `Authorization: Bearer …`. The generic built-ins run AFTER every vendor

  // pattern, so a vendor-shaped value keeps its specific marker (pinned by the

  // `Authorization: Bearer sk-…` case above).

  describe("redactSensitive generic built-in patterns", () => {
    const cfg = { enabled: true, genericEnabled: true };

    it.each([
      ["shell assignment", "login password=Hunter22Example done", "Hunter22Example"],
      ["yaml value", "db_password: hunter22Example", "hunter22Example"],
      ["json style", '{"password": "hunter22Example"}', "hunter22Example"],
      ["quoted shell value", "set DB_PASSWD='hunter22Example' here", "hunter22Example"],
      ["uppercase key", "DB_PASSWORD=Sup3rSecretValue", "Sup3rSecretValue"],
    ])("generic_password redacts a %s", (_style, input, secret) => {
      const result = redactSensitive(input, cfg);
      expect(result.counts.generic_password).toBe(1);
      expect(result.redacted).not.toContain(secret);
    });

    it.each([
      ["json style", '{"client_secret": "GOCSPXabc12345"}', "GOCSPXabc12345"],
      ["shell export", "export AUTH_TOKEN=abc12345defghi", "abc12345defghi"],
      ["yaml value", "MY_API_KEY: uvwxyz123456", "uvwxyz123456"],
      // Bare key names, which redactJsonStrings already pairs as structured
      // keys, but only in config-shaped positions (see the code lookalikes below).
      ["bare api_key", "api_key=uvwxyz123456", "uvwxyz123456"],
      ["bare export secret", "export secret=uvwxyz123456", "uvwxyz123456"],
      ["bare query token", "curl https://x.test/api?token=abc12345defghi", "abc12345defghi"],
      ["bare json secret", '{"secret": "GOCSPXabc12345"}', "GOCSPXabc12345"],
      ["bare escaped json token", String.raw`{\"token\": \"abc12345defghi\"}`, "abc12345defghi"],
      ["bare yaml token", "token: abc12345defghi", "abc12345defghi"],
      ["bare nested yaml token", "auth:\n  token: abc12345defghi\n  user: me", "abc12345defghi"],
      ["bare escaped yaml token", String.raw`auth:\n  token: abc12345defghi\n`, "abc12345defghi"],
      ["bare --token= flag", "cli login --token=abc12345defghi", "abc12345defghi"],
      ["bare --api-key flag", "cli login --api-key abc12345defghi", "abc12345defghi"],
      ["prefixed --auth-token flag", "npm publish --auth-token abc12345defghi", "abc12345defghi"],
      ["prefixed --client-secret= flag", "az login --client-secret=abc12345defghi", "abc12345defghi"],
      ["prefixed --hf-token flag", "cli download --hf-token abc12345defghi", "abc12345defghi"],
    ])("generic_token redacts a %s", (_style, input, secret) => {
      // The worker scans tool output as JSON.stringify(response), so each
      // position must also hold as the start of a stringified value.
      for (const text of [input, JSON.stringify({ stdout: input })]) {
        const result = redactSensitive(text, cfg);
        expect(result.counts.generic_token).toBe(1);
        expect(result.redacted).not.toContain(secret);
      }
    });

    it.each([
      ["in a curl header", 'curl -H "Authorization: Bearer abc12345defghi" https://x', "abc12345defghi"],
      ["lowercase header", "authorization: bearer ABCDEFGH123456", "ABCDEFGH123456"],
    ])("bearer_token redacts a %s", (_style, input, secret) => {
      const result = redactSensitive(input, cfg);
      expect(result.counts.bearer_token).toBe(1);
      expect(result.redacted).not.toContain(secret);
    });

    it.each([
      ["in a curl header", 'curl -H "Authorization: Basic dXNlcjpodW50ZXIy" https://x', "dXNlcjpodW50ZXIy"],
      ["lowercase header", "proxy-authorization: basic YWxhZGRpbjpvcGVuc2VzYW1l", "YWxhZGRpbjpvcGVuc2VzYW1l"],
    ])("basic_auth redacts a %s", (_style, input, secret) => {
      for (const text of [input, JSON.stringify({ stdout: input })]) {
        const result = redactSensitive(text, cfg);
        expect(result.counts.basic_auth).toBe(1);
        expect(result.redacted).not.toContain(secret);
      }
    });

    it("basic_auth leaves prose and short or numeric values alone", () => {
      for (const text of [
        "Basic configuration is covered below",
        "Authorization: Basic",
        "Authorization: Basic 12345678",
      ]) {
        expect(redactSensitive(text, cfg).redacted).toBe(text);
      }
    });

    it("does NOT redact numeric, short or non-secret lookalikes", () => {
      const inputs = [
        "password=12345678", // purely numeric
        "password=abc", // under the 8-char minimum
        "max_tokens=4096", // `_TOKENS`, not `*_TOKEN`
        "tokens=abcdefghij", // `tokens`, not `token`
        "csrftoken=abcdefghij", // no `_` before `token`, as for structured keys
        "--token-file /home/me/token.txt", // the flag names a file, not the token
        "--max-tokens abcdefghij", // `tokens`, not `token`
        "nosecret=abcdefghij",
        // Source code that names a bare token/secret: only config-shaped
        // positions (quoted JSON keys, env assignments, flags, yaml lines)
        // count for the bare key names.
        "const token = getToken();",
        "token: TokenType;",
        "interface Auth {\n  token: TokenType;\n  secret: SecretValue;\n}",
        "secret = process.env.SECRET",
        "let token = req.headers.authorization",
        "the next token: undefined",
        'headers = {"token": api_token_value}',
        "if (x) token=getAuthToken()",
        "max_password_length=32", // the key merely contains "password"
        "Bearer 12345678", // numeric, and not anchored to Authorization
        "AUTH_TOKEN=short", // under the minimum
        "PWD=/Users/x/project", // the working directory, not a password
        "OLDPWD=/tmp/a",
        'declare -x PWD="/home/someone/projects/app"',
      ];
      for (const input of inputs.flatMap((raw) => [raw, JSON.stringify({ stdout: raw })])) {
        const result = redactSensitive(input, cfg);
        expect(result.redacted).toBe(input);
        expect(Object.keys(result.counts)).toHaveLength(0);
      }
    });

    it("still redacts a vendor-shaped value with only its specific marker", () => {
      const result = redactSensitive("Authorization: Bearer sk-ABCDEFGHIJ1234567890abcdef", cfg);
      expect(Object.keys(result.counts)).toEqual(["openai_key"]);
    });

    it("lets a generic built-in be disabled by name while vendor patterns stay on", () => {
      const result = redactSensitive("password=Hunter22Example AKIAIOSFODNN7EXAMPLE", {
        enabled: true,
        genericEnabled: true,
        disabledBuiltinPatterns: ["generic_password"],
      });
      expect(result.redacted).toContain("Hunter22Example");
      expect(result.counts.generic_password).toBeUndefined();
      expect(result.counts.aws_access_key).toBe(1);
    });

    it("is idempotent on its own markers", () => {
      const r1 = redactSensitive("echo password=Hunter22Example", cfg);
      expect(r1.counts.generic_password).toBe(1);
      const r2 = redactSensitive(r1.redacted, cfg);
      expect(r2.redacted).toBe(r1.redacted);
      expect(r2.counts).toEqual({});
    });

    it("redacts generic credentials flowing through redactJsonStrings", () => {
      const payload = {
        tool_input: { command: "echo password=Hunter22Example" },
      };
      const result = redactJsonStrings(payload, cfg);
      expect(JSON.stringify(result)).not.toContain("Hunter22Example");
    });

    it("redacts DB_PWD-style keys", () => {
      const result = redactSensitive("MYSQL_PWD=Hunter22Example mysql -u root", cfg);
      expect(result.counts.generic_password).toBe(1);
      expect(result.redacted).not.toContain("Hunter22Example");
    });

    // The worker scans stripMemoryTags(JSON.stringify(toolInput)), so quotes
    // inside a command arrive backslash-escaped.
    it.each([
      [
        "escaped shell quotes",
        { command: 'echo DB_PASSWORD="Sup3rSecretValue"' },
        "Sup3rSecretValue",
        "generic_password",
      ],
      [
        "escaped JSON body",
        { command: `curl -d '{"password":"Hunter22Example"}'` },
        "Hunter22Example",
        "generic_password",
      ],
      [
        "escaped JSON token",
        { command: `curl -d '{"client_secret": "GOCSPXabc12345"}'` },
        "GOCSPXabc12345",
        "generic_token",
      ],
      ["escaped bearer", { headers: { Authorization: "Bearer abc12345defghi" } }, "abc12345defghi", "bearer_token"],
    ])("redacts inside a JSON-stringified payload: %s", (_style, payload, secret, name) => {
      const serialized = JSON.stringify(payload);
      const result = redactSensitive(serialized, cfg);
      expect(result.counts[name]).toBe(1);
      expect(result.redacted).not.toContain(secret);
      expect(() => JSON.parse(result.redacted)).not.toThrow();
    });

    it("is off unless genericEnabled is set, while the vendor patterns stay on", () => {
      const input = "password=Hunter22Example AUTH_TOKEN=abc12345defghi AKIAIOSFODNN7EXAMPLE";
      const result = redactSensitive(input, { enabled: true });
      expect(result.redacted).toContain("Hunter22Example");
      expect(result.redacted).toContain("abc12345defghi");
      expect(Object.keys(result.counts)).toEqual(["aws_access_key"]);
      expect(JSON.stringify(redactJsonStrings({ client_secret: "GOCSPXabc12345" }, { enabled: true }))).toContain(
        "GOCSPXabc12345",
      );
    });

    it("redacts a credential-named key whose value sits apart from it (structured events)", () => {
      const event = {
        client_secret: "GOCSPXabc12345",
        nested: [{ db_password: "Hunter22Example" }],
        token: "abc12345defghi",
      };
      const result = redactJsonStrings(event, cfg) as typeof event;
      expect(result.client_secret).toBe("<redacted type='generic_token'/>");
      expect(result.nested[0].db_password).toBe("<redacted type='generic_password'/>");
      expect(result.token).toBe("<redacted type='generic_token'/>");
    });

    it("redacts the bearer token of an Authorization header object (structured events)", () => {
      const event = {
        request: {
          headers: {
            Authorization: "Bearer abc12345defghi",
            accept: "application/json",
          },
        },
        authorization: "bearer ABCDEFGH123456",
      };
      const result = redactJsonStrings(event, cfg) as typeof event;
      expect(result.request.headers.Authorization).toBe("Bearer <redacted type='bearer_token'/>");
      expect(result.request.headers.accept).toBe("application/json");
      expect(result.authorization).toBe("bearer <redacted type='bearer_token'/>");
    });

    it.each([
      ["trailing whitespace", "Bearer abc12345defghi \n", "Bearer <redacted type='bearer_token'/> \n"],
      ["leading whitespace", "  Bearer abc12345defghi", "  Bearer <redacted type='bearer_token'/>"],
      [
        "text after the token",
        'Bearer abc12345defghi, realm="api"',
        "Bearer <redacted type='bearer_token'/>, realm=\"api\"",
      ],
    ])("redacts an Authorization header object value with %s", (_style, value, expected) => {
      const result = redactJsonStrings({ headers: { Authorization: value } }, cfg) as {
        headers: { Authorization: string };
      };
      expect(result.headers.Authorization).toBe(expected);
      expect(redactSensitive(`Authorization: ${value}`, cfg).redacted).toBe(`Authorization: ${expected}`);
    });

    it("redacts the Basic credentials of an Authorization header object (structured events)", () => {
      const event = {
        headers: {
          Authorization: "Basic dXNlcjpodW50ZXIy",
          accept: "application/json",
        },
      };
      const result = redactJsonStrings(event, cfg) as typeof event;
      expect(result.headers.Authorization).toBe("Basic <redacted type='basic_auth'/>");
      expect(result.headers.accept).toBe("application/json");
      const off = { ...cfg, disabledBuiltinPatterns: ["basic_auth"] };
      expect(redactJsonStrings(event, off)).toEqual(event);
      expect(redactJsonStrings(event, { enabled: true })).toEqual(event);
    });

    it.each([
      ["Basic", "Basic dXNlcjpodW50ZXIy", "Basic <redacted type='basic_auth'/>"],
      ["Bearer", "Bearer abc12345defghi", "Bearer <redacted type='bearer_token'/>"],
    ])(
      "redacts the %s credentials of a Proxy-Authorization header object (structured events)",
      (_scheme, value, expected) => {
        for (const key of ["Proxy-Authorization", "proxy-authorization"]) {
          expect(redactJsonStrings({ [key]: value }, cfg)).toEqual({
            [key]: expected,
          });
          expect(redactJsonStrings({ [key]: value }, { enabled: true })).toEqual({
            [key]: value,
          });
        }
      },
    );

    it("leaves non-secret or opted-out Authorization header values alone", () => {
      expect(redactJsonStrings({ Authorization: "Bearer 12345678" }, cfg)).toEqual({
        Authorization: "Bearer 12345678",
      });
      expect(redactJsonStrings({ Authorization: "Basic" }, cfg)).toEqual({
        Authorization: "Basic",
      });
      expect(redactJsonStrings({ note: "Bearer abc12345defghi" }, cfg)).toEqual({
        note: "Bearer abc12345defghi",
      });
      const off = { ...cfg, disabledBuiltinPatterns: ["bearer_token"] };
      expect(redactJsonStrings({ Authorization: "Bearer abc12345defghi" }, off)).toEqual({
        Authorization: "Bearer abc12345defghi",
      });
      expect(redactJsonStrings({ Authorization: "Bearer abc12345defghi" }, { enabled: true })).toEqual({
        Authorization: "Bearer abc12345defghi",
      });
      expect(redactJsonStrings({ Authorization: "Bearer sk-ABCDEFGHIJ1234567890abcdef" }, cfg)).toEqual({
        Authorization: "Bearer <redacted type='openai_key'/>",
      });
    });

    it("pairs the same password key spellings as the text pattern (structured events)", () => {
      const event = {
        env: { MYSQL_PWD: "Hunter22Example", PGPASSWORD: "Sup3rSecretValue" },
        dbPassword: "Hunter22Example",
        PWD: "/home/user/project",
      };
      const result = redactJsonStrings(event, cfg) as typeof event;
      expect(result.env.MYSQL_PWD).toBe("<redacted type='generic_password'/>");
      expect(result.env.PGPASSWORD).toBe("<redacted type='generic_password'/>");
      expect(result.dbPassword).toBe("<redacted type='generic_password'/>");
      expect(result.PWD).toBe("/home/user/project");
      for (const [key, value] of [
        ["MYSQL_PWD", "Hunter22Example"],
        ["PGPASSWORD", "Sup3rSecretValue"],
        ["dbPassword", "Hunter22Example"],
      ]) {
        expect(redactSensitive(`${key}=${value}`, cfg).counts.generic_password).toBe(1);
      }
    });

    it("leaves non-secret values under credential-named keys alone", () => {
      const event = {
        max_tokens: "abcdefghij",
        password: "12345678",
        session_token: "short",
        api_key: "sk-ABCDEFGHIJ1234567890abcdef",
      };
      const result = redactJsonStrings(event, cfg) as typeof event;
      expect(result.max_tokens).toBe("abcdefghij");
      expect(result.password).toBe("12345678");
      expect(result.session_token).toBe("short");
      expect(result.api_key).toBe("<redacted type='openai_key'/>");
      const disabled = redactJsonStrings(
        { client_secret: "GOCSPXabc12345" },
        { ...cfg, disabledBuiltinPatterns: ["generic_token"] },
      );
      expect(disabled.client_secret).toBe("GOCSPXabc12345");
    });

    it("stays linear on long whitespace runs (no quadratic lookbehind)", () => {
      const measure = (padding: number) => {
        const padded = `password=${" ".repeat(padding)}AWS_SECRET_ACCESS_KEY${" ".repeat(padding)}=x`;
        const started = performance.now();
        redactSensitive(padded, cfg);
        return performance.now() - started;
      };
      measure(2_500);
      const small: number[] = [];
      const large: number[] = [];
      // 4x the padding: linear is ~4x the time, quadratic ~16x, so a noisy CI VM still lands clearly on one side
      for (let i = 0; i < 5; i++) {
        small.push(measure(10_000));
        large.push(measure(40_000));
      }
      expect(Math.min(...large) / Math.min(...small)).toBeLessThan(8);
    });
  });

  describe("redactSensitive custom patterns", () => {
    it("applies a valid custom pattern", () => {
      const result = redactSensitive("reference: INTERNAL-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 done", {
        enabled: true,
        customPatterns: [{ name: "company_token", regex: "INTERNAL-[A-Z0-9]{32}" }],
      });
      expect(result.redacted).toContain("<redacted type='company_token'/>");
      expect(result.counts.company_token).toBe(1);
    });

    it("runs custom patterns BEFORE built-ins (custom wins on overlap)", () => {
      // Custom pattern shadows the AKIA prefix
      const result = redactSensitive("override AKIAIOSFODNN7EXAMPLE end", {
        enabled: true,
        customPatterns: [{ name: "my_aws", regex: "AKIA[0-9A-Z]{16}" }],
      });
      expect(result.redacted).toContain("<redacted type='my_aws'/>");
      expect(result.counts.my_aws).toBe(1);
      expect(result.counts.aws_access_key).toBeUndefined();
    });

    it("skips a custom pattern with an invalid regex without throwing", () => {
      const result = redactSensitive("AKIAIOSFODNN7EXAMPLE here", {
        enabled: true,
        customPatterns: [
          { name: "broken", regex: "(unclosed[group" },
          { name: "ok", regex: "here" },
        ],
      });
      expect(result.redacted).toContain("<redacted type='ok'/>");
      expect(result.redacted).toContain("<redacted type='aws_access_key'/>");
      expect(result.counts.broken).toBeUndefined();
    });

    it("skips a custom pattern with empty/missing name", () => {
      const result = redactSensitive("AKIAIOSFODNN7EXAMPLE foo", {
        enabled: true,
        customPatterns: [{ name: "", regex: "foo" }],
      });
      expect(result.redacted).toContain("<redacted type='aws_access_key'/>");
      expect(result.redacted).toContain("foo"); // unredacted because pattern was skipped
    });
  });

  describe("redactSensitive robustness", () => {
    it("fails closed on an input over the 1M-char cap: the whole field becomes an oversize marker", () => {
      const huge = "a".repeat(1024 * 1024 + 1);
      const result = redactSensitive(huge + " AKIAIOSFODNN7EXAMPLE", {
        enabled: true,
      });
      expect(result.redacted).toBe(OVERSIZE_MARKER);
      expect(result.redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
      expect(result.oversize).toBe(true);
      expect(result.counts).toEqual({ oversize: 1 });
    });

    it("redacts every match, with no cap that would let the tail through", () => {
      const oneKey = "AKIAIOSFODNN7EXAMPLE ";
      const input = oneKey.repeat(500);
      const result = redactSensitive(input, { enabled: true });
      const placeholderCount = (result.redacted.match(/<redacted type='aws_access_key'\/>/g) ?? []).length;
      expect(placeholderCount).toBe(500);
      expect(result.redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
      expect(result.counts.aws_access_key).toBe(500);
    });

    it("detects raw and XML-escaped markers so prompts explain them only when present", () => {
      expect(hasRedactionMarker("key <redacted type='jwt'/> here")).toBe(true);
      expect(hasRedactionMarker("key &lt;redacted type=&apos;jwt&apos;/&gt; here")).toBe(true);
      expect(hasRedactionMarker("nothing redacted")).toBe(false);
    });

    it("is idempotent: running twice produces the same output", () => {
      const input = "a AKIAIOSFODNN7EXAMPLE b ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 c";
      const r1 = redactSensitive(input, { enabled: true });
      const r2 = redactSensitive(r1.redacted, { enabled: true });
      expect(r2.redacted).toBe(r1.redacted);
      expect(r2.counts).toEqual({});
    });
  });

  describe("loadRedactionConfig", () => {
    function settingsFrom(overrides: Record<string, string>): any {
      return {
        CLAUDE_MEM_REDACT_ENABLED: "false",
        CLAUDE_MEM_REDACT_DISABLED_BUILTINS: "",
        CLAUDE_MEM_REDACT_CUSTOM_PATTERNS: "[]",
        CLAUDE_MEM_REDACT_LOG_MATCHES: "false",
        ...overrides,
      };
    }

    it("parses enabled and logMatches as booleans", () => {
      const cfg = loadRedactionConfig(
        settingsFrom({
          CLAUDE_MEM_REDACT_ENABLED: "true",
          CLAUDE_MEM_REDACT_LOG_MATCHES: "true",
        }),
      );
      expect(cfg.enabled).toBe(true);
      expect(cfg.logMatches).toBe(true);
    });

    it("keeps the generic group off by default and on with CLAUDE_MEM_REDACT_GENERIC_ENABLED=true", () => {
      expect(loadRedactionConfig(settingsFrom({ CLAUDE_MEM_REDACT_ENABLED: "true" })).genericEnabled).toBe(false);
      expect(loadRedactionConfig(settingsFrom({ CLAUDE_MEM_REDACT_GENERIC_ENABLED: "true" })).genericEnabled).toBe(
        true,
      );
    });

    it("splits CSV of disabled built-ins", () => {
      const cfg = loadRedactionConfig(
        settingsFrom({
          CLAUDE_MEM_REDACT_DISABLED_BUILTINS: "jwt, slack_token ,  ",
        }),
      );
      expect(cfg.disabledBuiltinPatterns).toEqual(["jwt", "slack_token"]);
    });

    it("parses customPatterns as JSON", () => {
      const cfg = loadRedactionConfig(
        settingsFrom({
          CLAUDE_MEM_REDACT_CUSTOM_PATTERNS: '[{"name":"foo","regex":"bar"}]',
        }),
      );
      expect(cfg.customPatterns).toEqual([{ name: "foo", regex: "bar" }]);
    });

    it("falls back to empty list on malformed customPatterns JSON", () => {
      const cfg = loadRedactionConfig(
        settingsFrom({
          CLAUDE_MEM_REDACT_CUSTOM_PATTERNS: "{not valid json",
        }),
      );
      expect(cfg.customPatterns).toEqual([]);
    });
  });

  // A Cookie/Set-Cookie header value is a session credential whatever the cookie

  // is named (#3733).

  describe("cookie header values", () => {
    const cfg = { enabled: true };

    it.each([
      ["a Cookie header line", "Cookie: sessionid=abc123def456ghi789"],
      ["a lowercase set-cookie", "set-cookie: sid=Zx9Yw8Vu7Ts6Rq5Po4Nn3Mm2"],
      ["a JSON-escaped newline", "\\nCookie: sessionid=abc123def456ghi789"],
    ])("redacts %s", (_label, input) => {
      const result = redactSensitive(input, cfg);
      expect(result.redacted).toContain("<redacted type='cookie_header'/>");
      expect(result.redacted).not.toContain("abc123def456ghi789");
      expect(result.redacted).not.toContain("Zx9Yw8Vu7Ts6Rq5Po4Nn3Mm2");
      expect(Object.keys(result.counts)).toEqual(["cookie_header"]);
    });

    it("redacts a JSON header object the same way", () => {
      const text = JSON.stringify({
        headers: {
          Cookie: "sessionid=abc123def456ghi789",
          accept: "application/json",
        },
      });
      const result = redactSensitive(text, cfg);
      expect(result.redacted).toContain("<redacted type='cookie_header'/>");
      expect(result.redacted).not.toContain("abc123def456ghi789");
    });

    it("keeps the key readable and leaves prose about cookies alone", () => {
      const result = redactSensitive("Cookie: sessionid=abc123def456ghi789", cfg);
      expect(result.redacted).toBe("Cookie: <redacted type='cookie_header'/>");

      for (const prose of ["we send a cookie with every request", "cookie: x", "cookies: are tasty"]) {
        expect(redactSensitive(prose, cfg).redacted).toBe(prose);
      }
    });

    it("can be turned off by name like every other built-in", () => {
      const result = redactSensitive("Cookie: sessionid=abc123def456ghi789", {
        enabled: true,
        disabledBuiltinPatterns: ["cookie_header"],
      });
      expect(result.redacted).toBe("Cookie: sessionid=abc123def456ghi789");
      expect(
        redactJsonStrings(
          { headers: { Cookie: "sessionid=abc123def456ghi789" } },
          {
            enabled: true,
            disabledBuiltinPatterns: ["cookie_header"],
          },
        ),
      ).toEqual({ headers: { Cookie: "sessionid=abc123def456ghi789" } });
    });

    // The worker scans tool output as JSON.stringify(...), where a line break is
    // the two characters `\n` and a quote is `\"`.
    it("stops at an escaped line break, so the rest of a stringified response survives", () => {
      const text = JSON.stringify("Set-Cookie: sid=abc123def\nContent-Type: text/plain\n\nBuild succeeded");
      const result = redactSensitive(text, cfg);
      expect(result.redacted).not.toContain("abc123def");
      expect(JSON.parse(result.redacted)).toBe(
        "Set-Cookie: <redacted type='cookie_header'/>\nContent-Type: text/plain\n\nBuild succeeded",
      );
    });

    it("redacts a header object that was stringified twice", () => {
      const text = JSON.stringify(JSON.stringify({ headers: { Cookie: "sessionid=abc123def456ghi789" } }));
      const result = redactSensitive(text, cfg);
      expect(result.redacted).not.toContain("abc123def456ghi789");
      expect(JSON.parse(JSON.parse(result.redacted))).toEqual({
        headers: { Cookie: "<redacted type='cookie_header'/>" },
      });
    });

    it("keeps a stringified curl command valid JSON", () => {
      const text = JSON.stringify('curl -H "Cookie: sessionid=abc123def456ghi789" https://example.com');
      const result = redactSensitive(text, cfg);
      expect(result.redacted).not.toContain("abc123def456ghi789");
      expect(JSON.parse(result.redacted)).toBe(
        `curl -H "Cookie: <redacted type='cookie_header'/>" https://example.com`,
      );
    });

    it("pairs Cookie and Set-Cookie keys in structured payloads", () => {
      const redacted = redactJsonStrings(
        {
          headers: {
            Cookie: "sessionid=abc123def456ghi789",
            "Set-Cookie": "sid=Zx9Yw8Vu7Ts6Rq5Po4Nn3Mm2",
            "set-cookie": ["sid=Aa1Bb2Cc3Dd4", "csrftoken=Ee5Ff6Gg7Hh8"],
            accept: "application/json",
          },
        },
        { enabled: true },
      );
      expect(redacted).toEqual({
        headers: {
          Cookie: "<redacted type='cookie_header'/>",
          "Set-Cookie": "<redacted type='cookie_header'/>",
          "set-cookie": ["<redacted type='cookie_header'/>", "<redacted type='cookie_header'/>"],
          accept: "application/json",
        },
      });
    });

    it("leaves no cookie readable when a vendor token sits in the same header", () => {
      const ghToken = "ghp_" + "G".repeat(36);
      const header = `Cookie: gh=${ghToken}; sessionid=abc123def456ghi789`;
      for (const redacted of [
        redactSensitive(header, cfg).redacted,
        JSON.stringify(redactJsonStrings({ Cookie: `gh=${ghToken}; sessionid=abc123def456ghi789` }, { enabled: true })),
      ]) {
        expect(redacted).not.toContain(ghToken);
        expect(redacted).not.toContain("abc123def456ghi789");
      }
    });

    it("is idempotent: a second pass leaves its own marker alone", () => {
      for (const input of [
        "Cookie: sessionid=abc123def456ghi789",
        JSON.stringify({ headers: { Cookie: "sessionid=abc123def456ghi789" } }),
        JSON.stringify('curl -H "Cookie: sessionid=abc123def456ghi789" https://example.com'),
      ]) {
        const once = redactSensitive(input, cfg).redacted;
        const twice = redactSensitive(once, cfg);
        expect(twice.redacted).toBe(once);
        expect(twice.counts).toEqual({});
      }
    });
  });
});

describe("skill-docs-placement.test.ts", () => {
  // The one bundled copy: this fork ships no Cursor, Grok Bot, Cowork or OpenClaw plugin trees.

  const AGENT_COST_REPORT_DIRS = ["skills/agent-cost-report"].map((path) => join(import.meta.dir, "../../", path));

  const SKILLS_DIR = join(import.meta.dir, "../../skills");

  describe("skill docs placement (#1651)", () => {
    it("mem-search metadata can be read by a YAML parser", () => {
      const content = readFileSync(join(SKILLS_DIR, "mem-search/SKILL.md"), "utf-8");
      const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      expect(frontmatter).not.toBeNull();

      const metadata = Bun.YAML.parse(frontmatter![1]) as {
        name: string;
        description: string;
      };
      expect(metadata.name).toBe("mem-search");
      expect(typeof metadata.description).toBe("string");
      expect(metadata.description).toContain("search, timeline, then selected get_observations");
    });

    it("smart-explore/SKILL.md contains Language Support section", () => {
      const path = join(SKILLS_DIR, "smart-explore/SKILL.md");
      expect(existsSync(path)).toBe(true);
      const content = readFileSync(path, "utf-8");

      expect(content).toContain("Language Support");
      expect(content).toContain("tree-sitter");
    });

    it("smart-explore/SKILL.md lists bundled languages", () => {
      const content = readFileSync(join(SKILLS_DIR, "smart-explore/SKILL.md"), "utf-8");

      const expectedLanguages = [
        "JavaScript",
        "TypeScript",
        "TSX / JSX",
        "Python",
        "Go",
        "Rust",
        "Ruby",
        "Java",
        "C",
        "C++",
      ];

      for (const language of expectedLanguages) {
        expect(content).toContain(language);
      }

      expect(content).toContain("Files with unrecognized extensions do not produce structured symbols");
      expect(content).toContain("`smart_search` is not a general file-content");
      expect(content).toContain("Use `rg` or another text-search tool");
      expect(content).not.toContain("Files with unrecognized extensions are parsed as plain text");
      expect(content).toContain(
        "Custom tree-sitter grammars cannot currently be registered through `.claude-mem.json`",
      );
      expect(content).not.toContain("### Adding Custom Grammars");
    });

    it("agent-cost-report uses a spec-compliant name in every bundled copy", () => {
      const names = AGENT_COST_REPORT_DIRS.map((dir) => {
        const content = readFileSync(join(dir, "SKILL.md"), "utf-8");
        const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
        expect(frontmatter).not.toBeNull();

        const metadata = Bun.YAML.parse(frontmatter![1]) as { name: string };
        expect(metadata.name.length).toBeGreaterThan(0);
        expect(metadata.name.length).toBeLessThanOrEqual(64);
        expect(metadata.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
        expect(metadata.name).toBe("agent-cost-report");
        return metadata.name;
      });

      expect(new Set(names).size).toBe(1);
    });

    it("agent-cost-report SKILL.md checksum is current in every bundled copy", () => {
      for (const dir of AGENT_COST_REPORT_DIRS) {
        const skill = readFileSync(join(dir, "SKILL.md"));
        const checksums = readFileSync(join(dir, "CHECKSUMS.txt"), "utf-8");
        const skillChecksum = checksums.match(/^([a-f0-9]{64})  SKILL\.md$/m);
        expect(skillChecksum).not.toBeNull();
        expect(createHash("sha256").update(skill).digest("hex")).toBe(skillChecksum![1]);
      }
    });
  });
});

describe("tag-stripping-quadratic.test.ts", () => {
  describe("stripSystemReminderBlocks", () => {
    it.each<[string, string, string]>([
      ["keeps tag-free text byte-identical (small)", "lead </system-reminder> trail", "lead </system-reminder> trail"],
      [
        "keeps tag-free text byte-identical (large, lookalike tags included)",
        "a<system-reminderX>b</system-reminderX>c</system-reminder>d" + "x".repeat(2000),
        "a<system-reminderX>b</system-reminderX>c</system-reminder>d" + "x".repeat(2000),
      ],
      ["cuts well-formed blocks leftmost-first (small)", "A<system-reminder>r</system-reminder>B", "AB"],
      [
        "cuts well-formed blocks leftmost-first (large, stray close preserved)",
        "a</system-reminder>b" + "x<system-reminder>r0</system-reminder>y" + "<system-reminder>r1</system-reminder>y",
        "a</system-reminder>bxyy",
      ],
      [
        "pairs the leftmost open with the first close, nested open included (small)",
        "A<system-reminder>a<system-reminder>b</system-reminder>c</system-reminder>B",
        "Ac</system-reminder>B",
      ],
      [
        "pairs the leftmost open with the first close, nested open included (large)",
        "x<system-reminder>a<system-reminder>b</system-reminder>c</system-reminder>y" +
          "<system-reminder>d</system-reminder>z",
        "xc</system-reminder>yz",
      ],
      [
        "keeps the tail verbatim when an open has no close (small)",
        "A<system-reminder>never closed",
        "A<system-reminder>never closed",
      ],
      [
        "keeps the tail verbatim when an open has no close (large)",
        "A<system-reminder>r</system-reminder>B<system-reminder>x<system-reminder>y",
        "AB<system-reminder>x<system-reminder>y",
      ],
    ])("%s", (_name, input, expected) => {
      expect(stripSystemReminderBlocks(input)).toBe(expected);
    });
  });

  describe("stripMemoryTagsFromJsonStrings gate", () => {
    // Byte-identity with the shipped behavior: the old
    // `<(name)\b[^>]*>[\s\S]*?</\1>` probe ran stripMemoryTags when positive and
    // returned the string untouched when negative. Expected values below are the
    // outputs that semantics produced.
    describe("byte-identity with the old regex-gate behavior", () => {
      it.each<[string, { s: string }, { s: string }]>([
        ["tag-free string (small)", { s: "plain text" }, { s: "plain text" }],
        [
          "tag-free string with angle brackets (large)",
          { s: "<div>a</div> " + "mid <angled> & plain ".repeat(50) },
          { s: "<div>a</div> " + "mid <angled> & plain ".repeat(50) },
        ],
        ["well-formed tag (small)", { s: "x<private>secret</private>y" }, { s: "xy" }],
        [
          "well-formed tags, trim through the positive gate (large)",
          {
            s:
              "  a<private>p</private>b<system-reminder>r</system-reminder>" +
              "c<claude-mem-context>m</claude-mem-context>d  ",
          },
          { s: "abcd" },
        ],
        ["nested tags (small)", { s: "<private>a<system-reminder>b</system-reminder>c</private>" }, { s: "" }],
        [
          "nested tags across names (large)",
          {
            s:
              "keep <system-reminder>a<private>b</private>c</system-reminder>" +
              "d<claude-mem-context>e</claude-mem-context>end",
          },
          { s: "keep dend" },
        ],
        ["unclosed tag (small)", { s: "<private>never closed" }, { s: "<private>never closed" }],
        ["unclosed tags (large)", { s: "<private>".repeat(2000) }, { s: "<private>".repeat(2000) }],
      ])("%s", (_name, input, expected) => {
        expect(stripMemoryTagsFromJsonStrings(input)).toEqual(expected);
      });
    });

    it("strips a whitespace-closed tag the old regex gate silently kept", () => {
      expect(stripMemoryTagsFromJsonStrings({ s: "x<private>y</private >z" })).toEqual({ s: "xz" });
    });

    it("keeps a hyphen lookalike tag byte-identical, whitespace included", () => {
      expect(stripMemoryTagsFromJsonStrings({ s: "  <private-x>y</private>  " })).toEqual({
        s: "  <private-x>y</private>  ",
      });
    });

    it("keeps a hyphen lookalike tag untouched without surrounding whitespace", () => {
      expect(stripMemoryTagsFromJsonStrings({ s: "<private-x>y</private>" })).toEqual({ s: "<private-x>y</private>" });
    });

    it("stays linear on a ~400KB payload of unclosed opens", () => {
      const payload = "<private>".repeat(45_000);
      const start = Date.now();
      const result = stripMemoryTagsFromJsonStrings({ payload });
      const elapsed = Date.now() - start;
      expect(result).toEqual({ payload });
      expect(elapsed).toBeLessThan(500);
    });
  });
});

describe("tag-stripping.test.ts", () => {
  let loggerSpies: ReturnType<typeof spyOn>[] = [];

  describe("Tag Stripping Utilities", () => {
    beforeEach(() => {
      loggerSpies = [
        spyOn(logger, "info").mockImplementation(() => {}),
        spyOn(logger, "debug").mockImplementation(() => {}),
        spyOn(logger, "warn").mockImplementation(() => {}),
        spyOn(logger, "error").mockImplementation(() => {}),
      ];
    });

    afterEach(() => {
      loggerSpies.forEach((spy) => spy.mockRestore());
    });

    describe("stripMemoryTags tag shapes", () => {
      it.each<[string, string, string]>([
        [
          "should strip single <private> tag and preserve surrounding content",
          "public content <private>secret stuff</private> more public",
          "public content  more public",
        ],
        [
          "should strip single <claude-mem-context> tag",
          "public content <claude-mem-context>injected context</claude-mem-context> more public",
          "public content  more public",
        ],
        [
          "should strip both tag types in mixed content",
          "<private>secret</private> public <claude-mem-context>context</claude-mem-context> end",
          "public  end",
        ],
        [
          "should strip <persisted-output> tags",
          "public <persisted-output>large output</persisted-output> after",
          "public  after",
        ],
        ["should return empty string for entirely private prompt", "<private>entire prompt is private</private>", ""],
        [
          "should return empty string for entirely context-tagged prompt",
          "<claude-mem-context>all is context</claude-mem-context>",
          "",
        ],
        ["should preserve content with no tags", "no tags here at all", "no tags here at all"],
        ["should handle empty input", "", ""],
        [
          "should handle whitespace-only after stripping",
          "<private>content</private>   <claude-mem-context>more</claude-mem-context>",
          "",
        ],
        [
          "should preserve non-tagged content exactly",
          "keep this <private>remove this</private> and this",
          "keep this  and this",
        ],
        [
          "should preserve special characters in non-tagged content",
          'code: const x = 1; <private>secret</private> more: { "key": "value" }',
          'code: const x = 1;  more: { "key": "value" }',
        ],
        ["should preserve newlines in non-tagged content", "line1\n<private>secret</private>\nline2", "line1\n\nline2"],
        [
          "should strip multiline content within <private> tags",
          "public\n<private>\nmulti\nline\nsecret\n</private>\nend",
          "public\n\nend",
        ],
        [
          "should strip multiline content within <claude-mem-context> tags",
          "start\n<claude-mem-context>\n# Recent Activity\n- Item 1\n- Item 2\n</claude-mem-context>\nfinish",
          "start\n\nfinish",
        ],
        [
          "should strip tags from stringified JSON",
          '{"file_path":"/path/to/file","content":"<private>secret</private> public"}',
          '{"file_path":"/path/to/file","content":" public"}',
        ],
        [
          "should strip claude-mem-context tags from JSON",
          '{"data":"<claude-mem-context>injected</claude-mem-context> real data"}',
          '{"data":" real data"}',
        ],
        [
          "should handle tool_input with tags",
          '{"command":"echo hello","args":"<private>secret args</private>"}',
          '{"command":"echo hello","args":""}',
        ],
        [
          "should handle tool_response with tags",
          '{"output":"result <claude-mem-context>context data</claude-mem-context>","status":"success"}',
          '{"output":"result ","status":"success"}',
        ],
        [
          "should strip persisted-output tags from JSON",
          '{"output":"<persisted-output>big output</persisted-output> keep"}',
          '{"output":" keep"}',
        ],
        ["should handle empty JSON object", "{}", "{}"],
        ["should handle JSON with no tags", '{"key":"value"}', '{"key":"value"}'],
        [
          "should handle nested JSON structures",
          '{"outer":{"inner":"<private>secret</private> visible"}}',
          '{"outer":{"inner":" visible"}}',
        ],
        [
          "should strip single <system_instruction> tag from prompt",
          "user content <system_instruction>injected instructions</system_instruction> more content",
          "user content  more content",
        ],
        [
          "should strip <system_instruction> mixed with <private> tags",
          "<system_instruction>instructions</system_instruction> public <private>secret</private> end",
          "public  end",
        ],
        [
          "should return empty string for entirely <system_instruction> content",
          "<system_instruction>entire prompt is system instructions</system_instruction>",
          "",
        ],
        [
          "should strip <system_instruction> tags from JSON content",
          '{"data":"<system_instruction>injected</system_instruction> real data"}',
          '{"data":" real data"}',
        ],
        [
          "should strip multiline content within <system_instruction> tags",
          "before\n<system_instruction>\nline one\nline two\nline three\n</system_instruction>\nafter",
          "before\n\nafter",
        ],
        [
          "should strip single <system-instruction> tag from prompt",
          "user content <system-instruction>injected instructions</system-instruction> more content",
          "user content  more content",
        ],
        [
          "should strip both underscore and hyphen variants in same prompt",
          "<system_instruction>underscore</system_instruction> middle <system-instruction>hyphen</system-instruction> end",
          "middle  end",
        ],
        [
          "should strip multiline <system-instruction> content",
          "before\n<system-instruction>\nline one\nline two\n</system-instruction>\nafter",
          "before\n\nafter",
        ],
        [
          "should strip single <system-reminder> tag from prompt",
          "user content <system-reminder>CLAUDE.md contents here</system-reminder> more content",
          "user content  more content",
        ],
        [
          "should strip <system-reminder> mixed with other tag types",
          "<system-reminder>reminder</system-reminder> public <private>secret</private> <claude-mem-context>ctx</claude-mem-context> end",
          "public   end",
        ],
        [
          "should return empty string for entirely <system-reminder> content",
          "<system-reminder>entire content is a system reminder</system-reminder>",
          "",
        ],
        [
          "should strip <system-reminder> tags from JSON content",
          '{"data":"<system-reminder>injected reminder</system-reminder> real data"}',
          '{"data":" real data"}',
        ],
        [
          "should strip multiline content within <system-reminder> tags",
          "before\n<system-reminder>\nContents of /path/to/CLAUDE.md:\n\n<claude-mem-context>\n# Recent Activity\n- Item 1\n</claude-mem-context>\n</system-reminder>\nafter",
          "before\n\nafter",
        ],
        [
          "should strip realistic tool result with nested CLAUDE.md content",
          "Here is the file content.\n\n<system-reminder>\nContents of /project/src/CLAUDE.md:\n\n<claude-mem-context>\n# Recent Activity\n\n### Dec 14, 2025\n| ID | Time | Title |\n|-----|------|-------|\n| #123 | 11:30 PM | Some observation |\n</claude-mem-context>\n</system-reminder>",
          "Here is the file content.",
        ],
      ])("%s", (_name, input, expected) => {
        expect(stripMemoryTags(input)).toBe(expected);
      });
    });

    describe("stripMemoryTags on prompts", () => {
      describe("multiple tags handling", () => {
        it("should strip multiple <private> blocks", () => {
          const input = "<private>first secret</private> middle <private>second secret</private> end";
          const result = stripMemoryTags(input);
          expect(result).toBe("middle  end");
        });

        it("should strip multiple <claude-mem-context> blocks", () => {
          const input =
            "<claude-mem-context>ctx1</claude-mem-context><claude-mem-context>ctx2</claude-mem-context> content";
          const result = stripMemoryTags(input);
          expect(result).toBe("content");
        });

        it("should handle many interleaved tags", () => {
          let input = "start";
          for (let i = 0; i < 10; i++) {
            input += ` <private>p${i}</private> <claude-mem-context>c${i}</claude-mem-context>`;
          }
          input += " end";
          const result = stripMemoryTags(input);
          expect(result).not.toContain("<private>");
          expect(result).not.toContain("<claude-mem-context>");
          expect(result).toContain("start");
          expect(result).toContain("end");
        });
      });

      describe("nested and overlapping memory tags", () => {
        it("should strip a same-name tag nested inside itself", () => {
          const input = "<private>outer<private>inner</private>TAIL_SECRET</private>";
          const result = stripMemoryTags(input);
          expect(result).toBe("");
        });

        it("should strip a nested same-name tag and preserve the surrounding public text", () => {
          const input = "before <private>outer<private>inner</private>secret tail</private> after";
          const result = stripMemoryTags(input);
          expect(result).toBe("before  after");
        });

        it("should strip nested <claude-mem-context> tags", () => {
          const input = "<claude-mem-context>a<claude-mem-context>b</claude-mem-context>LEAK</claude-mem-context>";
          const result = stripMemoryTags(input);
          expect(result).toBe("");
        });

        it("should strip a tag nested three levels deep", () => {
          const input = "<private>1<private>2<private>3</private>tail3</private>tail2</private>";
          const result = stripMemoryTags(input);
          expect(result).toBe("");
        });

        it("should strip a memory tag nested inside a different memory tag", () => {
          const input = "<system-reminder>keep<claude-mem-context>drop</claude-mem-context>TAIL</system-reminder>";
          const result = stripMemoryTags(input);
          expect(result).toBe("");
        });

        it("should keep text between two balanced nested blocks", () => {
          const input = "<private>a<private>b</private>c</private> KEEP <private>d</private>";
          const result = stripMemoryTags(input);
          expect(result).toBe("KEEP");
        });

        it("should strip a mis-nested block rather than letting tag order preserve private content", () => {
          const input = "<private>a<claude-mem-context>b</private>c</claude-mem-context>";
          const result = stripMemoryTags(input);
          expect(result).not.toContain("<private>");
          expect(result).not.toContain("b");
        });

        it("should strip a memory tag whose attribute contains a less-than sign", () => {
          const input = '<private note="<">SECRET</private>';
          const result = stripMemoryTags(input);
          expect(result).not.toContain("SECRET");
          expect(result).toBe("");
        });

        it("should strip a memory tag whose attribute contains angle brackets", () => {
          const input = 'keep <private data-x="a<b>c">SECRET</private> end';
          const result = stripMemoryTags(input);
          expect(result).not.toContain("SECRET");
          expect(result).toBe("keep  end");
        });

        it("should strip a memory tag whose attribute contains closing-tag text", () => {
          const input = '<private note="</private>">SECRET</private>';
          const result = stripMemoryTags(input);
          expect(result).not.toContain("SECRET");
          expect(result).toBe("");
        });

        it("should strip a completed inner block when an outer opener is never terminated", () => {
          const input = "<claude-mem-context prose <private>SECRET</private>";
          const result = stripMemoryTags(input);
          expect(result).not.toContain("SECRET");
          expect(result).toBe("<claude-mem-context prose");
        });

        it("should strip a private block nested inside an unfinished outer attribute", () => {
          const input = '<claude-mem-context note="<private>SECRET</private>">';
          const result = stripMemoryTags(input);
          expect(result).not.toContain("SECRET");
          expect(result).toBe('<claude-mem-context note="">');
        });

        it("should strip a private block after an unquoted apostrophe in an attribute", () => {
          const input = "<private note=don't>SECRET</private> public ' >";
          const result = stripMemoryTags(input);
          expect(result).not.toContain("SECRET");
          expect(result).toBe("public ' >");
        });

        it("should strip the outer tail when a same-name opener is left unclosed before a completed one", () => {
          const input = "<private>SECRET1<private>SECRET2</private>";
          const result = stripMemoryTags(input);
          expect(result).not.toContain("SECRET");
          expect(result).toBe("");
        });

        it("should leave an unclosed tag untouched so ordinary prose mentioning the tag is not swallowed", () => {
          const input = "Explain how <private> works in this project";
          const result = stripMemoryTags(input);
          expect(result).toBe("Explain how <private> works in this project");
        });

        it("should strip a completed inner block even when the outer memory tag is unfinished", () => {
          const input = "<claude-mem-context>prose<private>SECRET</private>";
          const result = stripMemoryTags(input);
          expect(result).not.toContain("SECRET");
          expect(result).toBe("<claude-mem-context>prose");
        });
      });

      describe("ReDoS protection", () => {
        it("should handle content with many tags without hanging (< 1 second)", async () => {
          let content = "";
          for (let i = 0; i < 150; i++) {
            content += `<private>secret${i}</private> text${i} `;
          }

          const startTime = Date.now();
          const result = stripMemoryTags(content);
          const duration = Date.now() - startTime;

          expect(duration).toBeLessThan(1000);
          expect(result).not.toContain("<private>");
          expect(loggerSpies[2]).toHaveBeenCalled();
        });

        it("should process within reasonable time with nested-looking patterns", () => {
          const content = "<private>" + "x".repeat(10000) + "</private> keep this";

          const startTime = Date.now();
          const result = stripMemoryTags(content);
          const duration = Date.now() - startTime;

          expect(duration).toBeLessThan(1000);
          expect(result).toBe("keep this");
        });

        it("should stay linear on many unclosed opens and non-matching close tags", () => {
          // Adversarial input for the depth scanner: unbalanced opens plus close
          // tags that match nothing, repeated enough that a stack scan per close
          // tag would be quadratic.
          const content = "<private>".repeat(20000) + "</nope>".repeat(20000) + " tail";

          const startTime = Date.now();
          const result = stripMemoryTags(content);
          const duration = Date.now() - startTime;

          expect(duration).toBeLessThan(2000);
          expect(result).toContain("tail");
        });

        it("should stay linear on repeated non-memory open tags with no closing bracket", () => {
          // `'<div '` has no `>`, so an attribute scan that runs before the name
          // check re-reads the whole suffix at every `<` and goes quadratic.
          const content = "<div ".repeat(60000) + " tail";

          const startTime = Date.now();
          const result = stripMemoryTags(content);
          const duration = Date.now() - startTime;

          expect(duration).toBeLessThan(2000);
          expect(result).toContain("tail");
        });

        it("should stay fast on a large untagged input that contains no tag opener", () => {
          // Ordinary tool output with no `<` at all must not pay for the tag
          // scanner: no per-character lookup table, no second pass over the
          // whole string. 64 MiB is the shape Greptile measured; the bound is
          // generous so the test is about the fast path, not the machine.
          const content = "x".repeat(64 * 1024 * 1024);

          const startTime = Date.now();
          const result = stripMemoryTags(content);
          const duration = Date.now() - startTime;

          expect(result).toBe(content);
          expect(duration).toBeLessThan(500);
        });
      });
    });

    describe("isInternalProtocolPayload", () => {
      it("returns false for empty input", () => {
        expect(isInternalProtocolPayload("")).toBe(false);
      });

      it("returns true for a bare task-notification block", () => {
        expect(isInternalProtocolPayload("<task-notification>agent done</task-notification>")).toBe(true);
      });

      it("returns true for an empty-body task-notification block", () => {
        expect(isInternalProtocolPayload("<task-notification></task-notification>")).toBe(true);
      });

      it("returns true with surrounding whitespace", () => {
        expect(isInternalProtocolPayload("\n  <task-notification>x</task-notification>\n")).toBe(true);
      });

      it("returns true for multi-line payload", () => {
        const payload = "<task-notification>\nline1\nline2\n</task-notification>";
        expect(isInternalProtocolPayload(payload)).toBe(true);
      });

      it("returns true when tag has attributes", () => {
        expect(isInternalProtocolPayload('<task-notification data-id="42">x</task-notification>')).toBe(true);
      });

      it("returns false for partial / unclosed tag", () => {
        expect(isInternalProtocolPayload("<task-notification>oops")).toBe(false);
      });

      it("returns false when surrounded by user text", () => {
        const text = "hi <task-notification>x</task-notification> more";
        expect(isInternalProtocolPayload(text)).toBe(false);
      });

      it("returns false for unrelated tags", () => {
        expect(isInternalProtocolPayload("<private>secret</private>")).toBe(false);
        expect(isInternalProtocolPayload("<system-reminder>hi</system-reminder>")).toBe(false);
      });

      it("returns false for over-large input", () => {
        const huge = "<task-notification>" + "a".repeat(300 * 1024);
        expect(isInternalProtocolPayload(huge)).toBe(false);
      });

      it("returns false for two protocol blocks separated by user text", () => {
        const text = "<task-notification>a</task-notification> hello <task-notification>b</task-notification>";
        expect(isInternalProtocolPayload(text)).toBe(false);
      });
      it("returns false for two adjacent protocol blocks (deliberate: deny-list per single block, not concatenations)", () => {
        const text = "<task-notification>a</task-notification><task-notification>b</task-notification>";
        expect(isInternalProtocolPayload(text)).toBe(false);
      });
    });

    describe("stripMemoryTagsFromJsonStrings", () => {
      it("removes tagged sections from strings at any depth without mutating the input", () => {
        const input = {
          a: "keep <private>drop-1</private>",
          list: ["<private>drop-2</private>", "plain"],
          nested: {
            deep: { value: "x<claude-mem-context>drop-3</claude-mem-context>" },
            n: 3,
            ok: true,
            nil: null,
          },
        };
        const output = stripMemoryTagsFromJsonStrings(input);
        expect(JSON.stringify(output)).not.toMatch(/drop-\d/);
        expect(output).toEqual({
          a: "keep",
          list: ["", "plain"],
          nested: { deep: { value: "x" }, n: 3, ok: true, nil: null },
        });
        expect(input.a).toBe("keep <private>drop-1</private>");
      });

      it("strips every tag form the string stripper accepts, including whitespace before the closing >", () => {
        const input = {
          prompt: "a <private>secret</private > b",
          meta: ["<private>x</private\t>"],
        };
        expect(stripMemoryTagsFromJsonStrings(input)).toEqual({
          prompt: stripMemoryTags(input.prompt),
          meta: [""],
        });
        expect(JSON.stringify(stripMemoryTagsFromJsonStrings(input))).not.toContain("secret");
      });

      it("leaves untagged strings byte-identical", () => {
        expect(stripMemoryTagsFromJsonStrings({ s: "\n  indented\n" })).toEqual({
          s: "\n  indented\n",
        });
      });
    });
  });
});

describe("worktree-bare-repo.test.ts", () => {
  // A worktree of a bare repository has a gitdir of `<repo>.git/worktrees/<name>`

  // (or `<project>/.bare/worktrees/<name>`), with no `.git` directory in the path.

  // It was not recognised as a worktree, so the worktrees named `main` of two

  // different bare repositories shared the project key `main`.

  function git(cwd: string, ...args: string[]): void {
    execFileSync("git", args, { cwd, stdio: "ignore" });
  }

  describe("detectWorktree — worktrees of a bare repository", () => {
    let tmp: string;

    function makeBareRepo(bareDir: string): void {
      const seed = `${bareDir}-seed`;
      mkdirSync(seed, { recursive: true });
      git(seed, "init", "-q");
      git(seed, "config", "user.email", "test@example.com");
      git(seed, "config", "user.name", "Test");
      writeFileSync(join(seed, "README"), "init\n");
      git(seed, "add", ".");
      git(seed, "commit", "-q", "-m", "init");
      git(tmp, "clone", "-q", "--bare", seed, bareDir);
      rmSync(seed, { recursive: true, force: true });
    }

    beforeAll(() => {
      tmp = realpathSync(mkdtempSync(join(tmpdir(), "cm-wt-bare-")));

      // `<repo>.git` bare clone, worktrees next to it.
      makeBareRepo(join(tmp, "alpha.git"));
      git(join(tmp, "alpha.git"), "worktree", "add", "-q", join(tmp, "alpha-trees", "main"));

      // `<project>/.bare` layout, worktrees inside the project folder.
      makeBareRepo(join(tmp, "beta", ".bare"));
      git(join(tmp, "beta", ".bare"), "worktree", "add", "-q", join(tmp, "beta", "main"));
    });

    afterAll(() => {
      rmSync(tmp, { recursive: true, force: true });
    });

    it("names the parent after a `<repo>.git` bare repository", () => {
      const info = detectWorktree(join(tmp, "alpha-trees", "main"));
      expect(info.isWorktree).toBe(true);
      expect(info.isSubmodule).toBe(false);
      expect(info.worktreeName).toBe("main");
      expect(info.parentRepoPath).toBe(join(tmp, "alpha.git"));
      expect(info.parentProjectName).toBe("alpha");
    });

    it("names the parent after the folder holding a hidden `.bare` repository", () => {
      const info = detectWorktree(join(tmp, "beta", "main"));
      expect(info.isWorktree).toBe(true);
      expect(info.parentRepoPath).toBe(join(tmp, "beta", ".bare"));
      expect(info.parentProjectName).toBe("beta");
    });

    it("keeps same-named worktrees of different bare repositories apart", () => {
      const alpha = getPathModeProjectContext(join(tmp, "alpha-trees", "main"));
      const beta = getPathModeProjectContext(join(tmp, "beta", "main"));
      expect(alpha.primary).toBe("alpha/main");
      expect(beta.primary).toBe("beta/main");
      expect(alpha.isWorktree).toBe(true);
    });
  });
});
