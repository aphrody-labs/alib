// IO discipline (see src/shared/hook-io.ts): this handler is PURE. It returns a
// HookResult and MUST NOT call process.stderr.write / process.stdout.write /
// console.* / process.exit. logger.* calls are DIAGNOSTIC; thrown errors are
// caught by hookCommand, logged, and answered with a no-op (never exit 2).
import type { EventHandler, NormalizedHookInput, HookResult } from "../types.js";
import {
  executeWithWorkerFallback as defaultExecuteWithWorkerFallback,
  getSessionInitRequestTimeoutMs as defaultGetSessionInitRequestTimeoutMs,
  isWorkerFallback as defaultIsWorkerFallback,
  consumeWorkerOutageNotice as defaultConsumeWorkerOutageNotice,
  type WorkerFallbackOptions,
} from "../../shared/worker-utils.js";
import { getProjectContext } from "../../utils/project-name.js";
import { logger } from "../../utils/logger.js";
import { HOOK_EXIT_CODES } from "../../shared/hook-constants.js";
import { shouldTrackProject as defaultShouldTrackProject } from "../../shared/should-track-project.js";
import { loadFromFileOnce as defaultLoadFromFileOnce } from "../../shared/hook-settings.js";
import { normalizePlatformSource } from "../../shared/platform-source.js";
import { SEMANTIC_CONTEXT_MIN_QUERY_CHARS } from "../../shared/semantic-context.js";
import { isInternalProtocolPayload } from "../../utils/tag-stripping.js";
import {
  resolveRuntimeContext as defaultResolveRuntimeContext,
  logServerFallback as defaultLogServerFallback,
  type ServerRuntimeContext,
} from "../../services/hooks/runtime-selector.js";
import { isServerClientError } from "../../services/hooks/server-client.js";

interface SessionInitResponse {
  sessionDbId: number;
  promptNumber: number;
  skipped?: boolean;
  reason?: string;
  contextInjected?: boolean;
}

interface SemanticContextResponse {
  context: string;
  count: number;
}

const defaultDependencies = {
  executeWithWorkerFallback: defaultExecuteWithWorkerFallback,
  getSessionInitRequestTimeoutMs: defaultGetSessionInitRequestTimeoutMs,
  isWorkerFallback: defaultIsWorkerFallback,
  consumeWorkerOutageNotice: defaultConsumeWorkerOutageNotice,
  loadFromFileOnce: defaultLoadFromFileOnce,
  resolveRuntimeContext: defaultResolveRuntimeContext,
  logServerFallback: defaultLogServerFallback,
  shouldTrackProject: defaultShouldTrackProject,
};

let dependencies = defaultDependencies;

// #3434 / plan-17 step 3: UserPromptSubmit is synchronous, so the whole
// session-init round-trip spends ONE budget (getSessionInitRequestTimeoutMs)
// that stays inside the host's 15 s hook timeout. The server runtime gets half
// of it, so a server fallback still leaves the worker path a real share.
const SESSION_INIT_SERVER_TIMEOUT_DIVISOR = 2;
const SESSION_INIT_MIN_REMAINING_TIMEOUT_MS = 500;

export function setSessionInitDependenciesForTesting(overrides: Partial<typeof defaultDependencies> = {}): void {
  dependencies = { ...defaultDependencies, ...overrides };
}

/**
 * The worker did not record the prompt for a reason that passes: it was
 * unreachable, answered 429/5xx, or the budget ran out before the call. Only
 * recordSessionPrompt throws this; the hook handler stays fail-open.
 *
 * A rejection that does not pass (a server-runtime 4xx, a reply the hook
 * cannot read) is not thrown: a retry could never succeed, and the transcript
 * watcher would stop on that turn for good, holding back every later turn in
 * the file. It is logged and the turn moves on.
 */
export class SessionPromptNotRecordedError extends Error {
  constructor(readonly reason: string) {
    super(`session-init did not record the prompt (${reason})`);
    this.name = "SessionPromptNotRecordedError";
  }
}

export const sessionInitHandler: EventHandler = {
  execute(input: NormalizedHookInput): Promise<HookResult> {
    return sessionInit.run(input, false);
  },
};

