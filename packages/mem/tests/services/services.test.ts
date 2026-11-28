// Merged from 8 test files (logs-routes-tail-read.test.ts, worker-daemon-port-race.test.ts, worker-daemon-unbindable-port.test.ts, worker-idle-exit-monitor.test.ts, worker-idle-exit-wiring.test.ts, worker-processing-status-broadcast.test.ts, worker-shutdown-sequence.test.ts, worker-start-resolution.test.ts); each keeps its own describe block.
import { describe, it, expect, beforeEach, afterEach, afterAll, mock, spyOn } from "bun:test";
import { writeFileSync, mkdtempSync, rmSync, existsSync, readdirSync, readFileSync, mkdirSync } from "node:fs";
import path, { join } from "node:path";
import { tmpdir } from "node:os";
import { readLastLines } from "../../src/services/worker/http/routes/LogsRoutes.js";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import {
  IdleExitMonitor,
  idleExitWindowMs,
  MIN_IDLE_EXIT_MS,
  parseIdleExitMs,
} from "../../src/services/worker/idle-exit-monitor.js";
import { SettingsDefaultsManager } from "../../src/shared/SettingsDefaultsManager.js";
import { WorkerService, ensureWorkerStarted } from "../../src/services/worker-service.js";
import { SessionManager } from "../../src/services/worker/SessionManager.js";
import { logger } from "../../src/utils/logger.js";
import {
  runShutdownSequence,
  type ShutdownSequenceOptions,
  type WorkerShutdownReason,
} from "../../src/services/worker-shutdown.js";
import * as spawner from "../../src/services/worker-spawner.js";
import * as workerUtils from "../../src/shared/worker-utils.js";

describe("logs-routes-tail-read.test.ts", () => {
  describe("readLastLines (#1203 OOM fix)", () => {
    let testDir: string;
    let testFile: string;

    beforeEach(() => {
      testDir = mkdtempSync(join(tmpdir(), "claude-mem-logs-test-"));
      testFile = join(testDir, "test.log");
    });

    afterEach(() => {
      rmSync(testDir, { recursive: true, force: true });
    });

    it.each([
      ["empty file", "", 10, "", 0],
      ["fewer lines than requested", "line1\nline2\nline3\n", 10, "line1\nline2\nline3", 3],
      [
        "last N lines",
        Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join("\n") + "\n",
        5,
        "line16\nline17\nline18\nline19\nline20",
        20,
      ],
      ["single line requested", "first\nsecond\nthird\n", 1, "third", 3],
      ["no trailing newline", "line1\nline2\nline3", 2, "line2\nline3", 3],
      ["single line file", "only line\n", 5, "only line", 1],
      ["exactly requested line count", "a\nb\nc\n", 3, "a\nb\nc", 3],
      [
        "whole-file estimate",
        Array.from({ length: 5 }, (_, i) => `line${i}`).join("\n") + "\n",
        100,
        "line0\nline1\nline2\nline3\nline4",
        5,
      ],
      ["zero lines requested", "line1\nline2\n", 0, "", 2],
      ["only newlines", "\n\n\n", 2, "\n", 3],
    ] as const)("reads %s", (_name, content, lineCount, lines, totalEstimate) => {
      writeFileSync(testFile, content, "utf-8");
      expect(readLastLines(testFile, lineCount)).toEqual({
        lines,
        totalEstimate,
      });
    });

    it("should work with lines larger than initial chunk size", () => {
      const longLine = "X".repeat(10000);
      const lines = Array.from({ length: 20 }, (_, i) => `${i}:${longLine}`);
      writeFileSync(testFile, lines.join("\n") + "\n", "utf-8");

      const result = readLastLines(testFile, 3);
      const resultLines = result.lines.split("\n");
      expect(resultLines.length).toBe(3);
      expect(resultLines[0]).toStartWith("17:");
      expect(resultLines[1]).toStartWith("18:");
      expect(resultLines[2]).toStartWith("19:");
    });

    it("returns complete newline-terminated lines crossing the initial chunk boundary", () => {
      const lastLine = "last:" + "X".repeat(70000);
      writeFileSync(testFile, "first\n" + lastLine + "\n", "utf-8");
      expect(readLastLines(testFile, 1).lines).toBe(lastLine);
    });

    it("returns complete unterminated lines crossing the initial chunk boundary", () => {
      const lastLine = "last:" + "X".repeat(70000);
      writeFileSync(testFile, "first\n" + lastLine, "utf-8");
      expect(readLastLines(testFile, 1).lines).toBe(lastLine);
    });

    it("estimates multibyte log lines in bytes when reading only the tail", () => {
      const line = "甲".repeat(21); // 64 bytes including the newline
      writeFileSync(testFile, (line + "\n").repeat(2048));
      const result = readLastLines(testFile, 3);
      expect(result.lines).toBe([line, line, line].join("\n"));
      expect(result.totalEstimate).toBe(2048);
    });
  });
});

