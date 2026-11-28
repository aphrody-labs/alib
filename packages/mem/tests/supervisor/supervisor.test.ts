// Merged from 5 test files (env-sanitizer.test.ts, index.test.ts, orphan-chroma-sweep.test.ts, process-registry-superseded-entry.test.ts, worker-pid-ownership.test.ts); each keeps its own describe block.
import { describe, expect, it, afterEach, mock } from "bun:test";
import { sanitizeEnv } from "../../src/supervisor/env-sanitizer.js";
import { mkdirSync, rmSync, writeFileSync, mkdtempSync, symlinkSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { validateWorkerPidFile, type ValidateWorkerPidStatus } from "../../src/supervisor/index.js";
import {
  captureProcessStartToken,
  createProcessRegistry,
  verifyWorkerPidFileOwnership,
  type PidInfo,
  type WorkerCommandLineProbe,
} from "../../src/supervisor/process-registry.js";
import {
  findOrphanedChromaRoots,
  parseProcessTable,
  readProcessTablePosix,
  sweepOrphanedChromaTrees,
  type ProcessRow,
} from "../../src/supervisor/orphan-chroma-sweep.js";

describe("env-sanitizer.test.ts", () => {
  const KEPT = [
    ["PATH", "/usr/bin"],
    ["CLAUDE_CODE_OAUTH_TOKEN", "token"],
    ["CLAUDE_CODE_SKIP_BEDROCK_AUTH", "1"],
    ["CLAUDE_CODE_SKIP_VERTEX_AUTH", "1"],
    ["HOME", "/home/user"],
    ["NODE_PATH", "/usr/local/lib"],
    ["PATH", "/usr/bin:/usr/local/bin"],
    ["NODE_PATH", "/usr/local/lib/node_modules"],
    ["SHELL", "/bin/zsh"],
    ["USER", "developer"],
    ["LANG", "en_US.UTF-8"],
    ["KEEP", "yes"],
    ["DEFINED", "value"],
    ["CLAUDE_CODE_OAUTH_TOKEN", "oauth-token"],
    ["KEEP_ME", "yes"],
    ["CLAUDE_CODE_GIT_BASH_PATH", "C:\\Program Files\\Git\\bin\\bash.exe"],
    ["CLAUDE_CODE_TMPDIR", "/home/user/.cache/claude-tmp"],
    ["CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", "1"],
    ["CLAUDE_CODE_PATH", "C:\\Users\\me\\.local\\bin\\claude.exe"],
    ["CLAUDE_CODE_USE_FOUNDRY", "1"],
    ["CLAUDE_CODE_SKIP_FOUNDRY_AUTH", "1"],
    ["HTTP_PROXY", "http://corp-proxy:1234"],
    ["HTTPS_PROXY", "http://corp-proxy:1234"],
    ["ALL_PROXY", "socks5://corp-proxy:1080"],
    ["NO_PROXY", "localhost,127.0.0.1"],
    ["http_proxy", "http://corp-proxy:1234"],
    ["https_proxy", "http://corp-proxy:1234"],
    ["all_proxy", "socks5://corp-proxy:1080"],
    ["no_proxy", "localhost,127.0.0.1"],
    ["npm_config_proxy", "http://corp-proxy:1234"],
    ["npm_config_https_proxy", "http://corp-proxy:1234"],
    ["npm_config_noproxy", "localhost,127.0.0.1"],
    ["NODE_USE_ENV_PROXY", "1"],
    ["node_use_env_proxy", "1"],
    ["CLAUDE_CODE_OAUTH_TOKEN", "my-oauth-token"],
    ["CLAUDE_CODE_GIT_BASH_PATH", "/usr/bin/bash"],
    ["CLAUDE_CODE_USE_BEDROCK", "1"],
    ["CLAUDE_CODE_USE_VERTEX", "1"],
  ] as const;

  const STRIPPED = [
    ["CLAUDECODE_FOO", "bar"],
    ["CLAUDECODE_SOMETHING", "value"],
    ["CLAUDE_CODE_BAR", "baz"],
    ["CLAUDECODE", "1"],
    ["CLAUDE_CODE_SESSION", "session-123"],
    ["CLAUDE_CODE_ENTRYPOINT", "hook"],
    ["MCP_SESSION_ID", "mcp-abc"],
    ["CLAUDE_CODE_SESSION", "session"],
    ["CLAUDE_CODE_ENTRYPOINT", "entry"],
    ["MCP_SESSION_ID", "mcp"],
    ["CLAUDE_CODE_EFFORT_LEVEL", "high"],
    ["CLAUDE_CODE_RANDOM_OTHER", "should-be-stripped"],
    ["CLAUDE_CODE_ENTRYPOINT", "cli"],
    ["CLAUDE_CODE_ALWAYS_ENABLE_EFFORT", "1"],
    ["CLAUDE_CODE_INTERNAL_FLAG", "should-be-stripped"],
  ] as const;

  describe("sanitizeEnv", () => {
    it("preserves auth, proxy and user variables while removing session variables", () => {
      for (const [key, value] of KEPT) {
        expect(sanitizeEnv({ [key]: value })).toEqual({ [key]: value });
      }
      for (const [key, value] of STRIPPED) {
        expect(sanitizeEnv({ [key]: value })).toEqual({});
      }
      const onlyKept = Object.fromEntries(KEPT);
      expect(sanitizeEnv({ ...onlyKept, ...Object.fromEntries(STRIPPED) })).toEqual(onlyKept);
    });

    it("returns a new object without mutating the input and omits undefined values", () => {
      const original: NodeJS.ProcessEnv = {
        PATH: "/usr/bin",
        CLAUDECODE_FOO: "bar",
        UNDEFINED_KEY: undefined,
      };
      const originalCopy = { ...original };
      const result = sanitizeEnv(original);

      expect(result).not.toBe(original);
      expect(original).toEqual(originalCopy);
      expect(result).toEqual({ PATH: "/usr/bin" });
    });

    it("handles an empty env", () => {
      expect(sanitizeEnv({})).toEqual({});
    });
  });
});

describe("index.test.ts", () => {
  function makeTempDir(): string {
    const dir = path.join(tmpdir(), `claude-mem-index-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  const tempDirs: string[] = [];

  describe("validateWorkerPidFile", () => {
    afterEach(() => {
      while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    });

    it('returns "missing" when PID file does not exist', () => {
      const tempDir = makeTempDir();
      tempDirs.push(tempDir);
      const pidFilePath = path.join(tempDir, "worker.pid");

      const status = validateWorkerPidFile({ logAlive: false, pidFilePath });
      expect(status).toBe("missing");
    });

    it('returns "invalid" when PID file contains bad JSON', () => {
      const tempDir = makeTempDir();
      tempDirs.push(tempDir);
      const pidFilePath = path.join(tempDir, "worker.pid");
      writeFileSync(pidFilePath, "not-json!!!");

      const status = validateWorkerPidFile({ logAlive: false, pidFilePath });
      expect(status).toBe("invalid");
    });

    it('returns "stale" when PID file references a dead process', () => {
      const tempDir = makeTempDir();
      tempDirs.push(tempDir);
      const pidFilePath = path.join(tempDir, "worker.pid");
      writeFileSync(
        pidFilePath,
        JSON.stringify({
          pid: 2147483647,
          port: 37777,
          startedAt: new Date().toISOString(),
        }),
      );

      const status = validateWorkerPidFile({ logAlive: false, pidFilePath });
      expect(status).toBe("stale");
    });

    it('returns "alive" when PID file references the current process', () => {
      const tempDir = makeTempDir();
      tempDirs.push(tempDir);
      const pidFilePath = path.join(tempDir, "worker.pid");
      // With its start token, as every worker since v12.3.8 writes it. A
      // token-less record must also name worker-service.cjs on Linux (#4270),
      // which the test runner's command line does not.
      writeFileSync(
        pidFilePath,
        JSON.stringify({
          pid: process.pid,
          port: 37777,
          startedAt: new Date().toISOString(),
          startToken: captureProcessStartToken(process.pid) ?? undefined,
        }),
      );

      const status = validateWorkerPidFile({ logAlive: false, pidFilePath });
      expect(status).toBe("alive");
    });

    const tokenSupported = process.platform === "linux" || process.platform === "darwin";
    it.if(tokenSupported)('returns "stale" when startToken does not match the live PID (PID reused)', () => {
      const tempDir = makeTempDir();
      tempDirs.push(tempDir);
      const pidFilePath = path.join(tempDir, "worker.pid");
      writeFileSync(
        pidFilePath,
        JSON.stringify({
          pid: process.pid,
          port: 37777,
          startedAt: new Date().toISOString(),
          startToken: "token-from-a-different-incarnation",
        }),
      );

      const status = validateWorkerPidFile({ logAlive: false, pidFilePath });
      expect(status).toBe("stale");
    });
  });

  describe("Supervisor assertCanSpawn behavior", () => {
    it("assertCanSpawn throws when stopPromise is active (shutdown in progress)", async () => {
      const { getSupervisor } = require("../../src/supervisor/index.js");
      const supervisor = getSupervisor();

      const stopping = supervisor.stop();
      try {
        expect(() => supervisor.assertCanSpawn("test")).toThrow(/shutting down/);
      } finally {
        await stopping;
      }
    });

    it("registerProcess and unregisterProcess delegate to the registry", () => {
      const { getSupervisor } = require("../../src/supervisor/index.js");
      const supervisor = getSupervisor();
      const registry = supervisor.getRegistry();

      const testId = `test-${Date.now()}`;
      supervisor.registerProcess(testId, {
        pid: process.pid,
        type: "test",
        startedAt: new Date().toISOString(),
      });

      const found = registry.getAll().find((r: { id: string }) => r.id === testId);
      expect(found).toBeDefined();
      expect(found?.type).toBe("test");

      supervisor.unregisterProcess(testId);
      const afterUnregister = registry.getAll().find((r: { id: string }) => r.id === testId);
      expect(afterUnregister).toBeUndefined();
    });
  });
});

describe("orphan-chroma-sweep.test.ts", () => {
  const SELF = 4242;

  // A realistic table: our own live pair, an orphaned pair reparented to launchd, a pair whose worker

  // died but whose PID has not yet been recycled, an unrelated PID-1 daemon, and a bystander that

  // merely mentions chroma in a path but is not a launch.

  const UVX = "uvx --with chromadb==1.0.0 chroma-mcp --client-type persistent --data-dir /Users/x/.claude-mem/chroma";

  const UV = "uv tool uvx --with chromadb==1.0.0 chroma-mcp --client-type persistent";

  const PY =
    "/Users/x/.cache/uv/archive/abc/bin/python3.13 /Users/x/.cache/uv/archive/abc/bin/chroma-mcp --client-type persistent";

  const TABLE: ProcessRow[] = [
    { pid: 1, ppid: 0, command: "/sbin/launchd" },
    {
      pid: SELF,
      ppid: 1,
      command: "bun plugin/scripts/worker-service.cjs start",
    },
    // ours
    { pid: 5001, ppid: SELF, command: UVX },
    { pid: 5002, ppid: 5001, command: UV },
    { pid: 5003, ppid: 5002, command: PY },
    // orphan A: reparented to launchd
    { pid: 6001, ppid: 1, command: UVX },
    { pid: 6002, ppid: 6001, command: UV },
    { pid: 6003, ppid: 6002, command: PY },
    // orphan B: parent worker is dead (pid 7000 absent from the table)
    { pid: 7001, ppid: 7000, command: UVX },
    { pid: 7002, ppid: 7001, command: PY },
    // not ours to touch
    { pid: 8001, ppid: 1, command: "/usr/libexec/some-daemon" },
    { pid: 8002, ppid: 1, command: "vim /Users/x/notes/chroma-mcp-incident.md" },
  ];

  const alive = (pid: number): boolean => TABLE.some((r) => r.pid === pid);

  describe("readProcessTablePosix", () => {
    it.skipIf(process.platform === "win32")("reads this process with the platform ps", async () => {
      const rows = await readProcessTablePosix();
      const row = rows.find((row) => row.pid === process.pid);
      expect(row?.ppid).toBe(process.ppid);
      expect(row?.command).toContain("bun");
    });

    const busybox = process.platform === "linux" ? Bun.which("busybox") : null;

    it.skipIf(!busybox)("reads PID, parent PID and arguments with BusyBox ps", () => {
      const binDir = mkdtempSync(join(tmpdir(), "claude-mem-busybox-ps-"));
      try {
        symlinkSync(busybox!, join(binDir, "ps"));
        const modulePath = new URL("../../src/supervisor/orphan-chroma-sweep.ts", import.meta.url).href;
        // Use a child so replacing ps on PATH cannot affect other tests. This only reads
        // the process table; it never invokes the orphan sweep or signals any process.
        const child = Bun.spawnSync(
          [
            process.execPath,
            "-e",
            `
        import { readProcessTablePosix } from ${JSON.stringify(modulePath)};
        const rows = await readProcessTablePosix();
        console.log(JSON.stringify(rows.find(row => row.pid === process.pid) ?? null));
      `,
          ],
          {
            env: {
              ...process.env,
              PATH: `${binDir}:${process.env.PATH ?? ""}`,
            },
            timeout: 15_000,
          },
        );
        expect(child.exitCode).toBe(0);
        const row: ProcessRow = JSON.parse(child.stdout.toString());
        expect(row).not.toBeNull();
        expect(row.pid).toBeGreaterThan(0);
        expect(row.ppid).toBe(process.pid);
        expect(row.command).toContain(process.execPath);
        expect(row.command).toContain("readProcessTablePosix");
      } finally {
        rmSync(binDir, { recursive: true, force: true });
      }
    });
  });

  describe("parseProcessTable", () => {
    it("parses PID, parent PID and argument rows and ignores garbage", () => {
      const rows = parseProcessTable(
        ["  1     0 /sbin/launchd", " 6001     1 " + UVX, "not a row", "", "6003  6002 " + PY].join("\n"),
      );
      expect(rows).toHaveLength(3);
      expect(rows[1]).toEqual({ pid: 6001, ppid: 1, command: UVX });
      expect(rows[2]!.command).toBe(PY);
    });
  });

  describe("findOrphanedChromaRoots", () => {
    it("groups signature rows into trees and reports only the roots", () => {
      const { matched, roots } = findOrphanedChromaRoots(TABLE, {
        isAlive: alive,
        selfPid: SELF,
      });
      expect(matched.map((r) => r.pid).sort()).toEqual([5001, 5002, 5003, 6001, 6002, 6003, 7001, 7002]);
      expect(roots.map((r) => r.pid).sort()).toEqual([5001, 6001, 7001]);
    });

    it("flags roots whose parent is PID 1 or dead, and never our own children", () => {
      const { orphans } = findOrphanedChromaRoots(TABLE, {
        isAlive: alive,
        selfPid: SELF,
      });
      const pids = orphans.map((r) => r.pid).sort();
      expect(pids).toContain(6001); // reparented to launchd
      expect(pids).toContain(7001); // parent 7000 is gone
      expect(pids).not.toContain(5001); // ours
      expect(pids).not.toContain(6002); // a child, not a root
    });

    it("a bystander whose command line merely mentions chroma-mcp is not a candidate", () => {
      // `vim chroma-mcp-incident.md` under PID 1 must never be swept: the executable is not uvx, uv
      // or python. The python grandchild, whose argv ends in `.../bin/chroma-mcp`, still matches.
      const { matched, orphans } = findOrphanedChromaRoots(TABLE, {
        isAlive: alive,
        selfPid: SELF,
      });
      expect(matched.map((r) => r.pid)).not.toContain(8002);
      expect(orphans.map((r) => r.pid)).not.toContain(8002);
      expect(matched.map((r) => r.pid)).toContain(6003);
    });

    it("never treats the worker itself as a chroma row even if its command mentions chroma", () => {
      const rows: ProcessRow[] = [
        {
          pid: SELF,
          ppid: 1,
          command: "bun worker-service.cjs start --chroma-mcp-debug",
        },
      ];
      const { matched } = findOrphanedChromaRoots(rows, {
        isAlive: alive,
        selfPid: SELF,
      });
      expect(matched).toHaveLength(0);
    });
  });

  describe("sweepOrphanedChromaTrees", () => {
    it("kills each orphan root exactly once and leaves owned trees and children alone", async () => {
      const killed: number[] = [];
      const result = await sweepOrphanedChromaTrees({
        platform: "darwin",
        selfPid: SELF,
        isAlive: alive,
        readTable: async () => TABLE,
        killTree: async (pid) => {
          killed.push(pid);
        },
      });
      expect(killed.sort()).toEqual([6001, 7001]);
      expect(result).toMatchObject({
        matched: 8,
        trees: 3,
        orphans: 2,
        killed: 2,
        failed: 0,
        skipped: null,
      });
    });

    it("counts a failed kill and continues with the rest", async () => {
      const killed: number[] = [];
      const result = await sweepOrphanedChromaTrees({
        platform: "linux",
        selfPid: SELF,
        isAlive: alive,
        readTable: async () => TABLE,
        killTree: async (pid) => {
          if (pid === 6001) throw new Error("EPERM");
          killed.push(pid);
        },
      });
      expect(killed).toEqual([7001]);
      expect(result.killed).toBe(1);
      expect(result.failed).toBe(1);
    });

    it("drops a registry chroma row whose PID it just reaped, and only that one", async () => {
      const unregistered: string[] = [];
      const result = await sweepOrphanedChromaTrees({
        platform: "darwin",
        selfPid: SELF,
        isAlive: alive,
        readTable: async () => TABLE,
        killTree: async () => {},
        registry: {
          getAll: () => [
            {
              id: "chroma-mcp",
              pid: 6001,
              type: "chroma",
              startedAt: "2026-09-01T00:00:00Z",
              pgid: 6001,
            },
            {
              id: "worker",
              pid: SELF,
              type: "worker",
              startedAt: "2026-09-08T00:00:00Z",
            },
            {
              id: "sdk:1",
              pid: 9001,
              type: "sdk",
              startedAt: "2026-09-08T00:00:00Z",
            },
          ],
          unregister: (id) => {
            unregistered.push(id);
          },
        },
      });
      expect(unregistered).toEqual(["chroma-mcp"]);
      expect(result.unregistered).toBe(1);
    });

    it("is a no-op on Windows", async () => {
      let read = false;
      const result = await sweepOrphanedChromaTrees({
        platform: "win32",
        readTable: async () => {
          read = true;
          return TABLE;
        },
        killTree: async () => {
          throw new Error("must not be called");
        },
      });
      expect(read).toBe(false);
      expect(result.skipped).toBe("windows");
      expect(result.killed).toBe(0);
    });

    it("skips cleanly when the process table cannot be read", async () => {
      const result = await sweepOrphanedChromaTrees({
        platform: "darwin",
        readTable: async () => {
          throw new Error("ps: not found");
        },
        killTree: async () => {
          throw new Error("must not be called");
        },
      });
      expect(result.skipped).toBe("unreadable");
      expect(result.orphans).toBe(0);
    });
  });
});

describe("process-registry-superseded-entry.test.ts", () => {
  // A registry id can be reused while the process holding it is still running:

  // chroma always registers under the fixed `chroma-mcp`, so each new worker

  // generation registers over the last one. `register()` used to be a bare

  // `Map.set`, which dropped the running process's record — and nothing

  // signals a pid that is not in the map, because `runShutdownCascade` walks

  // `getAll()` and `pruneDeadEntries` only visits entries. The process went

  // unreachable by every reaper at once (#3301).

  //

  // A displaced but live record is now re-keyed instead, so it stays reapable.

  // Same fixtures the sibling suite uses: this process is alive by definition,

  // and 2147483647 is above every platform's pid ceiling, so it never is.

  const LIVE_PID = process.pid;

  const DEAD_PID = 2147483647;

  const tempDirs: string[] = [];

  function makeRegistry() {
    const dir = path.join(tmpdir(), `claude-mem-superseded-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    tempDirs.push(dir);
    const registryPath = path.join(dir, "supervisor.json");
    return { registry: createProcessRegistry(registryPath), registryPath };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("ProcessRegistry keeps a superseded live process reapable (#3301)", () => {
    it("re-keys the running process instead of dropping it", () => {
      const { registry } = makeRegistry();

      registry.register("chroma-mcp", {
        pid: LIVE_PID,
        type: "mcp",
        startedAt: "2026-03-15T00:00:00.000Z",
      });
      registry.register("chroma-mcp", {
        pid: DEAD_PID,
        type: "mcp",
        startedAt: "2026-03-15T00:00:05.000Z",
      });

      const records = registry.getAll();
      expect(records).toHaveLength(2);

      const superseded = records.find((record) => record.pid === LIVE_PID);
      expect(superseded).toBeDefined();
      expect(superseded!.id).not.toBe("chroma-mcp");
      expect(superseded!.type).toBe("mcp");
      expect(superseded!.startedAt).toBe("2026-03-15T00:00:00.000Z");

      // The id itself still resolves to the generation that claimed it.
      expect(records.find((record) => record.id === "chroma-mcp")?.pid).toBe(DEAD_PID);
    });

    it("replaces a record whose process has already exited", () => {
      const { registry } = makeRegistry();

      registry.register("chroma-mcp", {
        pid: DEAD_PID,
        type: "mcp",
        startedAt: "2026-03-15T00:00:00.000Z",
      });
      registry.register("chroma-mcp", {
        pid: LIVE_PID,
        type: "mcp",
        startedAt: "2026-03-15T00:00:05.000Z",
      });

      // Nothing to keep: the old pid is gone, so this must not grow the registry.
      expect(registry.getAll()).toHaveLength(1);
      expect(registry.getAll()[0]?.pid).toBe(LIVE_PID);
    });

    it("re-registering the same pid updates in place", () => {
      const { registry } = makeRegistry();

      registry.register("worker:1", {
        pid: LIVE_PID,
        type: "worker",
        startedAt: "2026-03-15T00:00:00.000Z",
      });
      registry.register("worker:1", {
        pid: LIVE_PID,
        type: "worker",
        startedAt: "2026-03-15T00:00:05.000Z",
        pgid: 99,
      });

      expect(registry.getAll()).toHaveLength(1);
      expect(registry.getAll()[0]?.pgid).toBe(99);
    });

    it("records one survivor however many times it is displaced", () => {
      const { registry } = makeRegistry();

      // The same live process loses the id three times over. Keyed by pid, so
      // the registry records it once rather than growing a row per generation.
      for (const pid of [DEAD_PID, DEAD_PID - 1, DEAD_PID - 2]) {
        registry.register("chroma-mcp", {
          pid: LIVE_PID,
          type: "mcp",
          startedAt: "2026-03-15T00:00:00.000Z",
        });
        registry.register("chroma-mcp", {
          pid,
          type: "mcp",
          startedAt: "2026-03-15T00:00:05.000Z",
        });
      }

      expect(registry.getAll()).toHaveLength(2);
      expect(registry.getAll().filter((record) => record.pid === LIVE_PID)).toHaveLength(1);
      expect(registry.getAll().find((record) => record.id === "chroma-mcp")?.pid).toBe(DEAD_PID - 2);
    });

    it("the running process keeps its ChildProcess handle under the new id", () => {
      const { registry } = makeRegistry();
      const handle = { pid: LIVE_PID } as unknown as Parameters<typeof registry.register>[2];

      registry.register("chroma-mcp", { pid: LIVE_PID, type: "mcp", startedAt: "2026-03-15T00:00:00.000Z" }, handle);
      registry.register("chroma-mcp", {
        pid: DEAD_PID,
        type: "mcp",
        startedAt: "2026-03-15T00:00:05.000Z",
      });

      const supersededId = registry.getAll().find((record) => record.pid === LIVE_PID)!.id;
      expect(registry.getRuntimeProcess(supersededId)).toBe(handle);
      // The id the new generation claimed must not still answer with the old
      // generation's handle.
      expect(registry.getRuntimeProcess("chroma-mcp")).toBeUndefined();
    });

    it("an old exit removes its superseded record without unregistering the replacement", () => {
      const { registry, registryPath } = makeRegistry();
      const oldHandle = { pid: LIVE_PID } as unknown as Parameters<typeof registry.register>[2];
      registry.register(
        "chroma-mcp",
        { pid: LIVE_PID, type: "chroma", startedAt: "2026-03-15T00:00:00.000Z" },
        oldHandle,
      );
      registry.register("chroma-mcp", {
        pid: DEAD_PID,
        type: "chroma",
        startedAt: "2026-03-15T00:00:05.000Z",
      });

      registry.unregister("chroma-mcp", LIVE_PID);

      expect(registry.getAll().map((record) => [record.id, record.pid])).toEqual([["chroma-mcp", DEAD_PID]]);
      expect(registry.getRuntimeProcess(`chroma-mcp#superseded:${LIVE_PID}`)).toBeUndefined();
      const persisted = JSON.parse(readFileSync(registryPath, "utf-8")) as {
        processes: Record<string, { pid: number }>;
      };
      expect(persisted.processes["chroma-mcp"]?.pid).toBe(DEAD_PID);
      expect(persisted.processes[`chroma-mcp#superseded:${LIVE_PID}`]).toBeUndefined();
    });

    it("ignores an exit whose pid belongs to neither the current nor a superseded record", () => {
      const { registry } = makeRegistry();
      registry.register("chroma-mcp", {
        pid: LIVE_PID,
        type: "chroma",
        startedAt: "2026-03-15T00:00:00.000Z",
      });
      registry.unregister("chroma-mcp", DEAD_PID);
      expect(registry.getAll().map((record) => record.pid)).toEqual([LIVE_PID]);
    });

    it("the retained record is pruned once its process exits", () => {
      const { registry } = makeRegistry();

      registry.register("chroma-mcp", {
        pid: LIVE_PID,
        type: "mcp",
        startedAt: "2026-03-15T00:00:00.000Z",
      });
      registry.register("chroma-mcp", {
        pid: DEAD_PID,
        type: "mcp",
        startedAt: "2026-03-15T00:00:05.000Z",
      });
      expect(registry.getAll()).toHaveLength(2);

      // Nothing leaks: the survivor is a normal entry, so the normal sweep
      // takes it. Both ids here are dead from the sweep's point of view except
      // the retained one, which is this process.
      expect(registry.pruneDeadEntries()).toBe(1);
      expect(registry.getAll().map((record) => record.pid)).toEqual([LIVE_PID]);
    });

    it("persists the retained record, so a restart can still reap it", () => {
      const { registry, registryPath } = makeRegistry();

      registry.register("chroma-mcp", {
        pid: LIVE_PID,
        type: "mcp",
        startedAt: "2026-03-15T00:00:00.000Z",
      });
      registry.register("chroma-mcp", {
        pid: DEAD_PID,
        type: "mcp",
        startedAt: "2026-03-15T00:00:05.000Z",
      });

      const persisted = JSON.parse(readFileSync(registryPath, "utf-8")) as {
        processes: Record<string, { pid: number }>;
      };
      expect(
        Object.values(persisted.processes)
          .map((entry) => entry.pid)
          .sort(),
      ).toEqual([LIVE_PID, DEAD_PID].sort());

      // A fresh supervisor reads it back and reaches the survivor.
      const reloaded = createProcessRegistry(registryPath);
      expect(reloaded.getAll().some((record) => record.pid === LIVE_PID)).toBe(true);
    });
  });
});

describe("worker-pid-ownership.test.ts", () => {
  // #4270: a worker PID record without a start token (written by a worker older

  // than v12.3.8, or when the token capture failed) used to pass for whatever

  // live process inherited the PID, so every later worker start was refused.

  // On Linux it must now name worker-service.cjs. The probe stands in for /proc

  // so the Linux rule runs on every platform; each record names this live test

  // process, so the liveness half of the check always passes.

  function tokenlessRecordForThisProcess(): PidInfo {
    return { pid: process.pid, port: 37777, startedAt: new Date().toISOString() };
  }

  function linuxProbe(readCommandLine: (pid: number) => string): WorkerCommandLineProbe {
    return { platform: "linux", readCommandLine };
  }

  const WORKER_COMMAND_LINE = [
    "/home/dev/.bun/bin/bun",
    "/home/dev/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs",
    "--daemon",
    "",
  ].join("\0");

  describe("verifyWorkerPidFileOwnership: token-less worker PID records (#4270)", () => {
    it("rejects a live PID whose command line runs another program (the PID was reused)", () => {
      const probe = linuxProbe(() => ["/usr/bin/sleep", "600", ""].join("\0"));
      expect(verifyWorkerPidFileOwnership(tokenlessRecordForThisProcess(), probe)).toBe(false);
    });

    it("accepts a live PID whose command line runs worker-service.cjs", () => {
      const probe = linuxProbe(() => WORKER_COMMAND_LINE);
      expect(verifyWorkerPidFileOwnership(tokenlessRecordForThisProcess(), probe)).toBe(true);
    });

    it("keeps trusting the live PID when its command line cannot be read", () => {
      const probe = linuxProbe(() => {
        throw new Error("EACCES: permission denied, open /proc/4242/cmdline");
      });
      expect(verifyWorkerPidFileOwnership(tokenlessRecordForThisProcess(), probe)).toBe(true);
    });

    it("leaves token-less records alone off Linux", () => {
      const readCommandLine = mock(() => "/usr/bin/sleep\0");
      expect(
        verifyWorkerPidFileOwnership(tokenlessRecordForThisProcess(), {
          platform: "darwin",
          readCommandLine,
        }),
      ).toBe(true);
      expect(readCommandLine).not.toHaveBeenCalled();
    });

    it("rejects a dead PID without reading a command line", () => {
      const readCommandLine = mock(() => WORKER_COMMAND_LINE);
      const deadRecord: PidInfo = {
        pid: 2147483647,
        port: 37777,
        startedAt: new Date().toISOString(),
      };
      expect(verifyWorkerPidFileOwnership(deadRecord, linuxProbe(readCommandLine))).toBe(false);
      expect(readCommandLine).not.toHaveBeenCalled();
    });

    const tokenSupported = process.platform === "linux" || process.platform === "darwin";
    it.if(tokenSupported)("decides a tokened record by its start token alone", () => {
      const readCommandLine = mock(() => "/usr/bin/sleep\0");
      const tokenedRecord: PidInfo = {
        ...tokenlessRecordForThisProcess(),
        startToken: captureProcessStartToken(process.pid) ?? undefined,
      };
      expect(tokenedRecord.startToken).toBeDefined();
      expect(verifyWorkerPidFileOwnership(tokenedRecord, linuxProbe(readCommandLine))).toBe(true);
      expect(readCommandLine).not.toHaveBeenCalled();
    });
  });
});