/**
 * The transcript watcher's anchor for a turn (#3653): the hook's own path,
 * except that a prompt the worker did not record throws
 * SessionPromptNotRecordedError instead of returning the fail-open no-op, so
 * the watcher retries the turn rather than filing its observations under no
 * prompt. Deliberate skips (excluded project, internal or private prompt)
 * still return normally.
 */
export function recordSessionPrompt(input: NormalizedHookInput): Promise<HookResult> {
  return sessionInit.run(input, true);
}

const sessionInit = {
  async run(input: NormalizedHookInput, requireRecordedPrompt: boolean): Promise<HookResult> {
    // The transcript anchor passes its line's own timestamp, so a deleted
    // session takes only prompts made after deletion.
    const eventOccurredAtEpochMs =
      input.eventOccurredAtEpochMs === undefined ? Date.now() : input.eventOccurredAtEpochMs;
    const { sessionId, prompt: rawPrompt } = input;
    const cwd = input.cwd ?? process.cwd();

    if (!sessionId) {
      logger.warn("HOOK", "session-init: No sessionId provided, skipping");
      return {
        continue: true,
        suppressOutput: true,
        exitCode: HOOK_EXIT_CODES.SUCCESS,
      };
    }

    if (!dependencies.shouldTrackProject(cwd)) {
      logger.info("HOOK", "Project excluded from tracking", { cwd });
      return { continue: true, suppressOutput: true };
    }

    if (rawPrompt && isInternalProtocolPayload(rawPrompt)) {
      logger.debug("HOOK", "session-init: skipping internal protocol payload", {
        preview: rawPrompt.slice(0, 80),
      });
      return { continue: true, suppressOutput: true };
    }

    // An empty prompt is a genuinely image-only submission (#928).
    const prompt = !rawPrompt || !rawPrompt.trim() ? "[media prompt]" : rawPrompt;

    const projectContext = getProjectContext(cwd);
    const project = projectContext.primary;
    const platformSource = normalizePlatformSource(input.platform);
    const settings = dependencies.loadFromFileOnce();
    const semanticInject = String(settings.CLAUDE_MEM_SEMANTIC_INJECT).toLowerCase() === "true";

    const runtime = dependencies.resolveRuntimeContext();
    const sessionInitStartedAt = Date.now();
    const sessionInitTimeoutMs = dependencies.getSessionInitRequestTimeoutMs();
    // Phase 1a (cmem-sdk rename): `runtime.runtime` is the canonical `'server'`
    // value. Legacy `'server-beta'` is normalized inside `selectRuntime()`.
    if (runtime.runtime === "server") {
      try {
        await startServerSession(
          runtime,
          input,
          sessionId,
          platformSource,
          project,
          prompt,
          Math.max(
            SESSION_INIT_MIN_REMAINING_TIMEOUT_MS,
            Math.floor(sessionInitTimeoutMs / SESSION_INIT_SERVER_TIMEOUT_DIVISOR),
          ),
        );
        if (semanticInject && prompt.length >= SEMANTIC_CONTEXT_MIN_QUERY_CHARS && prompt !== "[media prompt]") {
          const additionalContext = await fetchServerSemanticContext(
            runtime,
            sessionId,
            prompt,
            settings.CLAUDE_MEM_SEMANTIC_INJECT_LIMIT,
            platformSource,
            projectContext.allProjects,
            remainingSessionInitTimeoutMs(sessionInitStartedAt, sessionInitTimeoutMs),
          );
          if (additionalContext) {
            return {
              continue: true,
              suppressOutput: true,
              hookSpecificOutput: {
                hookEventName: "UserPromptSubmit",
                additionalContext,
              },
            };
          }
        }
        return { continue: true, suppressOutput: true };
      } catch (error: unknown) {
        if (isServerClientError(error) && error.isFallbackEligible()) {
          dependencies.logServerFallback(error.kind, {
            status: error.status,
            message: error.message,
            route: "/v1/sessions/start",
          });
          // fall through to worker fallback
        } else {
          // Not thrown for recordSessionPrompt either: a rejection that does
          // not pass would stop the transcript watcher on this turn for good
          // (see SessionPromptNotRecordedError).
          logger.error("HOOK", "Server session-start failed (non-recoverable)", {
            error: error instanceof Error ? error.message : String(error),
          });
          return {
            continue: true,
            suppressOutput: true,
            exitCode: HOOK_EXIT_CODES.SUCCESS,
          };
        }
      }
    }

    logger.debug("HOOK", "session-init: Calling /api/sessions/init", {
      contentSessionId: sessionId,
      project,
    });
    const initTimeoutMs = remainingSessionInitTimeoutMs(sessionInitStartedAt, sessionInitTimeoutMs);
    if (initTimeoutMs < SESSION_INIT_MIN_REMAINING_TIMEOUT_MS) {
      logger.warn("HOOK", "session-init: skipping the worker call because the prompt budget is spent", {
        contentSessionId: sessionId,
        project,
        remainingMs: initTimeoutMs,
      });
      if (requireRecordedPrompt) throw new SessionPromptNotRecordedError("budget_exhausted");
      return {
        continue: true,
        suppressOutput: true,
        exitCode: HOOK_EXIT_CODES.SUCCESS,
      };
    }

    const initResult = await dependencies.executeWithWorkerFallback<SessionInitResponse>(
      "/api/sessions/init",
      "POST",
      {
        contentSessionId: sessionId,
        project,
        prompt,
        platformSource,
        eventOccurredAtEpochMs,
        agentId: input.agentId,
        agentType: input.agentType,
        // Where `project` was resolved from and how, so the worker can record
        // the session's checkout even if it never reports an observation.
        cwd,
        projectKeySource: projectContext.keySource,
      },
      workerSessionInitOptions(initTimeoutMs),
    );

    if (dependencies.isWorkerFallback(initResult)) {
      if (requireRecordedPrompt) {
        throw new SessionPromptNotRecordedError("reason" in initResult ? initResult.reason : "worker_fallback");
      }
      // The prompt always goes through. Once an outage has tripped the
      // fail-loud latch, tell the user once per session: UserPromptSubmit is
      // synchronous, so its systemMessage is shown to them.
      const outageNotice = await dependencies.consumeWorkerOutageNotice(sessionId);
      return {
        continue: true,
        suppressOutput: true,
        exitCode: HOOK_EXIT_CODES.SUCCESS,
        ...(outageNotice ? { systemMessage: outageNotice } : {}),
      };
    }

    if (initResult?.skipped && initResult.reason === "session_deleted") {
      // The worker logged why; the prompt predates the session's deletion.
      logger.info("HOOK", "session-init: prompt not recorded, its session was deleted", {
        contentSessionId: sessionId,
      });
      return { continue: true, suppressOutput: true };
    }

    if (typeof initResult?.sessionDbId !== "number") {
      logger.failure("HOOK", "Session initialization returned malformed response", {
        contentSessionId: sessionId,
        project,
      });
      return {
        continue: true,
        suppressOutput: true,
        exitCode: HOOK_EXIT_CODES.SUCCESS,
      };
    }

    const sessionDbId = initResult.sessionDbId;
    const promptNumber = initResult.promptNumber;

    logger.debug("HOOK", "session-init: Received from /api/sessions/init", {
      sessionDbId,
      promptNumber,
      skipped: initResult.skipped,
      contextInjected: initResult.contextInjected,
    });

    logger.debug(
      "HOOK",
      `[ALIGNMENT] Hook Entry | contentSessionId=${sessionId} | prompt#=${promptNumber} | sessionDbId=${sessionDbId}`,
    );

    if (initResult.skipped && initResult.reason === "private") {
      logger.info(
        "HOOK",
        `INIT_COMPLETE | sessionDbId=${sessionDbId} | promptNumber=${promptNumber} | skipped=true | reason=private`,
        {
          sessionId: sessionDbId,
        },
      );
      return { continue: true, suppressOutput: true };
    }

    let additionalContext = "";

    if (semanticInject && prompt && prompt.length >= SEMANTIC_CONTEXT_MIN_QUERY_CHARS && prompt !== "[media prompt]") {
      const limit = settings.CLAUDE_MEM_SEMANTIC_INJECT_LIMIT || "5";
      const semanticTimeoutMs = remainingSessionInitTimeoutMs(sessionInitStartedAt, sessionInitTimeoutMs);
      if (semanticTimeoutMs < SESSION_INIT_MIN_REMAINING_TIMEOUT_MS) {
        logger.warn("HOOK", "session-init: skipping semantic injection because the prompt budget is spent", {
          contentSessionId: sessionId,
          project,
          remainingMs: semanticTimeoutMs,
        });
      } else {
        const semanticResult = await dependencies.executeWithWorkerFallback<SemanticContextResponse>(
          "/api/context/semantic",
          "POST",
          // Every key this checkout reads, so memory it stored before a re-key
          // (slug, environment, marker) is found too (gate P2-5).
          {
            q: prompt,
            project,
            projects: projectContext.allProjects,
            limit,
            format: settings.CLAUDE_MEM_SEMANTIC_INJECT_FORMAT,
            platformSource,
          },
          workerSessionInitOptions(semanticTimeoutMs),
        );
        if (!dependencies.isWorkerFallback(semanticResult) && semanticResult?.context) {
          logger.debug("HOOK", `Semantic injection: ${semanticResult.count} observations for prompt`, {
            sessionId: sessionDbId,
            count: semanticResult.count,
          });
          additionalContext = semanticResult.context;
        }
      }
    }

    logger.info(
      "HOOK",
      `INIT_COMPLETE | sessionDbId=${sessionDbId} | promptNumber=${promptNumber} | project=${project}`,
      {
        sessionId: sessionDbId,
      },
    );

    if (additionalContext) {
      return {
        continue: true,
        suppressOutput: true,
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext,
        },
      };
    }

    return { continue: true, suppressOutput: true };
  },
};

