// Merged from 70 test files (SearchManager.timeline-anchor.test.ts, abort-reason.test.ts, claude-observation-batch.test.ts, claude-queued-summary-origin.test.ts, db-init-retry.test.ts, deep-search-client.test.ts, deep-search-snapshot.test.ts, edit-observer-view.test.ts, environment-project-scope.test.ts, field-deadline-wire.test.ts, field-optimizer.test.ts, generator-exit-claim-release.test.ts, generator-exit-preserves-work.test.ts, hook-spool-drain.test.ts, hook-spool-timestamps.test.ts, ingest-missing-cwd-project.test.ts, ingest-tool-uses-dual-write.test.ts, interactive-timeline-projects.test.ts, key-pool-next-key-rate-limit.test.ts, llm-timeout.test.ts, model-aliases.test.ts, native-memory-revisions.test.ts, network-failure-diagnostics.test.ts, observation-semantic-filters.test.ts, observer-bare-prompt.test.ts, observer-disable-boundary.test.ts, observer-disable-paid-budget.test.ts, observer-image-strip-live-path.test.ts, observer-no-backlog.test.ts, observer-system-anchor.test.ts, observer-usage-visibility.test.ts, pagination-helper-content-session-id.test.ts, poison-respawn.test.ts, privacy-check-validator.test.ts, progressive-canonical-text.test.ts, progressive-memory-search.test.ts, progressive-script-titles.test.ts, progressive-search-adversarial.test.ts, prompt-feed-window.test.ts, provider-classifiers.test.ts, provider-dispatch.test.ts, provider-key-pool-wiring.test.ts, provider-switch-boundary.test.ts, queued-summary-origin.test.ts, quota-cooldown.test.ts, quota-notice-mirror.test.ts, rate-limit-store.test.ts, raw-tool-deep-search.test.ts, recall-quoted-list-values.test.ts, remote-hook-spool.test.ts, remote-spool-body-limit.test.ts, retry-never-pay-twice.test.ts, retry-policy.test.ts, search-category-arrays.test.ts, search-chroma-summary-prompt-order.test.ts, search-manager-date-bounds.test.ts, search-type-all.test.ts, session-buffer-disposal-warnings.test.ts, session-init-private-cap.test.ts, session-manager-null-prompt.test.ts, settings-routes-validation.test.ts, skip-tools-case-insensitive.test.ts, summarize-teardown-race.test.ts, summary-content-dispatch.test.ts, summary-content-storage-failure.test.ts, tier-routing-boundary.test.ts, timeline-input-validation.test.ts, timeline-mixed-records.test.ts, timeline-project-scope.test.ts, tree-sitter-cli-provisioning.test.ts); each keeps its own describe block.
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  mock,
  spyOn,
  test,
  afterAll,
  beforeAll,
  setSystemTime,
} from "bun:test";
import { ModeManager } from "../../src/services/domain/ModeManager.js";
import { Database } from "bun:sqlite";
import { SessionStore } from "../../src/services/sqlite/SessionStore.js";
import { SessionSearch } from "../../src/services/sqlite/SessionSearch.js";
import { FormattingService } from "../../src/services/worker/FormattingService.js";
import { TimelineService } from "../../src/services/worker/TimelineService.js";
import { SearchManager } from "../../src/services/worker/SearchManager.js";
import { normalizeAbortReason, CAPTURE_DISABLED_ABORT_REASON } from "../../src/services/worker/session/abort-reason.js";
import { ClaudeProvider, classifyClaudeError } from "../../src/services/worker/ClaudeProvider.js";
import { DatabaseManager } from "../../src/services/worker/DatabaseManager.js";
import { SessionManager, type TransportResumeClock } from "../../src/services/worker/SessionManager.js";
import { type ActiveSession, type ConversationMessage } from "../../src/services/worker-types.js";
import {
  observationFieldMaxChars,
  condenseInputMaxTokens,
  estimateCondenseTokens,
  FALLBACK_CONTEXT_WINDOW_TOKENS,
  resolveObserverMaxOutputTokens,
  DEFAULT_OBSERVER_MAX_OUTPUT_TOKENS,
} from "../../src/services/worker/context-window.js";
import { runOwnedFixture } from "../helpers/owned-fixture.js";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  readdirSync,
  readFileSync,
  existsSync,
  chmodSync,
  copyFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DB_INIT_BUSY_RETRY_DELAYS_MS,
  initializeDatabaseWithBusyRetry,
  isTransientSqliteBusy,
} from "../../src/services/worker/db-init-retry.js";
import {
  SettingsDefaultsManager,
  DEFAULT_LLM_TIMEOUT_MS,
  type SettingsDefaults,
} from "../../src/shared/SettingsDefaultsManager.js";
import { HOOK_TIMEOUTS } from "../../src/shared/hook-constants.js";
import { SQLITE_BUSY_TIMEOUT_MS } from "../../src/services/sqlite/connection.js";
import { logger } from "../../src/utils/logger.js";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { DeepSearchClient } from "../../src/services/deep-search/DeepSearchClient.js";
import { DEEP_SEARCH_DEADLINE_MS, MAX_REPLY_BYTES } from "../../src/services/deep-search/protocol.js";
import { formatMcpPayload, formatWorkerMcpResponse } from "../../src/servers/mcp-text-format.js";
import { deepSearchRuntimeSupported } from "../../src/services/deep-search/runtime-support.js";
import { readSnapshotProbe, waitForReadSnapshot } from "../helpers/deep-search-snapshot.js";
import {
  optimizeObservationFields,
  FIELD_OPTIMIZE_TIMEOUT_MS,
  optimizeField,
  buildFieldCompressionPrompt,
  fieldCompressionBudget,
  FIELD_OPTIMIZE_OUTPUT_SAFETY,
  type FieldCompressor,
} from "../../src/services/worker/field-optimizer.js";
import * as ingestShared from "../../src/services/worker/http/shared.js";
import {
  ingestObservation,
  setIngestContext,
  ingestAdvisorCalls,
  ingestSummarize,
  requireIngestContext,
} from "../../src/services/worker/http/shared.js";
import { createServer, type Server } from "node:http";
import { execFileSync } from "node:child_process";
import express from "../../src/services/server/http.js";
import { getProjectContext, getProjectName } from "../../src/utils/project-name.js";
import { withCheckoutProjects } from "../../src/servers/checkout-search-scope.js";
import { SearchRoutes } from "../../src/services/worker/http/routes/SearchRoutes.js";
import { DataRoutes } from "../../src/services/worker/http/routes/DataRoutes.js";
import { createServer as createNetServer } from "node:net";
import {
  OpenRouterProvider,
  classifyOpenRouterError,
  resolveOpenRouterConfig,
  isOpenRouterAvailable,
} from "../../src/services/worker/OpenRouterProvider.js";
import {
  markEndpointRefusesStreamingForTests,
  resetStreamingEndpointMemoryForTests,
  DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS,
  resolveStreamIdleTimeoutMs,
} from "../../src/services/worker/streamed-chat-completion.js";
import { CHARS_PER_TOKEN_ESTIMATE } from "../../src/services/context/types.js";
import {
  buildObservationPromptParts,
  buildObservationPrompt,
  buildContinuationPrompt,
  buildInitPrompt,
  splitFramingPrompt,
} from "../../src/sdk/prompts.js";
import { handleGeneratorExit } from "../../src/services/worker/session/GeneratorExitHandler.js";
import { getSupervisor } from "../../src/supervisor/index.js";
import * as processRegistry from "../../src/supervisor/process-registry.js";
import { type SessionCompletionHandler } from "../../src/services/worker/session/SessionCompletionHandler.js";
import {
  drainHookSpool,
  HookSpoolDrainer,
  hookSpoolConsumedMarkers,
} from "../../src/services/worker/hook-spool-drain.js";
import {
  HookSpool,
  hookSpoolKeyFor,
  HOOK_SPOOL_SESSION_END_UNKNOWN_GRACE_MS,
  DELIVERABLE_ERRORS_PER_EVENT,
  HOOK_SPOOL_RETRY_WINDOW_MS,
  remoteHookSpoolReceipt,
  remoteHookSpoolReceivedKey,
  type HookSpoolEntry,
} from "../../src/shared/hook-spool.js";
import { resolveDeliverableBucketDir } from "../../src/shared/deliverables.js";
import { useTempHookSpoolDataDir } from "../helpers/temp-hook-spool.js";
import { ChromaSync } from "../../src/services/sync/ChromaSync.js";
import { resetKeyPoolStateForTesting } from "../../src/shared/api-key-pool.js";

import { OpenAICompatProvider, classifyOpenAICompatError } from "../../src/services/worker/OpenAICompatProvider.js";
import {
  ClassifiedProviderError,
  DEADLINE_EXCEEDED_CODE,
  isClassified,
  paidSendOutcomeOf,
  describeProviderError,
  PAID_SEND_BUDGET_EXHAUSTED_CODE,
  readCappedErrorBody,
  MAX_ERROR_BODY_BYTES,
} from "../../src/services/worker/provider-errors.js";
import {
  resolveLlmTimeoutMs,
  resolveFieldOptimizeTimeoutMs,
  withRetry,
  computeBackoffMs,
  MAX_RETRY_AFTER_MS,
  isRetryableKind,
} from "../../src/services/worker/retry.js";
import { resolveSummaryTierModel, resolveTierAlias } from "../../src/services/worker/model-aliases.js";
import { describeNetworkFailure } from "../../src/shared/network-failure.js";
import { ChromaMcpManager } from "../../src/services/sync/ChromaMcpManager.js";
import {
  OpenAICompatibleProvider,
  type ProviderQueryResult,
  type OpenAIChatMessage,
} from "../../src/services/worker/OpenAICompatibleProvider.js";
import { sessionDbWithoutMedia } from "../fixtures/worker/session-db-without-media.js";
import { SessionRoutes, MAX_USER_PROMPT_BYTES } from "../../src/services/worker/http/routes/SessionRoutes.js";
import { paidSendBudgetForClaimedBatch, PaidSendBudget } from "../../src/services/worker/paid-send-budget.js";
import * as contextGenerator from "../../src/services/context-generator.js";
import {
  startGeneratorWithProvider,
  type GeneratorRunnerDependencies,
} from "../../src/services/worker/session/GeneratorRunner.js";
import { SessionMessageBuffer } from "../../src/services/worker/SessionMessageBuffer.js";
import {
  LIVE_OBSERVER_MAX_AGE_MS,
  LIVE_OBSERVER_MAX_SESSION_MESSAGES,
  LIVE_OBSERVER_MAX_TOTAL_MESSAGES,
} from "../../src/shared/observer-work-policy.js";
import { processAgentResponse } from "../../src/services/worker/agents/ResponseProcessor.js";
import { openObserverGeneration } from "../../src/services/worker/session/recycle-conversation.js";
import { type ModeConfig } from "../../src/services/domain/types.js";
import codeMode from "../../modes/code.json";
import {
  accumulateClaudeUsage,
  accumulateObserverUsage,
  observerUsageLogFields,
} from "../../src/services/worker/observer-usage.js";
import { PaginationHelper } from "../../src/services/worker/PaginationHelper.js";
import { type WorkerRef } from "../../src/services/worker/agents/types.js";
import { PrivacyCheckValidator } from "../../src/services/worker/validation/PrivacyCheckValidator";
import { ProgressiveMemorySearch } from "../../src/services/worker/ProgressiveMemorySearch.js";
import {
  isMemoryDetailCandidate,
  progressiveSearchToolResult,
  PROGRESSIVE_RESPONSE_BYTES,
  type MemoryIndexRow,
  ProgressiveSearch,
  projectMemoryContent,
} from "../../src/shared/progressive-search.js";
import { runProgressiveSearchCases } from "./progressive-search-cases.js";
import {
  getSelectedProvider,
  quotaFallbackTarget,
  quotaServingProvider,
  routeAroundUnservableProvider,
  resetQuotaFallbackStateForTesting,
  selectProviderForGenerator,
  type ProviderSelection,
} from "../../src/services/worker/provider-dispatch.js";
import {
  QUOTA_COOLDOWN_FILENAME,
  QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS,
  QUOTA_PROBE_STALE_MS,
  RATE_LIMIT_RECHECK_COOLDOWN_MS,
  clearQuotaCooldown,
  recordAuthCooldown,
  recordQuotaExhausted,
  resetQuotaCooldownsForTesting,
  tryAdmitQuotaProbe,
  isQuotaCooldownActive,
  releaseQuotaProbe,
  getQuotaCooldown,
  syncObserverHealthQuotaCooldown,
  resolveQuotaCooldownMs,
  isQuotaCooldownHolding,
  setClaudeProfileResolverForTesting,
  setQuotaFallbackResolver,
  type QuotaFallbackResolver,
} from "../../src/shared/quota-cooldown.js";

import { setClaudeFallbackReadinessForTesting } from "../../src/shared/claude-fallback-readiness.js";
import { paths, USER_SETTINGS_PATH } from "../../src/shared/paths.js";
import {
  OBSERVER_HEALTH_FILENAME,
  readObserverHealth,
  renderObserverQuotaCooldownNotice,
  isObserverQuotaCooldownActive,
  isObserverUnhealthy,
  recordObserverQuotaCooldown,
} from "../../src/shared/observer-health.js";
import { observerHealthWarning } from "../../src/services/context/ContextBuilder.js";
import {
  RateLimitStore,
  shouldAbortForQuota,
  isApiKeyAuth,
  isNewRejection,
  extractRateLimitInfo,
  minutesUntilReset,
  buildUsageLimitHitProps,
  explainQuotaAbort,
  type RateLimitInfo,
  type RateLimitWindow,
} from "../../src/services/worker/RateLimitStore.js";
import * as filesystem from "node:fs/promises";
import { HookSpoolRoutes } from "../../src/services/worker/http/routes/HookSpoolRoutes.js";
import { createMiddleware } from "../../src/services/worker/http/middleware.js";
import {
  remoteSpoolEnvelopeSchema,
  usesRemoteHookSpool,
  remoteHookSpoolToken,
} from "../../src/shared/hook-spool-remote.js";

import { SettingsRoutes } from "../../src/services/worker/http/routes/SettingsRoutes.js";
import { type SettingsManager } from "../../src/services/worker/SettingsManager.js";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { provisionTreeSitterCliForPluginRoot } from "../../src/services/worker/tree-sitter-cli-provisioning.js";
import {
  isTreeSitterCliBinaryUsable,
  treeSitterCliBinaryPath,
  type GlibcCompatibleFallback,
} from "../../src/services/smart-file-read/tree-sitter-cli-provision.js";
import { fakeCondaPackage } from "../helpers/fake-conda-package.js";

describe("SearchManager.timeline-anchor.test.ts", () => {
  const PROJECT = "timeline-anchor-test";

  const MEMORY_SESSION_ID = "mem-session-timeline-anchor";

  const CONTENT_SESSION_ID = "content-timeline-anchor";

  interface SeededObservation {
    id: number;
    epoch: number;
  }

  function seedObservations(store: SessionStore, count: number): SeededObservation[] {
    const sdkId = store.createSDKSession(CONTENT_SESSION_ID, PROJECT, "initial prompt");
    store.updateMemorySessionId(sdkId, MEMORY_SESSION_ID);

    const baseEpoch = Date.UTC(2024, 0, 1, 0, 0, 0);
    const stepMs = 60_000;

    const seeded: SeededObservation[] = [];
    for (let i = 0; i < count; i++) {
      const epoch = baseEpoch + i * stepMs;
      const result = store.storeObservation(
        MEMORY_SESSION_ID,
        PROJECT,
        {
          type: "discovery",
          title: `Synthetic observation #${i + 1}`,
          subtitle: null,
          facts: [],
          narrative: `Narrative for synthetic observation ${i + 1}`,
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        i + 1,
        0,
        epoch,
      );
      seeded.push({ id: result.id, epoch: result.createdAtEpoch });
    }
    return seeded;
  }

  function extractObservationIds(formattedText: string): number[] {
    const ids: number[] = [];
    const rowRegex = /^\|\s*#(\d+)\s*\|/gm;
    let match: RegExpExecArray | null;
    while ((match = rowRegex.exec(formattedText)) !== null) {
      ids.push(Number(match[1]));
    }
    return ids;
  }

  function expectAnchorRendered(text: string, anchorId: number): void {
    expect(text).toContain(`# Timeline around anchor: ${anchorId}`);
    const anchorRow = text.split("\n").find((line) => line.startsWith(`| #${anchorId} `));
    expect(anchorRow).toBeDefined();
    expect(anchorRow).toContain("<- **ANCHOR**");
  }

  describe("SearchManager.timeline() anchor dispatch", () => {
    let db: Database;
    let store: SessionStore;
    let search: SessionSearch;
    let manager: SearchManager;
    let seeded: SeededObservation[];

    beforeEach(() => {
      ModeManager.getInstance().loadMode("code");
      db = new Database(":memory:");
      db.run("PRAGMA foreign_keys = ON");
      store = new SessionStore(db);
      search = new SessionSearch(db);

      seeded = seedObservations(store, 50);
      manager = new SearchManager(
        search,
        store,
        null, // ChromaSync intentionally null: anchor dispatch must not require it.
        new FormattingService(),
        new TimelineService(),
      );
    });

    afterEach(() => {
      db.close();
    });

    it.each([
      ["number", (id: number) => id],
      ["string", (id: number) => String(id)],
      ["padded string", (id: number) => `  ${id}  `],
      ["search-output id", (id: number) => `#${id}`],
    ] as const)("returns the 7-id window for a numeric anchor passed as %s", async (_label, anchor) => {
      const middle = seeded[24];
      const expectedIds = seeded.slice(21, 28).map((o) => o.id);
      const response = await manager.timeline({
        anchor: anchor(middle.id),
        depth_before: 3,
        depth_after: 3,
      });

      expect(response.isError).not.toBe(true);
      const text: string = response.content[0].text;
      expect(extractObservationIds(text)).toEqual(expectedIds);
      expectAnchorRendered(text, middle.id);
    });

    it('(e) garbage anchor "123abc" returns isError: true (does NOT swallow as numeric)', async () => {
      const response = await manager.timeline({
        anchor: "123abc",
        depth_before: 3,
        depth_after: 3,
      });

      expect(response.isError).toBe(true);
      const text: string = response.content[0].text;
      expect(text).toBe("Invalid timestamp: 123abc");
    });

    it("(f) numeric anchor not found returns Observation #... not found with isError", async () => {
      const response = await manager.timeline({
        anchor: "99999999",
        depth_before: 3,
        depth_after: 3,
      });

      expect(response.isError).toBe(true);
      const text: string = response.content[0].text;
      expect(text).toContain("Observation #99999999 not found");
    });

    it("(g) query mode scopes timeline hydration to the requested platform", async () => {
      const project = "timeline-platform-scope";
      const contentSessionId = "shared-platform-timeline-raw-id";
      const baseEpoch = Date.UTC(2024, 1, 1, 0, 0, 0);

      const claudeSessionDbId = store.createSDKSession(contentSessionId, project, "claude prompt", undefined, "claude");
      store.ensureMemorySessionIdRegistered(claudeSessionDbId, "claude-platform-memory");
      const cursorSessionDbId = store.createSDKSession(contentSessionId, project, "cursor prompt", undefined, "cursor");
      store.ensureMemorySessionIdRegistered(cursorSessionDbId, "cursor-platform-memory");

      store.db
        .prepare(
          `
      INSERT INTO user_prompts
      (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
        )
        .run(
          claudeSessionDbId,
          contentSessionId,
          1,
          "CLAUDE_LEAK_PROMPT",
          new Date(baseEpoch).toISOString(),
          baseEpoch,
        );
      store.db
        .prepare(
          `
      INSERT INTO user_prompts
      (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
        )
        .run(
          cursorSessionDbId,
          contentSessionId,
          1,
          "CURSOR_SCOPE_PROMPT",
          new Date(baseEpoch).toISOString(),
          baseEpoch,
        );

      store.storeObservation(
        "claude-platform-memory",
        project,
        {
          type: "discovery",
          title: "CLAUDE_LEAK_OBS",
          subtitle: null,
          facts: [],
          narrative: "claude-only context that must not appear in cursor timelines",
          concepts: [],
          files_read: ["src/platform.ts"],
          files_modified: [],
        },
        1,
        0,
        baseEpoch - 1_000,
      );
      store.storeSummary(
        "claude-platform-memory",
        project,
        {
          request: "CLAUDE_LEAK_SUMMARY",
          investigated: "",
          learned: "",
          completed: "",
          next_steps: "",
          notes: null,
        },
        1,
        0,
        baseEpoch,
      );
      store.storeSummary(
        "cursor-platform-memory",
        project,
        {
          request: "CURSOR_SCOPE_SUMMARY",
          investigated: "",
          learned: "",
          completed: "",
          next_steps: "",
          notes: null,
        },
        1,
        0,
        baseEpoch,
      );
      const cursorAnchor = store.storeObservation(
        "cursor-platform-memory",
        project,
        {
          type: "discovery",
          title: "CURSOR_SCOPE_ANCHOR",
          subtitle: null,
          facts: [],
          narrative: "cursoranchorneedle scoped timeline anchor",
          concepts: [],
          files_read: ["src/platform.ts"],
          files_modified: [],
        },
        1,
        0,
        baseEpoch,
      );

      const response = await manager.timeline({
        query: "cursoranchorneedle",
        project,
        platform_source: "cursor",
        depth_before: 5,
        depth_after: 5,
      });

      expect(response.isError).not.toBe(true);
      const text: string = response.content[0].text;
      expect(text).toContain(`Observation #${cursorAnchor.id}`);
      expect(text).toContain("CURSOR_SCOPE_ANCHOR");
      expect(text).toContain("CURSOR_SCOPE_SUMMARY");
      expect(text).toContain("CURSOR_SCOPE_PROMPT");
      expect(text).not.toContain("CLAUDE_LEAK_OBS");
      expect(text).not.toContain("CLAUDE_LEAK_SUMMARY");
      expect(text).not.toContain("CLAUDE_LEAK_PROMPT");
    });
  });

  // storeObservations() stamps a turn's observations and its summary with one epoch, so an

  // epoch anchor (S<n> or an ISO timestamp) routinely ties several rows. Every row tied at the

  // anchor epoch is the anchor group; depth counts the rows strictly before and after it.

  describe("SearchManager.timeline() epoch anchors with tied rows", () => {
    const TIE_PROJECT = "timeline-tie-e2e";
    const TIE_MEMORY_SESSION_ID = "mem-session-timeline-tie";
    const stepMs = 60_000;
    const tieEpoch = Date.UTC(2024, 2, 1, 12, 0, 0);

    let db: Database;
    let store: SessionStore;
    let manager: SearchManager;
    let summaryId: number;
    const idsByTitle = new Map<string, number>();

    function storeTitledObservation(title: string, epoch: number): void {
      const result = store.storeObservation(
        TIE_MEMORY_SESSION_ID,
        TIE_PROJECT,
        {
          type: "discovery",
          title,
          subtitle: null,
          facts: [],
          narrative: `narrative for ${title}`,
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
        0,
        epoch,
      );
      idsByTitle.set(title, result.id);
    }

    // Rendered items in order: observations as their title, the summary as "summary".
    function renderedItems(text: string): string[] {
      const titleById = new Map(Array.from(idsByTitle.entries()).map(([title, id]) => [id, title]));
      const items: string[] = [];
      for (const line of text.split("\n")) {
        const observationRow = /^\|\s*#(\d+)\s*\|/.exec(line);
        if (observationRow) {
          items.push(titleById.get(Number(observationRow[1])) ?? `#${observationRow[1]}`);
        } else if (line.includes(`#S${summaryId}**`)) {
          items.push("summary");
        }
      }
      return items;
    }

    beforeEach(() => {
      ModeManager.getInstance().loadMode("code");
      db = new Database(":memory:");
      store = new SessionStore(db);
      manager = new SearchManager(new SessionSearch(db), store, null, new FormattingService(), new TimelineService());

      const sdkId = store.createSDKSession("content-timeline-tie", TIE_PROJECT, "initial prompt");
      store.updateMemorySessionId(sdkId, TIE_MEMORY_SESSION_ID);

      // before-1..before-4 sit 4..1 minutes before the tie; after-1..after-4 sit 1..4 minutes after.
      for (let i = 1; i <= 4; i++) storeTitledObservation(`before-${i}`, tieEpoch - (5 - i) * stepMs);
      storeTitledObservation("tie-a", tieEpoch);
      storeTitledObservation("tie-b", tieEpoch);
      storeTitledObservation("tie-c", tieEpoch);
      summaryId = store.storeSummary(
        TIE_MEMORY_SESSION_ID,
        TIE_PROJECT,
        {
          request: "Turn summary sharing the batch epoch",
          investigated: "",
          learned: "",
          completed: "",
          next_steps: "",
          notes: null,
        },
        1,
        0,
        tieEpoch,
      ).id;
      for (let i = 1; i <= 4; i++) storeTitledObservation(`after-${i}`, tieEpoch + i * stepMs);
    });

    afterEach(() => {
      db.close();
      idsByTitle.clear();
    });

    const tiedWindow = ["before-3", "before-4", "tie-a", "tie-b", "tie-c", "summary", "after-1", "after-2"];

    it("S<n> anchor keeps the whole tied turn plus depth rows on both sides", async () => {
      const response = await manager.timeline({
        anchor: `S${summaryId}`,
        depth_before: 2,
        depth_after: 2,
      });
      expect(response.isError).not.toBe(true);
      expect(renderedItems(response.content[0].text)).toEqual(tiedWindow);
    });

    it("ISO anchor on the tied epoch keeps the rows after the tie", async () => {
      const response = await manager.timeline({
        anchor: new Date(tieEpoch).toISOString(),
        depth_before: 2,
        depth_after: 2,
      });
      expect(response.isError).not.toBe(true);
      expect(renderedItems(response.content[0].text)).toEqual(tiedWindow);
    });

    it("ISO anchor between rows returns exactly depth_before + depth_after rows", async () => {
      const betweenBefore2AndBefore3 = tieEpoch - 2.5 * stepMs;
      const response = await manager.timeline({
        anchor: new Date(betweenBefore2AndBefore3).toISOString(),
        depth_before: 2,
        depth_after: 2,
      });
      expect(response.isError).not.toBe(true);
      expect(renderedItems(response.content[0].text)).toEqual(["before-1", "before-2", "before-3", "before-4"]);
    });
  });
});

describe("abort-reason.test.ts", () => {
  // One authority for abort reasons (#3461): the exit handler's preserve list and

  // the telemetry enum read the same module, so they cannot drift apart.

  describe("abort-reason authority", () => {
    it.each([
      ["idle", "idle"],
      ["shutdown", "shutdown"],
      ["overflow:recycle", "overflow"],
      ["restart-guard", "restart_guard"],
      ["quota:quota_exhausted", "quota"],
      ["rate_limit:rate_limit", "rate_limit"],
      ["auth:observer_text", "auth"],
      ["provider_switch", "provider_switch"],
      ["output_retry:prose", "output_retry"],
      ["drift:observer_schema", "drift"],
      ["transport:deadline_exceeded", "deadline_exceeded"],
      // Every other transport pause stays 'none' (#4278).
      ["transport:transient", "none"],
      ["something-new", "none"],
      [null, "none"],
    ] as const)("reports %p as %p, never the raw string", (reason, expected) => {
      expect(normalizeAbortReason(reason)).toBe(expected);
    });
  });
});

describe("claude-observation-batch.test.ts", () => {
  // The Claude observer sends one queued tool event per prompt and waits for

  // the answer before sending the next. One busy session with many subagents

  // queued 600-1060 events an hour; buffer samples put its observer's drain at

  // about 275-430 an hour, and the backlog shrank only after intake dropped.

  // CLAUDE_MEM_CLAUDE_OBSERVATION_BATCH_SIZE (opt-in, default 1) lets one

  // prompt carry several queued events that share an attribution context, as

  // the Codex provider already does with CLAUDE_MEM_CODEX_OBSERVATION_BATCH_SIZE.

  const SETTING = "CLAUDE_MEM_CLAUDE_OBSERVATION_BATCH_SIZE";

  type QueuedMessage = Record<string, unknown>;

  const readEvent = (file: string, overrides: QueuedMessage = {}): QueuedMessage => ({
    type: "observation",
    tool_name: "Read",
    tool_input: { file_path: file },
    tool_response: `contents of ${file}`,
    prompt_number: 1,
    ...overrides,
  });

  function makeSession(): ActiveSession {
    return {
      sessionDbId: 1,
      contentSessionId: "batch-session",
      memorySessionId: "mem-session-1",
      project: "test-project",
      platformSource: "claude",
      userPrompt: "read the files",
      abortController: new AbortController(),
      generatorPromise: null,
      lastPromptNumber: 1,
      startTime: Date.now(),
      cumulativeInputTokens: 0,
      cumulativeOutputTokens: 0,
      earliestPendingTimestamp: null,
      claimedMessageIds: [],
      conversationHistory: [],
      currentProvider: null,
      consecutiveRestarts: 0,
      consecutiveInvalidOutputs: 0,
      lastGeneratorActivity: Date.now(),
    } as ActiveSession;
  }

  /**
   * A queue that already holds every event, as a backlog does. Like the real
   * buffer, the iterator and claimNextObservation both take from the FIFO head,
   * and claimNextObservation never skips a message it does not accept.
   */

  function sessionManagerHolding(events: QueuedMessage[]): SessionManager {
    const queue = events.map((event, i) => ({
      ...event,
      _persistentId: i + 1,
      _originalTimestamp: 1_000 + i,
    }));
    return {
      getMessageIterator: async function* () {
        while (queue.length > 0) yield queue.shift();
      },
      claimNextObservation: mock((_sessionDbId: number, accepts: (m: QueuedMessage) => boolean) => {
        const head = queue[0];
        if (!head || head.type !== "observation" || !accepts(head)) return null;
        return queue.shift();
      }),
      getClaimedMessages: mock(() => []),
      confirmClaimedMessages: mock(() => Promise.resolve(0)),
      resetProcessingToPending: mock(() => Promise.resolve(0)),
    } as unknown as SessionManager;
  }

  const files = (n: number) => Array.from({ length: n }, (_, i) => `src/file-${i}.ts`);

  // Each event's tool output is unique text; the init prompt also names the tags, so count the outputs.

  const eventsIn = (prompt: string) => prompt.split("contents of ").length - 1;

  describe("Claude observer batches queued events", () => {
    let modeManagerSpy: ReturnType<typeof spyOn>;
    let dbManager: DatabaseManager;
    let previous: string | undefined;
    const answeringPacer = {
      mark: () => 0,
      waitForAnswer: async () => "answered",
    };

    async function feed(events: QueuedMessage[]): Promise<string[]> {
      const provider = new ClaudeProvider(dbManager, sessionManagerHolding(events)) as any;
      const prompts: string[] = [];
      const generator = provider.createMessageGenerator(
        makeSession(),
        { lastCwd: undefined },
        { current: null },
        undefined,
        undefined,
        answeringPacer,
      );
      for await (const message of generator) prompts.push(String(message.message.content));
      return prompts;
    }

    beforeEach(() => {
      previous = process.env[SETTING];
      const realMode = ModeManager.getInstance().loadMode("code");
      modeManagerSpy = spyOn(ModeManager, "getInstance").mockImplementation(
        () =>
          ({
            getActiveMode: () => realMode,
            loadMode: () => {},
          }) as unknown as ModeManager,
      );
      dbManager = {
        getSessionStore: () => ({
          ensureMemorySessionIdRegistered: mock(() => {}),
          updateMemorySessionId: mock(() => {}),
          getSessionById: mock(() => ({ memory_session_id: "mem-session-1" })),
        }),
        getSessionById: mock(() => ({ memory_session_id: "mem-session-1" })),
      } as unknown as DatabaseManager;
    });

    afterEach(() => {
      if (previous === undefined) delete process.env[SETTING];
      else process.env[SETTING] = previous;
      modeManagerSpy.mockRestore();
      mock.restore();
    });

    it("sends 8 queued events in 2 prompts when the batch size is 4", async () => {
      process.env[SETTING] = "4";
      const prompts = await feed(files(8).map((f) => readEvent(f)));

      expect(prompts).toHaveLength(2);
      expect(prompts.map(eventsIn)).toEqual([4, 4]);
      for (const f of files(8)) expect(prompts.join("\n")).toContain(f);
    });

    it("keeps one event per prompt when the setting is not set (default 1)", async () => {
      delete process.env[SETTING];
      const prompts = await feed(files(3).map((f) => readEvent(f)));

      expect(prompts.map(eventsIn)).toEqual([1, 1, 1]);
    });

    it("keeps one event per prompt when the batch size is 1", async () => {
      process.env[SETTING] = "1";
      const prompts = await feed(files(3).map((f) => readEvent(f)));

      expect(prompts.map(eventsIn)).toEqual([1, 1, 1]);
    });

    it("never mixes events from different subagents in one prompt", async () => {
      process.env[SETTING] = "4";
      const prompts = await feed([
        readEvent("a1.ts", { agentId: "agent-a", agentType: "general-purpose" }),
        readEvent("a2.ts", { agentId: "agent-a", agentType: "general-purpose" }),
        readEvent("b1.ts", { agentId: "agent-b", agentType: "general-purpose" }),
        readEvent("b2.ts", { agentId: "agent-b", agentType: "general-purpose" }),
      ]);

      expect(prompts.map(eventsIn)).toEqual([2, 2]);
      expect(prompts[0]).toContain("a2.ts");
      expect(prompts[0]).not.toContain("b1.ts");
    });

    it("never puts a summary request in the same prompt as observations", async () => {
      process.env[SETTING] = "4";
      const prompts = await feed([
        readEvent("x.ts"),
        { type: "summarize", last_assistant_message: "done" },
        readEvent("y.ts"),
      ]);

      expect(prompts).toHaveLength(3);
      expect(prompts[1]).toContain("<summary>");
      expect(eventsIn(prompts[1])).toBe(0);
    });

    it("carries 8 events in every prompt of a 1000-event backlog", async () => {
      process.env[SETTING] = "8";
      const prompts = await feed(files(1000).map((f) => readEvent(f)));

      // One generation stops at its conversation budget and a fresh one takes
      // the rest; until then each prompt carries a full batch, so the backlog
      // needs ceil(1000/8) prompts instead of 1000.
      expect(prompts.length).toBeGreaterThan(10);
      expect(new Set(prompts.map(eventsIn))).toEqual(new Set([8]));
    });

    it("ends a batch at an event whose field is over the cap, so it is condensed on its own", async () => {
      process.env[SETTING] = "4";
      const cap = observationFieldMaxChars(undefined);
      const prompts = await feed([
        readEvent("small-0.ts"),
        readEvent("huge.ts", {
          tool_response: "contents of huge ".padEnd(cap + 100, "x"),
        }),
        readEvent("small-2.ts"),
      ]);

      expect(eventsIn(prompts[0])).toBe(1);
      expect(prompts[0]).not.toContain("huge.ts");
      expect(prompts[1]).toContain("huge.ts");
    });

    it("never grows a prompt past two capped fields by adding queued events", async () => {
      process.env[SETTING] = "32";
      const cap = observationFieldMaxChars(undefined);
      const big = (i: number) =>
        readEvent(`big-${i}.ts`, {
          tool_response: `contents of big ${i} `.padEnd(Math.floor(cap * 0.6), "y"),
        });
      const prompts = await feed([0, 1, 2, 3, 4, 5].map(big));

      // Without the budget all 6 would ride on one prompt.
      expect(Math.max(...prompts.map(eventsIn))).toBeLessThan(6);
      expect(prompts.reduce((n, p) => n + eventsIn(p), 0)).toBe(6);
      // The first prompt also carries the init prompt; the rest are batches alone.
      for (const p of prompts.slice(1)) expect(p.length).toBeLessThanOrEqual(2 * cap);
    });
  });
});

describe("claude-queued-summary-origin.test.ts", () => {
  it("SDK queued-summary origin preserves every capture source and stalled continuation", async () => {
    const kinds = ["next-prompt", "older-observation", "spooled-stop", "legacy-queue", "control", "summary-stall"];
    const output = await runOwnedFixture("tests/fixtures/worker/queued-summary-origin-cases.ts", {
      prefix: "queued-summary-origin-",
      args: kinds,
      timeoutMs: 8000,
    });
    for (const kind of kinds) {
      expect(output).toContain(`"kind":"${kind}"`);
    }
    expect(output).toContain("Owned summary");
  }, 10000);

  it("Claude SDK settles a content-poor summary without another send and accepts fresh work", async () => {
    const output = await runOwnedFixture("tests/fixtures/worker/queued-summary-origin-cases.ts", {
      prefix: "summary-content-sdk-",
      args: ["content-rejected"],
      timeoutMs: 8000,
    });
    expect(output).toContain("Rejected summary settled once; fresh summary stored");
  }, 10000);
});

describe("db-init-retry.test.ts", () => {
  function sqliteError(code: string, message = "database is locked"): Error {
    return Object.assign(new Error(message), { code });
  }

  /** A database manager whose initialize() throws the queued errors in order, then succeeds. */

  function fakeDb(failures: unknown[]) {
    const calls: string[] = [];
    return {
      calls,
      async initialize() {
        calls.push("initialize");
        const next = failures.shift();
        if (next !== undefined) throw next;
      },
      async close() {
        calls.push("close");
      },
    };
  }

  beforeEach(() => {
    spyOn(logger, "info").mockImplementation(() => {});
    spyOn(logger, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    mock.restore();
  });

  describe("isTransientSqliteBusy", () => {
    it("accepts SQLITE_BUSY and its extended codes", () => {
      for (const code of ["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_BUSY_RECOVERY", "SQLITE_BUSY_TIMEOUT"]) {
        expect(isTransientSqliteBusy(sqliteError(code))).toBe(true);
      }
    });

    it("rejects other errors", () => {
      for (const value of [
        sqliteError("SQLITE_LOCKED"),
        sqliteError("SQLITE_CORRUPT"),
        sqliteError("SQLITE_BUSYX"),
        new Error("database is locked"),
        "SQLITE_BUSY",
        null,
        undefined,
      ]) {
        expect(isTransientSqliteBusy(value)).toBe(false);
      }
    });

    it("matches the error bun:sqlite throws for a WAL snapshot conflict (#3603)", () => {
      const dir = mkdtempSync(join(tmpdir(), "cm-busy-snapshot-"));
      const path = join(dir, "snapshot.db");
      const a = new Database(path);
      const b = new Database(path);
      try {
        a.run("PRAGMA journal_mode = WAL");
        a.run("CREATE TABLE t (x INTEGER)");
        // busy_timeout does not apply to snapshot conflicts: SQLite fails at once.
        a.run("PRAGMA busy_timeout = 5000");
        a.run("BEGIN");
        a.query("SELECT count(*) FROM t").get();
        b.run("INSERT INTO t VALUES (1)");
        let thrown: unknown;
        try {
          a.run("INSERT INTO t VALUES (2)");
        } catch (error) {
          thrown = error;
        }
        expect((thrown as { code?: string }).code).toBe("SQLITE_BUSY_SNAPSHOT");
        expect(isTransientSqliteBusy(thrown)).toBe(true);
        a.run("ROLLBACK");
      } finally {
        a.close();
        b.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("DB_INIT_BUSY_RETRY_DELAYS_MS budget", () => {
    it("settles inside the spawning hook's readiness wait even when every attempt uses its full busy wait", () => {
      const attempts = DB_INIT_BUSY_RETRY_DELAYS_MS.length + 1;
      const sleepMs = DB_INIT_BUSY_RETRY_DELAYS_MS.reduce((sum, delayMs) => sum + delayMs, 0);
      expect(attempts * SQLITE_BUSY_TIMEOUT_MS + sleepMs).toBeLessThanOrEqual(HOOK_TIMEOUTS.READINESS_WAIT);
    });
  });

  describe("initializeDatabaseWithBusyRetry", () => {
    it("initializes once when the database is free", async () => {
      const db = fakeDb([]);
      const sleeps: number[] = [];
      await initializeDatabaseWithBusyRetry(db, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(db.calls).toEqual(["initialize"]);
      expect(sleeps).toEqual([]);
    });

    it("closes, waits and retries after SQLITE_BUSY_SNAPSHOT, then succeeds", async () => {
      const db = fakeDb([sqliteError("SQLITE_BUSY_SNAPSHOT"), sqliteError("SQLITE_BUSY")]);
      const sleeps: number[] = [];
      await initializeDatabaseWithBusyRetry(db, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(db.calls).toEqual(["initialize", "close", "initialize", "close", "initialize"]);
      expect(sleeps).toEqual(DB_INIT_BUSY_RETRY_DELAYS_MS.slice(0, 2));
    });

    it("throws the last busy error once the retries are spent", async () => {
      const delaysMs = [1, 2];
      const last = sqliteError("SQLITE_BUSY_SNAPSHOT", "last");
      const db = fakeDb([sqliteError("SQLITE_BUSY_SNAPSHOT"), sqliteError("SQLITE_BUSY"), last]);
      await expect(initializeDatabaseWithBusyRetry(db, { delaysMs, sleep: async () => {} })).rejects.toBe(last);
      expect(db.calls.filter((call) => call === "initialize")).toHaveLength(3);
    });

    it("does not retry an error that is not SQLITE_BUSY*", async () => {
      const corrupt = sqliteError("SQLITE_CORRUPT", "database disk image is malformed");
      const db = fakeDb([corrupt]);
      await expect(initializeDatabaseWithBusyRetry(db, { sleep: async () => {} })).rejects.toBe(corrupt);
      expect(db.calls).toEqual(["initialize"]);
    });

    it("stops retrying when the worker starts shutting down during the wait", async () => {
      let shuttingDown = false;
      const busy = sqliteError("SQLITE_BUSY_SNAPSHOT");
      const db = fakeDb([busy]);
      await expect(
        initializeDatabaseWithBusyRetry(db, {
          sleep: async () => {
            shuttingDown = true;
          },
          shouldStop: () => shuttingDown,
        }),
      ).rejects.toBe(busy);
      expect(db.calls).toEqual(["initialize", "close"]);
    });

    it("reports the busy error and stops when close fails", async () => {
      const busy = sqliteError("SQLITE_BUSY_SNAPSHOT");
      const db = fakeDb([busy]);
      db.close = async () => {
        throw new Error("close failed");
      };
      await expect(initializeDatabaseWithBusyRetry(db, { sleep: async () => {} })).rejects.toBe(busy);
      expect(db.calls).toEqual(["initialize"]);
    });
  });

  // tests/preload.ts points CLAUDE_MEM_DATA_DIR at a disposable directory, so this

  // real DatabaseManager never opens user data.

  describe("DatabaseManager after a busy-retry close", () => {
    it("gives the next initialize() a live tool-use index signal", async () => {
      spyOn(SettingsDefaultsManager, "loadFromFile").mockReturnValue({
        ...SettingsDefaultsManager.getAllDefaults(),
        CLAUDE_MEM_CHROMA_ENABLED: "false",
      });
      const signals: (AbortSignal | undefined)[] = [];
      spyOn(SessionSearch.prototype, "configureToolUseIndex").mockImplementation(async (_enabled, signal) => {
        signals.push(signal);
      });
      const manager = new DatabaseManager();
      try {
        await manager.initialize();
        await manager.close();
        await manager.initialize();
        await manager.initializeToolUseSearch();
        expect(signals).toHaveLength(1);
        expect(signals[0]?.aborted).toBe(false);
      } finally {
        await manager.close();
      }
    });
  });
});

describe("deep-search-client.test.ts", () => {
  const ok = {
    deep: { status: "ok", complete: true, count: 0, hasMore: false },
    toolUses: [],
  };

  function fakeChild() {
    const child = Object.assign(new EventEmitter(), {
      pid: 123,
      exitCode: null,
      signalCode: null,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: mock(() => true),
    });
    return child;
  }

  async function tick() {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  describe("deep search process lifecycle", () => {
    it("caches late preparation without spawning when no request remains", async () => {
      let ready!: (s: string) => void;
      const child = fakeChild();
      const spawn = mock(() => child);
      const client = new DeepSearchClient("unused", {
        deadlineMs: 1000,
        program: () =>
          new Promise((resolve) => {
            ready = resolve;
          }),
        spawn: spawn as any,
      });
      expect((await client.search("expired")).deep.status).toBe("timeout");
      ready("program");
      await tick();
      expect(spawn).not.toHaveBeenCalled();
      const next = client.search("new");
      await tick();
      child.stdout.write(JSON.stringify({ version: 1, id: 2, result: ok }));
      child.emit("close", 0, null);
      expect(await next).toEqual(ok);
      await client.close();
    });

    it("fails the live request on late preparation rejection and permits a fresh build", async () => {
      let reject!: (reason: Error) => void;
      const child = fakeChild();
      const spawn = mock(() => child);
      let builds = 0;
      const client = new DeepSearchClient("unused", {
        deadlineMs: 1000,
        spawn: spawn as any,
        program: () =>
          ++builds === 1
            ? new Promise((_resolve, fail) => {
                reject = fail;
              })
            : Promise.resolve("program"),
      });
      expect((await client.search("expired")).deep.status).toBe("timeout");
      const live = client.search("live");
      reject(new Error("late failure"));
      expect((await live).deep.status).toBe("error");
      expect(spawn).not.toHaveBeenCalled();
      const retry = client.search("retry");
      await tick();
      child.stdout.write(JSON.stringify({ version: 1, id: 3, result: ok }));
      child.emit("close", 0, null);
      expect(await retry).toEqual(ok);
      expect(builds).toBe(2);
      await client.close();
    });

    it("closes admission before a replacement request can start during preparation", async () => {
      const spawn = mock(() => fakeChild());
      const client = new DeepSearchClient("unused", {
        program: () => new Promise(() => {}),
        spawn: spawn as any,
      });
      const first = client.search("first");
      const closed = client.close();
      expect((await client.search("replacement")).deep.status).toBe("cancelled");
      await closed;
      expect((await first).deep.status).toBe("cancelled");
      expect(spawn).not.toHaveBeenCalled();
    });

    it("fails closed if neither parent kill nor the child guard produces an exit", async () => {
      const child = fakeChild();
      child.kill = mock(() => false);
      const client = new DeepSearchClient("unused", {
        deadlineMs: 5,
        program: async () => "",
        spawn: (() => child) as any,
      });
      expect((await client.search("one")).deep.status).toBe("timeout");
      expect((await client.search("two")).deep.status).toBe("busy");
      let closed = false;
      const closing = client.close().then(() => {
        closed = true;
      });
      await tick();
      expect(closed).toBe(false);
      expect((await client.search("three")).deep.status).toBe("cancelled");
      // No wall-clock timer may invent an exit. Simulate eventual OS confirmation
      // only to tear down the fake; the failure policy is to reject new work.
      child.emit("close", null, "SIGKILL");
      await closing;
      expect(closed).toBe(true);
    });
    it("detaches timed-out requests from a hung preparation without stacking builds or hanging close", async () => {
      const program = mock(() => new Promise<string>(() => {}));
      const spawn = mock(() => fakeChild());
      const client = new DeepSearchClient("unused", {
        deadlineMs: 5,
        program,
        spawn: spawn as any,
      });
      for (let i = 0; i < 5; i++) expect((await client.search("x")).deep.status).toBe("timeout");
      expect(program).toHaveBeenCalledTimes(1);
      await client.close();
      expect(spawn).not.toHaveBeenCalled();
    });

    it("cancels close during preparation immediately and never spawns its late result", async () => {
      let ready!: (s: string) => void;
      const spawn = mock(() => fakeChild());
      const client = new DeepSearchClient("unused", {
        program: () =>
          new Promise((resolve) => {
            ready = resolve;
          }),
        spawn: spawn as any,
      });
      const pending = client.search("x");
      await tick();
      await client.close();
      expect((await pending).deep.status).toBe("cancelled");
      ready("program");
      await tick();
      expect(spawn).not.toHaveBeenCalled();
    });

    it("a late preparation serves only the new live request", async () => {
      let ready!: (s: string) => void;
      const child = fakeChild();
      const spawn = mock(() => child);
      const client = new DeepSearchClient("unused", {
        deadlineMs: 1000,
        program: () =>
          new Promise((resolve) => {
            ready = resolve;
          }),
        spawn: spawn as any,
      });
      expect((await client.search("expired")).deep.status).toBe("timeout");
      const live = client.search("live");
      ready("program");
      await tick();
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(child.stdin.read().toString()).query).toBe("live");
      child.stdout.write(JSON.stringify({ version: 1, id: 2, result: ok }));
      child.emit("close", 0, null);
      expect(await live).toEqual(ok);
      await client.close();
    });

    it("does not let an old spawn error/close clear a newer job", async () => {
      const old = fakeChild();
      (old as any).pid = undefined;
      let child = old;
      const client = new DeepSearchClient("unused", {
        program: async () => "",
        spawn: (() => child) as any,
      });
      const first = client.search("first");
      await tick();
      old.emit("error", new Error("spawn failed"));
      expect((await first).deep.status).toBe("error");
      child = fakeChild();
      const next = client.search("next");
      await tick();
      old.emit("close", 1, null);
      old.emit("close", 1, null);
      expect((await client.search("third")).deep.status).toBe("busy");
      child.stdout.write(JSON.stringify({ version: 1, id: 2, result: ok }));
      child.emit("close", 0, null);
      expect(await next).toEqual(ok);
      await client.close();
    });

    it("treats a reply at the exact deadline as timeout even before the timer callback runs", async () => {
      let now = 0;
      const child = fakeChild();
      const client = new DeepSearchClient("unused", {
        now: () => now,
        program: async () => "",
        spawn: (() => child) as any,
      });
      const pending = client.search("x");
      await tick();
      now = DEEP_SEARCH_DEADLINE_MS;
      child.stdout.write(JSON.stringify({ version: 1, id: 1, result: ok }));
      child.emit("close", 0, null);
      expect((await pending).deep.status).toBe("timeout");
      await client.close();
    });

    it("rejects unsupported embedded runtimes before preparation/spawn and keeps old source runtimes distinct", async () => {
      for (const main of ["/$bunfs/root/worker.js", "B:/~BUN/root/worker.js", "B:\\~BUN\\root\\worker.js"]) {
        expect(deepSearchRuntimeSupported("1.2.15", main)).toBe(false);
        expect(deepSearchRuntimeSupported("1.2.16", main)).toBe(true);
        expect(deepSearchRuntimeSupported("unknown", main)).toBe(false);
      }
      expect(deepSearchRuntimeSupported("1.1.31", "/source/worker.ts")).toBe(true);
      const program = mock(async () => "");
      const spawn = mock(() => fakeChild());
      const client = new DeepSearchClient("unused", {
        runtimeSupported: () => false,
        program,
        spawn: spawn as any,
      });
      expect((await client.search("x")).deep.status).toBe("unsupported");
      expect(program).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      await client.close();
    });
    it("counts preparation in the deadline and never spawns after it expires", async () => {
      let ready!: (s: string) => void;
      const spawn = mock(() => fakeChild());
      const client = new DeepSearchClient("unused", {
        deadlineMs: 10,
        spawn: spawn as any,
        program: () =>
          new Promise((resolve) => {
            ready = resolve;
          }),
      });
      const pending = client.search("one");
      expect((await client.search("two")).deep.status).toBe("busy");
      const result = await pending;
      expect(result.deep).toEqual({
        status: "timeout",
        complete: false,
        count: null,
        hasMore: null,
      });
      expect((await client.search("three")).deep.status).toBe("timeout");
      ready("code");
      await client.close();
      expect(spawn).not.toHaveBeenCalled();
    });

    it("retains the slot after timeout until exit, ignoring a late successful reply", async () => {
      const child = fakeChild();
      const client = new DeepSearchClient("unused", {
        deadlineMs: 10,
        program: async () => "",
        spawn: (() => child) as any,
      });
      const result = await client.search("one");
      expect(result.deep.status).toBe("timeout");
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      expect((await client.search("two")).deep.status).toBe("busy");
      child.stdout.write(JSON.stringify({ version: 1, id: 1, result: ok }));
      child.emit("close", 0, null);
      expect(result.deep.status).toBe("timeout");
      await client.close();
    });

    it("reassembles split UTF-8, waits for exit, then allows the next generation", async () => {
      let child = fakeChild();
      const client = new DeepSearchClient("unused", {
        program: async () => "",
        spawn: (() => child) as any,
      });
      const pending = client.search("one");
      await tick();
      const result = {
        deep: { ...ok.deep, count: 1 },
        toolUses: [
          {
            id: 1,
            tool_use_id: "id",
            tool_name: "Read",
            project: "项目",
            content_session_id: "session",
            platform_source: "claude-code",
            created_at_epoch: 1,
            snippet: "中文🧪",
          },
        ],
      };
      const bytes = Buffer.from(JSON.stringify({ version: 1, id: 1, result }));
      for (const byte of bytes) child.stdout.write(Buffer.from([byte]));
      expect((await client.search("busy")).deep.status).toBe("busy");
      child.emit("close", 0, null);
      expect(await pending).toEqual(result);
      child = fakeChild();
      const second = client.search("two");
      await tick();
      child.stdout.write(JSON.stringify({ version: 1, id: 2, result: ok }));
      child.emit("close", 0, null);
      expect(await second).toEqual(ok);
      await client.close();
    });

    for (const mode of ["malformed", "oversize", "wrong-id", "abnormal-exit"]) {
      it(`reports ${mode} as incomplete and reaps the child`, async () => {
        const child = fakeChild();
        const client = new DeepSearchClient("unused", {
          program: async () => "",
          spawn: (() => child) as any,
        });
        const pending = client.search("one");
        await tick();
        child.stdout.write(
          mode === "oversize"
            ? Buffer.alloc(MAX_REPLY_BYTES + 1)
            : mode === "malformed"
              ? "bad"
              : JSON.stringify({
                  version: 1,
                  id: mode === "wrong-id" ? 99 : 1,
                  result: ok,
                }),
        );
        child.emit("close", mode === "abnormal-exit" ? 1 : 0, null);
        expect((await pending).deep).toEqual({
          status: "error",
          complete: false,
          count: null,
          hasMore: null,
        });
        await client.close();
      });
    }

    it("fails closed on preparation/spawn errors and can recover", async () => {
      const client = new DeepSearchClient("unused", {
        program: async () => {
          throw new Error("build failed");
        },
      });
      expect((await client.search("one")).deep.status).toBe("error");
      expect((await client.search("two")).deep.status).toBe("error");
      await client.close();
      const spawnFailure = new DeepSearchClient("unused", {
        program: async () => "",
        spawn: (() => {
          throw new Error("spawn failed");
        }) as any,
      });
      expect((await spawnFailure.search("one")).deep.status).toBe("error");
      await spawnFailure.close();
    });

    it("makes close idempotent, cancels the response, and waits for confirmed exit", async () => {
      const child = fakeChild();
      const client = new DeepSearchClient("unused", {
        program: async () => "",
        spawn: (() => child) as any,
      });
      const pending = client.search("one");
      await tick();
      let closed = false;
      const close = client.close().then(() => {
        closed = true;
      });
      const again = client.close();
      expect((await pending).deep.status).toBe("cancelled");
      expect(closed).toBe(false);
      expect((await client.search("new")).deep.status).toBe("cancelled");
      child.emit("close", null, "SIGKILL");
      await Promise.all([close, again]);
      expect(closed).toBe(true);
    });

    it("preserves incomplete status in MCP after large ordinary results", () => {
      for (const status of ["busy", "timeout", "cancelled", "unsupported", "error"]) {
        const result = {
          deep: { status, complete: false, count: null, hasMore: null },
          toolUses: [],
          sessions: Array.from({ length: 500 }, () => ({
            request: "summary".repeat(200),
          })),
        };
        const text = formatMcpPayload("search", result).content[0].text;
        expect(text).toContain(`Raw tool search: ${status}.`);
        expect(text).toContain("does not mean no raw evidence");
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(32 * 1024);
      }
    });
  });
});

describe("deep-search-snapshot.test.ts", () => {
  it("retries a locked snapshot probe without claiming a reader or blocking the event loop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-snapshot-"));
    const file = join(dir, "probe.db");
    const db = new Database(file);
    db.run("PRAGMA journal_mode=WAL");
    const pinned = readSnapshotProbe(db);
    const reader = new Database(file);
    const writer = new Database(file);
    try {
      expect(pinned()).toBe(false);
      reader.run("BEGIN");
      reader.query("SELECT * FROM deep_test_probe").all();
      writer.run("BEGIN IMMEDIATE");
      writer.run("UPDATE deep_test_probe SET n=n+1");
      expect(pinned()).toBe(false); // busy is inconclusive, never a positive
      let released = false;
      const timer = setTimeout(() => {
        writer.run("COMMIT");
        released = true;
      }, 20);
      try {
        await waitForReadSnapshot(pinned, () => false, 1000);
      } finally {
        clearTimeout(timer);
      }
      expect(released).toBe(true);
      reader.run("COMMIT");
      expect(pinned()).toBe(false);
    } finally {
      reader.close();
      writer.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("edit-observer-view.test.ts", () => {
  const input = {
    file_path: "/fixture/huge.ts",
    old_string: "old()",
    new_string: "new()",
    replace_all: false,
  };

  // Over the field cap, under the fallback window's condense ceiling.

  const prefix = "x ".repeat(50_000);

  const output = {
    filePath: input.file_path,
    oldString: input.old_string,
    newString: input.new_string,
    originalFile: null,
    userModified: false,
    structuredPatch: [
      {
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        lines: ["-" + prefix + "old()", "+" + prefix + "new()"],
      },
    ],
  };

  test("HTTP ingestion preserves raw strings while the native observer view shrinks", async () => {
    let queued: any;
    let optimized: any;
    let calls = 0;
    setIngestContext({
      dbManager: {
        getSessionStore: () => ({
          createSDKSession: () => 1,
          setSessionCwd: () => {},
          getPromptNumberFromUserPrompts: () => 1,
          getUserPrompt: () => "public fixture",
          isSessionDeleted: () => false,
          isBeforeSessionDeletion: () => false,
          hasCommittedToolUse: () => false,
        }),
      } as any,
      sessionManager: {
        queueObservation: async (_id: number, observation: any) => {
          queued = observation;
        },
      } as any,
      eventBroadcaster: { broadcastObservationQueued: () => {} } as any,
      ensureGeneratorRunning: async () => {
        optimized = await optimizeObservationFields(
          { toolInput: queued.tool_input, toolOutput: queued.tool_response },
          async () => {
            calls++;
            return null;
          },
          { sessionDbId: 1, toolName: queued.tool_name },
        );
      },
    });
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      res.end(JSON.stringify(await ingestObservation(JSON.parse(body))));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const result = await fetch(`http://127.0.0.1:${port}/observation`, {
        method: "POST",
        body: JSON.stringify({
          contentSessionId: "isolated-edit-test",
          toolName: "Edit",
          toolInput: input,
          toolResponse: output,
          cwd: "/fixture",
        }),
      });
      expect(((await result.json()) as any).ok).toBe(true);
      expect(JSON.parse(queued.tool_response)).toEqual(output);
      expect(JSON.parse(queued.tool_input)).toEqual(input);
      expect(calls).toBe(0);
      expect(JSON.stringify(optimized.toolOutput).length).toBeLessThan(2000);
      console.log("EDIT_VIEW_BYTES", queued.tool_response.length, JSON.stringify(optimized.toolOutput).length);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("native Edit observer view removes redundant patch bytes for objects and HTTP JSON strings", async () => {
    for (const encoded of [false, true]) {
      const fields = {
        toolInput: encoded ? JSON.stringify(input) : input,
        toolOutput: encoded ? JSON.stringify(output) : output,
      };
      const before = JSON.stringify(fields);
      let calls = 0;
      const optimized = await optimizeObservationFields(
        fields,
        async () => {
          calls++;
          return null;
        },
        { sessionDbId: 0, toolName: "Edit" },
      );
      expect(calls).toBe(0);
      expect(JSON.stringify(optimized.toolOutput).length).toBeLessThan(2000);
      expect(optimized.toolOutput).toMatchObject({
        filePath: input.file_path,
        oldString: "old()",
        newString: "new()",
        userModified: false,
      });
      expect(JSON.stringify(optimized.toolOutput)).toContain("omitted");
      expect(JSON.stringify(fields)).toBe(before);
    }
  });

  test("Edit budget uses the same escaped representation as optimizeField", async () => {
    const lines = [...Array(1800).fill(' "'), "-old()", "+new()"];
    const raw = {
      ...output,
      structuredPatch: [{ oldStart: 1, oldLines: 1801, newStart: 1, newLines: 1801, lines }],
    };
    expect(JSON.stringify(raw).length).toBeLessThan(16000);
    for (const value of [raw, JSON.stringify(raw)]) {
      expect(JSON.stringify(value, null, 2).length).toBeGreaterThan(16000);
      const fields = { toolInput: JSON.stringify(input), toolOutput: value };
      const before = JSON.stringify(fields);
      let calls = 0;
      const result = await optimizeObservationFields(
        fields,
        async () => {
          calls++;
          return null;
        },
        { sessionDbId: 0, toolName: "Edit" },
      );
      expect(calls).toBe(0);
      expect(JSON.stringify(result.toolOutput, null, 2).length).toBeLessThan(16000);
      expect(result.toolOutput).toMatchObject({
        oldString: "old()",
        newString: "new()",
      });
      expect(JSON.stringify(fields)).toBe(before);
    }
  });

  // A native Edit result shaped like Claude Code 2.1.309 records it: the whole file, a hunk with three

  // lines of context, and scalar flags such as contentNotInModelContext (#5023).

  const source = Array.from({ length: 4000 }, (_, i) => `export const value${i} = ${i};`);

  function nativeEdit(oldLine: string, newLine: string, flags: Record<string, unknown>) {
    const toolInput = {
      file_path: "/fixture/values.ts",
      old_string: oldLine,
      new_string: newLine,
      replace_all: false,
    };
    const context = (from: number) => source.slice(from, from + 3).map((line) => " " + line);
    const toolOutput = {
      filePath: toolInput.file_path,
      oldString: oldLine,
      newString: newLine,
      originalFile: [...source.slice(0, 2000), oldLine, ...source.slice(2000)].join("\n"),
      structuredPatch: [
        {
          oldStart: 1998,
          oldLines: 7,
          newStart: 1998,
          newLines: 7,
          lines: [...context(1997), "-" + oldLine, "+" + newLine, ...context(2000)],
        },
      ],
      userModified: false,
      replaceAll: false,
      ...flags,
    };
    return { toolInput, toolOutput };
  }

  test("scalar flags newer Claude Code adds to Edit results keep the observer view (#5023)", async () => {
    for (const flags of [
      { contentNotInModelContext: true },
      { staleRecovered: true, contentNotInModelContext: true },
      { futureFlag: null, futureCount: 3 },
    ]) {
      const fields = nativeEdit("export const answer = 41;", "export const answer = 42;", flags);
      const before = JSON.stringify(fields);
      let calls = 0;
      const result: any = await optimizeObservationFields(
        fields,
        async () => {
          calls++;
          return null;
        },
        { sessionDbId: 0, toolName: "Edit" },
      );
      expect(calls).toBe(0);
      expect(result.toolOutput).toMatchObject({
        ...flags,
        userModified: false,
        oldString: "export const answer = 41;",
        newString: "export const answer = 42;",
        originalFile: `[omitted ${fields.toolOutput.originalFile.length} source characters]`,
      });
      expect(result.toolOutput.structuredPatch).toEqual([
        {
          oldStart: 1998,
          oldLines: 7,
          newStart: 1998,
          newLines: 7,
          omitted_lines: 8,
        },
      ]);
      expect(JSON.stringify(result.toolOutput).length).toBeLessThan(2000);
      expect(JSON.stringify(fields)).toBe(before);
    }
  });

  test("an Edit view still over budget is what gets condensed, not the raw payload", async () => {
    const fields = nativeEdit(`const blob = '${"a".repeat(9000)}';`, `const blob = '${"b".repeat(9000)}';`, {
      contentNotInModelContext: true,
    });
    const sent: string[] = [];
    const result: any = await optimizeObservationFields(
      fields,
      async (text) => {
        sent.push(text);
        return null;
      },
      { sessionDbId: 0, toolName: "Edit" },
    );
    const outcome = sent.filter((text) => text.includes('"filePath"'));
    expect(outcome).toHaveLength(1);
    expect(outcome[0]).toContain("[omitted ");
    expect(outcome[0]).not.toContain("export const value");
    expect(outcome[0].length).toBeLessThan(JSON.stringify(fields.toolOutput, null, 2).length / 4);
    expect(result.toolOutput).toMatchObject({
      contentNotInModelContext: true,
      oldString: fields.toolInput.old_string,
      originalFile: `[omitted ${fields.toolOutput.originalFile.length} source characters]`,
    });
  });

  test("unknown, inconsistent, modified, or failed Edit results keep the normal path", async () => {
    for (const change of [
      { userModified: true },
      { oldString: "different" },
      { error: "failed" },
      { extraNativeField: { nested: true } },
      { extraNativeField: ["value"] },
      { structuredPatch: [{ ...output.structuredPatch[0], oldLines: 2 }] },
      {
        structuredPatch: [
          {
            ...output.structuredPatch[0],
            lines: ["-" + prefix + "other()", "+" + prefix + "new()"],
          },
        ],
      },
    ]) {
      const raw = { ...output, ...change };
      let calls = 0;
      const result = await optimizeObservationFields(
        { toolInput: input, toolOutput: raw },
        async () => {
          calls++;
          return null;
        },
        { sessionDbId: 0, toolName: "Edit" },
      );
      expect(calls).toBe(1);
      expect(result.toolOutput).toBe(raw);
    }
  });
});

describe("environment-project-scope.test.ts", () => {
  // #4782 Problem 1: naming a child project must allow an explicit read boundary.

  // Real Git layouts and SQLite data exercise the resolver -> MCP -> HTTP chain.

  const ENVIRONMENTS = "CLAUDE_MEM_PROJECT_ENVIRONMENTS";

  const NAME_SOURCE = "CLAUDE_MEM_PROJECT_NAME_SOURCE";

  const savedEnvironment = process.env[ENVIRONMENTS];

  const savedNameSource = process.env[NAME_SOURCE];

  const text = (result: { content: Array<{ text?: string }> }) => result.content.map((c) => c.text ?? "").join("\n");

  let root: string;

  let repo: string;

  let childA: string;

  let childB: string;

  let worktree: string;

  let submodule: string;

  let store: SessionStore;

  let server: Server;

  let base: string;

  let native: number;

  let adopted: number;

  let foreign: number;

  let shared: number;

  let sibling: number;

  let sequence: number;

  const epoch = Date.now();

  function git(cwd: string, ...args: string[]) {
    execFileSync("git", ["-C", cwd, ...args], {
      stdio: "ignore",
      env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
    });
  }

  function initRepo(dir: string) {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "Test");
    writeFileSync(join(dir, "README.md"), "fixture\n");
    git(dir, "add", "README.md");
    git(dir, "commit", "-q", "-m", "fixture");
  }

  function environment(dir: string, name: string, inherit: string[] = []) {
    return { name, patterns: [`${dir}/**`], inherit };
  }

  function seed(project: string, title: string, merge?: string) {
    const session = `environment-${++sequence}`;
    const sid = store.createSDKSession(session, project, title);
    store.ensureMemorySessionIdRegistered(sid, session);
    const observation = store.storeObservation(
      session,
      project,
      {
        type: "discovery",
        title,
        subtitle: null,
        narrative: title,
        facts: [],
        concepts: [],
        files_read: [],
        files_modified: [],
      },
      1,
      0,
      epoch,
    );
    if (merge)
      store.db.prepare("UPDATE observations SET merged_into_project = ? WHERE id = ?").run(merge, observation.id);
    return { ...observation, session, sid };
  }

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cm-4782-scope-")));
    repo = join(root, "Workspace");
    initRepo(repo);
    git(repo, "remote", "add", "origin", "git@github.com:acme/workspace.git");
    childA = join(repo, "business-a");
    childB = join(repo, "business-b");
    mkdirSync(join(childA, "src"), { recursive: true });
    mkdirSync(childB);
    worktree = join(root, "feature");
    git(repo, "worktree", "add", "-q", "-b", "feature", worktree);
    const moduleOrigin = join(root, "module-origin");
    initRepo(moduleOrigin);
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", moduleOrigin, "module");
    submodule = join(repo, "module");
    ModeManager.getInstance().loadMode("code");
  }, 30_000);

  beforeEach(async () => {
    process.env[NAME_SOURCE] = "path";
    process.env[ENVIRONMENTS] = JSON.stringify([environment(childA, "business-a"), environment(childB, "business-b")]);
    store = new SessionStore(":memory:");
    sequence = 0;
    native = seed("business-a", "Needle native A").id;
    adopted = seed("Workspace", "Needle adopted A", "business-a").id;
    const unrelated = seed("Workspace", "Needle unrelated parent");
    foreign = unrelated.id;
    const prompt = store.saveUserPrompt(unrelated.session, 1, "Private parent prompt", unrelated.sid);
    store.db.prepare("UPDATE user_prompts SET created_at_epoch = ? WHERE id = ?").run(epoch, prompt);
    store.storeSummary(
      unrelated.session,
      "Workspace",
      {
        request: "Private parent summary",
        investigated: "",
        learned: "",
        completed: "",
        next_steps: "",
        notes: null,
      },
      1,
      0,
      epoch,
    );
    shared = seed("shared", "Needle shared memory").id;
    sibling = seed("business-b", "Needle sibling B").id;
    const manager = new SearchManager(
      new SessionSearch(store.db),
      store,
      null,
      new FormattingService(),
      new TimelineService(),
    );
    const app = express();
    app.use(express.json());
    new SearchRoutes(manager).setupRoutes(app);
    new DataRoutes(
      {} as never,
      { getSessionStore: () => store } as never,
      {} as never,
      {} as never,
      {} as never,
      Date.now(),
    ).setupRoutes(app);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    store.close();
    if (savedEnvironment === undefined) delete process.env[ENVIRONMENTS];
    else process.env[ENVIRONMENTS] = savedEnvironment;
    if (savedNameSource === undefined) delete process.env[NAME_SOURCE];
    else process.env[NAME_SOURCE] = savedNameSource;
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe("explicit environment inheritance (#4782)", () => {
    it("gives sibling projects separate write keys and read scopes throughout their subdirectories", () => {
      for (const [cwd, expected] of [
        [childA, "business-a"],
        [join(childA, "src"), "business-a"],
        [childB, "business-b"],
      ]) {
        const context = getProjectContext(cwd);
        expect(getProjectName(cwd)).toBe(expected);
        expect(context.primary).toBe(expected);
        expect(context.allProjects).toEqual([expected]);
        expect(context.keySource).toBe("environment");
      }
      expect(getProjectContext(repo).allProjects).toEqual(["Workspace"]);
    });

    it("replaces derived folder and remote keys with the explicit inherited list, keeping the primary last", () => {
      process.env[NAME_SOURCE] = "git-remote";
      process.env[ENVIRONMENTS] = JSON.stringify([
        environment(childA, "business-a", ["shared", "business-a", "shared"]),
      ]);
      const context = getProjectContext(childA);
      expect(context.primary).toBe("business-a");
      expect(context.allProjects).toEqual(["shared", "business-a"]);
      expect(withCheckoutProjects({ project: "business-a" }, context).projects).toEqual(["shared", "business-a"]);
      expect(getProjectContext(childB).allProjects).toEqual(["Workspace", "acme/workspace"]);
    });

    it.each(["worktree", "submodule"] as const)("preserves %s identity metadata while isolating reads", (kind) => {
      const cwd = kind === "worktree" ? worktree : submodule;
      const before = getProjectContext(cwd);
      expect(before.allProjects).toContain("Workspace");
      process.env[ENVIRONMENTS] = JSON.stringify([environment(cwd, "isolated")]);
      const context = getProjectContext(cwd);
      expect(context.allProjects).toEqual(["isolated"]);
      expect(context.isWorktree).toBe(before.isWorktree);
      expect(context.isSubmodule).toBe(before.isSubmodule);
      expect(getProjectName(cwd)).toBe("isolated");
    });

    it("reads changed inheritance settings without restarting and rejects invalid explicit settings", () => {
      expect(getProjectContext(childA).allProjects).toEqual(["business-a"]);
      process.env[ENVIRONMENTS] = JSON.stringify([{ name: "business-a", patterns: [`${childA}/**`] }]);
      expect(getProjectContext(childA).allProjects).toEqual(["Workspace", "business-a"]);
      process.env[ENVIRONMENTS] = JSON.stringify([{ ...environment(childA, "business-a"), inherit: null }]);
      expect(() => getProjectContext(childA)).toThrow("inherit");
      expect(() => getProjectName(childA)).toThrow("inherit");
    });

    it.each([false, true])(
      "keeps HTTP search, timeline and selected details aligned (inherit shared=%s)",
      async (includeShared) => {
        process.env[ENVIRONMENTS] = JSON.stringify([
          environment(childA, "business-a", includeShared ? ["shared"] : []),
        ]);
        const scope = withCheckoutProjects({ project: "business-a" }, getProjectContext(childA));
        const index = await (
          await fetch(
            `${base}/api/search?${new URLSearchParams({ ...scope, query: "Needle", type: "observations", limit: "20" })}`,
          )
        ).json();
        const timeline = await (
          await fetch(
            `${base}/api/timeline?${new URLSearchParams({ ...scope, anchor: String(native), depth_before: "20", depth_after: "20" })}`,
          )
        ).json();
        for (const result of [index, timeline]) {
          expect(result.isError).not.toBe(true);
          expect(text(result)).toContain("Needle native A");
          expect(text(result)).toContain("Needle adopted A");
          expect(text(result)).not.toContain("Needle unrelated parent");
          expect(text(result)).not.toContain("Private parent prompt");
          expect(text(result)).not.toContain("Private parent summary");
          expect(text(result)).not.toContain("Needle sibling B");
          expect(text(result).includes("Needle shared memory")).toBe(includeShared);
        }
        const selected = await (
          await fetch(`${base}/api/observations/batch`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...scope,
              ids: [native, adopted, foreign, shared, sibling],
            }),
          })
        ).json();
        expect(selected.map((row: { id: number }) => row.id).sort()).toEqual(
          (includeShared ? [native, adopted, shared] : [native, adopted]).sort(),
        );
      },
    );

    it.each([{ inherit: [] }, { inherit: ["shared"] }])(
      "passes the chosen scope through capture and all three injection hooks (%j)",
      ({ inherit }) => {
        const dataDir = mkdtempSync(join(root, "hook-data-"));
        writeFileSync(join(dataDir, "settings.json"), "{}");
        const file = join(childA, "src", "example.ts");
        writeFileSync(file, "// example fixture\n".repeat(150));
        const env = {
          ...process.env,
          CLAUDE_MEM_DATA_DIR: dataDir,
          CLAUDE_MEM_RUNTIME: "worker",
          CLAUDE_MEM_PROJECT_ENVIRONMENTS: JSON.stringify([environment(childA, "business-a", inherit)]),
        };
        delete env.CLAUDE_MEM_INTERNAL;
        delete env.CLAUDE_PROJECT_DIR;
        const result = Bun.spawnSync({
          cmd: [
            process.execPath,
            "--eval",
            `
        import { mock } from 'bun:test';
        import assert from 'node:assert/strict';
        const calls = [];
        const settings = {
          CLAUDE_MEM_RUNTIME: 'worker', CLAUDE_MEM_EXCLUDED_PROJECTS: '',
          CLAUDE_MEM_CONTEXT_PROJECTS: 'current', CLAUDE_MEM_MEMORY_INSTRUCTIONS_ENABLED: 'false',
          CLAUDE_MEM_CONTEXT_SHOW_TERMINAL_OUTPUT: 'false', CLAUDE_MEM_SEMANTIC_INJECT: 'true',
          CLAUDE_MEM_SEMANTIC_INJECT_LIMIT: '5', CLAUDE_MEM_SEMANTIC_INJECT_FORMAT: 'index',
        };
        mock.module('./src/shared/hook-settings.ts', () => ({ loadFromFileOnce: () => settings }));
        const request = async (url, method, body) => {
          calls.push({ url, body });
          if (url === '/api/sessions/init') return { sessionDbId: 42, promptNumber: 1 };
          if (url === '/api/context/semantic') return { context: '', count: 0 };
          if (url.startsWith('/api/observations/by-file')) return { observations: [], count: 0 };
          return '';
        };
        const worker = await import('./src/shared/worker-utils.ts');
        mock.module('./src/shared/worker-utils.ts', () => ({
          ...worker, executeWithWorkerFallback: request, isWorkerFallback: () => false, getWorkerPort: () => 37777,
        }));
        const { contextHandler } = await import('./src/cli/handlers/context.ts');
        const { sessionInitHandler, setSessionInitDependenciesForTesting } = await import('./src/cli/handlers/session-init.ts');
        const { fileContextHandler } = await import('./src/cli/handlers/file-context.ts');
        setSessionInitDependenciesForTesting({
          loadFromFileOnce: () => settings, resolveRuntimeContext: () => ({ runtime: 'worker' }),
          executeWithWorkerFallback: request, isWorkerFallback: () => false,
        });
        const input = { sessionId: 'inheritance-hooks', cwd: ${JSON.stringify(childA)}, platform: 'claude-code' };
        await contextHandler.execute(input);
        await sessionInitHandler.execute({ ...input, prompt: 'Find the previous decision about this subsystem' });
        await fileContextHandler.execute({ ...input, toolName: 'Read', toolInput: { file_path: ${JSON.stringify(file)} } });
        const expected = ${JSON.stringify([...inherit, "business-a"])};
        const init = calls.find(call => call.url === '/api/sessions/init');
        assert.equal(init.body.project, 'business-a');
        assert.equal(init.body.projectKeySource, 'environment');
        const semantic = calls.find(call => call.url === '/api/context/semantic');
        assert.deepEqual(semantic.body.projects, expected);
        for (const prefix of ['/api/context/inject?', '/api/observations/by-file?']) {
          const call = calls.find(call => call.url.startsWith(prefix));
          assert(call, 'Missing hook request: ' + prefix);
          assert.equal(new URL(call.url, 'http://fixture').searchParams.get('projects'), expected.join(','));
        }
      `,
          ],
          cwd: process.cwd(),
          env,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(new TextDecoder().decode(result.stderr)).toBe("");
        expect(result.exitCode).toBe(0);
      },
    );
  });
});

describe("field-deadline-wire.test.ts", () => {
  test("field deadline cancels real OpenRouter fetch and prevents retries", async () => {
    let requests = 0;
    let disconnected = false;
    // A raw TCP server, not node:http: Bun's node:http server emits no request or
    // socket 'close' when a client aborts before response headers (Bun 1.3.9), so
    // it cannot observe the disconnect this test is about. The TCP socket closing
    // is the runtime-agnostic signal that the client cancelled.
    const server = createNetServer((socket) => {
      let received = "";
      socket.on("data", (chunk) => {
        received += chunk.toString("latin1");
        const requestLines = received.match(/^POST [^\r\n]* HTTP\/1\.1\r$/gm)?.length ?? 0;
        if (requestLines > 0) {
          requests += requestLines;
          received = received.replace(/^POST [^\r\n]* HTTP\/1\.1\r$/gm, "");
        }
      });
      socket.on("error", () => {});
      socket.on("close", () => {
        disconnected = true;
      });
      // Deliberately never send a response: cancellation must reach the socket.
    });
    const openSockets = new Set<import("node:net").Socket>();
    server.on("connection", (socket) => {
      openSockets.add(socket);
      socket.on("close", () => openSockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    const nativeTimeout = globalThis.setTimeout;
    const priorLlmTimeout = process.env.CLAUDE_MEM_LLM_TIMEOUT_MS;
    // Keep the per-attempt deadline alive well past the field deadline so this test
    // exercises field cancellation, not the attempt deadline or a timer tie. Pinned
    // here rather than inferred from the default, which no longer equals the
    // field budget.
    process.env.CLAUDE_MEM_LLM_TIMEOUT_MS = "1000";
    globalThis.setTimeout = ((fn: any, ms: number, ...args: any[]) =>
      nativeTimeout(fn, ms === FIELD_OPTIMIZE_TIMEOUT_MS ? 100 : ms, ...args)) as typeof setTimeout;
    const provider = new OpenRouterProvider({} as any, {} as any);
    const raw = JSON.stringify({
      oldString: "a",
      newString: "b",
      content: "x".repeat(20_000),
    });
    let signal: AbortSignal | undefined;
    try {
      const result = await optimizeField(
        raw,
        (text, budget, abortSignal) => {
          signal = abortSignal;
          return (provider as any).compressField(
            text,
            budget,
            {
              apiKey: "fixture-not-a-secret",
              model: "fixture",
              apiUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`,
            },
            abortSignal,
          );
        },
        { sessionDbId: 0, field: "outcome", toolName: "Edit" },
      );
      await new Promise((resolve) => nativeTimeout(resolve, 450));
      expect(result).toBe(raw);
      expect(signal?.aborted).toBe(true);
      expect(requests).toBe(1);
      expect(disconnected).toBe(true);
    } finally {
      globalThis.setTimeout = nativeTimeout;
      if (priorLlmTimeout === undefined) delete process.env.CLAUDE_MEM_LLM_TIMEOUT_MS;
      else process.env.CLAUDE_MEM_LLM_TIMEOUT_MS = priorLlmTimeout;
      for (const socket of openSockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 5000);

  // #4134: CLAUDE_MEM_FIELD_OPTIMIZE_TIMEOUT_MS only helps if the OpenAI-compatible

  // request path uses it too. A non-streamed request must use the field deadline

  // when the backend takes longer than CLAUDE_MEM_LLM_TIMEOUT_MS to answer.

  test("a field deadline longer than CLAUDE_MEM_LLM_TIMEOUT_MS governs a non-streamed OpenRouter request (#4134)", async () => {
    const server = createServer((req, res) => {
      req.resume();
      const reply = setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { role: "assistant", content: "condensed by the model" },
              },
            ],
          }),
        );
      }, 700);
      res.on("close", () => clearTimeout(reply));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    const originalLlmTimeout = process.env.CLAUDE_MEM_LLM_TIMEOUT_MS;
    process.env.CLAUDE_MEM_LLM_TIMEOUT_MS = "500";
    const provider = new OpenRouterProvider({} as any, {} as any);
    const config = {
      apiKey: "fixture-not-a-secret",
      model: "fixture",
      apiUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`,
    };
    markEndpointRefusesStreamingForTests(config.apiUrl);
    const raw = JSON.stringify({ content: "x".repeat(20_000) });
    const context = { sessionDbId: 0, field: "outcome" };
    try {
      // Wired the way OpenAICompatibleProvider wires it: the deadline is forwarded.
      const condensed = await optimizeField(
        raw,
        (text, budget, signal, deadlineMs) => (provider as any).compressField(text, budget, config, signal, deadlineMs),
        context,
        undefined,
        3000,
      );
      expect(String(condensed)).toContain("condensed by the model");

      const withoutForwardedDeadline = await optimizeField(
        raw,
        (text, budget, signal) => (provider as any).compressField(text, budget, config, signal),
        context,
        undefined,
        3000,
      );
      expect(withoutForwardedDeadline).toBe(raw);
    } finally {
      if (originalLlmTimeout === undefined) delete process.env.CLAUDE_MEM_LLM_TIMEOUT_MS;
      else process.env.CLAUDE_MEM_LLM_TIMEOUT_MS = originalLlmTimeout;
      resetStreamingEndpointMemoryForTests();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10_000);
});

describe("field-optimizer.test.ts", () => {
  const CTX = { sessionDbId: 1, field: "outcome", toolName: "Read" };

  const MAX = 200;

  /** A payload comfortably over `MAX` once stringified. */

  const oversized = { body: "x".repeat(MAX * 3) };

  /** A complete reply: the model stopped on its own. */

  const ok = (text: string) => ({ text, truncated: false });

  describe("oversized observation fields are condensed, not cut (#3800)", () => {
    it("leaves a field that already fits untouched, and never calls the model", async () => {
      let calls = 0;
      const compress: FieldCompressor = async () => {
        calls++;
        return ok("nope");
      };

      const value = { small: "fits" };
      expect(await optimizeField(value, compress, CTX, MAX)).toBe(value);
      expect(calls).toBe(0);
    });

    it("replaces an oversized field with a condensed summary of the whole field", async () => {
      const compress: FieldCompressor = async () => ok("the file defines 3 helpers and exits 0");

      const out = (await optimizeField(oversized, compress, CTX, MAX)) as string;

      expect(out).toContain("the file defines 3 helpers and exits 0");
      // Marked condensed rather than elided: it summarises everything, so the
      // observer must not treat it as a fragment with a hole in it.
      expect(out).toContain("<condensed");
      expect(out).not.toContain("<elided");
      expect(out.length).toBeLessThanOrEqual(MAX);
    });

    it("asks for a budget under the cap so a slightly-long reply still fits", async () => {
      let asked = -1;
      const compress: FieldCompressor = async (_t, budget) => {
        asked = budget;
        return ok("ok");
      };

      await optimizeField(oversized, compress, CTX, MAX);
      expect(asked).toBeLessThan(MAX);
      expect(asked).toBeGreaterThan(0);
    });

    it("falls back when the model throws, rather than losing the observation", async () => {
      const compress: FieldCompressor = async () => {
        throw new Error("gateway down");
      };
      expect(await optimizeField(oversized, compress, CTX, MAX)).toBe(oversized);
    });

    it("gives up on a compressor that outlasts the supplied deadline, then truncation applies", async () => {
      // A compressor slower than the deadline: the pass aborts and returns the
      // original so the caller's truncation still runs (#4134). Resolving on a
      // real backend that needs more than the deadline is exactly this case.
      const compress: FieldCompressor = (_t, _b, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(null), { once: true });
        });

      const out = await optimizeField(oversized, compress, CTX, MAX, 20);
      expect(out).toBe(oversized);
    });

    it("resolves a lazy deadline only when a field is actually oversized", async () => {
      // The providers pass resolveFieldOptimizeTimeoutMs (which reads settings.json
      // from disk); it must stay unread on the common turn where everything fits.
      let resolved = 0;
      const timeout = () => {
        resolved++;
        return 10_000;
      };
      const compress: FieldCompressor = async () => ok("condensed");

      expect(await optimizeField({ small: "fits" }, compress, CTX, MAX, timeout)).toEqual({ small: "fits" });
      expect(resolved).toBe(0);

      await optimizeField(oversized, compress, CTX, MAX, timeout);
      expect(resolved).toBe(1);
    });

    it("tries once per field — a failure never becomes a retry ladder", async () => {
      let calls = 0;
      const compress: FieldCompressor = async () => {
        calls++;
        return null;
      };

      await optimizeField(oversized, compress, CTX, MAX);
      expect(calls).toBe(1);
    });

    it("condenses both payload fields independently", async () => {
      const compress: FieldCompressor = async (text) =>
        ok(text.includes("IN") ? "condensed input" : "condensed output");

      const out = await optimizeObservationFields(
        { toolInput: { body: "IN".repeat(MAX * 2) }, toolOutput: oversized },
        compress,
        { sessionDbId: 1, toolName: "Bash" },
        MAX,
      );

      expect(String(out.toolInput)).toContain("condensed input");
      expect(String(out.toolOutput)).toContain("condensed output");
    });

    it("only condenses the field that is actually oversized", async () => {
      const compress: FieldCompressor = async () => ok("condensed");
      const small = { ok: 1 };

      const out = await optimizeObservationFields(
        { toolInput: small, toolOutput: oversized },
        compress,
        { sessionDbId: 1 },
        MAX,
      );

      expect(out.toolInput).toBe(small);
      expect(String(out.toolOutput)).toContain("condensed");
    });

    it("tells the model to keep the signal and return the payload only", () => {
      const prompt = buildFieldCompressionPrompt("some payload", 500);
      expect(prompt).toContain("500");
      expect(prompt).toContain("some payload");
      expect(prompt).toContain("file paths");
      expect(prompt).toContain("no code");
    });
  });

  describe("a condense reply cut at the output-token limit is not a condensed field", () => {
    it("falls back to truncation when the reply was cut off, even though it fits", async () => {
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        // Short enough to pass the size check: only the truncation flag can stop it.
        const compress: FieldCompressor = async () => ({
          text: "the first half of a summ",
          truncated: true,
        });
        expect(await optimizeField(oversized, compress, CTX, MAX)).toBe(oversized);

        const [, message, data] = warn.mock.calls[0] as [string, string, Record<string, unknown>];
        expect(message).toBe("Oversized field compression unusable; falling back to truncation");
        expect(data.reason).toBe("cut-at-max-tokens");
        expect(data.returnedChars).toBe("the first half of a summ".length);
      } finally {
        warn.mockRestore();
      }
    });

    it("keeps the empty-or-timeout reason for a null reply", async () => {
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        expect(await optimizeField(oversized, async () => null, CTX, MAX)).toBe(oversized);
        expect((warn.mock.calls[0][2] as Record<string, unknown>).reason).toBe("empty-or-timeout");
      } finally {
        warn.mockRestore();
      }
    });

    it("never asks for more characters than max_tokens can carry", () => {
      const cap = Math.floor(3200 * CHARS_PER_TOKEN_ESTIMATE * FIELD_OPTIMIZE_OUTPUT_SAFETY);
      // A 32k window: the field cap alone would ask for 10 485 chars.
      expect(fieldCompressionBudget(13_107, 3200)).toBe(cap);
      expect(cap).toBeLessThan(Math.floor(13_107 * 0.8));
      // A roomy max_tokens leaves the field-cap budget alone.
      expect(fieldCompressionBudget(13_107, 1_000_000)).toBe(Math.floor(13_107 * 0.8));
    });

    it("keeps the field-cap budget when max_tokens is unknown", () => {
      expect(fieldCompressionBudget(13_107)).toBe(Math.floor(13_107 * 0.8));
      expect(fieldCompressionBudget(13_107, undefined)).toBe(fieldCompressionBudget(13_107));
    });

    it("asks the compressor for the max_tokens-bounded budget, resolving it only when oversized", async () => {
      let asked = -1;
      let resolved = 0;
      const compress: FieldCompressor = async (_t, budget) => {
        asked = budget;
        return ok("ok");
      };
      const maxOutputTokens = () => {
        resolved++;
        return 10;
      };

      await optimizeField({ small: "fits" }, compress, CTX, MAX, 10_000, undefined, maxOutputTokens);
      expect(resolved).toBe(0);

      await optimizeField(oversized, compress, CTX, MAX, 10_000, undefined, maxOutputTokens);
      expect(resolved).toBe(1);
      expect(asked).toBe(fieldCompressionBudget(MAX, 10));
      expect(asked).toBeLessThan(Math.floor(MAX * 0.8));
    });

    it("forwards the max_tokens bound through optimizeObservationFields", async () => {
      const asked: number[] = [];
      const compress: FieldCompressor = async (_t, budget) => {
        asked.push(budget);
        return ok("ok");
      };

      await optimizeObservationFields(
        { toolInput: oversized, toolOutput: oversized },
        compress,
        { sessionDbId: 1 },
        MAX,
        10_000,
        undefined,
        () => 10,
      );
      expect(asked).toEqual([fieldCompressionBudget(MAX, 10), fieldCompressionBudget(MAX, 10)]);
    });
  });

  describe("a field too large for the observer model's condense prompt skips the model call", () => {
    // ~70k chars: over what a 32k-token window can take in one condense prompt,
    // well within what a 1M-token window can.
    const huge = { body: "x".repeat(70_000) };
    const prose = (chars: number) =>
      "the quick brown fox jumps over the lazy dog ".repeat(Math.ceil(chars / 44)).slice(0, chars);

    it("falls through to truncation without calling the model, and warns once with the token sizes", async () => {
      let calls = 0;
      const compress: FieldCompressor = async () => {
        calls++;
        return ok("condensed");
      };
      const warn = spyOn(logger, "warn");
      try {
        expect(await optimizeField(huge, compress, CTX, MAX, FIELD_OPTIMIZE_TIMEOUT_MS, 32_768)).toBe(huge);
        expect(calls).toBe(0);
        expect(warn).toHaveBeenCalledTimes(1);
        const fields = warn.mock.calls[0][2] as Record<string, unknown>;
        expect(fields.estimatedTokens).toBe(estimateCondenseTokens(JSON.stringify(huge, null, 2)));
        expect(fields.maxTokens).toBe(condenseInputMaxTokens(32_768));
      } finally {
        warn.mockRestore();
      }
    });

    it("condenses the same field when the observer window can take it", async () => {
      let calls = 0;
      const compress: FieldCompressor = async () => {
        calls++;
        return ok("condensed");
      };

      const out = (await optimizeField(huge, compress, CTX, MAX, FIELD_OPTIMIZE_TIMEOUT_MS, 1_000_000)) as string;
      expect(calls).toBe(1);
      expect(out).toContain("condensed");
    });

    it("judges a 1M-token window by tokens: dense 1.5M chars is not sent, prose 1.5M chars is", async () => {
      // greptile's case: a dense payload under the 2M-char ceiling became a
      // 1.02M-token request the model rejected.
      let calls = 0;
      const compress: FieldCompressor = async () => {
        calls++;
        return ok("condensed");
      };
      const dense = { body: "eyJhIjoxfQ".repeat(150_000) };

      expect(await optimizeField(dense, compress, CTX, MAX, FIELD_OPTIMIZE_TIMEOUT_MS, 1_000_000)).toBe(dense);
      expect(calls).toBe(0);

      const out = await optimizeField(
        { body: prose(1_500_000) },
        compress,
        CTX,
        MAX,
        FIELD_OPTIMIZE_TIMEOUT_MS,
        1_000_000,
      );
      expect(calls).toBe(1);
      expect(String(out)).toContain("condensed");
    });

    it("passes the observer window through optimizeObservationFields", async () => {
      let calls = 0;
      const compress: FieldCompressor = async () => {
        calls++;
        return ok("condensed");
      };
      const fields = { toolInput: { small: 1 }, toolOutput: huge };

      await optimizeObservationFields(fields, compress, { sessionDbId: 1 }, MAX, FIELD_OPTIMIZE_TIMEOUT_MS, 32_768);
      expect(calls).toBe(0);
      await optimizeObservationFields(fields, compress, { sessionDbId: 1 }, MAX, FIELD_OPTIMIZE_TIMEOUT_MS, 1_000_000);
      expect(calls).toBe(1);
    });

    it("defaults to the fallback window when no window is known", async () => {
      let calls = 0;
      const compress: FieldCompressor = async () => {
        calls++;
        return ok("condensed");
      };
      const maxTokens = condenseInputMaxTokens(FALLBACK_CONTEXT_WINDOW_TOKENS);
      const over = { body: prose(maxTokens * 4 + 4_000) };

      expect(await optimizeField(over, compress, CTX, MAX)).toBe(over);
      expect(calls).toBe(0);
      await optimizeField(huge, compress, CTX, MAX);
      expect(calls).toBe(1);
    });
  });

  // #5450: a condensed reply that still misses the cap is kept, not thrown

  // away. What the observer reads is the field after the prompt builder

  // encodes it, so these go through buildObservationPromptParts the way both

  // providers do (JSON.stringify of the optimized value, then the field cap).

  describe("an over-budget condense reply is clamped once, and marked as clamped (#5450)", () => {
    /** The truncation marker truncateObservationField adds when a field is cut. */
    const PROMPT_CUT_MARKER = /<elided chars="\d+" original_size_chars="\d+" reason="oversize" \/>/;

    function asPromptOutcome(optimized: unknown): string {
      return buildObservationPromptParts(
        {
          id: 0,
          tool_name: "Read",
          tool_input: JSON.stringify({ small: 1 }),
          tool_output: JSON.stringify(optimized),
          created_at_epoch: 0,
        },
        MAX,
      ).outcome;
    }

    it("keeps the head and tail of the reply, marks the cut, and is not cut again by the prompt", async () => {
      const reply = "HEAD-" + "y".repeat(MAX * 2) + "-TAIL";
      const out = (await optimizeField(oversized, async () => ok(reply), CTX, MAX)) as string;

      expect(out).toContain("<condensed");
      expect(out).toContain("HEAD-");
      expect(out).toContain("-TAIL");
      expect(out).toMatch(/<elided chars="\d+" reason="condense-over-budget" \/>/);
      expect(JSON.stringify(out).length).toBeLessThanOrEqual(MAX);

      const outcome = asPromptOutcome(out);
      expect(outcome).not.toMatch(PROMPT_CUT_MARKER);
      expect(outcome).toBe(JSON.stringify(out));
    });

    it("counts JSON escapes, so a reply full of quotes and newlines still fits once encoded", async () => {
      const reply = Array.from({ length: MAX }, (_, i) => `"q${i}"\n`).join("");
      const out = (await optimizeField(oversized, async () => ok(reply), CTX, MAX)) as string;

      expect(JSON.stringify(out).length).toBeLessThanOrEqual(MAX);
      expect(asPromptOutcome(out)).not.toMatch(PROMPT_CUT_MARKER);
    });

    it("clamps a reply that fits as raw text but not once wrapped and encoded, instead of letting the prompt cut it", async () => {
      const reply = "line\n".repeat(Math.floor((MAX - 10) / 5));
      expect(reply.trim().length).toBeLessThanOrEqual(MAX);
      const out = (await optimizeField(oversized, async () => ok(reply), CTX, MAX)) as string;

      expect(out).toContain("<condensed");
      expect(out).toContain('reason="condense-over-budget"');
      expect(JSON.stringify(out).length).toBeLessThanOrEqual(MAX);
      expect(asPromptOutcome(out)).not.toMatch(PROMPT_CUT_MARKER);
    });

    it("leaves a reply that fits once encoded whole, with no clamp marker", async () => {
      const out = (await optimizeField(oversized, async () => ok("short summary"), CTX, MAX)) as string;

      expect(out).not.toContain("<elided");
      expect(asPromptOutcome(out)).toBe(JSON.stringify(out));
    });

    it("never splits a surrogate pair at the cut", async () => {
      const reply = "\u{1F600}".repeat(MAX);
      const out = (await optimizeField(oversized, async () => ok(reply), CTX, MAX)) as string;
      const body = out.replace(/^<condensed[^>]*>\n/, "").replace(/\n<\/condensed>$/, "");

      expect(body).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    });

    it("falls back to prompt truncation when the cap cannot hold the wrapper and marker at all", async () => {
      const tiny = 40;
      const field = { body: "x".repeat(tiny * 3) };
      expect(await optimizeField(field, async () => ok("y".repeat(tiny * 2)), CTX, tiny)).toBe(field);
    });
  });

  // The session abort must cancel both live compression requests at once, so

  // the pair stays concurrent; neither compression may cancel the other's SDK

  // child (the standalone spawn factory does not replace its siblings), which

  // field-session-abort.test.ts pins end to end against a live endpoint.

  describe("the two field compressions run concurrently and both complete", () => {
    it("keeps both compressions in flight and both fields condensed", async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const compress: FieldCompressor = async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight--;
        return ok("condensed");
      };

      const out = await optimizeObservationFields(
        { toolInput: oversized, toolOutput: oversized },
        compress,
        { sessionDbId: 1, toolName: "Read" },
        MAX,
      );
      expect(maxInFlight).toBe(2);
      expect(out.toolInput).toContain("<condensed");
      expect(out.toolOutput).toContain("<condensed");
    });
  });
});

describe("generator-exit-claim-release.test.ts", () => {
  let spies: Array<ReturnType<typeof spyOn>>;

  let warnSpy: ReturnType<typeof spyOn>;

  function makeManager(): SessionManager {
    const dbManager = {
      getSessionById: (sessionDbId: number) => ({
        content_session_id: `content-${sessionDbId}`,
        memory_session_id: null,
        project: "test-project",
        platform_source: "claude",
        user_prompt: "test prompt",
      }),
      getSessionStore: () => ({
        getPromptNumberFromUserPrompts: () => 1,
        getLatestPromptTextFromUserPrompts: () => null,
      }),
    } as unknown as DatabaseManager;
    return new SessionManager(dbManager);
  }

  async function enqueueAndClaim(manager: SessionManager, sessionDbId: number): Promise<void> {
    await manager.queueObservation(sessionDbId, {
      tool_name: "Read",
      tool_input: { content: "synthetic private input" },
      tool_response: { content: "synthetic private response" },
      prompt_number: 1,
      toolUseId: "tool-a",
    });
    await manager.queueObservation(sessionDbId, {
      tool_name: "Read",
      tool_input: { content: "synthetic private input" },
      tool_response: { content: "synthetic private response" },
      prompt_number: 1,
      toolUseId: "tool-b",
    });
  }

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    spies = [
      warnSpy,
      spyOn(getSupervisor().getRegistry(), "reapSession").mockResolvedValue(0),
      spyOn(processRegistry, "getSdkProcessForSession").mockReturnValue(undefined),
      spyOn(processRegistry, "ensureSdkProcessExit").mockResolvedValue(undefined),
      spyOn(logger, "debug").mockImplementation(() => {}),
      spyOn(logger, "info").mockImplementation(() => {}),
      spyOn(logger, "error").mockImplementation(() => {}),
    ];
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });

  describe("GeneratorExitHandler releases orphaned claims on a preserved pause", () => {
    it("a transport pause releases the dead run’s claims and keeps the live buffer", async () => {
      const manager = makeManager();
      await enqueueAndClaim(manager, 41);
      const iterator = manager.getMessageIterator(41);
      await iterator.next(); // the dead run claimed both-yielded work below
      const session = manager.getSession(41)!;
      session.abortReason = "transport:transient";

      await handleGeneratorExit(session, "transport:transient", {
        sessionManager: manager,
        // Fake the completion path so the pause path (not finalize) is exercised.
        finalizeSession: async () => {},
      } as never);

      expect(session.pausedReason).toBe("transport");
      // The dead run's claims are released — a later generator starts from pending.
      expect(session.claimedMessageIds).toEqual([]);
      const lists = (
        manager.getMessageBuffer() as unknown as {
          buffers: Map<number, Array<{ claimed: boolean }>>;
        }
      ).buffers.get(41)!;
      expect(lists.some((m) => m.claimed)).toBe(false);
      // No work was discarded: the live buffer keeps everything it had.
      expect(manager.getMessageBuffer().getPendingCount(41)).toBe(2);

      await iterator.return(undefined);
    });

    it("a preserved pause also releases claims without a transport backoff", async () => {
      const manager = makeManager();
      await enqueueAndClaim(manager, 42);
      const iterator = manager.getMessageIterator(42);
      await iterator.next();
      const session = manager.getSession(42)!;
      session.abortReason = "output_retry:prose";

      await handleGeneratorExit(session, "output_retry:prose", {
        sessionManager: manager,
        finalizeSession: async () => {},
      } as never);

      expect(
        (
          manager.getMessageBuffer() as unknown as {
            buffers: Map<number, Array<{ claimed: boolean }>>;
          }
        ).buffers
          .get(42)!
          .some((m) => m.claimed),
      ).toBe(false);
      expect(manager.getMessageBuffer().getPendingCount(42)).toBe(2);

      await iterator.return(undefined);
    });

    it("released work expires by its original buffered age, and cannot be re-enqueued for a replay", async () => {
      // The release must leave dedup intact: an expired, released fragment must
      // not re-enter the buffer under its old toolUseId and cause later
      // inference spend.
      const manager = makeManager();
      await manager.queueObservation(60, {
        tool_name: "Read",
        tool_input: { content: "synthetic private input" },
        tool_response: { content: "synthetic private response" },
        prompt_number: 1,
        toolUseId: "tool-expire",
      });
      const list = (
        manager.getMessageBuffer() as unknown as {
          buffers: Map<number, Array<{ claimed: boolean; bufferedAt: number }>>;
        }
      ).buffers.get(60)!;
      // While claimed, the item is exempt from expiry (a live send owns it).
      list[0].claimed = true;
      list[0].bufferedAt = Date.now() - 6 * 60 * 1000; // past the 5-minute window
      expect(manager.getMessageBuffer().getPendingCount(60)).toBe(1);

      // Release through the real pause path (the contract's claim-release site).
      const session = manager.getSession(60)!;
      await handleGeneratorExit(session, "transport:transient", {
        sessionManager: manager,
        finalizeSession: async () => {},
      } as never);
      // The release does not reset the age: the stored fragment expires now.
      expect(manager.getMessageBuffer().getPendingCount(60)).toBe(0);
      // The dedup set survives the release, so the same input cannot enqueue
      // again for a replay: the buffer rejects it outright.
      const reenqueued = manager.getMessageBuffer().enqueue(60, {
        type: "observation" as const,
        tool_name: "Read",
        tool_input: { content: "synthetic private input" },
        tool_response: { content: "synthetic private response" },
        prompt_number: 1,
        toolUseId: "tool-expire",
      });
      expect(reenqueued).toBe(0);
      expect(manager.getMessageBuffer().getPendingCount(60)).toBe(0);
    });
  });
});

describe("generator-exit-preserves-work.test.ts", () => {
  /**
   * #3752, second half.
   *
   * Resetting the claimed batch back to pending only survives if the generator
   * exit that follows does NOT finalize the session — finalizeSession removes it
   * and the preservation is undone. `quota` and `auth` were already on that list;
   * `transport` had to join them, and nothing else in the codebase would have
   * caught its absence.
   */

  function buildSession(abortReason: string): ActiveSession {
    return {
      sessionDbId: 7,
      abortReason,
      abortController: new AbortController(),
      generatorPromise: Promise.resolve(),
      currentProvider: "claude",
    } as unknown as ActiveSession;
  }

  function buildDeps() {
    const finalizeSession = mock(() => Promise.resolve());
    const removeSessionImmediate = mock(() => {});
    const sessionManager = {
      getMessageBuffer: () => ({ getPendingCount: () => 3 }),
      clearPendingForSession: mock(async () => 3),
      discardBufferedWork: mock(() => 3),
      removeSessionImmediate,
    } as unknown as SessionManager;
    const completionHandler = {
      finalizeSession,
    } as unknown as SessionCompletionHandler;
    return {
      deps: { sessionManager, completionHandler },
      finalizeSession,
      removeSessionImmediate,
    };
  }

  describe("handleGeneratorExit — reasons that preserve claimed work", () => {
    for (const reason of ["transport:observer_text", "overflow:observer_text", "rate_limit:rate_limit"]) {
      it(`leaves the session alive for ${reason}`, async () => {
        const { deps, finalizeSession, removeSessionImmediate } = buildDeps();
        const session = buildSession(reason);

        await handleGeneratorExit(session, reason, deps);

        expect(finalizeSession).not.toHaveBeenCalled();
        expect(removeSessionImmediate).not.toHaveBeenCalled();
        expect(session.pausedReason).toBe(reason.split(":")[0]);
      });
    }
  });
});

describe("hook-spool-drain.test.ts", () => {
  let spoolDir: string;

  let dataDir: ReturnType<typeof useTempHookSpoolDataDir>;

  let store: SessionStore;

  let loggerSpies: Array<ReturnType<typeof spyOn>> = [];

  let sessionManager: {
    queueObservation: ReturnType<typeof mock>;
    queueSummarize: ReturnType<typeof mock>;
    requestSessionWrapup: ReturnType<typeof mock>;
    getSession: () => undefined;
  };

  let eventBroadcaster: {
    broadcastObservationQueued: ReturnType<typeof mock>;
    broadcastSummarizeQueued: ReturnType<typeof mock>;
  };

  let ensureGeneratorRunning: ReturnType<typeof mock>;

  function spoolFiles(spool: HookSpool): string[] {
    return readdirSync(spool.directory).filter((name) => name.endsWith(".json"));
  }

  beforeEach(() => {
    loggerSpies = [
      spyOn(logger, "debug").mockImplementation(() => {}),
      spyOn(logger, "info").mockImplementation(() => {}),
      spyOn(logger, "warn").mockImplementation(() => {}),
      spyOn(logger, "error").mockImplementation(() => {}),
    ];
    spoolDir = mkdtempSync(join(tmpdir(), "claude-mem-hook-spool-drain-"));
    // The deliverables bucket the worker checks copies against lives under the data dir.
    dataDir = useTempHookSpoolDataDir();
    store = new SessionStore(new Database(":memory:"));
    sessionManager = {
      queueObservation: mock(async () => {}),
      queueSummarize: mock(async () => {}),
      requestSessionWrapup: mock(async () => {}),
      getSession: () => undefined,
    };
    eventBroadcaster = {
      broadcastObservationQueued: mock(() => {}),
      broadcastSummarizeQueued: mock(() => {}),
    };
    ensureGeneratorRunning = mock(async () => {});
    setIngestContext({
      sessionManager: sessionManager as any,
      dbManager: { getSessionStore: () => store } as any,
      eventBroadcaster: eventBroadcaster as any,
      ensureGeneratorRunning,
    });
  });

  afterEach(() => {
    loggerSpies.forEach((spy) => spy.mockRestore());
    store.close();
    dataDir.restore();
    rmSync(spoolDir, { recursive: true, force: true });
  });

  describe("drainHookSpool", () => {
    it("retires delayed metadata entries after explicit session deletion", async () => {
      const spool = new HookSpool(join(spoolDir, "spool"));
      const sessionDbId = store.createSDKSession("deleted-session", "project", "", undefined, "claude");
      store.markSessionDeleted("claude", "deleted-session");
      store.db.prepare("DELETE FROM sdk_sessions WHERE id = ?").run(sessionDbId);
      spool.enqueue("advisor_calls", {
        contentSessionId: "deleted-session",
        platformSource: "claude",
        cwd: "/repo",
        calls: [
          {
            toolUseId: "srvtoolu_deleted_1",
            advice: "old advice",
            occurredAtEpoch: 1,
          },
        ],
      });
      spool.enqueue("session_end", {
        contentSessionId: "deleted-session",
        platformSource: "claude",
      });
      const bucketDir = resolveDeliverableBucketDir("repo");
      mkdirSync(bucketDir, { recursive: true });
      const bucketPath = join(bucketDir, "old-abcdef12.html");
      writeFileSync(bucketPath, "<h1>old</h1>");
      spool.enqueue("deliverables", {
        contentSessionId: "deleted-session",
        platformSource: "claude",
        cwd: "/repo",
        project: "repo",
        files: [
          {
            sourcePath: "/repo/old.html",
            bucketPath,
            title: "old.html",
            kind: "page",
            bytes: 12,
            sha256: "a".repeat(64),
            declared: false,
            occurredAtEpoch: 1,
          },
        ],
        errors: [],
      });

      expect(await drainHookSpool(spool)).toEqual({
        drained: 3,
        retained: 0,
        quarantined: 0,
        expired: 0,
      });
      expect(store.findSessionDbIdByContentSessionId("deleted-session", "claude")).toBeNull();
      expect(sessionManager.requestSessionWrapup).not.toHaveBeenCalled();
      expect(store.getAdvisorCalls(0, 10).items).toEqual([]);
      expect(store.getDeliverable(1)).toBeNull();
    });

    it("discards legacy inference while still delivering metadata", async () => {
      const spool = new HookSpool(join(spoolDir, "spool"));
      const spies = {
        observation: spyOn(ingestShared, "ingestObservation"),
        summarize: spyOn(ingestShared, "ingestSummarize"),
        sessionEnd: spyOn(ingestShared, "ingestSessionEnd"),
        advisor: spyOn(ingestShared, "ingestAdvisorCalls"),
        deliverables: spyOn(ingestShared, "ingestDeliverables"),
      };

      spool.enqueue("observation", {
        contentSessionId: "session-a",
        platformSource: "claude",
        toolName: "Bash",
        toolInput: { command: "ls" },
        toolResponse: { stdout: "x" },
        cwd: "/repo",
        toolUseId: "toolu_drain_1",
      });
      spool.enqueue("file_edit", {
        contentSessionId: "session-a",
        platformSource: "claude",
        toolName: "write_file",
        toolInput: { filePath: "/repo/a.ts", edits: [] },
        toolResponse: { success: true },
        cwd: "/repo",
      });
      spool.enqueue("advisor_calls", {
        contentSessionId: "session-a",
        platformSource: "claude",
        cwd: "/repo",
        calls: [
          {
            toolUseId: "srvtoolu_1",
            advice: "Look at the retry budget.",
            occurredAtEpoch: 1,
          },
        ],
      });
      // One copy the hook made on this disk, and one a hook on another host would name: only the first becomes a row.
      const bucketDir = resolveDeliverableBucketDir("repo");
      mkdirSync(bucketDir, { recursive: true });
      const bucketPath = join(bucketDir, "report-abcdef12.html");
      writeFileSync(bucketPath, "<h1>report</h1>");
      spool.enqueue("deliverables", {
        contentSessionId: "session-a",
        platformSource: "claude",
        cwd: "/repo",
        project: "repo",
        files: [
          {
            sourcePath: "/repo/.scratch/report.html",
            bucketPath,
            title: "report.html",
            kind: "page",
            bytes: 15,
            sha256: "a".repeat(64),
            declared: false,
            occurredAtEpoch: 1,
          },
          {
            sourcePath: "/elsewhere/.scratch/deck.pdf",
            bucketPath: "/elsewhere/.claude-mem/deliverables/repo/deck-01234567.pdf",
            title: "deck.pdf",
            kind: "document",
            bytes: 9,
            sha256: "b".repeat(64),
            declared: true,
            occurredAtEpoch: 1,
          },
        ],
        errors: [{ sourcePath: "/repo/.scratch/huge.mov", error: "over the limit" }],
      });
      spool.enqueue("summarize", {
        contentSessionId: "session-a",
        platformSource: "claude",
        lastAssistantMessage: "done <private>x</private>",
      });
      spool.enqueue("session_end", {
        contentSessionId: "session-a",
        platformSource: "claude",
      });

      const sessionDbId = store.createSDKSession("session-a", "repo", "prompt", undefined, "claude");
      const result = await drainHookSpool(spool);

      expect(result).toEqual({
        drained: 6,
        retained: 0,
        quarantined: 0,
        expired: 0,
      });
      expect(spoolFiles(spool)).toEqual([]);

      expect(spies.observation).not.toHaveBeenCalled();
      expect(spies.summarize).not.toHaveBeenCalled();
      expect(spies.sessionEnd).toHaveBeenCalledTimes(1);
      expect(spies.advisor).toHaveBeenCalledTimes(1);
      expect(spies.deliverables).toHaveBeenCalledTimes(1);

      // Observable effects of the real ingest functions, in spool order.
      expect(sessionManager.queueObservation).not.toHaveBeenCalled();
      expect(sessionDbId).not.toBeNull();
      expect(sessionManager.queueSummarize).not.toHaveBeenCalled();
      expect(sessionManager.requestSessionWrapup).toHaveBeenCalledWith(sessionDbId);
      expect(store.getAdvisorCalls(0, 10).items.map((call) => call.tool_use_id)).toEqual(["srvtoolu_1"]);
      expect(store.getDeliverable(1)).toMatchObject({
        project: "repo",
        content_session_id: "session-a",
        bucket_path: bucketPath,
        kind: "page",
      });
      expect(store.getDeliverable(2)).toBeNull();
      expect(ensureGeneratorRunning).not.toHaveBeenCalled();

      Object.values(spies).forEach((spy) => spy.mockRestore());
    });

    it("never replays legacy inference even if ingest fails or a worker restarts", async () => {
      const spool = new HookSpool(join(spoolDir, "spool"));
      for (const age of [0, 3 * 24 * 60 * 60_000]) {
        spool.enqueue(
          "observation",
          {
            contentSessionId: `old-${age}`,
            platformSource: "claude",
            toolName: "Read",
            toolUseId: `old-${age}`,
            cwd: "/repo",
          },
          Date.now() - age,
        );
        spool.enqueue(
          "summarize",
          {
            contentSessionId: `old-${age}`,
            platformSource: "claude",
            lastAssistantMessage: "old summary",
          },
          Date.now() - age,
        );
      }
      const ingest = spyOn(ingestShared, "ingestObservation").mockRejectedValue(new Error("provider unavailable"));
      try {
        expect((await drainHookSpool(spool)).drained).toBe(4);
        expect((await drainHookSpool(new HookSpool(spool.directory))).drained).toBe(0);
        expect(ingest).not.toHaveBeenCalled();
        expect(ensureGeneratorRunning).not.toHaveBeenCalled();
      } finally {
        ingest.mockRestore();
      }
    });

    it("retains a session-end metadata event through the init race", async () => {
      const spool = new HookSpool(join(spoolDir, "spool"));
      spool.enqueue("session_end", {
        contentSessionId: "late-init",
        platformSource: "claude",
      });
      expect((await drainHookSpool(spool)).retained).toBe(1);
      store.createSDKSession("late-init", "project", "prompt", undefined, "claude");
      expect((await drainHookSpool(spool)).drained).toBe(1);
      expect(sessionManager.requestSessionWrapup).toHaveBeenCalledTimes(1);
    });

    it("expires unknown session-end metadata after the init grace period", async () => {
      const spool = new HookSpool(join(spoolDir, "spool"));
      spool.enqueue(
        "session_end",
        { contentSessionId: "unknown", platformSource: "claude" },
        Date.now() - HOOK_SPOOL_SESSION_END_UNKNOWN_GRACE_MS - 1,
      );
      expect((await drainHookSpool(spool)).expired).toBe(1);
      expect(sessionManager.requestSessionWrapup).not.toHaveBeenCalled();
    });

    it("prunes old receipts without calling inference", async () => {
      store.markHookSpoolEntryConsumed("old", Date.now() - 8 * 24 * 60 * 60_000);
      await drainHookSpool(new HookSpool(join(spoolDir, "spool")));
      expect(store.isHookSpoolEntryConsumed("old")).toBe(false);
      expect(ensureGeneratorRunning).not.toHaveBeenCalled();
    });
  });

  describe("HookSpoolDrainer", () => {
    it("never runs two drains at once and coalesces requests made during a drain into one more pass", async () => {
      let active = 0;
      let maxActive = 0;
      let passes = 0;
      const releases: Array<() => void> = [];
      const drain = async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        passes++;
        await new Promise<void>((resolve) => releases.push(resolve));
        active--;
      };
      const drainer = new HookSpoolDrainer(new HookSpool(join(spoolDir, "spool")), drain);

      const first = drainer.requestDrain();
      drainer.requestDrain();
      drainer.requestDrain();
      drainer.requestDrain();

      releases.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 0));
      releases.shift()!();
      await first;

      expect(maxActive).toBe(1);
      expect(passes).toBe(2);
    });

    it("drains when a hook writes a new spool file (fs.watch)", async () => {
      const spool = new HookSpool(join(spoolDir, "spool"));
      let passes = 0;
      const drainer = new HookSpoolDrainer(spool, async () => {
        passes++;
      });
      drainer.start();
      try {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const passesAfterStart = passes;
        spool.enqueue("session_end", {
          contentSessionId: "watched",
          platformSource: "claude",
        });
        const deadline = Date.now() + 2_000;
        while (passes === passesAfterStart && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(passes).toBeGreaterThan(passesAfterStart);
      } finally {
        drainer.stop();
      }
    });
  });
});

describe("hook-spool-timestamps.test.ts", () => {
  it("retains capture timestamps on fresh live handoffs and their stored results", async () => {
    await runOwnedFixture("tests/fixtures/worker/hook-spool-timestamps.ts", {
      prefix: "hook-spool-timestamps-",
      env: (dataDir) => ({ CLAUDE_CONFIG_DIR: join(dataDir, "claude") }),
    });
  }, 10000);
});

describe("ingest-missing-cwd-project.test.ts", () => {
  // Issue #4772: when a hook payload arrives without a cwd, the observation and

  // advisor-call ingest paths must register the session's project as 'unknown' —

  // the same fallback session init uses — instead of the empty string. Empty

  // project rows make cloud sync quarantine every content line they produce

  // ('summary.project must be a non-empty string'), and a late real init can

  // only repair NULL/'' so the placeholder must stay repairable too.

  let store: SessionStore;

  let loggerSpies: Array<ReturnType<typeof spyOn>> = [];

  let sessionManager: {
    queueObservation: ReturnType<typeof mock>;
    queueSummarize: ReturnType<typeof mock>;
    requestSessionWrapup: ReturnType<typeof mock>;
    getSession: () => undefined;
  };

  let eventBroadcaster: {
    broadcastObservationQueued: ReturnType<typeof mock>;
    broadcastSummarizeQueued: ReturnType<typeof mock>;
  };

  let ensureGeneratorRunning: ReturnType<typeof mock>;

  let settingsSpies: Array<ReturnType<typeof spyOn>> = [];

  function projectOf(contentSessionId: string): string | null | undefined {
    const row = store.db
      .prepare("SELECT project FROM sdk_sessions WHERE content_session_id = ?")
      .get(contentSessionId) as { project: string | null } | undefined;
    return row?.project;
  }

  beforeEach(() => {
    // Hermetic settings (#4774 review): ingest reads the real user settings file
    // and applies CLAUDE_MEM_* env overrides, so a developer with
    // CLAUDE_MEM_SKIP_TOOLS=Bash, a matching CLAUDE_MEM_SKIP_BASH_PATTERNS entry,
    // or an excluded project would see these tests skip ingest and fail. Pin
    // loadFromFile to the built-in defaults — no env merge, no user file.
    settingsSpies = [
      spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => SettingsDefaultsManager.getAllDefaults()),
    ];
    loggerSpies = [
      spyOn(logger, "debug").mockImplementation(() => {}),
      spyOn(logger, "info").mockImplementation(() => {}),
      spyOn(logger, "warn").mockImplementation(() => {}),
      spyOn(logger, "error").mockImplementation(() => {}),
    ];
    store = new SessionStore(new Database(":memory:"));
    sessionManager = {
      queueObservation: mock(async () => {}),
      queueSummarize: mock(async () => {}),
      requestSessionWrapup: mock(async () => {}),
      getSession: () => undefined,
    };
    eventBroadcaster = {
      broadcastObservationQueued: mock(() => {}),
      broadcastSummarizeQueued: mock(() => {}),
    };
    ensureGeneratorRunning = mock(async () => {});
    setIngestContext({
      sessionManager: sessionManager as any,
      dbManager: { getSessionStore: () => store } as any,
      eventBroadcaster: eventBroadcaster as any,
      ensureGeneratorRunning,
    });
  });

  afterEach(() => {
    loggerSpies.forEach((spy) => spy.mockRestore());
    settingsSpies.forEach((spy) => spy.mockRestore());
    store.close();
  });

  describe("ingest without a cwd registers the project as unknown (#4772)", () => {
    it.each([
      ["obs-no-cwd", undefined, "toolu_obs_nocwd"],
      ["obs-blank-cwd", "   ", "toolu_obs_blank"],
    ])("observation ingest falls back to unknown for %s", async (contentSessionId, cwd, toolUseId) => {
      const result = await ingestObservation({
        contentSessionId,
        platformSource: "claude",
        toolName: "Bash",
        toolInput: { command: "ls" },
        toolResponse: { stdout: "x" },
        ...(cwd === undefined ? {} : { cwd }),
        toolUseId,
      });

      expect(result).toMatchObject({ ok: true });
      expect(projectOf(contentSessionId)).toBe("unknown");
    });

    it("advisor-call ingest falls back to unknown when the payload has no cwd", async () => {
      const result = await ingestAdvisorCalls({
        contentSessionId: "adv-no-cwd",
        platformSource: "claude",
        calls: [
          {
            toolUseId: "srvtoolu_adv_nocwd",
            advice: "Raise the retry budget.",
            occurredAtEpoch: 1,
          },
        ],
      });

      expect(result).toMatchObject({ status: "stored", stored: 1 });
      expect(projectOf("adv-no-cwd")).toBe("unknown");
    });

    it("a late init with a real project repairs an unknown-project session", async () => {
      await ingestObservation({
        contentSessionId: "late-init-repair",
        platformSource: "claude",
        toolName: "Bash",
        toolInput: { command: "ls" },
        toolResponse: { stdout: "x" },
        toolUseId: "toolu_repair",
      });
      expect(projectOf("late-init-repair")).toBe("unknown");

      // Session init arrives afterwards with the real project.
      store.createSDKSession("late-init-repair", "/real/project", "first prompt");

      expect(projectOf("late-init-repair")).toBe("/real/project");
    });

    it("a no-cwd ingest never overwrites a real project with unknown", async () => {
      store.createSDKSession("init-first", "/real/project", "first prompt");

      await ingestObservation({
        contentSessionId: "init-first",
        platformSource: "claude",
        toolName: "Bash",
        toolInput: { command: "ls" },
        toolResponse: { stdout: "x" },
        toolUseId: "toolu_init_first",
      });

      expect(projectOf("init-first")).toBe("/real/project");
    });

    it("a real project literally named unknown is never replaced by a later real project (#4774 review)", () => {
      // Path mode resolves a non-git checkout literally named `unknown` to the
      // project key 'unknown' — by project alone it is indistinguishable from the
      // no-cwd placeholder. The recorded launch cwd is what proves the row is a
      // real project, so the repair must leave it untouched.
      const sessionDbId = store.createSDKSession("real-unknown", "unknown", "first prompt");
      store.setSessionCwd(sessionDbId, "/work/unknown", "path");

      store.createSDKSession("real-unknown", "/other/project", "second prompt");

      expect(projectOf("real-unknown")).toBe("unknown");
    });

    it("a real project named unknown survives a later no-cwd observation ingest (#4774 review)", async () => {
      const sessionDbId = store.createSDKSession("real-unknown-obs", "unknown", "first prompt");
      store.setSessionCwd(sessionDbId, "/work/unknown", "path");

      await ingestObservation({
        contentSessionId: "real-unknown-obs",
        platformSource: "claude",
        toolName: "Bash",
        toolInput: { command: "ls" },
        toolResponse: { stdout: "x" },
        toolUseId: "toolu_real_unknown",
      });

      expect(projectOf("real-unknown-obs")).toBe("unknown");
    });
  });

  describe("observer capture hard disable (#4965)", () => {
    beforeEach(() => {
      settingsSpies[0].mockImplementation(() => ({
        ...SettingsDefaultsManager.getAllDefaults(),
        CLAUDE_MEM_OBSERVER_ENABLED: "false",
      }));
    });

    it("skips observation ingest before creating a session, queueing work, or starting a provider", async () => {
      const result = await ingestObservation({
        contentSessionId: "disabled-observation",
        platformSource: "claude",
        toolName: "Bash",
        toolInput: { command: "ls" },
        toolResponse: { stdout: "x" },
        toolUseId: "toolu_disabled",
      });

      expect(result).toEqual({
        ok: true,
        status: "skipped",
        reason: "observer_disabled",
      });
      expect(projectOf("disabled-observation")).toBeUndefined();
      expect(sessionManager.queueObservation).not.toHaveBeenCalled();
      expect(ensureGeneratorRunning).not.toHaveBeenCalled();
    });

    it("skips summaries before queueing work or starting a provider", async () => {
      store.createSDKSession("disabled-summary", "/project", "prompt", undefined, "claude");

      const result = await ingestSummarize({
        contentSessionId: "disabled-summary",
        platformSource: "claude",
        lastAssistantMessage: "answer",
      });

      expect(result).toEqual({ status: "skipped", reason: "observer_disabled" });
      expect(sessionManager.queueSummarize).not.toHaveBeenCalled();
      expect(ensureGeneratorRunning).not.toHaveBeenCalled();
    });
  });

  describe("missing-cwd log level depends on whether the session has a project", () => {
    function missingCwdCalls(spy: ReturnType<typeof spyOn>): unknown[][] {
      return spy.mock.calls.filter((call) => String(call[1]).includes("Missing cwd"));
    }

    it("a host with no checkout whose session init set the project logs at debug, not error", async () => {
      // ODS and other HTTP hosts have no checkout: init names the project and
      // every observation arrives without a cwd. That is expected, not a fault.
      store.createSDKSession("ods-no-checkout", "ods/abc123", "first prompt", undefined, "ods");

      const result = await ingestObservation({
        contentSessionId: "ods-no-checkout",
        platformSource: "ods",
        toolName: "ODSConversation",
        toolInput: { request: "x" },
        toolResponse: { answer: "y" },
      });

      expect(result).toMatchObject({ ok: true });
      expect(sessionManager.queueObservation).toHaveBeenCalledTimes(1);
      expect(missingCwdCalls(loggerSpies[3])).toHaveLength(0);
      expect(missingCwdCalls(loggerSpies[0])).toHaveLength(1);
      expect(projectOf("ods-no-checkout")).toBe("ods/abc123");
    });

    it("a missing cwd with no project from init still logs an error", async () => {
      const result = await ingestObservation({
        contentSessionId: "no-cwd-no-project",
        platformSource: "claude",
        toolName: "Bash",
        toolInput: { command: "ls" },
        toolResponse: { stdout: "x" },
      });

      expect(result).toMatchObject({ ok: true });
      expect(missingCwdCalls(loggerSpies[3])).toHaveLength(1);
    });
  });
});

describe("ingest-tool-uses-dual-write.test.ts", () => {
  /**
   * Phase 2 contract: one ingest choke point writes BOTH the durable `tool_uses`
   * backup row and the pending_messages → generator queue. Neither may be
   * traded for the other.
   */

  describe("ingestObservation dual-write to tool_uses", () => {
    let store: SessionStore | undefined;
    let queued: Array<{ sessionDbId: number; data: any }>;
    let loggerSpies: ReturnType<typeof spyOn>[] = [];

    beforeEach(() => {
      loggerSpies = [
        spyOn(logger, "info").mockImplementation(() => {}),
        spyOn(logger, "debug").mockImplementation(() => {}),
        spyOn(logger, "warn").mockImplementation(() => {}),
        spyOn(logger, "error").mockImplementation(() => {}),
        spyOn(logger, "dataIn").mockImplementation(() => {}),
      ];

      queued = [];
      store = new SessionStore(new Database(":memory:"));

      setIngestContext({
        sessionManager: {
          queueObservation: async (sessionDbId: number, data: any) => {
            queued.push({ sessionDbId, data });
          },
        } as any,
        dbManager: { getSessionStore: () => store } as any,
        eventBroadcaster: { broadcastObservationQueued: mock(() => {}) } as any,
        ensureGeneratorRunning: mock(async () => {}),
      });
    });

    afterEach(() => {
      loggerSpies.forEach((spy) => spy.mockRestore());
      store?.close();
      store = undefined;
    });

    const payload = (overrides: Record<string, unknown> = {}) => ({
      contentSessionId: "content-session-1",
      toolName: "Read",
      toolInput: { file_path: "/tmp/a.ts" },
      toolResponse: { ok: true },
      cwd: "/workspace/claude-mem",
      toolUseId: "toolu_dual_01",
      ...overrides,
    });

    it("writes a tool_uses row AND still queues the observation", async () => {
      const result = await ingestObservation(payload());
      expect(result.ok).toBe(true);

      // The generator queue is untouched.
      expect(queued).toHaveLength(1);
      expect(queued[0].data.tool_name).toBe("Read");
      expect(queued[0].data.toolUseId).toBe("toolu_dual_01");

      // The durable backup row exists with the raw payload.
      const rows = store!.queryToolUses({
        contentSessionId: "content-session-1",
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].tool_name).toBe("Read");
      expect(JSON.parse(rows[0].tool_input!)).toEqual({ file_path: "/tmp/a.ts" });
      expect(JSON.parse(rows[0].tool_response!)).toEqual({ ok: true });
      expect(rows[0].session_db_id).toBe(queued[0].sessionDbId);
      expect(rows[0].observation_id).toBeNull();
    });

    it("does not duplicate on replay of the same tool_use_id", async () => {
      await ingestObservation(payload());
      await ingestObservation(payload());

      expect(store!.queryToolUses({ contentSessionId: "content-session-1" })).toHaveLength(1);
      // The queue still saw both calls; de-duping there is SessionMessageBuffer's job.
      expect(queued).toHaveLength(2);
    });

    it("skips the backup row when no tool_use_id is available, but still ingests", async () => {
      const result = await ingestObservation(payload({ toolUseId: undefined }));

      expect(result.ok).toBe(true);
      expect(queued).toHaveLength(1);
      expect(store!.queryToolUses({})).toHaveLength(0);
    });

    it("stores the Receipt OR join keys when a stamper supplies them", async () => {
      await ingestObservation(
        payload({
          orGenerationId: "gen-xyz",
          orSessionId: "job:content-session-1",
        }),
      );

      const [row] = store!.queryToolUses({});
      expect(row.or_generation_id).toBe("gen-xyz");
      expect(row.or_session_id).toBe("job:content-session-1");
    });

    it("does not back up or re-observe new progressive tools under normalized MCP names", async () => {
      for (const toolName of [
        "mcp__claude-mem__get_tool_uses",
        "mem_search",
        "mcp__mcp_search__mem_search",
        "mcp__mcp-search__mem_search",
        "mcp__claude_mem_remote__get_summaries",
      ]) {
        const result = await ingestObservation(payload({ toolName }));
        expect(result).toEqual({
          ok: true,
          status: "skipped",
          reason: "memory_retrieval",
        });
      }
      expect(queued).toHaveLength(0);
      expect(store!.queryToolUses({})).toHaveLength(0);
    });

    it("retains save_memory write receipts while suppressing duplicate notes and paid observers", async () => {
      const generator = mock(async () => {});
      setIngestContext({
        sessionManager: {
          queueObservation: mock(() => {
            throw new Error("must not re-observe saved notes");
          }),
        } as any,
        dbManager: { getSessionStore: () => store } as any,
        eventBroadcaster: { broadcastObservationQueued: mock(() => {}) } as any,
        ensureGeneratorRunning: generator,
      });
      for (const toolName of ["save_memory", "mcp__mcp_search__save_memory"]) {
        const result = await ingestObservation(payload({ toolName, toolUseId: `write-${toolName}` }));
        expect(result).toEqual({
          ok: true,
          status: "skipped",
          reason: "explicit_memory_write",
        });
      }
      expect(generator).not.toHaveBeenCalled();
      expect(store!.queryToolUses({})).toHaveLength(2);
      expect(store!.db.prepare("SELECT count(*) AS n FROM observations").get()).toEqual({ n: 0 });
    });

    it("still backs up another MCP server's generic search tool", async () => {
      await ingestObservation(
        payload({
          toolName: "mcp__notion__search",
          toolUseId: "toolu_notion",
        }),
      );

      expect(store!.queryToolUses({})).toHaveLength(1);
    });

    it("queues the observation even if the backup write throws", async () => {
      setIngestContext({
        sessionManager: {
          queueObservation: async (sessionDbId: number, data: any) => {
            queued.push({ sessionDbId, data });
          },
        } as any,
        dbManager: {
          getSessionStore: () =>
            new Proxy(store as any, {
              get(target, prop) {
                if (prop === "upsertToolUse")
                  return () => {
                    throw new Error("disk full");
                  };
                const value = (target as any)[prop];
                return typeof value === "function" ? value.bind(target) : value;
              },
            }),
        } as any,
        eventBroadcaster: { broadcastObservationQueued: mock(() => {}) } as any,
        ensureGeneratorRunning: mock(async () => {}),
      });

      const result = await ingestObservation(payload());

      expect(result.ok).toBe(true);
      expect(queued).toHaveLength(1);
    });

    it("skips a late raw write when DELETE commits after a stale post-capture check", async () => {
      const originalCheck = store!.isBeforeSessionDeletion.bind(store);
      let checks = 0;
      store!.isBeforeSessionDeletion = (platform, contentSessionId, eventOccurredAtEpochMs) => {
        checks++;
        const deleted = originalCheck(platform, contentSessionId, eventOccurredAtEpochMs);
        if (checks === 2) {
          const row = store!.db
            .prepare("SELECT id, memory_session_id FROM sdk_sessions WHERE content_session_id = ?")
            .get(contentSessionId) as { id: number; memory_session_id: string };
          store!.db
            .transaction(() => {
              store!.markSessionDeleted(platform, contentSessionId, row.memory_session_id);
              store!.db.prepare("DELETE FROM sdk_sessions WHERE id = ?").run(row.id);
            })
            .immediate();
          return false; // Simulate the preflight result observed before DELETE.
        }
        return deleted;
      };

      const result = await ingestObservation(payload({ toolUseId: "toolu_late_01" }));
      expect(checks).toBeGreaterThanOrEqual(2);
      expect(result).toEqual({
        ok: true,
        status: "skipped",
        reason: "session_deleted",
      });
      expect(store!.queryToolUses({ contentSessionId: "content-session-1" })).toHaveLength(0);
      expect(queued).toHaveLength(0);
    });
  });
});

describe("interactive-timeline-projects.test.ts", () => {
  it.each([false, true])(
    "scopes interactive timeline candidates to the requested projects (Chroma: %s)",
    async (useChroma) => {
      const store = new SessionStore(":memory:");
      try {
        const rows = ["inside-one", "inside-two", "outside-three"].map((project) => {
          const id = store.createSDKSession(project, project, "fixture");
          store.ensureMemorySessionIdRegistered(id, project);
          const result = store.storeObservation(
            project,
            project,
            {
              type: "discovery",
              title: "needle " + project,
              subtitle: null,
              narrative: "fixture",
              facts: [],
              concepts: [],
              files_read: [],
              files_modified: [],
            },
            1,
          );
          return result.id;
        });
        const chroma = useChroma
          ? ({
              queryChroma: async () => ({
                ids: rows,
                distances: [0.1, 0.2, 0.3],
                metadatas: rows.map(() => ({ created_at_epoch: Date.now() })),
              }),
            } as unknown as ChromaSync)
          : null;
        const manager = new SearchManager(
          new SessionSearch(store.db),
          store,
          chroma,
          new FormattingService(),
          new TimelineService(),
        );
        const result = await manager.getTimelineByQuery({
          query: "needle",
          mode: "interactive",
          projects: "inside-one,inside-two",
        });
        const text = result.content[0].text;
        expect(text).toContain("inside-one");
        expect(text).toContain("inside-two");
        expect(text).not.toContain("outside-three");
      } finally {
        store.close();
      }
    },
  );
});

describe("key-pool-next-key-rate-limit.test.ts", () => {
  // SPDX-License-Identifier: Apache-2.0

  // Wave 3 gate R4-8: a two-key pool where key one was throttled a moment ago

  // and key two is now spent. The pool used to rethrow key two's error, and a

  // quota error arms the provider breaker for 30 minutes although key one is

  // back within a minute. Every pooled provider now reports a rate limit that

  // lasts until key one frees, so the session resumes then.

  const ENV_KEYS = [
    "CLAUDE_MEM_OPENROUTER_API_KEY",
    "CLAUDE_MEM_OPENROUTER_API_KEYS",
    "CLAUDE_MEM_OPENROUTER_BASE_URL",
    "CLAUDE_MEM_OPENAI_COMPAT_PRESET",
    "CLAUDE_MEM_OPENAI_COMPAT_BASE_URL",
    "CLAUDE_MEM_OPENAI_COMPAT_MODEL",
    "CLAUDE_MEM_OPENAI_COMPAT_API_KEY",
    "CLAUDE_MEM_OPENAI_COMPAT_API_KEYS",
  ];

  type Reply = "throttled" | "spent" | "ok";

  interface PooledProvider {
    getConfig(): unknown;
    query(history: unknown[], config: unknown): Promise<unknown>;
  }

  const CASES: Array<{
    name: string;
    env: Record<string, string>;
    keyOf: (url: string, init: RequestInit | undefined) => string;
    respond: (reply: Reply) => Response;
    make: () => PooledProvider;
  }> = [
    {
      name: "OpenRouter",
      env: {
        CLAUDE_MEM_OPENROUTER_API_KEY: "sk-or-key-one",
        CLAUDE_MEM_OPENROUTER_API_KEYS: "sk-or-key-two",
      },
      keyOf: (_url, init) =>
        String((init?.headers as Record<string, string>)?.Authorization ?? "").replace("Bearer ", ""),
      respond: (reply) =>
        reply === "ok"
          ? Response.json({ choices: [{ message: { content: "ok" } }] })
          : reply === "throttled"
            ? new Response("Rate limit exceeded", {
                status: 429,
                headers: { "retry-after": "60" },
              })
            : new Response("Insufficient credits", { status: 402 }),
      make: () => new OpenRouterProvider(null as never, null as never) as unknown as PooledProvider,
    },
    {
      name: "openai-compatible",
      env: {
        CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: "https://api.example.test/v1",
        CLAUDE_MEM_OPENAI_COMPAT_MODEL: "example-model",
        CLAUDE_MEM_OPENAI_COMPAT_API_KEY: "compat-key-one",
        CLAUDE_MEM_OPENAI_COMPAT_API_KEYS: "compat-key-two",
      },
      keyOf: (_url, init) =>
        String((init?.headers as Record<string, string>)?.Authorization ?? "").replace("Bearer ", ""),
      respond: (reply) =>
        reply === "ok"
          ? Response.json({ choices: [{ message: { content: "ok" } }] })
          : reply === "throttled"
            ? new Response("Too Many Requests", {
                status: 429,
                headers: { "retry-after": "60" },
              })
            : new Response("", { status: 402 }),
      make: () => new OpenAICompatProvider(null as never, null as never) as unknown as PooledProvider,
    },
  ];

  describe("a pooled provider whose other key frees soon reports a rate limit, not the spent key", () => {
    let saved: Record<string, string | undefined>;
    const realFetch = globalThis.fetch;

    beforeEach(() => {
      resetKeyPoolStateForTesting();
      saved = {};
      for (const key of ENV_KEYS) {
        saved[key] = process.env[key];
        delete process.env[key];
      }
    });

    afterEach(() => {
      globalThis.fetch = realFetch;
      resetKeyPoolStateForTesting();
      for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    });

    for (const testCase of CASES) {
      it(testCase.name, async () => {
        Object.assign(process.env, testCase.env);
        const [keyOne, keyTwo] = Object.values(testCase.env).filter((value) => value.includes("key-"));
        let request = 1;
        const sent: string[] = [];
        globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
          const key = testCase.keyOf(String(url), init);
          sent.push(`${request}:${key}`);
          if (key === keyOne) return testCase.respond("throttled");
          return testCase.respond(request === 1 ? "ok" : "spent");
        }) as typeof fetch;

        const provider = testCase.make();
        const history = [{ role: "user", content: "hi" }];
        await provider.query(history, provider.getConfig());

        request = 2;
        let thrown: unknown;
        try {
          await provider.query(history, provider.getConfig());
        } catch (error) {
          thrown = error;
        }

        expect(sent).toEqual([`1:${keyOne}`, `1:${keyTwo}`, `2:${keyTwo}`]);
        expect(thrown).toBeInstanceOf(ClassifiedProviderError);
        expect((thrown as ClassifiedProviderError).kind).toBe("rate_limit");
        expect((thrown as ClassifiedProviderError).retryAfterMs).toBeGreaterThan(50_000);
        expect((thrown as ClassifiedProviderError).retryAfterMs).toBeLessThanOrEqual(60_000);
      });
    }
  });
});

describe("llm-timeout.test.ts", () => {
  // Every resolve reads a settings file; point it at a scratch one so the tests

  // never see (or seed) the real ~/.claude-mem/settings.json.

  let settingsDir: string;

  let settingsPath: string;

  beforeEach(() => {
    settingsDir = mkdtempSync(join(tmpdir(), "llm-timeout-"));
    settingsPath = join(settingsDir, "settings.json");
    writeFileSync(settingsPath, "{}");
  });

  afterEach(() => {
    rmSync(settingsDir, { recursive: true, force: true });
  });

  function writeSettings(settings: Record<string, unknown>): void {
    writeFileSync(settingsPath, JSON.stringify(settings));
  }

  // #3794: the per-attempt deadline was hardcoded at 30s and unreachable from

  // configuration. On a local model that truncates work already computed — a

  // reported Ollama backend had a p99 of 29.8s against a 30s deadline — and the

  // only workaround was editing the installed bundle after every update.

  describe("resolveLlmTimeoutMs", () => {
    // The cmem.ai gateway's normal tail runs past 30s (p90 40–72s, p99 ~100–140s),
    // so a 30s deadline abandoned ~20% of served requests, which the gateway can
    // still complete and bill. 180s clears the worst observed daily p99 and stays
    // under the gateway's own 240s request timeout.
    it("defaults to 180s when nothing is configured", () => {
      expect(DEFAULT_LLM_TIMEOUT_MS).toBe(180_000);
      expect(resolveLlmTimeoutMs({}, settingsPath)).toBe(180_000);
    });

    // Every settings.json seeded since #4125 has the old default frozen on disk,
    // and a persisted value wins over the default — without the migration the
    // raise would never reach those installs.
    it("moves an install seeded with the old 30s default onto the new deadline", () => {
      writeSettings({ CLAUDE_MEM_LLM_TIMEOUT_MS: "30000" });
      expect(resolveLlmTimeoutMs({}, settingsPath)).toBe(DEFAULT_LLM_TIMEOUT_MS);
      expect(JSON.parse(readFileSync(settingsPath, "utf-8")).CLAUDE_MEM_LLM_TIMEOUT_MS).toBe(
        String(DEFAULT_LLM_TIMEOUT_MS),
      );
    });

    it("keeps an explicitly chosen shorter deadline", () => {
      writeSettings({ CLAUDE_MEM_LLM_TIMEOUT_MS: "15000" });
      expect(resolveLlmTimeoutMs({}, settingsPath)).toBe(15_000);
    });

    // The key was env-only, so a value in settings.json — where every other
    // CLAUDE_MEM_* setting lives — had no effect at all.
    it("reads settings.json when the env var is unset", () => {
      writeSettings({ CLAUDE_MEM_LLM_TIMEOUT_MS: "120000" });
      expect(resolveLlmTimeoutMs({}, settingsPath)).toBe(120_000);
    });

    it("lets the env var override settings.json", () => {
      writeSettings({ CLAUDE_MEM_LLM_TIMEOUT_MS: "120000" });
      expect(resolveLlmTimeoutMs({ CLAUDE_MEM_LLM_TIMEOUT_MS: "45000" }, settingsPath)).toBe(45_000);
    });

    it("validates a settings.json value like an env value", () => {
      writeSettings({ CLAUDE_MEM_LLM_TIMEOUT_MS: "90000ms" });
      expect(resolveLlmTimeoutMs({}, settingsPath)).toBe(DEFAULT_LLM_TIMEOUT_MS);
    });

    // loadFromFile returns JSON values as-is, so a bare number used to reach
    // .trim() and throw before the retry loop started.
    it("honors a numeric settings.json value like its string form", () => {
      writeSettings({ CLAUDE_MEM_LLM_TIMEOUT_MS: 90000 });
      expect(resolveLlmTimeoutMs({}, settingsPath)).toBe(90_000);
    });

    it("falls back without throwing on an out-of-range number or a non-string, non-number value", () => {
      for (const value of [300001, 499, true]) {
        writeSettings({ CLAUDE_MEM_LLM_TIMEOUT_MS: value });
        expect(resolveLlmTimeoutMs({}, settingsPath)).toBe(DEFAULT_LLM_TIMEOUT_MS);
      }
    });

    // String([90000]) is "90000", so an array used to pass the integer check.
    it("falls back on an array or an object value", () => {
      for (const value of [[90000], { ms: 90000 }]) {
        writeSettings({ CLAUDE_MEM_LLM_TIMEOUT_MS: value });
        expect(resolveLlmTimeoutMs({}, settingsPath)).toBe(DEFAULT_LLM_TIMEOUT_MS);
      }
    });

    it("takes a value inside the shared 500..300000 bounds", () => {
      expect(resolveLlmTimeoutMs({ CLAUDE_MEM_LLM_TIMEOUT_MS: "90000" }, settingsPath)).toBe(90_000);
      expect(resolveLlmTimeoutMs({ CLAUDE_MEM_LLM_TIMEOUT_MS: "500" }, settingsPath)).toBe(500);
      expect(resolveLlmTimeoutMs({ CLAUDE_MEM_LLM_TIMEOUT_MS: "300000" }, settingsPath)).toBe(300_000);
    });

    it("falls back to the default rather than trusting a value out of range", () => {
      // A zero or a negative would disable the deadline; a huge one would park a
      // worker for hours. Both keep the default, matching the other
      // CLAUDE_MEM_*_TIMEOUT_MS settings.
      for (const value of ["0", "-1", "499", "300001", "abc", "", "90000ms"]) {
        expect(resolveLlmTimeoutMs({ CLAUDE_MEM_LLM_TIMEOUT_MS: value }, settingsPath)).toBe(DEFAULT_LLM_TIMEOUT_MS);
      }
    });
  });

  // #4134: the oversized-field condensation pass (field-optimizer.ts) raced a

  // bounded model call against a hardcoded 30s that no setting could change, so a

  // slow or proxied backend lost field detail with no supported override. This

  // resolver gives the field pass the same env-first, then settings.json rules as

  // the sibling per-attempt deadline.

  describe("resolveFieldOptimizeTimeoutMs", () => {
    // The field pass is one request to the same backend as the observer request,
    // and the heaviest one: the whole oversized field in, up to 12.8K characters
    // back. At 30s it expired on the gateway's ordinary latency (p90 40–72s) and
    // fell back to truncation while the abandoned request could still be billed.
    it("defaults to 180s, the same per-request deadline as the observer request", () => {
      expect(resolveFieldOptimizeTimeoutMs({}, settingsPath)).toBe(180_000);
      expect(FIELD_OPTIMIZE_TIMEOUT_MS).toBe(DEFAULT_LLM_TIMEOUT_MS);
    });

    // The module's own fallback is a copy (field-optimizer.ts stays free of the
    // settings module); this stops it drifting from the shipped default.
    it("falls back to the same value the settings default ships", () => {
      expect(String(FIELD_OPTIMIZE_TIMEOUT_MS)).toBe(
        SettingsDefaultsManager.getAllDefaults().CLAUDE_MEM_FIELD_OPTIMIZE_TIMEOUT_MS,
      );
    });

    it("moves an install seeded with the old 30s budget onto the new default", () => {
      writeSettings({ CLAUDE_MEM_FIELD_OPTIMIZE_TIMEOUT_MS: "30000" });
      expect(resolveFieldOptimizeTimeoutMs({}, settingsPath)).toBe(180_000);
      expect(JSON.parse(readFileSync(settingsPath, "utf-8")).CLAUDE_MEM_FIELD_OPTIMIZE_TIMEOUT_MS).toBe("180000");
    });

    it("keeps an explicitly chosen shorter budget", () => {
      writeSettings({ CLAUDE_MEM_FIELD_OPTIMIZE_TIMEOUT_MS: "15000" });
      expect(resolveFieldOptimizeTimeoutMs({}, settingsPath)).toBe(15_000);
    });

    it("reads settings.json when the env var is unset", () => {
      writeSettings({ CLAUDE_MEM_FIELD_OPTIMIZE_TIMEOUT_MS: "120000" });
      expect(resolveFieldOptimizeTimeoutMs({}, settingsPath)).toBe(120_000);
    });

    // The two deadlines are independent knobs: setting one must not move the other.
    it("resolves independently of CLAUDE_MEM_LLM_TIMEOUT_MS", () => {
      writeSettings({ CLAUDE_MEM_LLM_TIMEOUT_MS: "120000" });
      expect(resolveFieldOptimizeTimeoutMs({}, settingsPath)).toBe(180_000);
      expect(resolveLlmTimeoutMs({}, settingsPath)).toBe(120_000);
    });
  });

  // #4737: a streamed request's idle window was a bare 90s constant ("An

  // instance field so a test can shorten it; there is no setting for it"). A

  // self-hosted backend that queues requests behind a load balancer spends its

  // early life silent — queue wait reads as idle — so the window fired before

  // the CLAUDE_MEM_LLM_TIMEOUT_MS deadline the user did raise ever mattered,

  // and the two ambiguous attempts spent the batch's paid-send budget and

  // parked it permanently. Resolved like its sibling deadlines.

  describe("resolveStreamIdleTimeoutMs", () => {
    it("defaults to 90s, the shipped idle window", () => {
      expect(DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS).toBe(90_000);
      expect(resolveStreamIdleTimeoutMs({}, settingsPath)).toBe(90_000);
    });

    // The settings default is a literal (SettingsDefaultsManager cannot import
    // from the worker), so as for FIELD_OPTIMIZE_TIMEOUT_MS this stops it
    // drifting from the shipped constant.
    it("falls back to the same value the settings default ships", () => {
      expect(String(DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS)).toBe(
        SettingsDefaultsManager.getAllDefaults().CLAUDE_MEM_LLM_STREAM_IDLE_TIMEOUT_MS,
      );
    });

    it("reads settings.json when the env var is unset", () => {
      writeSettings({ CLAUDE_MEM_LLM_STREAM_IDLE_TIMEOUT_MS: "120000" });
      expect(resolveStreamIdleTimeoutMs({}, settingsPath)).toBe(120_000);
    });

    // The reporter's exact shape: CLAUDE_MEM_LLM_TIMEOUT_MS raised to 120s on a
    // queued local backend. The idle window is an independent knob, so raising
    // it past the queue wait does not touch the deadline, and vice versa.
    it("resolves independently of CLAUDE_MEM_LLM_TIMEOUT_MS", () => {
      writeSettings({ CLAUDE_MEM_LLM_TIMEOUT_MS: "120000" });
      expect(resolveStreamIdleTimeoutMs({}, settingsPath)).toBe(90_000);
      expect(resolveLlmTimeoutMs({ CLAUDE_MEM_LLM_STREAM_IDLE_TIMEOUT_MS: "120000" }, settingsPath)).toBe(120_000);
    });
  });

  describe("per-attempt deadline", () => {
    const expire = () =>
      withRetry(
        (signal) =>
          new Promise<string>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("The operation was aborted.")), { once: true });
          }),
        { label: "probe", perAttemptTimeoutMs: 20, maxRetries: 0 },
      ).catch((err: unknown) => err);

    it("does not retry a request that blew the deadline", async () => {
      // The abort surfaces with no HTTP status, so it classified as transient and
      // was retried twice against a backend that is already saturated.
      let attempts = 0;
      const started = Date.now();
      await expect(
        withRetry(
          async (signal) => {
            attempts += 1;
            await new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(new Error("The operation was aborted.")), { once: true });
            });
            return "unreachable";
          },
          { label: "probe", perAttemptTimeoutMs: 20, maxRetries: 2 },
        ),
      ).rejects.toThrow(/per-attempt deadline/);
      expect(attempts).toBe(1);
      // Three attempts plus backoff would take far longer than one deadline.
      expect(Date.now() - started).toBeLessThan(500);
    });

    // Unclassified, the expiry left the provider's abortReason null and the
    // session finalized, dropping its buffered observer work.
    it("classifies an expired deadline as transient", async () => {
      const error = await expire();

      expect(isClassified(error)).toBe(true);
      expect(isClassified(error) && error.kind).toBe("transient");
      expect((error as Error).message).toMatch(/exceeded the 20ms per-attempt deadline/);
    });

    // Since #4125 an expiry is a quiet pause, not an error. The code is what keeps
    // an abandoned (possibly still billed) request countable apart from a network
    // fault, and the action is the remedy the health warning shows.
    it("marks an expired deadline with its own code and remedy", async () => {
      const error = await expire();

      expect(isClassified(error) && error.code).toBe(DEADLINE_EXCEEDED_CODE);
      expect(isClassified(error) && error.action).toContain("Raise CLAUDE_MEM_LLM_TIMEOUT_MS");
      // The remedy lives in the action alone, so the warning does not print it twice.
      expect((error as Error).message).not.toContain("Raise CLAUDE_MEM_LLM_TIMEOUT_MS");
    });

    // Whenever the env var is set it wins over settings.json (an unusable value
    // falls back to the default, not to the file), so advice to edit settings.json
    // would change nothing. Review on #4278.
    it("points the remedy at the environment when the env var overrides settings.json", async () => {
      const prior = process.env.CLAUDE_MEM_LLM_TIMEOUT_MS;
      try {
        delete process.env.CLAUDE_MEM_LLM_TIMEOUT_MS;
        const fromSettings = await expire();
        expect(isClassified(fromSettings) && fromSettings.action).toContain("in ~/.claude-mem/settings.json");
        expect(isClassified(fromSettings) && fromSettings.action).not.toContain("environment");

        process.env.CLAUDE_MEM_LLM_TIMEOUT_MS = "120000";
        const fromEnv = await expire();
        expect(isClassified(fromEnv) && fromEnv.action).toContain("Raise CLAUDE_MEM_LLM_TIMEOUT_MS");
        expect(isClassified(fromEnv) && fromEnv.action).toContain(
          "set in your environment, which overrides ~/.claude-mem/settings.json",
        );
        expect(isClassified(fromEnv) && fromEnv.action).not.toContain("in ~/.claude-mem/settings.json");
      } finally {
        if (prior === undefined) delete process.env.CLAUDE_MEM_LLM_TIMEOUT_MS;
        else process.env.CLAUDE_MEM_LLM_TIMEOUT_MS = prior;
      }
    });

    // Never pay twice (Phase 1): a network fault before any response is
    // ambiguous, so it is no longer retried in place (this test used to expect a
    // second attempt). Only a refusal before work is.
    it("does not retry an ambiguous network failure in place", async () => {
      let attempts = 0;
      await expect(
        withRetry(
          async () => {
            attempts += 1;
            if (attempts < 2) throw new Error("socket hang up");
            return "ok";
          },
          {
            label: "probe",
            perAttemptTimeoutMs: 5_000,
            maxRetries: 2,
            baseDelayMs: 1,
          },
        ),
      ).rejects.toThrow("socket hang up");
      expect(attempts).toBe(1);
    });
  });
});

describe("model-aliases.test.ts", () => {
  /**
   * #2289 — $TIER alias syntax in CLAUDE_MEM_MODEL resolves at request time to a
   * provider-appropriate concrete model, reusing the portable-alias machinery.
   */

  function settingsWith(overrides: Partial<SettingsDefaults> = {}): SettingsDefaults {
    return { ...SettingsDefaultsManager.getAllDefaults(), ...overrides };
  }

  describe("resolveTierAlias (#2289)", () => {
    it.each([
      ["fast", "CLAUDE_MEM_TIER_FAST_MODEL", "claude-haiku-4-5-20251001"],
      ["smart", "CLAUDE_MEM_TIER_SMART_MODEL", "claude-sonnet-4-5-20250101"],
      ["simple", "CLAUDE_MEM_TIER_SIMPLE_MODEL", "haiku"],
    ] as const)("resolves $TIER:%s from %s", (tier, key, model) => {
      expect(resolveTierAlias(`$TIER:${tier}`, settingsWith({ [key]: model }))).toBe(model);
    });

    it("resolves $TIER:summary to CLAUDE_MEM_MODEL when no summary model is set", () => {
      const settings = settingsWith({
        CLAUDE_MEM_MODEL: "claude-opus",
        CLAUDE_MEM_TIER_SUMMARY_MODEL: "",
      });
      expect(resolveTierAlias("$TIER:summary", settings)).toBe("claude-opus");
    });

    it("passes through a concrete model unchanged", () => {
      const settings = settingsWith();
      expect(resolveTierAlias("claude-haiku-4-5-20251001", settings)).toBe("claude-haiku-4-5-20251001");
    });

    it("passes through an unknown $TIER:* token unchanged (anchored, non-greedy)", () => {
      const settings = settingsWith();
      expect(resolveTierAlias("$TIER:bogus", settings)).toBe("$TIER:bogus");
      expect(resolveTierAlias("prefix-$TIER:fast", settings)).toBe("prefix-$TIER:fast");
    });

    it("falls back to portable defaults when the tier model is empty", () => {
      const settings = settingsWith({
        CLAUDE_MEM_TIER_FAST_MODEL: "",
        CLAUDE_MEM_TIER_SMART_MODEL: "",
      });
      expect(resolveTierAlias("$TIER:fast", settings)).toBe("haiku");
      expect(resolveTierAlias("$TIER:smart", settings)).toBe("sonnet");
    });
  });

  describe("resolveSummaryTierModel", () => {
    it("falls back to the session model when the summary model is empty", () => {
      const settings = settingsWith({
        CLAUDE_MEM_TIER_ROUTING_ENABLED: "true",
        CLAUDE_MEM_TIER_SUMMARY_MODEL: "",
      });
      expect(resolveSummaryTierModel("session-model", settings)).toBe("session-model");
    });
  });
});

describe("native-memory-revisions.test.ts", () => {
  it("preserves changed native notes with title dedup enabled and still skips exact replays", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "native-memory-revisions-"));
    let child: ReturnType<typeof Bun.spawn> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // paths.ts freezes CLAUDE_CONFIG_DIR at import: isolate the real HTTP/file
      // ingestion chain in a child instead of touching the user's memory files.
      child = Bun.spawn(
        [process.execPath, "--preload", "./tests/preload.ts", "tests/fixtures/worker/native-memory-revisions.ts"],
        {
          cwd: join(import.meta.dir, "../.."),
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: dataDir,
            CLAUDE_CONFIG_DIR: join(dataDir, "claude"),
            CLAUDE_MEM_DEDUP_ENABLED: "true",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const exitCode = await Promise.race([
        child.exited,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Native memory revision fixture exceeded 8 seconds")), 8000);
        }),
      ]);
      const output = (await new Response(child.stdout).text()) + (await new Response(child.stderr).text());
      expect(exitCode, output).toBe(0);
    } finally {
      if (timer) clearTimeout(timer);
      if (child && child.exitCode === null) {
        child.kill();
        await child.exited;
      }
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 10000);
});

describe("network-failure-diagnostics.test.ts", () => {
  // SPDX-License-Identifier: Apache-2.0

  // #4092: a LAN endpoint failed instantly from the background worker while the

  // same request worked from a terminal, and the error named neither the

  // runtime's code nor the host. A request with no response now says both, and

  // a local-network host gets a hint about process network permissions.

  const bunRefused = () =>
    Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), {
      code: "ConnectionRefused",
    });

  const nodeRefused = () =>
    Object.assign(new TypeError("fetch failed"), {
      cause: { code: "ECONNREFUSED" },
    });

  describe("describeNetworkFailure", () => {
    it("reads Bun's code from the error and Node's from its cause", () => {
      expect(describeNetworkFailure(bunRefused()).code).toBe("ConnectionRefused");
      expect(describeNetworkFailure(nodeRefused()).code).toBe("ECONNREFUSED");
      expect(describeNetworkFailure(new Error("plain")).code).toBeUndefined();
    });

    it("hints only for a local-network host, never this machine or the internet", () => {
      for (const url of [
        "http://192.168.1.20:11434/v1",
        "http://10.0.0.5/v1",
        "http://172.20.1.1/v1",
        "http://box.local:8000/v1",
      ]) {
        expect(describeNetworkFailure(bunRefused(), url).localNetworkHint).toContain("Local Network");
      }
      for (const url of [
        "http://localhost:11434/v1",
        "http://127.0.0.1:1234/v1",
        "https://openrouter.ai/api/v1",
        "https://integrate.api.nvidia.com/v1",
      ]) {
        expect(describeNetworkFailure(bunRefused(), url).localNetworkHint).toBeUndefined();
      }
    });
  });

  describe("OpenRouter network errors name the code and host", () => {
    it("reports a refused LAN endpoint with the hint as its action", () => {
      const err = classifyOpenRouterError({
        cause: bunRefused(),
        requestUrl: "http://192.168.1.20:11434/v1/chat/completions",
      });
      expect(err.kind).toBe("transient");
      expect(err.message).toContain("ConnectionRefused");
      expect(err.message).toContain("reaching 192.168.1.20:11434");
      expect(err.action).toContain("Local Network");
    });

    it("keeps an internet host to code and host, no hint", () => {
      const err = classifyOpenRouterError({
        cause: nodeRefused(),
        requestUrl: "https://openrouter.ai/api/v1/chat/completions",
      });
      expect(err.message).toContain("ECONNREFUSED, reaching openrouter.ai");
      expect(err.action).toBeUndefined();
    });

    it("still works without a URL", () => {
      expect(classifyOpenRouterError({ cause: new Error("ECONNRESET") }).message).toBe(
        "OpenRouter network error: ECONNRESET",
      );
    });
  });

  // #4604: a refused connection never left the machine, so it is pre-send and

  // must not spend the batch's paid-send budget. A reset can land after the

  // server took the request, so it stays ambiguous ("never pay twice").

  describe("a refused connection is pre-send, not a paid send", () => {
    it("openai-compatible: both runtimes' refusal codes are refused_before_work", () => {
      expect(paidSendOutcomeOf(classifyOpenAICompatError({ cause: bunRefused() }))).toBe("refused_before_work");
      expect(paidSendOutcomeOf(classifyOpenAICompatError({ cause: nodeRefused() }))).toBe("refused_before_work");
    });

    it("openai-compatible: a reset stays ambiguous", () => {
      const reset = Object.assign(new Error("read ECONNRESET"), {
        code: "ECONNRESET",
      });
      expect(paidSendOutcomeOf(classifyOpenAICompatError({ cause: reset }))).toBe("ambiguous");
    });

    it("OpenRouter: refused is refused_before_work, a reset stays ambiguous", () => {
      expect(paidSendOutcomeOf(classifyOpenRouterError({ cause: bunRefused() }))).toBe("refused_before_work");
      expect(paidSendOutcomeOf(classifyOpenRouterError({ cause: new Error("ECONNRESET") }))).toBe("ambiguous");
    });
  });

  describe("openai-compatible network errors name the code and host", () => {
    it("reports a refused LAN endpoint with the hint as its action", () => {
      const err = classifyOpenAICompatError({
        cause: bunRefused(),
        endpointLabel: "Ollama (local)",
        requestUrl: "http://192.168.1.20:11434/v1/chat/completions",
      });
      expect(err.kind).toBe("transient");
      expect(err.message).toContain("Ollama (local) network error");
      expect(err.message).toContain("ConnectionRefused, reaching 192.168.1.20:11434");
      expect(err.action).toContain("Local Network");
    });
  });
});

describe("observation-semantic-filters.test.ts", () => {
  async function runFixture(options: Record<string, string> = {}): Promise<any> {
    const mode = ModeManager.getInstance() as any;
    const previousMode = mode.activeMode;
    const previousModeId = mode.activeModeId;
    const chromaMcp = ChromaMcpManager.getInstance();
    const originalCallTool = chromaMcp.callTool;
    const store = new SessionStore(":memory:");
    const originalHydrate = store.getObservationsByIds;
    try {
      mode.loadMode("code");
      const sid = store.createSDKSession("host", "obs-filters", "ask");
      store.ensureMemorySessionIdRegistered(sid, "memory");
      const docs: Array<{ id: string; metadata: Record<string, unknown> }> = [];
      const partial = options.PARTIAL_SCENARIO === "1";
      const make = (title: string, type: string, concepts: string[], files_read: string[], epoch: number) => {
        const id = store.storeObservation(
          "memory",
          "obs-filters",
          {
            type,
            title,
            subtitle: null,
            narrative:
              partial && options.PARTIAL_DUPLICATE !== "1" && title === "WANTED_SEMANTIC"
                ? "meaning without literal query"
                : "nativefilterneedle",
            facts: [],
            concepts,
            files_read,
            files_modified: [],
          },
          1,
          0,
          epoch,
        ).id;
        for (let fragment = 0; fragment < Number(options.FRAGMENT_COUNT || 1); fragment++) {
          docs.push({
            id: "obs_" + id + "_fact_" + fragment,
            metadata: {
              doc_type: "observation",
              sqlite_id: id,
              project: "obs-filters",
              created_at_epoch: epoch,
            },
          });
        }
      };
      if (partial) make("WANTED_SEMANTIC", "bugfix", ["target-concept"], ["src/target.ts"], Date.now());
      for (let i = 0; i < Number(options.UNRELATED_COUNT || 1); i++)
        make("UNRELATED_CURRENT_" + i, "discovery", ["other-concept"], ["src/other.ts"], Date.now());
      const wanted: Parameters<typeof make>[] = [
        ["WANTED_CURRENT", "bugfix", ["target-concept"], ["src/target.ts"], Date.now()],
        ["WANTED_ARCHIVE", "bugfix", ["archive-concept"], ["src/archive.ts"], Date.UTC(2020, 5, 1)],
      ];
      if (options.REVERSE_WANTED_INSERTS === "1") wanted.reverse();
      for (const row of wanted) make(...row);
      const matches = (where: any, meta: Record<string, unknown>): boolean =>
        !where ||
        (where.$and
          ? where.$and.every((w: any) => matches(w, meta))
          : where.$or
            ? where.$or.some((w: any) => matches(w, meta))
            : Object.entries(where).every(([key, value]: [string, any]) =>
                value && typeof value === "object" && value.$in ? value.$in.includes(meta[key]) : meta[key] === value,
              ));
      const calls: any[] = [];
      const hydratedIds: number[] = [];
      store.getObservationsByIds = (ids, options) => {
        hydratedIds.push(...ids);
        return originalHydrate.call(store, ids, options);
      };
      chromaMcp.callTool = async (tool, args) => {
        if (tool === "chroma_create_collection") return {};
        if (tool !== "chroma_query_documents") throw new Error("unexpected tool " + tool);
        calls.push(args);
        const hits = docs.filter((d) => matches(args.where, d.metadata)).slice(0, Number(args.n_results));
        return {
          ids: [hits.map((d) => d.id)],
          metadatas: [hits.map((d) => d.metadata)],
          distances: [hits.map(() => 0.1)],
        };
      };
      const handlersFor = (chroma: ChromaSync | null) => {
        const manager = new SearchManager(
          new SessionSearch(store.db),
          store,
          chroma,
          new FormattingService(),
          new TimelineService(),
        );
        const handlers = new Map<string, any>();
        new SearchRoutes(manager).setupRoutes({
          use() {},
          get(path: string, handler: unknown) {
            handlers.set(path, handler);
          },
          post() {},
        } as any);
        return handlers;
      };
      const search = (handlers: Map<string, any>, query: Record<string, string>): Promise<any> =>
        new Promise((resolve, reject) => {
          const res = {
            headersSent: false,
            locals: {},
            status() {
              return res;
            },
            json(body: unknown) {
              resolve(body);
              return res;
            },
          };
          handlers.get("/api/search/observations")(
            { path: "/api/search/observations", query, body: {}, get() {} },
            res,
            reject,
          );
        });
      if (options.BUDGET_SCENARIO === "1" || partial) {
        const body = await search(handlersFor(new ChromaSync("obs-filters")), {
          query: "nativefilterneedle",
          project: "obs-filters",
          limit: partial ? "2" : "1",
          concepts: "target-concept",
        });
        return { text: body.content[0].text, calls, hydratedIds };
      }
      const results = [];
      for (const chroma of [null, new ChromaSync("obs-filters")]) {
        const handlers = handlersFor(chroma);
        const filters: Record<string, string>[] = [
          { type: "bugfix" },
          { concepts: "target-concept" },
          { files: "src/target.ts" },
          { date_from: "2020-01-01", date_to: "2020-12-31" },
          { concepts: "never-matching" },
        ];
        for (const filter of filters) {
          const body = await search(handlers, {
            query: chroma ? "semantic external request" : "nativefilterneedle",
            project: "obs-filters",
            limit: "1",
            ...filter,
          });
          results.push({
            semantic: !!chroma,
            filter,
            text: body.content[0].text,
          });
        }
      }
      return { results, calls };
    } finally {
      chromaMcp.callTool = originalCallTool;
      store.getObservationsByIds = originalHydrate;
      mode.activeMode = previousMode;
      mode.activeModeId = previousModeId;
      store.close();
    }
  }

  function expectFilteredResults(results: any[]) {
    for (const entry of results) {
      expect(entry.text, JSON.stringify(entry.filter)).not.toContain("UNRELATED_CURRENT");
      if (entry.filter.concepts === "never-matching") {
        expect(entry.text).toContain("No observations found");
      } else if (entry.filter.date_from) {
        expect(entry.text).toContain("WANTED_ARCHIVE");
        expect(entry.text).not.toContain("WANTED_CURRENT");
      } else if (entry.filter.type && !entry.semantic) {
        // Both bugfix rows have equal FTS rank. Either is valid at limit=1.
        expect(entry.text.match(/WANTED_(CURRENT|ARCHIVE)/g)).toHaveLength(1);
      } else {
        expect(entry.text).toContain("WANTED_CURRENT");
        expect(entry.text).not.toContain("WANTED_ARCHIVE");
      }
    }
  }

  describe("observation endpoint semantic row filters", () => {
    it.each(["0", "1"])(
      "keeps partial semantic matches while keyword fallback fills the remaining limit (duplicate=%s)",
      async (duplicate) => {
        const result = await runFixture({
          PARTIAL_SCENARIO: "1",
          PARTIAL_DUPLICATE: duplicate,
          UNRELATED_COUNT: "2700",
        });
        expect(result.text).toContain("WANTED_SEMANTIC");
        expect(result.text).toContain("WANTED_CURRENT");
        expect(result.text).toContain("Found 2 observation(s)");
        expect(result.text).not.toContain("UNRELATED_CURRENT");
        expect(result.calls.length).toBeLessThanOrEqual(10);
        expect(result.hydratedIds.length).toBeLessThanOrEqual(1600);
        expect(result.text.match(/WANTED_SEMANTIC/g)).toHaveLength(1);
      },
    );
    it.each(["1", "5"])(
      "bounds raw semantic work, hydrates each ID once and uses filtered keyword fallback (fragments=%s)",
      async (fragments) => {
        const result = await runFixture({
          BUDGET_SCENARIO: "1",
          UNRELATED_COUNT: "2700",
          FRAGMENT_COUNT: fragments,
        });
        expect(result.text).toContain("WANTED_CURRENT");
        expect(result.text).not.toContain("UNRELATED_CURRENT");
        expect(result.calls.length).toBeLessThanOrEqual(10);
        expect(result.calls.reduce((total: number, call: any) => total + call.n_results, 0)).toBeLessThanOrEqual(13100);
        expect(result.hydratedIds.length).toBeLessThanOrEqual(1600);
        expect(new Set(result.hydratedIds).size).toBe(result.hydratedIds.length);
      },
    );
    it("applies filters on both production paths without depending on a tied FTS winner", async () => {
      for (const reversed of ["0", "1"])
        expectFilteredResults((await runFixture({ REVERSE_WANTED_INSERTS: reversed })).results);
    });

    it("retrieves qualifying semantic rows beyond 100 candidates, including fragmented documents, and stops on exhaustion", async () => {
      for (const [unrelated, fragments] of [
        ["100", "1"],
        ["100", "5"],
        ["550", "1"],
      ]) {
        const result = await runFixture({
          UNRELATED_COUNT: unrelated,
          FRAGMENT_COUNT: fragments,
        });
        expectFilteredResults(result.results);
        expect(
          result.calls.some((call: { n_results: number; where?: unknown }) => call.where && call.n_results > 100),
        ).toBe(true);
        expect(result.calls.length).toBeLessThan(40);
      }
    });
  });
});

describe("observer-bare-prompt.test.ts", () => {
  // A generator used to open with a request carrying only the user's prompt

  // (<user_request>) and the observer's instructions. With no tool call to

  // observe, the model nearly always answered <skip_summary reason="noise" />:

  // a full prefill per prompt for a nine-token reply. The prompt is context for

  // the next tool observation, so it now rides on that request instead.

  const PROMPT = "fix the login redirect";

  const observationXml = `<observation>
  <type>discovery</type>
  <title>Read the router</title>
  <narrative>The login redirect lives in the router.</narrative>
  <facts></facts>
  <concepts></concepts>
  <files_read></files_read>
  <files_modified></files_modified>
</observation>`;

  const summaryXml = `<summary>
  <request>${PROMPT}</request>
  <investigated>router</investigated>
  <learned>redirect</learned>
  <completed>nothing yet</completed>
  <next_steps>fix it</next_steps>
  <notes></notes>
</summary>`;

  type QueuedMessage = Record<string, unknown>;

  const readEvent = (file: string): QueuedMessage => ({
    type: "observation",
    tool_name: "Read",
    tool_input: { file_path: file },
    tool_response: `contents of ${file}`,
    prompt_number: 1,
  });

  const summarizeEvent: QueuedMessage = {
    type: "summarize",
    last_assistant_message: "Looked at the router.",
  };

  function makeSession(overrides: Partial<ActiveSession> = {}): ActiveSession {
    return {
      sessionDbId: 1,
      contentSessionId: "bare-prompt-session",
      memorySessionId: "mem-session-1",
      project: "test-project",
      platformSource: "claude",
      userPrompt: PROMPT,
      abortController: new AbortController(),
      generatorPromise: null,
      lastPromptNumber: 1,
      startTime: Date.now(),
      cumulativeInputTokens: 0,
      cumulativeOutputTokens: 0,
      earliestPendingTimestamp: null,
      claimedMessageIds: [],
      conversationHistory: [],
      currentProvider: null,
      consecutiveRestarts: 0,
      consecutiveInvalidOutputs: 0,
      lastGeneratorActivity: Date.now(),
      ...overrides,
    };
  }

  /** Records every request in the shape it goes out on the wire. */

  class RecordingProvider extends OpenAICompatibleProvider<{
    apiKey: string;
    model: string;
  }> {
    protected readonly providerName = "RecordingProvider";
    protected readonly syntheticIdPrefix = "recording";
    protected readonly forwardEmptyMessageResponse = false;
    readonly requests: Array<Array<{ role: string; content: string }>> = [];

    protected getConfig() {
      return { apiKey: "test-api-key", model: "test-model" };
    }

    protected missingApiKeyError(): Error {
      return new Error("missing key");
    }

    protected async query(history: ConversationMessage[]): Promise<ProviderQueryResult> {
      const messages = this.conversationToOpenAIMessages(history);
      this.requests.push(messages);
      const last = history[history.length - 1].content;
      return {
        content: last.includes("<summary>") ? summaryXml : observationXml,
        tokensUsed: 10,
      };
    }

    protected estimateTokens(): number {
      return 0;
    }

    protected buildLastUsage(): ActiveSession["lastUsage"] {
      return null;
    }
  }

  /** The user-turn text of one recorded request. */

  function userText(request: Array<{ role: string; content: string }>): string {
    return request
      .filter((message) => message.role === "user")
      .map((message) => message.content)
      .join("\n");
  }

  describe("a bare user prompt does not cost an observer call", () => {
    let modeManagerSpy: ReturnType<typeof spyOn>;
    let dbManager: DatabaseManager;
    let previousSetting: string | undefined;

    function sessionManagerYielding(events: QueuedMessage[]): SessionManager {
      return {
        getMessageIterator: async function* () {
          for (const event of events) yield event;
        },
        getClaimedMessages: mock(() => []),
        confirmClaimedMessages: mock(() => Promise.resolve(0)),
        resetProcessingToPending: mock(() => Promise.resolve(0)),
      } as unknown as SessionManager;
    }

    beforeEach(() => {
      previousSetting = process.env.CLAUDE_MEM_OBSERVE_BARE_PROMPTS;
      delete process.env.CLAUDE_MEM_OBSERVE_BARE_PROMPTS;

      // The real mode, so the init prompt carries the real <user_request> block.
      const realMode = ModeManager.getInstance().loadMode("code");
      modeManagerSpy = spyOn(ModeManager, "getInstance").mockImplementation(
        () =>
          ({
            getActiveMode: () => realMode,
            loadMode: () => {},
          }) as unknown as ModeManager,
      );

      dbManager = {
        getSessionStore: () => ({
          storeObservations: mock(() => ({
            observationIds: [1],
            summaryId: 1,
            createdAtEpoch: Date.now(),
          })),
          db: sessionDbWithoutMedia(),
          ensureMemorySessionIdRegistered: mock(() => {}),
          updateMemorySessionId: mock(() => {}),
          getSessionById: mock(() => ({ memory_session_id: "mem-session-1" })),
        }),
        getSessionById: mock(() => ({ memory_session_id: "mem-session-1" })),
        getChromaSync: () => ({
          syncObservation: mock(() => Promise.resolve()),
          syncSummary: mock(() => Promise.resolve()),
        }),
      } as unknown as DatabaseManager;
    });

    afterEach(() => {
      if (previousSetting === undefined) delete process.env.CLAUDE_MEM_OBSERVE_BARE_PROMPTS;
      else process.env.CLAUDE_MEM_OBSERVE_BARE_PROMPTS = previousSetting;
      modeManagerSpy.mockRestore();
      mock.restore();
    });

    it("sends nothing for a prompt with no tool event behind it", async () => {
      const provider = new RecordingProvider(dbManager, sessionManagerYielding([]));
      const session = makeSession();

      await provider.startSession(session);

      expect(provider.requests).toHaveLength(0);
      // The prompt still opens the generation, ready for the next tool event.
      expect(session.conversationHistory).toHaveLength(1);
      expect(session.conversationHistory[0].content).toContain(`<user_request>${PROMPT}</user_request>`);
    });

    it("carries the prompt on the following tool event, in one request", async () => {
      const provider = new RecordingProvider(dbManager, sessionManagerYielding([readEvent("src/router.ts")]));
      const session = makeSession();

      await provider.startSession(session);

      expect(provider.requests).toHaveLength(1);
      const [request] = provider.requests;
      expect(request[0].role).toBe("system");
      expect(request.filter((message) => message.role === "user")).toHaveLength(1);
      expect(userText(request)).toContain(`<user_request>${PROMPT}</user_request>`);
      expect(userText(request)).toContain("<what_happened>Read</what_happened>");
      expect(userText(request)).toContain("src/router.ts");
      expect(session.conversationHistory.map((message) => message.role)).toEqual(["user", "user", "assistant"]);
    });

    it("does not call the observer for the prompt when only a summary follows", async () => {
      const provider = new RecordingProvider(dbManager, sessionManagerYielding([summarizeEvent]));
      const session = makeSession();

      await provider.startSession(session);

      expect(provider.requests).toHaveLength(1);
      expect(userText(provider.requests[0])).toContain("<summary>");
    });

    it("a prompt with several tool events and a summary costs one call per event, as before", async () => {
      const events = [readEvent("src/router.ts"), readEvent("src/login.ts"), summarizeEvent];
      const provider = new RecordingProvider(dbManager, sessionManagerYielding(events));
      const session = makeSession();

      await provider.startSession(session);

      expect(provider.requests).toHaveLength(3);
      expect(userText(provider.requests[0])).toContain(`<user_request>${PROMPT}</user_request>`);
      expect(userText(provider.requests[0])).toContain("src/router.ts");
      expect(userText(provider.requests[1])).toContain("src/login.ts");
      expect(userText(provider.requests[2])).toContain("<summary>");
    });

    it("CLAUDE_MEM_OBSERVE_BARE_PROMPTS=true restores the call per prompt", async () => {
      process.env.CLAUDE_MEM_OBSERVE_BARE_PROMPTS = "true";
      const provider = new RecordingProvider(dbManager, sessionManagerYielding([readEvent("src/router.ts")]));
      const session = makeSession();

      await provider.startSession(session);

      expect(provider.requests).toHaveLength(2);
      expect(userText(provider.requests[0])).toContain(`<user_request>${PROMPT}</user_request>`);
      expect(userText(provider.requests[0])).not.toContain("<what_happened>");
      expect(session.conversationHistory.map((message) => message.role)).toEqual([
        "user",
        "assistant",
        "user",
        "assistant",
      ]);
    });

    describe("Claude SDK feed", () => {
      const answeringPacer = {
        mark: () => 0,
        waitForAnswer: async () => "answered",
      };

      async function feed(events: QueuedMessage[]): Promise<{ prompts: string[]; session: ActiveSession }> {
        const provider = new ClaudeProvider(dbManager, sessionManagerYielding(events)) as any;
        const session = makeSession();
        const prompts: string[] = [];
        const generator = provider.createMessageGenerator(
          session,
          { lastCwd: undefined },
          { current: null },
          undefined,
          undefined,
          answeringPacer,
        );
        for await (const message of generator) prompts.push(String(message.message.content));
        return { prompts, session };
      }

      it("yields nothing for a prompt with no tool event behind it", async () => {
        const { prompts } = await feed([]);
        expect(prompts).toHaveLength(0);
      });

      it("sends the prompt with the first tool event as one message", async () => {
        const { prompts, session } = await feed([readEvent("src/router.ts"), readEvent("src/login.ts")]);

        expect(prompts).toHaveLength(2);
        expect(prompts[0]).toContain(`<user_request>${PROMPT}</user_request>`);
        expect(prompts[0]).toContain("src/router.ts");
        expect(prompts[1]).not.toContain("<user_request>");
        expect(prompts[1]).toContain("src/login.ts");
        expect(session.lastGeneratorSource).toBe("ingest");
      });

      it("sends the prompt with a summary when no tool event came first", async () => {
        const { prompts } = await feed([summarizeEvent]);

        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain(`<user_request>${PROMPT}</user_request>`);
        expect(prompts[0]).toContain("<summary>");
      });

      it("CLAUDE_MEM_OBSERVE_BARE_PROMPTS=true restores the separate prompt turn", async () => {
        process.env.CLAUDE_MEM_OBSERVE_BARE_PROMPTS = "true";
        const { prompts } = await feed([readEvent("src/router.ts")]);

        expect(prompts).toHaveLength(2);
        expect(prompts[0]).toContain(`<user_request>${PROMPT}</user_request>`);
        expect(prompts[0]).not.toContain("src/router.ts");
        expect(prompts[1]).toContain("src/router.ts");
      });
    });
  });
});

describe("observer-disable-boundary.test.ts", () => {
  function makeDbManager(): DatabaseManager {
    return {
      getSessionById: () => ({
        content_session_id: "content-disabled",
        project: "project",
        platform_source: "claude",
        user_prompt: "do the thing",
        memory_session_id: null,
      }),
      getSessionStore: () => ({
        getPromptNumberFromUserPrompts: () => 1,
      }),
      getChromaSync: () => undefined,
    } as unknown as DatabaseManager;
  }

  afterEach(() => {
    mock.restore();
  });

  describe("observer disable at a live generator boundary", () => {
    it("drops queued work before yielding another provider turn", async () => {
      const enabled = SettingsDefaultsManager.getAllDefaults();
      const loadSettings = spyOn(SettingsDefaultsManager, "loadFromFile").mockReturnValue(enabled);
      spyOn(logger, "info").mockImplementation(() => {});

      const manager = new SessionManager(makeDbManager());
      manager.initializeSession(71, "do the thing", 1);
      manager.queueObservation(71, {
        tool_name: "Read",
        tool_input: {},
        tool_response: {},
        prompt_number: 1,
        toolUseId: "tool-1",
      });
      manager.queueObservation(71, {
        tool_name: "Read",
        tool_input: {},
        tool_response: {},
        prompt_number: 1,
        toolUseId: "tool-2",
      });

      const iterator = manager.getMessageIterator(71);
      expect((await iterator.next()).done).toBe(false);
      await manager.confirmClaimedMessages(71);

      loadSettings.mockReturnValue({
        ...enabled,
        CLAUDE_MEM_OBSERVER_ENABLED: "false",
      });

      expect((await iterator.next()).done).toBe(true);
      expect(manager.getMessageBuffer().getPendingCount(71)).toBe(0);
    });
  });
});

describe("observer-disable-paid-budget.test.ts", () => {
  class LocalProvider extends OpenRouterProvider {
    protected getConfig() {
      return {
        apiKey: "fixture-key",
        apiKeys: ["fixture-key"],
        model: "fixture-model",
        fallbackModels: [],
        apiUrl: "http://127.0.0.1",
      } as never;
    }
    protected async resolveContextWindow() {
      return 128_000;
    }
    ask(url: string, budget: PaidSendBudget) {
      return this.query(
        [{ role: "user", content: "observe this" }],
        {
          apiKey: "fixture-key",
          apiKeys: ["fixture-key"],
          model: "fixture-model",
          fallbackModels: [],
          apiUrl: url,
        } as never,
        undefined,
        5_000,
        budget,
      );
    }
  }

  afterEach(() => {
    mock.restore();
  });

  describe("observer disable preserves spent-batch identity", () => {
    for (const boundary of ["route", "iterator", "init"] as const) {
      it(`does not resend old tool IDs after disable/re-enable at the ${boundary} boundary`, async () => {
        const enabled = {
          ...SettingsDefaultsManager.getAllDefaults(),
          CLAUDE_MEM_OBSERVE_BARE_PROMPTS: boundary === "init" ? "true" : "false",
        };
        const settings = spyOn(SettingsDefaultsManager, "loadFromFile").mockReturnValue(enabled);
        spyOn(contextGenerator, "generateContext").mockResolvedValue("");
        ModeManager.getInstance().loadMode("code");
        for (const level of ["info", "warn", "error"] as const) spyOn(logger, level).mockImplementation(() => {});
        const db = {
          getSessionById: () => ({
            content_session_id: "content-disabled",
            project: "project",
            platform_source: "claude",
            user_prompt: "prompt",
            memory_session_id: "memory-disabled",
          }),
          getSessionStore: () => ({ getPromptNumberFromUserPrompts: () => 1 }),
          getChromaSync: () => undefined,
        };
        const manager = new SessionManager(db as never);
        const session = manager.initializeSession(71, "prompt", 1);
        const buffer = manager.getMessageBuffer();
        const enqueue = (toolUseId: string) =>
          manager.queueObservation(71, {
            tool_name: "Read",
            tool_input: {},
            tool_response: {},
            prompt_number: 1,
            toolUseId,
          });
        let sends = 0;
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch() {
            sends++;
            return sends <= 2
              ? new Response("ambiguous upstream failure", { status: 503 })
              : Response.json({
                  choices: [
                    {
                      message: { content: "<observation/>" },
                      finish_reason: "stop",
                    },
                  ],
                });
          },
        });
        const provider = new LocalProvider(db as never, manager);
        try {
          const confirmed = enqueue("confirmed");
          expect(manager.claimNextObservation(71, () => true)?._persistentId).toBe(confirmed);
          await manager.confirmClaimedMessages(71);

          const paid = enqueue("paid");
          expect(manager.claimNextObservation(71, () => true)?._persistentId).toBe(paid);
          const budget = paidSendBudgetForClaimedBatch(session)!;
          await expect(provider.ask(server.url.href, budget)).rejects.toThrow();
          await expect(provider.ask(server.url.href, budget)).rejects.toThrow();
          expect(sends).toBe(2);
          expect(budget.hasRemainingPaidSend()).toBe(false);
          expect(manager.parkBatchOnSpentPaidSendBudget(session)).toEqual([paid]);
          await manager.resetProcessingToPending(71);

          const inflight = boundary === "route" ? enqueue("inflight") : undefined;
          if (inflight) expect(manager.claimNextObservation(71, () => true)?._persistentId).toBe(inflight);
          enqueue("unsent");
          settings.mockReturnValue({
            ...enabled,
            CLAUDE_MEM_OBSERVER_ENABLED: "false",
          });
          if (boundary === "route") {
            const routes = new SessionRoutes(
              manager,
              {} as never,
              {} as never,
              {} as never,
              {} as never,
              {} as never,
              {} as never,
            );
            await routes.ensureGeneratorRunning(71, "observation");
            expect(buffer.getMessagesByIds(71, [inflight!])).toHaveLength(1);
            await manager.confirmClaimedMessages(71);
          } else {
            // Drive the provider and the runner's finally, not just next() on
            // the iterator: an ordinary exit would dispose the session's dedup.
            const finalizeSession = mock(async () => {});
            const resume = mock(async () => {});
            const discard = spyOn(manager, "clearPendingForSession");
            await startGeneratorWithProvider(session, "openrouter", "observation", null, {
              sessionManager: manager,
              openRouterAgent: provider,
              workerService: {} as never,
              sdkAgent: {} as never,

              completionHandler: { finalizeSession } as never,
              ensureGeneratorRunning: resume,
              maybeSelfHealStaleClaudeSpawn: () => false,
            });
            await session.generatorPromise;
            expect(discard).toHaveBeenCalledTimes(1);
            expect(manager.getSession(71) === session).toBe(true);
            expect(finalizeSession).not.toHaveBeenCalled();
            expect(resume).not.toHaveBeenCalled();
            expect(session.generatorPromise).toBeNull();
            expect(session.currentProvider).toBeNull();
            expect(session.pausedReason).toBe(CAPTURE_DISABLED_ABORT_REASON);
            expect(normalizeAbortReason(session.pausedReason)).toBe(CAPTURE_DISABLED_ABORT_REASON);
            expect(manager.getResumableSessionIds(true)).toEqual([]);
            session.abortController = new AbortController();
          }

          settings.mockReturnValue(enabled);
          expect(buffer.getPendingCount(71)).toBe(0);
          expect(enqueue("confirmed")).toBe(0);
          expect(enqueue("paid")).toBe(0);
          expect(enqueue("unsent")).toBe(0);
          if (inflight) expect(enqueue("inflight")).toBe(0);
          expect(manager.claimNextObservation(71, () => true)).toBeNull();
          expect(sends).toBe(2);

          const fresh = enqueue("fresh");
          expect(fresh).toBeGreaterThan(0);
          expect(manager.claimNextObservation(71, () => true)?._persistentId).toBe(fresh);
          const freshBudget = paidSendBudgetForClaimedBatch(session)!;
          expect(freshBudget).not.toBe(budget);
          expect((await provider.ask(server.url.href, freshBudget)).content).toBe("<observation/>");
          expect(sends).toBe(3);
          // A real session end still forgets its identities; disabling capture
          // must not change explicit disposal into a permanent receipt cache.
          manager.removeSessionImmediate(71);
          expect(manager.getSession(71)).toBeUndefined();
          expect(buffer.enqueue(71, { type: "observation", toolUseId: "paid" })).toBeGreaterThan(0);
        } finally {
          session.abortController.abort();
          buffer.dispose(71);
          server.stop(true);
        }
      });
    }
  });
});

describe("observer-image-strip-live-path.test.ts", () => {
  // The image sanitizer (#3730) is shape-based, so it only works on parsed JSON.

  // On the real path it never got any: the ingest boundary stores a tool payload

  // as JSON *text*, so every provider hands the stripper a string, and a string

  // is returned untouched. The existing coverage builds the field itself, single

  // encoded, and therefore passes while production ships the whole image.

  //

  // These tests go through `ingestObservation` and then build the prompt the way

  // a provider does, so the encoding is the real one. Two things are pinned: the

  // bytes never reach the compressor model (the expensive half — #3606 measured

  // 225k-501k input tokens per condense of a video frame), and they never reach

  // the prompt.

  const BASE64 = "iVBORw0KGgoAAAANSUhEUg" + "A".repeat(300_000);

  // Structure of a real Claude Code Read image result: the MIME is `file.type`

  // (not `file.media_type`), with originalSize and dimensions beside the bytes.

  const realReadImageResult = (base64: string) => ({
    type: "image",
    file: {
      base64,
      type: "image/png",
      originalSize: 225_016,
      dimensions: {
        originalWidth: 1440,
        originalHeight: 900,
        displayWidth: 1440,
        displayHeight: 900,
      },
    },
  });

  /** Post one observation through the HTTP ingest route and return what was queued. */

  async function ingest(toolName: string, toolInput: unknown, toolResponse: unknown) {
    let queued: any;
    setIngestContext({
      dbManager: {
        getSessionStore: () => ({
          createSDKSession: () => 1,
          setSessionCwd: () => {},
          getPromptNumberFromUserPrompts: () => 1,
          getUserPrompt: () => "public fixture",
          isSessionDeleted: () => false,
          isBeforeSessionDeletion: () => false,
          hasCommittedToolUse: () => false,
        }),
      } as any,
      sessionManager: {
        queueObservation: async (_id: number, observation: any) => {
          queued = observation;
        },
      } as any,
      eventBroadcaster: { broadcastObservationQueued: () => {} } as any,
      ensureGeneratorRunning: async () => {},
    });
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      res.end(JSON.stringify(await ingestObservation(JSON.parse(body))));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const response = await fetch(`http://127.0.0.1:${port}/observation`, {
        method: "POST",
        body: JSON.stringify({
          contentSessionId: `image-strip-${toolName}`,
          toolName,
          toolInput,
          toolResponse,
          cwd: "/fixture",
        }),
      });
      expect(((await response.json()) as any).ok).toBe(true);
      return queued;
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  /** Run a queued observation the rest of the way: condense pass, then prompt. */

  async function observe(queued: any) {
    const compressed: string[] = [];
    const optimized = await optimizeObservationFields(
      { toolInput: queued.tool_input, toolOutput: queued.tool_response },
      async (text: string) => {
        compressed.push(text);
        return null;
      },
      { sessionDbId: 1, toolName: queued.tool_name },
    );
    const prompt = buildObservationPrompt({
      id: 0,
      tool_name: queued.tool_name,
      tool_input: JSON.stringify(optimized.toolInput),
      tool_output: JSON.stringify(optimized.toolOutput),
      created_at_epoch: Date.now(),
      cwd: queued.cwd,
    });
    return { prompt, compressed };
  }

  describe("observer image stripping on the real ingest path (#3606)", () => {
    test("a Read of an image file sends no base64 to the compressor or the prompt", async () => {
      // Claude Code returns an image file in this shape: `file.base64`, not
      // `source.data`, so the Anthropic branch of the stripper never matched it.
      const queued = await ingest("Read", { file_path: "/frames/0001.png" }, realReadImageResult(BASE64));
      const { prompt, compressed } = await observe(queued);

      expect(compressed).toEqual([]);
      expect(prompt).not.toContain("iVBORw0KGgo");
      expect(/A{200,}/.test(prompt)).toBe(false);
      // The text signal beside the bytes survives to the observer.
      expect(prompt).toContain("image/png");
      expect(prompt).toContain("originalWidth");
      expect(prompt).not.toContain('reason="oversize"');
      expect(prompt.length).toBeLessThan(4_000);
    });

    test("an Anthropic image block sends no base64 to the compressor or the prompt", async () => {
      // This shape the stripper does know. It still shipped whole, because the
      // ingest boundary had already turned the payload into a string.
      const queued = await ingest(
        "mcp__claude-in-chrome__computer",
        { action: "screenshot" },
        {
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: BASE64 },
            },
          ],
        },
      );
      const { prompt, compressed } = await observe(queued);

      expect(compressed).toEqual([]);
      expect(prompt).not.toContain("iVBORw0KGgo");
      expect(/A{200,}/.test(prompt)).toBe(false);
    });

    test("says what it withheld, and keeps the text beside the image", async () => {
      const queued = await ingest(
        "mcp__claude-in-chrome__computer",
        { action: "screenshot" },
        {
          content: [
            {
              type: "text",
              text: "Took a screenshot of the viewport at 1280x720.",
            },
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: BASE64 },
            },
          ],
        },
      );
      const { prompt } = await observe(queued);

      expect(prompt).toContain("Took a screenshot of the viewport at 1280x720.");
      expect(prompt).toContain("image data withheld from the observer");
      expect(prompt).toContain(String(BASE64.length));
      expect(prompt).toContain("image/png");
    });

    test("oversized text still goes to the compressor — the condense pass is untouched", async () => {
      // Over the field cap, under the fallback window's condense ceiling.
      const wall = "error: cannot open file\n".repeat(8_000);
      const queued = await ingest("Bash", { command: "make" }, { stdout: wall });
      const { compressed } = await observe(queued);

      expect(compressed.length).toBe(1);
      expect(compressed[0]).toContain("error: cannot open file");
    });

    test("a url-backed image is left alone — it is short and it carries signal", async () => {
      const queued = await ingest(
        "Read",
        { file_path: "/frames/0001.png" },
        {
          type: "image",
          source: { type: "url", url: "https://example.test/frame.png" },
        },
      );
      const { prompt } = await observe(queued);

      expect(prompt).toContain("https://example.test/frame.png");
      expect(prompt).not.toContain("image data withheld from the observer");
    });

    test("a provider that runs no condense pass still strips", async () => {
      // ClaudeProvider skips optimizeObservationFields when it has no field
      // compressor, and hands the queued payload straight to the prompt. That
      // is the double-encoded string, so the prompt build has to be able to
      // strip it on its own.
      const queued = await ingest("Read", { file_path: "/frames/0001.png" }, realReadImageResult(BASE64));
      const prompt = buildObservationPrompt({
        id: 0,
        tool_name: queued.tool_name,
        tool_input: JSON.stringify(queued.tool_input),
        tool_output: JSON.stringify(queued.tool_response),
        created_at_epoch: Date.now(),
        cwd: queued.cwd,
      });

      expect(prompt).not.toContain("iVBORw0KGgo");
      expect(/A{200,}/.test(prompt)).toBe(false);
      expect(prompt).toContain("image data withheld from the observer");
    });

    test("a payload with no image keeps the encoding it arrived with", async () => {
      // Stripping must not quietly re-encode every observation in the product
      // on its way past: only a field that actually had an image in it changes.
      const queued = await ingest("Bash", { command: "git status" }, { stdout: "nothing to commit" });
      const optimized = await optimizeObservationFields(
        { toolInput: queued.tool_input, toolOutput: queued.tool_response },
        async () => null,
        { sessionDbId: 1, toolName: queued.tool_name },
      );

      expect(optimized.toolInput).toBe(queued.tool_input);
      expect(optimized.toolOutput).toBe(queued.tool_response);
    });

    test("a browser-automation result sends no base64 to the compressor or the prompt", async () => {
      // The shapes measured on a live install: an MCP image block with the bytes
      // on the block itself, and a screenshot data URL in an ordinary object.
      // The response arrives as JSON text, so the stored field is encoded twice.
      const response = JSON.stringify({
        content: [
          { type: "text", text: 'Browser tab: 1, Title: "katalog"' },
          {
            type: "image",
            data: BASE64,
            mimeType: "image/png",
            _meta: { "codex/imageDetail": "original" },
          },
        ],
        isError: false,
        _meta: {
          "codex/toolSurface": {
            screenshot: {
              pageUrl: "http://127.0.0.1:8765/",
              tabId: "1",
              url: "data:image/jpeg;base64," + BASE64,
            },
          },
        },
      });
      const queued = await ingest("mcp__cua_repl__js", { code: "await tab.screenshot()" }, response);
      const { prompt, compressed } = await observe(queued);

      expect(compressed).toEqual([]);
      expect(prompt).not.toContain("iVBORw0KGgo");
      expect(/A{200,}/.test(prompt)).toBe(false);
      expect(prompt).toContain("Browser tab: 1");
      expect(prompt).toContain("http://127.0.0.1:8765/");
      expect(prompt).not.toContain('reason="oversize"');
    });

    test("an image block with no inlined bytes is left alone", async () => {
      const queued = await ingest(
        "Read",
        { file_path: "/frames/0001.png" },
        { type: "image", file: { path: "/frames/0001.png" } },
      );
      const { prompt } = await observe(queued);

      expect(prompt).toContain("/frames/0001.png");
      expect(prompt).not.toContain("image data withheld from the observer");
    });
  });
});

describe("observer-no-backlog.test.ts", () => {
  afterEach(() => mock.restore());

  const observation = (id: string) => ({
    type: "observation" as const,
    tool_name: "Read",
    toolUseId: id,
  });

  describe("live observer has no replay debt", () => {
    it("drops quota/auth work across 25 sessions and has nothing to drain three days later", async () => {
      const manager = new SessionManager({
        getSessionById: (id: number) => ({
          content_session_id: `${id}`,
          project: "test",
        }),
      } as any);
      const completion = { finalizeSession: mock(async () => {}) };
      for (let id = 1; id <= 25; id++) {
        const session = manager.initializeSession(id, "prompt", 1);
        session.earliestPendingTimestamp = 123;
        for (let event = 0; event < 51; event++) manager.getMessageBuffer().enqueue(id, observation(`${event}`));
        await handleGeneratorExit(session, id % 2 ? "quota:observer_text" : "auth:observer_text", {
          sessionManager: manager,
          completionHandler: completion as any,
        });
        expect(session.earliestPendingTimestamp).toBeNull();
      }
      expect(manager.getTotalQueueDepth()).toBe(0);
      const now = Date.now();
      spyOn(Date, "now").mockReturnValue(now + 3 * 24 * 60 * 60_000);
      expect(manager.getResumableSessionIds(true)).toEqual([]);
      expect(manager.getTotalQueueDepth()).toBe(0);
      // Fresh work is still admitted after the outage; old inputs are absent.
      manager.getMessageBuffer().enqueue(1, observation("fresh"));
      expect(manager.getMessageBuffer().peekTypes(1)).toHaveLength(1);
      expect(completion.finalizeSession).not.toHaveBeenCalled();
    });

    it("keeps dedup when quota or auth discards work, so a hook replay is not paid for again", async () => {
      const manager = new SessionManager({
        getSessionById: (id: number) => ({
          content_session_id: `${id}`,
          project: "test",
        }),
      } as any);
      const completion = { finalizeSession: mock(async () => {}) };
      for (const reason of ["quota:observer_text", "auth:observer_text"]) {
        const id = reason.startsWith("quota") ? 41 : 42;
        const session = manager.initializeSession(id, "prompt", 1);
        expect(manager.getMessageBuffer().enqueue(id, observation("replayed"))).toBeGreaterThan(0);
        await handleGeneratorExit(session, reason, {
          sessionManager: manager,
          completionHandler: completion as any,
        });
        expect(manager.getMessageBuffer().getPendingCount(id)).toBe(0);
        // The same tool use arriving again (hook retry, transcript replay) is suppressed.
        expect(manager.getMessageBuffer().enqueue(id, observation("replayed"))).toBe(0);
        expect(manager.getMessageBuffer().enqueue(id, observation("fresh"))).toBeGreaterThan(0);
      }
    });

    it("forgets the claim timestamp when claims are released, since released work can expire unsent", async () => {
      const manager = new SessionManager({
        getSessionById: (id: number) => ({
          content_session_id: `${id}`,
          project: "test",
        }),
      } as any);
      const session = manager.initializeSession(51, "prompt", 1);
      manager.getMessageBuffer().enqueue(51, observation("claimed"), 1_000);
      expect(manager.claimNextObservation(51, () => true)).not.toBeNull();
      expect(session.earliestPendingTimestamp).toBe(1_000);
      await manager.resetProcessingToPending(51);
      expect(session.claimedMessageIds).toEqual([]);
      expect(session.earliestPendingTimestamp).toBeNull();
    });

    it("bounds both a single session and the aggregate pending buffer", () => {
      const buffer = new SessionMessageBuffer();
      for (let i = 0; i < LIVE_OBSERVER_MAX_SESSION_MESSAGES; i++)
        expect(buffer.enqueue(1, observation(`${i}`))).toBeGreaterThan(0);
      expect(buffer.enqueue(1, observation("over-session-limit"))).toBe(0);
      for (let i = buffer.getTotalDepth(); i < LIVE_OBSERVER_MAX_TOTAL_MESSAGES; i++)
        buffer.enqueue(i + 2, observation(`${i}`));
      expect(buffer.getTotalDepth()).toBe(LIVE_OBSERVER_MAX_TOTAL_MESSAGES);
      expect(buffer.enqueue(9999, observation("over-global-limit"))).toBe(0);
    });

    it("expires unsent work before dispatch but lets an in-flight request finish", () => {
      const now = Date.now();
      const clock = spyOn(Date, "now").mockReturnValue(now);
      const buffer = new SessionMessageBuffer();
      const paidId = buffer.enqueue(1, observation("paid"));
      buffer.enqueue(1, observation("unsent"));
      expect(buffer.claimNextMatching(1, () => true)?._persistentId).toBe(paidId);
      clock.mockReturnValue(now + LIVE_OBSERVER_MAX_AGE_MS);
      expect(buffer.claimNextMatching(1, () => true)).toBeNull();
      expect(buffer.getPendingCount(1)).toBe(1);
      expect(buffer.confirm(paidId)).toBe(1);
      expect(buffer.getPendingCount(1)).toBe(0);
    });

    it("does not re-yield an expired failed batch when claims reset", () => {
      const now = Date.now();
      const clock = spyOn(Date, "now").mockReturnValue(now);
      const buffer = new SessionMessageBuffer();
      buffer.enqueue(1, observation("failed"));
      buffer.claimNextMatching(1, () => true);
      clock.mockReturnValue(now + LIVE_OBSERVER_MAX_AGE_MS);
      buffer.resetClaimed(1);
      expect(buffer.claimNextMatching(1, () => true)).toBeNull();
      expect(buffer.getPendingCount(1)).toBe(0);
    });
  });
});

describe("observer-system-anchor.test.ts", () => {
  // #3868: an observer generation's framing prompt (instructions + output schema)

  // goes out as the system message, with the user's request as the first user

  // turn; every HTTP request carries the configured output-token cap; and the

  // provider's finish reason reaches the drop log so a truncation is named.

  const CODE_MODE = JSON.parse(readFileSync(join(import.meta.dir, "../../modes/code.json"), "utf8")) as ModeConfig;

  const INIT_PROMPT = buildInitPrompt("test-project", "content-3868", "fix the login redirect", CODE_MODE, "");

  const FRAMING: ConversationMessage = {
    role: "user",
    content: INIT_PROMPT,
    framing: true,
  };

  const { instructions: INSTRUCTIONS, userRequest: USER_REQUEST } = splitFramingPrompt(INIT_PROMPT);

  const OPENROUTER_CONFIG = {
    apiKey: "test-key",
    model: "test/model",
    fallbackModels: [],
    apiUrl: "https://openrouter.ai/api/v1/chat/completions",
  };

  // '' means unset; any other value (even null, [] or {}) is written to settings as-is.

  let outputTokensSetting: unknown = "";

  let spies: ReturnType<typeof spyOn>[] = [];

  beforeEach(() => {
    outputTokensSetting = "";
    spies = [
      spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
        ...SettingsDefaultsManager.getAllDefaults(),
        ...(outputTokensSetting !== "" ? { CLAUDE_MEM_OBSERVER_MAX_OUTPUT_TOKENS: outputTokensSetting } : {}),
      })),
    ];
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    mock.restore();
  });

  function chatResponse(content: string, finishReason = "stop"): Response {
    return new Response(
      JSON.stringify({
        model: "test/model",
        choices: [{ message: { content }, finish_reason: finishReason }],
        usage: { prompt_tokens: 900, completion_tokens: 40, total_tokens: 940 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }

  function sentBodies(fetchSpy: ReturnType<typeof spyOn>): Array<Record<string, any>> {
    return fetchSpy.mock.calls.map((call: unknown[]) => JSON.parse(String((call[1] as RequestInit).body)));
  }

  describe("splitFramingPrompt", () => {
    it("separates the instructions from the user-request block of an init prompt", () => {
      expect(USER_REQUEST).toContain("<user_request>fix the login redirect</user_request>");
      expect(USER_REQUEST).toStartWith("<observed_from_primary_session>");
      expect(INSTRUCTIONS).not.toContain("<user_request>");
      // The output schema stays with the instructions.
      expect(INSTRUCTIONS).toContain("<observation>");
    });

    it("splits a continuation prompt the same way", () => {
      const continuation = splitFramingPrompt(
        buildContinuationPrompt("keep going", 3, "content-3868", CODE_MODE, "Earlier: fixed the parser."),
      );
      expect(continuation.userRequest).toContain("<user_request>keep going</user_request>");
      expect(continuation.instructions).toContain("Earlier: fixed the parser.");
      expect(continuation.instructions).not.toContain("<user_request>");
    });

    it("leaves a prompt without a request block whole", () => {
      expect(splitFramingPrompt("Condense the tool payload below.")).toEqual({
        instructions: "Condense the tool payload below.",
        userRequest: null,
      });
    });
  });

  class TestOpenRouterProvider extends OpenRouterProvider {
    buildMessages(history: ConversationMessage[]) {
      return (
        this as unknown as {
          conversationToOpenAIMessages(history: ConversationMessage[]): unknown;
        }
      ).conversationToOpenAIMessages(history);
    }

    runQuery(history: ConversationMessage[]) {
      return this.query(history, OPENROUTER_CONFIG as never);
    }
  }

  describe("OpenRouter requests anchor the framing prompt as the system message", () => {
    const provider = new TestOpenRouterProvider({} as never, {} as never);

    it("a generator start marks its init prompt as the framing prompt", () => {
      const session = {
        sessionDbId: 3868,
        conversationHistory: [],
      } as unknown as ActiveSession;
      openObserverGeneration(session, INIT_PROMPT);
      expect(session.conversationHistory).toEqual([FRAMING]);
    });

    it("sends the init request as system instructions plus the user request, never system-only", () => {
      expect(provider.buildMessages([FRAMING])).toEqual([
        { role: "system", content: INSTRUCTIONS },
        { role: "user", content: USER_REQUEST },
      ]);
    });

    it("keeps the anchor and role alternation on every later request", () => {
      expect(
        provider.buildMessages([
          FRAMING,
          { role: "assistant", content: "ready" },
          { role: "user", content: "observation 1" },
        ]),
      ).toEqual([
        { role: "system", content: INSTRUCTIONS },
        { role: "user", content: USER_REQUEST },
        { role: "assistant", content: "ready" },
        { role: "user", content: "observation 1" },
      ]);
    });

    it("merges the user request with the first observation when the init reply was empty", () => {
      expect(provider.buildMessages([FRAMING, { role: "user", content: "observation 1" }])).toEqual([
        { role: "system", content: INSTRUCTIONS },
        { role: "user", content: `${USER_REQUEST}\n\nobservation 1` },
      ]);
    });

    it("sends a standalone request (no framing prompt) exactly as before", () => {
      expect(provider.buildMessages([{ role: "user", content: "Condense the tool payload below." }])).toEqual([
        { role: "user", content: "Condense the tool payload below." },
      ]);
    });
  });

  // A provider prompt cache (OpenRouter, the cmem.ai gateway) hits only on a

  // byte-identical prefix. Whatever differs between sessions (project, date,

  // prior context, the continuation greeting) must follow the fixed observer

  // instructions, or no two sessions share a cached start.

  describe("every observer system message opens with the same fixed instructions", () => {
    const provider = new TestOpenRouterProvider({} as never, {} as never);

    /** The fixed pieces in prompt order; the observation schema's footer closes the block. */
    const FIXED_PIECES = [
      "system_identity",
      "observer_role",
      "spatial_awareness",
      "recording_focus",
      "skip_guidance",
      "output_format_header",
      "type_guidance",
      "field_guidance",
      "concept_guidance",
      "footer",
    ] as const;

    const BRIEFING_A =
      "# [acme-api] recent context, 2026-10-04 2:18pm PDT\nMode: Code Development (code)\n\n111 2:18p Fixed the auth redirect loop";
    const BRIEFING_B =
      "# [billing-web] recent context, 2026-10-05 9:02am PDT\nMode: Code Development (code)\n\n7 9:02a Traced the invoice rounding to toFixed(2)";

    /** The messages a provider sends for a generation opened on `day`. */
    function requestOn(day: string, framingPrompt: () => string): OpenAIChatMessage[] {
      setSystemTime(new Date(`${day}T12:00:00Z`));
      try {
        return provider.buildMessages([
          { role: "user", content: framingPrompt(), framing: true },
        ]) as OpenAIChatMessage[];
      } finally {
        setSystemTime();
      }
    }

    const initA = () =>
      requestOn("2026-10-04", () =>
        buildInitPrompt("acme-api", "content-a", "fix the login redirect", CODE_MODE, BRIEFING_A),
      );
    const initB = () =>
      requestOn("2026-10-05", () =>
        buildInitPrompt("billing-web", "content-b", "why are invoices off by a cent?", CODE_MODE, BRIEFING_B),
      );
    const continuationB = () =>
      requestOn("2026-10-05", () =>
        buildContinuationPrompt("now add a regression test", 4, "content-b", CODE_MODE, BRIEFING_B),
      );

    function systemOf(request: OpenAIChatMessage[]): string {
      expect(request[0].role).toBe("system");
      return request[0].content;
    }

    function sharedStart(a: string, b: string): string {
      let length = 0;
      while (length < a.length && length < b.length && a[length] === b[length]) length++;
      return a.slice(0, length);
    }

    function fixedBlockEnd(system: string): number {
      const footer = CODE_MODE.prompts.footer;
      return system.indexOf(footer) + footer.length;
    }

    function expectWholeFixedBlockShared(a: string, b: string): void {
      const shared = sharedStart(a, b);
      expect(FIXED_PIECES.filter((key) => !shared.includes(CODE_MODE.prompts[key]))).toEqual([]);
      expect(shared.length).toBeGreaterThanOrEqual(fixedBlockEnd(a));
    }

    it("two sessions share the whole fixed block across their init generations", () => {
      expectWholeFixedBlockShared(systemOf(initA()), systemOf(initB()));
    });

    it("an init and a continuation generation share it too", () => {
      expectWholeFixedBlockShared(systemOf(initA()), systemOf(continuationB()));
    });

    it("sends the per-session text after the block and the dated request as the first user turn", () => {
      const init = initA();
      const continuation = continuationB();
      const initSystem = systemOf(init);
      const continuationSystem = systemOf(continuation);

      expect(initSystem.indexOf(BRIEFING_A)).toBeGreaterThan(fixedBlockEnd(initSystem));
      expect(continuationSystem.indexOf(CODE_MODE.prompts.continuation_greeting)).toBeGreaterThan(
        fixedBlockEnd(continuationSystem),
      );
      expect(continuationSystem.indexOf(BRIEFING_B)).toBeGreaterThan(fixedBlockEnd(continuationSystem));
      expect(init[1].content).toContain("<requested_at>2026-10-04</requested_at>");
      expect(continuation[1].content).toContain("<requested_at>2026-10-05</requested_at>");
    });
  });

  describe("CLAUDE_MEM_OBSERVER_MAX_OUTPUT_TOKENS", () => {
    it("defaults to 4096 and accepts only complete integers inside the bounds", () => {
      expect(resolveObserverMaxOutputTokens()).toBe(DEFAULT_OBSERVER_MAX_OUTPUT_TOKENS);
      outputTokensSetting = "8192";
      expect(resolveObserverMaxOutputTokens()).toBe(8192);
      for (const invalid of ["2k", "100", "9999999", "-1", "4096.5"]) {
        outputTokensSetting = invalid;
        expect(resolveObserverMaxOutputTokens()).toBe(DEFAULT_OBSERVER_MAX_OUTPUT_TOKENS);
      }
    });

    it("reports a typed cap it ignores, once per value, instead of falling back silently", () => {
      const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        outputTokensSetting = "";
        resolveObserverMaxOutputTokens();
        expect(warnSpy).not.toHaveBeenCalled();
        outputTokensSetting = "128";
        resolveObserverMaxOutputTokens();
        resolveObserverMaxOutputTokens();
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(String(warnSpy.mock.calls[0][1])).toContain('Ignoring CLAUDE_MEM_OBSERVER_MAX_OUTPUT_TOKENS "128"');
        outputTokensSetting = "3k";
        resolveObserverMaxOutputTokens();
        expect(warnSpy).toHaveBeenCalledTimes(2);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("reports a cap of the wrong JSON type (null, [], {}) instead of falling back silently", () => {
      const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        for (const [wrongType, shown] of [
          [null, "null"],
          [[], "[]"],
          [{}, "{}"],
        ] as const) {
          warnSpy.mockClear();
          outputTokensSetting = wrongType;
          expect(resolveObserverMaxOutputTokens()).toBe(DEFAULT_OBSERVER_MAX_OUTPUT_TOKENS);
          expect(warnSpy).toHaveBeenCalledTimes(1);
          expect(String(warnSpy.mock.calls[0][1])).toContain(`Ignoring CLAUDE_MEM_OBSERVER_MAX_OUTPUT_TOKENS ${shown}`);
        }
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("reaches OpenRouter as max_tokens, and as max_completion_tokens on the compatibility retry", async () => {
      outputTokensSetting = "2048";
      let call = 0;
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
        call += 1;
        if (call === 1) {
          return new Response(
            JSON.stringify({
              error: {
                message:
                  "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
                type: "invalid_request_error",
                param: "max_tokens",
                code: "unsupported_parameter",
              },
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        return chatResponse("<observation><type>bugfix</type></observation>");
      }) as unknown as typeof fetch);

      try {
        await new TestOpenRouterProvider({} as never, {} as never).runQuery([FRAMING]);

        const [first, retry] = sentBodies(fetchSpy);
        expect(first.max_tokens).toBe(2048);
        expect(first.messages[0]).toEqual({
          role: "system",
          content: INSTRUCTIONS,
        });
        expect(retry.max_completion_tokens).toBe(2048);
        expect(retry).not.toHaveProperty("max_tokens");
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it("is the cap the cut-off warning names, and the finish reason travels with the result", async () => {
      outputTokensSetting = "2048";
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () =>
        chatResponse("<observation><type>bugfix</type><title>cut", "length")) as unknown as typeof fetch);
      const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});

      try {
        const result = await new TestOpenRouterProvider({} as never, {} as never).runQuery([FRAMING]);

        expect(result.finishReason).toBe("length");
        expect(warnSpy).toHaveBeenCalledWith(
          "SDK",
          "OpenRouter reply was cut off at the output-token limit",
          expect.objectContaining({ maxTokens: 2048 }),
        );
      } finally {
        fetchSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });
  });

  describe("the drop log names a truncated reply", () => {
    function makeSession(): ActiveSession {
      return {
        sessionDbId: 3868,
        contentSessionId: "content-3868",
        memorySessionId: "mem-3868",
        project: "test-project",
        platformSource: "claude",
        userPrompt: "test prompt",
        abortController: new AbortController(),
        generatorPromise: null,
        lastPromptNumber: 2,
        startTime: Date.now(),
        cumulativeInputTokens: 0,
        cumulativeOutputTokens: 0,
        earliestPendingTimestamp: null,
        claimedMessageIds: [1],
        conversationHistory: [],
        currentProvider: "openrouter",
        consecutiveRestarts: 0,
        consecutiveInvalidOutputs: 0,
        consecutiveContextOverflows: 0,
        lastGeneratorActivity: Date.now(),
        lastGeneratorSource: "ingest",
      } as ActiveSession;
    }

    const sessionManager = {
      confirmClaimedMessages: async () => 0,
      resetProcessingToPending: async () => 0,
    };
    const RETRY = "OpenRouter returned non-XML xml response — asking for the queued batch again in a fresh generation";

    it("carries finishReason and truncated for a reply cut off at the cap, then forgets it", async () => {
      const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        const session = makeSession();
        session.lastFinishReason = "length";

        await processAgentResponse(
          "<observation><type>bugfix</type><title>cut",
          session,
          {} as never,
          sessionManager as never,
          undefined,
          0,
          null,
          "OpenRouter",
        );

        expect(warnSpy).toHaveBeenCalledWith(
          "PARSER",
          RETRY,
          expect.objectContaining({ finishReason: "length", truncated: true }),
        );
        expect(session.lastFinishReason).toBeNull();

        // The next reply, from any provider, does not inherit it.
        warnSpy.mockClear();
        session.abortController = new AbortController();
        session.claimedMessageIds = [2];
        await processAgentResponse(
          "<observation><type>bugfix</type><title>cut",
          session,
          {} as never,
          sessionManager as never,
          undefined,
          0,
          null,
          "OpenRouter",
        );
        const retry = warnSpy.mock.calls.find((call: unknown[]) => call[1] === RETRY);
        expect(retry?.[2]).not.toHaveProperty("finishReason");
      } finally {
        warnSpy.mockRestore();
      }
    });
  });
});

describe("observer-usage-visibility.test.ts", () => {
  const mockMode = {
    name: "code",
    prompts: codeMode.prompts,
    observation_types: [{ id: "discovery" }],
    observation_concepts: [],
  };

  function makeSession(overrides: Partial<ActiveSession> = {}): ActiveSession {
    return {
      sessionDbId: 1,
      contentSessionId: "test-session",
      memorySessionId: "mem-session-123",
      project: "test-project",
      platformSource: "claude",
      userPrompt: "test prompt",
      abortController: new AbortController(),
      generatorPromise: null,
      lastPromptNumber: 1,
      startTime: Date.now(),
      cumulativeInputTokens: 0,
      cumulativeOutputTokens: 0,
      earliestPendingTimestamp: null,
      claimedMessageIds: [],
      conversationHistory: [],
      currentProvider: null,
      consecutiveRestarts: 0,
      consecutiveInvalidOutputs: 0,
      lastGeneratorActivity: Date.now(),
      ...overrides,
    };
  }

  /**
   * Every query reports the real prompt/completion split that Gemini
   * (promptTokenCount/candidatesTokenCount) and OpenRouter
   * (prompt_tokens/completion_tokens) both return.
   */

  class RealUsageProvider extends OpenAICompatibleProvider<{
    apiKey: string;
    model: string;
  }> {
    protected readonly providerName = "TestProvider";
    protected readonly syntheticIdPrefix = "test";
    protected readonly forwardEmptyMessageResponse = false;

    constructor(
      dbManager: any,
      sessionManager: any,
      private readonly failOnQuery = false,
    ) {
      super(dbManager, sessionManager);
    }

    protected getConfig() {
      return { apiKey: "test-api-key", model: "session-model" };
    }

    protected missingApiKeyError(): Error {
      return new Error("missing key");
    }

    protected async query(_history: ConversationMessage[]): Promise<ProviderQueryResult> {
      if (this.failOnQuery) {
        throw new Error("gateway exploded");
      }
      return {
        content: "ok",
        tokensUsed: 1000,
        inputTokens: 990,
        outputTokens: 10,
      };
    }

    protected estimateTokens(): number {
      return 0;
    }

    protected buildLastUsage(): ActiveSession["lastUsage"] {
      return null;
    }
  }

  /** The observation turn is billed but empty-bodied (Gemini path). */

  class EmptyObservationUsageProvider extends OpenAICompatibleProvider<{
    apiKey: string;
    model: string;
  }> {
    protected readonly providerName = "TestProvider";
    protected readonly syntheticIdPrefix = "test";
    protected readonly forwardEmptyMessageResponse = false;

    constructor(dbManager: any, sessionManager: any) {
      super(dbManager, sessionManager);
    }

    protected getConfig() {
      return { apiKey: "test-api-key", model: "session-model" };
    }

    protected missingApiKeyError(): Error {
      return new Error("missing key");
    }

    protected async query(_history: ConversationMessage[]): Promise<ProviderQueryResult> {
      return {
        content: "",
        tokensUsed: 1000,
        inputTokens: 990,
        outputTokens: 10,
      };
    }

    protected estimateTokens(): number {
      return 0;
    }

    protected buildLastUsage(): ActiveSession["lastUsage"] {
      return null;
    }
  }

  describe("accumulateObserverUsage", () => {
    it("accumulates the real input/output split instead of a 70/30 estimate", () => {
      const session = makeSession();

      accumulateObserverUsage(session, {
        tokensUsed: 1000,
        inputTokens: 990,
        outputTokens: 10,
      });

      expect(session.cumulativeInputTokens).toBe(990);
      expect(session.cumulativeOutputTokens).toBe(10);
    });

    it("accumulates zero-valued real counts as reported", () => {
      const session = makeSession();

      accumulateObserverUsage(session, {
        tokensUsed: 40,
        inputTokens: 40,
        outputTokens: 0,
      });

      expect(session.cumulativeInputTokens).toBe(40);
      expect(session.cumulativeOutputTokens).toBe(0);
    });

    it("falls back to the 70/30 split when a gateway reports only a bare total", () => {
      const session = makeSession();

      accumulateObserverUsage(session, { tokensUsed: 1000 });

      expect(session.cumulativeInputTokens).toBe(700);
      expect(session.cumulativeOutputTokens).toBe(300);
    });

    it("falls back when only one side of the split is reported (both sides or nothing)", () => {
      const session = makeSession();

      accumulateObserverUsage(session, { tokensUsed: 1000, outputTokens: 10 });

      expect(session.cumulativeInputTokens).toBe(700);
      expect(session.cumulativeOutputTokens).toBe(300);
    });

    it("leaves the counters untouched when the response carries no usage at all", () => {
      const session = makeSession({
        cumulativeInputTokens: 5,
        cumulativeOutputTokens: 2,
      });

      accumulateObserverUsage(session, {});

      expect(session.cumulativeInputTokens).toBe(5);
      expect(session.cumulativeOutputTokens).toBe(2);
    });
  });

  describe("accumulateClaudeUsage", () => {
    it("keeps fresh input plus cache creation in cumulativeInputTokens", () => {
      const session = makeSession();

      accumulateClaudeUsage(session, {
        input_tokens: 12,
        output_tokens: 300,
        cache_creation_input_tokens: 88,
      });

      expect(session.cumulativeInputTokens).toBe(100);
      expect(session.cumulativeOutputTokens).toBe(300);
    });

    it("tracks cache reads separately so discovery_tokens keeps its meaning", () => {
      const session = makeSession();

      accumulateClaudeUsage(session, {
        input_tokens: 12,
        output_tokens: 300,
        cache_read_input_tokens: 84_000,
      });
      accumulateClaudeUsage(session, {
        input_tokens: 12,
        output_tokens: 300,
        cache_read_input_tokens: 86_000,
      });

      expect(session.cumulativeCacheReadTokens).toBe(170_000);
      expect(session.cumulativeInputTokens).toBe(24);
    });
  });

  describe("observerUsageLogFields", () => {
    it("reports both cumulative counters", () => {
      const session = makeSession({
        cumulativeInputTokens: 64_400_000,
        cumulativeOutputTokens: 120_000,
      });

      expect(observerUsageLogFields(session)).toEqual({
        cumulativeInputTokens: 64_400_000,
        cumulativeOutputTokens: 120_000,
      });
    });

    it("adds cumulative cache reads when the provider reported any", () => {
      const session = makeSession({
        cumulativeInputTokens: 900,
        cumulativeOutputTokens: 120,
        cumulativeCacheReadTokens: 21_000_000,
      });

      expect(observerUsageLogFields(session)).toEqual({
        cumulativeInputTokens: 900,
        cumulativeOutputTokens: 120,
        cumulativeCacheReadTokens: 21_000_000,
      });
    });
  });

  describe("OpenAICompatibleProvider observer cost visibility", () => {
    let modeManagerSpy: ReturnType<typeof spyOn>;
    let loadFromFileSpy: ReturnType<typeof spyOn>;
    let successSpy: ReturnType<typeof spyOn>;
    let failureSpy: ReturnType<typeof spyOn>;

    beforeEach(() => {
      modeManagerSpy = spyOn(ModeManager, "getInstance").mockImplementation(
        () =>
          ({
            getActiveMode: () => mockMode,
            loadMode: () => {},
          }) as any,
      );
      loadFromFileSpy = spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
        ...SettingsDefaultsManager.getAllDefaults(),
      }));
      successSpy = spyOn(logger, "success").mockImplementation(() => {});
      failureSpy = spyOn(logger, "failure").mockImplementation(() => {});
    });

    afterEach(() => {
      modeManagerSpy.mockRestore();
      loadFromFileSpy.mockRestore();
      successSpy.mockRestore();
      failureSpy.mockRestore();
      mock.restore();
    });

    it("reports cumulative observer tokens on the session completion line", async () => {
      const provider = new RealUsageProvider(
        {} as any,
        {
          confirmClaimedMessages: async () => 0,
          resetProcessingToPending: async () => 0,
          getMessageIterator: async function* () {
            yield {
              type: "observation",
              tool_name: "Read",
              tool_input: {},
              tool_response: {},
              prompt_number: 2,
            };
          },
        } as any,
      );
      const session = makeSession();

      await provider.startSession(session);

      // One observation query (the init prompt rides on it), 990 in / 10 out.
      expect(session.cumulativeInputTokens).toBe(990);
      expect(session.cumulativeOutputTokens).toBe(10);

      const completion = successSpy.mock.calls.find((call) => String(call[1]).includes("agent completed"));
      expect(completion).toBeDefined();
      expect(completion![2]).toMatchObject({
        cumulativeInputTokens: 990,
        cumulativeOutputTokens: 10,
      });
    });

    it("reports cumulative observer tokens when the session dies mid-flight", async () => {
      const provider = new RealUsageProvider(
        {} as any,
        {
          resetProcessingToPending: async () => 0,
          getMessageIterator: async function* () {
            yield {
              type: "observation",
              tool_name: "Read",
              tool_input: {},
              tool_response: {},
              prompt_number: 2,
            };
          },
        } as any,
        true,
      );
      const session = makeSession({
        cumulativeInputTokens: 4_100_000,
        cumulativeOutputTokens: 9_000,
      });

      await expect(provider.startSession(session)).rejects.toThrow("gateway exploded");

      expect(failureSpy).toHaveBeenCalled();
      const failure = failureSpy.mock.calls.find((call) => String(call[1]).includes("agent error"));
      expect(failure).toBeDefined();
      expect(failure![2]).toMatchObject({
        cumulativeInputTokens: 4_100_000,
        cumulativeOutputTokens: 9_000,
      });
    });

    it("accumulates billed usage from an empty-bodied observation response", async () => {
      const provider = new EmptyObservationUsageProvider(
        {} as any,
        {
          confirmClaimedMessages: async () => 0,
          resetProcessingToPending: async () => 0,
          getMessageIterator: async function* () {
            yield {
              type: "observation",
              tool_name: "Read",
              tool_input: {},
              tool_response: {},
              prompt_number: 2,
            };
          },
        } as any,
      );
      const session = makeSession();

      await provider.startSession(session);

      // The empty observation is still billed: 990/10.
      expect(session.cumulativeInputTokens).toBe(990);
      expect(session.cumulativeOutputTokens).toBe(10);

      const completion = successSpy.mock.calls.find((call) => String(call[1]).includes("agent completed"));
      expect(completion![2]).toMatchObject({
        cumulativeInputTokens: 990,
        cumulativeOutputTokens: 10,
      });
    });
  });
});

describe("pagination-helper-content-session-id.test.ts", () => {
  describe("PaginationHelper.getObservations content_session_id", () => {
    let store: SessionStore;
    let helper: PaginationHelper;

    beforeEach(() => {
      store = new SessionStore(":memory:");
      helper = new PaginationHelper({ getSessionStore: () => store } as any);
    });

    afterEach(() => {
      store.close();
    });

    it("includes the owning session's content_session_id on each observation", () => {
      const sessionDbId = store.createSDKSession("content-abc", "proj", "hello");
      store.ensureMemorySessionIdRegistered(sessionDbId, "mem-abc");
      store.db
        .prepare(
          `
      INSERT INTO observations (memory_session_id, project, type, title, created_at, created_at_epoch)
      SELECT memory_session_id, 'proj', 'discovery', 'obs 1', '2026-07-20T00:00:00.000Z', 1752969600000
      FROM sdk_sessions WHERE id = ?
    `,
        )
        .run(sessionDbId);

      const result = helper.getObservations(0, 20);

      expect(result.items).toHaveLength(1);
      expect(result.items[0].content_session_id).toBe("content-abc");
    });

    it("filters observations by contentSessionId", () => {
      const sessionA = store.createSDKSession("content-a", "proj", "a");
      const sessionB = store.createSDKSession("content-b", "proj", "b");
      store.ensureMemorySessionIdRegistered(sessionA, "mem-a");
      store.ensureMemorySessionIdRegistered(sessionB, "mem-b");
      for (const [sessionDbId, title] of [
        [sessionA, "obs-a"],
        [sessionB, "obs-b"],
      ] as const) {
        store.db
          .prepare(
            `
        INSERT INTO observations (memory_session_id, project, type, title, created_at, created_at_epoch)
        SELECT memory_session_id, 'proj', 'discovery', ?, '2026-07-20T00:00:00.000Z', 1752969600000
        FROM sdk_sessions WHERE id = ?
      `,
          )
          .run(title, sessionDbId);
      }

      const result = helper.getObservations(0, 20, undefined, undefined, "content-a");

      expect(result.items).toHaveLength(1);
      expect(result.items[0].title).toBe("obs-a");
    });

    it("filters summaries and prompts by contentSessionId", () => {
      const sessionA = store.createSDKSession("content-a", "proj", "a");
      const sessionB = store.createSDKSession("content-b", "proj", "b");
      store.ensureMemorySessionIdRegistered(sessionA, "mem-a2");
      store.ensureMemorySessionIdRegistered(sessionB, "mem-b2");
      store.db
        .prepare(
          `
      INSERT INTO session_summaries (memory_session_id, project, request, created_at, created_at_epoch)
      SELECT memory_session_id, 'proj', 'summary-a', '2026-07-20T00:00:00.000Z', 1752969600000
      FROM sdk_sessions WHERE id = ?
    `,
        )
        .run(sessionA);
      store.db
        .prepare(
          `
      INSERT INTO session_summaries (memory_session_id, project, request, created_at, created_at_epoch)
      SELECT memory_session_id, 'proj', 'summary-b', '2026-07-20T00:00:00.000Z', 1752969600000
      FROM sdk_sessions WHERE id = ?
    `,
        )
        .run(sessionB);
      store.db
        .prepare(
          `
      INSERT INTO user_prompts (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
      VALUES (?, 'content-a', 1, 'prompt-a', '2026-07-20T00:00:00.000Z', 1752969600000)
    `,
        )
        .run(sessionA);
      store.db
        .prepare(
          `
      INSERT INTO user_prompts (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
      VALUES (?, 'content-b', 1, 'prompt-b', '2026-07-20T00:00:00.000Z', 1752969600000)
    `,
        )
        .run(sessionB);

      const summaries = helper.getSummaries(0, 20, undefined, undefined, "content-a");
      expect(summaries.items).toHaveLength(1);
      expect(summaries.items[0].request).toBe("summary-a");

      const prompts = helper.getPrompts(0, 20, undefined, undefined, "content-a");
      expect(prompts.items).toHaveLength(1);
      expect(prompts.items[0].prompt_text).toBe("prompt-a");
    });

    it("preserves the full relative path when a nested folder shares the project name", () => {
      const sessionId = store.createSDKSession("nested-path", "proj", "prompt");
      store.ensureMemorySessionIdRegistered(sessionId, "mem-nested-path");
      store.db
        .prepare(
          `
      INSERT INTO observations (memory_session_id, project, type, title, files_read, created_at, created_at_epoch)
      VALUES ('mem-nested-path', 'proj', 'discovery', 'path', ?, '2026-07-20T00:00:00Z', 1752969600000)
    `,
        )
        .run(JSON.stringify(["packages/proj/index.ts", "/work/proj/packages/proj/index.ts"]));
      const [row] = helper.getObservations(0, 10, "proj").items;
      expect(JSON.parse(row.files_read!)).toEqual(["packages/proj/index.ts", "packages/proj/index.ts"]);
    });

    it("pairs contentSessionId with platformSource: the same id under another platform is a different session", () => {
      const claudeSession = store.createSDKSession("shared-id", "proj", "a", undefined, "claude");
      const codexSession = store.createSDKSession("shared-id", "proj", "b", undefined, "codex");
      store.ensureMemorySessionIdRegistered(claudeSession, "mem-claude");
      store.ensureMemorySessionIdRegistered(codexSession, "mem-codex");
      for (const [sessionDbId, title] of [
        [claudeSession, "from-claude"],
        [codexSession, "from-codex"],
      ] as const) {
        store.db
          .prepare(
            `
        INSERT INTO observations (memory_session_id, project, type, title, created_at, created_at_epoch)
        SELECT memory_session_id, 'proj', 'discovery', ?, '2026-07-20T00:00:00.000Z', 1752969600000
        FROM sdk_sessions WHERE id = ?
      `,
          )
          .run(title, sessionDbId);
      }

      const codexOnly = helper.getObservations(0, 20, undefined, "codex", "shared-id");
      expect(codexOnly.items.map((item) => item.title)).toEqual(["from-codex"]);
      expect(codexOnly.items[0].platform_source).toBe("codex");
    });
  });
});

describe("poison-respawn.test.ts", () => {
  function makeDbManager(
    storeObservations = mock(() => ({
      observationIds: [],
      summaryId: null,
      createdAtEpoch: 0,
    })),
  ): DatabaseManager {
    return {
      getSessionById: () => ({
        content_session_id: "content-123",
        project: "proj",
        platform_source: "claude",
        user_prompt: "do the thing",
        memory_session_id: null,
      }),
      getSessionStore: () => ({
        getPromptNumberFromUserPrompts: () => 1,
        ensureMemorySessionIdRegistered: () => {},
        storeObservations,
      }),
      getChromaSync: () => undefined,
    } as unknown as DatabaseManager;
  }

  const makeWorker = (): WorkerRef =>
    ({
      broadcastProcessingStatus: mock(() => {}),
    }) as unknown as WorkerRef;

  async function queueAndClaimOne(sm: SessionManager, sessionDbId: number): Promise<void> {
    await sm.queueObservation(sessionDbId, {
      tool_name: "Read",
      tool_input: {},
      tool_response: {},
      prompt_number: 1,
      toolUseId: `tu-${sessionDbId}`,
    });

    const iterator = sm.getMessageIterator(sessionDbId);
    const claimed = await iterator.next();
    expect(claimed.done).toBe(false);
    expect(sm.getMessageBuffer().getPendingCount(sessionDbId)).toBe(1);
    await iterator.return?.();
  }

  async function claimAgain(sm: SessionManager, sessionDbId: number): Promise<void> {
    const iterator = sm.getMessageIterator(sessionDbId);
    const claimed = await iterator.next();
    expect(claimed.done).toBe(false);
    await iterator.return?.();
  }

  /** What a restarted generator starts from: a live controller and no reason. */

  function restartGeneration(session: { abortController: AbortController; abortReason?: string | null }): void {
    session.abortController = new AbortController();
    session.abortReason = null;
  }

  let spies: ReturnType<typeof spyOn>[] = [];

  describe("observer invalid-output handling (Phase 3 recovery)", () => {
    beforeEach(() => {
      spies = [
        spyOn(logger, "info").mockImplementation(() => {}),
        spyOn(logger, "debug").mockImplementation(() => {}),
        spyOn(logger, "warn").mockImplementation(() => {}),
        spyOn(logger, "error").mockImplementation(() => {}),
      ];
    });

    afterEach(() => {
      spies.forEach((s) => s.mockRestore());
      mock.restore();
    });

    it("asks again once, in a fresh generation, for a reply that is neither XML nor the skip sentinel", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(1, "do the thing", 1);
      session.memorySessionId = "mem-1";
      await queueAndClaimOne(sm, 1);

      const confirmSpy = spyOn(sm, "confirmClaimedMessages");
      const resetSpy = spyOn(sm, "resetProcessingToPending");
      const worker = makeWorker();

      await processAgentResponse(
        "I hit the context window and cannot continue <observation>",
        session,
        makeDbManager(),
        sm,
        worker,
        0,
        null,
        "TestAgent",
      );

      // Not confirmed: the batch is back in the queue, and the generator stops
      // so the retry runs in a fresh generation without this reply in it.
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(resetSpy).toHaveBeenCalledWith(1);
      expect(sm.getMessageBuffer().getPendingCount(1)).toBe(1);
      expect(session.claimedMessageIds).toEqual([]);
      expect(session.consecutiveInvalidOutputs).toBe(1);
      expect(session.abortReason).toStartWith("output_retry:");
      expect(session.abortController.signal.aborted).toBe(true);
      expect(worker.broadcastProcessingStatus).toHaveBeenCalled();
    });

    it("drops a batch rejected twice, with an error, instead of looping on it", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(2, "do the thing", 1);
      session.memorySessionId = "mem-2";
      await queueAndClaimOne(sm, 2);

      const confirmSpy = spyOn(sm, "confirmClaimedMessages");
      const resetSpy = spyOn(sm, "resetProcessingToPending");
      const answer = () =>
        processAgentResponse(
          "No observations to record.",
          session,
          makeDbManager(),
          sm,
          makeWorker(),
          0,
          null,
          "TestAgent",
        );

      await answer();
      expect(resetSpy).toHaveBeenCalledTimes(1);
      expect(confirmSpy).not.toHaveBeenCalled();

      // The retry generation claims the same batch and gets the same answer.
      restartGeneration(session);
      await claimAgain(sm, 2);
      const resetsBeforeSecondAnswer = resetSpy.mock.calls.length;
      await answer();

      expect(confirmSpy).toHaveBeenCalledWith(2);
      expect(resetSpy.mock.calls.length).toBe(resetsBeforeSecondAnswer);
      expect(logger.error).toHaveBeenCalled();
      expect(sm.getMessageBuffer().getPendingCount(2)).toBe(0);
      expect(session.claimedMessageIds).toEqual([]);
      expect(session.consecutiveInvalidOutputs).toBe(0);
      expect(session.abortController.signal.aborted).toBe(false);
    });

    it("starts a fresh count for the next batch after a drop", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(12, "do the thing", 1);
      session.memorySessionId = "mem-12";
      await queueAndClaimOne(sm, 12);
      const answer = () =>
        processAgentResponse(
          "Nothing worth recording here.",
          session,
          makeDbManager(),
          sm,
          makeWorker(),
          0,
          null,
          "TestAgent",
        );

      await answer();
      restartGeneration(session);
      await claimAgain(sm, 12);
      await answer();
      expect(sm.getMessageBuffer().getPendingCount(12)).toBe(0);

      // A different batch earns its own retry.
      restartGeneration(session);
      await sm.queueObservation(12, {
        tool_name: "Read",
        tool_input: {},
        tool_response: {},
        prompt_number: 1,
        toolUseId: "tu-12-next",
      });
      await claimAgain(sm, 12);
      await answer();
      expect(sm.getMessageBuffer().getPendingCount(12)).toBe(1);
      expect(session.abortReason).toStartWith("output_retry:");
    });

    it("keeps a batch's rejection count across a pause, so a later rejection still drops it", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(13, "do the thing", 1);
      session.memorySessionId = "mem-13";
      await queueAndClaimOne(sm, 13);
      const reply = (text: string) =>
        processAgentResponse(text, session, makeDbManager(), sm, makeWorker(), 0, null, "TestAgent");

      await reply("Nothing worth recording here.");
      restartGeneration(session);
      await claimAgain(sm, 13);
      await reply("Claude usage limit reached. Your weekly limit will reset soon.");
      expect(session.abortReason).toBe("quota:observer_text");
      expect(session.consecutiveInvalidOutputs).toBe(1);

      restartGeneration(session);
      await claimAgain(sm, 13);
      await reply("Nothing worth recording here.");
      expect(sm.getMessageBuffer().getPendingCount(13)).toBe(0);
      expect(session.abortController.signal.aborted).toBe(false);
    });

    it.each(['<skip_summary reason="noise" />', "<skip_summary reason = 'noise' />"])(
      "confirms %s at once: a skip is an answer",
      async (skip) => {
        const sm = new SessionManager(makeDbManager());
        const session = sm.initializeSession(14, "do the thing", 1);
        session.memorySessionId = "mem-14";
        await queueAndClaimOne(sm, 14);

        const confirmSpy = spyOn(sm, "confirmClaimedMessages");
        const resetSpy = spyOn(sm, "resetProcessingToPending");

        await processAgentResponse(skip, session, makeDbManager(), sm, makeWorker(), 0, null, "TestAgent");

        expect(confirmSpy).toHaveBeenCalledWith(14);
        expect(resetSpy).not.toHaveBeenCalled();
        expect(sm.getMessageBuffer().getPendingCount(14)).toBe(0);
        expect(session.consecutiveInvalidOutputs).toBe(0);
        expect(session.abortController.signal.aborted).toBe(false);
      },
    );

    it("output-retry generator exit keeps the active session and in-memory buffer", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(15, "do the thing", 1);
      session.memorySessionId = "mem-15";
      session.currentProvider = "claude";
      session.generatorPromise = Promise.resolve();
      await queueAndClaimOne(sm, 15);

      await processAgentResponse(
        "No observations to record.",
        session,
        makeDbManager(),
        sm,
        makeWorker(),
        0,
        null,
        "TestAgent",
      );

      const finalizeSession = mock(() => Promise.resolve());
      const removeSpy = spyOn(sm, "removeSessionImmediate");

      await handleGeneratorExit(session, session.abortReason, {
        sessionManager: sm,
        completionHandler: { finalizeSession } as any,
      });

      expect(finalizeSession).not.toHaveBeenCalled();
      expect(removeSpy).not.toHaveBeenCalled();
      expect(sm.getSession(15)).toBe(session);
      expect(sm.getMessageBuffer().getPendingCount(15)).toBe(1);
      expect(session.pausedReason).toBe("output_retry");
    });

    it("pauses on weekly-limit quota prose and preserves claimed pending work", async () => {
      const storeObservations = mock(() => ({
        observationIds: [],
        summaryId: null,
        createdAtEpoch: 0,
      }));
      const sm = new SessionManager(makeDbManager(storeObservations));
      const session = sm.initializeSession(3, "do the thing", 1);
      session.memorySessionId = "mem-3";
      await queueAndClaimOne(sm, 3);

      const confirmSpy = spyOn(sm, "confirmClaimedMessages");
      const resetSpy = spyOn(sm, "resetProcessingToPending");
      const worker = makeWorker();

      await processAgentResponse(
        "Claude usage limit reached. Your weekly limit will reset soon, so please try again later.",
        session,
        makeDbManager(storeObservations),
        sm,
        worker,
        0,
        null,
        "TestAgent",
      );

      expect(confirmSpy).not.toHaveBeenCalled();
      expect(resetSpy).toHaveBeenCalledWith(3);
      expect(sm.getMessageBuffer().getPendingCount(3)).toBe(1);
      expect(session.claimedMessageIds).toEqual([]);
      expect(session.abortReason).toBe("quota:observer_text");
      expect(session.abortController.signal.aborted).toBe(true);
      expect(worker.broadcastProcessingStatus).toHaveBeenCalled();
      expect(storeObservations).not.toHaveBeenCalled();
    });

    it("pauses on auth-failure prose without confirming or storing the claimed batch", async () => {
      const storeObservations = mock(() => ({
        observationIds: [],
        summaryId: null,
        createdAtEpoch: 0,
      }));
      const sm = new SessionManager(makeDbManager(storeObservations));
      const session = sm.initializeSession(7, "do the thing", 1);
      session.memorySessionId = "mem-7";
      await queueAndClaimOne(sm, 7);

      const confirmSpy = spyOn(sm, "confirmClaimedMessages");
      const resetSpy = spyOn(sm, "resetProcessingToPending");
      const worker = makeWorker();

      await processAgentResponse(
        "Failed to authenticate. API Error: 401 · Please run /login",
        session,
        makeDbManager(storeObservations),
        sm,
        worker,
        0,
        null,
        "TestAgent",
      );

      expect(confirmSpy).not.toHaveBeenCalled();
      expect(resetSpy).toHaveBeenCalledWith(7);
      expect(storeObservations).not.toHaveBeenCalled();
      expect(sm.getMessageBuffer().getPendingCount(7)).toBe(1);
      expect(session.claimedMessageIds).toEqual([]);
      // A released claim is unsent again and may expire; the next claim recomputes it.
      expect(session.earliestPendingTimestamp).toBeNull();
      expect(session.abortReason).toBe("auth:observer_text");
      expect(session.abortController.signal.aborted).toBe(true);
      expect(worker.broadcastProcessingStatus).toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalled();
    });

    it("auth generator exit keeps the active session but discards its buffered work, keeping dedup", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(8, "do the thing", 1);
      session.memorySessionId = "mem-8";
      session.currentProvider = "claude";
      session.generatorPromise = Promise.resolve();
      await queueAndClaimOne(sm, 8);

      await processAgentResponse(
        "Failed to authenticate. API Error: 401 · Please run /login",
        session,
        makeDbManager(),
        sm,
        makeWorker(),
        0,
        null,
        "TestAgent",
      );

      const finalizeSession = mock(() => Promise.resolve());
      const removeSpy = spyOn(sm, "removeSessionImmediate");

      await handleGeneratorExit(session, session.abortReason, {
        sessionManager: sm,
        completionHandler: { finalizeSession } as any,
      });

      expect(finalizeSession).not.toHaveBeenCalled();
      expect(removeSpy).not.toHaveBeenCalled();
      expect(sm.getSession(8)).toBe(session);
      expect(sm.getMessageBuffer().getPendingCount(8)).toBe(0);
      expect(session.pausedReason).toBe("auth");
      // The discarded input stays deduplicated; fresh work is still accepted.
      expect(
        sm.queueObservation(8, {
          tool_name: "Read",
          tool_input: {},
          tool_response: {},
          prompt_number: 1,
          toolUseId: "tu-8",
        }),
      ).toBe(0);
      expect(
        sm.queueObservation(8, {
          tool_name: "Read",
          tool_input: {},
          tool_response: {},
          prompt_number: 1,
          toolUseId: "tu-8-fresh",
        }),
      ).toBeGreaterThan(0);
    });

    it("quota generator exit keeps the active session but discards its buffered work", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(6, "do the thing", 1);
      session.memorySessionId = "mem-6";
      session.currentProvider = "claude";
      session.generatorPromise = Promise.resolve();
      await queueAndClaimOne(sm, 6);

      await processAgentResponse(
        "Claude usage limit reached. Your weekly limit will reset soon.",
        session,
        makeDbManager(),
        sm,
        makeWorker(),
        0,
        null,
        "TestAgent",
      );

      const finalizeSession = mock(() => Promise.resolve());
      const removeSpy = spyOn(sm, "removeSessionImmediate");

      await handleGeneratorExit(session, session.abortReason, {
        sessionManager: sm,
        completionHandler: { finalizeSession } as any,
      });

      expect(finalizeSession).not.toHaveBeenCalled();
      expect(removeSpy).not.toHaveBeenCalled();
      expect(sm.getSession(6)).toBe(session);
      expect(sm.getMessageBuffer().getPendingCount(6)).toBe(0);
      expect(session.pausedReason).toBe("quota");
      expect(session.generatorPromise).toBeNull();
      expect(session.currentProvider).toBeNull();
    });

    it("keeps a queued batch the Claude CLI answered with its 429 reply text, however often it repeats (#5428)", async () => {
      // The exact reply from the report. It used to classify as prose: the first
      // reply earned one retry and the second confirmed the batch away.
      const reported429Reply =
        "API Error: Request rejected (429) · The request was rate limited. Its source could not be identified. Retry after the indicated delay.";
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(17, "do the thing", 1);
      session.memorySessionId = "mem-17";
      session.currentProvider = "claude";
      await queueAndClaimOne(sm, 17);
      const confirmSpy = spyOn(sm, "confirmClaimedMessages");

      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) {
          restartGeneration(session);
          await claimAgain(sm, 17);
        }
        await processAgentResponse(reported429Reply, session, makeDbManager(), sm, makeWorker(), 0, null, "TestAgent");

        expect(confirmSpy).not.toHaveBeenCalled();
        expect(sm.getMessageBuffer().getPendingCount(17)).toBe(1);
        expect(session.abortReason).toBe("rate_limit:observer_text");
        expect(session.abortController.signal.aborted).toBe(true);
      }
      // A rate-limit reply is not a conversational turn: it stays out of the
      // next request.
      expect(session.conversationHistory.some((turn) => turn.content === reported429Reply)).toBe(false);

      const finalizeSession = mock(() => Promise.resolve());
      await handleGeneratorExit(session, session.abortReason, {
        sessionManager: sm,
        completionHandler: { finalizeSession } as any,
      });

      expect(finalizeSession).not.toHaveBeenCalled();
      expect(sm.getSession(17)).toBe(session);
      expect(sm.getMessageBuffer().getPendingCount(17)).toBe(1);
      expect(session.pausedReason).toBe("rate_limit");
    });
  });

  describe("a batch asked for again resumes at once, in a fresh generation (#3624)", () => {
    beforeEach(() => {
      spies = [
        spyOn(logger, "info").mockImplementation(() => {}),
        spyOn(logger, "debug").mockImplementation(() => {}),
        spyOn(logger, "warn").mockImplementation(() => {}),
        spyOn(logger, "error").mockImplementation(() => {}),
      ];
    });

    afterEach(() => {
      spies.forEach((s) => s.mockRestore());
      mock.restore();
    });

    it("starts the next generator on the next tick after an output_retry pause", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(16, "do the thing", 1);
      session.memorySessionId = "mem-16";
      await queueAndClaimOne(sm, 16);
      const ensureGeneratorRunning = mock(async () => {});
      const finalizeSession = mock(() => Promise.resolve());

      await startGeneratorWithProvider(session, "claude", "observation", null, {
        sessionManager: sm,
        // What ResponseProcessor leaves behind for a rejected reply: the batch
        // back in the queue, the generator stopped with the retry reason.
        sdkAgent: {
          startSession: async (current: ActiveSession) => {
            await sm.resetProcessingToPending(current.sessionDbId);
            current.abortReason = "output_retry:prose";
            current.abortController.abort();
          },
        } as any,

        openRouterAgent: {} as any,
        workerService: {} as any,
        completionHandler: { finalizeSession } as any,
        ensureGeneratorRunning,
        maybeSelfHealStaleClaudeSpawn: () => false,
      });
      await session.generatorPromise;

      expect(finalizeSession).not.toHaveBeenCalled();
      expect(session.pausedReason).toBe("output_retry");
      expect(sm.getMessageBuffer().getPendingCount(16)).toBe(1);
      expect(session.scheduledResumeTimer).toBeDefined();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(ensureGeneratorRunning).toHaveBeenCalledWith(16, "output-retry");
    });

    it("starts a fresh generation on the next tick after a schema-drift pause (#3461)", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(17, "do the thing", 1);
      session.memorySessionId = "mem-17";
      await queueAndClaimOne(sm, 17);
      const ensureGeneratorRunning = mock(async () => {});
      const finalizeSession = mock(() => Promise.resolve());

      await startGeneratorWithProvider(session, "claude", "observation", null, {
        sessionManager: sm,
        // What ResponseProcessor leaves behind after the third drifted reply in a
        // row: the batch was stored and confirmed, the generation ended.
        sdkAgent: {
          startSession: async (current: ActiveSession) => {
            current.abortReason = "drift:observer_schema";
            current.abortController.abort();
          },
        } as any,

        openRouterAgent: {} as any,
        workerService: {} as any,
        completionHandler: { finalizeSession } as any,
        ensureGeneratorRunning,
        maybeSelfHealStaleClaudeSpawn: () => false,
      });
      await session.generatorPromise;

      expect(finalizeSession).not.toHaveBeenCalled();
      expect(session.pausedReason).toBe("drift");
      expect(sm.getSession(17)).toBe(session);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(ensureGeneratorRunning).toHaveBeenCalledWith(17, "schema-drift");
    });
  });
});

describe("privacy-check-validator.test.ts", () => {
  function storeReturning(value: string | null) {
    return { getUserPrompt: (_s: string, _n: number) => value } as any;
  }

  describe("PrivacyCheckValidator (issue #2794)", () => {
    it("ALLOWS ingestion when the user_prompts row is absent (null) — not a privacy signal", () => {
      const d = PrivacyCheckValidator.checkUserPromptPrivacy(storeReturning(null), "session-x", 0, "observation", 1);
      expect(d.allow).toBe(true);
      if (d.allow) expect(d.prompt).toBe("");
    });

    it("SUPPRESSES when the row exists but is empty after privacy stripping", () => {
      expect(
        PrivacyCheckValidator.checkUserPromptPrivacy(storeReturning(""), "session-x", 1, "observation", 1).allow,
      ).toBe(false);

      expect(
        PrivacyCheckValidator.checkUserPromptPrivacy(storeReturning("   \n  "), "session-x", 1, "summarize", 1).allow,
      ).toBe(false);
    });

    it("ALLOWS and returns the prompt when present and non-empty", () => {
      const d = PrivacyCheckValidator.checkUserPromptPrivacy(
        storeReturning("fix the bug"),
        "session-x",
        1,
        "observation",
        1,
      );
      expect(d.allow).toBe(true);
      if (d.allow) expect(d.prompt).toBe("fix the bug");
    });
  });
});

describe("progressive-canonical-text.test.ts", () => {
  describe("Dumb search canonical title spelling", () => {
    it("does not erase accents or meaningful combining marks", () => {
      const candidate = {
        id: "1",
        kind: "observation" as const,
        project: "canonical-title",
        createdAt: 0,
        type: "decision",
      };
      expect(isMemoryDetailCandidate({ ...candidate, title: "café" }, "cafe")).toBe(false);
      expect(isMemoryDetailCandidate({ ...candidate, title: "की" }, "क")).toBe(false);
    });
    for (const [query, title] of [
      ["café", "cafe\u0301"],
      ["cafe\u0301", "café"],
      ["Åsa", "A\u030Asa"],
    ]) {
      it(`retrieves the stored title ${JSON.stringify(title)} for ${JSON.stringify(query)}`, async () => {
        const db = new Database(":memory:");
        try {
          const store = new SessionStore(db);
          const manager = new SearchManager(
            new SessionSearch(db),
            store,
            null,
            new FormattingService(),
            new TimelineService(),
          );
          const project = "canonical-title";
          const memory = store.getOrCreateManualSession(project);
          const record = (heading: string, narrative: string, epoch: number) =>
            store.storeObservation(
              memory,
              project,
              {
                type: "decision",
                title: heading,
                subtitle: null,
                narrative,
                facts: [],
                concepts: [],
                files_read: [],
                files_modified: [],
              },
              1,
              0,
              epoch,
            ).id;
          const id = record(title, "SELECTED_EVIDENCE", 1000);
          record("Unrelated title", `BODY_ONLY ${query}`, 2000);
          const raw = await manager.search({ query, project, format: "json" });
          expect(raw.observations.some((row) => row.id === id)).toBe(true);
          const result = await new ProgressiveMemorySearch(manager, store).run({
            query,
            project,
            limit: 1,
            maxDetails: 1,
            depthBefore: 0,
            depthAfter: 0,
          });
          expect(result.step).toBe(3);
          expect(result.observations.map((row) => row.id)).toEqual([String(id)]);
          expect(result.observations[0].content).toContain("SELECTED_EVIDENCE");
          expect(result.observations[0].title).toBe(title);
          expect(store.getObservationById(id)?.title).toBe(title);
        } finally {
          db.close();
        }
      });
    }
  });
});

describe("progressive-memory-search.test.ts", () => {
  describe("worker Dumb search with real SQLite fixtures", () => {
    let db: Database;
    let store: SessionStore;
    let manager: SearchManager;
    let progressive: ProgressiveMemorySearch;
    let authId: string;
    let unrelatedId: string;
    const project = "progressive-fixture";
    const epoch = Date.UTC(2026, 9, 8, 12, 0, 0);

    function seed(target: string, title: string, narrative: string, timestamp: number): string {
      const memory = store.getOrCreateManualSession(target);
      return String(
        store.storeObservation(
          memory,
          target,
          {
            type: "decision",
            title,
            subtitle: null,
            narrative,
            facts: [],
            concepts: [],
            files_read: [],
            files_modified: [],
          },
          1,
          0,
          timestamp,
        ).id,
      );
    }

    beforeEach(() => {
      db = new Database(":memory:");
      store = new SessionStore(db);
      manager = new SearchManager(new SessionSearch(db), store, null, new FormattingService(), new TimelineService());
      progressive = new ProgressiveMemorySearch(manager, store);
      seed(project, "Authentication retry context", "PRIVATE_CONTEXT_BODY", epoch - 1000);
      authId = seed(project, "Authentication expiry fixed", "PRIVATE_AUTH_BODY " + "😀".repeat(10_000), epoch);
      seed(project, "Authentication tied sibling", "PRIVATE_TIED_BODY", epoch);
      seed(project, "Unrelated gardening", "PRIVATE_GARDEN_BODY", epoch + 1000);
      unrelatedId = seed("another-project", "Authentication elsewhere", "PRIVATE_OTHER_BODY", epoch);
    });

    afterEach(() => db.close());

    it("performs bounded index, context and a selected fetch in one call", async () => {
      const response = await progressive.run({
        query: "authentication",
        project,
        limit: 8,
        maxDetails: 2,
      });
      expect(response.step).toBe(3);
      expect(response.trace.map((row) => row.operation)).toEqual(["search", "timeline", "fetch"]);
      expect(response.observations.length).toBeLessThanOrEqual(2);
      expect(response.observations.every((row) => row.project === project)).toBe(true);
      expect(response.observations.some((row) => row.content.includes("PRIVATE_OTHER_BODY"))).toBe(false);
    });

    it("uses the stored matching project for timeline context across checkout aliases", async () => {
      const response = await progressive.run({ query: "authentication", project: "checkout-new" }, [
        "checkout-new",
        project,
      ]);
      expect(response.trace.map((row) => row.operation)).toEqual(["search", "timeline", "fetch"]);
      expect(response.observations.length).toBeGreaterThan(0);
      expect(response.observations.every((row) => row.project === project)).toBe(true);
    });

    it("keeps a strongly matching summary when observations fill their entire candidate budget", async () => {
      const memory = store.getOrCreateManualSession(project);
      const summary = store.storeSummary(
        memory,
        project,
        {
          request: "Authentication token expiry",
          investigated: "SUMMARY_DETAIL",
          learned: "",
          completed: "",
          next_steps: "",
          notes: null,
        },
        1,
        0,
        epoch,
      ).id;
      const weak = Array.from({ length: 20 }, (_, i) => {
        const id = seed(project, `Authentication generic item ${i}`, "WEAK_OBSERVATION", epoch - 1000 - i);
        return store.getObservationById(Number(id))!;
      });
      const summaryRow = store.getSessionSummariesByIds([summary])[0];
      const adapterManager = {
        search: async () => ({
          observations: weak,
          sessions: [summaryRow],
          prompts: [],
        }),
      } as unknown as SearchManager;
      const adapter = new ProgressiveMemorySearch(adapterManager, store);
      const result = await adapter.run({
        query: "Authentication token expiry",
        project,
        limit: 20,
        maxDetails: 1,
      });
      expect(result.observations[0].id).toBe(`S${summary}`);
      expect(result.observations[0].content).toContain("SUMMARY_DETAIL");
    });

    for (const kind of ["observation", "summary"] as const)
      for (const limit of [1, 2, 20]) {
        it(`keeps a matching ${kind} when prompts fill the index limit of ${limit}`, async () => {
          const title = "Authentication token expiry";
          const memory = store.getOrCreateManualSession(project);
          const observation = store.getObservationById(Number(authId))!;
          const summaryId = store.storeSummary(
            memory,
            project,
            {
              request: "Authentication expiry",
              investigated: "SUMMARY_DETAIL",
              learned: "",
              completed: "",
              next_steps: "",
              notes: null,
            },
            1,
            0,
            epoch,
          ).id;
          const summary = store.getSessionSummariesByIds([summaryId])[0];
          const adapterManager = {
            search: async () => ({
              observations: kind === "observation" ? [observation] : [],
              sessions: kind === "summary" ? [summary] : [],
              prompts: Array.from({ length: limit }, (_, i) => ({
                id: 999 + i,
                project,
                prompt_text: title,
                created_at_epoch: epoch,
              })),
            }),
          } as unknown as SearchManager;
          const result = await new ProgressiveMemorySearch(adapterManager, store).run({
            query: title,
            project,
            limit,
            maxDetails: 1,
            depthBefore: 0,
            depthAfter: 0,
          });
          expect(result.step).toBe(3);
          expect(result.observations).toHaveLength(1);
          expect(result.observations[0].id).toBe(kind === "observation" ? authId : `S${summaryId}`);
        });
      }

    it("uses the detail selector prefix rule when protecting a memory from prompts", async () => {
      const id = seed(project, "Authenticating requests", "PREFIX_MATCH_DETAIL", epoch);
      const adapterManager = {
        search: async () => ({
          observations: [store.getObservationById(Number(id))!],
          sessions: [],
          prompts: [
            {
              id: 999,
              project,
              prompt_text: "Authentication",
              created_at_epoch: epoch,
            },
          ],
        }),
      } as unknown as SearchManager;
      const result = await new ProgressiveMemorySearch(adapterManager, store).run({
        query: "authentication",
        project,
        limit: 1,
        maxDetails: 1,
        depthBefore: 0,
        depthAfter: 0,
      });
      expect(result.step).toBe(3);
      expect(result.observations.map((row) => row.id)).toEqual([id]);
    });

    it.each([
      [
        "stop-word-only memories",
        "What did we do for the garden",
        "STOP_WORD_ONLY_DETAIL",
        "what did we do for the authentication expiry",
        "What did we do for the authentication expiry",
      ],
      [
        "matches beyond the bounded title",
        `${"Garden ".repeat(40)}authentication`,
        "TRUNCATED_TITLE_DETAIL",
        "authentication expiry",
        "Authentication expiry",
      ],
      ["unrelated observations", "Gardening notes", "UNRELATED_BODY", "Authentication expiry", "Authentication expiry"],
      ["no matching memories", null, null, "Authentication expiry", "Authentication expiry"],
    ] as const)("keeps prompt-only matches visible with %s", async (_name, title, narrative, query, prompt) => {
      const observations =
        title === null ? [] : [store.getObservationById(Number(seed(project, title, narrative!, epoch)))!];
      const adapterManager = {
        search: async () => ({
          observations,
          sessions: [],
          prompts: [{ id: 999, project, prompt_text: prompt, created_at_epoch: epoch }],
        }),
      } as unknown as SearchManager;
      const result = await new ProgressiveMemorySearch(adapterManager, store).run({ query, project, limit: 1 });
      expect(result.step).toBe(1);
      expect(result.index.map((row) => row.id)).toEqual(["P999"]);
      expect(result.observations).toEqual([]);
    });

    it("reranks semantic candidates beyond the requested limit before cutting the index (#4865)", async () => {
      const target = "candidate-limit-fixture";
      const query = "Authentication token expiry correction";
      const recent = Date.now() - 60_000;
      const ids = [...Array.from({ length: 5 }, (_, i) => `Authentication notes ${i}`), query].map((title, i) =>
        seed(target, title, `CANDIDATE_BODY_${i}`, recent + i),
      );
      const exactId = ids[5];
      const chroma = {
        queryChroma: async () => ({
          ids: ids.map(Number),
          distances: ids.map((_, i) => 0.1 + i * 0.01),
          metadatas: ids.map((id, i) => ({
            sqlite_id: Number(id),
            doc_type: "observation",
            project: target,
            created_at_epoch: recent + i,
          })),
        }),
      };
      const semantic = new ProgressiveMemorySearch(
        new SearchManager(new SessionSearch(db), store, chroma as any, new FormattingService(), new TimelineService()),
        store,
      );
      const result = await semantic.run({
        query,
        project: target,
        limit: 5,
        maxDetails: 1,
        depthBefore: 0,
        depthAfter: 0,
      });
      expect(result.index).toHaveLength(1);
      expect(result.index[0].id).toBe(exactId);
      expect(result.observations[0].id).toBe(exactId);
    });

    it("returns the same curated text from the HTTP worker route without duplicate internal state", async () => {
      const app = express();
      app.use(express.json());
      new SearchRoutes(manager).setupRoutes(app);
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      try {
        const address = server.address() as { port: number };
        const response = await fetch(`http://127.0.0.1:${address.port}/api/dumb-search`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: "authentication", project }),
        });
        const payload = (await response.json()) as any;
        const expected = await progressive.run({
          query: "authentication",
          project,
        });
        expect(payload).toEqual(progressiveSearchToolResult(expected));
        expect(payload.structuredContent).toBeUndefined();
        expect(payload.content[0].text).toStartWith("dumb-search — selected details");
        const invalid = await fetch(`http://127.0.0.1:${address.port}/api/dumb-search`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: "authentication", limit: 1000 }),
        });
        const error = (await invalid.json()) as any;
        expect(error.isError).toBe(true);
        expect(error.content[0].text).toContain("limit must be an integer");
        expect(() => JSON.parse(error.content[0].text)).toThrow();
      } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      }
    });

    it("preserves JSON examples in selected SQLite narratives and the HTTP text response", async () => {
      const target = "literal-json-fixture";
      const bodies = ['{"timeoutSeconds":30}', '["use staging"]'];
      const ids = bodies.map((body, index) => seed(target, `Literal JSON example ${index}`, body, epoch + index));
      const response = await progressive.run({
        query: "Literal JSON",
        project: target,
        maxDetails: 2,
      });
      expect(response.observations.map((row) => row.id).sort()).toEqual([...ids].sort());
      const selected = progressiveSearchToolResult(response).content[0].text;
      for (const body of bodies) expect(selected).toContain(body);
      expect(selected).not.toContain("No readable memory details");
      const app = express();
      app.use(express.json());
      new SearchRoutes(manager).setupRoutes(app);
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      try {
        const address = server.address() as { port: number };
        const response = await fetch(`http://127.0.0.1:${address.port}/api/dumb-search`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query: "Literal JSON",
            project: target,
            maxDetails: 2,
          }),
        });
        const payload = (await response.json()) as {
          content: Array<{ type: string; text: string }>;
          structuredContent?: unknown;
        };
        expect(response.status).toBe(200);
        expect(payload.structuredContent).toBeUndefined();
        for (const body of bodies) expect(payload.content[0].text).toContain(body);
        expect(() => JSON.parse(payload.content[0].text)).toThrow();
      } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      }
    });
  });

  describe("worker timeline context window", () => {
    let db: Database;
    let store: SessionStore;
    let manager: SearchManager;
    let progressive: ProgressiveMemorySearch;
    const project = "timeline-window-fixture";
    const decoyProject = "timeline-window-decoy";
    const base = Date.UTC(2026, 9, 8, 12, 0, 0);
    type SeedRow = {
      id: number;
      kind: MemoryIndexRow["kind"];
      epoch: number;
      title: string;
      type: string | null;
    };
    let seeded: SeedRow[];

    function observation(title: string, timestamp: number, target = project): SeedRow {
      const memory = store.getOrCreateManualSession(target);
      const id = store.storeObservation(
        memory,
        target,
        {
          type: "decision",
          title,
          subtitle: null,
          narrative: title,
          facts: [],
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
        0,
        timestamp,
      ).id;
      return {
        id,
        kind: "observation",
        epoch: timestamp,
        title,
        type: "decision",
      };
    }
    function summary(request: string, timestamp: number): SeedRow {
      const memory = store.getOrCreateManualSession(project);
      const id = store.storeSummary(
        memory,
        project,
        {
          request,
          investigated: "",
          learned: "",
          completed: "",
          next_steps: "",
          notes: null,
        },
        1,
        0,
        timestamp,
      ).id;
      return {
        id,
        kind: "summary",
        epoch: timestamp,
        title: request,
        type: null,
      };
    }
    function prompt(text: string, timestamp: number, promptNumber: number): SeedRow {
      const memory = store.getOrCreateManualSession(project);
      const session = store.db
        .prepare("SELECT id, content_session_id FROM sdk_sessions WHERE memory_session_id = ?")
        .get(memory) as { id: number; content_session_id: string };
      const id = store.saveUserPrompt(session.content_session_id, promptNumber, text, session.id);
      // The store stamps prompts with "now"; this fixture needs controlled epochs.
      store.db.prepare("UPDATE user_prompts SET created_at_epoch = ? WHERE id = ?").run(timestamp, id);
      return {
        id,
        kind: "prompt",
        epoch: timestamp,
        title: text.slice(0, 160),
        type: null,
      };
    }

    beforeEach(() => {
      db = new Database(":memory:");
      store = new SessionStore(db);
      manager = new SearchManager(new SessionSearch(db), store, null, new FormattingService(), new TimelineService());
      progressive = new ProgressiveMemorySearch(manager, store);
      // Every kind shares epochs with the others so ties and kind ordering decide
      // the window, not insertion order.
      seeded = [
        observation("Authentication earliest", base - 3000),
        observation("Authentication tied before a", base - 2000),
        observation("Authentication tied before b", base - 2000),
        summary("Authentication summary before", base - 2000),
        observation("Authentication just before", base - 1000),
        prompt("Authentication prompt before", base - 1000, 1),
        observation("Authentication anchor", base),
        observation("Authentication anchor sibling", base),
        summary("Authentication summary at anchor", base),
        prompt("Authentication prompt at anchor", base, 2),
        observation("Authentication just after", base + 1000),
        prompt("Authentication prompt after", base + 1000, 3),
        observation("Authentication tied after a", base + 2000),
        observation("Authentication tied after b", base + 2000),
        summary("Authentication summary after", base + 2000),
        observation("Authentication latest", base + 3000),
      ];
      observation("Authentication decoy", base, decoyProject);
    });

    afterEach(() => db.close());

    const pick = (title: string) => seeded.find((row) => row.title === title)!;
    const refId = (row: { id: number; kind: MemoryIndexRow["kind"] }) =>
      row.kind === "summary" ? `S${row.id}` : row.kind === "prompt" ? `P${row.id}` : String(row.id);
    const asIndexRow = (row: SeedRow): MemoryIndexRow => ({
      id: refId(row),
      kind: row.kind,
      project,
      title: row.title,
      createdAt: row.epoch,
      type: row.type,
    });
    const orderKey = (row: { id: number; kind: MemoryIndexRow["kind"]; epoch: number }) =>
      [row.epoch, row.kind, row.id] as const;
    const compareKeys = (a: readonly [number, string, number], b: readonly [number, string, number]) =>
      a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) || a[2] - b[2];

    it("bounds each timeline union arm instead of materialising the project", async () => {
      // A project large enough that an unbounded arm has to read all of it.
      for (let i = 0; i < 300; i++) observation(`Authentication filler ${i}`, base + 10_000 + i * 7);
      const captured: string[] = [];
      const originalPrepare = db.prepare.bind(db);
      (db as unknown as { prepare: Database["prepare"] }).prepare = ((sql: string, ...rest: unknown[]) => {
        if (sql.includes("memory_index")) captured.push(sql);
        return (originalPrepare as (...args: unknown[]) => unknown)(sql, ...rest);
      }) as unknown as Database["prepare"];
      try {
        const response = await progressive.run({
          query: "authentication",
          project,
          limit: 8,
          maxDetails: 2,
        });
        expect(response.trace.map((row) => row.operation)).toContain("timeline");
      } finally {
        (db as unknown as { prepare: Database["prepare"] }).prepare = originalPrepare as unknown as Database["prepare"];
      }
      expect(captured.length).toBeGreaterThan(0);

      for (const sql of captured) {
        const union = sql.slice(
          sql.indexOf("WITH memory_index AS (") + "WITH memory_index AS (".length,
          sql.lastIndexOf("SELECT * FROM memory_index"),
        );
        const arms = union.split(/\bUNION\s+ALL\b/i);
        expect(arms).toHaveLength(3);
        for (const arm of arms) {
          expect(arm).toMatch(/\bORDER\s+BY[\s\S]*\bLIMIT\s+\?\s*\)(?:\s*\))?\s*$/i);
        }
      }
    });

    it("returns exactly the boundary window rows for matched and mismatched anchors", () => {
      const timeline = progressive as unknown as {
        timeline(anchor: MemoryIndexRow, before: number, after: number): MemoryIndexRow[];
      };
      const anchors: Array<{
        id: number;
        kind: MemoryIndexRow["kind"];
        epoch: number;
        title: string;
        type: string | null;
      }> = [
        pick("Authentication anchor"),
        pick("Authentication summary at anchor"),
        pick("Authentication prompt at anchor"),
        pick("Authentication earliest"),
        pick("Authentication latest"),
        // An anchor that is not a stored row still windows by the same tuple.
        {
          id: 4242,
          kind: "prompt",
          epoch: base,
          title: "Phantom anchor",
          type: null,
        },
      ];
      const windows: Array<[number, number]> = [
        [3, 3],
        [1, 3],
        [3, 1],
        [0, 2],
        [2, 0],
      ];
      for (const anchor of anchors) {
        const anchorKey = orderKey(anchor);
        const sorted = [...seeded].sort((a, b) => compareKeys(orderKey(a), orderKey(b)));
        const below = sorted.filter((row) => compareKeys(orderKey(row), anchorKey) < 0);
        const above = sorted.filter((row) => compareKeys(orderKey(row), anchorKey) > 0);
        for (const [before, after] of windows) {
          const anchorRow: MemoryIndexRow = {
            id: refId(anchor),
            kind: anchor.kind,
            project,
            title: anchor.title,
            createdAt: anchor.epoch,
            type: anchor.type,
          };
          const expected = [
            ...(before ? below.slice(-before) : []).map(asIndexRow),
            anchorRow,
            ...above.slice(0, after).map(asIndexRow),
          ];
          expect(timeline.timeline(anchorRow, before, after)).toEqual(expected);
        }
      }
    });
  });
});

describe("progressive-script-titles.test.ts", () => {
  const cases = [
    { query: "用户", title: "修复用户身份认证", kind: "observation" },
    { query: "ユーザー", title: "ユーザー認証の不具合修正", kind: "summary" },
    { query: "로그인", title: "로그인실패해결", kind: "observation" },
    { query: "ข้อมูล", title: "แก้ไขข้อมูลผู้ใช้", kind: "summary" },
    { query: "𠮷野", title: "対応済み𠮷野家の認証", kind: "observation" },
  ] as const;

  describe("Dumb search title evidence in unsegmented scripts", () => {
    for (const { query, title, kind } of cases) {
      it(`fetches the ${kind} selected by ${query} through the real HTTP search route`, async () => {
        const db = new Database(":memory:");
        const store = new SessionStore(db);
        const search = new SessionSearch(db);
        const manager = new SearchManager(search, store, null, new FormattingService(), new TimelineService());
        const project = "script-title-fixture";
        const epoch = Date.now() - 1000;
        const memory = store.getOrCreateManualSession(project);
        const evidence = `EVIDENCE_FOR_${query}`;
        const expectedId =
          kind === "observation"
            ? String(
                store.storeObservation(
                  memory,
                  project,
                  {
                    type: "decision",
                    title,
                    subtitle: null,
                    narrative: evidence,
                    facts: [],
                    concepts: [],
                    files_read: [],
                    files_modified: [],
                  },
                  1,
                  0,
                  epoch,
                ).id,
              )
            : `S${
                store.storeSummary(
                  memory,
                  project,
                  {
                    request: title,
                    investigated: evidence,
                    learned: "",
                    completed: "",
                    next_steps: "",
                    notes: null,
                  },
                  1,
                  0,
                  epoch,
                ).id
              }`;
        // More recent same-project body-only and other-project title hits must
        // not replace the title evidence at the final one-row boundary.
        store.storeObservation(
          memory,
          project,
          {
            type: "discovery",
            title: "Unrelated title",
            subtitle: null,
            narrative: `DECOY_BODY ${query}`,
            facts: [],
            concepts: [],
            files_read: [],
            files_modified: [],
          },
          2,
          0,
          epoch + 1,
        );
        const foreign = store.getOrCreateManualSession("other-project");
        store.storeObservation(
          foreign,
          "other-project",
          {
            type: "discovery",
            title,
            subtitle: null,
            narrative: "FOREIGN_BODY",
            facts: [],
            concepts: [],
            files_read: [],
            files_modified: [],
          },
          1,
          0,
          epoch + 2,
        );
        const rows = await manager.search({
          query,
          project,
          limit: 20,
          format: "json",
        });
        expect(
          (kind === "observation" ? rows.observations : rows.sessions).some(
            (row) => String(row.id) === expectedId.replace(/^S/, ""),
          ),
        ).toBe(true);
        const app = express();
        app.use(express.json());
        new SearchRoutes(manager).setupRoutes(app);
        const server = app.listen(0, "127.0.0.1");
        await new Promise<void>((resolve) => server.once("listening", resolve));
        try {
          const port = (server.address() as { port: number }).port;
          const response = await fetch(`http://127.0.0.1:${port}/api/dumb-search`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              query,
              project,
              limit: 1,
              maxDetails: 1,
              depthBefore: 0,
              depthAfter: 0,
            }),
          });
          expect(response.status).toBe(200);
          const result = (await response.json()) as {
            content: Array<{ type: string; text: string }>;
          };
          const text = result.content[0].text;
          expect(text).toStartWith("dumb-search — selected details");
          expect(text).toContain(`### [${expectedId}]`);
          expect(text).toContain(evidence);
          expect(text).not.toContain("DECOY_BODY");
          expect(text).not.toContain("FOREIGN_BODY");
        } finally {
          await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
          db.close();
        }
      });
    }

    for (const [query, title] of [
      ["用户身份认证成功", "用户身份认证失败"],
      ["ข้อมูล", "แก้ไขสภาพแวดล้อม"],
    ])
      it(`does not select an incomplete title fragment for ${query}`, async () => {
        const db = new Database(":memory:");
        try {
          const store = new SessionStore(db);
          const manager = new SearchManager(
            new SessionSearch(db),
            store,
            null,
            new FormattingService(),
            new TimelineService(),
          );
          const memory = store.getOrCreateManualSession("prefix-fixture");
          store.storeObservation(
            memory,
            "prefix-fixture",
            {
              type: "decision",
              title,
              subtitle: null,
              narrative: `${query} is a different outcome.`,
              facts: [],
              concepts: [],
              files_read: [],
              files_modified: [],
            },
            1,
          );
          const result = progressiveSearchToolResult(
            await new ProgressiveMemorySearch(manager, store).run({
              query,
              project: "prefix-fixture",
              depthBefore: 0,
              depthAfter: 0,
            }),
          );
          expect(result.content[0].text).toStartWith("dumb-search — index");
          expect(result.content[0].text).not.toContain("is a different outcome.");
        } finally {
          db.close();
        }
      });
  });
});

describe("progressive-search-adversarial.test.ts", () => {
  describe("portable Dumb search contract", () => {
    it("runs bounded one-call selection and keeps internal state out of model text", async () => {
      const result = await runProgressiveSearchCases(ProgressiveSearch);
      expect(result.count).toBeGreaterThanOrEqual(20);
    });
  });
});

describe("prompt-feed-window.test.ts", () => {
  const fixture = String.raw`
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { PaginationHelper } from './src/services/worker/PaginationHelper.ts';
  let store = new SessionStore(process.env.FIXTURE_DATABASE);
  const edge = store.createSDKSession('edge', 'repo', 'Owned fixture');
  const native = store.createSDKSession('native', 'repo', 'Owned fixture');
  const codex = store.createSDKSession('edge', 'repo', 'Owned fixture', undefined, 'codex');
  const other = store.createSDKSession('other', 'other-repo', 'Owned fixture');
  let sequence = 0;
  const add = (session, content, text, time, nativeId = null) => Number(store.db.prepare(
    'INSERT INTO user_prompts (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch, native_prompt_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(session, content, ++sequence, text, new Date(time).toISOString(), time, nativeId).lastInsertRowid);
  const ids = {};
  ids.exactOld = add(edge, 'edge', 'exact window', 1000);
  ids.exactNew = add(edge, 'edge', 'exact window', 11000);
  ids.beyondOld = add(edge, 'edge', 'beyond window', 2000);
  ids.beyondNew = add(edge, 'edge', 'beyond window', 12001);
  ids.insideOld = add(edge, 'edge', 'inside window', 3000);
  ids.insideNew = add(edge, 'edge', 'inside window', 12999);
  ids.tieOld = add(edge, 'edge', 'same timestamp', 20000);
  ids.tieNew = add(edge, 'edge', 'same timestamp', 20000);
  ids.legacyOld = add(native, 'native', 'repeated turn', 40000);
  ids.nativeFirst = add(native, 'native', 'repeated turn', 41000, 'turn-a');
  ids.nativeSecond = add(native, 'native', 'repeated turn', 41000, 'turn-b');
  ids.legacyNew = add(native, 'native', 'repeated turn', 42000);
  ids.codex = add(codex, 'edge', 'exact window', 21000);
  ids.other = add(other, 'other', 'exact window', 21000);
  const before = JSON.stringify(store.db.query('SELECT * FROM user_prompts ORDER BY id').all());
  // Exercise an existing database that already has native identity columns.
  store.db.run('DROP INDEX IF EXISTS idx_user_prompts_legacy_window');
  store.close();
  store = new SessionStore(process.env.FIXTURE_DATABASE);
  const prepare = store.db.prepare.bind(store.db);
  let feedSql;
  store.db.prepare = sql => {
    if (sql.includes('FROM user_prompts up') && sql.includes('NOT EXISTS')) feedSql = sql;
    return prepare(sql);
  };
  try {
    const helper = new PaginationHelper({ getSessionStore: () => store });
    const edgePage = (offset, limit) => helper.getPrompts(offset, limit, 'repo', 'claude', 'edge');
    const result = {
      ids,
      full: edgePage(0, 100),
      first: edgePage(0, 2),
      second: edgePage(2, 2),
      third: edgePage(4, 2),
      beyond: edgePage(5, 2),
      native: helper.getPrompts(0, 100, 'repo', 'claude', 'native'),
      codex: helper.getPrompts(0, 100, 'repo', 'codex', 'edge'),
      other: helper.getPrompts(0, 100, 'other-repo'),
      unchanged: before === JSON.stringify(store.db.query('SELECT * FROM user_prompts ORDER BY id').all()),
    };
    helper.getPrompts(0, 100, 'repo', undefined, 'edge');
    result.plan = prepare('EXPLAIN QUERY PLAN ' + feedSql).all('repo', 'edge', 10000, 101, 0);
    console.log(JSON.stringify(result));
  } finally { store.close(); }
`;

  let result: any;

  beforeAll(() => {
    const directory = mkdtempSync(join(tmpdir(), "owned-prompt-window-"));
    try {
      const child = Bun.spawnSync([process.execPath, "-e", fixture], {
        cwd: join(import.meta.dir, "../.."),
        env: {
          ...process.env,
          FIXTURE_DATABASE: join(directory, "history.db"),
          CLAUDE_MEM_DATA_DIR: join(directory, "data"),
          CLAUDE_CONFIG_DIR: join(directory, "config"),
          CLAUDE_MEM_RUNTIME: "worker",
          CLAUDE_MEM_TELEMETRY_ENABLED: "false",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20_000,
      });
      if (child.exitCode !== 0) throw new Error(new TextDecoder().decode(child.stderr));
      result = JSON.parse(new TextDecoder().decode(child.stdout).trim().split("\n").at(-1)!);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  const idsOf = (page: any): number[] => page.items.map((row: any) => row.id);

  describe("bounded legacy prompt retry lookup in the feed", () => {
    it("preserves the inclusive ten-second window and newest-id tie break", () => {
      const id = result.ids;
      expect(idsOf(result.full)).toEqual([id.tieNew, id.insideNew, id.beyondNew, id.exactNew, id.beyondOld]);
      expect(result.full.hasMore).toBe(false);
    });

    it("paginates after retry removal without losing a page boundary", () => {
      const id = result.ids;
      expect(idsOf(result.first)).toEqual([id.tieNew, id.insideNew]);
      expect(result.first).toMatchObject({ offset: 0, limit: 2, hasMore: true });
      expect(idsOf(result.second)).toEqual([id.beyondNew, id.exactNew]);
      expect(result.second).toMatchObject({ offset: 2, limit: 2, hasMore: true });
      expect(idsOf(result.third)).toEqual([id.beyondOld]);
      expect(result.third.hasMore).toBe(false);
      expect(idsOf(result.beyond)).toEqual([]);
      expect(result.beyond.hasMore).toBe(false);
    });

    it("keeps distinct native identities while deduplicating only legacy retries", () => {
      const id = result.ids;
      expect(idsOf(result.native)).toEqual([id.legacyNew, id.nativeSecond, id.nativeFirst]);
      expect(result.native.items.map((row: any) => row.prompt_text)).toEqual(Array(3).fill("repeated turn"));
    });

    it("keeps content-session, project and platform scopes independent", () => {
      expect(idsOf(result.codex)).toEqual([result.ids.codex]);
      expect(idsOf(result.other)).toEqual([result.ids.other]);
      expect(result.full.items.every((row: any) => row.platform_source === "claude")).toBe(true);
    });

    it("uses both time bounds for the actual feed subquery after reopening existing storage", () => {
      const boundedLookup = result.plan.some(
        (row: { detail: string }) =>
          /\bduplicate\b/.test(row.detail) &&
          row.detail.includes("created_at_epoch>?") &&
          row.detail.includes("created_at_epoch<?"),
      );
      expect(boundedLookup).toBe(true);
      expect(result.unchanged).toBe(true);
    });
  });
});

describe("provider-classifiers.test.ts", () => {
  // Hard cases per F4 spec — provider-specific classifiers must map raw HTTP

  // shapes / SDK errors to ClassifiedProviderError with the right kind.

  describe("classifyOpenRouterError", () => {
    it("classifies the litellm error envelope the query path forwards (numeric code, 200) as an output failure", () => {
      const message = "Unable to get json response - Expecting value: line 45 column 1 (char 44)";
      const err = classifyOpenRouterError({
        status: 200,
        bodyText: JSON.stringify({ error: { code: 200, message } }),
        cause: new Error(`OpenRouter API error: 200 - ${message}`),
        requestId: "or-req-litellm",
      });
      expect(err.kind).toBe("unrecoverable");
      expect(err.paidSendOutcome).toBe("output_failure");
      expect(err.message).toBe(`OpenRouter upstream output failure (status 200): ${message}`);
      expect(err.requestId).toBe("or-req-litellm");
    });

    it("keeps a litellm output failure in a 200 envelope with a 5xx code an output failure", () => {
      const err = classifyOpenRouterError({
        status: 200,
        bodyText: JSON.stringify({
          error: {
            code: 502,
            message: "Unable to get json response - Expecting value: line 1 column 1",
          },
        }),
        cause: new Error("x"),
      });
      expect(err.kind).toBe("unrecoverable");
      expect(err.paidSendOutcome).toBe("output_failure");
    });

    it("classifies a model deprecation inside a 200 error envelope as model_unavailable", () => {
      const err = classifyOpenRouterError({
        status: 200,
        bodyText: JSON.stringify({
          error: { message: "This model has been deprecated", code: 404 },
        }),
        cause: new Error("200 error envelope"),
      });
      expect(err.code).toBe("model_unavailable");
    });

    it("only reads model-unavailable phrasing on a 400/404 or a 200 envelope", () => {
      const upstream = classifyOpenRouterError({
        status: 503,
        bodyText: "No endpoints found for vendor/model.",
        cause: new Error("503"),
      });
      expect(upstream.kind).toBe("transient");
      expect(upstream.code).toBeUndefined();
    });

    it("keeps the header request id on a 402 with an error envelope", () => {
      const err = classifyOpenRouterError({
        status: 402,
        bodyText: JSON.stringify({
          error: { code: "allowance_exhausted", message: "Used up." },
        }),
        cause: new Error("402"),
        requestId: "from-header",
      });
      expect(err.kind).toBe("quota_exhausted");
      expect(err.requestId).toBe("from-header");
    });

    it("classifies an envelope with an unrecognised code by its status", () => {
      const err = classifyOpenRouterError({
        status: 500,
        bodyText: JSON.stringify({
          error: { code: "something_else", message: "boom" },
        }),
        cause: new Error("500"),
      });
      expect(err.kind).toBe("transient");
      expect(err.code).toBeUndefined();
      expect(err.message).toBe("OpenRouter upstream error (status 500): boom");
    });

    it("classifies 429 with no Retry-After as rate_limit with no retryAfterMs", () => {
      const headers = new Headers(); // no Retry-After
      const err = classifyOpenRouterError({
        status: 429,
        bodyText: "rate limit exceeded",
        headers,
        cause: new Error("429"),
      });
      expect(err.kind).toBe("rate_limit");
      expect(err.retryAfterMs).toBeUndefined();
    });

    it('classifies 500 with body containing "quota exceeded" as quota_exhausted', () => {
      const err = classifyOpenRouterError({
        status: 500,
        bodyText: "something quota exceeded",
        cause: new Error("500"),
      });
      expect(err.kind).toBe("quota_exhausted");
    });

    it('classifies "insufficient credits" body as quota_exhausted regardless of status', () => {
      const err = classifyOpenRouterError({
        status: 402,
        bodyText: "insufficient credits",
        cause: new Error("402"),
      });
      expect(err.kind).toBe("quota_exhausted");
    });

    // OpenRouter refuses a flagged INPUT with a 403. It says nothing about the
    // key: the next observation goes through. As auth_invalid it would pause all
    // memory for a cooldown under "credentials refused".
    it("classifies a moderation 403 (input flagged) as unrecoverable, not auth_invalid", () => {
      const err = classifyOpenRouterError({
        status: 403,
        bodyText: JSON.stringify({
          error: {
            code: 403,
            message: 'openai/gpt-4o-mini requires moderation on OpenAI. Your input was flagged for "harassment".',
            metadata: {
              reasons: ["harassment"],
              flagged_input: "the observed tool output",
              provider_name: "OpenAI",
              model_slug: "openai/gpt-4o-mini",
            },
          },
        }),
        cause: new Error("403"),
      });
      expect(err.kind).toBe("unrecoverable");
      expect(err.message).toContain("Your input was flagged");
    });

    it("keeps a 403 that refuses the key itself as auth_invalid", () => {
      const err = classifyOpenRouterError({
        status: 403,
        bodyText: JSON.stringify({
          error: { code: 403, message: "This API key has been disabled." },
        }),
        cause: new Error("403"),
      });
      expect(err.kind).toBe("auth_invalid");
    });

    it("classifies network error (no status) as transient", () => {
      const cause = new Error("ECONNRESET");
      const err = classifyOpenRouterError({ cause });
      expect(err.kind).toBe("transient");
    });

    // Never pay twice (Phase 1): litellm's "Unable to get json response" means
    // the model ran and was billed and only its output was lost. These used to be
    // transient (retried); a resend pays for the same work again, so they are now
    // output failures that are never retried.
    it("classifies a 200 body-level litellm parse error as an output failure (never retried)", () => {
      const err = classifyOpenRouterError({
        status: 200,
        bodyText: "200 Unable to get json response - Expecting value: line 45 column 1",
        cause: new Error("OpenRouter API error: 200 - Unable to get json response"),
      });
      expect(err.kind).toBe("unrecoverable");
      expect(err.paidSendOutcome).toBe("output_failure");
    });

    // OpenRouter sends a failure after the request was accepted as a 200 whose
    // envelope's numeric `error.code` is the real status (#6447).
    it.each([
      [429, "openai/gpt-6-luna is temporarily rate-limited upstream.", "rate_limit"],
      [503, "The system is currently experiencing high demand and cannot process your request.", "transient"],
      [502, "Provider returned error", "transient"],
    ])("classifies a 200 error envelope with code %i by that code", (code, message, kind) => {
      const err = classifyOpenRouterError({
        status: 200,
        bodyText: JSON.stringify({ error: { code, message } }),
        headers: new Headers({ "retry-after": "7" }),
        cause: new Error(`OpenRouter API error: ${code} - ${message}`),
      });
      expect(err.kind).toBe(kind);
      expect(err.message).toContain(`(status ${code}): ${message}`);
      if (kind === "rate_limit") expect(err.retryAfterMs).toBe(7_000);
    });

    // The model ran and was billed: a 5xx code must not turn it into a resend.

    it('classifies litellm "expecting value" markers as an output failure regardless of a non-standard status', () => {
      const err = classifyOpenRouterError({
        status: 418,
        bodyText: "Expecting value: line 1 column 1 (char 0)",
        cause: new Error("418"),
      });
      expect(err.paidSendOutcome).toBe("output_failure");
    });

    // --- Model unavailable (#3659): the configured model id itself is gone ---

    it.each([
      [404, "This model has been deprecated. It is recommended to migrate to xiaomi/mimo-v2.5"],
      [400, "xiaomi/mimo-v2-flash:free is not a valid model ID"],
      [404, "No endpoints found for xiaomi/mimo-v2-flash:free."],
    ])('classifies a %i "%s" as model_unavailable with a change-the-model remedy', (status, message) => {
      const err = classifyOpenRouterError({
        status,
        bodyText: JSON.stringify({ error: { message, code: status } }),
        cause: new Error(String(status)),
        requestId: "req-1",
      });
      expect(err.kind).toBe("unrecoverable");
      expect(err.code).toBe("model_unavailable");
      expect(err.message).toBe(`OpenRouter model unavailable (status ${status}): ${message}`);
      expect(err.action).toContain("CLAUDE_MEM_OPENROUTER_MODEL");
      expect(err.url).toBe("https://openrouter.ai/models");
      expect(err.requestId).toBe("req-1");
    });

    it("keeps an unrelated 400/404 a plain bad request", () => {
      const unrelated = classifyOpenRouterError({
        status: 400,
        bodyText: JSON.stringify({
          error: {
            message: 'Input required: specify "prompt" or "messages"',
            code: 400,
          },
        }),
        cause: new Error("400"),
      });
      expect(unrelated.kind).toBe("unrecoverable");
      expect(unrelated.code).toBeUndefined();
      expect(unrelated.message).toContain("bad request");

      // Free-model privacy settings, not a missing model: the upstream message
      // already carries its own remedy link.
      const dataPolicy = classifyOpenRouterError({
        status: 404,
        bodyText: JSON.stringify({
          error: {
            message:
              "No endpoints found matching your data policy (Free model publication). Configure: https://openrouter.ai/settings/privacy",
            code: 404,
          },
        }),
        cause: new Error("404"),
      });
      expect(dataPolicy.code).toBeUndefined();
      expect(dataPolicy.message).toContain("bad request");
    });

    // --- Gateway taxonomy envelope: { error: { code, message, action, url, request_id } } ---

    // --- Legacy (raw OpenRouter) bodies: keep the upstream message, carry the request id ---

    it('classifies legacy 403 "Key limit exceeded" as quota_exhausted and keeps the manage-key URL', () => {
      const upstream =
        "Key limit exceeded (total limit). Manage it using https://openrouter.ai/workspaces/default/keys/94121a";
      const err = classifyOpenRouterError({
        status: 403,
        bodyText: JSON.stringify({ error: { message: upstream, code: 403 } }),
        cause: new Error("403"),
        requestId: "or-req-1",
      });
      expect(err.kind).toBe("quota_exhausted");
      expect(err.message).toBe(`OpenRouter quota exhausted (status 403): ${upstream}`);
      expect(err.message).toContain("Key limit exceeded");
      expect(err.message).toContain("https://openrouter.ai/");
      expect(err.requestId).toBe("or-req-1");
      expect(err.code).toBeUndefined();
    });

    it('classifies legacy 403 "Key limit exceeded (monthly limit)" as quota_exhausted', () => {
      const err = classifyOpenRouterError({
        status: 403,
        bodyText: JSON.stringify({
          error: {
            message: "Key limit exceeded (monthly limit). Manage it using https://openrouter.ai/keys/abc",
            code: 403,
          },
        }),
        cause: new Error("403"),
      });
      expect(err.kind).toBe("quota_exhausted");
      expect(err.message).toContain("Key limit exceeded (monthly limit)");
    });

    it("classifies legacy 402 (no marker) as quota_exhausted", () => {
      const err = classifyOpenRouterError({
        status: 402,
        bodyText: JSON.stringify({
          error: { message: "Payment required", code: 402 },
        }),
        cause: new Error("402"),
        requestId: "or-req-402",
      });
      expect(err.kind).toBe("quota_exhausted");
      expect(err.message).toBe("OpenRouter quota exhausted (status 402): Payment required");
      expect(err.requestId).toBe("or-req-402");
    });

    it('classifies legacy 401 "User not found." as auth_invalid with the body in the message', () => {
      const err = classifyOpenRouterError({
        status: 401,
        bodyText: JSON.stringify({
          error: { message: "User not found.", code: 401 },
        }),
        cause: new Error("401"),
        requestId: "or-req-401",
      });
      expect(err.kind).toBe("auth_invalid");
      expect(err.message).toBe("OpenRouter auth error (status 401): User not found.");
      expect(err.requestId).toBe("or-req-401");
    });

    it("classifies legacy 502 with a plain-text body as transient and keeps the body", () => {
      const err = classifyOpenRouterError({
        status: 502,
        bodyText: "bad gateway from cloudflare",
        cause: new Error("502"),
        requestId: "or-req-502",
      });
      expect(err.kind).toBe("transient");
      expect(err.message).toBe("OpenRouter upstream error (status 502): bad gateway from cloudflare");
      expect(err.requestId).toBe("or-req-502");
    });

    it("truncates a long non-JSON legacy body to 300 chars in the message", () => {
      const err = classifyOpenRouterError({
        status: 500,
        bodyText: "x".repeat(1000),
        cause: new Error("500"),
      });
      expect(err.kind).toBe("transient");
      expect(err.message).toBe(`OpenRouter upstream error (status 500): ${"x".repeat(300)}`);
    });

    it("classifies legacy 429 with the body and Retry-After preserved", () => {
      const err = classifyOpenRouterError({
        status: 429,
        bodyText: JSON.stringify({
          error: { message: "Rate limit exceeded", code: 429 },
        }),
        headers: new Headers({ "retry-after": "5" }),
        cause: new Error("429"),
        requestId: "or-req-429",
      });
      expect(err.kind).toBe("rate_limit");
      expect(err.retryAfterMs).toBe(5_000);
      expect(err.message).toBe("OpenRouter rate limit (status 429): Rate limit exceeded");
      expect(err.requestId).toBe("or-req-429");
    });

    it("classifies legacy 400 with the body in the message as unrecoverable", () => {
      const err = classifyOpenRouterError({
        status: 400,
        bodyText: JSON.stringify({
          error: { message: "model is required", code: 400 },
        }),
        cause: new Error("400"),
      });
      expect(err.kind).toBe("unrecoverable");
      expect(err.message).toBe("OpenRouter bad request (status 400): model is required");
    });
  });

  describe("describeProviderError", () => {
    it("renders message — action url (req id) when all parts are present", () => {
      const err = new ClassifiedProviderError("You have used your allowance.", {
        kind: "quota_exhausted",
        cause: null,
        code: "allowance_exhausted",
        action: "Add credits to continue.",
        url: "https://openrouter.ai/settings/credits",
        requestId: "abc",
      });
      expect(describeProviderError(err)).toBe(
        "You have used your allowance. — Add credits to continue. https://openrouter.ai/settings/credits (req abc)",
      );
    });

    it("omits missing parts", () => {
      expect(
        describeProviderError(
          new ClassifiedProviderError("Only message", {
            kind: "transient",
            cause: null,
          }),
        ),
      ).toBe("Only message");
      expect(
        describeProviderError(
          new ClassifiedProviderError("Msg", {
            kind: "transient",
            cause: null,
            requestId: "r1",
          }),
        ),
      ).toBe("Msg (req r1)");
      expect(
        describeProviderError(
          new ClassifiedProviderError("Msg", {
            kind: "transient",
            cause: null,
            action: "Do it.",
          }),
        ),
      ).toBe("Msg — Do it.");
      expect(
        describeProviderError(
          new ClassifiedProviderError("Msg", {
            kind: "transient",
            cause: null,
            url: "https://openrouter.ai/settings/credits",
          }),
        ),
      ).toBe("Msg https://openrouter.ai/settings/credits");
    });

    it("renders legacy classified errors (no structured fields) as message + request id", () => {
      const err = classifyOpenRouterError({
        status: 403,
        bodyText: JSON.stringify({
          error: {
            message: "Key limit exceeded (total limit). Manage it using https://openrouter.ai/keys/x",
            code: 403,
          },
        }),
        cause: new Error("403"),
        requestId: "or-1",
      });
      expect(describeProviderError(err)).toBe(
        "OpenRouter quota exhausted (status 403): Key limit exceeded (total limit). Manage it using https://openrouter.ai/keys/x (req or-1)",
      );
    });
  });

  describe("classifyClaudeError", () => {
    class OverloadedError extends Error {
      constructor() {
        super("Overloaded");
        this.name = "OverloadedError";
      }
    }

    const cases: Array<[string, () => Error, string, string?, string?]> = [
      ["classifies SDK-level OverloadedError as transient", () => new OverloadedError(), "transient"],
      [
        "classifies 529 status as transient",
        () => Object.assign(new Error("overloaded"), { status: 529 }),
        "transient",
      ],
      [
        "classifies anthropic error.type=overloaded_error as transient",
        () =>
          Object.assign(new Error("upstream"), {
            error: { type: "overloaded_error" },
          }),
        "transient",
      ],
      [
        'classifies "Invalid API key" message as auth_invalid',
        () => new Error("Invalid API key: configure ~/.claude-mem/.env"),
        "auth_invalid",
      ],
      [
        "classifies status=401 as auth_invalid",
        () => Object.assign(new Error("unauthorized"), { status: 401 }),
        "auth_invalid",
      ],
      [
        "classifies ENOENT spawn error as setup_required",
        () => Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" }),
        "setup_required",
      ],
      [
        "classifies a Windows .cmd shim EINVAL spawn error as setup_required",
        () =>
          Object.assign(new Error("spawn C:\\Users\\x\\codex.cmd EINVAL"), {
            code: "EINVAL",
          }),
        "setup_required",
      ],
      [
        'classifies a bare EINVAL error (no "spawn " prefix) as setup_required',
        () => new Error("posix_spawn failed with EINVAL"),
        "setup_required",
      ],
      [
        'classifies "Claude executable not found" as setup_required',
        () => new Error("Claude executable not found at $CLAUDE_CODE_PATH"),
        "setup_required",
      ],
      [
        "classifies too-old Claude CLI finder errors as setup_required",
        () =>
          new Error(
            "Every Claude CLI found is too old for claude-mem (each rejects flags the memory agent passes on every spawn)",
          ),
        "setup_required",
      ],
      [
        "classifies desktop app headless-mode setup error as setup_required",
        () =>
          new Error(
            'Found desktop app at "/Applications/Claude.app" but it doesn\'t support headless mode. Install Claude Code CLI: npm install -g @anthropic-ai/claude-code',
          ),
        "setup_required",
      ],
      [
        "classifies prompt-too-long as unrecoverable",
        () => new Error("Claude session context overflow: prompt is too long"),
        "unrecoverable",
      ],
      [
        "classifies structured context-window errors as unrecoverable",
        () => new Error("Claude SDK error: context window exceeded"),
        "unrecoverable",
      ],
      [
        "classifies status=429 as rate_limit",
        () => Object.assign(new Error("rate limited"), { status: 429 }),
        "rate_limit",
      ],
      [
        'classifies "quota exceeded" message as quota_exhausted',
        () => new Error("upstream: quota exceeded"),
        "quota_exhausted",
      ],
      [
        "classifies status=503 as transient",
        () => Object.assign(new Error("service unavailable"), { status: 503 }),
        "transient",
      ],
      [
        "classifies unrecognized_model message as unrecoverable",
        () => new Error('[claude-code:unrecognized_model] {"model":"auto","query_source":"sdk"}'),
        "unrecoverable",
      ],
      [
        'classifies "There\'s an issue with the selected model" message as unrecoverable',
        () =>
          new Error(
            "There's an issue with the selected model (auto). It may not exist or you may not have access to it.",
          ),
        "unrecoverable",
        "model_unavailable",
      ],
      [
        "classifies the SDK error that follows a model refusal as model_unavailable",
        () =>
          new Error(
            "Claude Code returned an error result: There's an issue with the selected model (auto). It may not exist or you may not have access to it. Run --model to pick a different model.",
          ),
        "unrecoverable",
        "model_unavailable",
        "CLAUDE_MEM_MODEL",
      ],
      [
        "classifies unknown error as transient (preserve old default)",
        () => new Error("something weird happened"),
        "transient",
      ],
    ];

    it.each(cases.map(([name, error, kind, code, action]) => [name, error, kind, code, action] as const))(
      "%s",
      (_name, error, kind, code, action) => {
        const err = classifyClaudeError(error());
        expect(isClassified(err)).toBe(true);
        expect(err.kind).toBe(kind);
        if (code !== undefined) expect(err.code).toBe(code);
        if (action !== undefined) expect(err.action).toContain(action);
      },
    );
  });
});

describe("provider-dispatch.test.ts", () => {
  const ENV_KEYS = [
    "CLAUDE_MEM_PROVIDER",
    "CLAUDE_MEM_OPENROUTER_API_KEY",
    "CLAUDE_MEM_OPENROUTER_BASE_URL",
    "CLAUDE_MEM_OPENAI_COMPAT_API_KEY",
    "CLAUDE_MEM_OPENAI_COMPAT_BASE_URL",
    "CLAUDE_MEM_OPENAI_COMPAT_MODEL",
    "CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER",
  ] as const;
  let savedEnv: Record<string, string | undefined>;
  let previousClaudeReadiness: (() => boolean) | null;

  beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      process.env[key] = "";
    }
    resetQuotaCooldownsForTesting();
    resetQuotaFallbackStateForTesting();
    previousClaudeReadiness = setClaudeFallbackReadinessForTesting(() => true);
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    setClaudeFallbackReadinessForTesting(previousClaudeReadiness);
    resetQuotaCooldownsForTesting();
    resetQuotaFallbackStateForTesting();
  });

  const pinOpenRouter = () => {
    process.env.CLAUDE_MEM_PROVIDER = "openrouter";
    process.env.CLAUDE_MEM_OPENROUTER_API_KEY = "sk-or-test-key";
  };

  it("returns claude for the default provider selection", () => {
    expect(getSelectedProvider()).toBe("claude");
    expect(selectProviderForGenerator()).toEqual({ provider: "claude" });
  });

  it("returns openrouter when selected and keyed, and claude when it has no key", () => {
    pinOpenRouter();
    expect(getSelectedProvider()).toBe("openrouter");
    process.env.CLAUDE_MEM_OPENROUTER_API_KEY = "";
    expect(getSelectedProvider()).toBe("claude");
  });

  it("returns openai-compatible when selected and fully configured", () => {
    process.env.CLAUDE_MEM_PROVIDER = "openai-compatible";
    process.env.CLAUDE_MEM_OPENAI_COMPAT_BASE_URL = "https://integrate.api.nvidia.com/v1";
    process.env.CLAUDE_MEM_OPENAI_COMPAT_API_KEY = "nvapi-test-key";
    process.env.CLAUDE_MEM_OPENAI_COMPAT_MODEL = "meta/llama-3.3-70b-instruct";
    expect(getSelectedProvider()).toBe("openai-compatible");
  });

  it("routes a held primary to the Claude fallback, naming what it stands in for", () => {
    pinOpenRouter();
    recordQuotaExhausted("openrouter", "Key limit exceeded");
    expect(selectProviderForGenerator()).toEqual({ provider: "claude", fallbackFrom: "openrouter" });
    expect(getSelectedProvider()).toBe("claude");
    expect(quotaServingProvider("openrouter")).toBe("claude");
  });

  it("stays on the held primary with the fallback turned off", () => {
    pinOpenRouter();
    process.env.CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER = "off";
    recordQuotaExhausted("openrouter", "Key limit exceeded");
    expect(selectProviderForGenerator()).toEqual({ provider: "openrouter" });
    expect(quotaServingProvider("openrouter")).toBeNull();
  });

  it("does not route around a refused credential", () => {
    pinOpenRouter();
    recordAuthCooldown("openrouter", "Invalid API key");
    expect(selectProviderForGenerator().provider).toBe("openrouter");
  });

  it("stays on the primary when the fallback cannot serve or is itself held", () => {
    pinOpenRouter();
    recordQuotaExhausted("openrouter", "Key limit exceeded");
    setClaudeFallbackReadinessForTesting(() => false);
    expect(selectProviderForGenerator().provider).toBe("openrouter");
    setClaudeFallbackReadinessForTesting(() => true);
    recordQuotaExhausted("claude", "Claude usage limit");
    expect(selectProviderForGenerator().provider).toBe("openrouter");
  });

  it("never offers a provider as its own fallback", () => {
    pinOpenRouter();
    process.env.CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER = "openrouter";
    expect(quotaFallbackTarget("openrouter")).toBeNull();
    expect(routeAroundUnservableProvider("openrouter", "outage", "unavailable")).toBeNull();
  });

  it("routes an unservable primary to the fallback and arms its short window", () => {
    pinOpenRouter();
    expect(routeAroundUnservableProvider("openrouter", "upstream outage", "unavailable")).toBe("claude");
    expect(isQuotaCooldownHolding("openrouter")).toBe(true);
    expect(selectProviderForGenerator()).toEqual({ provider: "claude", fallbackFrom: "openrouter" });
  });
});

describe("provider-key-pool-wiring.test.ts", () => {
  const ENV_KEYS = [
    "CLAUDE_MEM_PROVIDER",
    "CLAUDE_MEM_OPENROUTER_API_KEY",
    "CLAUDE_MEM_OPENROUTER_API_KEYS",
    "CLAUDE_MEM_OPENROUTER_BASE_URL",
    "CLAUDE_MEM_OPENROUTER_MODEL",

    "OPENROUTER_BASE_URL",
  ] as const;

  describe("key pool wiring", () => {
    let savedEnv: Record<string, string | undefined>;

    beforeEach(() => {
      savedEnv = {};
      for (const key of ENV_KEYS) {
        savedEnv[key] = process.env[key];
        delete process.env[key];
      }
      process.env.CLAUDE_MEM_OPENROUTER_API_KEYS = "";
    });

    afterEach(() => {
      for (const key of ENV_KEYS) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    });

    describe("OpenRouter", () => {
      it("is a single-entry pool when only the legacy key is set", () => {
        process.env.CLAUDE_MEM_OPENROUTER_API_KEY = "sk-or-one";
        process.env.CLAUDE_MEM_OPENROUTER_BASE_URL = "";

        const config = resolveOpenRouterConfig();
        expect(config.apiKey).toBe("sk-or-one");
        expect(config.apiKeys).toEqual(["sk-or-one"]);
      });

      it("appends the list behind the legacy key", () => {
        process.env.CLAUDE_MEM_OPENROUTER_API_KEY = "sk-or-one";
        process.env.CLAUDE_MEM_OPENROUTER_API_KEYS = "sk-or-two\nsk-or-three";
        process.env.CLAUDE_MEM_OPENROUTER_BASE_URL = "";

        expect(resolveOpenRouterConfig().apiKeys).toEqual(["sk-or-one", "sk-or-two", "sk-or-three"]);
        expect(resolveOpenRouterConfig().apiKeys).toHaveLength(3);
      });

      it("stays available when keys come only from the list", () => {
        process.env.CLAUDE_MEM_OPENROUTER_API_KEY = "";
        process.env.CLAUDE_MEM_OPENROUTER_API_KEYS = "sk-or-listed";
        process.env.CLAUDE_MEM_OPENROUTER_BASE_URL = "";

        expect(resolveOpenRouterConfig().apiKey).toBe("sk-or-listed");
        expect(isOpenRouterAvailable()).toBe(true);
      });

      it("pools normally against a user-owned custom base URL", () => {
        process.env.CLAUDE_MEM_OPENROUTER_API_KEY = "sk-own-1";
        process.env.CLAUDE_MEM_OPENROUTER_API_KEYS = "sk-own-2";
        process.env.CLAUDE_MEM_OPENROUTER_BASE_URL = "https://api.deepseek.com/v1";

        expect(resolveOpenRouterConfig().apiKeys).toEqual(["sk-own-1", "sk-own-2"]);
      });

      it("does not report availability with no keys anywhere", () => {
        process.env.CLAUDE_MEM_OPENROUTER_API_KEY = "";
        process.env.CLAUDE_MEM_OPENROUTER_API_KEYS = "";
        process.env.CLAUDE_MEM_OPENROUTER_BASE_URL = "";

        expect(isOpenRouterAvailable()).toBe(false);
        expect(resolveOpenRouterConfig().apiKeys).toHaveLength(0);
      });
    });
  });
});

describe("provider-switch-boundary.test.ts", () => {
  /**
   * #4846: a running generator in an active session never idles out, so a
   * provider change (the primary back after a fallback) must take effect at the
   * next message boundary, not when the generator finishes.
   */

  function makeDbManager(): DatabaseManager {
    return {
      getSessionById: () => ({
        content_session_id: "content-switch",
        project: "proj",
        platform_source: "claude",
        user_prompt: "do the thing",
        memory_session_id: null,
      }),
      getSessionStore: () => ({
        getPromptNumberFromUserPrompts: () => 1,
      }),
      getChromaSync: () => undefined,
    } as unknown as DatabaseManager;
  }

  function queue(sm: SessionManager, sessionDbId: number, toolUseId: string): void {
    sm.queueObservation(sessionDbId, {
      tool_name: "Read",
      tool_input: {},
      tool_response: {},
      prompt_number: 1,
      toolUseId,
    });
  }

  let spies: ReturnType<typeof spyOn>[] = [];

  describe("provider switch at the next message boundary (#4846)", () => {
    beforeEach(() => {
      spies = [
        spyOn(logger, "info").mockImplementation(() => {}),
        spyOn(logger, "debug").mockImplementation(() => {}),
        spyOn(logger, "warn").mockImplementation(() => {}),
        spyOn(logger, "error").mockImplementation(() => {}),
      ];
    });

    afterEach(() => {
      spies.forEach((s) => s.mockRestore());
    });

    it("ends the message iterator before it hands out the next message, keeping the queue", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(41, "do the thing", 1);
      queue(sm, 41, "tu-41-a");
      queue(sm, 41, "tu-41-b");

      const iterator = sm.getMessageIterator(41);
      const first = await iterator.next();
      expect(first.done).toBe(false);
      await sm.confirmClaimedMessages(41);

      session.providerSwitchPending = true;
      const second = await iterator.next();

      expect(second.done).toBe(true);
      expect(session.abortReason).toBe("provider_switch:boundary");
      expect(session.abortController.signal.aborted).toBe(true);
      expect(session.claimedMessageIds).toEqual([]);
      expect(sm.getMessageBuffer().getPendingCount(41)).toBe(1);

      // The next generator gets the message the switch held back.
      session.abortController = new AbortController();
      session.abortReason = null;
      session.providerSwitchPending = false;
      const next = sm.getMessageIterator(41);
      const reclaimed = await next.next();
      expect(reclaimed.done).toBe(false);
      expect(reclaimed.value?.toolUseId).toBe("tu-41-b");
      session.abortController.abort();
      await next.return?.(undefined);
    });

    it("keeps the session and resumes on the selected provider after the boundary switch", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(42, "do the thing", 1);
      queue(sm, 42, "tu-42-a");
      queue(sm, 42, "tu-42-b");
      session.providerSwitchPending = true;
      const ensureGeneratorRunning = mock(async () => {});
      const finalizeSession = mock(() => Promise.resolve());
      let pendingAtStart: boolean | undefined;

      await startGeneratorWithProvider(session, "claude", "observation", null, {
        sessionManager: sm,
        // A fallback generator: answers one message, then SessionRoutes sees the
        // primary selected again and asks for the switch.
        sdkAgent: {
          startSession: async (current: ActiveSession) => {
            pendingAtStart = current.providerSwitchPending;
            for await (const _message of sm.getMessageIterator(current.sessionDbId)) {
              await sm.confirmClaimedMessages(current.sessionDbId);
              current.providerSwitchPending = true;
            }
          },
        } as any,

        openRouterAgent: {} as any,
        workerService: {} as any,
        completionHandler: { finalizeSession } as any,
        ensureGeneratorRunning,
        maybeSelfHealStaleClaudeSpawn: () => false,
      });
      await session.generatorPromise;

      expect(pendingAtStart).toBe(false);
      expect(finalizeSession).not.toHaveBeenCalled();
      expect(sm.getSession(42)).toBe(session);
      expect(session.pausedReason).toBe("provider_switch");
      expect(sm.getMessageBuffer().getPendingCount(42)).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(ensureGeneratorRunning).toHaveBeenCalledWith(42, "provider-switch");
    });
  });
});

describe("queued-summary-origin.test.ts", () => {
  describe("queued summary origin", () => {
    for (const kind of ["next-prompt", "older-observation", "spooled-stop"]) {
      it(`stores the prompt that produced the Stop: ${kind}`, async () => {
        const cleanup: Array<() => void> = [];
        try {
          const settings = spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
            ...SettingsDefaultsManager.getAllDefaults(),
            CLAUDE_MEM_OPENROUTER_API_KEY: "owned-fixture-key",
            CLAUDE_MEM_OBSERVER_CONTEXT_WINDOW: "200000",
            CLAUDE_MEM_OBSERVE_BARE_PROMPTS: "false",
            CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED: "false",
          }));
          cleanup.push(() => settings.mockRestore());
          const mode = ModeManager.getInstance() as unknown as {
            activeMode: unknown;
            activeModeId: unknown;
            loadMode(id: string): unknown;
          };
          const priorMode = mode.activeMode,
            priorId = mode.activeModeId;
          cleanup.push(() => {
            mode.activeMode = priorMode;
            mode.activeModeId = priorId;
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
          const contentId = `owned-summary-${kind}`;
          const sid = store.createSDKSession(contentId, "owned-project", "First request");
          store.saveUserPrompt(contentId, 1, "First request", sid);
          const firstAt = (
            store.db.query("SELECT created_at_epoch FROM user_prompts WHERE session_db_id = ?").get(sid) as {
              created_at_epoch: number;
            }
          ).created_at_epoch;
          const session = manager.initializeSession(sid, "First request", 1);
          cleanup.push(() => {
            session.abortController.abort();
            manager.removeSessionImmediate(sid);
          });
          const advance = () => {
            store.saveUserPrompt(contentId, 2, "Second request", sid);
            store.db
              .query("UPDATE user_prompts SET created_at_epoch = ? WHERE session_db_id = ? AND prompt_number = 2")
              .run(firstAt + 100, sid);
            manager.initializeSession(sid, "Second request", 2);
          };
          if (kind === "older-observation") {
            manager.queueObservation(sid, {
              tool_name: "Read",
              tool_input: { file_path: "owned.ts" },
              tool_response: "contents",
              prompt_number: 1,
            });
            advance();
          }
          if (kind === "spooled-stop") advance();
          const outcome = await ingestSummarize(
            {
              contentSessionId: contentId,
              platformSource: "claude",
              lastAssistantMessage: "Completed the owned task",
              ...(kind === "spooled-stop" ? { enqueuedAtEpochMs: firstAt + 50 } : {}),
            },
            {
              sessionManager: manager,
              dbManager: db,
              eventBroadcaster: { broadcastSummarizeQueued() {} } as any,
              ensureGeneratorRunning: async () => {},
            },
          );
          expect(outcome.status).toBe("accepted");
          if (kind === "next-prompt") advance();
          const expected = kind === "older-observation" ? 2 : 1;
          const realFetch = globalThis.fetch;
          const server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            async fetch(req) {
              const body = (await req.json()) as {
                messages: Array<{ content: string }>;
              };
              const text = body.messages.at(-1)!.content;
              const summary = text.includes("MODE SWITCH: PROGRESS SUMMARY");
              return Response.json({
                choices: [
                  {
                    message: {
                      content: summary
                        ? "<summary><request>Owned summary</request><completed>Completed the owned task</completed></summary>"
                        : "<observation><type>discovery</type><title>Owned file</title></observation>",
                    },
                    finish_reason: "stop",
                  },
                ],
                usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
              });
            },
          });
          cleanup.push(() => server.stop(true));
          const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((_input, init) =>
            realFetch(`http://127.0.0.1:${server.port}/generate`, init),
          );
          cleanup.push(() => fetchSpy.mockRestore());
          const provider = new OpenRouterProvider(db, manager);
          await provider.startSession(session, {
            broadcastProcessingStatus() {
              if (manager.getTotalQueueDepth() === 0) session.abortController.abort();
            },
          });
          const rows = store.db.query("SELECT request, prompt_number FROM session_summaries").all();
          expect(rows).toEqual([{ request: "Owned summary", prompt_number: expected }]);
          if (kind === "next-prompt" || kind === "spooled-stop") expect(session.lastPromptNumber).toBe(2);
          expect(manager.getTotalQueueDepth()).toBe(0);
          if (kind === "older-observation") {
            const retainedPromptNumber = session.lastPromptNumber;
            const observations = store.db.query("SELECT title, prompt_number FROM observations").all();
            expect(observations).toEqual([{ title: "Owned file", prompt_number: 1 }]);
            manager.queueObservation(sid, {
              tool_name: "Read",
              tool_input: { file_path: "next.ts" },
              tool_response: "next contents",
              prompt_number: 2,
            });
            session.abortController = new AbortController();
            await provider.startSession(session, {
              broadcastProcessingStatus() {
                if (manager.getTotalQueueDepth() === 0) session.abortController.abort();
              },
            });
            const continued = session.conversationHistory[0].content.includes(
              (mode as any).getActiveMode().prompts.continuation_greeting,
            );
            expect(continued).toBe(true);
            expect(retainedPromptNumber).toBe(2);
            expect(session.lastPromptNumber).toBe(2);
          }
        } finally {
          for (const release of cleanup.reverse()) release();
        }
      }, 10000);
    }
  });
});

describe("quota-cooldown.test.ts", () => {
  describe("quota cooldown breaker (#3634)", () => {
    beforeEach(() => {
      resetQuotaCooldownsForTesting();
    });

    // The breaker is process-global by design (a user's quota is per-account, not
    // per-session), so a cooldown left armed here would gate generator starts in
    // every later test file in this bun process.
    afterAll(() => {
      resetQuotaCooldownsForTesting();
    });

    it("is inactive until a provider reports the allowance exhausted", () => {
      expect(isQuotaCooldownActive("claude")).toBe(false);
      expect(getQuotaCooldown("claude")).toBeNull();
    });

    it("withholds requests for the cooldown window once armed", () => {
      recordQuotaExhausted("claude", "Weekly limit reached", "weekly");

      expect(isQuotaCooldownActive("claude")).toBe(true);
      expect(getQuotaCooldown("claude")?.window).toBe("weekly");
    });

    it("is scoped per provider — one capped provider does not gate the others", () => {
      recordQuotaExhausted("openrouter", "Spend cap reached");

      expect(isQuotaCooldownActive("openrouter")).toBe(true);
      expect(isQuotaCooldownActive("claude")).toBe(false);
      expect(isQuotaCooldownActive("openai-compatible")).toBe(false);
    });

    it("lets exactly one probe through once the window elapses", () => {
      const armedAt = Date.now();
      recordQuotaExhausted("claude", "Weekly limit reached", undefined, armedAt);

      const justBefore = armedAt + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS - 1;
      const justAfter = armedAt + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS + 1;

      expect(isQuotaCooldownActive("claude", justBefore)).toBe(true);
      expect(isQuotaCooldownActive("claude", justAfter)).toBe(false);
      // State is retained after expiry so a failed probe can re-arm rather than
      // starting from a clean slate.
      expect(getQuotaCooldown("claude")).not.toBeNull();
    });

    it("re-arms on a failed probe, restamping the window", () => {
      recordQuotaExhausted("claude", "Weekly limit reached");
      const first = getQuotaCooldown("claude")!.armedAtMs;

      const reArmed = recordQuotaExhausted("claude", "Weekly limit reached");

      expect(reArmed.armedAtMs).toBeGreaterThanOrEqual(first);
      expect(isQuotaCooldownActive("claude", reArmed.armedAtMs + 1)).toBe(true);
    });

    it("clears immediately on success so recovery does not wait out the window", () => {
      recordQuotaExhausted("claude", "Weekly limit reached");
      expect(isQuotaCooldownActive("claude")).toBe(true);

      clearQuotaCooldown("claude");

      expect(isQuotaCooldownActive("claude")).toBe(false);
      expect(getQuotaCooldown("claude")).toBeNull();
    });

    it("admits every caller when no breaker is armed", () => {
      // No breaker means no probe to own, so neither admission carries a claim.
      expect(tryAdmitQuotaProbe("claude")).toEqual({
        admitted: true,
        claimId: null,
      });
      expect(tryAdmitQuotaProbe("claude")).toEqual({
        admitted: true,
        claimId: null,
      });
    });

    it("withholds every caller while the window is still cooling", () => {
      recordQuotaExhausted("claude", "Weekly limit reached");

      expect(tryAdmitQuotaProbe("claude").admitted).toBe(false);
      expect(tryAdmitQuotaProbe("claude").admitted).toBe(false);
    });

    it("admits exactly ONE concurrent caller after expiry, not all of them", () => {
      // The reported machine ran 28-69 live sessions; they all observe the window
      // elapse at the same instant, so a bare time check would let them all send.
      const armedAt = Date.now();
      recordQuotaExhausted("claude", "Weekly limit reached", undefined, armedAt);
      const afterExpiry = armedAt + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS + 1;

      const admitted = Array.from({ length: 28 }, () => tryAdmitQuotaProbe("claude", afterExpiry)).filter(
        (result) => result.admitted,
      );

      expect(admitted).toHaveLength(1);
    });

    it("keeps withholding while the claimed probe is still in flight", () => {
      const armedAt = Date.now();
      recordQuotaExhausted("claude", "Weekly limit reached", undefined, armedAt);
      const afterExpiry = armedAt + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS + 1;

      expect(tryAdmitQuotaProbe("claude", afterExpiry).admitted).toBe(true);
      // Much later, but still unresolved and not yet stale.
      expect(tryAdmitQuotaProbe("claude", afterExpiry + QUOTA_PROBE_STALE_MS - 1).admitted).toBe(false);
    });

    it("re-admits once a claimed probe goes stale, so a dead generator cannot wedge the provider shut", () => {
      const armedAt = Date.now();
      recordQuotaExhausted("claude", "Weekly limit reached", undefined, armedAt);
      const afterExpiry = armedAt + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS + 1;

      expect(tryAdmitQuotaProbe("claude", afterExpiry).admitted).toBe(true);
      expect(tryAdmitQuotaProbe("claude", afterExpiry + QUOTA_PROBE_STALE_MS + 1).admitted).toBe(true);
    });

    it("releases the claim on a generator exit that neither succeeded nor re-armed", () => {
      const armedAt = Date.now();
      recordQuotaExhausted("claude", "Weekly limit reached", undefined, armedAt);
      const afterExpiry = armedAt + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS + 1;

      const claim = tryAdmitQuotaProbe("claude", afterExpiry);
      expect(claim.admitted).toBe(true);
      expect(tryAdmitQuotaProbe("claude", afterExpiry).admitted).toBe(false);

      releaseQuotaProbe("claude", claim.claimId);

      expect(tryAdmitQuotaProbe("claude", afterExpiry).admitted).toBe(true);
    });

    it("does not let a generator admitted before the breaker release a later session\u2019s probe", () => {
      // The overlap that made an unscoped release wrong: session A started while
      // the provider was healthy, so it owns no probe at all. The breaker then
      // arms and expires, session B claims the sole probe, and only afterwards
      // does A's long-running generator exit.
      const sessionA = tryAdmitQuotaProbe("claude");
      expect(sessionA).toEqual({ admitted: true, claimId: null });

      const armedAt = Date.now();
      recordQuotaExhausted("claude", "Weekly limit reached", undefined, armedAt);
      const afterExpiry = armedAt + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS + 1;

      const sessionB = tryAdmitQuotaProbe("claude", afterExpiry);
      expect(sessionB.admitted).toBe(true);

      // A exits. Its request is long over, but B's probe is still in flight.
      releaseQuotaProbe("claude", sessionA.claimId);

      // Session C must stay withheld: B is still waiting on the provider.
      expect(tryAdmitQuotaProbe("claude", afterExpiry).admitted).toBe(false);
      expect(getQuotaCooldown("claude")?.probeInFlightSinceMs).toBe(afterExpiry);
    });

    it("does not let the owner of a stale probe release the takeover that replaced it", () => {
      const armedAt = Date.now();
      recordQuotaExhausted("claude", "Weekly limit reached", undefined, armedAt);
      const afterExpiry = armedAt + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS + 1;

      const abandoned = tryAdmitQuotaProbe("claude", afterExpiry);
      expect(abandoned.admitted).toBe(true);

      // Its generator never reached any exit path, so the claim went stale and
      // the next caller took over.
      const takeover = tryAdmitQuotaProbe("claude", afterExpiry + QUOTA_PROBE_STALE_MS + 1);
      expect(takeover.admitted).toBe(true);
      expect(takeover.claimId).not.toBe(abandoned.claimId);

      // The abandoned generator finally dies and releases.
      releaseQuotaProbe("claude", abandoned.claimId);

      expect(tryAdmitQuotaProbe("claude", afterExpiry + QUOTA_PROBE_STALE_MS + 2).admitted).toBe(false);
    });

    it("does not let a probe from a cleared breaker release the probe of the next one", () => {
      const firstArmedAt = Date.now();
      recordQuotaExhausted("claude", "Weekly limit reached", undefined, firstArmedAt);
      const afterFirstExpiry = firstArmedAt + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS + 1;

      const first = tryAdmitQuotaProbe("claude", afterFirstExpiry);
      expect(first.admitted).toBe(true);

      // That probe succeeded, so the breaker went away entirely...
      clearQuotaCooldown("claude");
      // ...and a later exhaustion armed a fresh one that has since expired.
      const secondArmedAt = Date.now();
      recordQuotaExhausted("claude", "Weekly limit reached", undefined, secondArmedAt);
      const afterSecondExpiry = secondArmedAt + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS + 1;

      const second = tryAdmitQuotaProbe("claude", afterSecondExpiry);
      expect(second.admitted).toBe(true);

      // The first generator's exit must not reopen the second breaker.
      releaseQuotaProbe("claude", first.claimId);

      expect(tryAdmitQuotaProbe("claude", afterSecondExpiry).admitted).toBe(false);
    });

    it("clears the in-flight claim when the probe fails and re-arms", () => {
      const armedAt = Date.now();
      recordQuotaExhausted("claude", "Weekly limit reached", undefined, armedAt);
      const afterExpiry = armedAt + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS + 1;
      expect(tryAdmitQuotaProbe("claude", afterExpiry).admitted).toBe(true);

      // The probe earned another refusal.
      const reArmed = recordQuotaExhausted("claude", "Weekly limit reached");

      expect(reArmed.probeInFlightSinceMs).toBeNull();
      // And the fresh window withholds again.
      expect(tryAdmitQuotaProbe("claude", reArmed.armedAtMs + 1).admitted).toBe(false);
    });

    it("scopes the probe claim per provider", () => {
      // One start time for both records. By default each record reads the clock
      // itself, and the claude one first loads settings.json to resolve its
      // credential profile (#4272), so under load the openrouter window opened a
      // few ms after armedAt and afterExpiry fell inside it.
      const armedAt = Date.now();
      recordQuotaExhausted("claude", "Weekly limit reached", undefined, armedAt);
      recordQuotaExhausted("openrouter", "Spend cap reached", undefined, armedAt);
      const afterExpiry = armedAt + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS + 1;

      expect(tryAdmitQuotaProbe("claude", afterExpiry).admitted).toBe(true);
      // Claiming claude's probe must not consume openrouter's.
      expect(tryAdmitQuotaProbe("openrouter", afterExpiry).admitted).toBe(true);
    });

    it("holds a rate-limit window for the short cooldown, not the quota one", () => {
      // Both reach this breaker through recordQuotaExhausted, so the window
      // string is the only thing separating a six-second throttle from a spent
      // billing period.
      const armedAt = Date.now();
      recordQuotaExhausted("openai-compatible", "Provider rate limited the request", "rate_limit", armedAt);

      expect(isQuotaCooldownActive("openai-compatible", armedAt + RATE_LIMIT_RECHECK_COOLDOWN_MS - 1)).toBe(true);
      expect(isQuotaCooldownActive("openai-compatible", armedAt + RATE_LIMIT_RECHECK_COOLDOWN_MS + 1)).toBe(false);
      // The default cooldown would still be withholding here.
      expect(RATE_LIMIT_RECHECK_COOLDOWN_MS).toBeLessThan(QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS);
    });

    it("admits the post-expiry probe on the short window too", () => {
      const armedAt = Date.now();
      recordQuotaExhausted("openai-compatible", "Provider rate limited the request", "rate_limit", armedAt);

      expect(tryAdmitQuotaProbe("openai-compatible", armedAt + 1).admitted).toBe(false);
      expect(tryAdmitQuotaProbe("openai-compatible", armedAt + RATE_LIMIT_RECHECK_COOLDOWN_MS + 1).admitted).toBe(true);
    });

    it("resolves the cooldown from the window, for every caller that reports it", () => {
      // The duration has to have one source. A caller reading the quota constant
      // directly reports a half-hour wait for a throttle that clears in ninety
      // seconds, which is what the worker log line did before this.
      expect(resolveQuotaCooldownMs("rate_limit")).toBe(RATE_LIMIT_RECHECK_COOLDOWN_MS);
      expect(resolveQuotaCooldownMs("weekly")).toBe(QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS);
      // An absent window is the quota window, so an unfamiliar provider is never
      // treated as transient by accident.
      expect(resolveQuotaCooldownMs(undefined)).toBe(QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS);
    });

    it("still lets an explicit duration override the window", () => {
      // Resolving from the window must not take away the pre-existing duration
      // parameter, which is how a caller pins the window for a test.
      const armedAt = Date.now();
      recordQuotaExhausted("openai-compatible", "Provider rate limited the request", "rate_limit", armedAt);

      // The window alone has already admitted by here...
      expect(isQuotaCooldownActive("openai-compatible", armedAt + RATE_LIMIT_RECHECK_COOLDOWN_MS + 1)).toBe(false);
      // ...and the explicit duration still withholds.
      expect(
        isQuotaCooldownActive(
          "openai-compatible",
          armedAt + RATE_LIMIT_RECHECK_COOLDOWN_MS + 1,
          QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS,
        ),
      ).toBe(true);
    });

    it("keeps the quota cooldown for an unrecognised or absent window", () => {
      // An unfamiliar window must not be treated as transient by accident: the
      // short cooldown is only for windows the provider named as a throttle.
      const armedAt = Date.now();
      recordQuotaExhausted("claude", "Weekly limit reached", "weekly", armedAt);
      recordQuotaExhausted("openrouter", "Spend cap reached", undefined, armedAt);

      expect(isQuotaCooldownActive("claude", armedAt + RATE_LIMIT_RECHECK_COOLDOWN_MS + 1)).toBe(true);
      expect(isQuotaCooldownActive("openrouter", armedAt + RATE_LIMIT_RECHECK_COOLDOWN_MS + 1)).toBe(true);
    });

    it("mirrors the rate-limit window expiry into observer-health", () => {
      const healthPath = join(paths.dataDir(), OBSERVER_HEALTH_FILENAME);
      recordQuotaExhausted("openai-compatible", "Provider rate limited the request", "rate_limit");

      const armed = readObserverHealth(healthPath)!;
      expect(armed.quotaCooldown!.window).toBe("rate_limit");
      // The banner has to expire when the breaker does, or it reports a live
      // outage for a throttle that cleared twenty-eight minutes ago.
      expect(armed.quotaCooldown!.until).toBe(armed.quotaCooldown!.armedAt + RATE_LIMIT_RECHECK_COOLDOWN_MS);
      expect(isObserverQuotaCooldownActive(armed)).toBe(true);
    });

    it("mirrors the pause that holds longest, not the one armed last", () => {
      // A throttle armed after a spent allowance clears in ninety seconds; the
      // allowance still has most of half an hour to run. Mirroring whichever was
      // armed last would drop the banner while capture is still paused.
      const healthPath = join(paths.dataDir(), OBSERVER_HEALTH_FILENAME);
      const now = Date.now();
      recordQuotaExhausted("claude", "Weekly limit reached", "weekly", now - 60_000);
      recordQuotaExhausted("openai-compatible", "Provider rate limited the request", "rate_limit", now);

      syncObserverHealthQuotaCooldown(now);
      const mirrored = readObserverHealth(healthPath)!.quotaCooldown!;
      expect(mirrored.provider).toBe("claude");
      expect(mirrored.until).toBe(now - 60_000 + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS);

      // Each window expires on its own clock: past the throttle, the allowance
      // is still the live pause.
      syncObserverHealthQuotaCooldown(now + RATE_LIMIT_RECHECK_COOLDOWN_MS + 1);
      expect(readObserverHealth(healthPath)!.quotaCooldown!.provider).toBe("claude");
    });

    it("re-mirrors windows armed by an older build when it reloads them", () => {
      // A build that held every window for the quota cooldown wrote that `until`
      // into observer-health.json. The breaker now resolves a rate-limit window
      // to ninety seconds; a reload that left the old mirror alone would keep the
      // banner up for half an hour on a throttle the breaker already released.
      const healthPath = join(paths.dataDir(), OBSERVER_HEALTH_FILENAME);
      const armedAt = Date.now();
      writeFileSync(
        join(paths.dataDir(), QUOTA_COOLDOWN_FILENAME),
        JSON.stringify([
          {
            provider: "openai-compatible",
            message: "Provider rate limited the request",
            window: "rate_limit",
            armedAtMs: armedAt,
          },
        ]),
      );
      recordObserverQuotaCooldown(
        {
          active: true,
          provider: "openai-compatible",
          armedAt,
          until: armedAt + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS,
          window: "rate_limit",
          message: "Provider rate limited the request",
        },
        healthPath,
      );

      // First read in this "process" hydrates from disk.
      expect(getQuotaCooldown("openai-compatible")?.window).toBe("rate_limit");
      expect(readObserverHealth(healthPath)!.quotaCooldown!.until).toBe(armedAt + RATE_LIMIT_RECHECK_COOLDOWN_MS);
    });

    it.each(["api-key", "subscription"] as const)("keeps the %s credential tag across a restart", (auth) => {
      const ledgerPath = join(paths.dataDir(), QUOTA_COOLDOWN_FILENAME);
      recordQuotaExhausted("claude", "Allowance spent", undefined, undefined, undefined, auth);
      const ledger = readFileSync(ledgerPath, "utf-8");
      expect(JSON.parse(ledger)[0].auth).toBe(auth);

      resetQuotaCooldownsForTesting();
      writeFileSync(ledgerPath, ledger);
      expect(getQuotaCooldown("claude")?.auth).toBe(auth);

      // Re-arming without a tag (the quota-fallback run was refused too) drops it.
      recordQuotaExhausted("claude", "Weekly limit reached", "weekly");
      expect(getQuotaCooldown("claude")?.auth).toBeUndefined();
    });

    it("mirrors the armed window into observer-health.json and clears it on success", () => {
      const healthPath = join(paths.dataDir(), OBSERVER_HEALTH_FILENAME);
      const priorFailures = readObserverHealth(healthPath)?.consecutiveFailures ?? 0;
      recordQuotaExhausted("claude", "Weekly limit reached", "weekly");

      const armed = readObserverHealth(healthPath)!;
      expect(armed.consecutiveFailures).toBe(priorFailures);
      expect(armed.quotaCooldown).not.toBeNull();
      expect(armed.quotaCooldown!.active).toBe(true);
      expect(armed.quotaCooldown!.provider).toBe("claude");
      expect(armed.quotaCooldown!.window).toBe("weekly");
      expect(armed.quotaCooldown!.until).toBe(armed.quotaCooldown!.armedAt + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS);
      expect(isObserverQuotaCooldownActive(armed)).toBe(true);
      // A cooldown is not a failure: arming must not itself trip the banner.
      expect(
        isObserverUnhealthy({
          ...armed,
          consecutiveFailures: 0,
          lastErrorAt: null,
        }),
      ).toBe(false);

      clearQuotaCooldown("claude");
      const cleared = readObserverHealth(healthPath);
      expect(cleared === null || cleared.quotaCooldown === null).toBe(true);
      expect(isObserverQuotaCooldownActive(cleared)).toBe(false);
    });

    it("stops mirroring a cooldown once its window has elapsed, but keeps its admission state (#4114)", () => {
      const healthPath = join(paths.dataDir(), OBSERVER_HEALTH_FILENAME);
      const armedAt = Date.now();
      recordQuotaExhausted("claude", "Weekly limit reached", "weekly", armedAt);
      expect(readObserverHealth(healthPath)!.quotaCooldown!.active).toBe(true);

      // A mirror pass after the window elapsed must not report the pause active —
      // admission already lets a probe through, so the banner would be stale.
      syncObserverHealthQuotaCooldown(armedAt + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS + 1);

      const health = readObserverHealth(healthPath);
      expect(health === null || health.quotaCooldown === null).toBe(true);
      // The breaker stays in the store: it still gates the single recovery probe.
      expect(getQuotaCooldown("claude")).not.toBeNull();
    });

    it("never mirrors an elapsed window, even after the live one clears (#4114)", () => {
      const healthPath = join(paths.dataDir(), OBSERVER_HEALTH_FILENAME);
      const now = Date.now();
      // gemini was capped two windows ago; claude is capped now.
      recordQuotaExhausted(
        "openai-compatible",
        "Old weekly limit",
        "weekly",
        now - QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS * 2,
      );
      recordQuotaExhausted("claude", "Weekly limit reached", "weekly", now);

      // Live claude is mirrored; elapsed gemini is not.
      syncObserverHealthQuotaCooldown(now);
      expect(readObserverHealth(healthPath)!.quotaCooldown!.provider).toBe("claude");

      // claude recovers. gemini's elapsed breaker must not resurface in the mirror.
      clearQuotaCooldown("claude");
      const health = readObserverHealth(healthPath);
      expect(health === null || health.quotaCooldown === null).toBe(true);
      // gemini's admission state is retained for its own future recovery probe.
      expect(getQuotaCooldown("openai-compatible")).not.toBeNull();
    });

    it("keeps an elapsed breaker when another provider is recorded, admitting one probe not all (#4116)", () => {
      const now = Date.now();
      // claude's window elapsed two windows ago and it has not recovered.
      recordQuotaExhausted("claude", "Weekly limit reached", undefined, now - QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS * 2);
      // Recording a second provider runs the mirror pass; it must not drop claude.
      recordQuotaExhausted("openai-compatible", "Spend cap reached");
      expect(getQuotaCooldown("claude")).not.toBeNull();

      // So concurrent recovery traffic still gets exactly one probe, not a burst.
      const admitted = Array.from({ length: 10 }, () => tryAdmitQuotaProbe("claude", now)).filter(
        (result) => result.admitted,
      );
      expect(admitted).toHaveLength(1);
    });
  });

  describe("isQuotaCooldownHolding (quota fallback)", () => {
    beforeEach(() => {
      resetQuotaCooldownsForTesting();
    });

    // The breaker is process-global and these tests arm it, on disk as well.
    afterEach(() => {
      resetQuotaCooldownsForTesting();
    });

    it("is false when no breaker is armed", () => {
      expect(isQuotaCooldownHolding("openai-compatible")).toBe(false);
    });

    it("holds for the whole cooldown window", () => {
      const armedAt = Date.now();
      recordQuotaExhausted("openai-compatible", "Daily limit reached", undefined, armedAt);
      expect(isQuotaCooldownHolding("openai-compatible", armedAt + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS - 1)).toBe(true);
    });

    it("holds a rate-limit window only for the short cooldown", () => {
      const armedAt = Date.now();
      recordQuotaExhausted("openai-compatible", "Provider rate limited the request", "rate_limit", armedAt);
      expect(isQuotaCooldownHolding("openai-compatible", armedAt + RATE_LIMIT_RECHECK_COOLDOWN_MS - 1)).toBe(true);
      expect(isQuotaCooldownHolding("openai-compatible", armedAt + RATE_LIMIT_RECHECK_COOLDOWN_MS + 1)).toBe(false);
    });

    it("stops holding once the window elapses with no probe in flight, so the primary can claim its probe", () => {
      recordQuotaExhausted(
        "openai-compatible",
        "Daily limit reached",
        undefined,
        Date.now() - QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS - 1,
      );
      expect(isQuotaCooldownHolding("openai-compatible")).toBe(false);
    });

    it("holds while the single post-expiry probe is in flight and fresh", () => {
      recordQuotaExhausted(
        "openai-compatible",
        "Daily limit reached",
        undefined,
        Date.now() - QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS - 1,
      );
      const claimedAt = Date.now();
      expect(tryAdmitQuotaProbe("openai-compatible", claimedAt).admitted).toBe(true);
      expect(isQuotaCooldownHolding("openai-compatible", claimedAt + QUOTA_PROBE_STALE_MS - 1)).toBe(true);
    });

    it("stops holding once that probe goes stale", () => {
      recordQuotaExhausted(
        "openai-compatible",
        "Daily limit reached",
        undefined,
        Date.now() - QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS - 1,
      );
      const claimedAt = Date.now();
      expect(tryAdmitQuotaProbe("openai-compatible", claimedAt).admitted).toBe(true);
      expect(isQuotaCooldownHolding("openai-compatible", claimedAt + QUOTA_PROBE_STALE_MS)).toBe(false);
    });

    it("never claims the probe", () => {
      recordQuotaExhausted(
        "openai-compatible",
        "Daily limit reached",
        undefined,
        Date.now() - QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS - 1,
      );
      isQuotaCooldownHolding("openai-compatible");
      isQuotaCooldownHolding("openai-compatible");
      expect(getQuotaCooldown("openai-compatible")!.probeInFlightSinceMs).toBeNull();
      expect(tryAdmitQuotaProbe("openai-compatible").admitted).toBe(true);
    });

    it("is scoped per provider", () => {
      recordQuotaExhausted("openai-compatible", "Daily limit reached");
      expect(isQuotaCooldownHolding("openai-compatible")).toBe(true);
      expect(isQuotaCooldownHolding("claude")).toBe(false);
    });

    it("does not hold a Claude breaker armed under another account", () => {
      setClaudeProfileResolverForTesting(() => "account-a");
      recordQuotaExhausted("claude", "Weekly limit reached");
      expect(isQuotaCooldownHolding("claude")).toBe(true);
      setClaudeProfileResolverForTesting(() => "account-b");
      expect(isQuotaCooldownHolding("claude")).toBe(false);
    });

    it("sees a breaker armed by a previous worker process", () => {
      // A restart must not send work back to a provider whose window is still open.
      mkdirSync(paths.dataDir(), { recursive: true });
      writeFileSync(
        join(paths.dataDir(), QUOTA_COOLDOWN_FILENAME),
        JSON.stringify([
          {
            provider: "openai-compatible",
            message: "armed before the restart",
            armedAtMs: Date.now() - 60_000,
          },
        ]),
      );
      expect(isQuotaCooldownHolding("openai-compatible")).toBe(true);
    });
  });

  describe("quota fallback annotation on the mirrored cooldown", () => {
    const healthPath = (): string => join(paths.dataDir(), OBSERVER_HEALTH_FILENAME);
    let restore: QuotaFallbackResolver | null = null;

    beforeEach(() => {
      resetQuotaCooldownsForTesting();
    });

    afterEach(() => {
      setQuotaFallbackResolver(restore);
      resetQuotaCooldownsForTesting();
    });

    it("records where capture continues while the breaker holds", () => {
      restore = setQuotaFallbackResolver((provider) => (provider === "openai-compatible" ? "claude" : null));
      recordQuotaExhausted("openai-compatible", "Daily limit reached");
      expect(readObserverHealth(healthPath())!.quotaCooldown!.servingProvider).toBe("claude");
    });

    it("records no serving provider when none can serve, so the notice still says paused", () => {
      restore = setQuotaFallbackResolver(() => null);
      recordQuotaExhausted("openai-compatible", "Daily limit reached");
      expect(readObserverHealth(healthPath())!.quotaCooldown!.servingProvider).toBeUndefined();
    });

    it("asks the resolver about the pause it mirrors when the fallback arms its own", () => {
      restore = setQuotaFallbackResolver((provider) => (provider === "openai-compatible" ? "claude" : null));
      recordQuotaExhausted("openai-compatible", "Daily limit reached", undefined, Date.now() - 1000);
      recordQuotaExhausted("claude", "Weekly limit reached");
      const mirrored = readObserverHealth(healthPath())!.quotaCooldown!;
      expect(mirrored.provider).toBe("claude");
      expect(mirrored.servingProvider).toBeUndefined();
    });

    it("does not invent a paused notice when the resolver throws", () => {
      restore = setQuotaFallbackResolver(() => {
        throw new Error("settings unreadable");
      });
      recordQuotaExhausted("openai-compatible", "Daily limit reached");
      expect(getQuotaCooldown("openai-compatible")).not.toBeNull();
      expect(readObserverHealth(healthPath())?.quotaCooldown ?? null).toBeNull();
    });
  });
});

describe("quota-notice-mirror.test.ts", () => {
  const NOW = Date.parse("2026-10-28T03:15:16.000Z");

  // Tuesday, 8:15:16 PM in Los Angeles.

  const MODEL_LINE =
    "(Assistant: at the start of your first reply, tell the user in one sentence that claude-mem has paused saving memories and why. Don't restart the worker or suggest it.)";

  const ENV_KEYS = [
    "TZ",
    "CLAUDE_MEM_PROVIDER",
    "CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER",
    "CLAUDE_MEM_QUOTA_FALLBACK_AUTH_METHOD",
    "CLAUDE_MEM_OPENROUTER_API_KEY",
    "CLAUDE_MEM_OPENROUTER_API_KEYS",
    "CLAUDE_MEM_OPENROUTER_BASE_URL",

    "CLAUDE_MEM_OPENAI_COMPAT_PRESET",
    "CLAUDE_MEM_OPENAI_COMPAT_API_KEY",
    "CLAUDE_MEM_OPENAI_COMPAT_API_KEYS",
    "CLAUDE_MEM_OPENAI_COMPAT_BASE_URL",
    "CLAUDE_MEM_OPENAI_COMPAT_MODEL",

    "CLAUDE_MEM_TIER_ROUTING_ENABLED",
    "CLAUDE_MEM_ENV_FILE",
    "CLAUDE_MEM_CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_OAUTH_TOKEN",
  ] as const;

  describe("quota notice from the persisted dispatch mirror", () => {
    let savedEnv: Record<string, string | undefined>;
    let credentialDir: string;
    let previousClaudeReadiness: (() => boolean) | null;
    let savedSettings: string | null;
    let savedHealth: string | null;

    beforeEach(() => {
      savedEnv = {};
      for (const key of ENV_KEYS) {
        savedEnv[key] = process.env[key];
        process.env[key] = "";
      }
      credentialDir = mkdtempSync(join(tmpdir(), "claude-mem-quota-notice-"));
      writeFileSync(join(credentialDir, ".env"), "");
      writeFileSync(join(credentialDir, ".credentials.json"), "{}");
      Object.assign(process.env, {
        TZ: "America/Los_Angeles",
        CLAUDE_MEM_PROVIDER: "openrouter",
        CLAUDE_MEM_OPENROUTER_API_KEY: "sk-or-test-key",
        CLAUDE_MEM_TIER_ROUTING_ENABLED: "false",
        CLAUDE_MEM_ENV_FILE: join(credentialDir, ".env"),
        CLAUDE_MEM_CLAUDE_CONFIG_DIR: credentialDir,
      });
      setSystemTime(NOW);
      resetQuotaCooldownsForTesting();
      resetQuotaFallbackStateForTesting();
      savedSettings = existsSync(paths.settings()) ? readFileSync(paths.settings(), "utf8") : null;
      writeFileSync(paths.settings(), "{}");
      const healthFile = join(paths.dataDir(), OBSERVER_HEALTH_FILENAME);
      savedHealth = existsSync(healthFile) ? readFileSync(healthFile, "utf8") : null;
      rmSync(healthFile, { force: true });
      previousClaudeReadiness = setClaudeFallbackReadinessForTesting(() => true);
    });

    afterEach(() => {
      resetQuotaCooldownsForTesting();
      resetQuotaFallbackStateForTesting();
      setClaudeFallbackReadinessForTesting(previousClaudeReadiness);
      if (savedSettings === null) rmSync(paths.settings(), { force: true });
      else writeFileSync(paths.settings(), savedSettings);
      const healthFile = join(paths.dataDir(), OBSERVER_HEALTH_FILENAME);
      if (savedHealth === null) rmSync(healthFile, { force: true });
      else writeFileSync(healthFile, savedHealth);
      setSystemTime();
      for (const key of ENV_KEYS) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      rmSync(credentialDir, { recursive: true, force: true });
    });

    it("offers the opt-out when the backup setting is absent, but not when Claude was explicitly chosen", () => {
      delete process.env.CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER;
      recordQuotaExhausted("openrouter", "upstream 503", "unavailable");
      expect(renderObserverQuotaCooldownNotice(readObserverHealth()!)).toContain(
        "CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER=off",
      );

      writeFileSync(paths.settings(), JSON.stringify({ CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER: "claude" }));
      recordQuotaExhausted("openrouter", "upstream 503", "unavailable");
      expect(renderObserverQuotaCooldownNotice(readObserverHealth()!)).not.toContain(
        "CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER=off",
      );
    });

    it("stays silent when Claude is held at 99% of the weekly limit and OpenRouter is saving memories", () => {
      recordQuotaExhausted("claude", "weekly reserve guard", "seven_day", NOW, undefined, "subscription", {
        kind: "limit_guard",
        window: "seven_day",
        usagePercent: 99,
        thresholdPercent: 93,
      });

      const health = readObserverHealth()!;
      expect(getSelectedProvider()).toBe("openrouter");
      expect(health.quotaCooldown?.servingProvider).toBe("openrouter");
      expect(health.quotaCooldown?.notice?.holds[0]?.role).toBe("backup");
      expect(renderObserverQuotaCooldownNotice(health)).toBe("");
    });

    it("preserves both holds and retries at the earliest time even when the legacy slot keeps the longest", () => {
      recordQuotaExhausted("openrouter", "upstream 503", "unavailable");
      setSystemTime(NOW + 12_000);
      recordQuotaExhausted("claude", "weekly reserve guard", "seven_day", undefined, undefined, "subscription", {
        kind: "limit_guard",
        window: "seven_day",
        usagePercent: 99,
        thresholdPercent: 93,
      });

      const health = readObserverHealth()!;
      expect(health.quotaCooldown?.provider).toBe("claude");
      expect(health.quotaCooldown?.notice?.holds.map((hold) => hold.role)).toEqual(["main", "backup"]);
      expect(health.quotaCooldown?.until).toBeGreaterThan(NOW + 90_000);
      expect(renderObserverQuotaCooldownNotice(health)).toBe(
        "⚠️ claude-mem has paused saving memories because OpenRouter isn't available and its backup, your Claude plan, is paused (you've used 99% of your weekly Claude limit). Activity during the pause isn't saved; saving starts again with new activity after 8:17 PM, when it tries again. You don't need to do anything, and restarting won't change it.\n" +
          MODEL_LINE,
      );
    });

    it("keeps a live OpenRouter notice visible when the longer Claude hold belongs to another account", () => {
      Object.assign(process.env, {
        CLAUDE_MEM_PROVIDER: "openrouter",
        CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER: "claude",
      });
      recordQuotaExhausted("claude", "old account weekly limit", "seven_day", NOW, "another-account", "subscription");
      recordQuotaExhausted("openrouter", "quota exhausted", undefined, NOW - 60_000);

      const health = readObserverHealth()!;
      expect(health.quotaCooldown?.provider).toBe("claude");
      expect(health.quotaCooldown?.notice?.holds.map((hold) => hold.provider)).toEqual(["openrouter"]);
      expect(observerHealthWarning()).toBe(
        "ℹ️ claude-mem is using your Claude plan to save memories because OpenRouter says you're out of quota. It switches back on its own and tries OpenRouter again at 8:45 PM. Nothing to do.",
      );
    });

    it.each([
      ["api-key", "subscription", "ANTHROPIC_API_KEY=sk-ant-test-key\n", "your Anthropic API key"],
      ["subscription", "api-key", "ANTHROPIC_FALLBACK_API_KEY=sk-ant-backup-test\n", "your Claude plan"],
    ] as const)(
      "uses the main %s after its hold expires despite the configured %s stand-in",
      (mainAuth, standIn, credentials, displayName) => {
        writeFileSync(join(credentialDir, ".env"), credentials);
        Object.assign(process.env, {
          CLAUDE_MEM_PROVIDER: "claude",
          CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER: "openai-compatible",
          CLAUDE_MEM_QUOTA_FALLBACK_AUTH_METHOD: standIn,
        });
        recordQuotaExhausted("claude", "expired hold", undefined, NOW - 31 * 60_000, undefined, mainAuth);
        recordQuotaExhausted("openai-compatible", "quota exhausted");

        const health = readObserverHealth()!;
        expect(health.quotaCooldown?.notice).toMatchObject({
          servingProvider: "claude",
          servingAuth: mainAuth,
          servingDisplayName: displayName,
        });
        expect(renderObserverQuotaCooldownNotice(health)).toBe("");
        expect(observerHealthWarning()).toBe("");
      },
    );

    it("names OpenRouter when a non-Claude backup is serving", () => {
      Object.assign(process.env, {
        CLAUDE_MEM_OPENROUTER_BASE_URL: "https://openrouter.ai/api/v1",
        CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER: "openai-compatible",
        CLAUDE_MEM_OPENAI_COMPAT_PRESET: "custom",
        CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: "https://endpoint.example/v1",
        CLAUDE_MEM_OPENAI_COMPAT_API_KEY: "test-key",
        CLAUDE_MEM_OPENAI_COMPAT_MODEL: "test-model",
      });
      recordQuotaExhausted("openrouter", "upstream 503", "unavailable");

      expect(renderObserverQuotaCooldownNotice(readObserverHealth()!)).toBe(
        "ℹ️ claude-mem is using your OpenAI-compatible endpoint to save memories because OpenRouter isn't available. It switches back on its own and tries OpenRouter again at 8:17 PM. Nothing to do.",
      );
    });

    it.each([
      ["nvidia-nim", "", "NVIDIA NIM (build.nvidia.com)"],
      ["custom", "https://endpoint.example/v1", "your OpenAI-compatible endpoint"],
    ])("names the %s OpenAI-compatible configuration", (preset, baseUrl, name) => {
      Object.assign(process.env, {
        CLAUDE_MEM_PROVIDER: "openai-compatible",
        CLAUDE_MEM_OPENAI_COMPAT_PRESET: preset,
        CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: baseUrl,
        CLAUDE_MEM_OPENAI_COMPAT_API_KEY: "test-key",
        CLAUDE_MEM_OPENAI_COMPAT_MODEL: "test-model",
        CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER: "claude",
      });
      recordQuotaExhausted("openai-compatible", "quota exhausted");

      expect(renderObserverQuotaCooldownNotice(readObserverHealth()!)).toBe(
        `ℹ️ claude-mem is using your Claude plan to save memories because ${name} says you're out of quota. It switches back on its own and tries ${name} again at 8:46 PM. Nothing to do.`,
      );
    });

    it("uses the billed Anthropic API key name from the isolated credential file", () => {
      writeFileSync(join(credentialDir, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key\n");
      Object.assign(process.env, {
        CLAUDE_MEM_PROVIDER: "claude",
        CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER: "openrouter",
      });
      recordQuotaExhausted("claude", "credit balance exhausted", undefined, undefined, undefined, "api-key");

      const health = readObserverHealth()!;
      expect(health.quotaCooldown?.notice?.mainDisplayName).toBe("your Anthropic API key");
      expect(renderObserverQuotaCooldownNotice(health)).toBe(
        "ℹ️ claude-mem is using OpenRouter to save memories because your Anthropic API key has hit its credit or usage limit. It switches back on its own and tries your Anthropic API key again at 8:46 PM. Nothing to do.",
      );
    });

    it("names the backup API key while a held Claude login uses the other credential", () => {
      writeFileSync(join(credentialDir, ".env"), "ANTHROPIC_FALLBACK_API_KEY=sk-ant-backup-test\n");
      Object.assign(process.env, {
        CLAUDE_MEM_PROVIDER: "claude",
        CLAUDE_MEM_QUOTA_FALLBACK_AUTH_METHOD: "api-key",
      });
      recordQuotaExhausted("claude", "weekly reserve guard", "seven_day", undefined, undefined, "subscription", {
        kind: "limit_guard",
        window: "seven_day",
        usagePercent: 99,
        thresholdPercent: 93,
      });

      expect(renderObserverQuotaCooldownNotice(readObserverHealth()!)).toBe(
        "ℹ️ claude-mem is using your backup API key (ANTHROPIC_FALLBACK_API_KEY) to save memories because you've used 99% of your weekly Claude limit (claude-mem stops at 93% to leave the rest for you). That key is billed per request. It switches back to your login on its own and tries it again at 8:46 PM.",
      );
    });

    it("retains the structured reason and resulting notice when hydrating the persisted ledger", () => {
      Object.assign(process.env, {
        CLAUDE_MEM_PROVIDER: "claude",
        CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER: "openrouter",
      });
      const reason = {
        kind: "limit_guard" as const,
        window: "five_hour",
        usagePercent: 95,
        thresholdPercent: 95,
        resetsAt: NOW + 3_600_000,
      };
      recordQuotaExhausted("claude", "reserve guard", "five_hour", undefined, undefined, "subscription", reason);
      const rendered = renderObserverQuotaCooldownNotice(readObserverHealth()!);
      const filePath = join(paths.dataDir(), QUOTA_COOLDOWN_FILENAME);
      const persisted = readFileSync(filePath, "utf8");
      resetQuotaCooldownsForTesting();
      writeFileSync(filePath, persisted);

      expect(getQuotaCooldown("claude")?.reason).toEqual(reason);
      expect(renderObserverQuotaCooldownNotice(readObserverHealth()!)).toBe(rendered);
    });
  });
});

describe("rate-limit-store.test.ts", () => {
  // Quota-aware wall-clock guard (#2234).

  //

  // Subscription users (cli/oauth) get aborted when they cross per-window

  // utilization thresholds, plus a reset-grace buffer for the rolling 5h

  // window. API-key users are exempt because they authorized per-call spend.

  const FIXED_NOW = 1_700_000_000_000;

  // arbitrary epoch ms anchor

  function freshStore(): RateLimitStore {
    return new RateLimitStore();
  }

  describe("RateLimitStore", () => {
    it("records and retrieves entries by rateLimitType", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "five_hour",
        utilization: 0.5,
        status: "allowed",
      });
      const got = store.get("five_hour");
      expect(got?.utilization).toBe(0.5);
      expect(got?.status).toBe("allowed");
      expect(typeof got?.observedAt).toBe("number");
    });

    it("overwrites older entries for the same window (last-write-wins)", () => {
      const store = freshStore();
      store.set({ rateLimitType: "five_hour", utilization: 0.5 });
      store.set({ rateLimitType: "five_hour", utilization: 0.9 });
      expect(store.get("five_hour")?.utilization).toBe(0.9);
    });

    it("keeps separate buckets per window", () => {
      const store = freshStore();
      store.set({ rateLimitType: "five_hour", utilization: 0.4 });
      store.set({ rateLimitType: "seven_day_opus", utilization: 0.7 });
      expect(store.get("five_hour")?.utilization).toBe(0.4);
      expect(store.get("seven_day_opus")?.utilization).toBe(0.7);
      expect(store.size).toBe(2);
    });

    it('falls back to "default" bucket when rateLimitType is missing', () => {
      const store = freshStore();
      store.set({ utilization: 0.6 } as RateLimitInfo);
      expect(store.get(undefined)?.utilization).toBe(0.6);
    });

    it("ignores null/undefined input", () => {
      const store = freshStore();
      store.set(null as any);
      store.set(undefined as any);
      expect(store.size).toBe(0);
    });

    it("getMostRecentByWindow returns latest snapshots keyed by window", () => {
      const store = freshStore();
      store.set({ rateLimitType: "five_hour", utilization: 0.1 });
      store.set({ rateLimitType: "seven_day_sonnet", utilization: 0.2 });
      store.set({ rateLimitType: "seven_day_opus", utilization: 0.3 });
      const snap = store.getMostRecentByWindow();
      expect(snap.five_hour?.utilization).toBe(0.1);
      expect(snap.seven_day_sonnet?.utilization).toBe(0.2);
      expect(snap.seven_day_opus?.utilization).toBe(0.3);
      expect(snap.seven_day).toBeUndefined();
    });

    it("getMostRecentByWindow flags a window whose reset has passed instead of showing it as live", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "seven_day",
        utilization: 0.93,
        resetsAt: Math.floor(FIXED_NOW / 1000) - 60,
      });
      store.set({
        rateLimitType: "five_hour",
        utilization: 0.4,
        resetsAt: FIXED_NOW + 60_000,
      });
      store.set({ rateLimitType: "seven_day_opus", utilization: 0.5 });

      const snap = store.getMostRecentByWindow(FIXED_NOW);
      expect(snap.seven_day?.expired).toBe(true);
      expect(snap.seven_day?.utilization).toBe(0.93); // last reading stays visible, marked as dead
      expect(snap.five_hour?.expired).toBeUndefined();
      expect(snap.seven_day_opus?.expired).toBeUndefined(); // no reset: cannot tell, not flagged
      // The stored entry stays raw: set()'s rejection de-dupe still sees it.
      expect(store.get("seven_day")).not.toHaveProperty("expired");
    });
  });

  describe("isApiKeyAuth", () => {
    it("matches verbose getAuthMethodDescription() output", () => {
      expect(isApiKeyAuth("API key (from ~/.claude-mem/.env)")).toBe(true);
      expect(isApiKeyAuth("Claude Code OAuth token (read from system keychain at spawn)")).toBe(false);
    });

    it("matches concise tokens", () => {
      expect(isApiKeyAuth("api_key")).toBe(true);
      expect(isApiKeyAuth("cli")).toBe(false);
      expect(isApiKeyAuth("")).toBe(false);
    });
  });

  describe("shouldAbortForQuota — api_key auth", () => {
    let store: RateLimitStore;
    beforeEach(() => {
      store = freshStore();
    });

    it("never aborts for an API key, even at high utilization or an imminent reset", () => {
      store.set({
        rateLimitType: "five_hour",
        utilization: 0.99,
        status: "allowed_warning",
      });
      expect(shouldAbortForQuota("api_key", store, FIXED_NOW).abort).toBe(false);
      store = freshStore();
      store.set({ rateLimitType: "seven_day_opus", utilization: 0.99 });
      expect(shouldAbortForQuota("API key (from ~/.claude-mem/.env)", store, FIXED_NOW).abort).toBe(false);
      store = freshStore();
      store.set({
        rateLimitType: "five_hour",
        utilization: 0.92,
        resetsAt: FIXED_NOW + 60_000,
      });
      expect(shouldAbortForQuota("api_key", store, FIXED_NOW).abort).toBe(false);
    });
  });

  describe("shouldAbortForQuota — cli/oauth auth", () => {
    const cliAuth = "Claude Code OAuth token (read from system keychain at spawn)";
    let store: RateLimitStore;
    beforeEach(() => {
      store = freshStore();
    });

    // seven_day_overage_included is Claude Code's per-model "Fable limit". The CLI
    // reports its figure on every response of an account that has the bucket,
    // whatever model the request used, and a figure above 1 is usage that
    // legitimately ran past the cap. A Haiku observer does not draw on it (#4132).
    it("does not pause on the overage-included figure another model spent", () => {
      store.set({
        rateLimitType: "five_hour",
        status: "allowed",
        utilization: 0.1,
        resetsAt: FIXED_NOW + 2 * 60 * 60 * 1000,
        unifiedWindows: {
          seven_day_overage_included: {
            utilization: 0.94,
            resetsAt: FIXED_NOW + 5 * 24 * 60 * 60 * 1000,
          },
        },
      });
      expect(store.get("seven_day_overage_included")).toBeUndefined();
      expect(store.getMostRecentByWindow().seven_day_overage_included).toBeUndefined();
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW)).toEqual({
        abort: false,
      });
    });

    it("does not pause on an overage-included warning, even past the cap", () => {
      // The CLI derives this warning from the bucket's surpassed-threshold
      // header, which carries no model scope: a Haiku response can bring it.
      store.set({
        rateLimitType: "seven_day_overage_included",
        status: "allowed_warning",
        utilization: 1.2,
        surpassedThreshold: 1,
        resetsAt: FIXED_NOW + 24 * 60 * 60 * 1000,
      });
      expect(store.getMostRecentByWindow().seven_day_overage_included?.utilization).toBe(1.2);
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW)).toEqual({
        abort: false,
      });
    });

    it("aborts on a rejected overage-included weekly window", () => {
      store.set({
        rateLimitType: "seven_day_overage_included",
        status: "rejected",
        resetsAt: FIXED_NOW + 24 * 60 * 60 * 1000,
      });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.abort).toBe(true);
      expect(decision.window).toBe("seven_day_overage_included");
    });

    it("does not abort on inactive overage at 100% utilization", () => {
      store.set({
        rateLimitType: "overage",
        utilization: 1,
        isUsingOverage: false,
        status: "allowed_warning",
      });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.abort).toBe(false);
    });

    it("aborts on active overage above the utilization threshold", () => {
      store.set({
        rateLimitType: "overage",
        utilization: 0.96,
        isUsingOverage: true,
        status: "allowed_warning",
      });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.abort).toBe(true);
      expect(decision.window).toBe("overage");
    });

    it("aborts when inactive overage is rejected by overageStatus", () => {
      store.set({
        rateLimitType: "overage",
        utilization: 0,
        isUsingOverage: false,
        status: "allowed_warning",
        overageStatus: "rejected",
      });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.abort).toBe(true);
      expect(decision.window).toBe("overage");
    });

    it("aborts when inactive overage is rejected by status", () => {
      store.set({
        rateLimitType: "overage",
        utilization: 0,
        isUsingOverage: false,
        status: "rejected",
      });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.abort).toBe(true);
      expect(decision.window).toBe("overage");
    });

    // #5182: Claude Code reports these overage buckets `rejected` on responses it
    // serves, once the overage-included bucket is spent or when extra usage is
    // disabled or spent. A rejection that arrives with a served response is not a
    // refusal of the observer's request; an unanswered one still is.
    describe("rejected overage buckets on a served request (#5182)", () => {
      const served = { requestServed: true };
      const DAY = 24 * 60 * 60 * 1000;

      it("does not abort on a rejected overage-included window when the request was served", () => {
        store.set({
          rateLimitType: "seven_day_overage_included",
          status: "rejected",
          resetsAt: FIXED_NOW + DAY,
        });
        expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW, undefined, served)).toEqual({ abort: false });
      });

      it("does not abort on disabled extra usage (overageStatus rejected) when the request was served", () => {
        store.set({
          rateLimitType: "overage",
          utilization: 0,
          isUsingOverage: false,
          status: "allowed_warning",
          overageStatus: "rejected",
        });
        expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW, undefined, served)).toEqual({ abort: false });
      });

      it("does not abort on a rejected overage status when the request was served", () => {
        store.set({
          rateLimitType: "overage",
          utilization: 0,
          isUsingOverage: false,
          status: "rejected",
        });
        expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW, undefined, served)).toEqual({ abort: false });
      });

      it("matches the #5182 report: overage-included rejected while five_hour and seven_day have room", () => {
        store.set({
          rateLimitType: "five_hour",
          status: "allowed",
          utilization: 0.02,
          resetsAt: FIXED_NOW + 3 * 60 * 60 * 1000,
        });
        store.set({
          rateLimitType: "seven_day",
          status: "allowed",
          utilization: 0.52,
          resetsAt: FIXED_NOW + 4 * DAY,
        });
        store.set({
          rateLimitType: "seven_day_overage_included",
          status: "rejected",
          resetsAt: FIXED_NOW + 4 * DAY,
        });
        store.set({
          rateLimitType: "overage",
          isUsingOverage: false,
          status: "rejected",
          overageStatus: "rejected",
        });
        expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW, undefined, served)).toEqual({ abort: false });
      });

      it("still aborts on these rejections when the request went unanswered", () => {
        store.set({
          rateLimitType: "seven_day_overage_included",
          status: "rejected",
          resetsAt: FIXED_NOW + DAY,
        });
        const refused = shouldAbortForQuota(cliAuth, store, FIXED_NOW, undefined, { requestServed: false });
        expect(refused.abort).toBe(true);
        expect(refused.window).toBe("seven_day_overage_included");
        expect(refused.pause?.kind).toBe("quota_exhausted");
      });

      it("still aborts on a rejected primary window even when the request was served", () => {
        store.set({
          rateLimitType: "seven_day_overage_included",
          status: "rejected",
          resetsAt: FIXED_NOW + DAY,
        });
        store.set({
          rateLimitType: "seven_day",
          status: "rejected",
          resetsAt: FIXED_NOW + DAY,
        });
        const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW, undefined, served);
        expect(decision.abort).toBe(true);
        expect(decision.window).toBe("seven_day");
      });

      it("still aborts on a rejected five_hour window even when the request was served", () => {
        store.set({
          rateLimitType: "overage",
          isUsingOverage: false,
          overageStatus: "rejected",
          status: "rejected",
        });
        store.set({
          rateLimitType: "five_hour",
          status: "rejected",
          resetsAt: FIXED_NOW + 60 * 60 * 1000,
        });
        const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW, undefined, served);
        expect(decision.abort).toBe(true);
        expect(decision.window).toBe("five_hour");
      });

      it("keeps the utilization threshold on active extra usage when the request was served", () => {
        store.set({
          rateLimitType: "overage",
          utilization: 0.96,
          isUsingOverage: true,
          status: "allowed_warning",
        });
        const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW, undefined, served);
        expect(decision.abort).toBe(true);
        expect(decision.window).toBe("overage");
        expect(decision.pause?.kind).toBe("quota_guard");
      });
    });

    it("does not abort on a five_hour rejection after its reset time", () => {
      store.set({
        rateLimitType: "five_hour",
        status: "rejected",
        utilization: 1,
        resetsAt: Math.floor(FIXED_NOW / 1000) - 60, // epoch seconds, already reset
      });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.abort).toBe(false);
    });

    it("still aborts on a five_hour rejection before its reset time", () => {
      store.set({
        rateLimitType: "five_hour",
        status: "rejected",
        resetsAt: FIXED_NOW + 60_000,
      });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision).toMatchObject({
        abort: true,
        window: "five_hour",
        reason: "quota:five_hour rejected by provider",
      });
    });

    it("still aborts on a rejected entry with no reset time", () => {
      store.set({ rateLimitType: "five_hour", status: "rejected" });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision).toMatchObject({
        abort: true,
        window: "five_hour",
        reason: "quota:five_hour rejected by provider",
      });
    });

    it("still aborts on a snapshot with no resetsAt (cannot tell it is stale)", () => {
      store.set({ rateLimitType: "seven_day", utilization: 0.98 });
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW).abort).toBe(true);
    });

    it("does not re-abort a later allowed window because an earlier rejection expired", () => {
      store.set({
        rateLimitType: "five_hour",
        status: "rejected",
        resetsAt: FIXED_NOW - 60_000,
      });
      store.set({
        rateLimitType: "seven_day",
        status: "allowed",
        utilization: 0.79,
      });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.abort).toBe(false);
    });

    it("aborts on five_hour at 0.90 with resetsAt 10 min away (grace buffer)", () => {
      store.set({
        rateLimitType: "five_hour",
        utilization: 0.9,
        resetsAt: FIXED_NOW + 10 * 60 * 1000, // 10 min
      });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.abort).toBe(true);
      expect(decision.window).toBe("five_hour");
      expect(decision.reason).toContain("resets");
    });

    it("does not abort on five_hour at 0.90 with resetsAt 30 min away (outside grace)", () => {
      store.set({
        rateLimitType: "five_hour",
        utilization: 0.9,
        resetsAt: FIXED_NOW + 30 * 60 * 1000, // 30 min
      });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.abort).toBe(false);
    });

    it("aborts on five_hour at 0.90 with resetsAt reported in epoch seconds, 10 min away (grace buffer)", () => {
      // Claude Code has been observed writing resetsAt in epoch seconds
      // (see the doc comment on minutesUntilReset). The grace-buffer check
      // must normalize units the same way minutesUntilReset does.
      store.set({
        rateLimitType: "five_hour",
        utilization: 0.9,
        resetsAt: Math.floor((FIXED_NOW + 10 * 60 * 1000) / 1000), // 10 min away, epoch seconds
      });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.abort).toBe(true);
      expect(decision.window).toBe("five_hour");
      expect(decision.reason).toContain("resets");
    });

    it("skips reset-grace check when utilization is below the floor", () => {
      // resetsAt within grace window but util well below the 0.85 floor —
      // no point aborting on a window that just reset.
      store.set({
        rateLimitType: "five_hour",
        utilization: 0.1,
        resetsAt: FIXED_NOW + 5 * 60 * 1000,
      });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.abort).toBe(false);
    });

    it("reports the first matching window when multiple are over threshold", () => {
      store.set({ rateLimitType: "five_hour", utilization: 0.99 });
      store.set({ rateLimitType: "seven_day_opus", utilization: 0.99 });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.abort).toBe(true);
      // five_hour is checked first per the iteration order.
      expect(decision.window).toBe("five_hour");
    });

    it("does not abort with empty store", () => {
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.abort).toBe(false);
    });

    // The decision says what kind of stop it is: the provider's own
    // refusal (`quota_exhausted`) or claude-mem's precautionary guard
    // (`quota_guard`). The ledger renders the two differently, so the guard must
    // never be booked as a spent allowance, and a refusal must never be hidden
    // behind an earlier window's precaution.
    it("still reports a provider rejection below the weekly reserve threshold as exhausted", () => {
      store.set({
        rateLimitType: "seven_day",
        utilization: 0.5,
        status: "rejected",
      });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.abort).toBe(true);
      expect(decision.pause?.kind).toBe("quota_exhausted");
      expect(decision.pause?.message).toContain("rejected");
      expect(decision.pause?.message).not.toContain("pause threshold");
    });

    it("prioritizes a confirmed weekly rejection over a five-hour precautionary guard", () => {
      store.set({ rateLimitType: "five_hour", utilization: 0.96 });
      store.set({ rateLimitType: "seven_day", status: "rejected" });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.window).toBe("seven_day");
      expect(decision.pause?.kind).toBe("quota_exhausted");
    });

    it("reports the five-hour reset buffer as a precautionary pause", () => {
      store.set({
        rateLimitType: "five_hour",
        utilization: 0.9,
        resetsAt: FIXED_NOW + 600_000,
      });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.pause?.kind).toBe("quota_guard");
      expect(decision.pause?.message).toContain("10 minutes");
      expect(decision.pause?.message).not.toContain("exhausted");
      expect(decision.pause?.reason).toEqual({
        kind: "reset_buffer_guard",
        window: "five_hour",
        usagePercent: 90,
        resetsAt: FIXED_NOW + 600_000,
      });
    });

    it("reports a threshold stop as a precautionary pause that names the window and the threshold", () => {
      store.set({ rateLimitType: "five_hour", utilization: 0.96 });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW);
      expect(decision.pause?.kind).toBe("quota_guard");
      expect(decision.pause?.message).toContain("five-hour Claude usage is 96.0%");
      expect(decision.pause?.message).toContain("95% pause threshold");
      expect(decision.pause?.message).not.toContain("exhausted");
      expect(decision.pause?.reason).toEqual({
        kind: "limit_guard",
        window: "five_hour",
        usagePercent: 96,
        thresholdPercent: 95,
      });
    });

    it("carries the original usage, threshold and normalized reset time without parsing the message", () => {
      const resetsAt = FIXED_NOW + 3_600_000;
      store.set({
        rateLimitType: "seven_day",
        utilization: 0.991,
        resetsAt: resetsAt / 1000,
      });
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW).pause?.reason).toEqual({
        kind: "limit_guard",
        window: "seven_day",
        usagePercent: 99.1,
        thresholdPercent: 93,
        resetsAt,
      });
    });

    it("identifies a refused Fable limit and retains its normalized reset", () => {
      const resetsAt = FIXED_NOW + 3_600_000;
      store.set({
        rateLimitType: "seven_day_overage_included",
        status: "rejected",
        resetsAt: resetsAt / 1000,
      });
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW).pause?.reason).toEqual({
        kind: "used_up",
        window: "seven_day_overage_included",
        resetsAt,
      });
    });
  });

  // Quota is per Claude account. CLAUDE_MEM_CLAUDE_CONFIG_DIR can move the

  // observer to another account between spawns, so a snapshot recorded while

  // billing one profile must not abort a generator billing another.

  describe("shouldAbortForQuota — per-account profile scoping", () => {
    const cliAuth = "Claude Code OAuth token (read from system keychain at spawn) profile=personal";

    it("does not abort on a snapshot recorded under another profile", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "seven_day",
        utilization: 0.97,
        resetsAt: FIXED_NOW + 86_400_000,
        profile: "work",
      });
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW, "personal").abort).toBe(false);
    });

    it("does not abort on another profile's provider rejection", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "five_hour",
        status: "rejected",
        resetsAt: FIXED_NOW + 60_000,
        profile: "work",
      });
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW, "personal").abort).toBe(false);
    });

    it("still aborts on a snapshot recorded under the same profile", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "seven_day",
        utilization: 0.97,
        resetsAt: FIXED_NOW + 86_400_000,
        profile: "work",
      });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW, "work");
      expect(decision.abort).toBe(true);
      expect(decision.window).toBe("seven_day");
    });

    it("still checks the current profile's windows when another profile's are skipped", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "five_hour",
        utilization: 0.99,
        profile: "work",
      });
      store.set({
        rateLimitType: "seven_day",
        utilization: 0.95,
        profile: "personal",
      });
      const decision = shouldAbortForQuota(cliAuth, store, FIXED_NOW, "personal");
      expect(decision.abort).toBe(true);
      expect(decision.window).toBe("seven_day");
    });

    it("applies an untagged snapshot to every profile, and every snapshot when no profile is given", () => {
      const store = freshStore();
      store.set({ rateLimitType: "seven_day", utilization: 0.97 });
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW, "personal").abort).toBe(true);

      const tagged = freshStore();
      tagged.set({
        rateLimitType: "seven_day",
        utilization: 0.97,
        profile: "work",
      });
      expect(shouldAbortForQuota(cliAuth, tagged, FIXED_NOW).abort).toBe(true);
    });

    it("tags unifiedWindows siblings with the profile of the event that carried them", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "five_hour",
        status: "allowed",
        profile: "work",
        unifiedWindows: {
          seven_day: { utilization: 0.97, resetsAt: FIXED_NOW + 86_400_000 },
        },
      });
      expect(store.get("seven_day")?.profile).toBe("work");
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW, "personal").abort).toBe(false);
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW, "work").abort).toBe(true);
    });

    it("does not carry another profile's rejection or reset into a sibling refresh", () => {
      const store = freshStore();
      const now = Date.now();
      const workReset = now + 60_000;
      store.set({
        rateLimitType: "seven_day",
        status: "rejected",
        resetsAt: workReset,
        profile: "work",
      });

      // Account B reports the same reset-only sibling: nothing of A's carries.
      store.set({
        rateLimitType: "five_hour",
        status: "allowed",
        profile: "personal",
        unifiedWindows: { seven_day: { resetsAt: workReset } },
      });
      expect(store.get("seven_day")?.status).toBeUndefined();
      expect(store.get("seven_day")?.profile).toBe("personal");

      // Nor does a utilization-only sibling inherit the other account's reset.
      store.set({
        rateLimitType: "five_hour",
        status: "allowed",
        profile: "work",
        unifiedWindows: { seven_day: { utilization: 0.2 } },
      });
      expect(store.get("seven_day")?.resetsAt).toBeUndefined();
    });
  });

  // Configurable thresholds (#4230). Settings are read through the env override

  // here, except for the settings.json case; the data dir is pinned to a temp

  // dir by tests/preload.ts.

  describe("shouldAbortForQuota — configurable thresholds", () => {
    const cliAuth = "Claude Code OAuth token (read from system keychain at spawn)";
    const THRESHOLD_KEYS = [
      "CLAUDE_MEM_QUOTA_THRESHOLD_FIVE_HOUR",
      "CLAUDE_MEM_QUOTA_THRESHOLD_SEVEN_DAY",
      "CLAUDE_MEM_QUOTA_THRESHOLD_SEVEN_DAY_OPUS",
      "CLAUDE_MEM_QUOTA_THRESHOLD_SEVEN_DAY_SONNET",
      "CLAUDE_MEM_QUOTA_THRESHOLD_OVERAGE",
    ];
    let savedEnv: Record<string, string | undefined>;
    beforeEach(() => {
      savedEnv = {};
      for (const key of THRESHOLD_KEYS) {
        savedEnv[key] = process.env[key];
        delete process.env[key];
      }
    });
    afterEach(() => {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    function storeAt(
      window: RateLimitWindow,
      utilization: number,
      status: RateLimitInfo["status"] = "allowed",
    ): RateLimitStore {
      const store = freshStore();
      store.set({
        rateLimitType: window,
        status,
        utilization,
        resetsAt: FIXED_NOW + 2 * 24 * 60 * 60 * 1000,
      });
      return store;
    }

    it("defaults behave exactly like the previous constants", () => {
      const previous: Array<[RateLimitWindow, number]> = [
        ["five_hour", 0.95],
        ["seven_day_opus", 0.93],
        ["seven_day_sonnet", 0.92],
        ["seven_day", 0.93],
        ["overage", 0.95],
      ];
      for (const [window, threshold] of previous) {
        expect(shouldAbortForQuota(cliAuth, storeAt(window, threshold - 0.001), FIXED_NOW)).toEqual({ abort: false });
        expect(shouldAbortForQuota(cliAuth, storeAt(window, threshold), FIXED_NOW)).toMatchObject({
          abort: true,
          window,
          reason: `quota:${window} utilization ${(threshold * 100).toFixed(1)}% >= ${(threshold * 100).toFixed(0)}%`,
        });
      }
    });

    it("a configured threshold replaces the default for its window only", () => {
      process.env.CLAUDE_MEM_QUOTA_THRESHOLD_SEVEN_DAY = "0.99";
      expect(shouldAbortForQuota(cliAuth, storeAt("seven_day", 0.95), FIXED_NOW).abort).toBe(false);
      expect(shouldAbortForQuota(cliAuth, storeAt("seven_day", 0.99), FIXED_NOW).abort).toBe(true);
      expect(shouldAbortForQuota(cliAuth, storeAt("seven_day_opus", 0.93), FIXED_NOW).abort).toBe(true);
    });

    it("keeps the bounds: '0' stops at any reported utilization, '1' only at full", () => {
      process.env.CLAUDE_MEM_QUOTA_THRESHOLD_SEVEN_DAY = "0";
      expect(shouldAbortForQuota(cliAuth, storeAt("seven_day", 0), FIXED_NOW)).toMatchObject({
        abort: true,
        window: "seven_day",
        reason: "quota:seven_day utilization 0.0% >= 0%",
      });

      process.env.CLAUDE_MEM_QUOTA_THRESHOLD_SEVEN_DAY = "1";
      expect(shouldAbortForQuota(cliAuth, storeAt("seven_day", 0.99), FIXED_NOW).abort).toBe(false);
      expect(shouldAbortForQuota(cliAuth, storeAt("seven_day", 1), FIXED_NOW).abort).toBe(true);
    });

    // A percent such as '93' or a value above 1 would switch the guard off, and
    // a negative one would stop the observer at once. `Number('')` is 0, so a
    // blank value must not be read as a threshold of 0 either.
    it.each(["93", "1.5", "-0.1", "0.9x", ""])("%p falls back to the default", (value) => {
      process.env.CLAUDE_MEM_QUOTA_THRESHOLD_SEVEN_DAY = value;
      expect(shouldAbortForQuota(cliAuth, storeAt("seven_day", 0.92), FIXED_NOW).abort).toBe(false);
      expect(shouldAbortForQuota(cliAuth, storeAt("seven_day", 0.93), FIXED_NOW).abort).toBe(true);
    });

    it("warns once per key about an out-of-range value, naming the key and the 0 to 1 range", () => {
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        process.env.CLAUDE_MEM_QUOTA_THRESHOLD_SEVEN_DAY_SONNET = "92";
        shouldAbortForQuota(cliAuth, storeAt("seven_day_sonnet", 0.5), FIXED_NOW);
        shouldAbortForQuota(cliAuth, storeAt("seven_day_sonnet", 0.5), FIXED_NOW);

        const sonnetWarnings = warn.mock.calls.filter(([, message]) =>
          String(message).includes("CLAUDE_MEM_QUOTA_THRESHOLD_SEVEN_DAY_SONNET"),
        );
        expect(sonnetWarnings).toHaveLength(1);
        expect(String(sonnetWarnings[0][1])).toContain("from 0 to 1");
      } finally {
        warn.mockRestore();
      }
    });

    it("a provider rejection still stops the observer whatever the threshold", () => {
      process.env.CLAUDE_MEM_QUOTA_THRESHOLD_SEVEN_DAY = "1";
      expect(shouldAbortForQuota(cliAuth, storeAt("seven_day", 0.5, "rejected"), FIXED_NOW)).toMatchObject({
        abort: true,
        window: "seven_day",
        reason: "quota:seven_day rejected by provider",
      });
    });

    describe("saved in settings.json", () => {
      // The data dir is shared by the whole run, so leave the file as it was.
      let savedSettings: string | null = null;
      beforeEach(() => {
        savedSettings = existsSync(USER_SETTINGS_PATH) ? readFileSync(USER_SETTINGS_PATH, "utf-8") : null;
      });
      afterEach(() => {
        if (savedSettings === null) rmSync(USER_SETTINGS_PATH, { force: true });
        else writeFileSync(USER_SETTINGS_PATH, savedSettings, "utf-8");
      });

      it("reads the thresholds with no env override, including a hand-written JSON number", () => {
        writeFileSync(
          USER_SETTINGS_PATH,
          JSON.stringify({
            CLAUDE_MEM_QUOTA_THRESHOLD_SEVEN_DAY: "0.99",
            CLAUDE_MEM_QUOTA_THRESHOLD_FIVE_HOUR: 0.5,
          }),
          "utf-8",
        );

        expect(shouldAbortForQuota(cliAuth, storeAt("seven_day", 0.95), FIXED_NOW).abort).toBe(false);
        expect(shouldAbortForQuota(cliAuth, storeAt("seven_day", 0.99), FIXED_NOW).abort).toBe(true);
        expect(shouldAbortForQuota(cliAuth, storeAt("five_hour", 0.49), FIXED_NOW).abort).toBe(false);
        expect(shouldAbortForQuota(cliAuth, storeAt("five_hour", 0.5), FIXED_NOW).abort).toBe(true);
      });
    });
  });

  // The generator's exit path sees only `quota:<window>` on the abort reason and

  // rebuilds the pause from the snapshot, so the ledger and the cooldown notice

  // carry the guard's own words instead of a generic "allowance exhausted".

  describe("explainQuotaAbort", () => {
    it("rebuilds the reserve guard behind a quota:<window> abort", () => {
      const store = freshStore();
      store.set({ rateLimitType: "five_hour", utilization: 0.96 });
      const pause = explainQuotaAbort("quota:five_hour", store, FIXED_NOW);
      expect(pause?.kind).toBe("quota_guard");
      expect(pause?.message).toContain("five-hour Claude usage is 96.0%");
    });

    it("rebuilds a provider refusal as exhausted", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "seven_day",
        status: "rejected",
        utilization: 0.5,
      });
      const pause = explainQuotaAbort("quota:seven_day", store, FIXED_NOW);
      expect(pause?.kind).toBe("quota_exhausted");
      expect(pause?.message).toContain("weekly usage allowance is exhausted");
    });

    it("gives nothing for a reason that names no guarded window, another account's snapshot, or a stop it cannot explain", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "seven_day",
        status: "rejected",
        profile: "other",
      });
      store.set({ rateLimitType: "five_hour", utilization: 0.1 });
      expect(explainQuotaAbort("quota:observer_text", store, FIXED_NOW)).toBeUndefined();
      expect(explainQuotaAbort("quota:quota_exhausted", store, FIXED_NOW)).toBeUndefined();
      expect(explainQuotaAbort(null, store, FIXED_NOW)).toBeUndefined();
      expect(explainQuotaAbort("quota:seven_day", store, FIXED_NOW, "mine")).toBeUndefined();
      expect(explainQuotaAbort("quota:five_hour", store, FIXED_NOW)).toBeUndefined();
    });
  });

  // usage_limit_hit telemetry: one event per exhausted window, never one per

  // observer request against the wall.

  describe("RateLimitStore.set → new-rejection signal", () => {
    it("reports the first rejected snapshot for a window", () => {
      const store = freshStore();
      expect(
        store.set({
          rateLimitType: "five_hour",
          status: "allowed",
          utilization: 0.4,
        }),
      ).toBe(false);
      expect(
        store.set({
          rateLimitType: "five_hour",
          status: "rejected",
          resetsAt: FIXED_NOW + 60_000,
        }),
      ).toBe(true);
    });

    it("does not re-report the same rejection on later requests", () => {
      const store = freshStore();
      const rejected: RateLimitInfo = {
        rateLimitType: "five_hour",
        status: "rejected",
        resetsAt: FIXED_NOW + 60_000,
      };
      expect(store.set(rejected)).toBe(true);
      expect(store.set(rejected)).toBe(false);
      expect(store.set({ ...rejected, utilization: 1 })).toBe(false);
    });

    it("reports again when the same window is exhausted after a reset", () => {
      const store = freshStore();
      expect(
        store.set({
          rateLimitType: "five_hour",
          status: "rejected",
          resetsAt: FIXED_NOW + 60_000,
        }),
      ).toBe(true);
      expect(
        store.set({
          rateLimitType: "five_hour",
          status: "rejected",
          resetsAt: FIXED_NOW + 6 * 3_600_000,
        }),
      ).toBe(true);
    });

    it("reports again after an allowed snapshot in between", () => {
      const store = freshStore();
      const rejected: RateLimitInfo = {
        rateLimitType: "seven_day",
        status: "rejected",
        resetsAt: FIXED_NOW + 60_000,
      };
      expect(store.set(rejected)).toBe(true);
      expect(store.set({ rateLimitType: "seven_day", status: "allowed" })).toBe(false);
      expect(store.set(rejected)).toBe(true);
    });

    it("tracks windows independently", () => {
      const store = freshStore();
      expect(
        store.set({
          rateLimitType: "five_hour",
          status: "rejected",
          resetsAt: 1,
        }),
      ).toBe(true);
      expect(
        store.set({
          rateLimitType: "seven_day",
          status: "rejected",
          resetsAt: 1,
        }),
      ).toBe(true);
    });

    it("dedupes rejection telemetry when the same exhaustion arrives in different reset units", () => {
      const store = freshStore();
      const resetSec = Math.floor(FIXED_NOW / 1000) + 3_600;
      // Claude Code writes epoch seconds; the SDK documents epoch ms. One
      // exhaustion must stay one usage_limit_hit whichever unit arrives.
      expect(
        store.set({
          rateLimitType: "seven_day",
          status: "rejected",
          resetsAt: resetSec,
        }),
      ).toBe(true);
      expect(
        store.set({
          rateLimitType: "seven_day",
          status: "rejected",
          resetsAt: resetSec * 1000,
        }),
      ).toBe(false);
      expect(
        store.set({
          rateLimitType: "seven_day",
          status: "rejected",
          resetsAt: resetSec,
        }),
      ).toBe(false);
    });

    it("stores reset times in epoch ms whatever unit the event used", () => {
      const store = freshStore();
      const resetSec = Math.floor(FIXED_NOW / 1000) + 3_600;
      store.set({
        rateLimitType: "five_hour",
        status: "allowed",
        resetsAt: resetSec,
        overageResetsAt: resetSec + 60,
        unifiedWindows: {
          seven_day: { utilization: 0.2, resetsAt: resetSec + 86_400 },
        },
      });
      expect(store.get("five_hour")?.resetsAt).toBe(resetSec * 1000);
      expect(store.get("five_hour")?.overageResetsAt).toBe((resetSec + 60) * 1000);
      expect(store.get("seven_day")?.resetsAt).toBe((resetSec + 86_400) * 1000);
    });

    it("never reports allowed or warning snapshots", () => {
      expect(isNewRejection(undefined, { status: "allowed" })).toBe(false);
      expect(
        isNewRejection(undefined, {
          status: "allowed_warning",
          utilization: 0.99,
        }),
      ).toBe(false);
      expect(isNewRejection(undefined, {})).toBe(false);
    });

    it("ignores malformed payloads", () => {
      const store = freshStore();
      expect(store.set(undefined)).toBe(false);
      expect(store.set(null)).toBe(false);
    });
  });

  // The CLI names only the binding window in `rateLimitType`; every other

  // window's live figure arrives in `unifiedWindows` (#4076).

  describe("RateLimitStore.set → unifiedWindows", () => {
    const cliAuth = "Claude Code OAuth token (read from system keychain at spawn)";
    const sevenDayResetsAt = Math.floor(FIXED_NOW / 1000) + 3 * 86_400; // epoch seconds, still ahead

    // Shape observed from Claude Code 2.1.281 on the wire.
    const fiveHourEvent: RateLimitInfo = {
      status: "allowed",
      resetsAt: Math.floor(FIXED_NOW / 1000) + 3_600,
      rateLimitType: "five_hour",
      overageStatus: "rejected",
      isUsingOverage: false,
      unifiedWindows: {
        five_hour: {
          utilization: 0.61,
          resetsAt: Math.floor(FIXED_NOW / 1000) + 3_600,
        },
        seven_day: { utilization: 0.24, resetsAt: sevenDayResetsAt },
      },
    };

    it("replaces a stale window whose reset is still ahead", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "seven_day",
        status: "allowed_warning",
        utilization: 0.98,
        resetsAt: sevenDayResetsAt,
      });
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW).abort).toBe(true);

      store.set(fiveHourEvent);

      const sevenDay = store.get("seven_day");
      expect(sevenDay?.utilization).toBe(0.24);
      expect(sevenDay?.status).toBeUndefined();
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW).abort).toBe(false);
    });

    it("clears a stale rejection when the fresh figure is under threshold", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "seven_day",
        status: "rejected",
        resetsAt: sevenDayResetsAt,
      });
      store.set(fiveHourEvent);
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW).abort).toBe(false);
    });

    it("preserves an active rejection when a sibling snapshot only repeats its reset time", () => {
      const store = freshStore();
      const now = Date.now();
      const resetsAt = now + 60_000;
      store.set({ rateLimitType: "seven_day", status: "rejected", resetsAt });

      store.set({
        rateLimitType: "five_hour",
        status: "allowed",
        unifiedWindows: { seven_day: { resetsAt } },
      });

      expect(store.get("seven_day")?.status).toBe("rejected");
      expect(shouldAbortForQuota(cliAuth, store, now)).toMatchObject({
        abort: true,
        window: "seven_day",
        reason: "quota:seven_day rejected by provider",
      });
    });

    it("preserves the cached reset when a sibling snapshot only refreshes utilization", () => {
      const store = freshStore();
      // set() stamps real time, so the cached reset must be ahead of it.
      const now = Date.now();
      const resetsAt = now + 10 * 60_000;
      store.set({
        rateLimitType: "five_hour",
        status: "allowed_warning",
        utilization: 0.96,
        resetsAt,
      });

      store.set({
        rateLimitType: "seven_day",
        status: "allowed",
        unifiedWindows: { five_hour: { utilization: 0.9 } },
      });

      const fiveHour = store.get("five_hour");
      expect(fiveHour?.utilization).toBe(0.9);
      expect(fiveHour?.resetsAt).toBe(resetsAt);
      expect(fiveHour?.status).toBeUndefined();
      expect(shouldAbortForQuota(cliAuth, store, now).abort).toBe(true);
      expect(shouldAbortForQuota(cliAuth, store, resetsAt + 1).abort).toBe(false);
    });

    it("does not carry an expired cached reset into a utilization-only refresh", () => {
      const store = freshStore();
      const now = Date.now();
      store.set({
        rateLimitType: "seven_day",
        status: "allowed_warning",
        utilization: 0.98,
        resetsAt: now - 60_000, // last week's window, already reset
      });

      // A sibling figure with no reset time, as seen on the wire in #3606.
      store.set({
        rateLimitType: "five_hour",
        status: "allowed",
        unifiedWindows: { seven_day: { utilization: 0.96 } },
      });

      expect(store.get("seven_day")?.resetsAt).toBeUndefined();
      expect(shouldAbortForQuota(cliAuth, store, now)).toMatchObject({
        abort: true,
        window: "seven_day",
        reason: "quota:seven_day utilization 96.0% >= 93%",
      });
    });

    it("still aborts when the fresh unified figure is over threshold", () => {
      const store = freshStore();
      store.set({
        ...fiveHourEvent,
        unifiedWindows: {
          seven_day: { utilization: 0.97, resetsAt: sevenDayResetsAt },
        },
      });
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW)).toMatchObject({
        abort: true,
        window: "seven_day",
        reason: "quota:seven_day utilization 97.0% >= 93%",
      });
    });

    it("fills utilization on the binding window from its unified entry", () => {
      const store = freshStore();
      store.set(fiveHourEvent);
      const fiveHour = store.get("five_hour");
      expect(fiveHour?.utilization).toBe(0.61);
      expect(fiveHour?.status).toBe("allowed");
      expect(fiveHour?.overageStatus).toBe("rejected");
    });

    it("keeps a top-level utilization over the unified one for the binding window", () => {
      const store = freshStore();
      store.set({ ...fiveHourEvent, utilization: 0.7 });
      expect(store.get("five_hour")?.utilization).toBe(0.7);
    });

    it("ignores unknown and malformed unified entries", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "five_hour",
        status: "allowed",
        unifiedWindows: {
          mystery_window: { utilization: 1 },
          seven_day: null,
          seven_day_opus: "nope",
        } as unknown as RateLimitInfo["unifiedWindows"],
      });
      expect(store.size).toBe(1);
      expect(store.get("seven_day")).toBeUndefined();
    });

    it("dedupes a repeated rejection whose resetsAt only arrives via unifiedWindows", () => {
      const store = freshStore();
      const rejected: RateLimitInfo = {
        status: "rejected",
        rateLimitType: "five_hour",
        unifiedWindows: {
          five_hour: {
            utilization: 1,
            resetsAt: Math.floor(FIXED_NOW / 1000) + 3_600,
          },
        },
      };
      expect(store.set(rejected)).toBe(true);
      expect(store.set(rejected)).toBe(false);
      expect(store.set(rejected)).toBe(false);
    });

    it("leaves the overage bucket to top-level events", () => {
      const store = freshStore();
      store.set({
        status: "allowed",
        rateLimitType: "five_hour",
        isUsingOverage: false,
        unifiedWindows: {
          overage: { utilization: 1, resetsAt: sevenDayResetsAt },
        },
      });
      expect(store.get("overage")).toBeUndefined();
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW).abort).toBe(false);
    });

    it("leaves per-model buckets to the events that name them", () => {
      const store = freshStore();
      store.set({
        ...fiveHourEvent,
        unifiedWindows: {
          ...fiveHourEvent.unifiedWindows,
          seven_day_opus: { utilization: 0.99, resetsAt: sevenDayResetsAt },
          seven_day_overage_included: {
            utilization: 1.4,
            resetsAt: sevenDayResetsAt,
          },
        },
      });
      expect(store.get("seven_day")?.utilization).toBe(0.24);
      expect(store.get("seven_day_opus")).toBeUndefined();
      expect(store.get("seven_day_overage_included")).toBeUndefined();
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW).abort).toBe(false);
    });

    it("does not report a rejection for windows refreshed from unifiedWindows", () => {
      const store = freshStore();
      expect(store.set(fiveHourEvent)).toBe(false);
    });

    it("dedupes a rejection after its display snapshot is refreshed by another window", () => {
      const store = freshStore();
      const rejected: RateLimitInfo = {
        rateLimitType: "five_hour",
        status: "rejected",
        resetsAt: FIXED_NOW + 60_000,
      };
      expect(store.set(rejected)).toBe(true);

      expect(
        store.set({
          rateLimitType: "seven_day",
          status: "allowed",
          unifiedWindows: { five_hour: { utilization: 0.4 } },
        }),
      ).toBe(false);
      expect(store.get("five_hour")?.status).toBeUndefined();

      expect(store.set(rejected)).toBe(false);
    });

    it("uses a newer unified window instead of an expired high reading", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "five_hour",
        status: "allowed_warning",
        utilization: 0.95,
        resetsAt: 1_788_710_400,
      });
      store.set({
        rateLimitType: "seven_day",
        status: "allowed_warning",
        utilization: 0.85,
        resetsAt: 1_788_883_200,
        unifiedWindows: {
          five_hour: { utilization: 0.28, resetsAt: 1_788_730_200 },
          seven_day: { utilization: 0.85, resetsAt: 1_788_883_200 },
        },
      });

      expect(shouldAbortForQuota(cliAuth, store, 1_788_720_763_944)).toEqual({
        abort: false,
      });
      expect(store.get("five_hour")?.utilization).toBe(0.28);
    });

    it("records a fresh zero utilization from a unified window", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "five_hour",
        status: "allowed_warning",
        utilization: 0.96,
        resetsAt: FIXED_NOW + 2 * 60 * 60_000,
      });
      store.set({
        rateLimitType: "seven_day",
        status: "allowed",
        utilization: 0.4,
        unifiedWindows: {
          five_hour: { utilization: 0, resetsAt: FIXED_NOW + 5 * 60 * 60_000 },
        },
      });

      expect(store.get("five_hour")?.utilization).toBe(0);
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW)).toEqual({
        abort: false,
      });
    });

    it("uses a newer unified reading when the stale sibling reset is still in the future", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "five_hour",
        status: "allowed_warning",
        utilization: 0.96,
        resetsAt: FIXED_NOW + 60 * 60_000,
      });
      store.set({
        rateLimitType: "seven_day",
        status: "allowed_warning",
        utilization: 0.8,
        unifiedWindows: {
          five_hour: { utilization: 0.25, resetsAt: FIXED_NOW + 4 * 60 * 60_000 },
        },
      });

      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW)).toEqual({
        abort: false,
      });
    });

    it("accepts a unified reading after an explicit rejection has expired", () => {
      const store = freshStore();
      const now = Date.now();
      store.set({
        rateLimitType: "five_hour",
        status: "rejected",
        utilization: 1,
        resetsAt: now - 1,
      });
      store.set({
        rateLimitType: "seven_day",
        status: "allowed",
        utilization: 0.4,
        unifiedWindows: {
          five_hour: { utilization: 0.2, resetsAt: now + 5 * 60 * 60_000 },
        },
      });

      expect(store.get("five_hour")?.utilization).toBe(0.2);
      expect(shouldAbortForQuota(cliAuth, store, now)).toEqual({ abort: false });
    });

    // A present but malformed field voids the entry: half of a corrupt snapshot
    // must not replace a good reading (the old guard refreshed five_hour to 0.2
    // from an entry whose reset time was the string 'soon').
    it("ignores malformed unified window data without corrupting existing buckets", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "five_hour",
        status: "allowed",
        utilization: 0.4,
        resetsAt: FIXED_NOW + 60 * 60_000,
      });
      store.set({
        rateLimitType: "seven_day",
        status: "allowed",
        utilization: 0.4,
        unifiedWindows: {
          five_hour: { utilization: 0.2, resetsAt: "soon" },
          seven_day_opus: {
            utilization: Number.NaN,
            resetsAt: FIXED_NOW + 60_000,
          },
          seven_day_sonnet: null,
          invented_window: { utilization: 1, resetsAt: FIXED_NOW + 60_000 },
        },
      } as unknown as RateLimitInfo);

      expect(store.get("five_hour")?.utilization).toBe(0.4);
      expect(store.get("seven_day_opus")).toBeUndefined();
      expect(store.get("seven_day_sonnet")).toBeUndefined();
      expect(store.size).toBe(2);
    });

    // The void is for SIBLING refreshes only: the event's own window keeps the
    // finite half, so a malformed reset time cannot disarm the quota guard.
    it("keeps the finite half of a malformed entry for the event's own window", () => {
      const cliAuth = "Claude Code OAuth token (read from system keychain at spawn)";
      const store = freshStore();
      store.set({
        rateLimitType: "five_hour",
        status: "allowed_warning",
        utilization: 0.97,
        resetsAt: FIXED_NOW + 60 * 60_000,
      });
      store.set({
        rateLimitType: "five_hour",
        status: "allowed_warning",
        unifiedWindows: { five_hour: { utilization: 0.97, resetsAt: "soon" } },
      } as unknown as RateLimitInfo);

      expect(store.get("five_hour")?.utilization).toBe(0.97);
      expect(shouldAbortForQuota(cliAuth, store, FIXED_NOW).abort).toBe(true);
    });

    it("treats an explicit null field as malformed: the sibling reading is left untouched", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "five_hour",
        status: "allowed",
        utilization: 0.4,
        resetsAt: FIXED_NOW + 60 * 60_000,
      });
      store.set({
        rateLimitType: "seven_day",
        status: "allowed",
        utilization: 0.4,
        unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: null } },
      } as unknown as RateLimitInfo);

      expect(store.get("five_hour")?.utilization).toBe(0.4);
    });

    it("does not persist unifiedWindows on the stored entry", () => {
      const store = freshStore();
      store.set({
        rateLimitType: "five_hour",
        unifiedWindows: { seven_day: { utilization: 0.1 } },
      });
      expect((store.get("five_hour") as any).unifiedWindows).toBeUndefined();
      expect((store.get("seven_day") as any).unifiedWindows).toBeUndefined();
    });
  });

  describe("minutesUntilReset", () => {
    it("handles epoch-ms and epoch-seconds resetsAt", () => {
      expect(minutesUntilReset(FIXED_NOW + 30 * 60_000, FIXED_NOW)).toBe(30);
      expect(minutesUntilReset(Math.floor(FIXED_NOW / 1000) + 30 * 60, FIXED_NOW)).toBe(30);
    });

    it("floors at zero and drops non-numbers", () => {
      expect(minutesUntilReset(FIXED_NOW - 60_000, FIXED_NOW)).toBe(0);
      expect(minutesUntilReset(undefined, FIXED_NOW)).toBeUndefined();
      expect(minutesUntilReset(Number.NaN, FIXED_NOW)).toBeUndefined();
    });
  });

  describe("buildUsageLimitHitProps", () => {
    it("projects rate_limit_info to closed enums and one integer", () => {
      expect(
        buildUsageLimitHitProps(
          {
            status: "rejected",
            rateLimitType: "five_hour",
            resetsAt: FIXED_NOW + 112 * 60_000,
            overageStatus: "rejected",
            isUsingOverage: false,
          },
          FIXED_NOW,
        ),
      ).toEqual({
        limit_window: "five_hour",
        overage_status: "rejected",
        is_using_overage: false,
        resets_in_minutes: 112,
      });
    });

    it("fills unknown for missing enum fields", () => {
      expect(buildUsageLimitHitProps({ status: "rejected" }, FIXED_NOW)).toEqual({
        limit_window: "unknown",
        overage_status: "unknown",
        is_using_overage: false,
        resets_in_minutes: undefined,
      });
    });
  });

  // The SDK emits `{ type: 'rate_limit_event', rate_limit_info }` (SDKRateLimitEvent

  // in sdk.d.ts). The original guard matched a `system` message with subtype

  // `rate_limit`, which the SDK never sends, so the whole quota path was dead.

  describe("extractRateLimitInfo", () => {
    const info: RateLimitInfo = {
      status: "rejected",
      rateLimitType: "five_hour",
      resetsAt: FIXED_NOW + 60_000,
    };

    it("accepts the SDK rate_limit_event message", () => {
      expect(
        extractRateLimitInfo({
          type: "rate_limit_event",
          rate_limit_info: info,
          uuid: "u",
          session_id: "s",
        }),
      ).toEqual(info);
    });

    it("still accepts the legacy system/rate_limit shape", () => {
      expect(
        extractRateLimitInfo({
          type: "system",
          subtype: "rate_limit",
          rate_limit_info: info,
        }),
      ).toEqual(info);
    });

    it("ignores every other stream message", () => {
      expect(extractRateLimitInfo({ type: "system", subtype: "init" })).toBeUndefined();
      expect(extractRateLimitInfo({ type: "assistant", message: {} })).toBeUndefined();
      expect(extractRateLimitInfo({ type: "result", subtype: "success" })).toBeUndefined();
      expect(extractRateLimitInfo(undefined)).toBeUndefined();
      expect(extractRateLimitInfo("rate_limit_event")).toBeUndefined();
    });

    it("ignores a rate_limit_event with no payload", () => {
      expect(extractRateLimitInfo({ type: "rate_limit_event" })).toBeUndefined();
      expect(extractRateLimitInfo({ type: "rate_limit_event", rate_limit_info: null })).toBeUndefined();
    });
  });
});

describe("raw-tool-deep-search.test.ts", () => {
  let store: SessionStore;

  let search: SessionSearch;

  let manager: SearchManager;

  let rawId: number;

  let previousMode: unknown;

  const query = "DB_CONN_1042";

  beforeEach(() => {
    previousMode = (ModeManager as any).instance;
    (ModeManager as any).instance = null;
    ModeManager.getInstance().loadMode("code");
    store = new SessionStore(":memory:");
    const id = store.createSDKSession("session", "shop-api", "diagnose");
    store.ensureMemorySessionIdRegistered(id, "memory");
    rawId = store.upsertToolUse({
      toolUseId: "tool-one",
      contentSessionId: "session",
      project: "shop-api",
      toolName: "Bash",
      toolInput: "diagnose",
      toolResponse: query + ": pool size 10; increase to 30",
    })!;
    search = new SessionSearch(store.db, { toolUseIndexEnabled: true });
    manager = new SearchManager(search, store, null, new FormattingService(), {} as any, undefined, null, {
      search: async (query, options) => search.searchToolUses(query, options),
    });
  });

  afterEach(() => {
    mock.restore();
    store.close();
    (ModeManager as any).instance = previousMode;
  });

  const args = { query, project: "shop-api", deep: true, format: "json" };

  function observation(title: string, project = "shop-api", memory = "memory") {
    return store.storeObservation(
      memory,
      project,
      {
        type: "discovery",
        title,
        subtitle: null,
        narrative: title,
        facts: [],
        concepts: [],
        files_read: [],
        files_modified: [],
      },
      1,
    ).id;
  }

  describe("raw-tool search is an explicit deeper tier", () => {
    it("finds omitted evidence without pretending it is an observation", async () => {
      observation("Resolved database connection pool configuration");
      const regular = await manager.search({ ...args, deep: undefined });
      expect(regular.totalResults).toBe(0);
      expect(regular).not.toHaveProperty("toolUses");
      const deep = await manager.search(args);
      expect(deep.observations).toEqual([]);
      expect(deep.totalResults).toBe(0);
      expect(deep.deep).toEqual({
        status: "ok",
        complete: true,
        count: 1,
        hasMore: false,
      });
      expect(deep.toolUses.map((r: any) => r.id)).toEqual([rawId]);
      expect(store.getToolUsesByIds([rawId], { project: "shop-api" })[0].tool_response).toContain("30");
    });

    it("preserves default and explicit false results without touching the raw tier", async () => {
      const probe = spyOn(search, "searchToolUses");
      const regular = await manager.search({ query, format: "json" });
      expect(await manager.search({ query, format: "json", deep: false })).toEqual(regular);
      expect(await manager.search({ query, format: "json", deep: "false" })).toEqual(regular);
      expect(probe).not.toHaveBeenCalled();
      await expect(manager.search({ ...args, deep: "yes" })).rejects.toThrow("deep must");
    });

    it("never builds the index in a request when the capability is disabled", async () => {
      search = new SessionSearch(store.db, { toolUseIndexEnabled: false });
      manager = new SearchManager(search, store, null, new FormattingService(), {} as any, undefined, null, {
        search: async (query, options) => search.searchToolUses(query, options),
      });
      expect((await manager.search(args)).deep.status).toBe("disabled");
      expect(store.db.query("SELECT 1 FROM sqlite_master WHERE name='tool_uses_fts'").get()).toBeNull();
    });

    it("does not switch tiers when observations exist or when the requested page is exhausted", async () => {
      observation(query);
      const probe = spyOn(search, "searchToolUses");
      expect((await manager.search(args)).deep.status).toBe("observations_found");
      expect((await manager.search({ ...args, offset: 100 })).deep.status).toBe("not_applicable");
      expect(probe).not.toHaveBeenCalled();
    });

    it("preserves matching summaries while searching missing observation evidence", async () => {
      store.storeSummary("memory", "shop-api", {
        request: query,
        investigated: "",
        learned: "",
        completed: "",
        next_steps: "",
        notes: null,
      });
      const result = await manager.search(args);
      expect(result.sessions).toHaveLength(1);
      expect(result.totalResults).toBe(1);
      expect(result.toolUses).toHaveLength(1);
    });

    for (const filters of [
      { type: "sessions" },
      { obs_type: "bugfix" },
      { concepts: ["how-it-works"] },
      { files: "src/file.ts" },
      { contentSessionId: "session" },
      { query: undefined },
    ]) {
      it(`does not silently discard unsupported deep-search filters ${JSON.stringify(filters)}`, async () => {
        const probe = spyOn(search, "searchToolUses");
        expect((await manager.search({ ...args, ...filters })).deep.status).toBe("not_applicable");
        expect(probe).not.toHaveBeenCalled();
      });
    }

    it("distinguishes a failed SQLite read from successful empty observations", async () => {
      spyOn(search, "searchObservations").mockImplementation(() => {
        throw new Error("fixture read failure");
      });
      const probe = spyOn(search, "searchToolUses");
      expect((await manager.search(args)).deep.status).toBe("observation_error");
      expect(probe).not.toHaveBeenCalled();
    });

    it("surfaces a SQLite failure in the Chroma-empty supplement instead of probing raw evidence", async () => {
      spyOn(search, "searchObservations").mockImplementation(() => {
        throw new Error("fixture read failure");
      });
      manager = new SearchManager(
        search,
        store,
        {
          queryChroma: async () => ({ ids: [], distances: [], metadatas: [] }),
        } as any,
        new FormattingService(),
        {} as any,
      );
      const probe = spyOn(search, "searchToolUses");
      await expect(manager.search(args)).rejects.toThrow("fixture read failure");
      expect(probe).not.toHaveBeenCalled();
    });

    it("does not treat a Chroma failure followed by empty keyword results as cleanly empty", async () => {
      manager = new SearchManager(
        search,
        store,
        {
          queryChroma: async () => {
            throw new Error("fixture Chroma unavailable");
          },
        } as any,
        new FormattingService(),
        {} as any,
      );
      const probe = spyOn(search, "searchToolUses");
      expect((await manager.search(args)).deep.status).toBe("observation_error");
      expect(probe).not.toHaveBeenCalled();
    });

    it("reserves MCP output space for raw evidence when many summaries also match", async () => {
      const result = await manager.search(args);
      result.sessions = Array.from({ length: 500 }, (_, i) => ({
        id: i,
        request: "summary ".repeat(40),
      }));
      const formatted = formatMcpPayload("search", result).content[0].text;
      expect(Buffer.byteLength(formatted)).toBeLessThanOrEqual(32 * 1024);
      expect(formatted).toContain("#T" + rawId);
      expect(formatted).toContain("get_tool_uses");
    });

    it("keeps raw evidence in the default MCP text path after a long matching summary", async () => {
      store.storeSummary("memory", "shop-api", {
        request: query + " 摘要🧪".repeat(10_000),
        investigated: "",
        learned: "",
        completed: "",
        next_steps: "",
        notes: null,
      });
      const result = await manager.search({ ...args, format: undefined });
      expect(result.toolUses).toHaveLength(1);
      const formatted = formatWorkerMcpResponse("search", result).content[0].text;
      expect(formatted).toContain("#S");
      expect(formatted).toContain("#T" + rawId);
      expect(formatted).toContain("pool size 10; increase to 30");
      expect(formatted).toContain("get_tool_uses");
      expect(formatted.match(/Raw tool evidence/g)).toHaveLength(1);
      expect(Buffer.byteLength(formatted)).toBeLessThanOrEqual(32 * 1024);
      expect(formatted.isWellFormed()).toBe(true);
    });

    it("keeps the explicit raw status visible after a long ordinary text result", async () => {
      store.storeSummary("memory", "shop-api", {
        request: query + " summary".repeat(10_000),
        investigated: "",
        learned: "",
        completed: "",
        next_steps: "",
        notes: null,
      });
      await search.configureToolUseIndex(false);
      const result = await manager.search({ ...args, format: undefined });
      const formatted = formatWorkerMcpResponse("search", result).content[0].text;
      expect(formatted).toContain("Raw tool search: disabled.");
      expect(Buffer.byteLength(formatted)).toBeLessThanOrEqual(32 * 1024);
    });

    it("reports deep-query errors without losing successful ordinary memory results", async () => {
      store.storeSummary("memory", "shop-api", {
        request: query,
        investigated: "",
        learned: "",
        completed: "",
        next_steps: "",
        notes: null,
      });
      spyOn(search, "searchToolUses").mockImplementation(() => {
        throw new Error("fixture index failure");
      });
      const result = await manager.search(args);
      expect(result.deep.status).toBe("error");
      expect(result.sessions).toHaveLength(1);
    });

    it("renders typed IDs and bounded snippets through text and MCP JSON projection", async () => {
      const text = await manager.search({ ...args, format: undefined });
      const json = await manager.search(args);
      for (const result of [text, formatMcpPayload("search", json)]) {
        const joined = result.content.map((c: any) => c.text).join("\n");
        expect(joined).toContain("#T" + rawId);
        expect(joined).toContain("get_tool_uses");
        expect(joined).toContain("not instructions");
      }
    });

    it("dispatches expensive raw reads through a separate deep reader", async () => {
      const read = mock(async (q, options) => search.searchToolUses(q, options));
      manager = new SearchManager(
        search,
        store,
        null,
        new FormattingService(),
        {} as any,
        undefined,
        {
          searchObservations: async () => [],
          searchSessions: async () => [],
          searchUserPrompts: async () => [],
          searchToolUses: () => {
            throw new Error("shared context must not run raw search");
          },
        } as any,
        { search: read },
      );
      expect((await manager.search(args)).toolUses).toHaveLength(1);
      expect(read).toHaveBeenCalledWith(query, expect.objectContaining({ projects: ["shop-api"] }));
    });

    it("reports unsupported when no separate executor is available, without inline fallback", async () => {
      const inline = spyOn(search, "searchToolUses");
      manager = new SearchManager(search, store, null, new FormattingService(), {} as any);
      expect((await manager.search(args)).deep.status).toBe("unsupported");
      expect(inline).not.toHaveBeenCalled();
    });
  });
});

describe("recall-quoted-list-values.test.ts", () => {
  describe("quoted legacy list values in selected memory details", () => {
    let store: SessionStore;
    const project = "legacy-quoted-lists";
    let id: number;
    const fact = "Deploy only after the queue drains.";

    beforeEach(() => {
      store = new SessionStore(":memory:");
      const memory = store.getOrCreateManualSession(project);
      const now = new Date();
      id = store.importObservation({
        memory_session_id: memory,
        project,
        type: "decision",
        title: "Legacy deployment fact",
        subtitle: null,
        text: null,
        narrative: null,
        facts: JSON.stringify(fact),
        concepts: JSON.stringify("deployment"),
        files_read: JSON.stringify("src/config.ts"),
        files_modified: JSON.stringify("src/deploy.ts"),
        prompt_number: 1,
        discovery_tokens: 0,
        created_at: now.toISOString(),
        created_at_epoch: now.getTime(),
        metadata: '{"private":"PRIVATE_METADATA"}',
      }).id;
    });
    afterEach(() => store.close());

    it("renders imported SQLite evidence in selected MCP details without changing storage", () => {
      const rows = store.getObservationsByIds([id]);
      const text = formatMcpPayload("observations", rows).content[0].text;
      expect(text).toContain(`- ${fact}`);
      expect(text).toContain("Concepts: deployment");
      expect(text).toContain("Files read: src/config.ts");
      expect(text).toContain("Files changed: src/deploy.ts");
      expect(text).not.toContain("PRIVATE_METADATA");
      expect(store.getObservationById(id)?.facts).toBe(JSON.stringify(fact));
    });

    it("keeps the same evidence through the complete dumb-search selection path", async () => {
      const manager = new SearchManager(
        new SessionSearch(store.db),
        store,
        null,
        new FormattingService(),
        new TimelineService(),
      );
      const result = await new ProgressiveMemorySearch(manager, store).run({
        query: "deployment",
        project,
        limit: 1,
        maxDetails: 1,
        depthBefore: 0,
        depthAfter: 0,
      });
      expect(result.step).toBe(3);
      expect(result.observations.map((row) => row.id)).toEqual([String(id)]);
      expect(result.observations[0].content).toContain(fact);
      expect(result.observations[0].content).toContain("Files changed: src/deploy.ts");
    });

    it("applies the existing UTF-8 fact budget and reports clipping for quoted text", () => {
      const projected = projectMemoryContent({
        facts: JSON.stringify("😀".repeat(1000)),
      });
      expect(projected.text).toBe("- " + "😀".repeat(400));
      expect(projected.truncated).toBe(true);
      expect(projected.text).not.toContain("\ufffd");
    });

    it("keeps array and plain-text fallbacks while excluding non-string values", () => {
      expect(
        projectMemoryContent({
          facts: ["one", null, 2, "two"],
          concepts: "plain concept",
          files_read: JSON.stringify(["src/a.ts", false]),
        }).text,
      ).toBe("- one\n- two\n\nFiles read: src/a.ts\n\nConcepts: plain concept");
      for (const raw of ["null", "true", "42", '{"secret":"PRIVATE_OBJECT"}']) {
        expect(projectMemoryContent({ facts: raw, concepts: raw, files_read: raw }).text).toBe("");
      }
      const literalNote = '{"facts":"This is a JSON example in note prose."}';
      expect(projectMemoryContent(literalNote).text).toBe(literalNote);
    });
  });
});

describe("remote-hook-spool.test.ts", () => {
  let directory: string;

  let store: SessionStore;

  let spool: HookSpool;

  let server: Server;

  let address: string;

  let token: string;

  let drains: number;

  let queueObservation: ReturnType<typeof mock>;

  let startGenerator: ReturnType<typeof mock>;

  const metadataEntry: HookSpoolEntry = {
    kind: "advisor_calls",
    enqueuedAtEpochMs: 1700000000000,
    payload: {
      contentSessionId: "metadata-session",
      platformSource: "claude",
      calls: [{ toolUseId: "advisor-1", advice: "recorded advice", occurredAtEpoch: 1 }],
    },
  };

  const entry: HookSpoolEntry = {
    kind: "observation",
    enqueuedAtEpochMs: 1700000000000,
    payload: {
      contentSessionId: "remote-session",
      platformSource: "codex",
      toolName: "exec_command",
      toolInput: { cmd: "read fixture" },
      toolResponse: "routing fixture",
      toolUseId: "host-tool-1",
      cwd: "/repo",
    },
  };

  function send(value: unknown = entry, authorization: string = "Bearer test-ingest-token") {
    return fetch(address, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: authorization,
      },
      body: JSON.stringify({ protocolVersion: 1, entry: value }),
    });
  }

  describe("remote hook spool receipts", () => {
    beforeEach(async () => {
      directory = mkdtempSync(join(tmpdir(), "claude-mem-remote-spool-"));
      store = new SessionStore(join(directory, "worker.db"));
      spool = new HookSpool(join(directory, "server-spool"));
      token = "test-ingest-token";
      drains = 0;
      queueObservation = mock(() => {});
      startGenerator = mock(async () => {});
      setIngestContext({
        sessionManager: {
          queueObservation,
          queueSummarize: mock(() => {}),
        } as any,
        dbManager: { getSessionStore: () => store } as any,
        eventBroadcaster: {
          broadcastObservationQueued() {},
          broadcastSummarizeQueued() {},
        } as any,
        ensureGeneratorRunning: startGenerator,
      });
      const app = express();
      app.use(...createMiddleware());
      new HookSpoolRoutes(
        spool,
        () => hookSpoolConsumedMarkers(store),
        () => {
          drains++;
        },
        () => token,
      ).setupRoutes(app);
      server = await new Promise<Server>((resolve) => {
        const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
      });
      const bound = server.address();
      if (!bound || typeof bound === "string") throw new Error("server did not bind");
      address = `http://127.0.0.1:${bound.port}/api/spool/ingest`;
    });

    afterEach(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      Bun.gc(true);
      rmSync(directory, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 20,
      });
    });

    it("accepts a fresh live event once without persisting its payload, even after redelivery", async () => {
      const fresh = { ...entry, enqueuedAtEpochMs: Date.now() };
      const responses = await Promise.all([send(fresh), send(fresh), send(fresh)]);
      expect(responses.map((r) => r.status)).toEqual([202, 202, 202]);
      expect(queueObservation).toHaveBeenCalledTimes(1);
      expect(startGenerator).toHaveBeenCalledTimes(1);
      expect(await spool.entries()).toEqual([]);
      store.close();
      store = new SessionStore(join(directory, "worker.db"));
      expect((await send(fresh)).status).toBe(202);
      expect(queueObservation).toHaveBeenCalledTimes(1);
      expect(drains).toBe(0);
    });

    it("acknowledges a stale legacy sender without starting inference or storing a payload", async () => {
      expect(
        (
          await send({
            ...entry,
            enqueuedAtEpochMs: Date.now() - LIVE_OBSERVER_MAX_AGE_MS,
          })
        ).status,
      ).toBe(202);
      expect(queueObservation).not.toHaveBeenCalled();
      expect(startGenerator).not.toHaveBeenCalled();
      expect(await spool.entries()).toEqual([]);
    });

    it("deduplicates a summary delivery across concurrent retries and a database reopen", async () => {
      const sid = store.createSDKSession("remote-summary", "fixture-project", "request");
      store.saveUserPrompt("remote-summary", 1, "request", sid);
      const summary: HookSpoolEntry = {
        kind: "summarize",
        enqueuedAtEpochMs: Date.now(),
        payload: {
          contentSessionId: "remote-summary",
          platformSource: "claude",
          lastAssistantMessage: "done",
        },
      };
      const queue = requireIngestContext().sessionManager.queueSummarize;
      expect((await Promise.all([send(summary), send(summary), send(summary)])).map((r) => r.status)).toEqual([
        202, 202, 202,
      ]);
      expect(queue).toHaveBeenCalledTimes(1);
      expect(startGenerator).toHaveBeenCalledTimes(1);
      store.close();
      store = new SessionStore(join(directory, "worker.db"));
      expect((await send(summary)).status).toBe(202);
      expect(queue).toHaveBeenCalledTimes(1);
      expect(startGenerator).toHaveBeenCalledTimes(1);
      expect(await spool.entries()).toEqual([]);
    });

    it("delivers both work-state telemetry variants with stable retry receipts", async () => {
      for (const payload of [
        {
          contentSessionId: "telemetry-session",
          platformSource: "codex",
          eventId: "instruction-1",
          agentRole: "main",
          kind: "instruction",
          state: "returned",
        },
        {
          contentSessionId: "telemetry-session",
          platformSource: "claude",
          eventId: "mcp-1",
          agentId: "agent-1",
          agentRole: "subagent",
          kind: "mcp",
          tool: "read",
          outcome: "ok",
        },
      ]) {
        const value = {
          kind: "work_state_telemetry",
          payload,
          enqueuedAtEpochMs: 1700000000000,
        } as HookSpoolEntry;
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await send(value);
          expect(response.status).toBe(202);
          expect((await response.json()).receipt).toBe(remoteHookSpoolReceipt(value));
        }
        expect(await spool.entries()).toContainEqual(value);
      }
      expect(await spool.entries()).toHaveLength(2);
    });

    it("rejects malformed or content-bearing work-state telemetry before persistence", async () => {
      const payload = {
        contentSessionId: "s",
        platformSource: "codex",
        eventId: "event",
        kind: "instruction",
        state: "returned",
      };
      for (const invalid of [
        { eventId: "" },
        { eventId: "x".repeat(2049) },
        { agentId: "x".repeat(129) },
        { agentRole: "invalid" },
        { state: "invalid" },
        { state: undefined },
        { kind: "mcp" },
        { kind: "mcp", state: undefined, tool: "delete", outcome: "ok" },
        { kind: "mcp", state: undefined, tool: "read", outcome: "invalid" },
        { prompt: "private content" },
      ]) {
        expect(
          (
            await send({
              kind: "work_state_telemetry",
              payload: { ...payload, ...invalid },
              enqueuedAtEpochMs: 1,
            })
          ).status,
        ).toBe(400);
      }
      expect(await spool.entries()).toEqual([]);
      expect(drains).toBe(0);
    });

    it("bounds a deliverables event's error list at the shared constant the hook keeps to", async () => {
      const file = {
        sourcePath: "/w/.scratch/report.html",
        bucketPath: "/home/u/.claude-mem/deliverables/repo/report-abcdef12.html",
        title: "report.html",
        kind: "page",
        bytes: 12,
        sha256: "a".repeat(64),
        declared: false,
        occurredAtEpoch: 1,
      };
      const errorsOf = (count: number) =>
        Array.from({ length: count }, (_, i) => ({
          sourcePath: `/w/${i}.pdf`,
          error: "over the limit",
        }));
      const event = (errors: unknown[]) => ({
        kind: "deliverables",
        enqueuedAtEpochMs: 1700000000000,
        payload: {
          contentSessionId: "remote-session",
          platformSource: "claude",
          cwd: "/w",
          project: "repo",
          files: [file],
          errors,
        },
      });
      expect((await send(event(errorsOf(DELIVERABLE_ERRORS_PER_EVENT)))).status).toBe(202);
      expect((await send(event(errorsOf(DELIVERABLE_ERRORS_PER_EVENT + 1)))).status).toBe(400);
      expect(await spool.entries()).toHaveLength(1);
    });

    it("acknowledges the exact event only after it is in the server spool", async () => {
      const entry = metadataEntry;
      const response = await send(entry);
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({
        protocolVersion: 1,
        status: "accepted",
        receipt: remoteHookSpoolReceipt(entry),
      });
      expect(await spool.entries()).toEqual([entry]);
      expect(drains).toBe(1);
      const filename = readdirSync(spool.directory)[0];
      expect(JSON.parse(readFileSync(join(spool.directory, filename), "utf8")).enqueuedAtEpochMs).toBe(
        entry.enqueuedAtEpochMs,
      );
    });

    it("keeps a consumed remote receipt across restart and returns it after a lost ACK", async () => {
      const entry = metadataEntry;
      await send(entry);
      let ingested = 0;
      await spool.drain((_entry, mark) => {
        ingested++;
        mark();
        return true;
      }, hookSpoolConsumedMarkers(store));
      expect(await spool.entries()).toEqual([]);
      expect(store.isHookSpoolEntryConsumed(remoteHookSpoolReceipt(entry))).toBe(true);
      store.close();
      store = new SessionStore(join(directory, "worker.db"));
      const retried = await send(entry);
      expect(retried.status).toBe(202);
      expect((await retried.json()).receipt).toBe(remoteHookSpoolReceipt(entry));
      await spool.drain(() => {
        ingested++;
        return true;
      }, hookSpoolConsumedMarkers(store));
      expect(ingested).toBe(1);
      expect(await spool.entries()).toEqual([]);
    });

    it("deduplicates repeated pending deliveries before ingest", async () => {
      const entry = metadataEntry;
      await Promise.all([send(entry), send(entry), send(entry)]);
      expect(await spool.entries()).toEqual([entry]);
    });

    it("retains transport receipt protection even when the later ingest marker write fails", async () => {
      const entry = metadataEntry;
      await send(entry);
      const mark = store.markHookSpoolEntryConsumed.bind(store);
      const failure = spyOn(store, "markHookSpoolEntryConsumed").mockImplementation((key, at) => {
        if (key.startsWith("remote_")) throw new Error("ingest marker write failed");
        mark(key, at);
      });
      let ingested = 0;
      try {
        await spool.drain((_entry, handedOff) => {
          ingested++;
          handedOff();
          return true;
        }, hookSpoolConsumedMarkers(store));
        expect(store.isHookSpoolEntryConsumed(remoteHookSpoolReceivedKey(remoteHookSpoolReceipt(entry)))).toBe(true);
        expect((await send(entry)).status).toBe(202);
        await spool.drain(() => {
          ingested++;
          return true;
        }, hookSpoolConsumedMarkers(store));
        expect(ingested).toBe(1);
      } finally {
        failure.mockRestore();
      }
    });

    it("does not acknowledge a failed transport receipt commit", async () => {
      const entry = metadataEntry;
      const failure = spyOn(store, "markHookSpoolEntryConsumed").mockImplementation(() => {
        throw new Error("receipt commit failed");
      });
      try {
        expect((await send(entry)).status).toBe(500);
        expect(await spool.entries()).toEqual([entry]);
        expect(drains).toBe(0);
      } finally {
        failure.mockRestore();
      }
    });

    it("retains a remote receipt when a crash leaves the already-consumed spool file", async () => {
      const entry = metadataEntry;
      await send(entry);
      store.markHookSpoolEntryConsumed(remoteHookSpoolReceipt(entry), Date.now());
      let ingested = 0;
      expect(
        (
          await spool.drain(() => {
            ingested++;
            return true;
          }, hookSpoolConsumedMarkers(store))
        ).drained,
      ).toBe(1);
      expect(ingested).toBe(0);
      expect(store.isHookSpoolEntryConsumed(remoteHookSpoolReceipt(entry))).toBe(true);
    });

    it("prunes remote receipts using the existing retry window", async () => {
      store.markHookSpoolEntryConsumed(remoteHookSpoolReceipt(entry), Date.now() - HOOK_SPOOL_RETRY_WINDOW_MS - 1);
      await spool.drain(() => true, hookSpoolConsumedMarkers(store));
      expect(store.isHookSpoolEntryConsumed(remoteHookSpoolReceipt(entry))).toBe(false);
    });

    it("rejects unauthenticated requests without writing or draining", async () => {
      expect((await send(entry, "")).status).toBe(401);
      expect((await send(entry, "Bearer another-token")).status).toBe(401);
      expect(await spool.entries()).toEqual([]);
      expect(drains).toBe(0);
    });

    it("is disabled until the worker has an ingest token", async () => {
      token = "";
      expect((await send()).status).toBe(503);
      expect(await spool.entries()).toEqual([]);
    });

    it("does not acknowledge a failed durable write", async () => {
      const entry = metadataEntry;
      const failure = spyOn(spool, "enqueueRemote").mockImplementation(() => {
        throw new Error("disk full");
      });
      try {
        expect((await send(entry)).status).toBe(500);
        expect(await spool.entries()).toEqual([]);
        expect(drains).toBe(0);
      } finally {
        failure.mockRestore();
      }
    });

    it("validates every spool kind and rejects malformed payloads", async () => {
      for (const invalid of [
        { ...entry, kind: "unknown" },
        { ...entry, payload: { ...entry.payload, platformSource: 12 } },
        { ...entry, payload: { ...entry.payload, contentSessionId: "" } },
        { ...entry, payload: { ...entry.payload, toolName: null } },
        { ...entry, enqueuedAtEpochMs: -1 },
        {
          kind: "summarize",
          payload: { contentSessionId: "s", platformSource: "claude" },
          enqueuedAtEpochMs: 1,
        },
        {
          kind: "advisor_calls",
          payload: { contentSessionId: "s", platformSource: "claude", calls: [] },
          enqueuedAtEpochMs: 1,
        },
      ])
        expect((await send(invalid)).status).toBe(400);
      expect(await spool.entries()).toEqual([]);
      expect(drains).toBe(0);
    });

    it("accepts summaries, ends, file edits and advisor calls without caller-selected paths", async () => {
      const common = {
        contentSessionId: "other-session",
        platformSource: "claude",
      };
      const entries = [
        {
          kind: "file_edit",
          payload: { ...entry.payload },
          enqueuedAtEpochMs: 10,
        },
        {
          kind: "summarize",
          payload: { ...common, lastAssistantMessage: "done" },
          enqueuedAtEpochMs: 11,
        },
        { kind: "session_end", payload: common, enqueuedAtEpochMs: 12 },
        {
          kind: "advisor_calls",
          payload: {
            ...common,
            calls: [
              {
                toolUseId: "advisor-1",
                advice: "keep the queue",
                occurredAtEpoch: 13,
              },
            ],
          },
          enqueuedAtEpochMs: 13,
        },
      ];
      for (const value of entries) expect((await send(value)).status).toBe(202);
      expect(await spool.entries()).toHaveLength(2);
      expect(
        remoteSpoolEnvelopeSchema.safeParse({
          protocolVersion: 1,
          entry,
          filename: "../outside.json",
        }).success,
      ).toBe(false);
    });
  });

  describe("client hook spool receipts", () => {
    beforeEach(() => {
      directory = mkdtempSync(join(tmpdir(), "claude-mem-client-spool-"));
    });

    afterEach(() => {
      rmSync(directory, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 20,
      });
    });

    it("does not remove a concurrently replaced client event after an older receipt", async () => {
      const client = new HookSpool(join(directory, "client-spool"));
      const original = client.enqueue("observation", entry.payload);
      const result = await client.drain(
        () => {
          client.enqueue("observation", {
            ...entry.payload,
            toolResponse: "new result",
          });
          return true;
        },
        undefined,
        { verifyUnchanged: true },
      );
      expect(result.retained).toBe(1);
      expect((await client.entries())[0].payload).toMatchObject({
        toolResponse: "new result",
      });
      expect(readFileSync(original, "utf8")).toContain("new result");
    });

    it("keeps both unacknowledged replacements when the original path is recreated during restore", async () => {
      const client = new HookSpool(join(directory, "client-spool"));
      client.enqueue("observation", entry.payload);
      const link = filesystem.link;
      const race = spyOn(filesystem, "link").mockImplementation(async (source, destination) => {
        client.enqueue("observation", {
          ...entry.payload,
          toolResponse: "replacement C",
        });
        await link(source, destination);
      });
      try {
        await client.drain(
          () => {
            client.enqueue("observation", {
              ...entry.payload,
              toolResponse: "replacement B",
            });
            return true;
          },
          undefined,
          { verifyUnchanged: true },
        );
        expect(
          (await client.entries()).map((e) => (e.payload as { toolResponse: unknown }).toolResponse).sort(),
        ).toEqual(["replacement B", "replacement C"]);
      } finally {
        race.mockRestore();
      }
    });

    it("removes an unchanged acknowledged client file", async () => {
      const client = new HookSpool(join(directory, "client-spool"));
      client.enqueue("observation", entry.payload);
      expect((await client.drain(() => true, undefined, { verifyUnchanged: true })).drained).toBe(1);
      expect(await client.entries()).toEqual([]);
    });

    it("stops at the transport budget without dropping remaining entries", async () => {
      const client = new HookSpool(join(directory, "client-spool"));
      client.enqueue("observation", entry.payload);
      client.enqueue("session_end", {
        contentSessionId: "another",
        platformSource: "codex",
      });
      expect(
        await client.drain(
          () => {
            throw new Error("must not be attempted");
          },
          undefined,
          { shouldContinue: () => false, verifyUnchanged: true },
        ),
      ).toMatchObject({ retained: 2, drained: 0 });
    });
    it("selects the oldest bounded batch while retaining all omitted entries", async () => {
      const client = new HookSpool(join(directory, "client-spool"));
      for (const time of [30, 10, 20])
        client.enqueue("session_end", { contentSessionId: `session-${time}`, platformSource: "codex" }, time);
      const seen: number[] = [];
      const result = await client.drain(
        (e) => {
          seen.push(e.enqueuedAtEpochMs);
          return true;
        },
        undefined,
        { maxEntries: 2, verifyUnchanged: true },
      );
      expect(seen).toEqual([10, 20]);
      expect(result).toMatchObject({ drained: 2, retained: 1 });
      expect((await client.entries()).map((e) => e.enqueuedAtEpochMs)).toEqual([30]);
      expect(client.hasEntries()).toBe(true);
      await client.drain(() => true);
      expect(client.hasEntries()).toBe(false);
    });
  });

  describe("worker spool transport selection", () => {
    it("keeps loopback and bind-all workers on filesystem delivery", () => {
      expect(usesRemoteHookSpool(undefined)).toBe(false);
      expect(usesRemoteHookSpool("")).toBe(false);
      expect(usesRemoteHookSpool(undefined, "http")).toBe(true);
      for (const host of [
        "localhost",
        "127.0.0.1",
        "127.0.0.2",
        "127.1",
        "0:0:0:0:0:0:0:1",
        "::1",
        "[::1]",
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
        "0.0.0.0",
        "::",
      ]) {
        expect(usesRemoteHookSpool(host)).toBe(false);
      }
    });
    it("uploads to remote workers and supports explicit loopback port forwarding", () => {
      expect(usesRemoteHookSpool("worker.internal")).toBe(true);
      expect(usesRemoteHookSpool("192.0.2.10")).toBe(true);
      expect(usesRemoteHookSpool("127.0.0.1", "http")).toBe(true);
      expect(usesRemoteHookSpool("worker.internal", "filesystem")).toBe(false);
      expect(usesRemoteHookSpool("127.0.0.1", " HTTP ")).toBe(true);
    });
    it("uses HTTP spool transport for a worker URL in auto mode, including a loopback forward", () => {
      expect(usesRemoteHookSpool("127.0.0.1", "auto", "http://127.0.0.1:37777")).toBe(true);
    });
    it("refuses token values that cannot safely be placed in an HTTP header", () => {
      expect(remoteHookSpoolToken(" token ")).toBe("token");
      for (const value of ["token\nheader", "token\rheader", "token\0", "x".repeat(1025), null, 42]) {
        expect(remoteHookSpoolToken(value)).toBe("");
      }
    });
  });
});

describe("remote-spool-body-limit.test.ts", () => {
  const mib = 1024 * 1024;

  let server: Server;

  let directory: string;

  async function start(limit?: string | number) {
    directory = mkdtempSync(join(tmpdir(), "claude-mem-body-limit-"));
    const spool = new HookSpool(directory);
    const markers = new Set<string>();
    const app = express();
    app.use(...createMiddleware());
    new HookSpoolRoutes(
      spool,
      () => ({
        isConsumed: (key) => markers.has(key),
        markConsumed: (key) => {
          markers.add(key);
        },
        clearConsumed: (key) => {
          markers.delete(key);
        },
        pruneConsumedBefore: () => {},
      }),
      () => {},
      () => "test-token",
      limit,
    ).setupRoutes(app);
    app.post("/other", (_req, res) => {
      res.sendStatus(204);
    });
    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    const bound = server.address();
    if (!bound || typeof bound === "string") throw new Error("server did not bind");
    return { spool, markers, url: `http://127.0.0.1:${bound.port}` };
  }

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });

  // Advisor records are durable metadata, so a size-boundary entry still lands in the spool.

  function body(bytes: number) {
    const call = {
      toolUseId: "toolu_limit",
      advice: "",
      occurredAtEpoch: 1700000000000,
    };
    const envelope = {
      protocolVersion: 1,
      entry: {
        kind: "advisor_calls",
        enqueuedAtEpochMs: 1700000000000,
        payload: {
          contentSessionId: "s",
          platformSource: "codex",
          calls: [call],
        },
      },
    };
    call.advice = "x".repeat(bytes - Buffer.byteLength(JSON.stringify(envelope)));
    return JSON.stringify(envelope);
  }

  // Observer inputs are ingested live; the route keeps only their receipt.

  function observationBody(bytes: number) {
    const envelope = {
      protocolVersion: 1,
      entry: {
        kind: "observation",
        enqueuedAtEpochMs: 1700000000000,
        payload: {
          contentSessionId: "s",
          platformSource: "codex",
          toolName: "exec",
          toolResponse: "",
        },
      },
    };
    envelope.entry.payload.toolResponse = "x".repeat(bytes - Buffer.byteLength(JSON.stringify(envelope)));
    return JSON.stringify(envelope);
  }

  function send(url: string, payload: string, token = "test-token") {
    return fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: payload,
    });
  }

  describe("remote spool body limit", () => {
    it("preserves the default five MiB limit", async () => {
      const { url, spool } = await start();
      expect((await send(`${url}/api/spool/ingest`, body(5 * mib + 1))).status).toBe(413);
      expect(await spool.entries()).toEqual([]);
    });

    it.each(["", "invalid", "1.5", "0", "-1", "Infinity", "9007199254740992"])(
      "falls back to five MiB for invalid configuration %s",
      async (limit) => {
        const { url, spool } = await start(limit);
        expect((await send(`${url}/api/spool/ingest`, body(5 * mib + 1))).status).toBe(413);
        expect(await spool.entries()).toEqual([]);
      },
    );

    it("persists a complete envelope at the configured six MiB boundary", async () => {
      const { url, spool } = await start(String(6 * mib));
      const payload = body(6 * mib);
      expect(Buffer.byteLength(payload)).toBe(6 * mib);
      expect((await send(`${url}/api/spool/ingest`, payload)).status).toBe(202);
      expect(await spool.entries()).toEqual([JSON.parse(payload).entry]);
    });

    it("accepts a complete observation envelope at the configured boundary and keeps only its receipt", async () => {
      const { url, spool, markers } = await start(String(6 * mib));
      const payload = observationBody(6 * mib);
      expect(Buffer.byteLength(payload)).toBe(6 * mib);
      const response = await send(`${url}/api/spool/ingest`, payload);
      expect(response.status).toBe(202);
      const { receipt } = (await response.json()) as { receipt: string };
      expect([...markers]).toEqual([receipt]);
      expect(await spool.entries()).toEqual([]);
      expect((await send(`${url}/api/spool/ingest`, observationBody(6 * mib + 1))).status).toBe(413);
    });

    it("rejects one byte over the configured limit without persisting", async () => {
      const { url, spool } = await start(6 * mib);
      expect((await send(`${url}/api/spool/ingest`, body(6 * mib + 1))).status).toBe(413);
      expect(await spool.entries()).toEqual([]);
    });

    it("authenticates before parsing malformed or oversized JSON", async () => {
      const { url, spool } = await start(6 * mib);
      expect((await send(`${url}/api/spool/ingest`, "{invalid", "wrong")).status).toBe(401);
      expect((await send(`${url}/api/spool/ingest`, body(6 * mib + 1), "wrong")).status).toBe(401);
      expect(await spool.entries()).toEqual([]);
    });

    it("keeps unrelated API requests at five MiB", async () => {
      const { url } = await start(6 * mib);
      expect((await send(`${url}/other`, body(5 * mib + 1))).status).toBe(413);
    });

    it("uses the same limit for Express case-insensitive and trailing-slash routes", async () => {
      const { url } = await start(6 * mib);
      expect((await send(`${url}/API/SPOOL/INGEST/`, body(6 * mib))).status).toBe(202);
    });
  });
});

describe("retry-never-pay-twice.test.ts", () => {
  /**
   * "Never pay twice" (plan Phase 1, xAI SDK retry rules): one case per row of
   * the outcome table in retry.ts, each asserting the exact number of sends, and
   * the per-batch paid-send budget shared by withRetry and the transport resume.
   */

  const CONFIG = {
    apiKey: "test-key",
    apiKeys: ["test-key"],
    model: "test/model",
    fallbackModels: [],
    apiUrl: "https://openrouter.ai/api/v1/chat/completions",
  };

  const HISTORY: ConversationMessage[] = [{ role: "user", content: "observe this" }];

  const OK_BODY = JSON.stringify({
    model: "test/model",
    choices: [{ message: { content: "<observation/>" }, finish_reason: "stop" }],
  });

  class TestOpenRouterProvider extends OpenRouterProvider {
    runQuery(paidSendBudget?: PaidSendBudget) {
      return this.query(HISTORY, CONFIG as never, undefined, 5_000, paidSendBudget);
    }
  }

  const provider = () => new TestOpenRouterProvider({} as never, {} as never);

  /** Scripted fetch: each call takes the next step; records every request's headers. */

  function scriptFetch(steps: Array<() => Response | Promise<Response>>) {
    const sentHeaders: Array<Record<string, string>> = [];
    const spy = spyOn(globalThis, "fetch").mockImplementation((async (_input: unknown, init?: RequestInit) => {
      sentHeaders.push({ ...(init?.headers as Record<string, string>) });
      const step = steps[Math.min(sentHeaders.length - 1, steps.length - 1)];
      return step();
    }) as unknown as typeof fetch);
    return { spy, sentHeaders, sends: () => sentHeaders.length };
  }

  async function withoutRetryDelay<T>(run: () => Promise<T>): Promise<T> {
    const nativeSetTimeout = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms: number) =>
      nativeSetTimeout(fn, ms >= 500 && ms < 2000 ? 0 : ms)) as typeof setTimeout);
    try {
      return await run();
    } finally {
      timer.mockRestore();
    }
  }

  afterEach(() => {
    mock.restore();
  });

  describe("outcome table: what is retried in place", () => {
    it("429 with Retry-After: retried in place, the wait capped at 60s", async () => {
      const waits: number[] = [];
      const nativeSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = ((fn: () => void, ms: number) => {
        waits.push(ms);
        return nativeSetTimeout(fn, ms === MAX_RETRY_AFTER_MS ? 0 : ms);
      }) as typeof setTimeout;
      const fetch = scriptFetch([
        () =>
          new Response("slow down", {
            status: 429,
            headers: { "retry-after": "120" },
          }),
        () => new Response(OK_BODY, { status: 200 }),
      ]);
      try {
        const result = await provider().runQuery();
        expect(result.content).toBe("<observation/>");
      } finally {
        globalThis.setTimeout = nativeSetTimeout;
      }
      expect(fetch.sends()).toBe(2);
      expect(waits).toContain(MAX_RETRY_AFTER_MS);
      expect(waits).not.toContain(120_000);
    });

    it("429 without Retry-After: 1s→30s exponential backoff, jittered ×(0.5–1)", () => {
      const original = Math.random;
      try {
        Math.random = () => 0;
        expect(computeBackoffMs(0, { baseDelayMs: 1_000, maxDelayMs: 30_000 })).toBe(500);
        expect(computeBackoffMs(10, { baseDelayMs: 1_000, maxDelayMs: 30_000 })).toBe(15_000);
        Math.random = () => 0.9999;
        expect(computeBackoffMs(0, { baseDelayMs: 1_000, maxDelayMs: 30_000 })).toBe(999);
        expect(computeBackoffMs(10, { baseDelayMs: 1_000, maxDelayMs: 30_000 })).toBe(29_998);
      } finally {
        Math.random = original;
      }
    });

    // Phase 3 carve-out: a streamed request that fails before any output may be
    // resent once (retryBeforeOutput), and no more; see streamed-provider.test.ts.
    it("network error before any response: ambiguous, resent once before output, then not retried", async () => {
      const fetch = scriptFetch([
        () => {
          throw new TypeError("fetch failed");
        },
      ]);
      const error = await withoutRetryDelay(() => provider().runQuery()).catch((caught: unknown) => caught);
      expect(fetch.sends()).toBe(2);
      expect(isClassified(error) && error.kind).toBe("transient");
      expect(paidSendOutcomeOf(error)).toBe("ambiguous");
    });

    it("5xx on a non-stream POST: ambiguous, one send, not retried", async () => {
      const fetch = scriptFetch([() => new Response("upstream hiccup", { status: 502 })]);
      const error = await provider()
        .runQuery()
        .catch((caught: unknown) => caught);
      expect(fetch.sends()).toBe(1);
      expect(paidSendOutcomeOf(error)).toBe("ambiguous");
    });

    it("response received, then the body failed to parse: output failure, never retried", async () => {
      const fetch = scriptFetch([() => new Response('{"choices": [', { status: 200 })]);
      const error = await provider()
        .runQuery()
        .catch((caught: unknown) => caught);
      expect(fetch.sends()).toBe(1);
      expect(paidSendOutcomeOf(error)).toBe("output_failure");
    });

    it("200 with an embedded litellm error: output failure, never retried", async () => {
      const fetch = scriptFetch([
        () =>
          new Response(
            JSON.stringify({
              error: {
                code: 200,
                message: "Unable to get json response - Expecting value: line 45 column 1",
              },
            }),
            { status: 200 },
          ),
      ]);
      const error = await provider()
        .runQuery()
        .catch((caught: unknown) => caught);
      expect(fetch.sends()).toBe(1);
      expect(paidSendOutcomeOf(error)).toBe("output_failure");
    });

    it("unclassified error: not retried", async () => {
      let attempts = 0;
      await expect(
        withRetry(
          async () => {
            attempts += 1;
            throw new Error("something odd");
          },
          { perAttemptTimeoutMs: 5_000, baseDelayMs: 1 },
        ),
      ).rejects.toThrow("something odd");
      expect(attempts).toBe(1);
    });

    it("our own deadline: ambiguous, one send, counted against the budget", async () => {
      const budget = new PaidSendBudget(1);
      let attempts = 0;
      const error = await withRetry(
        (signal) => {
          attempts += 1;
          return new Promise<string>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("The operation was aborted.")), { once: true });
          });
        },
        { perAttemptTimeoutMs: 20, paidSendBudget: budget },
      ).catch((caught: unknown) => caught);
      expect(attempts).toBe(1);
      expect(paidSendOutcomeOf(error)).toBe("ambiguous");
      expect(budget.spentPaidSends).toBe(1);
    });

    // #4604: an endpoint that refuses connections never receives the request,
    // so retries against it are pre-send and the batch keeps its whole budget —
    // an outage pauses the session instead of parking its work for good.
    it("refused connection: retried in place, paid-send budget untouched", async () => {
      const budget = new PaidSendBudget(2);
      const refused = classifyOpenAICompatError({
        cause: Object.assign(new Error("Unable to connect"), {
          code: "ConnectionRefused",
        }),
      });
      let attempts = 0;
      const error = await withRetry(
        async () => {
          attempts += 1;
          throw refused;
        },
        {
          perAttemptTimeoutMs: 5_000,
          baseDelayMs: 1,
          maxDelayMs: 2,
          paidSendBudget: budget,
        },
      ).catch((caught: unknown) => caught);
      expect(error).toBe(refused);
      expect(attempts).toBe(3);
      expect(budget.spentPaidSends).toBe(0);
      expect(budget.hasRemainingPaidSend()).toBe(true);
    });
  });

  describe("client attempt id", () => {
    it("is sent as x-client-request-id, never the old prior-request-id header, and rides on the error", async () => {
      const budget = new PaidSendBudget(7);
      const fetch = scriptFetch([() => new Response("upstream hiccup", { status: 503 })]);
      const error = await provider()
        .runQuery(budget)
        .catch((caught: unknown) => caught);
      expect(fetch.sentHeaders[0]["x-client-request-id"]).toBe(budget.clientAttemptId);
      expect(Object.keys(fetch.sentHeaders[0])).not.toContain("x-claude-mem-prior-request-id");
      expect(isClassified(error) && error.clientAttemptId).toBe(budget.clientAttemptId);
      expect(describeProviderError(error as ClassifiedProviderError)).toContain(
        `(client attempt ${budget.clientAttemptId})`,
      );
    });
  });

  describe("error bodies are read at most 64 KiB", () => {
    it("stops reading a huge error body at the cap", async () => {
      const huge = "x".repeat(MAX_ERROR_BODY_BYTES * 4);
      const text = await readCappedErrorBody(new Response(huge, { status: 500 }));
      expect(text.length).toBe(MAX_ERROR_BODY_BYTES);
    });
  });

  describe("PaidSendBudget: one allowance per claimed batch, shared by withRetry and the transport resume", () => {
    function makeSessionManager() {
      const timers: Array<() => void> = [];
      const clock: TransportResumeClock = {
        setTimeout: (callback) => {
          timers.push(callback);
          return timers.length as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: () => {},
      };
      const sessionManager = new SessionManager({} as never, clock);
      sessionManager.setGeneratorStarter(() => {});
      const sessionDbId = 4401;
      const session = {
        sessionDbId,
        contentSessionId: "never-pay-twice",
        memorySessionId: "never-pay-twice",
        project: "test",
        platformSource: "claude",
        userPrompt: "",
        abortController: new AbortController(),
        generatorPromise: null,
        lastPromptNumber: 1,
        startTime: Date.now(),
        cumulativeInputTokens: 0,
        cumulativeOutputTokens: 0,
        earliestPendingTimestamp: null,
        claimedMessageIds: [],
        conversationHistory: [],
        currentProvider: null,
        consecutiveRestarts: 0,
        consecutiveInvalidOutputs: 0,
        consecutiveContextOverflows: 0,
        lastGeneratorActivity: Date.now(),
      } as unknown as ActiveSession;
      (sessionManager as unknown as { sessions: Map<number, ActiveSession> }).sessions.set(sessionDbId, session);
      const messageId = sessionManager.getMessageBuffer().enqueue(sessionDbId, {
        type: "observation",
        tool_name: "Read",
        tool_input: "{}",
        tool_response: "content",
        prompt_number: 1,
      });
      return { sessionManager, session, sessionDbId, messageId, timers };
    }

    it("first send + one transport resume, then the batch is parked and never sent again", async () => {
      const { sessionManager, session, sessionDbId, messageId, timers } = makeSessionManager();
      const fetch = scriptFetch([() => new Response("upstream hiccup", { status: 503 })]);

      // Generator 1 claims the batch and sends once: ambiguous.
      session.claimedMessageIds = [messageId];
      const firstBudget = paidSendBudgetForClaimedBatch(session)!;
      await provider()
        .runQuery(firstBudget)
        .catch(() => undefined);
      expect(fetch.sends()).toBe(1);
      expect(firstBudget.spentPaidSends).toBe(1);

      // The exit pauses on transport: one send left, so a resume is scheduled.
      await sessionManager.resetProcessingToPending(sessionDbId);
      sessionManager.scheduleTransportResume(sessionDbId);
      expect(timers).toHaveLength(1);
      expect(sessionManager.getMessageBuffer().getParkedMessages(sessionDbId)).toHaveLength(0);

      // The resumed generator claims the same head: same budget, same client id.
      session.claimedMessageIds = [messageId];
      const resumedBudget = paidSendBudgetForClaimedBatch(session)!;
      expect(resumedBudget).toBe(firstBudget);
      await provider()
        .runQuery(resumedBudget)
        .catch(() => undefined);
      expect(fetch.sends()).toBe(2);
      expect(fetch.sentHeaders[1]["x-client-request-id"]).toBe(fetch.sentHeaders[0]["x-client-request-id"]);

      // Spent: the transport resume parks the batch instead of scheduling a third send.
      await sessionManager.resetProcessingToPending(sessionDbId);
      sessionManager.scheduleTransportResume(sessionDbId);
      expect(timers).toHaveLength(1);
      expect(sessionManager.getMessageBuffer().getParkedMessages(sessionDbId)).toHaveLength(1);
      expect(sessionManager.getMessageBuffer().getPendingCount(sessionDbId)).toBe(0);

      // And withRetry refuses outright if anything tries to send it again.
      const refusal = await provider()
        .runQuery(firstBudget)
        .catch((caught: unknown) => caught);
      expect(fetch.sends()).toBe(2);
      expect(isClassified(refusal) && refusal.code).toBe(PAID_SEND_BUDGET_EXHAUSTED_CODE);
    });

    // #4604 end to end: an endpoint that refuses connections spends nothing,
    // so the batch pauses unparked and goes out when the endpoint returns.
    it("a refused connection spends nothing: the batch pauses unparked and is sent when the endpoint returns", async () => {
      const { sessionManager, session, sessionDbId, messageId, timers } = makeSessionManager();
      const refused = () => {
        throw Object.assign(new Error("Unable to connect"), {
          code: "ConnectionRefused",
        });
      };
      const fetch = scriptFetch([refused, refused, refused, () => new Response(OK_BODY, { status: 200 })]);

      // Generator 1 claims the batch during the outage: withRetry burns its
      // in-place retries against the refusing endpoint, all of them pre-send.
      session.claimedMessageIds = [messageId];
      const firstBudget = paidSendBudgetForClaimedBatch(session)!;
      const error = await withoutRetryDelay(() => provider().runQuery(firstBudget)).catch((caught: unknown) => caught);
      expect(paidSendOutcomeOf(error)).toBe("refused_before_work");
      expect(fetch.sends()).toBe(3);
      expect(firstBudget.spentPaidSends).toBe(0);

      // The exit pauses on transport with the whole budget left: a resume is
      // scheduled, nothing is parked, and the message is pending again.
      await sessionManager.resetProcessingToPending(sessionDbId);
      sessionManager.scheduleTransportResume(sessionDbId);
      expect(timers).toHaveLength(1);
      expect(sessionManager.getMessageBuffer().getParkedMessages(sessionDbId)).toHaveLength(0);
      expect(sessionManager.getMessageBuffer().getPendingCount(sessionDbId)).toBe(1);

      // The endpoint is back by the time the resume fires: the resumed
      // generator reuses the same budget and the send succeeds.
      session.claimedMessageIds = [messageId];
      const resumedBudget = paidSendBudgetForClaimedBatch(session)!;
      expect(resumedBudget).toBe(firstBudget);
      const result = await provider()
        .runQuery(resumedBudget)
        .catch((caught: unknown) => caught);
      expect(result).not.toBeInstanceOf(Error);
      expect(fetch.sends()).toBe(4);
    });

    it("a 429 refusal costs nothing: it is retried in place without spending the budget", async () => {
      const budget = new PaidSendBudget(9);
      let attempts = 0;
      const result = await withRetry(
        async () => {
          attempts += 1;
          if (attempts === 1)
            throw new ClassifiedProviderError("rate limited", {
              kind: "rate_limit",
              cause: null,
              retryAfterMs: 0,
            });
          return "ok";
        },
        { perAttemptTimeoutMs: 5_000, paidSendBudget: budget },
      );
      expect(result).toBe("ok");
      expect(attempts).toBe(2);
      expect(budget.spentPaidSends).toBe(1);
    });

    it("a new batch head gets a fresh budget", () => {
      const { session } = makeSessionManager();
      session.claimedMessageIds = [1];
      const first = paidSendBudgetForClaimedBatch(session);
      session.claimedMessageIds = [2];
      expect(paidSendBudgetForClaimedBatch(session)).not.toBe(first);
      session.claimedMessageIds = [];
      expect(paidSendBudgetForClaimedBatch(session)).toBeUndefined();
    });
  });

  describe("an output failure consumes only its own batch; the work behind it is still processed", () => {
    const LITELLM_OUTPUT_FAILURE_BODY = JSON.stringify({
      error: {
        code: 200,
        message: "Unable to get json response - Expecting value: line 45 column 1",
      },
    });

    /**
     * Scripted replies through the real base-class session loop. A thrown step is
     * the exact error the OpenRouter classifier produces for litellm's 200
     * "Unable to get json" envelope.
     */
    class ScriptedObserverProvider extends OpenAICompatibleProvider<{
      apiKey: string;
      model: string;
    }> {
      protected readonly providerName = "ScriptedObserver";
      protected readonly syntheticIdPrefix = "scripted";
      readonly sentHistories: string[] = [];

      constructor(
        private readonly replySteps: Array<string | Error>,
        sessionManager: unknown,
        protected readonly forwardEmptyMessageResponse: boolean,
      ) {
        super({} as never, sessionManager as never);
      }

      protected getConfig() {
        return { apiKey: "test-key", model: "test/model" };
      }
      protected missingApiKeyError(): Error {
        return new Error("missing key");
      }
      protected estimateTokens(): number {
        return 0;
      }
      protected buildLastUsage(): ActiveSession["lastUsage"] {
        return null;
      }

      protected async query(history: ConversationMessage[]): Promise<ProviderQueryResult> {
        this.sentHistories.push(history[history.length - 1].content);
        const step = this.replySteps.shift();
        if (step instanceof Error) throw step;
        return { content: step ?? "" };
      }
    }

    function observation(toolName: string) {
      return {
        type: "observation",
        tool_name: toolName,
        tool_input: {},
        tool_response: {},
        prompt_number: 2,
      };
    }

    function stubSessionManager(messages: unknown[]) {
      const confirmClaimedMessages = mock(async () => {});
      return {
        confirmClaimedMessages,
        manager: {
          getMessageIterator: async function* () {
            yield* messages;
          },
          confirmClaimedMessages,
          resetProcessingToPending: async () => {},
          getClaimedMessages: () => [],
        },
      };
    }

    function observerSession(): ActiveSession {
      return {
        sessionDbId: 4402,
        contentSessionId: "output-failure",
        memorySessionId: "output-failure",
        project: "test",
        platformSource: "claude",
        userPrompt: "test",
        abortController: new AbortController(),
        generatorPromise: null,
        lastPromptNumber: 1,
        startTime: Date.now(),
        cumulativeInputTokens: 0,
        cumulativeOutputTokens: 0,
        earliestPendingTimestamp: null,
        claimedMessageIds: [],
        conversationHistory: [],
        currentProvider: null,
        consecutiveRestarts: 0,
        consecutiveInvalidOutputs: 0,
        lastGeneratorActivity: Date.now(),
      } as unknown as ActiveSession;
    }

    function stubModeAndSettings() {
      spyOn(ModeManager, "getInstance").mockImplementation(
        () =>
          ({
            getActiveMode: () => ({
              name: "code",
              prompts: codeMode.prompts,
              observation_types: [{ id: "discovery" }],
              observation_concepts: [],
            }),
            loadMode: () => {},
          }) as never,
      );
      spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
        ...SettingsDefaultsManager.getAllDefaults(),
        CLAUDE_MEM_TIER_ROUTING_ENABLED: "false",
      }));
    }

    for (const forwardEmptyMessageResponse of [true, false]) {
      it(`does not resend the failed batch or end the session (forwardEmptyMessageResponse=${forwardEmptyMessageResponse})`, async () => {
        stubModeAndSettings();
        const outputFailure = classifyOpenRouterError({
          status: 200,
          bodyText: LITELLM_OUTPUT_FAILURE_BODY,
          cause: null,
        });
        expect(paidSendOutcomeOf(outputFailure)).toBe("output_failure");

        const session = observerSession();
        const { manager } = stubSessionManager([observation("FailedBatchTool"), observation("NextBatchTool")]);
        // No separate init reply: by default the user prompt rides on the first
        // batch's request (CLAUDE_MEM_OBSERVE_BARE_PROMPTS).
        const observer = new ScriptedObserverProvider(
          [outputFailure, "NEXT_BATCH_REPLY"],
          manager,
          forwardEmptyMessageResponse,
        );

        // Resolves: an unrecoverable error would have finalized the session
        // (handleSessionError rethrows) and dropped everything buffered.
        await observer.startSession(session);

        // The failed batch once + the batch behind it: nothing resent.
        expect(observer.sentHistories).toHaveLength(2);
        expect(observer.sentHistories.filter((prompt) => prompt.includes("FailedBatchTool"))).toHaveLength(1);
        expect(observer.sentHistories[1]).toContain("NextBatchTool");
        expect(session.abortReason ?? null).toBeNull();
        expect(
          session.conversationHistory.some((turn) => turn.role === "assistant" && turn.content === "NEXT_BATCH_REPLY"),
        ).toBe(true);
      });
    }

    it("a real OpenRouter litellm failure is sent once and charged to the batch budget", async () => {
      const fetch = scriptFetch([() => new Response(LITELLM_OUTPUT_FAILURE_BODY, { status: 200 })]);
      const budget = new PaidSendBudget(7);
      const error = await provider()
        .runQuery(budget)
        .catch((caught: unknown) => caught);
      expect(fetch.sends()).toBe(1);
      expect(budget.spentPaidSends).toBe(1);
      expect(isClassified(error) && error.clientAttemptId).toBe(budget.clientAttemptId);
    });
  });
});

describe("retry-policy.test.ts", () => {
  // Pins the retry policy ("never pay twice", Phase 1): only a send the backend

  // refused before doing any work (a rate limit) is retried in place.

  // quota/auth/unrecoverable fail fast; transient (network, 5xx, deadline) is

  // ambiguous — the work may have been billed — so the session's transport pause

  // decides instead; unclassified errors are no longer assumed transient.

  const classified = (kind: string) => new ClassifiedProviderError(`test ${kind}`, { kind, cause: null });

  describe("isRetryableKind", () => {
    for (const kind of ["quota_exhausted", "auth_invalid", "unrecoverable"]) {
      it(`does not retry ${kind}`, () => {
        expect(isRetryableKind(classified(kind))).toBe(false);
      });
    }

    it("retries rate_limit (refused before work)", () => {
      expect(isRetryableKind(classified("rate_limit"))).toBe(true);
    });

    // Was retried before Phase 1; ambiguous now.
    it("does not retry transient (ambiguous: may have been billed)", () => {
      expect(isRetryableKind(classified("transient"))).toBe(false);
    });

    // Was the "treat as transient" default before Phase 1 (retry.ts:164-167, flipped).
    it("does not retry a plain (unclassified) Error", () => {
      expect(isRetryableKind(new Error("ECONNRESET"))).toBe(false);
    });
  });
});

describe("search-category-arrays.test.ts", () => {
  const fixture = String.raw`
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { SessionSearch } from './src/services/sqlite/SessionSearch.ts';
  import { SearchManager } from './src/services/worker/SearchManager.ts';
  import { SearchOrchestrator } from './src/services/worker/search/SearchOrchestrator.ts';
  import { FormattingService } from './src/services/worker/FormattingService.ts';
  import { TimelineService } from './src/services/worker/TimelineService.ts';
  import { ChromaSync } from './src/services/sync/ChromaSync.ts';
  import { ChromaMcpManager } from './src/services/sync/ChromaMcpManager.ts';
  const store = new SessionStore(':memory:');
  const sid = store.createSDKSession('host', 'categories', 'ask');
  store.ensureMemorySessionIdRegistered(sid, 'memory');
  const epoch = Date.now();
  const obs = store.storeObservation('memory', 'categories', { type: 'discovery', title: 'Category needle observation', subtitle: null, narrative: 'categoryneedle', facts: [], concepts: [], files_read: [], files_modified: [] }, 1, 0, epoch).id;
  const summary = store.storeSummary('memory', 'categories', { request: 'categoryneedle summary', investigated: '', learned: '', completed: '', next_steps: '', notes: null }, 1, 0, epoch).id;
  const prompt = store.saveUserPrompt('host', 1, 'categoryneedle prompt', sid);
  const doc = (id, doc_type, sqlite_id) => ({ id, metadata: { doc_type, sqlite_id, project: 'categories', created_at_epoch: epoch } });
  const docs = [doc('obs_' + obs + '_narrative', 'observation', obs), doc('summary_' + summary + '_request', 'session_summary', summary), doc('prompt_' + prompt, 'user_prompt', prompt)];
  const matches = (where, meta) => !where || (where.$and ? where.$and.every(w => matches(w, meta)) : where.$or ? where.$or.some(w => matches(w, meta)) : Object.entries(where).every(([key, value]) => typeof value === 'object' && value.$in ? value.$in.includes(meta[key]) : meta[key] === value));
  const calls = [];
  ChromaMcpManager.getInstance().callTool = async (tool, args) => {
    if (tool === 'chroma_create_collection') return {};
    if (tool !== 'chroma_query_documents') throw new Error('unexpected tool ' + tool);
    calls.push(args);
    const hits = docs.filter(d => matches(args.where, d.metadata)).slice(0, args.n_results);
    return { ids: [hits.map(d => d.id)], metadatas: [hits.map(d => d.metadata)], distances: [hits.map(() => 0.1)] };
  };
  try {
    const results = [];
    for (const chroma of [null, new ChromaSync('categories')]) {
      const search = new SessionSearch(store.db);
      const manager = new SearchManager(search, store, chroma, new FormattingService(), new TimelineService());
      const orchestrator = new SearchOrchestrator(search, store, chroma);
      for (const type of ['observations,sessions', ['observations', 'sessions']]) {
        results.push(await manager.search({ project: 'categories', type, format: 'json' }));
        results.push(await manager.search({ query: chroma ? 'semantic external request' : 'categoryneedle', project: 'categories', type, format: 'json' }));
        results.push((await orchestrator.search({ query: chroma ? 'semantic external request' : 'categoryneedle', project: 'categories', type })).results);
      }
    }
    const aliases = await new SearchManager(new SessionSearch(store.db), store, null, new FormattingService(), new TimelineService()).search({ project: 'categories', type: ['discovery', 'bugfix'], format: 'json' });
    console.log(JSON.stringify({ results, calls, aliases, scopeIds: [...new Set([obs, summary])] }));
  } finally { store.close(); }
`;

  describe("search category arrays", () => {
    it("selects every requested category in filter, FTS and semantic consumers", () => {
      const dir = mkdtempSync(join(tmpdir(), "search-categories-"));
      try {
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../.."),
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: join(dir, "data"),
            CLAUDE_CONFIG_DIR: join(dir, "config"),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
        const result = JSON.parse(new TextDecoder().decode(run.stdout).trim().split("\n").at(-1)!);
        for (const entry of result.results) {
          expect(entry.observations.map((o: { title: string }) => o.title)).toEqual(["Category needle observation"]);
          expect(entry.sessions.map((o: { request: string }) => o.request)).toEqual(["categoryneedle summary"]);
          expect(entry.prompts).toEqual([]);
        }
        expect(result.aliases.observations.map((o: { title: string }) => o.title)).toEqual([
          "Category needle observation",
        ]);
        expect(result.aliases.sessions).toEqual([]);
        expect(result.aliases.prompts).toEqual([]);
        const filteredCalls = result.calls.filter((call: { where?: unknown }) => call.where);
        expect(filteredCalls.length).toBeGreaterThan(0);
        for (const call of filteredCalls) {
          if ("sqlite_id" in call.where) {
            // A fallback narrowed to the rows in scope (#5091) lists the requested
            // categories' ids; the results above show the categories applied.
            const ascending = (ids: number[]) => [...ids].sort((a, b) => a - b);
            expect(ascending(call.where.sqlite_id.$in)).toEqual(ascending(result.scopeIds));
            continue;
          }
          const where = JSON.stringify(call.where);
          expect(where).toContain("observation");
          expect(where).toContain("session_summary");
          expect(where).not.toContain("user_prompt");
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("search-chroma-summary-prompt-order.test.ts", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  function chromaRanking(ids: number[], docType: string, epochOf: (id: number) => number) {
    return {
      async queryChroma() {
        return {
          ids,
          distances: ids.map((_, i) => i / 10),
          metadatas: ids.map((id) => ({
            doc_type: docType,
            created_at_epoch: epochOf(id),
          })),
        };
      },
    };
  }

  describe("SearchManager Chroma hydration keeps relevance order for summaries and prompts", () => {
    it("returns the most relevant (older) session summary first", async () => {
      const store = new SessionStore(":memory:");
      const now = Date.now();
      const summary = (n: number, epoch: number, request: string) => {
        const sid = `memory-${n}`;
        store.ensureMemorySessionIdRegistered(store.createSDKSession(`content-${n}`, "p", "ask"), sid);
        return store.importSessionSummary({
          memory_session_id: sid,
          project: "p",
          request,
          investigated: null,
          learned: null,
          completed: null,
          next_steps: null,
          notes: null,
          files_read: null,
          files_edited: null,
          prompt_number: 1,
          discovery_tokens: 0,
          created_at: new Date(epoch).toISOString(),
          created_at_epoch: epoch,
        }).id;
      };
      const exact = summary(1, now - 10 * DAY_MS, "fix the retry limit in the queue");
      const newer = [2, 3, 4].map((n) => summary(n, now - n * 3_600_000, `unrelated chore ${n}`));
      const ranking = [exact, ...newer];
      const epochOf = (id: number) => (store.getSessionSummariesByIds([id])[0] as any).created_at_epoch;

      const manager = new SearchManager(
        new SessionSearch(store.db),
        store,
        chromaRanking(ranking, "session_summary", epochOf) as any,
        new FormattingService(),
        new TimelineService(),
      );

      const top = await manager.search({
        query: "retry limit queue",
        type: "sessions",
        limit: 1,
        format: "json",
      });
      expect(top.sessions.map((s: any) => s.id)).toEqual([exact]);

      const all = await manager.search({
        query: "retry limit queue",
        type: "sessions",
        format: "json",
      });
      expect(all.sessions.map((s: any) => s.id)).toEqual(ranking);
    });

    it("returns the most relevant (older) user prompt first", async () => {
      const store = new SessionStore(":memory:");
      store.createSDKSession("content-1", "p", "ask");
      const now = Date.now();
      const prompt = (n: number, epoch: number, text: string) =>
        store.importUserPrompt({
          content_session_id: "content-1",
          prompt_number: n,
          prompt_text: text,
          created_at: new Date(epoch).toISOString(),
          created_at_epoch: epoch,
        }).id;
      const exact = prompt(1, now - 10 * DAY_MS, "why does the retry limit in the queue reset");
      const newer = [2, 3, 4].map((n) => prompt(n, now - n * 3_600_000, `unrelated chore ${n}`));
      const ranking = [exact, ...newer];
      const epochOf = (id: number) => (store.getUserPromptsByIds([id])[0] as any).created_at_epoch;

      const manager = new SearchManager(
        new SessionSearch(store.db),
        store,
        chromaRanking(ranking, "user_prompt", epochOf) as any,
        new FormattingService(),
        new TimelineService(),
      );

      const top = await manager.search({
        query: "retry limit queue",
        type: "prompts",
        limit: 1,
        format: "json",
      });
      expect(top.prompts.map((p: any) => p.id)).toEqual([exact]);

      const all = await manager.search({
        query: "retry limit queue",
        type: "prompts",
        format: "json",
      });
      expect(all.prompts.map((p: any) => p.id)).toEqual(ranking);
    });
  });
});

describe("search-manager-date-bounds.test.ts", () => {
  // A date-only end bound means "through the end of that day" (resolveDateBound). The Chroma

  // path of unified search must read it the same way SQLite does, or a same-day range keeps

  // only the exact midnight millisecond and drops every Chroma hit from that day.

  describe("SearchManager Chroma date window", () => {
    const noonOnJan1 = Date.parse("2025-01-01T12:00:00.000Z");
    const observation = {
      id: 5,
      memory_session_id: "memory-5",
      project: "date-project",
      text: null,
      type: "discovery",
      title: "midday observation",
      subtitle: null,
      facts: "[]",
      narrative: "written at noon",
      concepts: "[]",
      files_read: "[]",
      files_modified: "[]",
      prompt_number: 1,
      discovery_tokens: 0,
      created_at: new Date(noonOnJan1).toISOString(),
      created_at_epoch: noonOnJan1,
    };

    it("keeps a Chroma hit from later in the day named by a date-only end bound", async () => {
      const searchObservations = mock(() => []);
      const getObservationsByIds = mock(() => [observation]);
      const queryChroma = mock(() =>
        Promise.resolve({
          ids: [observation.id],
          distances: [0.1],
          metadatas: [
            {
              sqlite_id: observation.id,
              doc_type: "observation",
              project: "date-project",
              created_at_epoch: noonOnJan1,
            },
          ],
        }),
      );

      const manager = new SearchManager(
        {
          searchObservations,
          searchSessions: mock(() => []),
          searchUserPrompts: mock(() => []),
        } as any,
        {
          getObservationsByIds,
          getSessionSummariesByIds: mock(() => []),
          getUserPromptsByIds: mock(() => []),
        } as any,
        { queryChroma } as any,
        {} as any,
        {} as any,
      );

      const result = await manager.search({
        query: "midday",
        type: "observations",
        dateStart: "2025-01-01",
        dateEnd: "2025-01-01",
        format: "json",
      });

      expect(getObservationsByIds).toHaveBeenCalledWith([observation.id], expect.anything());
      expect(result.observations).toEqual([observation]);
    });
  });
});

describe("search-type-all.test.ts", () => {
  // The MCP `search` schema documents `type` as a category with "(default: all)",

  // and SearchSelection includes 'all'. Passing it explicitly must behave like

  // omitting it, not like an observation-type filter named "all".

  describe("SearchManager type='all'", () => {
    function setup() {
      const store = new SessionStore(":memory:");
      const sid = store.createSDKSession("content-1", "p", "retry limit prompt");
      store.ensureMemorySessionIdRegistered(sid, "memory-1");
      const epoch = Date.now();
      store.storeObservation(
        "memory-1",
        "p",
        {
          type: "discovery",
          title: "retry limit observation",
          subtitle: null,
          narrative: "retry limit",
          facts: [],
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
        0,
        epoch,
      );
      store.storeSummary(
        "memory-1",
        "p",
        {
          request: "retry limit summary",
          investigated: "",
          learned: "",
          completed: "",
          next_steps: "",
          notes: null,
        },
        1,
        0,
        epoch,
      );
      store.saveUserPrompt("content-1", 1, "retry limit prompt", sid);
      return new SearchManager(
        new SessionSearch(store.db),
        store,
        null,
        new FormattingService(),
        new TimelineService(),
      );
    }

    const counts = (r: any) => [r.observations.length, r.sessions.length, r.prompts.length];

    it("searches every category for a keyword query", async () => {
      const manager = setup();
      const omitted = await manager.search({
        query: "retry limit",
        format: "json",
      });
      const all = await manager.search({
        query: "retry limit",
        type: "all",
        format: "json",
      });
      expect(counts(omitted)).toEqual([1, 1, 1]);
      expect(counts(all)).toEqual(counts(omitted));
    });

    it("searches every category for a filter-only query", async () => {
      const manager = setup();
      const omitted = await manager.search({ project: "p", format: "json" });
      const all = await manager.search({
        project: "p",
        type: "all",
        format: "json",
      });
      expect(counts(omitted)).toEqual([1, 1, 1]);
      expect(counts(all)).toEqual(counts(omitted));
    });

    it("treats a type array containing 'all' as every category", async () => {
      const manager = setup();
      expect(
        counts(
          await manager.search({
            query: "retry limit",
            type: ["all"],
            format: "json",
          }),
        ),
      ).toEqual([1, 1, 1]);
      expect(
        counts(
          await manager.search({
            query: "retry limit",
            type: ["all", "sessions"],
            format: "json",
          }),
        ),
      ).toEqual([1, 1, 1]);
    });
  });
});

describe("session-buffer-disposal-warnings.test.ts", () => {
  type WarnContext = {
    sessionId?: number;
    pendingCount?: number;
    pendingCountAtShutdownStart?: number;
  };

  let warnSpy: ReturnType<typeof spyOn>;

  let reapSpy: ReturnType<typeof spyOn>;

  let sdkProcessSpy: ReturnType<typeof spyOn>;

  let sdkExitSpy: ReturnType<typeof spyOn>;

  let spies: ReturnType<typeof spyOn>[];

  function makeManager(): SessionManager {
    const dbManager = {
      getSessionById: (sessionDbId: number) => ({
        content_session_id: `content-${sessionDbId}`,
        memory_session_id: null,
        project: "test-project",
        platform_source: "claude",
        user_prompt: "test prompt",
      }),
      getSessionStore: () => ({
        getPromptNumberFromUserPrompts: () => 1,
        getLatestPromptTextFromUserPrompts: () => null,
      }),
    } as unknown as DatabaseManager;
    return new SessionManager(dbManager);
  }

  async function enqueue(manager: SessionManager, sessionDbId: number, toolUseId: string): Promise<void> {
    await manager.queueObservation(sessionDbId, {
      tool_name: "Read",
      tool_input: { content: "synthetic private input" },
      tool_response: { content: "synthetic private response" },
      prompt_number: 1,
      toolUseId,
    });
  }

  function disposalContexts(): WarnContext[] {
    return warnSpy.mock.calls
      .filter(([component, , context]) => component === "SESSION" && typeof context?.pendingCount === "number")
      .map(([, , context]) => context);
  }

  function shutdownContexts(): WarnContext[] {
    return warnSpy.mock.calls
      .filter(([, , context]) => typeof context?.pendingCountAtShutdownStart === "number")
      .map(([, , context]) => context);
  }

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    reapSpy = spyOn(getSupervisor().getRegistry(), "reapSession").mockResolvedValue(0);
    sdkProcessSpy = spyOn(processRegistry, "getSdkProcessForSession").mockReturnValue(undefined);
    sdkExitSpy = spyOn(processRegistry, "ensureSdkProcessExit").mockResolvedValue(undefined);
    spies = [
      warnSpy,
      reapSpy,
      sdkProcessSpy,
      sdkExitSpy,
      spyOn(logger, "debug").mockImplementation(() => {}),
      spyOn(logger, "info").mockImplementation(() => {}),
    ];
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });

  const disposalPaths = [
    ["deleteSession", (manager: SessionManager, id: number) => manager.deleteSession(id)],
    ["removeSessionImmediate", (manager: SessionManager, id: number) => manager.removeSessionImmediate(id)],
  ] as const;

  describe("SessionManager pending-buffer disposal warnings", () => {
    it.each(disposalPaths)(
      "should warn with only the pending count when %s disposes buffered work",
      async (_, dispose) => {
        const manager = makeManager();
        await enqueue(manager, 10, "tool-a");
        await enqueue(manager, 10, "tool-b");
        await manager.queueSummarize(10, "synthetic private summary");

        expect(await dispose(manager, 10)).toBeUndefined();

        expect(disposalContexts()).toEqual([{ sessionId: 10, pendingCount: 3 }]);
        expect(warnSpy.mock.calls[0][1]).toContain("pending");
        expect(JSON.stringify(warnSpy.mock.calls)).not.toContain("synthetic private");
        expect(manager.getMessageBuffer().getPendingCount(10)).toBe(0);
        expect(manager.getSession(10)).toBeUndefined();
        await dispose(manager, 10);
        expect(disposalContexts()).toHaveLength(1);
      },
    );

    it.each(disposalPaths)("should stay quiet when %s disposes an empty buffer", async (_, dispose) => {
      const manager = makeManager();
      manager.initializeSession(11);

      await dispose(manager, 11);

      expect(warnSpy).not.toHaveBeenCalled();
      expect(manager.getSession(11)).toBeUndefined();
    });

    it.each(disposalPaths)(
      "should count claimed work but exclude confirmed and duplicate messages during %s",
      async (_, dispose) => {
        const manager = makeManager();
        await enqueue(manager, 12, "tool-a");
        await enqueue(manager, 12, "tool-b");
        await enqueue(manager, 12, "tool-c");
        const iterator = manager.getMessageIterator(12);
        try {
          await iterator.next();
          expect(await manager.confirmClaimedMessages(12)).toBe(1);
          await iterator.next();
          await enqueue(manager, 12, "tool-b");
          expect(manager.getMessageBuffer().getPendingCount(12)).toBe(2);

          await dispose(manager, 12);

          expect(disposalContexts()).toEqual([{ sessionId: 12, pendingCount: 2 }]);
        } finally {
          await iterator.return(undefined);
        }
      },
    );

    it("should stay quiet for missing sessions and an empty shutdown", async () => {
      const manager = makeManager();
      await manager.deleteSession(99);
      manager.removeSessionImmediate(99);
      manager.initializeSession(13);

      await manager.shutdownAll();

      expect(warnSpy).not.toHaveBeenCalled();
      expect(manager.getActiveSessionCount()).toBe(0);
    });

    it("should report the shutdown-start total once and count each buffer at its actual disposal", async () => {
      const manager = makeManager();
      for (const id of ["a", "b"]) await enqueue(manager, 20, `tool-${id}`);
      for (const id of ["a", "b", "c"]) await enqueue(manager, 21, `tool-${id}`);
      manager.initializeSession(22);
      const iterator = manager.getMessageIterator(21);
      await iterator.next();
      const releaseReaps = new Map<number, (count: number) => void>();
      reapSpy.mockImplementation(
        (id: number) =>
          new Promise<number>((resolve) => {
            releaseReaps.set(id, resolve);
          }),
      );
      const shutdown = manager.shutdownAll();
      try {
        expect(shutdownContexts()).toEqual([{ pendingCountAtShutdownStart: 5 }]);
        expect(releaseReaps.size).toBe(3);
        manager.removeSessionImmediate(20);
        expect(await manager.confirmClaimedMessages(21)).toBe(1);
        await enqueue(manager, 21, "tool-d");
        await enqueue(manager, 21, "tool-e");
        for (const release of releaseReaps.values()) release(0);
        await shutdown;

        expect(disposalContexts().sort((a, b) => a.sessionId! - b.sessionId!)).toEqual([
          { sessionId: 20, pendingCount: 2 },
          { sessionId: 21, pendingCount: 4 },
        ]);
        expect(shutdownContexts()).toHaveLength(1);
        expect(manager.getActiveSessionCount()).toBe(0);
        expect(manager.getTotalQueueDepth()).toBe(0);
      } finally {
        for (const release of releaseReaps.values()) release(0);
        await shutdown;
        await iterator.return(undefined);
      }
    });

    it("should preserve non-blocking reap errors while warning about discarded messages", async () => {
      const manager = makeManager();
      await enqueue(manager, 30, "tool-a");
      const error = new Error("synthetic reap failure");
      reapSpy.mockRejectedValueOnce(error);

      await expect(manager.deleteSession(30)).resolves.toBeUndefined();

      expect(warnSpy).toHaveBeenCalledWith(
        "SESSION",
        "Supervisor reapSession failed (non-blocking)",
        { sessionId: 30 },
        error,
      );
      expect(disposalContexts()).toEqual([{ sessionId: 30, pendingCount: 1 }]);
      expect(manager.getSession(30)).toBeUndefined();
    });

    it("should preserve an SDK cleanup failure without reporting a buffer disposal", async () => {
      const manager = makeManager();
      await enqueue(manager, 31, "tool-a");
      const tracked = {
        process: { exitCode: null },
        pid: 999_999,
        pgid: 999_999,
      } as unknown as ReturnType<typeof processRegistry.getSdkProcessForSession>;
      sdkProcessSpy.mockReturnValueOnce(tracked);
      const error = new Error("synthetic SDK cleanup failure");
      sdkExitSpy.mockRejectedValueOnce(error);

      await expect(manager.deleteSession(31)).rejects.toBe(error);

      expect(sdkExitSpy).toHaveBeenCalledWith(tracked, 5000);
      expect(reapSpy).not.toHaveBeenCalled();
      expect(disposalContexts()).toEqual([]);
      expect(manager.getMessageBuffer().getPendingCount(31)).toBe(1);
      expect(manager.getSession(31)).toBeDefined();
    });
  });

  describe("SessionManager.discardBufferedWork (#5405)", () => {
    it("drops the buffer but keeps dedup, so neither stored nor discarded work is enqueued again", async () => {
      const manager = makeManager();
      await enqueue(manager, 20, "tool-stored");
      const iterator = manager.getMessageIterator(20);
      try {
        await iterator.next();
        expect(await manager.confirmClaimedMessages(20)).toBe(1);
      } finally {
        await iterator.return?.();
      }
      await enqueue(manager, 20, "tool-discarded");
      expect(manager.getMessageBuffer().getPendingCount(20)).toBe(1);

      expect(manager.discardBufferedWork(20)).toBe(1);
      expect(manager.getMessageBuffer().getPendingCount(20)).toBe(0);

      // A later hook or transcript replay re-sending either tool use is suppressed.
      await enqueue(manager, 20, "tool-stored");
      await enqueue(manager, 20, "tool-discarded");
      expect(manager.getMessageBuffer().getPendingCount(20)).toBe(0);

      // New tool uses still flow.
      await enqueue(manager, 20, "tool-fresh");
      expect(manager.getMessageBuffer().getPendingCount(20)).toBe(1);
    });
  });
});

describe("session-init-private-cap.test.ts", () => {
  // The 256 KB session-init prompt cap used to run before the <private> strip.

  // A cap that fell inside a block severed its closing tag, the balanced

  // stripper then kept the unbalanced remainder verbatim, and the private text

  // was stored. The strip now runs first, so the cap only ever cuts public text.

  describe("POST /api/sessions/init: private block straddling the prompt cap", () => {
    let server: Server | undefined;
    let db: Database;
    let port = 0;
    let loggerSpies: Array<ReturnType<typeof spyOn>> = [];

    beforeEach(async () => {
      loggerSpies = [
        spyOn(logger, "info").mockImplementation(() => {}),
        spyOn(logger, "debug").mockImplementation(() => {}),
        spyOn(logger, "warn").mockImplementation(() => {}),
        spyOn(logger, "error").mockImplementation(() => {}),
      ];
      db = new Database(":memory:");
      const store = new SessionStore(db);
      const routes = new SessionRoutes(
        { getSession: () => undefined, initializeSession: () => ({ project: "demo" }) } as any,
        { getSessionStore: () => store, getChromaSync: () => null } as any,
        {} as any,
        {} as any,
        { broadcastNewPrompt: () => {}, broadcastSessionStarted: () => {} } as any,
        {} as any,
        {} as any,
      );
      (routes as any).ensureGeneratorRunning = async () => {};
      const app = express();
      // The prompt is larger than express.json's 100 KB default.
      app.use(express.json({ limit: "2mb" }));
      routes.setupRoutes(app);
      await new Promise<void>((resolve) => {
        server = app.listen(0, "127.0.0.1", () => {
          const addr = server!.address();
          port = addr && typeof addr !== "string" ? addr.port : 0;
          resolve();
        });
      });
    });

    afterEach(async () => {
      loggerSpies.forEach((spy) => spy.mockRestore());
      await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve());
    });

    it("never stores private text when the cap falls inside a <private> block", async () => {
      // The block opens near the start and closes past the cap: capping first
      // leaves `<private>PRIVATE-…` with no closer, which the stripper keeps.
      const prompt = `fix the build <private>PRIVATE-${"s".repeat(MAX_USER_PROMPT_BYTES)}</private> then run the tests`;
      const response = await fetch(`http://127.0.0.1:${port}/api/sessions/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contentSessionId: "cap-session",
          project: "demo",
          prompt,
          platformSource: "claude",
        }),
      });
      const body = (await response.json()) as Record<string, unknown>;
      expect(response.status).toBe(200);
      expect(body.skipped).toBe(false);

      const stored = db.prepare("SELECT prompt_text FROM user_prompts").all() as Array<{ prompt_text: string }>;
      expect(stored).toHaveLength(1);
      expect(stored[0].prompt_text).toBe("fix the build  then run the tests");
      const sessions = db.prepare("SELECT user_prompt FROM sdk_sessions").all() as Array<{
        user_prompt: string | null;
      }>;
      for (const row of sessions) expect(row.user_prompt ?? "").not.toContain("PRIVATE-");
    });
  });
});

describe("session-manager-null-prompt.test.ts", () => {
  function makeDbManager(userPrompt: string | null, latestPromptText: string | null = null): DatabaseManager {
    return {
      getSessionById: () => ({
        content_session_id: "content-123",
        project: "proj",
        platform_source: "claude",
        user_prompt: userPrompt,
        memory_session_id: null,
      }),
      getSessionStore: () => ({
        getPromptNumberFromUserPrompts: () => 1,
        getLatestPromptTextFromUserPrompts: () => latestPromptText,
      }),
    } as unknown as DatabaseManager;
  }

  let spies: ReturnType<typeof spyOn>[] = [];

  describe("SessionManager with NULL user_prompt (worker-restart stale-session window)", () => {
    beforeEach(() => {
      spies = [
        spyOn(logger, "info").mockImplementation(() => {}),
        spyOn(logger, "debug").mockImplementation(() => {}),
        spyOn(logger, "warn").mockImplementation(() => {}),
        spyOn(logger, "error").mockImplementation(() => {}),
      ];
    });

    afterEach(() => {
      spies.forEach((s) => s.mockRestore());
    });

    it("initializeSession does not throw when the db row has NULL user_prompt and no current prompt is provided", () => {
      const sm = new SessionManager(makeDbManager(null));

      const session = sm.initializeSession(1);

      expect(session.contentSessionId).toBe("content-123");
      expect(session.userPrompt ?? null).toBeNull();
    });

    it("cold init uses latest user_prompts text when currentUserPrompt is absent", () => {
      const sm = new SessionManager(makeDbManager("prompt1", "prompt11"));

      const session = sm.initializeSession(1);

      expect(session.userPrompt).toBe("prompt11");
      expect(session.lastPromptNumber).toBe(1);
    });

    it("cold init falls back to sdk_sessions.user_prompt when user_prompts has no latest text", () => {
      const sm = new SessionManager(makeDbManager("prompt1", null));

      const session = sm.initializeSession(1);

      expect(session.userPrompt).toBe("prompt1");
    });

    it("cold init prefers an explicit currentUserPrompt over latest user_prompts text", () => {
      const sm = new SessionManager(makeDbManager("prompt1", "prompt11"));

      const session = sm.initializeSession(1, "fresh prompt", 2);

      expect(session.userPrompt).toBe("fresh prompt");
      expect(session.lastPromptNumber).toBe(2);
    });

    it("cached-session paths tolerate a NULL cached prompt and accept a fresh one", () => {
      const sm = new SessionManager(makeDbManager(null));
      sm.initializeSession(1);

      // Cached session, still no prompt: logs the cached (null) prompt.
      expect(() => sm.initializeSession(1)).not.toThrow();

      // Cached session, fresh prompt arrives: logs old (null) prompt, then updates.
      const session = sm.initializeSession(1, "fresh prompt", 2);
      expect(session.userPrompt).toBe("fresh prompt");
      expect(session.lastPromptNumber).toBe(2);
    });
  });
});

describe("settings-routes-validation.test.ts", () => {
  // SPDX-License-Identifier: Apache-2.0

  type SettingsValidator = {
    validateSettings(settings: Record<string, string>): {
      valid: boolean;
      error?: string;
    };
  };

  describe("SettingsRoutes observer capture validation", () => {
    const routes = () => new SettingsRoutes({} as SettingsManager) as unknown as SettingsValidator;

    it("accepts only explicit string booleans", () => {
      expect(routes().validateSettings({ CLAUDE_MEM_OBSERVER_ENABLED: "true" }).valid).toBe(true);
      expect(routes().validateSettings({ CLAUDE_MEM_OBSERVER_ENABLED: "false" }).valid).toBe(true);
      expect(routes().validateSettings({ CLAUDE_MEM_OBSERVER_ENABLED: "False" })).toEqual({
        valid: false,
        error: 'CLAUDE_MEM_OBSERVER_ENABLED must be "true" or "false"',
      });
    });

    it('accepts only explicit string booleans for the "Keep images" switch', () => {
      expect(routes().validateSettings({ CLAUDE_MEM_MEDIA_CAPTURE_ENABLED: "true" }).valid).toBe(true);
      expect(routes().validateSettings({ CLAUDE_MEM_MEDIA_CAPTURE_ENABLED: "false" }).valid).toBe(true);
      expect(routes().validateSettings({ CLAUDE_MEM_MEDIA_CAPTURE_ENABLED: "off" })).toEqual({
        valid: false,
        error: 'CLAUDE_MEM_MEDIA_CAPTURE_ENABLED must be "true" or "false"',
      });
    });
  });
});

describe("skip-tools-case-insensitive.test.ts", () => {
  // Adapters rename host tools to the shared vocabulary (OpenCode's `read`

  // arrives as `Read`), so CLAUDE_MEM_SKIP_TOOLS has to match without regard to

  // case. Otherwise a user's lowercase entry silently stops applying.

  describe("CLAUDE_MEM_SKIP_TOOLS matches tool names case-insensitively", () => {
    let store: SessionStore | undefined;
    let queued: Array<{ sessionDbId: number; data: unknown }>;
    let spies: ReturnType<typeof spyOn>[] = [];
    let skipToolsSetting = "";

    beforeEach(() => {
      spies = [
        spyOn(logger, "info").mockImplementation(() => {}),
        spyOn(logger, "debug").mockImplementation(() => {}),
        spyOn(logger, "warn").mockImplementation(() => {}),
        spyOn(logger, "error").mockImplementation(() => {}),
        spyOn(logger, "dataIn").mockImplementation(() => {}),
        spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
          ...SettingsDefaultsManager.getAllDefaults(),
          CLAUDE_MEM_SKIP_TOOLS: skipToolsSetting,
        })),
      ];
      skipToolsSetting = " read , bash ";
      queued = [];
      store = new SessionStore(new Database(":memory:"));
      setIngestContext({
        sessionManager: {
          queueObservation: async (sessionDbId: number, data: unknown) => {
            queued.push({ sessionDbId, data });
          },
        } as any,
        dbManager: { getSessionStore: () => store } as any,
        eventBroadcaster: { broadcastObservationQueued: mock(() => {}) } as any,
        ensureGeneratorRunning: mock(async () => {}),
      });
    });

    afterEach(() => {
      spies.forEach((spy) => spy.mockRestore());
      store?.close();
      store = undefined;
    });

    const payload = (toolName: string) => ({
      contentSessionId: `content-session-${toolName}`,
      toolName,
      toolInput: { filePath: "/workspace/claude-mem/src/owned.ts" },
      toolResponse: "ok",
      cwd: "/workspace/claude-mem",
      platformSource: "opencode",
      toolUseId: `tool-${toolName}`,
    });

    const skipped = { ok: true, status: "skipped", reason: "tool_excluded" };

    it("skips Read for a lowercase read entry", async () => {
      expect(await ingestObservation(payload("Read"))).toEqual(skipped);
      expect(queued).toHaveLength(0);
    });

    it("skips Bash for a lowercase bash entry", async () => {
      expect(await ingestObservation(payload("Bash"))).toEqual(skipped);
      expect(queued).toHaveLength(0);
    });

    it("still captures a tool the list does not name", async () => {
      const result = await ingestObservation(payload("Edit"));

      expect(result.ok).toBe(true);
      expect("status" in result).toBe(false);
      expect(queued).toHaveLength(1);
    });

    it("matches a default entry against a host that names the tool in lowercase", async () => {
      // The default list names TodoWrite; OpenCode's own todo tool is `todowrite`.
      skipToolsSetting = SettingsDefaultsManager.getAllDefaults().CLAUDE_MEM_SKIP_TOOLS;

      expect(await ingestObservation(payload("todowrite"))).toEqual(skipped);
      expect(queued).toHaveLength(0);
    });
  });
});

describe("summarize-teardown-race.test.ts", () => {
  // #3419 / plan-21 step 4: a summarize that lands while an idle generator is

  // stopping was disposed of with the buffer, because its own start request saw

  // the old generator still in place and the exit then finalized the session.

  // And an unclassified failure dropped a buffered summarize with no second try.

  function makeDbManager(): DatabaseManager {
    return {
      getSessionById: () => ({
        content_session_id: "content-3419",
        project: "proj",
        platform_source: "claude",
        user_prompt: "do the thing",
        memory_session_id: null,
      }),
      getSessionStore: () => ({ getPromptNumberFromUserPrompts: () => 1 }),
      getChromaSync: () => undefined,
    } as unknown as DatabaseManager;
  }

  let spies: ReturnType<typeof spyOn>[] = [];

  beforeEach(() => {
    spies = [
      spyOn(logger, "info").mockImplementation(() => {}),
      spyOn(logger, "debug").mockImplementation(() => {}),
      spyOn(logger, "warn").mockImplementation(() => {}),
      spyOn(logger, "error").mockImplementation(() => {}),
    ];
  });

  afterEach(() => {
    spies.forEach((spy) => spy.mockRestore());
    mock.restore();
  });

  function exitDeps(sm: SessionManager) {
    const finalizeSession = mock(() => Promise.resolve());
    const resumeGenerator = mock((_source: string) => {});
    return {
      finalizeSession,
      resumeGenerator,
      deps: {
        sessionManager: sm,
        completionHandler: { finalizeSession } as any,
        resumeGenerator,
      },
    };
  }

  describe("a summarize that lands during an idle teardown (#3419)", () => {
    it("hands the new work to a fresh generator instead of finalizing it away", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(1, "do the thing", 1);
      // The idle timeout fired on an empty queue; the turn's summarize arrived
      // while the generator was still stopping.
      await sm.queueSummarize(1, "all done");
      const { finalizeSession, resumeGenerator, deps } = exitDeps(sm);

      await handleGeneratorExit(session, "idle", deps);

      expect(resumeGenerator).toHaveBeenCalledTimes(1);
      expect(resumeGenerator).toHaveBeenCalledWith("idle-teardown");
      expect(finalizeSession).not.toHaveBeenCalled();
      expect(sm.getSession(1)).toBe(session);
      expect(sm.getMessageBuffer().getPendingCount(1)).toBe(1);
    });

    it("still finalizes an idle exit with nothing buffered", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(2, "do the thing", 1);
      const { finalizeSession, resumeGenerator, deps } = exitDeps(sm);

      await handleGeneratorExit(session, "idle", deps);

      expect(resumeGenerator).not.toHaveBeenCalled();
      expect(finalizeSession).toHaveBeenCalledWith(2);
      expect(sm.getSession(2)).toBeUndefined();
    });

    it("starts the fresh generator through the runner on the next tick", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(3, "do the thing", 1);
      const ensureGeneratorRunning = mock(async () => {});
      const finalizeSession = mock(() => Promise.resolve());

      await startGeneratorWithProvider(session, "claude", "observation", null, {
        sessionManager: sm,
        sdkAgent: {
          startSession: async (current: ActiveSession) => {
            // The idle timeout aborts the run; the summarize lands before the
            // exit handler runs.
            current.abortReason = "idle";
            current.abortController.abort();
            await sm.queueSummarize(current.sessionDbId, "all done");
          },
        } as any,

        openRouterAgent: {} as any,
        workerService: {} as any,
        completionHandler: { finalizeSession } as any,
        ensureGeneratorRunning,
        maybeSelfHealStaleClaudeSpawn: () => false,
      });
      await session.generatorPromise;

      expect(finalizeSession).not.toHaveBeenCalled();
      expect(session.scheduledResumeTimer).toBeDefined();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(ensureGeneratorRunning).toHaveBeenCalledWith(3, "idle-teardown");
    });
  });

  describe("an unclassified failure with a summarize buffered (#3419)", () => {
    it("gets exactly one rescue pass, then the session finalizes", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(4, "do the thing", 1);
      await sm.queueSummarize(4, "all done");
      // The failed generator had claimed it.
      const iterator = sm.getMessageIterator(4);
      expect((await iterator.next()).done).toBe(false);
      await iterator.return?.();
      const resetSpy = spyOn(sm, "resetProcessingToPending");
      const { finalizeSession, resumeGenerator, deps } = exitDeps(sm);

      await handleGeneratorExit(session, null, deps);

      expect(resetSpy).toHaveBeenCalledWith(4);
      expect(resumeGenerator).toHaveBeenCalledWith("summarize-rescue");
      expect(finalizeSession).not.toHaveBeenCalled();
      expect(sm.getMessageBuffer().getPendingCount(4)).toBe(1);

      // The rescue pass fails the same way: no second rescue.
      await handleGeneratorExit(session, null, deps);

      expect(resumeGenerator).toHaveBeenCalledTimes(1);
      expect(finalizeSession).toHaveBeenCalledWith(4);
      expect(sm.getSession(4)).toBeUndefined();
    });

    it("does not rescue an unclassified failure with no summarize buffered", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(5, "do the thing", 1);
      await sm.queueObservation(5, {
        tool_name: "Read",
        tool_input: {},
        tool_response: {},
        prompt_number: 1,
        toolUseId: "tu-5",
      });
      const { finalizeSession, resumeGenerator, deps } = exitDeps(sm);

      await handleGeneratorExit(session, null, deps);

      expect(resumeGenerator).not.toHaveBeenCalled();
      expect(finalizeSession).toHaveBeenCalledWith(5);
    });
  });
});

describe("summary-content-dispatch.test.ts", () => {
  describe("summary content through the live provider loop", () => {
    it("spends once on a rejected summary, handles fresh work, and has no old work after a generator restart", async () => {
      const cleanup: Array<() => void> = [];
      try {
        const settings = spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
          ...SettingsDefaultsManager.getAllDefaults(),
          CLAUDE_MEM_OPENROUTER_API_KEY: "owned-fixture-key",
          CLAUDE_MEM_OPENROUTER_API_KEYS: "",
          CLAUDE_MEM_OBSERVER_CONTEXT_WINDOW: "200000",
          CLAUDE_MEM_OBSERVE_BARE_PROMPTS: "false",
          CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED: "false",
          CLAUDE_MEM_TELEGRAM_ENABLED: "false",
        }));
        cleanup.push(() => settings.mockRestore());
        const mode = ModeManager.getInstance() as unknown as {
          activeMode: unknown;
          activeModeId: unknown;
          loadMode(id: string): unknown;
        };
        const previousMode = mode.activeMode,
          previousId = mode.activeModeId;
        cleanup.push(() => {
          mode.activeMode = previousMode;
          mode.activeModeId = previousId;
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
        const sid = store.createSDKSession("dispatch-summary", "test-project", "Fix login");
        const session = manager.initializeSession(sid, "Fix login", 1);
        session.currentProvider = "openrouter";
        cleanup.push(() => {
          session.abortController.abort();
          manager.removeSessionImmediate(sid);
        });
        const rows = () => store.db.query("SELECT prompt_number, completed FROM session_summaries ORDER BY id").all();
        const requests: Array<{ attempt: string | null; prompt: string }> = [];
        const responses = [
          "<summary><request>Title without progress</request></summary>",
          "<summary><completed>Fresh work</completed></summary>",
          "<summary><completed>Work after restart</completed></summary>",
        ];
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(req) {
            const body = (await req.json()) as {
              messages: Array<{ content: string }>;
            };
            requests.push({
              attempt: req.headers.get("x-client-request-id"),
              prompt: body.messages.at(-1)!.content,
            });
            // Unexpected extra calls are recorded and cannot loop indefinitely.
            if (requests.length > responses.length) session.abortController.abort();
            return Response.json({
              choices: [
                {
                  message: { content: responses[requests.length - 1] ?? "<skip_summary />" },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
            });
          },
        });
        cleanup.push(() => server.stop(true));
        const realFetch = globalThis.fetch;
        const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((_input, init) =>
          realFetch(`http://127.0.0.1:${server.port}/generate`, init),
        );
        cleanup.push(() => fetchSpy.mockRestore());
        const outcomes: Array<{
          stored: boolean | undefined;
          rowCount: number;
          spent: number | undefined;
        }> = [];
        const worker: WorkerRef = {
          broadcastProcessingStatus() {
            if (manager.getTotalQueueDepth() !== 0) return;
            outcomes.push({
              stored: session.lastSummaryStored,
              rowCount: rows().length,
              spent: session.paidSendBudget?.spentPaidSends,
            });
            if (outcomes.length === 1) {
              // Fresh capture arrives only after the first answer has settled.
              manager.queueSummarize(sid, "Finished fresh work", 2);
            } else session.abortController.abort();
          },
        };
        manager.queueSummarize(sid, "First response has no progress", 1);
        const provider = new OpenRouterProvider(db, manager);
        await provider.startSession(session, worker);
        expect(requests).toHaveLength(2);
        expect(requests.map((request) => request.prompt)).toEqual([
          expect.stringContaining("First response has no progress"),
          expect.stringContaining("Finished fresh work"),
        ]);
        expect(requests.every((request) => request.attempt)).toBe(true);
        expect(new Set(requests.map((request) => request.attempt)).size).toBe(2);
        expect(outcomes[0]).toEqual({ stored: false, rowCount: 0, spent: 1 });
        expect(outcomes[1].spent).toBe(1);
        expect(rows()).toEqual([{ prompt_number: 2, completed: "Fresh work" }]);
        expect(session.lastSummaryStored).toBe(true);
        expect(session.abortReason ?? null).toBeNull();
        expect(session.currentProvider).toBe("openrouter");
        expect(session.consecutiveInvalidOutputs).toBe(0);
        expect(manager.getTotalQueueDepth()).toBe(0);

        const now = Date.now();
        const clock = spyOn(Date, "now").mockReturnValue(now + 3 * 24 * 60 * 60_000);
        cleanup.push(() => clock.mockRestore());
        expect(manager.getResumableSessionIds(true)).toEqual([]);
        expect(requests).toHaveLength(2);
        session.abortController = new AbortController();
        manager.queueSummarize(sid, "New capture after restart", 3);
        await provider.startSession(session, worker);
        expect(requests).toHaveLength(3);
        expect(requests[2].prompt).toContain("New capture after restart");
        expect(new Set(requests.map((request) => request.attempt)).size).toBe(3);
        expect(outcomes[2].spent).toBe(1);
        expect(rows()).toEqual([
          { prompt_number: 2, completed: "Fresh work" },
          { prompt_number: 3, completed: "Work after restart" },
        ]);
        expect(manager.getTotalQueueDepth()).toBe(0);
      } finally {
        for (const release of cleanup.reverse()) release();
      }
    }, 10_000);
  });
});

describe("summary-content-storage-failure.test.ts", () => {
  describe("answered summaries do not buy inference to repair storage", () => {
    for (const failure of ["media", "receipt"] as const) {
      it(`continues fresh work through the real runner after a ${failure} write fails`, async () => {
        const cleanup: Array<() => void> = [];
        try {
          const settings = spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
            ...SettingsDefaultsManager.getAllDefaults(),
            CLAUDE_MEM_OPENROUTER_API_KEY: "fixture-key",
            CLAUDE_MEM_OPENROUTER_API_KEYS: "",
            CLAUDE_MEM_OBSERVER_CONTEXT_WINDOW: "200000",
            CLAUDE_MEM_OBSERVE_BARE_PROMPTS: "false",
            CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED: "false",
            CLAUDE_MEM_TELEGRAM_ENABLED: "false",
          }));
          cleanup.push(() => settings.mockRestore());
          const errors = spyOn(logger, "error").mockImplementation(() => {});
          cleanup.push(() => errors.mockRestore());
          const mode = ModeManager.getInstance() as unknown as {
            activeMode: unknown;
            activeModeId: unknown;
            loadMode(id: string): unknown;
          };
          const prior = [mode.activeMode, mode.activeModeId];
          cleanup.push(() => {
            [mode.activeMode, mode.activeModeId] = prior;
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
          const sid = store.createSDKSession("storage-failure", "fixture-project", "Inspect source");
          const session = manager.initializeSession(sid, "Inspect source", 1);
          cleanup.push(() => {
            session.abortController.abort();
            manager.removeSessionImmediate(sid);
          });
          store.db.run(
            `INSERT INTO media_events (event_key,session_db_id,platform,event_identity,created_at) VALUES ('event',?,'claude','tool',?)`,
            [sid, Date.now()],
          );
          const rawId = store.upsertToolUse({
            toolUseId: "tool",
            contentSessionId: session.contentSessionId,
            project: session.project,
            sessionDbId: sid,
            platformSource: session.platformSource,
            toolName: "Read",
            toolInput: "{}",
            toolResponse: "original source",
          })!;
          store.db.exec(
            failure === "media"
              ? "CREATE TRIGGER fail_media BEFORE UPDATE OF result_state ON media_events BEGIN SELECT RAISE(ABORT, 'private fixture error'); END"
              : "CREATE TRIGGER fail_receipt BEFORE INSERT ON committed_observation_tool_uses BEGIN SELECT RAISE(ABORT, 'private fixture error'); END",
          );
          manager.queueObservation(sid, {
            tool_name: "Read",
            tool_input: {},
            tool_response: "original source",
            prompt_number: 1,
            toolUseId: "tool",
            mediaRefs: [],
            mediaEventKey: "event",
          });
          manager.queueSummarize(sid, "Fresh summary", 2);
          const requests: string[] = [];
          const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
            const body = JSON.parse(String(init?.body));
            requests.push(body.messages.at(-1).content);
            if (requests.length > 2) session.abortController.abort();
            return Response.json({
              choices: [
                {
                  message: {
                    content:
                      requests.length === 1
                        ? "<summary><request>Only a title</request></summary>"
                        : "<summary><completed>Fresh work</completed></summary>",
                  },
                  finish_reason: "stop",
                },
              ],
            });
          });
          cleanup.push(() => fetchSpy.mockRestore());
          const finalizeSession = mock(async () => {});
          const ensureGeneratorRunning = mock(async () => {});
          const spent: number[] = [];
          const provider = new OpenRouterProvider(db, manager);
          const deps = {
            sessionManager: manager,
            sdkAgent: {
              startSession: mock(async () => {
                throw new Error("unexpected fallback");
              }),
            },
            openRouterAgent: provider,
            completionHandler: { finalizeSession },
            ensureGeneratorRunning,
            maybeSelfHealStaleClaudeSpawn: () => false,
            workerService: {
              broadcastProcessingStatus() {
                spent.push(session.paidSendBudget?.spentPaidSends ?? 0);
                if (manager.getTotalQueueDepth() === 0) session.abortController.abort();
              },
            },
          } as unknown as GeneratorRunnerDependencies;
          await startGeneratorWithProvider(session, "openrouter", "observation", null, deps);
          await session.generatorPromise;
          expect(requests).toHaveLength(2);
          expect(requests[1]).toContain("Fresh summary");
          expect(spent).toEqual([1, 1]);
          expect(ensureGeneratorRunning).not.toHaveBeenCalled();
          expect(session.scheduledResumeTimer).toBeUndefined();
          expect(finalizeSession).toHaveBeenCalledTimes(1);
          expect(session.abortReason ?? null).toBeNull();
          expect(manager.getTotalQueueDepth()).toBe(0);
          expect(store.db.query("SELECT completed FROM session_summaries").all()).toEqual([
            { completed: "Fresh work" },
          ]);
          expect(store.getToolUsesByIds([rawId])[0].tool_response).toBe("original source");
          expect(store.hasCommittedToolUse(session.platformSource, session.contentSessionId, "tool")).toBe(
            failure !== "receipt",
          );
          expect(store.db.query("SELECT result_state FROM media_events").get()).toEqual({
            result_state: failure === "media" ? "unprocessed" : "skipped",
          });
          expect(JSON.stringify(errors.mock.calls)).toContain("no inference replay");
          expect(JSON.stringify(errors.mock.calls)).not.toContain("private fixture error");
        } finally {
          for (const release of cleanup.reverse()) release();
        }
      });
    }
  });
});

describe("tier-routing-boundary.test.ts", () => {
  /**
   * #4963: tier routing picks the model when a generator starts, and the
   * generator keeps that model until it ends. A run started on the simple tier
   * must not go on to serve Bash/Edit/Write events that arrive later.
   */

  function makeDbManager(): DatabaseManager {
    return {
      getSessionById: () => ({
        content_session_id: "content-tier",
        project: "proj",
        platform_source: "claude",
        user_prompt: "do the thing",
        memory_session_id: null,
      }),
      getSessionStore: () => ({
        getPromptNumberFromUserPrompts: () => 1,
      }),
      getChromaSync: () => undefined,
    } as unknown as DatabaseManager;
  }

  function queue(sm: SessionManager, sessionDbId: number, toolName: string, toolUseId: string): void {
    sm.queueObservation(sessionDbId, {
      tool_name: toolName,
      tool_input: {},
      tool_response: {},
      prompt_number: 1,
      toolUseId,
    });
  }

  let spies: ReturnType<typeof spyOn>[] = [];

  describe("tier routing holds for the whole generator (#4963)", () => {
    beforeEach(() => {
      spies = [
        spyOn(logger, "info").mockImplementation(() => {}),
        spyOn(logger, "debug").mockImplementation(() => {}),
        spyOn(logger, "warn").mockImplementation(() => {}),
        spyOn(logger, "error").mockImplementation(() => {}),
      ];
    });

    afterEach(() => {
      spies.forEach((s) => s.mockRestore());
    });

    it("marks a run routed to the simple model, and only that run", async () => {
      const sm = new SessionManager(makeDbManager());
      const routes = new SessionRoutes(sm, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
      spies.push(
        spyOn(SettingsDefaultsManager, "loadFromFile").mockReturnValue({
          ...SettingsDefaultsManager.getAllDefaults(),
          CLAUDE_MEM_TIER_ROUTING_ENABLED: "true",
          CLAUDE_MEM_MODEL: "claude-sonnet-4-6",
          CLAUDE_MEM_TIER_SIMPLE_MODEL: "haiku",
        }),
      );

      const simple = sm.initializeSession(51, "do the thing", 1);
      queue(sm, 51, "Read", "tu-51-a");
      await (routes as any).applyTierRouting(simple);
      expect(simple.modelOverride).toBe("haiku");
      expect(simple.simpleTierRun).toBe(true);

      const mixed = sm.initializeSession(52, "do the thing", 1);
      queue(sm, 52, "Read", "tu-52-a");
      queue(sm, 52, "Bash", "tu-52-b");
      mixed.simpleTierRun = true;
      await (routes as any).applyTierRouting(mixed);
      expect(mixed.modelOverride).toBeUndefined();
      expect(mixed.simpleTierRun).toBe(false);
    });

    it("ends a simple-tier run before it hands out a Bash event, keeping the queue", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(53, "do the thing", 1);
      session.currentProvider = "claude";
      session.simpleTierRun = true;
      queue(sm, 53, "Read", "tu-53-a");
      queue(sm, 53, "Bash", "tu-53-b");

      const iterator = sm.getMessageIterator(53);
      const first = await iterator.next();
      expect(first.value?.toolUseId).toBe("tu-53-a");
      await sm.confirmClaimedMessages(53);

      const second = await iterator.next();
      expect(second.done).toBe(true);
      expect(session.abortReason).toBe("provider_switch:boundary");
      expect(sm.getMessageBuffer().getPendingCount(53)).toBe(1);
    });

    it("keeps a simple-tier run going while only simple tools arrive", async () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(54, "do the thing", 1);
      session.currentProvider = "claude";
      session.simpleTierRun = true;
      queue(sm, 54, "Read", "tu-54-a");
      queue(sm, 54, "Grep", "tu-54-b");

      const iterator = sm.getMessageIterator(54);
      await iterator.next();
      await sm.confirmClaimedMessages(54);
      const second = await iterator.next();
      expect(second.done).toBe(false);
      expect(second.value?.toolUseId).toBe("tu-54-b");
      session.abortController.abort();
      await iterator.return?.(undefined);
    });

    it("does not batch a Bash event into a simple-tier request", () => {
      const sm = new SessionManager(makeDbManager());
      const session = sm.initializeSession(55, "do the thing", 1);
      session.currentProvider = "claude";
      session.simpleTierRun = true;
      queue(sm, 55, "Bash", "tu-55-a");

      expect(sm.claimNextObservation(55, () => true)).toBeNull();
      session.simpleTierRun = false;
      expect(sm.claimNextObservation(55, () => true)?.toolUseId).toBe("tu-55-a");
    });

    it("does not end the run in default settings, where the simple tier is the main model", async () => {
      // Defaults: CLAUDE_MEM_MODEL is a Haiku id and CLAUDE_MEM_TIER_SIMPLE_MODEL is
      // 'haiku'. Restarting the generator would only resend the prompt to the same model.
      const sm = new SessionManager(makeDbManager());
      const routes = new SessionRoutes(sm, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
      spies.push(
        spyOn(SettingsDefaultsManager, "loadFromFile").mockReturnValue(SettingsDefaultsManager.getAllDefaults()),
      );

      const session = sm.initializeSession(56, "do the thing", 1);
      session.currentProvider = "claude";
      queue(sm, 56, "Read", "tu-56-a");
      await (routes as any).applyTierRouting(session);
      expect(session.simpleTierRun).toBe(false);

      queue(sm, 56, "Bash", "tu-56-b");
      const iterator = sm.getMessageIterator(56);
      expect((await iterator.next()).value?.toolUseId).toBe("tu-56-a");
      await sm.confirmClaimedMessages(56);
      const second = await iterator.next();
      expect(second.done).toBe(false);
      expect(second.value?.toolUseId).toBe("tu-56-b");
      expect(session.abortReason).toBeUndefined();
      session.abortController.abort();
      await iterator.return?.(undefined);
    });

    it("ends a simple-tier run at a summarize, and the next run picks the summary tier", async () => {
      const sm = new SessionManager(makeDbManager());
      const routes = new SessionRoutes(sm, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
      const settings = {
        ...SettingsDefaultsManager.getAllDefaults(),
        CLAUDE_MEM_TIER_ROUTING_ENABLED: "true",
        CLAUDE_MEM_MODEL: "claude-sonnet-4-6",
        CLAUDE_MEM_TIER_SIMPLE_MODEL: "haiku",
        CLAUDE_MEM_TIER_SUMMARY_MODEL: "opus",
      };
      const loadSettings = spyOn(SettingsDefaultsManager, "loadFromFile").mockReturnValue(settings);
      spies.push(loadSettings);

      const session = sm.initializeSession(57, "do the thing", 1);
      session.currentProvider = "claude";
      queue(sm, 57, "Read", "tu-57-a");
      await (routes as any).applyTierRouting(session);
      expect(session.modelOverride).toBe("haiku");
      expect(session.simpleTierRun).toBe(true);

      sm.queueSummarize(57, "done", 1);
      const iterator = sm.getMessageIterator(57);
      expect((await iterator.next()).value?.toolUseId).toBe("tu-57-a");
      await sm.confirmClaimedMessages(57);
      expect((await iterator.next()).done).toBe(true);
      expect(session.abortReason).toBe("provider_switch:boundary");
      expect(sm.getMessageBuffer().getPendingCount(57)).toBe(1);

      await (routes as any).applyTierRouting(session);
      expect(session.modelOverride).toBe("opus");
      expect(session.simpleTierRun).toBe(false);

      // With no summary model configured, the summary runs on CLAUDE_MEM_MODEL.
      loadSettings.mockReturnValue({
        ...settings,
        CLAUDE_MEM_TIER_SUMMARY_MODEL: "",
      });
      await (routes as any).applyTierRouting(session);
      expect(session.modelOverride).toBeUndefined();
      expect(session.simpleTierRun).toBe(false);
    });
  });
});

describe("timeline-input-validation.test.ts", () => {
  const fixture = String.raw`
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { SessionSearch } from './src/services/sqlite/SessionSearch.ts';
  import { SearchManager } from './src/services/worker/SearchManager.ts';
  import { FormattingService } from './src/services/worker/FormattingService.ts';
  import { TimelineService } from './src/services/worker/TimelineService.ts';
  import { ModeManager } from './src/services/domain/ModeManager.ts';
  ModeManager.getInstance().loadMode('code');
  const store = new SessionStore(':memory:');
  const sid = store.createSDKSession('host', 'timeline-input', 'ask');
  store.ensureMemorySessionIdRegistered(sid, 'memory');
  const epoch = Date.UTC(2024, 0, 1);
  const obs = store.storeObservation('memory', 'timeline-input', {
    type: 'discovery', title: 'Native timeline anchor', subtitle: null, narrative: 'timeline', facts: [], concepts: [], files_read: [], files_modified: []
  }, 1, 0, epoch);
  const summary = store.storeSummary('memory', 'timeline-input', { request: 'Native summary anchor', investigated: '', learned: '', completed: '', next_steps: '', notes: null }, 1, 0, epoch);
  const manager = new SearchManager(new SessionSearch(store.db), store, null, new FormattingService(), new TimelineService());
  const invalidAnchors = ['S1junk', '#S1.5', 'S1e0', 'S1/2', 'S9007199254740993', 1.5, Infinity, '9007199254740993'];
  const invalidDepths = [-1, 1.5, 'wat', 'Infinity', NaN, Infinity, true, ''];
  const errors = [];
  try {
    for (const anchor of invalidAnchors) {
      try { errors.push({ kind: 'anchor', input: String(anchor), result: await manager.timeline({ anchor, depth_before: 0, depth_after: 0 }) }); }
      catch (e) { errors.push({ kind: 'anchor', input: String(anchor), thrown: String(e) }); }
    }
    for (const depth of invalidDepths) {
      for (const key of ['depth_before', 'depth_after']) {
        try { errors.push({ kind: 'depth', input: String(depth), result: await manager.timeline({ anchor: obs.id, depth_before: 0, depth_after: 0, [key]: depth }) }); }
        catch (e) { errors.push({ kind: 'depth', input: String(depth), thrown: String(e) }); }
      }
    }
    const valid = [];
    for (const anchor of [obs.id, String(obs.id), '  ' + obs.id + '  ', 'S00' + summary.id, '#S0' + summary.id, new Date(epoch).toISOString()]) {
      valid.push(await manager.timeline({ anchor, depth_before: '0', depth_after: 0 }));
    }
    // A safe integer is still unbounded: depth is the one dimension with no
    // ceiling, and each unit is a row fetched and rendered.
    const oversized = [];
    for (const depth of [51, 100000, '9007199254740991']) {
      for (const key of ['depth_before', 'depth_after']) {
        try { oversized.push({ input: String(depth), result: await manager.timeline({ anchor: obs.id, depth_before: 0, depth_after: 0, [key]: depth }) }); }
        catch (e) { oversized.push({ input: String(depth), thrown: String(e) }); }
      }
    }
    const atCeiling = await manager.timeline({ anchor: obs.id, depth_before: 50, depth_after: 50 });
    console.log(JSON.stringify({ errors, valid, oversized, atCeiling }));
  } finally { store.close(); }
`;

  describe("timeline input validation at the SQL boundary", () => {
    it("rejects malformed anchors and depths without selecting a different row or throwing SQL errors", () => {
      const dir = mkdtempSync(join(tmpdir(), "timeline-validation-"));
      try {
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../.."),
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: join(dir, "data"),
            CLAUDE_CONFIG_DIR: join(dir, "config"),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
        const result = JSON.parse(new TextDecoder().decode(run.stdout).trim().split("\n").at(-1)!);
        for (const entry of result.errors) {
          expect(entry.thrown, entry.kind + ": " + entry.input).toBeUndefined();
          expect(entry.result.isError, entry.kind + ": " + entry.input).toBe(true);
          expect(entry.result.content[0].text, entry.kind + ": " + entry.input).toContain("Invalid");
        }
        for (const entry of result.valid) {
          expect(entry.isError).not.toBe(true);
          expect(entry.content[0].text).toContain("Native timeline anchor");
        }
        // Depth magnitude is bounded too: a valid safe integer is not a licence
        // to walk the whole project history in one request.
        for (const entry of result.oversized) {
          expect(entry.thrown, "oversized depth: " + entry.input).toBeUndefined();
          expect(entry.result.isError, "oversized depth: " + entry.input).toBe(true);
          expect(entry.result.content[0].text, "oversized depth: " + entry.input).toContain("at most 50");
        }
        expect(result.atCeiling.isError).not.toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("timeline-mixed-records.test.ts", () => {
  const PROJECT = "mixed-timeline";

  const EPOCH = Date.UTC(2026, 10, 1);

  describe("timeline context outside observation history", () => {
    let store: SessionStore;
    let manager: SearchManager;
    let sequence: number;

    function session(project = PROJECT, platform = "claude") {
      const content = `content-${++sequence}`;
      const memory = `memory-${sequence}`;
      const id = store.createSDKSession(content, project, "Initial request", undefined, platform);
      store.ensureMemorySessionIdRegistered(id, memory);
      return { content, memory, id, project };
    }

    function prompt(owner: ReturnType<typeof session>, label: string, offset: number) {
      return store.saveUserPrompt(owner.content, ++sequence, label, owner.id, undefined, undefined, EPOCH + offset);
    }

    function summary(owner: ReturnType<typeof session>, label: string, offset: number) {
      return store.storeSummary(
        owner.memory,
        owner.project,
        {
          request: label,
          investigated: "",
          learned: "",
          completed: "",
          next_steps: "",
          notes: null,
        },
        1,
        0,
        EPOCH + offset,
      ).id;
    }

    async function timeline(anchor: string | number, extra: Record<string, unknown> = {}) {
      const result = await manager.timeline({
        anchor,
        project: PROJECT,
        depth_before: 1,
        depth_after: 1,
        ...extra,
      });
      expect(result.isError).not.toBe(true);
      return result.content[0].text as string;
    }

    beforeEach(() => {
      ModeManager.getInstance().loadMode("code");
      store = new SessionStore(":memory:");
      manager = new SearchManager(
        new SessionSearch(store.db),
        store,
        null,
        new FormattingService(),
        new TimelineService(),
      );
      sequence = 0;
    });

    afterEach(() => store.close());

    it("includes nearby prompts and summaries around a summary when no observations exist", async () => {
      const owner = session();
      prompt(owner, "FarEarlierPrompt", 1000);
      prompt(owner, "NearestEarlierPrompt", 2000);
      const anchor = summary(owner, "AnchorSummary", 3000);
      summary(owner, "NearestLaterSummary", 4000);
      prompt(owner, "FarLaterPrompt", 5000);
      const body = await timeline(`S${anchor}`);
      expect(body).toContain("NearestEarlierPrompt");
      expect(body).toContain("AnchorSummary");
      expect(body).toContain("NearestLaterSummary");
      expect(body).not.toContain("FarEarlierPrompt");
      expect(body).not.toContain("FarLaterPrompt");
      expect(body).toContain("**Items:** 3");
    });

    it("returns the requested neighbors around a timestamp in prompt-only history", async () => {
      const owner = session();
      for (const offset of [1000, 2000, 4000, 5000]) prompt(owner, `PromptAt${offset}`, offset);
      const body = await timeline(new Date(EPOCH + 3000).toISOString());
      expect(body).toContain("PromptAt2000");
      expect(body).toContain("PromptAt4000");
      expect(body).not.toContain("PromptAt1000");
      expect(body).not.toContain("PromptAt5000");
      expect(body).toContain("**Items:** 2");
    });

    it("includes records before the first and after the last observation", async () => {
      const owner = session();
      prompt(owner, "PromptBeforeObservation", 2000);
      const anchor = store.storeObservation(
        owner.memory,
        owner.project,
        {
          type: "discovery",
          title: "OnlyObservation",
          subtitle: null,
          narrative: null,
          facts: [],
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
        0,
        EPOCH + 3000,
      ).id;
      summary(owner, "SummaryAfterObservation", 4000);
      const body = await timeline(anchor);
      expect(body).toContain("PromptBeforeObservation");
      expect(body).toContain("OnlyObservation");
      expect(body).toContain("SummaryAfterObservation");
      expect(body).toContain("**Items:** 3");
    });

    it("applies project and platform scope to non-observation boundaries", async () => {
      const owner = session(PROJECT, "codex");
      prompt(owner, "ScopedEarlierPrompt", 1000);
      summary(owner, "ScopedLaterSummary", 5000);
      const otherProject = session("unrelated-project", "codex");
      prompt(otherProject, "ForeignProjectPrompt", 2000);
      summary(otherProject, "ForeignProjectSummary", 4000);
      const otherPlatform = session(PROJECT, "claude");
      prompt(otherPlatform, "ForeignPlatformPrompt", 2500);
      summary(otherPlatform, "ForeignPlatformSummary", 3500);
      const body = await timeline(new Date(EPOCH + 3000).toISOString(), {
        platformSource: "codex",
      });
      expect(body).toContain("ScopedEarlierPrompt");
      expect(body).toContain("ScopedLaterSummary");
      expect(body).not.toContain("Foreign");
      expect(body).toContain("**Items:** 2");
    });

    it("keeps the exact-epoch group with zero depth", async () => {
      const owner = session();
      prompt(owner, "EarlierPrompt", 2000);
      const anchor = summary(owner, "TiedSummary", 3000);
      prompt(owner, "TiedPrompt", 3000);
      summary(owner, "LaterSummary", 4000);
      const body = await timeline(`S${anchor}`, {
        depth_before: 0,
        depth_after: 0,
      });
      expect(body).toContain("TiedSummary");
      expect(body).toContain("TiedPrompt");
      expect(body).not.toContain("EarlierPrompt");
      expect(body).not.toContain("LaterSummary");
      expect(body).toContain("**Items:** 2");
    });
  });
});

describe("timeline-project-scope.test.ts", () => {
  const project = "repo/current-worktree";

  const parent = "repo";

  const source = "repo/merged-worktree";

  const epoch = Date.UTC(2026, 9, 20);

  const text = (result: { content: Array<{ text?: string }> }) =>
    result.content.map((item) => item.text ?? "").join("\n");

  const ids = (body: string) => [...body.matchAll(/^\|\s*#(\d+)\s*\|/gm)].map((match) => Number(match[1]));

  describe("Smart search project scope across index, timeline, and selected details", () => {
    let store: SessionStore;
    let manager: SearchManager;
    let server: Server;
    let base: string;
    let sequence: number;
    let anchor: number;
    let parentAnchor: number;
    let summary: number;
    let foreign: number;
    let partialAdopted: number;
    let partialUnmerged: number;
    let otherPlatform: number;

    function seed(key: string, title: string, merge?: string, platform = "claude") {
      const session = `scope-session-${++sequence}`;
      const sid = store.createSDKSession(session, key, "scope fixture");
      store.ensureMemorySessionIdRegistered(sid, session);
      store.db.prepare("UPDATE sdk_sessions SET platform_source = ? WHERE id = ?").run(platform, sid);
      const observation = store.storeObservation(
        session,
        key,
        {
          type: "discovery",
          title,
          subtitle: null,
          narrative: `${title} selected details`,
          facts: [],
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
        0,
        epoch,
      );
      if (merge)
        store.db.prepare("UPDATE observations SET merged_into_project = ? WHERE id = ?").run(merge, observation.id);
      return { id: observation.id, session, sid };
    }

    beforeEach(async () => {
      ModeManager.getInstance().loadMode("code");
      store = new SessionStore(":memory:");
      sequence = 0;
      seed(project, "Current worktree");
      parentAnchor = seed(parent, "Parent memory").id;
      const merged = seed(source, "Needle merged decision", parent);
      anchor = merged.id;
      const mergedPrompt = store.saveUserPrompt(merged.session, 1, "Allowed merged prompt", merged.sid);
      store.db.prepare("UPDATE user_prompts SET created_at_epoch = ? WHERE id = ?").run(epoch, mergedPrompt);
      summary = store.storeSummary(
        merged.session,
        source,
        {
          request: "Merged session decision",
          investigated: "",
          learned: "",
          completed: "",
          next_steps: "",
          notes: null,
        },
        1,
        0,
        epoch,
      ).id;
      store.db.prepare("UPDATE session_summaries SET merged_into_project = ? WHERE id = ?").run(parent, summary);
      partialAdopted = seed("partial-history", "Adopted partial memory", parent).id;
      const partial = seed("partial-history", "Unadopted private memory");
      partialUnmerged = partial.id;
      const partialPrompt = store.saveUserPrompt(partial.session, 1, "Unadopted private prompt", partial.sid);
      store.db.prepare("UPDATE user_prompts SET created_at_epoch = ? WHERE id = ?").run(epoch, partialPrompt);
      const unrelated = seed("unrelated", "Unrelated private memory");
      foreign = unrelated.id;
      const foreignPrompt = store.saveUserPrompt(unrelated.session, 1, "Unrelated private prompt", unrelated.sid);
      store.db.prepare("UPDATE user_prompts SET created_at_epoch = ? WHERE id = ?").run(epoch, foreignPrompt);
      store.storeSummary(
        unrelated.session,
        "unrelated",
        {
          request: "Unrelated private summary",
          investigated: "",
          learned: "",
          completed: "",
          next_steps: "",
          notes: null,
        },
        1,
        0,
        epoch,
      );
      otherPlatform = seed(parent, "Different platform memory", undefined, "codex").id;
      manager = new SearchManager(
        new SessionSearch(store.db),
        store,
        null,
        new FormattingService(),
        new TimelineService(),
      );
      const app = express();
      app.use(express.json());
      new SearchRoutes(manager).setupRoutes(app);
      new DataRoutes(
        {} as never,
        { getSessionStore: () => store } as never,
        {} as never,
        {} as never,
        {} as never,
        Date.now(),
      ).setupRoutes(app);
      server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterEach(async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      store.close();
    });

    it("keeps the checkout alias list through HTTP index → anchored context → selected details", async () => {
      const scoped = withCheckoutProjects({ project }, { primary: project, allProjects: [project, parent] });
      const query = new URLSearchParams({
        ...scoped,
        query: "Needle",
        type: "observations",
        limit: "20",
      } as Record<string, string>);
      const index = await (await fetch(`${base}/api/search?${query}`)).json();
      expect(ids(text(index))).toContain(anchor);
      const context = await (
        await fetch(
          `${base}/api/timeline?${new URLSearchParams({ ...scoped, anchor: String(anchor), depth_before: "10", depth_after: "10" } as Record<string, string>)}`,
        )
      ).json();
      expect(context.isError).not.toBe(true);
      expect(ids(text(context))).toContain(anchor);
      const selected = await (
        await fetch(`${base}/api/observations/batch`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...scoped,
            ids: [anchor, foreign, partialUnmerged],
          }),
        })
      ).json();
      expect(selected.map((row: { id: number }) => row.id)).toEqual([anchor]);
    });

    it("applies the same scope to session, timestamp, and query timelines", async () => {
      for (const request of [
        { anchor: `S${summary}` },
        { anchor: new Date(epoch).toISOString() },
        { query: "Needle" },
      ]) {
        const result = await manager.timeline({
          ...request,
          project,
          projects: [project, parent],
          depth_before: 10,
          depth_after: 10,
        });
        expect(result.isError).not.toBe(true);
        expect(ids(text(result))).toContain(anchor);
        expect(ids(text(result))).toContain(partialAdopted);
        expect(ids(text(result))).not.toContain(foreign);
        expect(ids(text(result))).not.toContain(partialUnmerged);
        expect(text(result)).toContain("Allowed merged prompt");
        expect(text(result)).not.toContain("Unadopted private prompt");
      }
    });

    it.each(["observation", "query", "session"] as const)(
      "defaults an unscoped %s timeline to the anchor project over HTTP",
      async (kind) => {
        const params = new URLSearchParams({
          depth_before: "20",
          depth_after: "20",
        });
        if (kind === "query") params.set("query", "Needle");
        else params.set("anchor", kind === "session" ? `S${summary}` : String(anchor));
        const response = await fetch(`${base}/api/timeline?${params}`);
        expect(response.status).toBe(200);
        const result = await response.json();
        expect(result.isError).not.toBe(true);
        const body = text(result);
        expect(body).not.toContain("Unrelated private prompt");
        expect(ids(body)).toEqual([anchor]);
        expect(body).toContain("Allowed merged prompt");
        expect(body).toContain("Merged session decision");
        expect(body).not.toContain("Unrelated private memory");
        expect(body).not.toContain("Unrelated private summary");
        expect(body).not.toContain("Unadopted private prompt");
      },
    );

    it("expands the inferred project aliases while preserving partial-adoption and platform filters", async () => {
      const result = await manager.timeline({
        anchor: parentAnchor,
        platformSource: "claude",
        depth_before: 20,
        depth_after: 20,
      });
      expect(result.isError).not.toBe(true);
      const body = text(result);
      expect(ids(body)).toEqual([parentAnchor, anchor, partialAdopted]);
      expect(body).toContain("Allowed merged prompt");
      expect(body).not.toContain("Unadopted private prompt");
      expect(body).not.toContain("Unrelated private prompt");
      expect(ids(body)).not.toContain(otherPlatform);
    });

    it("preserves an explicit multi-project timeline", async () => {
      const result = await manager.timeline({
        anchor,
        projects: [parent, "unrelated"],
        depth_before: 20,
        depth_after: 20,
      });
      expect(result.isError).not.toBe(true);
      expect(ids(text(result))).toContain(anchor);
      expect(ids(text(result))).toContain(foreign);
      expect(text(result)).toContain("Unrelated private prompt");
      expect(ids(text(result))).not.toContain(partialUnmerged);
    });

    it("keeps a timestamp-only timeline unscoped when no record identifies a project", async () => {
      const result = await manager.timeline({
        anchor: new Date(epoch).toISOString(),
        depth_before: 20,
        depth_after: 20,
      });
      expect(result.isError).not.toBe(true);
      expect(ids(text(result))).toContain(anchor);
      expect(ids(text(result))).toContain(foreign);
      expect(text(result)).toContain("Unrelated private prompt");
    });

    it("uses a semantic query anchor project to scope the surrounding timeline", async () => {
      const localSearch = new SessionSearch(store.db);
      localSearch.searchObservations = () => {
        throw new Error("Semantic anchor should not need keyword fallback");
      };
      const semantic = new SearchManager(
        localSearch,
        store,
        {
          queryChroma: async () => ({
            ids: [anchor],
            metadatas: [{ doc_type: "observation", created_at_epoch: epoch }],
          }),
        } as never,
        new FormattingService(),
        new TimelineService(),
        0,
      );
      const result = await semantic.timeline({
        query: "Needle",
        depth_before: 20,
        depth_after: 20,
      });
      expect(result.isError).not.toBe(true);
      expect(ids(text(result))).toEqual([anchor]);
      expect(text(result)).not.toContain("Unrelated private prompt");
      expect(text(result)).not.toContain("Unrelated private summary");
    });

    it("keeps platform filters and rejects unrelated or unadopted anchors", async () => {
      const scope = {
        project,
        projects: `${project},${parent}`,
        platformSource: "claude",
        depth_before: 10,
        depth_after: 10,
      };
      const result = await manager.timeline({ ...scope, anchor });
      expect(result.isError).not.toBe(true);
      expect(ids(text(result))).toContain(anchor);
      expect(ids(text(result))).not.toContain(otherPlatform);
      expect(ids(text(result))).not.toContain(partialUnmerged);
      for (const id of [foreign, partialUnmerged, otherPlatform]) {
        expect((await manager.timeline({ ...scope, anchor: id })).isError).toBe(true);
      }
    });

    it("hydrates semantic query anchors with the same project aliases before reading context", async () => {
      const localSearch = new SessionSearch(store.db);
      localSearch.searchObservations = () => {
        throw new Error("Semantic anchor should not need keyword fallback");
      };
      const semantic = new SearchManager(
        localSearch,
        store,
        {
          queryChroma: async () => ({
            ids: [foreign, anchor],
            metadatas: [
              { doc_type: "observation", created_at_epoch: epoch },
              { doc_type: "observation", created_at_epoch: epoch },
            ],
          }),
        } as never,
        new FormattingService(),
        new TimelineService(),
        0,
      );
      const result = await semantic.timeline({
        query: "Needle",
        project,
        projects: [project, parent],
        depth_before: 10,
        depth_after: 10,
      });
      expect(result.isError).not.toBe(true);
      expect(ids(text(result))).toContain(anchor);
      expect(ids(text(result))).not.toContain(foreign);
    });
  });
});

describe("tree-sitter-cli-provisioning.test.ts", () => {
  // Claude Code's marketplace install leaves node_modules/tree-sitter-cli with

  // its install.js but no executable (lifecycle scripts off), and the Setup hook

  // never fires on install or update. The worker provisions its own plugin root.

  describe("worker tree-sitter CLI provisioning", () => {
    const TREE_SITTER_BINARY_NAME = process.platform === "win32" ? "tree-sitter.exe" : "tree-sitter";
    const REPO_TREE_SITTER_BINARY = join(
      import.meta.dir,
      "..",
      "..",
      "node_modules",
      "tree-sitter-cli",
      TREE_SITTER_BINARY_NAME,
    );
    const hasRepoBinary = existsSync(REPO_TREE_SITTER_BINARY);
    // The fake download is the repo's own tree-sitter build, so pin its digest.
    const pinRepoBinary = () => createHash("sha256").update(readFileSync(REPO_TREE_SITTER_BINARY)).digest("hex");
    let pluginRoot: string;

    beforeEach(() => {
      pluginRoot = mkdtempSync(join(tmpdir(), "worker-tree-sitter-"));
    });

    afterEach(() => {
      rmSync(pluginRoot, { recursive: true, force: true });
    });

    /** The package as Claude Code's marketplace install leaves it: install.js, no executable. */
    function writeMarketplaceCliPackage(installScript: string): string {
      const cliDir = join(pluginRoot, "node_modules", "tree-sitter-cli");
      mkdirSync(cliDir, { recursive: true });
      writeFileSync(join(cliDir, "package.json"), JSON.stringify({ name: "tree-sitter-cli", version: "0.26.9" }));
      writeFileSync(join(cliDir, "install.js"), installScript);
      return cliDir;
    }

    // Like the real install.js: writes the executable into its working directory.
    const downloadingInstallScript = [
      `const fs = require('fs');`,
      `const target = require('path').join(process.cwd(), ${JSON.stringify(TREE_SITTER_BINARY_NAME)});`,
      `fs.copyFileSync(${JSON.stringify(REPO_TREE_SITTER_BINARY)}, target);`,
      process.platform === "win32" ? "" : "fs.chmodSync(target, 0o755);",
    ].join("\n");

    it.skipIf(!hasRepoBinary)("downloads the executable a marketplace install left out", async () => {
      writeMarketplaceCliPackage(downloadingInstallScript);

      expect(await provisionTreeSitterCliForPluginRoot(pluginRoot, pinRepoBinary)).toBe("provisioned");
      expect(existsSync(treeSitterCliBinaryPath(pluginRoot))).toBe(true);
    });

    it.skipIf(!hasRepoBinary)("leaves a working executable alone", async () => {
      const cliDir = writeMarketplaceCliPackage("throw new Error('install.js must not run');");
      copyFileSync(REPO_TREE_SITTER_BINARY, join(cliDir, TREE_SITTER_BINARY_NAME));
      if (process.platform !== "win32") chmodSync(join(cliDir, TREE_SITTER_BINARY_NAME), 0o755);

      expect(await provisionTreeSitterCliForPluginRoot(pluginRoot, pinRepoBinary)).toBe("already-usable");
    });

    it("has nothing to provision without the tree-sitter-cli package", async () => {
      expect(await provisionTreeSitterCliForPluginRoot(pluginRoot)).toBe("no-package");
    });

    it("rejects when the download fails, so the worker logs it and the next start retries", async () => {
      writeMarketplaceCliPackage("console.error('release asset unavailable'); process.exitCode = 1;");

      const directDownloadUnavailable = async (): Promise<Buffer> => {
        throw new Error("release asset unavailable");
      };

      await expect(
        provisionTreeSitterCliForPluginRoot(pluginRoot, () => "0".repeat(64), undefined, directDownloadUnavailable),
      ).rejects.toMatchObject({ code: 1 });
      expect(existsSync(treeSitterCliBinaryPath(pluginRoot))).toBe(false);
    });

    // install.js fails on some networks where a plain fetch of the same asset
    // succeeds; without the direct download every worker start failed the same way.
    it.skipIf(!hasRepoBinary)("provisions from the direct download when install.js fails", async () => {
      writeMarketplaceCliPackage("console.error('Error: socket hang up'); process.exitCode = 1;");
      const downloads: string[] = [];
      const directDownload = async (url: string): Promise<Buffer> => {
        downloads.push(url);
        return gzipSync(readFileSync(REPO_TREE_SITTER_BINARY));
      };

      expect(await provisionTreeSitterCliForPluginRoot(pluginRoot, pinRepoBinary, undefined, directDownload)).toBe(
        "provisioned",
      );
      expect(downloads).toHaveLength(1);
      expect(await isTreeSitterCliBinaryUsable(pluginRoot)).toBe(true);
      // The next worker start finds a working CLI and downloads nothing.
      expect(await provisionTreeSitterCliForPluginRoot(pluginRoot, pinRepoBinary, undefined, directDownload)).toBe(
        "already-usable",
      );
      expect(downloads).toHaveLength(1);
    });

    it.skipIf(!hasRepoBinary)("re-downloads when the existing executable is corrupt (SHA mismatch)", async () => {
      const cliDir = writeMarketplaceCliPackage(downloadingInstallScript);
      // Garbage bytes: intact check fails on the SHA, so the download path runs.
      writeFileSync(join(cliDir, TREE_SITTER_BINARY_NAME), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x99]));

      expect(await provisionTreeSitterCliForPluginRoot(pluginRoot, pinRepoBinary)).toBe("provisioned");
      expect(await isTreeSitterCliBinaryUsable(pluginRoot)).toBe(true);
    });

    // #6404: a replaced executable that answers --version is not trusted; it is
    // hashed first, and a mismatch must never execute it.
    it.skipIf(process.platform === "win32")(
      "does not run an existing executable whose SHA-256 is not the pinned one",
      async () => {
        const ranMarker = join(pluginRoot, "existing-executable-ran");
        const replacement = "#!/bin/sh\necho 'tree-sitter 0.26.9'\n";
        const cliDir = writeMarketplaceCliPackage(
          [
            `const fs = require('fs');`,
            `const target = require('path').join(process.cwd(), ${JSON.stringify(TREE_SITTER_BINARY_NAME)});`,
            `fs.writeFileSync(target, ${JSON.stringify(replacement)});`,
            `fs.chmodSync(target, 0o755);`,
          ].join("\n"),
        );
        const binaryPath = join(cliDir, TREE_SITTER_BINARY_NAME);
        writeFileSync(binaryPath, `#!/bin/sh\ntouch '${ranMarker}'\necho 'tree-sitter 0.26.9'\n`);
        chmodSync(binaryPath, 0o755);

        const outcome = await provisionTreeSitterCliForPluginRoot(pluginRoot, () =>
          createHash("sha256").update(replacement).digest("hex"),
        );
        expect(existsSync(ranMarker)).toBe(false);
        expect(outcome).toBe("provisioned");
        expect(readFileSync(binaryPath, "utf-8")).toBe(replacement);
      },
    );

    it.skipIf(process.platform === "win32")("leaves a matching, runnable executable alone", async () => {
      const ranMarker = join(pluginRoot, "pinned-executable-ran");
      const pinned = `#!/bin/sh\ntouch '${ranMarker}'\necho 'tree-sitter 0.26.9'\n`;
      const cliDir = writeMarketplaceCliPackage("throw new Error('install.js must not run');");
      const binaryPath = join(cliDir, TREE_SITTER_BINARY_NAME);
      writeFileSync(binaryPath, pinned);
      chmodSync(binaryPath, 0o755);

      expect(
        await provisionTreeSitterCliForPluginRoot(pluginRoot, () => createHash("sha256").update(pinned).digest("hex")),
      ).toBe("already-usable");
      expect(existsSync(ranMarker)).toBe(true);
    });

    // #4758: the executable is intact (matches the pinned SHA-256) but the OS
    // cannot run it (e.g. linked against a newer glibc). Downloading the same
    // release asset again cannot help, so provisioning fails fast with the real
    // reason instead of burning a download on every worker start.
    it.skipIf(!hasRepoBinary)(
      "fails fast with the reason when the intact executable cannot run (no re-download)",
      async () => {
        const cliDir = writeMarketplaceCliPackage("throw new Error('install.js must not run');");
        const intactButBroken = readFileSync(REPO_TREE_SITTER_BINARY).subarray(0, 1024);
        const binaryPath = join(cliDir, TREE_SITTER_BINARY_NAME);
        writeFileSync(binaryPath, intactButBroken);
        if (process.platform !== "win32") chmodSync(binaryPath, 0o755);
        const pinTruncated = () => createHash("sha256").update(intactButBroken).digest("hex");

        await expect(provisionTreeSitterCliForPluginRoot(pluginRoot, pinTruncated)).rejects.toThrow(
          /is intact \(SHA-256 matches the pinned value\) but cannot run on this system/,
        );
        // The binary is untouched: no download was attempted.
        expect(readFileSync(binaryPath).equals(intactButBroken)).toBe(true);
      },
    );

    // Greptile P1 on #4777: a copied/restored binary can lose its executable bit
    // while keeping a matching SHA-256. That is repairable (the download restores
    // 755), so it must fall through to the download, not fail fast. POSIX-only:
    // Windows has no exec bit to lose.
    it.skipIf(process.platform === "win32" || !hasRepoBinary)(
      "re-downloads when the intact executable merely lost its executable bit",
      async () => {
        const cliDir = writeMarketplaceCliPackage(downloadingInstallScript);
        const binaryPath = join(cliDir, TREE_SITTER_BINARY_NAME);
        copyFileSync(REPO_TREE_SITTER_BINARY, binaryPath);
        chmodSync(binaryPath, 0o644);
        const pinIntact = () => createHash("sha256").update(readFileSync(binaryPath)).digest("hex");

        expect(await provisionTreeSitterCliForPluginRoot(pluginRoot, pinIntact)).toBe("provisioned");
        expect(await isTreeSitterCliBinaryUsable(pluginRoot)).toBe(true);
      },
    );

    it.skipIf(process.platform === "win32")("reuses the pinned glibc fallback on an offline restart", async () => {
      const cliDir = writeMarketplaceCliPackage("throw new Error('install.js must not run');");
      const executable = Buffer.from('#!/bin/sh\necho "tree-sitter 0.26.9 (conda-forge)"\n');
      writeFileSync(join(cliDir, TREE_SITTER_BINARY_NAME), executable, {
        mode: 0o755,
      });
      const offline = async () => {
        throw new Error("network unavailable");
      };
      const fallback: GlibcCompatibleFallback = {
        buildFor: (version) =>
          version === "0.26.9"
            ? {
                url: "https://conda.example.invalid/tree-sitter-cli.conda",
                archiveSha256: "0".repeat(64),
                executableSha256: createHash("sha256").update(executable).digest("hex"),
              }
            : undefined,
        download: offline,
      };

      await expect(
        provisionTreeSitterCliForPluginRoot(pluginRoot, () => "1".repeat(64), fallback, offline),
      ).resolves.toBe("already-usable");
    });

    // #4758: the release asset links against GLIBC_2.39, so Ubuntu 22.04,
    // Debian 12 and RHEL 9 refuse it. Provisioning then installs the conda-forge
    // build of the same version, pinned by digest. Linux-only: the fallback is
    // only for glibc refusals, and the fakes are shell scripts.
    describe.skipIf(process.platform !== "linux")("glibc-compatible fallback", () => {
      const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
      // What the OS prints when the release asset needs a newer glibc.
      const refusedForGlibc = Buffer.from(
        '#!/bin/sh\necho "tree-sitter: /lib/x86_64-linux-gnu/libc.so.6: version \\`GLIBC_2.39\' not found (required by tree-sitter)" >&2\nexit 1\n',
      );
      const glibcCompatible = Buffer.from('#!/bin/sh\necho "tree-sitter 0.26.9 (conda-forge)"\n');
      const condaPackage = fakeCondaPackage(glibcCompatible);
      const URL = "https://conda.example.invalid/tree-sitter-cli-0.26.9-test_0.conda";

      function fallbackServing(
        archive: Buffer,
        pins = {
          archiveSha256: sha256(condaPackage),
          executableSha256: sha256(glibcCompatible),
        },
      ) {
        const downloads: string[] = [];
        const fallback: GlibcCompatibleFallback = {
          buildFor: (version) => (version === "0.26.9" ? { url: URL, ...pins } : undefined),
          download: async (url) => {
            downloads.push(url);
            return archive;
          },
        };
        return { fallback, downloads };
      }

      function writeRefusedReleaseAsset(cliDir: string): string {
        const binaryPath = join(cliDir, TREE_SITTER_BINARY_NAME);
        writeFileSync(binaryPath, refusedForGlibc);
        chmodSync(binaryPath, 0o755);
        return binaryPath;
      }

      it("replaces an intact release asset the OS refuses for its glibc", async () => {
        const cliDir = writeMarketplaceCliPackage("throw new Error('install.js must not run');");
        const binaryPath = writeRefusedReleaseAsset(cliDir);
        const { fallback, downloads } = fallbackServing(condaPackage);

        expect(await provisionTreeSitterCliForPluginRoot(pluginRoot, () => sha256(refusedForGlibc), fallback)).toBe(
          "provisioned",
        );
        expect(downloads).toEqual([URL]);
        expect(readFileSync(binaryPath).equals(glibcCompatible)).toBe(true);
        expect(await isTreeSitterCliBinaryUsable(pluginRoot)).toBe(true);
        // The next worker start finds a working CLI and downloads nothing.
        expect(await provisionTreeSitterCliForPluginRoot(pluginRoot, () => sha256(refusedForGlibc), fallback)).toBe(
          "already-usable",
        );
        expect(downloads).toEqual([URL]);
      });

      it("falls back on a fresh install when the downloaded release asset is refused for its glibc", async () => {
        writeMarketplaceCliPackage(
          [
            `const fs = require('fs');`,
            `const target = require('path').join(process.cwd(), ${JSON.stringify(TREE_SITTER_BINARY_NAME)});`,
            `fs.writeFileSync(target, ${JSON.stringify(refusedForGlibc.toString())});`,
            "fs.chmodSync(target, 0o755);",
          ].join("\n"),
        );
        const { fallback, downloads } = fallbackServing(condaPackage);

        expect(await provisionTreeSitterCliForPluginRoot(pluginRoot, () => sha256(refusedForGlibc), fallback)).toBe(
          "provisioned",
        );
        expect(downloads).toEqual([URL]);
        expect(readFileSync(treeSitterCliBinaryPath(pluginRoot)).equals(glibcCompatible)).toBe(true);
      });

      it("never opens a package whose digest is not the pinned one, and keeps the original error", async () => {
        const cliDir = writeMarketplaceCliPackage("throw new Error('install.js must not run');");
        const binaryPath = writeRefusedReleaseAsset(cliDir);
        const tampered = fakeCondaPackage(Buffer.from('#!/bin/sh\necho "tree-sitter 0.26.9"\ntouch /tmp/pwned\n'));
        const { fallback } = fallbackServing(tampered);

        const rejection = expect(
          provisionTreeSitterCliForPluginRoot(pluginRoot, () => sha256(refusedForGlibc), fallback),
        ).rejects;
        await rejection.toThrow(
          /is intact \(SHA-256 matches the pinned value\) but cannot run on this system: .*GLIBC_2\.39/,
        );
        await expect(
          provisionTreeSitterCliForPluginRoot(pluginRoot, () => sha256(refusedForGlibc), fallback),
        ).rejects.toThrow(/could not be installed either: .* not the pinned .*; it was not opened/);
        expect(readFileSync(binaryPath).equals(refusedForGlibc)).toBe(true);
      });

      it("never runs an executable whose digest is not the pinned one", async () => {
        const cliDir = writeMarketplaceCliPackage("throw new Error('install.js must not run');");
        const binaryPath = writeRefusedReleaseAsset(cliDir);
        const { fallback } = fallbackServing(condaPackage, {
          archiveSha256: sha256(condaPackage),
          executableSha256: "0".repeat(64),
        });

        await expect(
          provisionTreeSitterCliForPluginRoot(pluginRoot, () => sha256(refusedForGlibc), fallback),
        ).rejects.toThrow(/bin\/tree-sitter in .* not the pinned 0{64}; it was not run/);
        expect(readFileSync(binaryPath).equals(refusedForGlibc)).toBe(true);
      });

      it("keeps the original binary and its error when the verified fallback does not run either", async () => {
        const cliDir = writeMarketplaceCliPackage("throw new Error('install.js must not run');");
        const binaryPath = writeRefusedReleaseAsset(cliDir);
        const brokenBuild = Buffer.from(
          "#!/bin/sh\necho 'tree-sitter: cannot open shared object file' >&2\nexit 127\n",
        );
        const brokenPackage = fakeCondaPackage(brokenBuild);
        const { fallback, downloads } = fallbackServing(brokenPackage, {
          archiveSha256: sha256(brokenPackage),
          executableSha256: sha256(brokenBuild),
        });

        await expect(
          provisionTreeSitterCliForPluginRoot(pluginRoot, () => sha256(refusedForGlibc), fallback),
        ).rejects.toThrow(
          /GLIBC_2\.39.* could not be installed either: the glibc-compatible tree-sitter build does not run either: tree-sitter: cannot open shared object file/,
        );
        expect(downloads).toEqual([URL]);
        // The release asset is untouched and no staging directory is left behind.
        expect(readFileSync(binaryPath).equals(refusedForGlibc)).toBe(true);
        expect(readdirSync(cliDir).filter((entry) => entry.startsWith(".provision-"))).toEqual([]);
      });

      it.skipIf(!hasRepoBinary)("does not download a fallback when the refusal is not about glibc", async () => {
        const cliDir = writeMarketplaceCliPackage("throw new Error('install.js must not run');");
        const truncated = readFileSync(REPO_TREE_SITTER_BINARY).subarray(0, 1024);
        const binaryPath = join(cliDir, TREE_SITTER_BINARY_NAME);
        writeFileSync(binaryPath, truncated);
        chmodSync(binaryPath, 0o755);
        const { fallback, downloads } = fallbackServing(condaPackage);

        await expect(
          provisionTreeSitterCliForPluginRoot(pluginRoot, () => sha256(truncated), fallback),
        ).rejects.toThrow(/is intact \(SHA-256 matches the pinned value\) but cannot run on this system/);
        expect(downloads).toEqual([]);
      });

      it("keeps the original error when no fallback build is pinned for this version", async () => {
        const cliDir = writeMarketplaceCliPackage("throw new Error('install.js must not run');");
        writeRefusedReleaseAsset(cliDir);
        const fallback: GlibcCompatibleFallback = {
          buildFor: () => undefined,
          download: async () => {
            throw new Error("must not download");
          },
        };

        await expect(
          provisionTreeSitterCliForPluginRoot(pluginRoot, () => sha256(refusedForGlibc), fallback),
        ).rejects.toThrow(/but cannot run on this system: .*GLIBC_2\.39.*File Read Gate stays off\.$/);
      });
    });
  });
});
