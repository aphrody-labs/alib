// Merged from 6 test files (fallback-error-handler.test.ts, response-processor-failed-tool-evidence.test.ts, response-processor-file-evidence-spaces.test.ts, response-processor-patch-headers.test.ts, response-processor-registered-identity.test.ts, response-processor-summary-content.test.ts); each keeps its own describe block.
import { describe, it, expect, spyOn, afterEach, beforeEach, mock } from "bun:test";
import { isAbortError } from "#/services/worker/agents/FallbackErrorHandler.js";
import {
  extractObservationFileEvidence,
  processAgentResponse,
  snapshotResponseContext,
} from "#/services/worker/agents/ResponseProcessor.js";
import { SessionStore } from "#/services/sqlite/SessionStore.js";
import { SessionManager } from "#/services/worker/SessionManager.js";
import { getObservationsByFilePath } from "#/services/sqlite/observations/get.js";
import { ModeManager } from "#/services/domain/ModeManager.js";
import { SettingsDefaultsManager } from "#/shared/SettingsDefaultsManager.js";
import { type DatabaseManager } from "#/services/worker/DatabaseManager.js";
import { OpenRouterProvider } from "#/services/worker/OpenRouterProvider.js";
import { type SSEEventPayload, type WorkerRef } from "#/services/worker/agents/types.js";
import { parseAgentXml } from "#/sdk/parser.js";
import { logger } from "#/utils/logger.js";

describe("fallback-error-handler.test.ts", () => {
  describe("FallbackErrorHandler", () => {
    it("distinguishes aborts from other failures", () => {
      for (const error of [
        Object.assign(new Error("The operation was aborted"), {
          name: "AbortError",
        }),
        { name: "AbortError", message: "aborted" },
      ])
        expect(isAbortError(error)).toBe(true);
      for (const error of [
        new Error("Some error"),
        new TypeError("Type error"),
        Object.assign(new Error("timeout"), { name: "TimeoutError" }),
        null,
        undefined,
        "AbortError",
        { message: "error" },
        {},
      ])
        expect(isAbortError(error)).toBe(false);
    });
  });
});

describe("response-processor-failed-tool-evidence.test.ts", () => {
  // A denied or failed Write must not be stored as a completed files_modified

  // change: Cursor's postToolUseFailure reports the attempt, not a result (#5371).

  describe("extractObservationFileEvidence: failed tool calls", () => {
    const message = (over: Record<string, unknown>) => ({ type: "observation", ...over }) as any;

    it("records a successful edit", () => {
      const evidence = extractObservationFileEvidence([
        message({ tool_name: "Edit", tool_input: { file_path: "src/a.ts" } }),
      ]);

      expect(evidence.files_modified).toEqual(["src/a.ts"]);
    });

    it("ignores an edit whose response is marked as an error", () => {
      const evidence = extractObservationFileEvidence([
        message({
          tool_name: "Edit",
          tool_input: { file_path: "src/a.ts" },
          tool_response: { is_error: true, error: "permission denied" },
        }),
      ]);

      expect(evidence.files_modified).toEqual([]);
    });

    it("ignores a read whose response is marked as an error", () => {
      const evidence = extractObservationFileEvidence([
        message({
          tool_name: "Read",
          tool_input: { file_path: "src/a.ts" },
          tool_response: { isError: true },
        }),
      ]);

      expect(evidence.files_read).toEqual([]);
    });

    it("still records an edit whose response is a normal result", () => {
      const evidence = extractObservationFileEvidence([
        message({
          tool_name: "Edit",
          tool_input: { file_path: "src/b.ts" },
          tool_response: { success: true },
        }),
      ]);

      expect(evidence.files_modified).toEqual(["src/b.ts"]);
    });

    it("still records an edit whose stored response is a plain string result", () => {
      const evidence = extractObservationFileEvidence([
        message({
          tool_name: "Edit",
          tool_input: JSON.stringify({ file_path: "src/c.ts" }),
          tool_response: JSON.stringify('{"is_error":true}'),
        }),
      ]);

      expect(evidence.files_modified).toEqual(["src/c.ts"]);
    });
  });
});