describe("worker-daemon-port-race.test.ts", () => {
  const ROOT = join(import.meta.dir, "../..");

  describe("Worker daemon port-race guard (#1447)", () => {
    it.each([
      {
        name: "EADDRINUSE with a healthy winner",
        code: "EADDRINUSE",
        message: "listen failed",
        healthy: true,
        status: 0,
      },
      {
        name: "Bun port-in-use message with a healthy winner",
        message: "Is port 37777 in use?",
        healthy: true,
        status: 0,
      },
      {
        name: "address-in-use message with a healthy winner",
        message: "Address already in use",
        healthy: true,
        status: 0,
      },
      {
        name: "EADDRINUSE without a healthy winner",
        code: "EADDRINUSE",
        message: "listen failed",
        healthy: false,
        status: 78,
      },
      {
        name: "another failure despite a healthy worker",
        code: "EACCES",
        message: "permission denied",
        healthy: true,
        status: 78,
      },
    ])("exits correctly for $name", ({ code, message, healthy, status }) => {
      const dataDir = mkdtempSync(join(tmpdir(), "cm-worker-port-race-"));
      try {
        const script = `
        import { spyOn } from 'bun:test';
        import * as health from ${JSON.stringify(join(ROOT, "src/services/infrastructure/HealthMonitor.ts"))};
        import * as processManager from ${JSON.stringify(join(ROOT, "src/services/infrastructure/ProcessManager.ts"))};
        import * as pluginState from ${JSON.stringify(join(ROOT, "src/shared/plugin-state.ts"))};
        import { logger } from ${JSON.stringify(join(ROOT, "src/utils/logger.ts"))};
        const { WorkerService, main } = await import(${JSON.stringify(join(ROOT, "src/services/worker-service.ts"))});
        spyOn(pluginState, 'isPluginDisabledInClaudeSettings').mockReturnValue(false);
        spyOn(health, 'probePortBind').mockResolvedValue({ occupancy: 'free' });
        spyOn(health, 'isPortInUse').mockResolvedValue(false);
        spyOn(health, 'waitForHealth').mockImplementation(async () => {
          console.log('health checked');
          return ${JSON.stringify(healthy)};
        });
        spyOn(processManager, 'pinDaemonWorkingDirectory').mockReturnValue(null);
        spyOn(processManager, 'readPidFile').mockReturnValue(null);
        spyOn(processManager, 'verifyWorkerPidFileOwnership').mockReturnValue(false);
        spyOn(processManager, 'removePidFileIfOwner').mockReturnValue(false);
        spyOn(WorkerService.prototype, 'registerRoutes').mockImplementation(() => {});
        spyOn(WorkerService.prototype, 'registerSignalHandlers').mockImplementation(() => {});
        spyOn(WorkerService.prototype, 'start').mockRejectedValue(Object.assign(
          new Error(${JSON.stringify(message)}), { code: ${JSON.stringify(code)} },
        ));
        spyOn(logger, 'info').mockImplementation((_category, message) => console.log(message));
        spyOn(logger, 'failure').mockImplementation((_category, message) => console.log(message));
        process.argv = [process.execPath, 'worker-service.ts', '--daemon'];
        await main();
      `;
        const result = spawnSync(process.execPath, ["--eval", script], {
          encoding: "utf-8",
          timeout: 15_000,
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: dataDir,
            CLAUDE_CONFIG_DIR: join(dataDir, "claude"),
            CLAUDE_MEM_MANAGED: "false",
            DO_NOT_TRACK: "1",
          },
        });

        expect(result.error).toBeUndefined();
        expect(result.status).toBe(status);
        expect(result.stdout.includes("health checked")).toBe(code === "EADDRINUSE" || /in use/i.test(message));
        if (status === 0) {
          expect(result.stdout).toContain("Duplicate daemon exiting — another worker already claimed port");
          expect(result.stdout).not.toContain("Worker failed to start");
        } else {
          expect(result.stdout).toContain("Worker failed to start");
          expect(result.stdout).not.toContain("Duplicate daemon exiting");
        }
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });
  });
});

describe("worker-daemon-unbindable-port.test.ts", () => {
  const WORKER_SERVICE = join(import.meta.dir, "../../src/services/worker-service.ts");

  /** WORKER_BOOT_FAILED_EXIT_CODE in src/services/worker-service.ts. */

  const BOOT_FAILED_EXIT_CODE = 78;

  function readLogs(dataDir: string): string {
    const logsDir = join(dataDir, "logs");
    if (!existsSync(logsDir)) return "";
    return readdirSync(logsDir)
      .map((name) => readFileSync(join(logsDir, name), "utf-8"))
      .join("\n");
  }

  /** The bind error this machine gives for `host:port`, or null when the bind succeeds. */

  function bindErrorCode(host: string, port: number): Promise<string | null> {
    return new Promise((resolve) => {
      const server = createServer();
      server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "unknown"));
      server.listen(port, host, () => server.close(() => resolve(null)));
    });
  }

  describe("worker daemon on a host and port the system will not bind", () => {
    it("exits as a boot failure naming the errno, never as a duplicate (exit 0)", async () => {
      // #3219 classified every bind error but EADDRINUSE as "port in use", so the
      // daemon's duplicate gate exited 0 with "refusing to start duplicate" and
      // the errno was never reported.
      //
      // Precondition: a host that allows non-local binds (ip_nonlocal_bind=1)
      // would let a real daemon boot here, so stop before spawning one.
      expect(await bindErrorCode("192.0.2.1", 37988)).toBe("EADDRNOTAVAIL");
      const dataDir = mkdtempSync(join(tmpdir(), "claude-mem-unbindable-"));
      try {
        const result = spawnSync("bun", [WORKER_SERVICE, "--daemon"], {
          encoding: "utf-8",
          timeout: 60_000,
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: dataDir,
            // TEST-NET-1 (RFC 5737) is never an address of this machine, so
            // bind() fails with EADDRNOTAVAIL on every platform.
            CLAUDE_MEM_WORKER_HOST: "192.0.2.1",
            CLAUDE_MEM_WORKER_PORT: "37988",
            DO_NOT_TRACK: "1",
          },
        });

        const logs = readLogs(dataDir);
        expect(result.status).toBe(BOOT_FAILED_EXIT_CODE);
        expect(logs).toContain("Worker port cannot be bound");
        expect(logs).toContain("EADDRNOTAVAIL");
        expect(logs).not.toContain("refusing to start duplicate");
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    }, 90_000);
  });
});