async function startServerSession(
  runtime: ServerRuntimeContext,
  input: NormalizedHookInput,
  sessionId: string,
  platformSource: string,
  project: string,
  prompt: string,
  timeoutMs: number,
): Promise<void> {
  await runtime.client.startSession(
    {
      projectId: runtime.projectId,
      externalSessionId: sessionId,
      contentSessionId: sessionId,
      agentId: input.agentId ?? null,
      agentType: input.agentType ?? null,
      platformSource,
      metadata: { project, prompt },
    },
    { timeoutMs },
  );
  logger.info("HOOK", "session-init: server session started", {
    contentSessionId: sessionId,
    project,
  });
}

/**
 * The server's /v1/context/semantic answer for a prompt, or '' when it has
 * none, the budget is spent, or the call fails: injection never holds up or
 * fails the prompt.
 */
async function fetchServerSemanticContext(
  runtime: ServerRuntimeContext,
  sessionId: string,
  prompt: string,
  limit: string | number,
  platformSource: string,
  folderProjects: string[],
  timeoutMs: number,
): Promise<string> {
  if (timeoutMs < SESSION_INIT_MIN_REMAINING_TIMEOUT_MS) {
    logger.warn("HOOK", "session-init: skipping semantic injection because the prompt budget is spent", {
      remainingMs: timeoutMs,
    });
    return "";
  }
  try {
    const result = await runtime.client.semanticContext(
      {
        projectId: runtime.projectId,
        query: prompt,
        limit: parseSemanticInjectLimit(limit),
        platformSource,
        folderProjects,
        contentSessionId: sessionId,
      },
      { timeoutMs },
    );
    return result.context ?? "";
  } catch (error: unknown) {
    logger.warn("HOOK", "session-init: server semantic injection failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return "";
  }
}

function parseSemanticInjectLimit(value: string | number): number {
  const parsed = typeof value === "number" ? value : Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 5;
  return parsed;
}

function remainingSessionInitTimeoutMs(startedAt: number, timeoutMs: number): number {
  return Math.max(0, timeoutMs - (Date.now() - startedAt));
}

/** The whole call spends the remaining prompt budget. */
function workerSessionInitOptions(budgetLeftMs: number): WorkerFallbackOptions {
  return { timeoutMs: budgetLeftMs };
}