describe("response-processor-file-evidence-spaces.test.ts", () => {
  describe("captured file paths containing edge whitespace", () => {
    it("keeps distinct read/write file names in the captured input", () => {
      const evidence = extractObservationFileEvidence([
        {
          type: "observation",
          tool_name: "Read",
          tool_input: { file_path: " src/read.ts" },
        },
        {
          type: "observation",
          tool_name: "Write",
          tool_input: JSON.stringify({ file_path: "src/write.ts " }),
        },
        {
          type: "observation",
          tool_name: "Edit",
          tool_input: { file_path: "src/write.ts" },
        },
        {
          type: "observation",
          tool_name: "MultiEdit",
          tool_input: { edits: [{ file_path: "\tsrc/tab.ts\t" }] },
        },
      ]);
      expect(evidence.files_read).toEqual([" src/read.ts"]);
      expect(evidence.files_modified).toEqual(["src/write.ts ", "src/write.ts", "\tsrc/tab.ts\t"]);
    });

    it("stores the queued Write under its exact path for file context lookup", async () => {
      const filePath = "/repo/file.ts ";
      const settings = spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
        ...SettingsDefaultsManager.getAllDefaults(),
        CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED: "false",
      }));
      const mode = ModeManager.getInstance() as unknown as {
        activeMode: unknown;
        activeModeId: unknown;
        loadMode(id: string): unknown;
      };
      const priorMode = mode.activeMode;
      const priorModeId = mode.activeModeId;
      mode.loadMode("code");
      const store = new SessionStore(":memory:");
      const dbManager = {
        getSessionById: (id: number) => store.getSessionById(id),
        getSessionStore: () => store,
        getChromaSync: () => null,
      } as unknown as DatabaseManager;
      const manager = new SessionManager(dbManager);
      const sid = store.createSDKSession("edge-path-content", "edge-project", "Write the file");
      const session = manager.initializeSession(sid, undefined, 1);
      session.memorySessionId = "edge-path-memory";
      store.ensureMemorySessionIdRegistered(sid, session.memorySessionId);
      session.lastGeneratorSource = "ingest";
      manager.queueObservation(sid, {
        tool_name: "Write",
        tool_input: { file_path: filePath },
        tool_response: "Written",
      });
      const messages = manager.getMessageIterator(sid);
      try {
        await messages.next();
        const result = await processAgentResponse(
          "<observation><type>change</type><title>Wrote the file</title></observation>",
          session,
          dbManager,
          manager,
          undefined,
          10,
          null,
          "SDK",
        );
        expect(
          getObservationsByFilePath(store.db, filePath, {
            projects: ["edge-project"],
          }).map((row) => row.id),
        ).toEqual(result!.observationIds);
        expect(
          getObservationsByFilePath(store.db, filePath.trim(), {
            projects: ["edge-project"],
          }),
        ).toEqual([]);
        expect(manager.getTotalQueueDepth()).toBe(0);
      } finally {
        session.abortController.abort();
        await messages.return(undefined);
        manager.removeSessionImmediate(sid);
        store.close();
        mode.activeMode = priorMode;
        mode.activeModeId = priorModeId;
        settings.mockRestore();
      }
    });
  });
});