describe("worker-idle-exit-monitor.test.ts", () => {
  // IdleExitMonitor lives in src/services/worker/idle-exit-monitor.ts (not

  // worker-service.ts) for the same reason as runShutdownSequence in

  // worker-shutdown.ts: worker-service.ts drags in the isMainModule bootstrap,

  // bun:sqlite, the MCP SDK and telemetry, which makes it unsafe to import from

  // `bun test`. WorkerService.startIdleExitMonitor() wires this class with its

  // real dependencies (SessionManager's recency/queue signals, the Server's

  // request stamp, lastAiInteraction), so these tests exercise the production

  // idle decision logic directly.

  //

  // Tests drive tick() explicitly with an injected clock (now) — no fake timers:

  // start() still arms a real (unref'd) interval, but at a 60 s cadence it never

  // fires inside a test, so every check below is deterministic.

  const IDLE_EXIT_MS = 600_000;

  interface Harness {
    monitor: IdleExitMonitor;
    state: {
      /** Timestamp of the last session message/generator activity, or null if none. */
      lastSessionActivityAt: number | null;
      queueDepth: number;
      /** Timestamp of the last request start or finish, or null if never. */
      lastRequestAt: number | null;
      /** Requests still open (a viewer stream, a corpus prime). */
      inFlightRequests: number;
      /** Viewer tabs connected to the event stream. */
      viewerClients: number;
      lastAiAt: number | null;
    };
    idleCalls: number[];
    advance: (ms: number) => void;
    now: () => number;
  }

  function makeHarness(
    overrides: {
      idleExitMs?: number;
      getQueueDepth?: () => number;
    } = {},
  ): Harness {
    let nowMs = 1_000_000;
    const state = {
      lastSessionActivityAt: null as number | null,
      queueDepth: 0,
      lastRequestAt: null as number | null,
      inFlightRequests: 0,
      viewerClients: 0,
      lastAiAt: null as number | null,
    };
    const idleCalls: number[] = [];

    const monitor = new IdleExitMonitor({
      idleExitMs: overrides.idleExitMs ?? IDLE_EXIT_MS,
      // Mirrors SessionManager.hasSessionActivitySince: a session counts only
      // when it saw activity at/after the cutoff — never merely by existing.
      hasSessionActivitySince: (cutoffMs) =>
        state.lastSessionActivityAt !== null && state.lastSessionActivityAt >= cutoffMs,
      getQueueDepth: overrides.getQueueDepth ?? (() => state.queueDepth),
      getLastRequestAt: () => state.lastRequestAt,
      getInFlightRequestCount: () => state.inFlightRequests,
      getViewerClientCount: () => state.viewerClients,
      getLastAiInteractionAt: () => state.lastAiAt,
      onIdle: (idleMs: number) => {
        idleCalls.push(idleMs);
      },
      now: () => nowMs,
      // Armed but never fires within a test — checks are explicit tick() calls.
      tickIntervalMs: 60_000,
    });

    return {
      monitor,
      state,
      idleCalls,
      advance: (ms: number) => {
        nowMs += ms;
      },
      now: () => nowMs,
    };
  }

  describe("IdleExitMonitor — arming", () => {
    it("never arms or fires when idleExitMs is 0 (the CLAUDE_MEM_IDLE_EXIT_SEC=0 default)", () => {
      const h = makeHarness({ idleExitMs: 0 });

      h.monitor.start();
      expect(h.monitor.isRunning()).toBe(false);

      h.advance(10_000_000);
      h.monitor.tick();

      expect(h.idleCalls.length).toBe(0);
    });

    it("arms at start() and treats the arm time as the activity baseline", () => {
      const h = makeHarness();

      h.monitor.start();
      expect(h.monitor.isRunning()).toBe(true);

      // Window not yet elapsed from the arm time.
      h.advance(IDLE_EXIT_MS - 1);
      h.monitor.tick();
      expect(h.idleCalls.length).toBe(0);
    });
  });

  describe("IdleExitMonitor — idle decision", () => {
    it("fires onIdle once, with the observed idle duration, after the window elapses with no activity", () => {
      const h = makeHarness();

      h.monitor.start();
      h.advance(IDLE_EXIT_MS - 1);
      h.monitor.tick();
      expect(h.idleCalls.length).toBe(0);

      h.advance(1);
      h.monitor.tick();
      expect(h.idleCalls.length).toBe(1);
      expect(h.idleCalls[0]).toBe(IDLE_EXIT_MS);
      // Disarmed by its own trigger: later ticks never re-fire.
      expect(h.monitor.isRunning()).toBe(false);
      h.monitor.tick();
      expect(h.idleCalls.length).toBe(1);
    });

    it.each([
      {
        name: "recent session activity",
        elapsed: IDLE_EXIT_MS - 1_000,
        set: (h: Harness) => {
          h.state.lastSessionActivityAt = h.now();
        },
        clear: (h: Harness) => {
          h.state.lastSessionActivityAt = h.now() - (IDLE_EXIT_MS - 1_000);
        },
      },
      {
        name: "recent host requests",
        elapsed: IDLE_EXIT_MS - 1_000,
        set: (h: Harness) => {
          h.state.lastRequestAt = h.now();
        },
        clear: (_h: Harness) => {},
      },
      {
        name: "a request between ticks",
        elapsed: 300_000,
        set: (h: Harness) => {
          h.state.lastRequestAt = h.now();
        },
        clear: (_h: Harness) => {},
      },
      {
        name: "queued compression work",
        elapsed: IDLE_EXIT_MS - 1_000,
        set: (h: Harness) => {
          h.state.queueDepth = 3;
        },
        clear: (h: Harness) => {
          h.state.queueDepth = 0;
        },
      },
      {
        name: "a finished AI interaction between ticks",
        elapsed: 300_000,
        set: (h: Harness) => {
          h.state.lastAiAt = h.now();
        },
        clear: (_h: Harness) => {},
      },
    ])("restarts the idle window after $name", ({ elapsed, set, clear }) => {
      const h = makeHarness();
      h.monitor.start();
      h.advance(elapsed);
      set(h);
      h.monitor.tick();

      clear(h);
      h.advance(IDLE_EXIT_MS - 1_000);
      h.monitor.tick();
      expect(h.idleCalls.length).toBe(0);

      h.advance(1_000);
      h.monitor.tick();
      expect(h.idleCalls.length).toBe(1);
    });

    it("exits even when a session object exists but has been quiet since before the window", () => {
      const h = makeHarness();

      h.monitor.start();
      // A standing session (memory seat) that last did work well before the
      // window: existence alone must not pin the worker awake.
      h.state.lastSessionActivityAt = h.now() - IDLE_EXIT_MS * 10;

      h.advance(IDLE_EXIT_MS);
      h.monitor.tick();

      expect(h.idleCalls.length).toBe(1);
    });

    it("never exits while a request is still open, however long ago it started (a corpus prime)", () => {
      const h = makeHarness();

      h.monitor.start();
      // One request that started at arm time and is still running: its stamp is old.
      h.state.lastRequestAt = h.now();
      h.state.inFlightRequests = 1;
      h.advance(IDLE_EXIT_MS * 3);
      h.monitor.tick();
      expect(h.idleCalls.length).toBe(0);

      // It finishes: the window runs from the last tick that saw it open.
      h.state.inFlightRequests = 0;
      h.advance(IDLE_EXIT_MS - 1_000);
      h.monitor.tick();
      expect(h.idleCalls.length).toBe(0);
      h.advance(1_000);
      h.monitor.tick();
      expect(h.idleCalls.length).toBe(1);
    });

    it("never exits while a viewer tab is connected to the event stream", () => {
      const h = makeHarness();

      h.monitor.start();
      h.state.viewerClients = 1;
      h.advance(IDLE_EXIT_MS * 3);
      h.monitor.tick();
      expect(h.idleCalls.length).toBe(0);

      h.state.viewerClients = 0;
      h.advance(IDLE_EXIT_MS);
      h.monitor.tick();
      expect(h.idleCalls.length).toBe(1);
    });

    it("treats a failing activity read as activity — never exits on an observation error", () => {
      const h = makeHarness({
        getQueueDepth: () => {
          throw new Error("buffer unavailable");
        },
      });

      h.monitor.start();
      h.advance(IDLE_EXIT_MS + 1);

      // Must not throw and must not fire onIdle.
      h.monitor.tick();
      expect(h.idleCalls.length).toBe(0);
    });
  });

  describe("parseIdleExitMs — CLAUDE_MEM_IDLE_EXIT_SEC parsing", () => {
    it("maps absent/empty values and 0 to 0 (disabled)", () => {
      expect(parseIdleExitMs(undefined)).toBe(0);
      expect(parseIdleExitMs("")).toBe(0);
      expect(parseIdleExitMs("   ")).toBe(0);
      expect(parseIdleExitMs("0")).toBe(0);
    });

    it("maps valid non-negative integer seconds to milliseconds", () => {
      expect(parseIdleExitMs("600")).toBe(600_000);
      expect(parseIdleExitMs(" 600 ")).toBe(600_000);
      expect(parseIdleExitMs("1")).toBe(1_000);
    });

    it("rejects non-integers and negatives with null (caller warns and stays off)", () => {
      expect(parseIdleExitMs("abc")).toBeNull();
      expect(parseIdleExitMs("1.5")).toBeNull();
      expect(parseIdleExitMs("-1")).toBeNull();
    });

    it("rejects windows whose milliseconds are not a safe integer (1e308 s would be Infinity ms and never fire)", () => {
      expect(parseIdleExitMs("1e308")).toBeNull();
      expect(parseIdleExitMs("Infinity")).toBeNull();
      expect(parseIdleExitMs(String(Number.MAX_SAFE_INTEGER))).toBeNull();
      expect(parseIdleExitMs("86400")).toBe(86_400_000);
    });

    it("returns windows under the 60 s minimum as given; the worker wiring raises them", () => {
      expect(parseIdleExitMs("5")).toBe(5_000);
      expect(MIN_IDLE_EXIT_MS).toBe(60_000);
    });
  });

  describe("idleExitWindowMs — the window the worker arms with", () => {
    it("is 0 where the worker never idle-exits: absent, empty, 0, and a value it ignores", () => {
      for (const raw of [undefined, "", "  ", "0", "abc", "-1", "1e308"]) expect(idleExitWindowMs(raw)).toBe(0);
    });

    it("raises a window under the minimum to it, and keeps one at or over it", () => {
      expect(idleExitWindowMs("1")).toBe(MIN_IDLE_EXIT_MS);
      expect(idleExitWindowMs("59")).toBe(MIN_IDLE_EXIT_MS);
      expect(idleExitWindowMs("60")).toBe(60_000);
      expect(idleExitWindowMs("600")).toBe(600_000);
    });
  });

  describe("CLAUDE_MEM_IDLE_EXIT_SEC saved as a JSON number, as the worker reads it", () => {
    // Project-local scratch (gitignored), never the system temp folder, as in
    // tests/worker/http/routes/setup-state-routes.test.ts.
    const scratchRoot = path.join(import.meta.dir, "..", "..", ".scratch", "test-runs");
    mkdirSync(scratchRoot, { recursive: true });
    const tempDir = mkdtempSync(path.join(scratchRoot, "idle-exit-number-"));
    afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

    /** CLAUDE_MEM_IDLE_EXIT_SEC from a settings.json holding `saved`, loaded the way the worker loads its settings (worker-service.ts initializeBackground). */
    const loadedFromSettingsJson = (name: string, saved: unknown): unknown => {
      const settingsPath = path.join(tempDir, name, "settings.json");
      mkdirSync(path.dirname(settingsPath), { recursive: true });
      writeFileSync(settingsPath, JSON.stringify({ CLAUDE_MEM_IDLE_EXIT_SEC: saved }));
      const fromEnv = process.env.CLAUDE_MEM_IDLE_EXIT_SEC;
      delete process.env.CLAUDE_MEM_IDLE_EXIT_SEC;
      try {
        return SettingsDefaultsManager.loadFromFile(settingsPath).CLAUDE_MEM_IDLE_EXIT_SEC;
      } finally {
        if (fromEnv !== undefined) process.env.CLAUDE_MEM_IDLE_EXIT_SEC = fromEnv;
      }
    };

    it("reaches the worker as a number, and reads as the window its text would give", () => {
      const loaded = loadedFromSettingsJson("sixty", 60);
      // The settings manager turns only a JSON boolean into text, so the number arrives as it was saved.
      expect(typeof loaded).toBe("number");
      expect(parseIdleExitMs(loaded)).toBe(parseIdleExitMs("60"));
      expect(parseIdleExitMs(loaded)).toBe(60_000);
      expect(idleExitWindowMs(loaded)).toBe(60_000);
    });

    it("reads every number the way its text reads: 0 is off, a short window is raised to the minimum, and a fraction, a negative or an overflow is a value the worker ignores", () => {
      // [the number saved, what parseIdleExitMs reads, the window the worker arms with]
      const rows: Array<[number, number | null, number]> = [
        [0, 0, 0],
        [30, 30_000, MIN_IDLE_EXIT_MS],
        [600, 600_000, 600_000],
        [1.5, null, 0],
        [-1, null, 0],
        [1e308, null, 0],
      ];
      rows.forEach(([saved, parsed, window], index) => {
        const loaded = loadedFromSettingsJson(`number-${index}`, saved);
        expect({
          saved,
          parsed: parseIdleExitMs(loaded),
          window: idleExitWindowMs(loaded),
        }).toEqual({ saved, parsed, window });
        expect(parseIdleExitMs(loaded)).toBe(parseIdleExitMs(String(saved)));
      });
    });

    it("reads JSON that is neither text nor a number as a value the worker ignores, never throwing", () => {
      [null, [60], { seconds: 60 }].forEach((saved, index) => {
        const loaded = loadedFromSettingsJson(`not-text-${index}`, saved);
        expect({
          saved,
          parsed: parseIdleExitMs(loaded),
          window: idleExitWindowMs(loaded),
        }).toEqual({ saved, parsed: null, window: 0 });
      });
    });
  });
});

