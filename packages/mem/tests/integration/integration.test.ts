// Merged from 4 test files (chroma-windows-lifecycle.test.ts, deep-search-http-isolation.test.ts, deep-search-process.test.ts, redaction-wired.test.ts); each keeps its own describe block.
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, spyOn } from "bun:test";
import fs, { mkdtempSync, rmSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path, { join } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { SessionStore } from "../../src/services/sqlite/SessionStore.js";
import { configureToolUseIndex } from "../../src/services/sqlite/tool-use-search.js";
import { DeepSearchClient } from "../../src/services/deep-search/DeepSearchClient.js";
import { getDeepSearchProgram } from "../../src/services/deep-search/child-program.js";
import { readSnapshotProbe, waitForReadSnapshot } from "../helpers/deep-search-snapshot.js";
import { _resetRedactionConfigCache } from "../../src/utils/redaction.js";
import { stripMemoryTags, stripTags } from "../../src/utils/tag-stripping.js";
import { normalizeStoredPromptText } from "../../src/services/sqlite/prompt-storage.js";
import { SettingsDefaultsManager } from "../../src/shared/SettingsDefaultsManager.js";

describe("chroma-windows-lifecycle.test.ts", () => {
  /**
   * Real chroma-mcp lifecycle smoke over the PRODUCTION path (#3610 / plan-22).
   *
   * HONESTY NOTE — read before trusting this file as proof of anything:
   *
   * This suite is EXPECTED TO PASS ON MAIN. It is a regression sentinel, not a
   * fail-on-main gate. ChromaMcpManager.stop() on main already funnels through
   * disposeCurrentSubprocess() -> killProcessTree(), which is `taskkill /T /F`
   * on Windows — so a manager-only create/add/query/stop round trip cannot
   * demonstrate the #3482 bug. The single-PID kill that actually orphans the
   * uvx -> uv -> python chain lives in the WORKER RECYCLE path
   * (ensureWorkerRunning in src/shared/worker-utils.ts), and that is exercised
   * by worker-recycle-windows.test.ts, which IS the fail-on-main gate.
   *
   * What this file is genuinely worth:
   *   - it proves chroma-mcp actually starts, indexes and retrieves on Windows
   *     via the production code path (nothing here mocks the transport);
   *   - it asserts the document comes back BY ID, so a silently-empty result set
   *     fails instead of passing as "no exception thrown";
   *   - the polluted-env variant is a real #3552 gate: with a foreign
   *     VIRTUAL_ENV/PYTHONHOME/PYTHONPATH/CONDA_PREFIX in the environment, an
   *     unsanitized child dies on a numpy ABI clash during chromadb import.
   */

  const RUN_CHROMA = process.env.CLAUDE_MEM_TEST_CHROMA === "1";

  const RUN_POLLUTED = process.env.CLAUDE_MEM_TEST_CHROMA_POLLUTED_ENV === "1";

  // A cold uvx resolve + chromadb build is minutes, not seconds, on a cold CI

  // cache. The suite-level bun --timeout in CI must exceed this.

  const ROUND_TRIP_TIMEOUT_MS = 600_000;

  /**
   * CLAUDE_MEM_DATA_DIR must already be set in the ENVIRONMENT before this
   * process starts — src/shared/paths.ts resolves DATA_DIR into a module-level
   * const at import time, so assigning process.env here would be a no-op that
   * silently pointed the run at the developer's real ~/.claude-mem. CI sets it
   * under runner.temp; locally, export it before invoking bun.
   */

  function assertIsolatedDataDir(): void {
    const dataDir = process.env.CLAUDE_MEM_DATA_DIR;
    if (!dataDir) {
      throw new Error(
        "CLAUDE_MEM_DATA_DIR must be set before starting this process — refusing to run against the default data dir",
      );
    }
    fs.mkdirSync(dataDir, { recursive: true });
  }

  async function roundTrip(label: string): Promise<{ ids: string[]; documentId: string; rootPid: number | undefined }> {
    const { ChromaMcpManager } = await import("../../src/services/sync/ChromaMcpManager.js");
    const { getSupervisor } = await import("../../src/supervisor/index.js");

    await ChromaMcpManager.reset();
    const manager = ChromaMcpManager.getInstance();
    const collection = `winlifecycle_${label}_${Date.now()}`;
    const documentId = `doc_${label}_${Date.now()}`;

    try {
      // callTool() is the public surface; it drives ensureConnected() -> spawn
      // -> MCP handshake internally. Nothing below reaches into SDK privates.
      await manager.callTool("chroma_create_collection", {
        collection_name: collection,
      });

      await manager.callTool("chroma_add_documents", {
        collection_name: collection,
        documents: ["claude-mem windows lifecycle probe document"],
        ids: [documentId],
      });

      const queryResult = await manager.callTool("chroma_query_documents", {
        collection_name: collection,
        query_texts: ["windows lifecycle probe"],
        n_results: 1,
      });

      // Read the root pid from the PRODUCTION supervisor registry — the same
      // record ChromaMcpManager registers under CHROMA_SUPERVISOR_ID — rather
      // than poking at the MCP SDK's private _process field.
      const record = getSupervisor()
        .getRegistry()
        .getAll()
        .find((r) => r.id === "chroma-mcp");

      // callTool() returns chroma's structured result, not MCP text content.
      // `ids` is per-query-text, so it nests one level: [[ "doc_..." ]].
      const rawIds = (queryResult as { ids?: unknown }).ids;
      const ids = Array.isArray(rawIds)
        ? (rawIds.flat(2) as unknown[]).filter((value): value is string => typeof value === "string")
        : [];

      return { ids, documentId, rootPid: record?.pid };
    } finally {
      await ChromaMcpManager.reset();
    }
  }

  describe.if(RUN_CHROMA)("ChromaMcpManager teardown reaps the whole tree", () => {
    beforeAll(() => {
      assertIsolatedDataDir();
    });

    // Regression cover for the teardown reorder. Graceful-first close means the
    // direct child (uvx) can exit before we escalate, so the ONLY thing that
    // still reaches uv -> python -> chroma-mcp is the descendant set captured
    // before the close. When that enumeration returned [] — as the pgrep-based
    // walk did on Windows — the escalation was skipped, the re-scan found
    // nothing, and the chain was orphaned by the very manager this work exists
    // to fix. Nothing in the suite could see that, which is why this exists.
    //
    // Runs on every platform. On Windows it is the direct guard on the CIM
    // enumeration path; on POSIX it guards the pgrep path and the reap.
    it(
      "leaves no orphaned descendants after stop()",
      async () => {
        const { ChromaMcpManager } = await import("../../src/services/sync/ChromaMcpManager.js");
        const { getSupervisor } = await import("../../src/supervisor/index.js");
        const { collectDescendantPids } = await import("../../src/shared/kill-process-tree.js");
        const { snapshotDescendants, survivingProcesses, describeProcesses } =
          await import("./helpers/process-tree.js");

        await ChromaMcpManager.reset();
        const manager = ChromaMcpManager.getInstance();
        const collection = `teardown_${Date.now()}`;

        let snapshot: ReturnType<typeof snapshotDescendants> = [];
        try {
          await manager.callTool("chroma_create_collection", {
            collection_name: collection,
          });

          const record = getSupervisor()
            .getRegistry()
            .getAll()
            .find((r) => r.id === "chroma-mcp");
          expect(record?.pid).toBeGreaterThan(0);
          const rootPid = record!.pid;

          // The PRODUCTION enumeration must see the chain. This is the assertion
          // that fails outright on a platform where collectDescendantPids cannot
          // enumerate — the exact shape of the Windows regression.
          const productionView = await collectDescendantPids(rootPid);
          expect(productionView.length).toBeGreaterThan(0);

          // Independent snapshot via the test helper, with identity captured.
          snapshot = snapshotDescendants(rootPid);
          expect(snapshot.length).toBeGreaterThan(0);
        } finally {
          await ChromaMcpManager.reset();
        }

        // Poll: teardown reaps asynchronously.
        const deadline = Date.now() + 30_000;
        let survivors = survivingProcesses(snapshot);
        while (survivors.length > 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          survivors = survivingProcesses(snapshot);
        }

        expect(
          survivors.length === 0,
          `chroma-mcp descendants survived manager teardown: ${describeProcesses(survivors)}`,
        ).toBe(true);
      },
      ROUND_TRIP_TIMEOUT_MS,
    );
  });

  describe.if(RUN_CHROMA && RUN_POLLUTED)("chroma-mcp with a hostile ambient Python env (#3552)", () => {
    const saved = new Map<string, string | undefined>();

    beforeAll(() => {
      assertIsolatedDataDir();

      // Exactly the shape of an activated venv / conda shell. Unsanitized, uvx's
      // child imports this interpreter's site-packages on top of uv's and dies
      // during chromadb import — silently, before the MCP handshake.
      const pollution: Record<string, string> = {
        VIRTUAL_ENV: path.join(os.tmpdir(), "claude-mem-fake-venv"),
        PYTHONHOME: path.join(os.tmpdir(), "claude-mem-fake-pythonhome"),
        PYTHONPATH: path.join(os.tmpdir(), "claude-mem-fake-sitepackages"),
        CONDA_PREFIX: path.join(os.tmpdir(), "claude-mem-fake-conda"),
        CONDA_DEFAULT_ENV: "claude-mem-fake-env",
      };
      for (const [key, value] of Object.entries(pollution)) {
        saved.set(key, process.env[key]);
        process.env[key] = value;
      }
    });

    afterAll(() => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    it(
      "still round-trips a document with a foreign interpreter in the env",
      async () => {
        const { ids, documentId } = await roundTrip("polluted");

        expect(ids).toContain(documentId);
      },
      ROUND_TRIP_TIMEOUT_MS,
    );
  });
});

describe("deep-search-http-isolation.test.ts", () => {
  it.each([false, true])(
    "keeps real context rendering and HTTP responses available during a native deep scan (probe contention: %s)",
    (contention) => {
      const dir = mkdtempSync(join(tmpdir(), "cm-deep-http-"));
      try {
        const child = spawnSync(process.execPath, ["tests/fixtures/deep-search-http-isolation.ts"], {
          encoding: "utf8",
          timeout: 60_000,
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: dir,
            CLAUDE_CONFIG_DIR: dir,
            CLAUDE_MEM_MODES_DIR: join(process.cwd(), "modes"),
            CLAUDE_MEM_CHROMA_ENABLED: "false",
            CLAUDE_MEM_TELEMETRY_ENABLED: "false",
            DO_NOT_TRACK: "1",
            CM_TEST_SNAPSHOT_CONTENTION: String(contention),
          },
        });
        if (child.status !== 0)
          throw new Error(`Isolation fixture failed (${child.signal}): ${child.stderr.slice(-3000)}`);
        const result = JSON.parse(child.stdout.trim().split("\n").at(-1)!);
        expect(result.baseline.texts[0]).toContain("ORDINARY_CONTEXT_RECORD");
        expect(result.underLoad.texts.length).toBeGreaterThan(0);
        for (const text of result.underLoad.texts) expect(text).toBe(result.baseline.texts[0]);
        expect(result.health.ok).toBe(true);
        expect(result.ordinary.observations).toHaveLength(1);
        expect(result.ordinary).not.toHaveProperty("deep");
        expect(result.busy.deep).toEqual({
          status: "busy",
          complete: false,
          count: null,
          hasMore: null,
        });
        expect(result.timeout.deep).toEqual({
          status: "timeout",
          complete: false,
          count: null,
          hasMore: null,
        });
        expect(result.recovery.deep.status).toBe("ok");
        expect(result.recovery.toolUses).toHaveLength(1);
        // Only samples bracketed by an actual pinned read snapshot are reported.
        // No fixed 10-requests-within-600ms assumption or real-corpus p95 claim.
        console.log(
          JSON.stringify({
            contextBaselineMs: result.baseline.times,
            contextDuringDeepMs: result.underLoad.times,
          }),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    70_000,
  );
});

describe("deep-search-process.test.ts", () => {
  const clients: DeepSearchClient[] = [];

  const stores: SessionStore[] = [];

  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    stores.splice(0).forEach((s) => s.close());
    Bun.gc(true); // Finalize fixture statements before unlinking SQLite files on Windows.
    dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
  });

  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), "cm-deep-process-"));
    dirs.push(dir);
    const dbPath = join(dir, "memory.db");
    const store = new SessionStore(dbPath);
    stores.push(store);
    const write = (id: string, project = "one", response = "unique_marker 中文🧪", source = "claude-code") =>
      store.upsertToolUse({
        toolUseId: id,
        contentSessionId: "session",
        project,
        toolName: "Read",
        toolInput: "{}",
        toolResponse: response,
        createdAtEpoch: 1000,
        platformSource: source as any,
      });
    const client = (deadlineMs = 1000, program?: () => Promise<string>, spawnFn?: typeof spawn) => {
      const c = new DeepSearchClient(dbPath, {
        deadlineMs,
        program,
        spawn: spawnFn,
      });
      clients.push(c);
      return c;
    };
    return { store, write, client, dbPath };
  }

  describe("real deep search process", () => {
    it("cleans up the production child after host death during an observed raw SQL read", async () => {
      const f = fixture();
      f.write("a");
      const body = "一 " + Array.from({ length: 400 }, (_, i) => `x${i}`).join(" ");
      f.store.db.transaction(() => {
        for (let i = 0; i < 32000; i++) f.write(`slow-${i}`, "slow", body);
      })();
      configureToolUseIndex(f.store.db, true);
      const pinned = readSnapshotProbe(f.store.db);
      const host = spawn(
        process.execPath,
        [
          "-e",
          `
      import {DeepSearchClient} from './src/services/deep-search/DeepSearchClient.ts';
      import {spawn} from 'node:child_process';
      const client = new DeepSearchClient(${JSON.stringify(f.dbPath)}, {deadlineMs:10000, spawn: (...args) => {
        const child=spawn(...args); console.log(JSON.stringify({pid:child.pid})); return child;
      }});
      try { await client.search(${JSON.stringify(body + " absent")}, {project:'slow'}); }
      finally { await client.close(); }
    `,
        ],
        {
          cwd: process.cwd(),
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, BUN_BE_BUN: "1" },
        },
      );
      const hostExited = new Promise<void>((resolveExit) => host.once("close", () => resolveExit()));
      let childPid: number | undefined;
      host.stderr.resume();
      try {
        childPid = await new Promise<number>((resolvePid, reject) => {
          let output = "";
          const timer = setTimeout(() => reject(new Error("Production child not spawned")), 3000);
          host.stdout.on("data", (chunk) => {
            output += chunk.toString();
            if (output.includes("\n")) {
              clearTimeout(timer);
              resolvePid(JSON.parse(output.split("\n")[0]).pid);
            }
          });
          host.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
          });
          host.once("close", () => {
            clearTimeout(timer);
            reject(new Error("Host exited before spawning"));
          });
        });
        await waitForReadSnapshot(pinned, () => host.exitCode !== null || host.signalCode !== null, 3000);
        host.kill("SIGKILL");
        await hostExited;
        const deadline = performance.now() + 2000; // well before the child's 10 s deadline
        while (true) {
          try {
            process.kill(childPid!, 0);
          } catch {
            break;
          }
          if (performance.now() >= deadline) throw new Error("Production child survived its parent");
          await Bun.sleep(10);
        }
        expect((f.store.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as any).busy).toBe(0);
        expect((await f.client().search("unique_marker", { project: "one" })).deep.status).toBe("ok");
      } finally {
        host.kill("SIGKILL");
        await hostExited;
        if (childPid) {
          try {
            process.kill(childPid, "SIGKILL");
          } catch {}
        }
      }
    }, 60_000);

    it("queries stored data with project/platform/date scope and closes its read-only DB", async () => {
      const f = fixture();
      const id = f.write("a");
      f.write("b", "other");
      f.write("c", "one", "unique_marker", "codex");
      configureToolUseIndex(f.store.db, true);
      const before = f.store.db.query("SELECT total_changes() AS n").get();
      const c = f.client();
      const result = await c.search("unique_marker", {
        projects: ["one"],
        platformSource: "claude-code",
        dateRange: { start: 0, end: 2000 },
      });
      expect(result.deep).toEqual({
        status: "ok",
        complete: true,
        count: 1,
        hasMore: false,
      });
      expect(result.toolUses[0].id).toBe(id!);
      expect((await c.search("中文", { projects: ["one"] })).toolUses[0].snippet).toContain("中文");
      expect(f.store.db.query("SELECT total_changes() AS n").get()).toEqual(before);
      expect((f.store.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as any).busy).toBe(0);
    });

    it("flushes large UTF-8 replies before exit and reads committed data while a WAL writer is active", async () => {
      const f = fixture();
      const id = f.write("large");
      configureToolUseIndex(f.store.db, true);
      // Metadata is intentionally near the transport bound; snippets alone are
      // too small to exercise a pipe write spanning multiple buffers.
      const toolName = "测".repeat(40_000);
      f.store.db.run("UPDATE tool_uses SET tool_name = ? WHERE id = ?", [toolName, id!]);
      const c = f.client();
      f.store.db.run("BEGIN IMMEDIATE");
      try {
        f.store.db.run("UPDATE tool_uses SET tool_name = ? WHERE id = ?", ["uncommitted", id!]);
        for (let i = 0; i < 3; i++) {
          const result = await c.search("unique_marker", { project: "one" });
          expect(result.deep.status).toBe("ok");
          expect(result.toolUses[0].tool_name).toBe(toolName);
          expect(Buffer.byteLength(JSON.stringify(result))).toBeGreaterThan(120_000);
        }
      } finally {
        f.store.db.run("ROLLBACK");
      }
      expect((f.store.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as any).busy).toBe(0);
    });

    it("terminates actual native SQL, frees the WAL snapshot, and recovers", async () => {
      const f = fixture();
      f.write("a");
      configureToolUseIndex(f.store.db, true);
      // The production process/guard runs a real intentionally expensive substring
      // query. All terms but the last match, forcing a scan rather than LIMIT work.
      const terms = Array.from({ length: 400 }, (_, i) => `x${i}`);
      const body = "一 " + terms.join(" ");
      f.store.db.transaction(() => {
        for (let i = 0; i < 32000; i++) f.write(`slow-${i}`, "slow", body);
      })();
      const program = await getDeepSearchProgram(); // startup is tested separately
      const children: ReturnType<typeof spawn>[] = [];
      const launch = ((...args: Parameters<typeof spawn>) => {
        const p = spawn(...args);
        children.push(p);
        return p;
      }) as typeof spawn;
      const c = f.client(3000, async () => program, launch);
      const pinned = readSnapshotProbe(f.store.db);
      const started = performance.now();
      const pending = c.search(body + " missing", { project: "slow" });
      expect((await c.search("unique_marker")).deep.status).toBe("busy");
      await waitForReadSnapshot(pinned, () => !!children[0]?.signalCode, 2500);
      const result = await pending;
      expect(result.deep.status).toBe("timeout");
      expect(performance.now() - started).toBeLessThan(6000);
      await new Promise<void>((resolve) =>
        children[0].exitCode !== null || children[0].signalCode !== null
          ? resolve()
          : children[0].once("close", () => resolve()),
      );
      expect(children[0].signalCode).toBe("SIGKILL");
      const recovered = await c.search("unique_marker", { project: "one" });
      expect(recovered.deep.status).toBe("ok");
      expect(recovered.toolUses).toHaveLength(1);
      expect((f.store.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as any).busy).toBe(0);

      // A failed parent kill must keep the slot occupied. The independent guard
      // is exercised here, not replaced by a fake exit notification.
      for (const failure of ["return-false", "throw"]) {
        let processChild: ReturnType<typeof spawn> | undefined;
        const failingKill = ((...args: Parameters<typeof spawn>) => {
          const p = spawn(...args);
          processChild = p;
          p.kill = (() => {
            if (failure === "throw") throw new Error("fixture kill failure");
            return false;
          }) as any;
          return p;
        }) as typeof spawn;
        const guarded = f.client(3000, async () => program, failingKill);
        const query = guarded.search(body + " missing", { project: "slow" });
        await waitForReadSnapshot(pinned, () => false, 2500);
        expect((await query).deep.status).toBe("timeout");
        // The unit test pins the busy-before-close boundary deterministically.
        // Here the independent guard may already have exited on a slow runner.
        await guarded.close(); // resolves only when the child-side guard really exits
        expect(processChild!.exitCode !== null || processChild!.signalCode !== null).toBe(true);
        expect((f.store.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as any).busy).toBe(0);
      }
    }, 60_000);

    it("does not create a missing database or silently fall back to inline reads", async () => {
      const dir = mkdtempSync(join(tmpdir(), "cm-deep-missing-"));
      dirs.push(dir);
      const c = new DeepSearchClient(join(dir, "missing.db"));
      clients.push(c);
      expect((await c.search("needle")).deep.status).toBe("error");
    });
  });
});