describe("response-processor-patch-headers.test.ts", () => {
  const customUpdate = [
    "*** Begin Patch",
    "*** Update File: docs/guide.md",
    "@@",
    " *** Update File: docs/decoy.md",
    "-old",
    "+new",
    "*** End Patch",
  ].join("\n");

  function modifiedFiles(patch: string): string[] {
    return extractObservationFileEvidence([
      {
        type: "observation",
        tool_name: "apply_patch",
        tool_input: { command: patch },
        tool_response: "Success. Updated the following files.",
      },
    ]).files_modified;
  }

  describe("patch file headers versus document content", () => {
    it("does not promote custom patch context to a file header", () => {
      expect(modifiedFiles(customUpdate)).toEqual(["docs/guide.md"]);
    });

    it("does not promote added custom patch text to a unified file header", () => {
      expect(
        modifiedFiles(
          ["*** Begin Patch", "*** Add File: docs/new.md", "+++ b/docs/decoy-added.md", "*** End Patch"].join("\n"),
        ),
      ).toEqual(["docs/new.md"]);
    });

    it("ignores header-shaped context and changes inside a unified hunk", () => {
      expect(
        modifiedFiles(
          [
            "--- a/docs/guide.md",
            "+++ b/docs/guide.md",
            "@@ -1,4 +1,4 @@",
            " *** Update File: docs/decoy-custom.md",
            " +++ b/docs/decoy-context.md",
            "--- docs/decoy-old.md",
            "+++ b/docs/decoy-added.md",
            " last",
          ].join("\n"),
        ),
      ).toEqual(["docs/guide.md"]);
    });

    it("keeps later unified files after counted, single-line and empty hunks", () => {
      expect(
        modifiedFiles(
          [
            "--- a/one.md",
            "+++ b/one.md",
            "@@ -1 +1 @@",
            "-old",
            "\\ No newline at end of file",
            "+new",
            "\\ No newline at end of file",
            "--- /dev/null",
            "+++ b/two.md",
            "@@ -0,0 +1,2 @@",
            "+first",
            "+second",
            "--- a/three.md",
            "+++ /dev/null",
            "@@ -1 +0,0 @@",
            "-removed",
            "--- a/four.md",
            "+++ b/four.md",
            "@@ -1,0 +1,0 @@",
          ].join("\r\n"),
        ),
      ).toEqual(["one.md", "two.md", "four.md"]);
    });

    it("counts a blank context line whose leading space was stripped", () => {
      expect(
        modifiedFiles(
          [
            "--- a/one.md",
            "+++ b/one.md",
            "@@ -1,3 +1,3 @@",
            " first",
            "",
            "-old",
            "+new",
            "--- a/two.md",
            "+++ b/two.md",
            "@@ -1 +1 @@",
            "-before",
            "+after",
          ].join("\n"),
        ),
      ).toEqual(["one.md", "two.md"]);
    });

    it("keeps the next git file when a hunk overstates its line counts", () => {
      expect(
        modifiedFiles(
          [
            "diff --git a/one.md b/one.md",
            "--- a/one.md",
            "+++ b/one.md",
            "@@ -1,9 +1,9 @@",
            "-old",
            "+new",
            "diff --git a/two.md b/two.md",
            "--- a/two.md",
            "+++ b/two.md",
            "@@ -1 +1 @@",
            "-before",
            "+after",
          ].join("\n"),
        ),
      ).toEqual(["one.md", "two.md"]);
    });

    it("keeps custom update, rename, add and delete headers after their hunks", () => {
      expect(
        modifiedFiles(
          [
            "*** Begin Patch",
            "*** Update File: old.md",
            "*** Move to: moved.md",
            "@@",
            "-old",
            "+new",
            "*** Add File: added.md",
            "+content",
            "*** Delete File: deleted.md",
            "*** End Patch",
          ].join("\n"),
        ),
      ).toEqual(["old.md", "moved.md", "added.md", "deleted.md"]);
    });

    it("stores only the edited file when an observed patch changes documentation", async () => {
      const settings = spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
        ...SettingsDefaultsManager.getAllDefaults(),
        CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED: "false",
      }));
      const mode = ModeManager.getInstance() as unknown as {
        activeMode: unknown;
        activeModeId: unknown;
        loadMode(id: string): unknown;
      };
      const priorMode = mode.activeMode,
        priorModeId = mode.activeModeId;
      mode.loadMode("code");
      const store = new SessionStore(":memory:");
      const dbManager = {
        getSessionById: (id: number) => store.getSessionById(id),
        getSessionStore: () => store,
        getChromaSync: () => null,
      } as unknown as DatabaseManager;
      const manager = new SessionManager(dbManager);
      const sid = store.createSDKSession("patch-header-content", "patch-project", "Update documentation");
      const session = manager.initializeSession(sid, undefined, 1);
      session.memorySessionId = "patch-header-memory";
      store.ensureMemorySessionIdRegistered(sid, session.memorySessionId);
      session.lastGeneratorSource = "ingest";
      manager.queueObservation(sid, {
        tool_name: "apply_patch",
        tool_input: { command: customUpdate },
        tool_response: "Success. Updated the following files:\nM docs/guide.md",
      });
      const messages = manager.getMessageIterator(sid);
      try {
        await messages.next();
        const result = await processAgentResponse(
          "<observation><type>change</type><title>Updated patch documentation</title></observation>",
          session,
          dbManager,
          manager,
          undefined,
          10,
          null,
          "SDK",
        );
        expect(
          getObservationsByFilePath(store.db, "docs/guide.md", {
            projects: ["patch-project"],
          }).map((row) => row.id),
        ).toEqual(result!.observationIds);
        expect(
          getObservationsByFilePath(store.db, "docs/decoy.md", {
            projects: ["patch-project"],
          }),
        ).toEqual([]);
        expect(manager.getTotalQueueDepth()).toBe(0);
      } finally {
        session.abortController.abort();
        await messages.return(undefined);
        manager.removeSessionImmediate(sid);
        store.close();
        mode.activeMode = priorMode;
        mode.activeModeId = priorModeId;
        settings.mockRestore();
      }
    });
  });
});