describe("worker-idle-exit-wiring.test.ts", () => {
  // WorkerService.startIdleExitMonitor wires the monitor to the worker's real

  // signals. These tests run it on a bare prototype (no providers, database,

  // signal handlers or HTTP server) with a controlled clock and interval.

  afterEach(() => mock.restore());

  function fixture(options: { shutdownSettles?: boolean } = {}) {
    const worker = Object.create(WorkerService.prototype) as any;
    const signals = { inFlightRequests: 0, viewerClients: 0 };
    // Unless a test opts in, the shutdown never settles, so the idle path's
    // process.exit can never run after the mocks are restored.
    const shutdown = mock((_reason: string) =>
      options.shutdownSettles ? Promise.resolve() : new Promise<void>(() => {}),
    );
    Object.assign(worker, {
      idleExitMonitor: null,
      transcriptWatcher: null,
      memoryFileWatcher: null,
      lastAiInteraction: null,
      sessionManager: {
        hasSessionActivitySince: () => false,
        getTotalQueueDepth: () => 0,
      },
      server: {
        getLastRequestAt: () => null,
        getInFlightRequestCount: () => signals.inFlightRequests,
      },
      sseBroadcaster: { getClientCount: () => signals.viewerClients },
      shutdown,
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    spyOn(logger, "info").mockImplementation(() => {});
    spyOn(logger, "debug").mockImplementation(() => {});
    let nowMs = 1_000_000;
    spyOn(Date, "now").mockImplementation(() => nowMs);
    let tick: () => void = () => {
      throw new Error("no idle-exit interval armed");
    };
    const interval = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
      tick = callback;
      return { unref() {} };
    }) as any);
    spyOn(globalThis, "clearInterval").mockImplementation(() => {});
    const exit = spyOn(process, "exit").mockImplementation((() => undefined) as any);
    return {
      worker,
      signals,
      shutdown,
      warn,
      interval,
      exit,
      advance: (ms: number) => {
        nowMs += ms;
      },
      tick: () => tick(),
    };
  }

  const settings = (overrides: Record<string, string> = {}) => ({
    CLAUDE_MEM_IDLE_EXIT_SEC: "600",
    CLAUDE_MEM_WORKER_AUTOSTART: "true",
    ...overrides,
  });

  const warned = (warn: ReturnType<typeof spyOn>, text: string) =>
    warn.mock.calls.some((call) => String(call[1]).includes(text));

  describe("WorkerService.startIdleExitMonitor", () => {
    it("never constructs the monitor for the default 0", () => {
      const h = fixture();
      h.worker.startIdleExitMonitor(settings({ CLAUDE_MEM_IDLE_EXIT_SEC: "0" }));
      expect(h.worker.idleExitMonitor).toBeNull();
      expect(h.interval).not.toHaveBeenCalled();
      expect(h.warn).not.toHaveBeenCalled();
    });

    it("warns and stays off for a value that is not whole seconds or overflows milliseconds", () => {
      for (const value of ["abc", "1.5", "-1", "1e308"]) {
        const h = fixture();
        h.worker.startIdleExitMonitor(settings({ CLAUDE_MEM_IDLE_EXIT_SEC: value }));
        expect(h.worker.idleExitMonitor).toBeNull();
        expect(h.interval).not.toHaveBeenCalled();
        expect(warned(h.warn, "invalid CLAUDE_MEM_IDLE_EXIT_SEC")).toBe(true);
        mock.restore();
      }
    });

    it("stays off with CLAUDE_MEM_WORKER_AUTOSTART=false, since nothing would start the worker again", () => {
      const h = fixture();
      h.worker.startIdleExitMonitor(settings({ CLAUDE_MEM_WORKER_AUTOSTART: "false" }));
      expect(h.worker.idleExitMonitor).toBeNull();
      expect(h.interval).not.toHaveBeenCalled();
      expect(warned(h.warn, "CLAUDE_MEM_WORKER_AUTOSTART=false")).toBe(true);
    });

    it("raises a window under 60 s to the 60 s minimum", () => {
      const h = fixture();
      h.worker.startIdleExitMonitor(settings({ CLAUDE_MEM_IDLE_EXIT_SEC: "5" }));
      expect(h.worker.idleExitMonitor).toBeInstanceOf(IdleExitMonitor);
      expect(warned(h.warn, "60 s minimum")).toBe(true);
      h.advance(59_000);
      h.tick();
      expect(h.shutdown).not.toHaveBeenCalled();
      h.advance(1_000);
      h.tick();
      expect(h.shutdown).toHaveBeenCalledWith("idle");
    });

    it("stays off while memory folders are watched, so external notes remain captured", () => {
      const h = fixture();
      h.worker.memoryFileWatcher = { stop() {} };
      h.worker.startIdleExitMonitor(settings());
      expect(h.worker.idleExitMonitor).toBeNull();
      expect(h.interval).not.toHaveBeenCalled();
      expect(warned(h.warn, "memory-file watches are active")).toBe(true);
    });

    it("stays up while a viewer is connected or a request is open, then exits through the idle shutdown", async () => {
      const h = fixture({ shutdownSettles: true });
      h.worker.startIdleExitMonitor(settings());
      expect(h.worker.idleExitMonitor.isRunning()).toBe(true);

      h.signals.viewerClients = 1; // a viewer tab on the event stream
      h.advance(600_000);
      h.tick();
      h.signals.viewerClients = 0;
      h.signals.inFlightRequests = 1; // a corpus prime that outlasts the window
      h.advance(600_000);
      h.tick();
      expect(h.shutdown).not.toHaveBeenCalled();

      h.signals.inFlightRequests = 0;
      h.advance(599_000);
      h.tick();
      expect(h.shutdown).not.toHaveBeenCalled();
      h.advance(1_000);
      h.tick();
      expect(h.shutdown).toHaveBeenCalledTimes(1);
      expect(h.shutdown).toHaveBeenCalledWith("idle");
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      expect(h.exit).toHaveBeenCalledWith(0);
    });
  });

  describe("SessionManager.hasSessionActivitySince", () => {
    it("counts a running generator as activity, so an in-flight observer reply is never cut off", () => {
      const manager = new SessionManager({} as never);
      const sessions = (manager as any).sessions as Map<
        number,
        { lastGeneratorActivity: number; generatorPromise: Promise<void> | null }
      >;
      const session = {
        lastGeneratorActivity: 1_000,
        generatorPromise: null as Promise<void> | null,
      };
      sessions.set(1, session);

      expect(manager.hasSessionActivitySince(5_000)).toBe(false);
      session.generatorPromise = new Promise<void>(() => {}); // waiting on the provider, nothing buffered
      expect(manager.hasSessionActivitySince(5_000)).toBe(true);
      session.generatorPromise = null;
      session.lastGeneratorActivity = 5_000;
      expect(manager.hasSessionActivitySince(5_000)).toBe(true);
    });
  });
});