describe("redaction-wired.test.ts", () => {
  const OPENAI_KEY = "sk-ABCDEFGHIJ1234567890abcdef";

  /**
   * Redaction lives inside stripTags, the one function every capture path goes
   * through (tool I/O, prompts and prompt storage, assistant messages,
   * server-beta events), so enabling it covers all of them at once.
   */

  describe("redaction at the tag-stripping choke point", () => {
    let loadSpy: ReturnType<typeof spyOn> | undefined;

    function useRedactionSetting(enabled: boolean): void {
      loadSpy?.mockRestore();
      loadSpy = spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
        ...SettingsDefaultsManager.getAllDefaults(),
        CLAUDE_MEM_REDACT_ENABLED: enabled ? "true" : "false",
      }));
      _resetRedactionConfigCache();
    }

    beforeEach(() => useRedactionSetting(true));

    afterEach(() => {
      loadSpy?.mockRestore();
      loadSpy = undefined;
      _resetRedactionConfigCache();
    });

    it("redacts after private tags are stripped", () => {
      const text = stripMemoryTags(
        `<private>hidden</private>curl -H "Authorization: Bearer ${OPENAI_KEY}" https://api`,
      );
      expect(text).toBe(`curl -H "Authorization: Bearer <redacted type='openai_key'/>" https://api`);
    });

    it("keeps the tag counts callers rely on", () => {
      const result = stripTags(`<private>a</private> ${OPENAI_KEY}`);
      expect(result.counts.private).toBe(1);
      expect(result.stripped).toBe("<redacted type='openai_key'/>");
    });

    it("covers stored prompt text (prompt-storage), which no per-site wrap reached", () => {
      expect(normalizeStoredPromptText(`use ${OPENAI_KEY} for the call`)).toBe(
        "use <redacted type='openai_key'/> for the call",
      );
    });

    it("leaves a JSON-stringified tool payload parseable", () => {
      const serialized = JSON.stringify({
        url: "https://api.example.com",
        headers: { Authorization: `Bearer ${OPENAI_KEY}` },
      });
      const parsed = JSON.parse(stripMemoryTags(serialized));
      expect(parsed.headers.Authorization).toBe("Bearer <redacted type='openai_key'/>");
      expect(parsed.url).toBe("https://api.example.com");
    });

    it("is a no-op while CLAUDE_MEM_REDACT_ENABLED is false (the default)", () => {
      useRedactionSetting(false);
      expect(stripMemoryTags(`token ${OPENAI_KEY}`)).toBe(`token ${OPENAI_KEY}`);
    });
  });
});