describe("response-processor-registered-identity.test.ts", () => {
  describe("response metadata uses the registered memory identity", () => {
    for (const kind of ["observation", "summary"] as const)
      for (const rekey of [false, true]) {
        it(`uses the stored identity for ${kind} metadata${rekey ? " after an explicit rekey" : ""}`, async () => {
          const cleanup: Array<() => void | Promise<unknown>> = [];
          try {
            const settings = spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
              ...SettingsDefaultsManager.getAllDefaults(),
              CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED: "false",
            }));
            cleanup.push(() => settings.mockRestore());
            const mode = ModeManager.getInstance() as unknown as {
              activeMode: unknown;
              activeModeId: unknown;
              loadMode(id: string): unknown;
            };
            const priorMode = mode.activeMode;
            const priorModeId = mode.activeModeId;
            cleanup.push(() => {
              mode.activeMode = priorMode;
              mode.activeModeId = priorModeId;
            });
            mode.loadMode("code");
            const store = new SessionStore(":memory:");
            cleanup.push(() => store.close());
            const synced: Array<{ id: number; memorySessionId: string }> = [];
            const chroma = {
              async syncObservation(id: number, memorySessionId: string) {
                synced.push({ id, memorySessionId });
              },
              async syncSummary(id: number, memorySessionId: string) {
                synced.push({ id, memorySessionId });
              },
            };
            const dbManager = {
              getSessionById: (id: number) => store.getSessionById(id),
              getSessionStore: () => store,
              getChromaSync: () => chroma,
            } as unknown as DatabaseManager;
            const manager = new SessionManager(dbManager);
            const sid = store.createSDKSession("registered-content", "registered-project", "Capture a second turn");
            store.ensureMemorySessionIdRegistered(sid, "first-memory");
            const session = manager.initializeSession(sid, undefined, 2);
            cleanup.push(() => {
              session.abortController.abort();
              manager.removeSessionImmediate(sid);
            });
            // Claude starts a fresh SDK process per turn; the database retains the first identity.
            session.memorySessionId = "second-sdk-memory";
            expect(store.ensureMemorySessionIdRegistered(sid, session.memorySessionId)).toBe("first-memory");
            const receiptId = store.upsertToolUse({
              toolUseId: "second-tool",
              contentSessionId: session.contentSessionId,
              sessionDbId: sid,
              project: session.project,
              toolName: "Read",
              toolInput: "{}",
              toolResponse: "Read file",
            });
            if (kind === "summary") manager.queueSummarize(sid, "Read example");
            else
              manager.queueObservation(sid, {
                tool_name: "Read",
                tool_input: { file_path: "src/example.ts" },
                tool_response: "Read file",
                toolUseId: "second-tool",
              });
            const messages = manager.getMessageIterator(sid);
            cleanup.push(() => messages.return(undefined));
            const events: SSEEventPayload[] = [];
            await messages.next();
            const durableId = rekey ? "deliberately-rekeyed-memory" : "first-memory";
            if (rekey) store.updateMemorySessionId(sid, durableId);
            const xml =
              kind === "summary"
                ? "<summary><request>Read example</request><investigated>Read the example file</investigated></summary>"
                : "<observation><type>discovery</type><title>Read example</title></observation>";
            const result = await processAgentResponse(
              xml,
              session,
              dbManager,
              manager,
              { sseBroadcaster: { broadcast: (event) => events.push(event) } },
              10,
              null,
              "SDK",
            );
            const stored =
              kind === "observation"
                ? store.getObservationById(result!.observationIds[0])!
                : (store.db
                    .query("SELECT id, memory_session_id FROM session_summaries WHERE id = ?")
                    .get(result!.summaryId!) as {
                    id: number;
                    memory_session_id: string;
                  });
            expect(synced).toEqual([{ id: stored.id, memorySessionId: stored.memory_session_id }]);
            if (kind === "observation") {
              const receipt = store.getToolUsesByIds([receiptId!])[0];
              expect(receipt.observation_id).toBe(stored.id);
              expect(receipt.memory_session_id).toBe(stored.memory_session_id);
              const event = events.find((event) => event.type === "new_observation");
              expect(event?.type === "new_observation" ? event.observation.memory_session_id : null).toBe(
                stored.memory_session_id,
              );
            } else {
              const event = events.find((event) => event.type === "new_summary");
              expect(event?.type === "new_summary" ? event.summary.id : null).toBe(stored.id);
              expect(event?.type === "new_summary" ? event.summary.session_id : null).toBe(session.contentSessionId);
            }
            expect(stored.memory_session_id).toBe(durableId);
            expect(session.memorySessionId).toBe("second-sdk-memory");
            expect(manager.getTotalQueueDepth()).toBe(0);
          } finally {
            for (const release of cleanup.reverse()) await release();
          }
        });
      }

    it("keeps prior receipts discoverable when a fresh provider registers its session identity", async () => {
      const cleanup: Array<() => void | Promise<unknown>> = [];
      try {
        const settings = spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
          ...SettingsDefaultsManager.getAllDefaults(),
          CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED: "false",
          CLAUDE_MEM_OPENROUTER_API_KEY: "owned-fixture-key",
          CLAUDE_MEM_OBSERVER_CONTEXT_WINDOW: "200000",
          CLAUDE_MEM_OBSERVE_BARE_PROMPTS: "false",
        }));
        cleanup.push(() => settings.mockRestore());
        const mode = ModeManager.getInstance() as unknown as {
          activeMode: unknown;
          activeModeId: unknown;
          loadMode(id: string): unknown;
        };
        const oldMode = mode.activeMode,
          oldModeId = mode.activeModeId;
        cleanup.push(() => {
          mode.activeMode = oldMode;
          mode.activeModeId = oldModeId;
        });
        mode.loadMode("code");
        const store = new SessionStore(":memory:");
        cleanup.push(() => store.close());
        const db = {
          getSessionStore: () => store,
          getSessionById: (id: number) => store.getSessionById(id),
          getChromaSync: () => null,
        } as unknown as DatabaseManager;
        const manager = new SessionManager(db);
        const sid = store.createSDKSession("provider-change-content", "owned-project", "Read file");
        store.ensureMemorySessionIdRegistered(sid, "old-sdk-memory");
        const oldSession = manager.initializeSession(sid, undefined, 1);
        cleanup.push(() => {
          oldSession.abortController.abort();
          manager.removeSessionImmediate(sid);
        });
        oldSession.memorySessionId = "old-sdk-memory";
        const receiptId = store.upsertToolUse({
          toolUseId: "pending-tool",
          contentSessionId: oldSession.contentSessionId,
          sessionDbId: sid,
          memorySessionId: "old-sdk-memory",
          project: oldSession.project,
          toolName: "Read",
        });
        const observation = store.storeObservation(
          "old-sdk-memory",
          oldSession.project,
          {
            type: "discovery",
            title: "Prior provider file",
            subtitle: null,
            narrative: null,
            facts: [],
            concepts: [],
            files_read: [],
            files_modified: [],
          },
          1,
        );
        store.linkToolUsesToObservation({
          contentSessionId: oldSession.contentSessionId,
          toolUseIds: ["pending-tool"],
          observationId: observation.id,
          memorySessionId: "old-sdk-memory",
        });
        // A fresh provider generation starts without the prior SDK's lifecycle id.
        // Abort its loop before starting: only its actual registration path runs.
        oldSession.abortController.abort();
        const newSession = { ...oldSession, memorySessionId: null };
        const fetch = spyOn(globalThis, "fetch").mockImplementation(() => {
          throw new Error("No provider HTTP request is expected in this registration fixture");
        });
        cleanup.push(() => fetch.mockRestore());
        await new OpenRouterProvider(db, manager).startSession(newSession);
        const registeredId = store.getSessionById(sid).memory_session_id!;
        // A provider switch must retain the durable identity, not rekey stored memories.
        expect(registeredId).toBe("old-sdk-memory");
        expect(newSession.memorySessionId).toBe(registeredId);
        expect(store.queryToolUses({ memorySessionId: registeredId }).map((row) => row.id)).toEqual([receiptId!]);
        expect(store.getObservationById(observation.id)?.memory_session_id).toBe(registeredId);
        const receipt = store.getToolUsesByIds([receiptId!])[0];
        expect(receipt.memory_session_id).toBe(registeredId);
        expect(receipt.observation_id).toBe(observation.id);
        expect(fetch).not.toHaveBeenCalled();
        expect(oldSession.memorySessionId).toBe("old-sdk-memory");
        expect(manager.getTotalQueueDepth()).toBe(0);
      } finally {
        for (const release of cleanup.reverse()) await release();
      }
    });
  });
});