describe("worker-processing-status-broadcast.test.ts", () => {
  afterEach(() => mock.restore());

  function fixture() {
    // Exercise broadcastProcessingStatus without constructing providers, opening
    // a database, installing signal handlers, or starting an HTTP server.
    const worker = Object.create(WorkerService.prototype) as any;
    const status = { queueDepth: 3, activeSessions: 1 };
    const broadcast = mock((_event: unknown) => {});
    Object.assign(worker, {
      sessionManager: {
        getTotalQueueDepth: () => status.queueDepth,
        getTotalActiveWork: async () => status.queueDepth,
        getActiveSessionCount: () => status.activeSessions,
      },
      sseBroadcaster: { broadcast },
    });
    const info = spyOn(logger, "info").mockImplementation(() => {});
    spyOn(logger, "debug").mockImplementation(() => {});
    const broadcastProcessingStatus = async (): Promise<void> => {
      worker.broadcastProcessingStatus();
      // Let a deferred implementation finish before the assertions read it.
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    return { status, broadcast, info, broadcastProcessingStatus };
  }

  describe("WorkerService.broadcastProcessingStatus (#4087)", () => {
    it("sends one processing_status frame per queue-depth change, not one per claim or reset", async () => {
      const { status, broadcast, info, broadcastProcessingStatus } = fixture();

      // A batch cycling through claim and reset calls this on every buffer
      // mutation while the reported depth stays the same.
      for (let call = 0; call < 50; call++) await broadcastProcessingStatus();
      expect(broadcast).toHaveBeenCalledTimes(1);
      expect(broadcast).toHaveBeenLastCalledWith({
        type: "processing_status",
        isProcessing: true,
        queueDepth: 3,
      });

      // The frame carries no session count, so a session starting alone is not news.
      status.activeSessions = 2;
      await broadcastProcessingStatus();
      expect(broadcast).toHaveBeenCalledTimes(1);

      status.queueDepth = 0;
      await broadcastProcessingStatus();
      await broadcastProcessingStatus();
      expect(broadcast).toHaveBeenCalledTimes(2);
      expect(broadcast).toHaveBeenLastCalledWith({
        type: "processing_status",
        isProcessing: false,
        queueDepth: 0,
      });

      status.queueDepth = 3;
      await broadcastProcessingStatus();
      expect(broadcast).toHaveBeenCalledTimes(3);
      expect(broadcast).toHaveBeenLastCalledWith({
        type: "processing_status",
        isProcessing: true,
        queueDepth: 3,
      });

      const statusLinesAtInfo = info.mock.calls.filter(([, message]) => message === "Broadcasting processing status");
      expect(statusLinesAtInfo).toHaveLength(0);
    });
  });
});

describe("worker-shutdown-sequence.test.ts", () => {
  // runShutdownSequence lives in src/services/worker-shutdown.ts (not

  // worker-service.ts) precisely so this test can import it without triggering

  // worker-service.ts's top-level side effects (isMainModule bootstrap,

  // bun:sqlite, MCP SDK, telemetry) — same seam precedent as restart-verify.ts.

  // WorkerService.shutdown() delegates to this function with its real deps, so

  // these tests exercise the production guard/deadline/handoff logic directly.

  const PORT = 45678;

  const SCRIPT = "/marketplace/plugin/scripts/worker-service.cjs";

  interface Harness {
    options: ShutdownSequenceOptions;
    guard: { shuttingDown: boolean };
    calls: string[]; // ordered event log
    counters: {
      beforeGraceful: number;
      graceful: number;
      forceStop: number;
      supervisorCascade: number;
      waitForPortFree: number;
      removePidFile: number;
      spawnDaemon: number;
    };
    spawnArgs: Array<{ scriptPath: string; port: number }>;
  }

  function makeHarness(
    overrides: {
      reason?: WorkerShutdownReason;
      gracefulDeadlineMs?: number;
      beforeGracefulThrows?: boolean;
      graceful?: () => Promise<void>;
      forceStop?: () => Promise<void>;
      supervisorCascade?: () => Promise<void>;
      portFree?: boolean;
      spawnResult?: number | undefined;
      spawnThrows?: boolean;
    } = {},
  ): Harness {
    const guard = { shuttingDown: false };
    const calls: string[] = [];
    const counters = {
      beforeGraceful: 0,
      graceful: 0,
      forceStop: 0,
      supervisorCascade: 0,
      waitForPortFree: 0,
      removePidFile: 0,
      spawnDaemon: 0,
    };
    const spawnArgs: Array<{ scriptPath: string; port: number }> = [];

    const options: ShutdownSequenceOptions = {
      reason: overrides.reason ?? "stop",
      isShuttingDown: () => guard.shuttingDown,
      markShuttingDown: () => {
        guard.shuttingDown = true;
      },
      beforeGracefulShutdown: async () => {
        counters.beforeGraceful++;
        calls.push("beforeGraceful");
        if (overrides.beforeGracefulThrows) {
          throw new Error("telemetry flush failed");
        }
      },
      performGracefulShutdown: () => {
        counters.graceful++;
        calls.push("graceful");
        return overrides.graceful ? overrides.graceful() : Promise.resolve();
      },
      gracefulDeadlineMs: overrides.gracefulDeadlineMs ?? 1000,
      forceStopCommandsStillRunning: () => {
        counters.forceStop++;
        calls.push("forceStopCommandsStillRunning");
        return overrides.forceStop ? overrides.forceStop() : Promise.resolve();
      },
      stopEveryRegisteredChildProcess: () => {
        counters.supervisorCascade++;
        calls.push("stopEveryRegisteredChildProcess");
        return overrides.supervisorCascade ? overrides.supervisorCascade() : Promise.resolve();
      },
      restartHandoff: {
        port: PORT,
        portFreeTimeoutMs: 1000,
        resolveSuccessorScript: () => SCRIPT,
        waitForPortFree: async (port: number) => {
          counters.waitForPortFree++;
          calls.push(`waitForPortFree:${port}`);
          return overrides.portFree ?? true;
        },
        removePidFile: () => {
          counters.removePidFile++;
          calls.push("removePidFile");
        },
        spawnDaemon: (scriptPath: string, port: number) => {
          counters.spawnDaemon++;
          calls.push("spawnDaemon");
          spawnArgs.push({ scriptPath, port });
          if (overrides.spawnThrows) {
            throw new Error("Supervisor is shutting down, refusing to spawn worker daemon");
          }
          return "spawnResult" in overrides ? overrides.spawnResult : 9999;
        },
      },
    };

    return { options, guard, calls, counters, spawnArgs };
  }

  describe("runShutdownSequence — re-entrancy guard", () => {
    it("runs performGracefulShutdown exactly once when shutdown is invoked twice", async () => {
      const h = makeHarness({ reason: "stop" });

      await runShutdownSequence(h.options);
      await runShutdownSequence(h.options); // re-entrant call: must be a no-op

      expect(h.counters.graceful).toBe(1);
      expect(h.counters.beforeGraceful).toBe(1);
      expect(h.counters.forceStop).toBe(1);
      expect(h.guard.shuttingDown).toBe(true);
    });

    it("blocks a concurrent second invocation (guard is set synchronously at entry)", async () => {
      const h = makeHarness({
        reason: "stop",
        // Graceful takes a tick so the second call overlaps the first.
        graceful: () => new Promise((resolve) => setTimeout(resolve, 20)),
      });

      await Promise.all([runShutdownSequence(h.options), runShutdownSequence(h.options)]);

      expect(h.counters.graceful).toBe(1);
      expect(h.counters.beforeGraceful).toBe(1);
    });
  });

  describe("runShutdownSequence — pre-graceful bookkeeping guard", () => {
    it("proceeds to graceful shutdown and the restart handoff when beforeGracefulShutdown throws", async () => {
      const h = makeHarness({ reason: "restart", beforeGracefulThrows: true });

      await runShutdownSequence(h.options); // must not throw

      // Bookkeeping failure is logged and skipped; the sequence still drains
      // gracefully and still hands off to the successor.
      expect(h.counters.beforeGraceful).toBe(1);
      expect(h.counters.graceful).toBe(1);
      expect(h.counters.waitForPortFree).toBe(1);
      expect(h.counters.spawnDaemon).toBe(1);
    });
  });

  describe("runShutdownSequence — graceful-shutdown deadline", () => {
    it("proceeds when performGracefulShutdown never resolves (hard deadline)", async () => {
      const h = makeHarness({
        reason: "restart",
        gracefulDeadlineMs: 50,
        graceful: () =>
          new Promise<void>(() => {
            /* hangs forever — unbounded session drain */
          }),
      });

      const start = Date.now();
      await runShutdownSequence(h.options);
      const elapsed = Date.now() - start;

      // Deadlined and continued into the restart handoff anyway.
      expect(elapsed).toBeLessThan(2000);
      expect(h.counters.waitForPortFree).toBe(1);
      expect(h.counters.spawnDaemon).toBe(1);
    });

    it("proceeds (and does not reject) when performGracefulShutdown rejects", async () => {
      const h = makeHarness({
        reason: "restart",
        graceful: () => Promise.reject(new Error("db close failed")),
      });

      await runShutdownSequence(h.options); // must not throw

      expect(h.counters.spawnDaemon).toBe(1);
    });
  });

  describe("runShutdownSequence — force-stopping the commands still running, before the worker exits", () => {
    // The callers exit the process once the sequence returns (flushResponseThen, the supervisor's signal handler, the idle
    // exit), and a restart spawns its successor in it: the force stop comes after the graceful shutdown and before both.
    it("runs once the graceful shutdown has finished, and before the restart handoff", async () => {
      const h = makeHarness({ reason: "restart" });

      await runShutdownSequence(h.options);

      expect(h.counters.forceStop).toBe(1);
      expect(h.calls).toEqual([
        "beforeGraceful",
        "graceful",
        "forceStopCommandsStillRunning",
        `waitForPortFree:${PORT}`,
        "removePidFile",
        "spawnDaemon",
      ]);
    });

    it("runs when the graceful shutdown runs out of its deadline, before the sequence returns", async () => {
      const h = makeHarness({
        reason: "signal",
        gracefulDeadlineMs: 50,
        graceful: () =>
          new Promise<void>(() => {
            /* hangs forever — unbounded session drain */
          }),
      });

      await runShutdownSequence(h.options);

      expect(h.calls).toEqual([
        "beforeGraceful",
        "graceful",
        "forceStopCommandsStillRunning",
        "stopEveryRegisteredChildProcess",
      ]);
    });

    it("runs when the graceful shutdown fails", async () => {
      const h = makeHarness({
        reason: "idle",
        graceful: () => Promise.reject(new Error("db close failed")),
      });

      await runShutdownSequence(h.options);

      expect(h.calls).toEqual([
        "beforeGraceful",
        "graceful",
        "forceStopCommandsStillRunning",
        "stopEveryRegisteredChildProcess",
      ]);
    });

    it("returns only once the force stop has finished, since the process exits then", async () => {
      let finishForceStop!: () => void;
      const h = makeHarness({
        reason: "signal",
        forceStop: () =>
          new Promise<void>((resolve) => {
            finishForceStop = resolve;
          }),
      });
      let returned = false;

      const sequence = runShutdownSequence(h.options).then(() => {
        returned = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(h.counters.forceStop).toBe(1);
      expect(returned).toBe(false);

      finishForceStop();
      await sequence;
      expect(returned).toBe(true);
    });

    it("still hands off to the successor (and does not reject) when the force stop throws", async () => {
      const h = makeHarness({
        reason: "restart",
        forceStop: () => Promise.reject(new Error("process table unreadable")),
      });

      await runShutdownSequence(h.options); // must not throw

      expect(h.counters.forceStop).toBe(1);
      expect(h.counters.spawnDaemon).toBe(1);
    });
  });

  describe("runShutdownSequence — the supervisor's cascade, when the graceful shutdown did not finish", () => {
    // performGracefulShutdown runs the cascade as its last step. Past the deadline it may not have got there, or may be
    // running it, released by the force stop; spawnDaemon refuses while it runs. So it is run, or waited for, again.
    it("runs after the force stop when the graceful shutdown runs out of its deadline, and before the restart handoff", async () => {
      const h = makeHarness({
        reason: "restart",
        gracefulDeadlineMs: 50,
        graceful: () =>
          new Promise<void>(() => {
            /* hangs forever — unbounded session drain */
          }),
      });

      await runShutdownSequence(h.options);

      expect(h.counters.supervisorCascade).toBe(1);
      expect(h.calls).toEqual([
        "beforeGraceful",
        "graceful",
        "forceStopCommandsStillRunning",
        "stopEveryRegisteredChildProcess",
        `waitForPortFree:${PORT}`,
        "removePidFile",
        "spawnDaemon",
      ]);
    });

    it("returns only once the cascade has finished, since the process exits then", async () => {
      let finishCascade!: () => void;
      const h = makeHarness({
        reason: "signal",
        gracefulDeadlineMs: 50,
        graceful: () =>
          new Promise<void>(() => {
            /* hangs forever — unbounded session drain */
          }),
        supervisorCascade: () =>
          new Promise<void>((resolve) => {
            finishCascade = resolve;
          }),
      });
      let returned = false;

      const sequence = runShutdownSequence(h.options).then(() => {
        returned = true;
      });
      while (h.counters.supervisorCascade === 0) await new Promise((resolve) => setTimeout(resolve, 10));
      await new Promise((resolve) => setImmediate(resolve));
      expect(returned).toBe(false);

      finishCascade();
      await sequence;
      expect(returned).toBe(true);
    });

    it("is not run again when the graceful shutdown finished: its last step ran it", async () => {
      const h = makeHarness({ reason: "stop" });

      await runShutdownSequence(h.options);

      expect(h.counters.supervisorCascade).toBe(0);
    });

    it("still hands off to the successor (and does not reject) when the cascade throws", async () => {
      const h = makeHarness({
        reason: "restart",
        graceful: () => Promise.reject(new Error("db close failed")),
        supervisorCascade: () => Promise.reject(new Error("process table unreadable")),
      });

      await runShutdownSequence(h.options); // must not throw

      expect(h.counters.supervisorCascade).toBe(1);
      expect(h.counters.spawnDaemon).toBe(1);
    });
  });

  describe("runShutdownSequence — restart successor handoff", () => {
    it("spawns the successor only AFTER the port is confirmed free (restart)", async () => {
      const h = makeHarness({ reason: "restart", portFree: true });

      await runShutdownSequence(h.options);

      expect(h.counters.spawnDaemon).toBe(1);
      expect(h.spawnArgs[0]).toEqual({ scriptPath: SCRIPT, port: PORT });
      // Ordering: graceful → port-free confirmation → pid-file cleanup → spawn.
      const order = h.calls;
      expect(order.indexOf(`waitForPortFree:${PORT}`)).toBeGreaterThan(order.indexOf("graceful"));
      expect(order.indexOf("removePidFile")).toBeGreaterThan(order.indexOf(`waitForPortFree:${PORT}`));
      expect(order.indexOf("spawnDaemon")).toBeGreaterThan(order.indexOf("removePidFile"));
    });

    it("never spawns when the port never frees", async () => {
      const h = makeHarness({ reason: "restart", portFree: false });

      await runShutdownSequence(h.options);

      expect(h.counters.waitForPortFree).toBe(1);
      expect(h.counters.removePidFile).toBe(0);
      expect(h.counters.spawnDaemon).toBe(0);
    });

    it("stays kill-only for reason 'stop'", async () => {
      const h = makeHarness({ reason: "stop" });

      await runShutdownSequence(h.options);

      expect(h.counters.waitForPortFree).toBe(0);
      expect(h.counters.spawnDaemon).toBe(0);
    });

    it("stays kill-only for reason 'signal'", async () => {
      const h = makeHarness({ reason: "signal" });

      await runShutdownSequence(h.options);

      expect(h.counters.waitForPortFree).toBe(0);
      expect(h.counters.spawnDaemon).toBe(0);
    });

    it("stays kill-only for reason 'idle' (idle-exit monitor)", async () => {
      const h = makeHarness({ reason: "idle" });

      await runShutdownSequence(h.options);

      // An idle exit is a graceful stop — the drain runs, no successor spawn.
      expect(h.counters.beforeGraceful).toBe(1);
      expect(h.counters.graceful).toBe(1);
      expect(h.counters.waitForPortFree).toBe(0);
      expect(h.counters.removePidFile).toBe(0);
      expect(h.counters.spawnDaemon).toBe(0);
    });

    it("completes (logging loudly, not throwing) when spawnDaemon returns undefined", async () => {
      const h = makeHarness({ reason: "restart", spawnResult: undefined });

      await runShutdownSequence(h.options); // must not throw

      expect(h.counters.spawnDaemon).toBe(1);
    });

    it("completes when spawnDaemon throws (supervisor refusing mid-cascade)", async () => {
      const h = makeHarness({ reason: "restart", spawnThrows: true });

      await runShutdownSequence(h.options); // must not throw

      expect(h.counters.spawnDaemon).toBe(1);
    });
  });
});

describe("worker-start-resolution.test.ts", () => {
  describe("worker-service start script resolution (#6228)", () => {
    let root: string;
    const savedOverride = process.env.CLAUDE_MEM_WORKER_SCRIPT_PATH;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "claude-mem-start-resolution-"));
      delete process.env.CLAUDE_MEM_WORKER_SCRIPT_PATH;
    });

    afterEach(() => {
      mock.restore();
      rmSync(root, { recursive: true, force: true });
      if (savedOverride === undefined) delete process.env.CLAUDE_MEM_WORKER_SCRIPT_PATH;
      else process.env.CLAUDE_MEM_WORKER_SCRIPT_PATH = savedOverride;
    });

    it("starts the dependency-complete cache worker instead of the invoking marketplace copy", async () => {
      const cacheRoot = join(root, "cache", "thedotmack", "claude-mem");
      const cachePlugin = join(cacheRoot, "15.3.0");
      const marketplaceRoot = join(root, "marketplaces", "thedotmack");
      const marketplacePlugin = join(marketplaceRoot, "plugin");
      const cacheScript = join(cachePlugin, "scripts", "worker-service.cjs");
      const marketplaceScript = join(marketplacePlugin, "scripts", "worker-service.cjs");
      for (const plugin of [cachePlugin, marketplacePlugin]) {
        mkdirSync(join(plugin, "scripts"), { recursive: true });
        writeFileSync(join(plugin, "scripts", "worker-service.cjs"), "// fake worker\n");
        writeFileSync(join(plugin, "package.json"), JSON.stringify({ dependencies: { "test-dep": "*" } }));
      }
      writeFileSync(join(marketplaceRoot, "package.json"), JSON.stringify({ version: "15.3.0" }));
      mkdirSync(join(cachePlugin, "node_modules", "test-dep"), {
        recursive: true,
      });
      writeFileSync(join(cachePlugin, "node_modules", "test-dep", "package.json"), "{}");

      // Keep the real resolver and its dependency checks; only replace its search
      // roots so this test cannot discover the user's installed worker.
      spyOn(workerUtils, "resolveWorkerScriptPath").mockImplementation(
        () =>
          workerUtils.resolveWorkerScript({
            cacheRoot,
            marketplaceRoot,
            cwd: marketplaceRoot,
            runningModuleFile: marketplaceScript,
          })?.scriptPath ?? null,
      );
      const start = spyOn(spawner, "ensureWorkerStarted").mockResolvedValue("warming");

      expect(await ensureWorkerStarted(39001)).toBe("warming");
      expect(start).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledWith(39001, cacheScript);
    });

    it("falls back to the current script when no installed worker can be resolved", async () => {
      spyOn(workerUtils, "resolveWorkerScriptPath").mockReturnValue(null);
      const start = spyOn(spawner, "ensureWorkerStarted").mockResolvedValue("ready");

      expect(await ensureWorkerStarted(39002)).toBe("ready");
      expect(start).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledWith(39002, join(import.meta.dir, "../../src/services/worker-service.ts"));
    });
  });
});