describe("response-processor-summary-content.test.ts", () => {
  let store: SessionStore;

  let db: DatabaseManager;

  let manager: SessionManager;

  let session: ReturnType<SessionManager["initializeSession"]>;

  let messages: ReturnType<SessionManager["getMessageIterator"]>;

  let settingsSpy: ReturnType<typeof spyOn>;

  let warnSpy: ReturnType<typeof spyOn>;

  let worker: WorkerRef;

  const broadcast = mock(() => {});

  const interaction = mock(() => {});

  const status = mock(() => {});

  beforeEach(() => {
    settingsSpy = spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
      ...SettingsDefaultsManager.getAllDefaults(),
      CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED: "false",
      CLAUDE_MEM_TELEGRAM_ENABLED: "false",

      CLAUDE_MEM_LINE_ANCHORS_ENABLED: "false",
    }));
    warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    broadcast.mockClear();
    interaction.mockClear();
    status.mockClear();
    worker = {
      sseBroadcaster: { broadcast },
      recordAiInteraction: interaction,
      broadcastProcessingStatus: status,
    };
    store = new SessionStore(":memory:");
    db = {
      getSessionById: (id: number) => store.getSessionById(id),
      getSessionStore: () => store,
      getChromaSync: () => null,
    } as unknown as DatabaseManager;
    manager = new SessionManager(db);
    const sid = store.createSDKSession("summary-content", "test-project", "Fix login");
    session = manager.initializeSession(sid, undefined, 1);
    session.memorySessionId = "summary-memory";
    store.ensureMemorySessionIdRegistered(sid, session.memorySessionId);
    session.lastGeneratorSource = "summarize";
    messages = manager.getMessageIterator(sid);
  });

  afterEach(async () => {
    session.abortController.abort();
    await messages.return(undefined);
    manager.removeSessionImmediate(session.sessionDbId);
    store.close();
    warnSpy.mockRestore();
    settingsSpy.mockRestore();
  });

  const rows = () =>
    store.db
      .query("SELECT request, investigated, learned, completed, next_steps, notes FROM session_summaries ORDER BY id")
      .all();

  const respond = (text: string) =>
    processAgentResponse(text, session, db, manager, worker, 10, null, "SDK", undefined, undefined, {
      ...snapshotResponseContext(session),
      promptNumber: manager.getClaimedMessages(session.sessionDbId)[0]?.prompt_number ?? session.lastPromptNumber,
    });

  async function claimSummary(prompt = 1) {
    manager.queueSummarize(session.sessionDbId, "Synthetic assistant response", prompt);
    expect((await messages.next()).value.type).toBe("summarize");
  }

  describe("generated summaries need progress content before storage", () => {
    for (const [name, body] of [
      ["request only", "<request>Private request text</request>"],
      ["future plans only", "<next_steps>Private future plan</next_steps>"],
      [
        "request and future plans",
        "<request>Private request text</request><next_steps>Private future plan</next_steps>",
      ],
      [
        "empty progress fields",
        "<request>Private request text</request><investigated></investigated><learned> &#32;&#10; </learned><completed>\t</completed><notes> </notes>",
      ],
      ["empty CDATA", "<notes><![CDATA[]]></notes>"],
      ["whitespace CDATA", "<completed><![CDATA[ \t\n ]]></completed>"],
      ["comment only", "<investigated><!-- not progress --></investigated>"],
      [
        "comments mixed with empty literals",
        "<request>Private request text</request><next_steps>Private future plan</next_steps><learned><!-- hidden --><![CDATA[ ]]>&#32;</learned>",
      ],
      ["markup-only notes", "<request>Private request text</request><notes><br/></notes>"],
      ["an empty paragraph element", "<notes><p></p></notes>"],
      ["a self-closing element in completed", "<completed><x/></completed>"],
      ["markup around a comment", "<investigated><p><!-- hidden --></p> <br /></investigated>"],
    ]) {
      it(`ends ${name} without storing, announcing success, or requesting a retry`, async () => {
        await claimSummary();
        session.consecutiveInvalidOutputs = 1;
        session.invalidOutputBatchKey = String(session.claimedMessageIds[0]);
        session.consecutiveContextOverflows = 1;
        session.pendingAgentId = "fixture-agent";
        session.pendingAgentType = "fixture-type";
        const raw = `<summary>${body}</summary>`;
        expect(parseAgentXml(raw).valid).toBe(true);
        expect(await respond(raw)).toBeNull();
        expect(rows()).toEqual([]);
        expect(session.lastSummaryStored).toBe(false);
        expect(manager.getTotalQueueDepth()).toBe(0);
        expect(session.claimedMessageIds).toEqual([]);
        expect(session.earliestPendingTimestamp).toBeNull();
        expect(session.abortController.signal.aborted).toBe(false);
        expect(session.abortReason ?? null).toBeNull();
        expect(session.consecutiveInvalidOutputs).toBe(0);
        expect(session.invalidOutputBatchKey).toBeNull();
        expect(session.consecutiveContextOverflows).toBe(0);
        expect(session.pendingAgentId).toBeNull();
        expect(session.pendingAgentType).toBeNull();
        expect(broadcast).not.toHaveBeenCalled();
        expect(interaction).not.toHaveBeenCalled();
        expect(status).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(warnSpy.mock.calls)).toContain("missing_progress_content");
        expect(JSON.stringify(warnSpy.mock.calls)).not.toContain("Private");
        // Already-sent conversation history is not rewritten to manufacture a retry.
        expect(session.conversationHistory.at(-1)?.content).toBe(raw);
      });
    }

    for (const [field, value, expected] of [
      ["notes", "Migration needs a backup &amp; review.", "Migration needs a backup & review."],
      ["investigated", "Read the JWT expiry handler.", "Read the JWT expiry handler."],
      ["learned", "JWT expiry is measured in seconds.", "JWT expiry is measured in seconds."],
      ["completed", "Corrected the expiry units.", "Corrected the expiry units."],
      ["notes", "<![CDATA[中文记录：保留 <summary> 示例。]]>", "<![CDATA[中文记录：保留 <summary> 示例。]]>"],
      ["notes", "&lt;!-- example --&gt;", "<!-- example -->"],
      ["notes", "<![CDATA[<!-- literal example -->]]>", "<![CDATA[<!-- literal example -->]]>"],
      ["notes", "<!-- hidden -->Actual progress", "<!-- hidden -->Actual progress"],
      ["notes", "<![CDATA[&#32;]]>", "<![CDATA[&#32;]]>"],
      ["notes", "&lt;![CDATA[]]&gt;", "<![CDATA[]]>"],
      ["notes", "&lt;br/&gt;", "<br/>"],
      ["notes", "<![CDATA[<br/>]]>", "<![CDATA[<br/>]]>"],
    ]) {
      it(`retains sparse ${field} content: ${expected}`, async () => {
        await claimSummary();
        const result = await respond(`<summary ><${field}>${value}</${field} ></summary >`);
        expect(result?.summaryId).toBeGreaterThan(0);
        expect(rows()).toHaveLength(1);
        expect((rows()[0] as Record<string, unknown>)[field]).toBe(expected);
        expect(session.lastSummaryStored).toBe(true);
        expect(manager.getTotalQueueDepth()).toBe(0);
        expect(broadcast).toHaveBeenCalledTimes(1);
      });
    }

    it("resets a previous success and preserves the next queued summary", async () => {
      await claimSummary();
      await respond("<summary><completed>Previous work</completed></summary>");
      expect(session.lastSummaryStored).toBe(true);
      await claimSummary(2);
      manager.queueSummarize(session.sessionDbId, "Next assistant response", 3);
      await respond("<summary><request>Missing current progress</request></summary>");
      expect(session.lastSummaryStored).toBe(false);
      expect(rows()).toHaveLength(1);
      expect(manager.getTotalQueueDepth()).toBe(1);
      expect((await messages.next()).value.prompt_number).toBe(3);
      await respond("<summary><notes>Next work is recorded</notes></summary>");
      expect(rows()).toHaveLength(2);
      expect(session.lastSummaryStored).toBe(true);
      expect(manager.getTotalQueueDepth()).toBe(0);
    });

    it("does not wait for a memory session ID to end a content-poor reply", async () => {
      await claimSummary();
      session.memorySessionId = null;
      await respond("<summary><request>Just a request</request></summary>");
      expect(rows()).toEqual([]);
      expect(manager.getTotalQueueDepth()).toBe(0);
      expect(session.abortReason ?? null).toBeNull();
      expect(session.lastSummaryStored).toBe(false);
    });

    it("leaves an init reply outside batch handling", async () => {
      await claimSummary();
      const claimed = [...session.claimedMessageIds];
      session.lastGeneratorSource = "init";
      await respond("<summary><request>Init request</request></summary>");
      expect(rows()).toEqual([]);
      expect(session.claimedMessageIds).toEqual(claimed);
      expect(manager.getTotalQueueDepth()).toBe(1);
      expect(status).not.toHaveBeenCalled();
    });

    it("keeps a legal skip terminal and leaves malformed-output recovery unchanged", async () => {
      await claimSummary();
      await respond('<skip_summary reason="nothing durable" />');
      expect(rows()).toEqual([]);
      expect(manager.getTotalQueueDepth()).toBe(0);
      expect(session.lastSummaryStored).toBe(false);
      await claimSummary(2);
      await respond("<summary><notes> &#32; </notes></summary>");
      expect(rows()).toEqual([]);
      expect(manager.getTotalQueueDepth()).toBe(1);
      expect(session.abortReason).toBe("output_retry:xml");
    });

    it("clears the answered agent attribution on a skip without a memory ID", async () => {
      await claimSummary();
      session.memorySessionId = null;
      session.pendingAgentId = "old-agent";
      session.pendingAgentType = "old-type";
      await respond("<skip_summary />");
      expect(session.pendingAgentId).toBeNull();
      expect(session.pendingAgentType).toBeNull();
      expect(manager.getTotalQueueDepth()).toBe(0);
    });

    it("keeps the truncation diagnostic when rejecting a content-poor reply", async () => {
      await claimSummary();
      session.lastFinishReason = "MAX_TOKENS";
      await respond("<summary><request>Only a title</request></summary>");
      expect(JSON.stringify(warnSpy.mock.calls)).toContain('"truncated":true');
      expect(manager.getTotalQueueDepth()).toBe(0);
      expect(session.abortReason ?? null).toBeNull();
    });

    it("settles a rejected tool batch even if its completion receipt cannot be written", async () => {
      manager.queueObservation(session.sessionDbId, {
        tool_name: "Read",
        tool_input: {},
        tool_response: "source",
        prompt_number: 1,
        toolUseId: "failed-receipt",
      });
      await messages.next();
      session.lastGeneratorSource = "ingest";
      const receipt = spyOn(store, "markCommittedToolUses").mockImplementation(() => {
        throw new Error("synthetic storage failure");
      });
      try {
        await respond("<summary><request>Only a title</request></summary>");
        expect(manager.getTotalQueueDepth()).toBe(0);
        expect(session.claimedMessageIds).toEqual([]);
        expect(session.lastSummaryStored).toBe(false);
      } finally {
        receipt.mockRestore();
      }
    });

    it("keeps raw tool evidence and completion dedup when a tool turn returns a rejected summary", async () => {
      const rawId = store.upsertToolUse({
        toolUseId: "tool-content",
        contentSessionId: session.contentSessionId,
        project: session.project,
        sessionDbId: session.sessionDbId,
        platformSource: session.platformSource,
        toolName: "Read",
        toolInput: '{"path":"login.ts"}',
        toolResponse: "original evidence",
      })!;
      const input = {
        tool_name: "Read",
        tool_input: {},
        tool_response: "original evidence",
        prompt_number: 1,
        toolUseId: "tool-content",
      };
      manager.queueObservation(session.sessionDbId, input);
      expect((await messages.next()).value.type).toBe("observation");
      session.lastGeneratorSource = "ingest";
      session.memorySessionId = null;
      await respond("<summary><request>Title without progress</request></summary>");
      expect(rows()).toEqual([]);
      expect(store.hasCommittedToolUse(session.platformSource, session.contentSessionId, "tool-content")).toBe(true);
      const raw = store.getToolUsesByIds([rawId])[0];
      expect(raw.tool_response).toBe("original evidence");
      expect(raw.observation_id).toBeNull();
      expect(manager.queueObservation(session.sessionDbId, input)).toBe(0);
      expect(manager.getTotalQueueDepth()).toBe(0);
    });
  });
});
