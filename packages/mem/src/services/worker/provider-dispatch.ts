/**
 * The one provider-dispatch rule, shared by SessionRoutes (generator start)
 * and worker-service (getAiStatus) — previously duplicated in both.
 *
 * Semantics: openrouter wins when selected AND a key exists; else
 * openai-compatible when selected AND fully configured; else claude (silent
 * fall-through, unchanged).
 *
 * Provider fallback (CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER, default 'claude' —
 * the Anthropic plan): while the selected provider's breaker holds because it
 * cannot serve (a spent allowance, a rate limit or over-capacity refusal that
 * outlasted its retries, an outage or repeated unusable replies — see
 * routeAroundUnservableProvider), every plain return is routed to the
 * fallback, provided it can serve (for Claude: a Claude login or key exists)
 * and is not itself held. Once the window elapses the primary is re-probed and
 * takes the work back. 'off' leaves dispatch waiting on the primary.
 */

import { SettingsDefaultsManager, type SettingsDefaults } from "../../shared/SettingsDefaultsManager.js";
import { SELECTABLE_PROVIDERS, type SelectableProvider } from "../../ui/provider-options.js";
import { readFileSync } from "fs";
import { parseJsonWithBom } from "../../shared/atomic-json.js";
import { settingsTarget } from "../../shared/settings-document.js";
import { paths } from "../../shared/paths.js";
import { logger } from "../../utils/logger.js";
import { type ObserverQuotaNoticeHold } from "../../shared/observer-health.js";
import { hasAnthropicApiKey } from "../../shared/EnvManager.js";
import { resolveOpenAICompatPreset } from "../../shared/openai-compat-presets.js";
import { isOpenRouterAvailable, isOpenRouterSelected } from "./OpenRouterProvider.js";
import { isOpenAICompatAvailable, isOpenAICompatSelected } from "./OpenAICompatProvider.js";
import { canClaudeServeAsFallback, claudeQuotaStandIn } from "../../shared/claude-fallback-readiness.js";
import {
  cooldownAppliesToCurrentAccount,
  getQuotaCooldown,
  isQuotaCooldownHolding,
  recordQuotaExhausted,
  setQuotaFallbackResolver,
  setUnservableProviderRouter,
  type QuotaCooldownState,
  type QuotaFallbackResolver,
  type QuotaProvider,
} from "../../shared/quota-cooldown.js";

/**
 * Every provider dispatch can name. `openai-compatible` is the generic
 * OpenAI-shaped endpoint provider (NVIDIA NIM and friends) — see
 * src/shared/openai-compat-presets.ts for why it is not folded into
 * openrouter.
 */
export type { SelectableProvider } from "../../ui/provider-options.js";

/** A dispatch decision. */
export interface ProviderSelection {
  provider: SelectableProvider;
  /**
   * The provider this selection stands in for when the quota fallback routed
   * around it, else null. Optional so callers and test doubles that build a
   * selection by hand stay valid — read it loosely (`?? null`).
   */
  fallbackFrom?: SelectableProvider | null;
}

/** What CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER may name. */
export type QuotaFallbackProvider = SelectableProvider;

/**
 * The configured fallback, or null when it is turned off ('off') or the value
 * is unrecognised. Empty means the default, the Anthropic plan: settings files
 * written before it became the default persisted "" for "nothing chosen", and
 * those installs get the fallback too. Only an explicit 'off' opts out.
 */
export function readQuotaFallbackProvider(): QuotaFallbackProvider | null {
  const settings = SettingsDefaultsManager.loadFromFile(paths.settings());
  const raw = String(settings.CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER ?? "").trim();
  if (raw === "") return "claude";
  return (SELECTABLE_PROVIDERS as readonly string[]).includes(raw) ? (raw as QuotaFallbackProvider) : null;
}

/**
 * Whether a fallback has what it needs to run. Claude needs a Claude login or
 * key and a CLI that is not failing to start (canClaudeServeAsFallback);
 * without one, work waits on the primary as it always did.
 */
function isFallbackAvailable(provider: QuotaFallbackProvider): boolean {
  switch (provider) {
    case "openai-compatible":
      return isOpenAICompatAvailable();
    case "claude":
      return canClaudeServeAsFallback();
    case "openrouter":
      return isOpenRouterAvailable();
  }
}

/**
 * `provider`'s breaker when it is a quota hold on the account selected now: a
 * spent allowance or a rate limit that outlasted its retries. A refused
 * credential (an auth cooldown) is not one. Another provider cannot fix the
 * key, and its successes would clear the warning that says it is broken.
 */
function quotaBreakerOf(provider: SelectableProvider): QuotaCooldownState | null {
  const state = getQuotaCooldown(provider);
  return state && state.cause !== "auth" && cooldownAppliesToCurrentAccount(state) ? state : null;
}

function isHeldForQuota(provider: SelectableProvider, nowMs: number): boolean {
  return quotaBreakerOf(provider) !== null && isQuotaCooldownHolding(provider, nowMs);
}

/**
 * Arm `provider`'s breaker because it cannot serve right now, when — and only
 * when — the fallback can take the work meanwhile. Returns that fallback, or
 * null with nothing armed (no fallback, it is the provider itself, or it
 * cannot serve), leaving the caller's usual handling in place.
 *
 * For failures that do not arm a breaker on their own: an outage or upstream
 * fault that outlived the provider's retries, a rate limit or over-capacity
 * refusal the session would otherwise wait out with Retry-After resumes, a
 * provider that keeps answering without usable output. The window is the
 * short throttle cooldown ('unavailable' / 'rate_limit'), after which the
 * primary is re-probed once and takes the work back when it answers.
 */
export function routeAroundUnservableProvider(
  provider: SelectableProvider,
  message: string,
  window: "unavailable" | "rate_limit",
  profile?: string,
): QuotaFallbackProvider | null {
  const fallback = quotaFallbackTarget(provider);
  if (fallback === null) return null;
  recordQuotaExhausted(provider, message, window, undefined, profile);
  return fallback;
}

/**
 * Where work for `primary` may go while `primary` is held: the configured
 * fallback, when it is a different provider, can serve, and is not itself
 * withholding requests (for any reason). Null otherwise — including when
 * nothing is configured.
 *
 * Read-only: it never claims a probe. Keyed on the provider being routed
 * around, so a provider can never be offered as its own fallback.
 */
export function quotaFallbackTarget(primary: QuotaProvider, nowMs: number = Date.now()): QuotaFallbackProvider | null {
  const fallback = readQuotaFallbackProvider();
  if (fallback === null || fallback === primary) return null;
  if (!isFallbackAvailable(fallback)) return null;
  if (isQuotaCooldownHolding(fallback, nowMs)) return null;
  return fallback;
}

interface RoutedProvider {
  provider: SelectableProvider;
  fallbackFrom: SelectableProvider | null;
}

/**
 * The shared rule for every plain dispatch return: keep `primary` unless its
 * breaker holds for its quota AND the fallback can serve. When neither can,
 * this returns `primary`, and admission withholds it exactly as it does today.
 *
 * A Claude primary whose other credential can take the work
 * (CLAUDE_MEM_QUOTA_FALLBACK_AUTH_METHOD) stays on Claude, and admission runs
 * it on that credential: same models, same prompts. The provider fallback is
 * next in line, once both credentials are held.
 */
function applyQuotaFallback(primary: SelectableProvider, nowMs: number = Date.now()): RoutedProvider {
  if (!isHeldForQuota(primary, nowMs)) return { provider: primary, fallbackFrom: null };
  if (primary === "claude" && claudeQuotaStandIn() !== null) return { provider: primary, fallbackFrom: null };
  const fallback = quotaFallbackTarget(primary, nowMs);
  return fallback === null ? { provider: primary, fallbackFrom: null } : { provider: fallback, fallbackFrom: primary };
}

type QuotaFallbackState = "primary" | "fallback" | "credential" | "probing" | "blocked";

/**
 * Last state logged by `selectProviderForGenerator`. Module-level because
 * dispatch runs on every generator start and on the Telegram wrap-up: the log
 * is one line per CHANGE per primary, never one per call. Kept per primary so a
 * settings change to another primary starts from its own state.
 */
const quotaFallbackStates = new Map<SelectableProvider, QuotaFallbackState>();

function noteQuotaFallbackTransition(primary: SelectableProvider, routed: RoutedProvider, nowMs: number): void {
  let next: QuotaFallbackState;
  const standIn = primary === "claude" ? claudeQuotaStandIn() : null;
  if (routed.fallbackFrom != null) next = "fallback";
  else if (isHeldForQuota(primary, nowMs)) next = standIn ? "credential" : "blocked";
  else if (quotaBreakerOf(primary) !== null) next = "probing";
  else next = "primary";
  if (next === (quotaFallbackStates.get(primary) ?? "primary")) return;
  quotaFallbackStates.set(primary, next);

  switch (next) {
    case "fallback": {
      // Name both providers by the names people know them by: the primary
      // that stopped and the one now doing the work. A Claude backup spends
      // the owner's Anthropic account, so say that and how to stop it.
      const settings = SettingsDefaultsManager.loadFromFile(paths.settings());
      const used =
        routed.provider === "claude"
          ? "the Anthropic plan (Claude), which spends your Anthropic account,"
          : quotaProviderDisplayName(routed.provider, settings);
      logger.warn(
        "SESSION",
        `Primary (${quotaProviderDisplayName(primary, settings)}) cannot serve right now; memory runs on ${used} until it recovers. To stop this, set CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER=off`,
        {
          primary,
          fallback: routed.provider,
          window: quotaBreakerOf(primary)?.window ?? "quota",
        },
      );
      return;
    }
    case "probing":
      logger.info("SESSION", "Primary quota cooldown elapsed; probing primary", { primary });
      return;
    case "credential":
      logger.warn(
        "SESSION",
        standIn === "subscription"
          ? "API key quota exhausted; running the Claude observer on the subscription login until the key recovers"
          : "Claude Code login paused for quota; running the Claude observer on the fallback API key until the login recovers",
        { primary, credential: standIn },
      );
      return;
    case "blocked": {
      // Distinct from probing: nothing is being probed and nothing can take
      // the work. Name the real cause — the fallback may be held too, or it may
      // simply be unable to serve (no credentials, or equal to the primary).
      const fallback = readQuotaFallbackProvider();
      if (fallback !== null && fallback !== primary && isQuotaCooldownHolding(fallback, nowMs)) {
        logger.warn("SESSION", "Primary and fallback both in quota cooldown; capture waits until one clears", {
          primary,
          fallback,
        });
      } else {
        logger.warn(
          "SESSION",
          "Primary in quota cooldown and the quota fallback cannot serve; capture waits until it clears",
          { primary, fallback },
        );
      }
      return;
    }
    case "primary":
      logger.info("SESSION", "Primary recovered from quota cooldown", {
        primary,
      });
      return;
  }
}

/** A selection for a caller about to send. The transition log is kept unless the fallback is turned off. */
function selectWithQuotaFallback(primary: SelectableProvider): ProviderSelection {
  const nowMs = Date.now();
  const routed = applyQuotaFallback(primary, nowMs);
  if (readQuotaFallbackProvider() !== null) {
    noteQuotaFallbackTransition(primary, routed, nowMs);
  }
  return routed.fallbackFrom === null
    ? { provider: routed.provider }
    : { provider: routed.provider, fallbackFrom: routed.fallbackFrom };
}

/** Test seam: forget the last logged quota-fallback state. */
export function resetQuotaFallbackStateForTesting(): void {
  quotaFallbackStates.clear();
}

/**
 * Read-only dispatch, for diagnostics and status. Never logs a transition, so
 * it is safe to call from anywhere — but a caller about to actually SEND must
 * use `selectProviderForGenerator` instead.
 */
export function getSelectedProvider(): SelectableProvider {
  return applyQuotaFallback(primaryProvider()).provider;
}

/**
 * Where memory capture runs while `held` is in a quota cooldown: the provider
 * dispatch is using, when that is a different one and not itself holding.
 * Null otherwise, and always null with the fallback turned off.
 *
 * Read by the session-start notice, through the mirrored cooldown. It asks
 * dispatch rather than `quotaFallbackTarget(held)` because the held provider
 * can be either one: after the fallback hits its own quota while the primary
 * has recovered, capture is back on the primary.
 *
 * Paused work does not need a resume of its own: the periodic sweep
 * (SessionRoutes.resumePendingSessions) paces itself on the provider dispatch
 * returns here, so it restarts quota-paused sessions on whichever provider can
 * take them.
 */
export function quotaServingProvider(held: QuotaProvider, nowMs: number = Date.now()): SelectableProvider | null {
  // The primary Claude credential is held, but runs go on the other one meanwhile.
  if (held === "claude" && claudeQuotaStandIn()) return "claude";
  if (readQuotaFallbackProvider() === null) return null;
  // The held provider's own routing when it is the primary. Otherwise it is
  // only the fallback, and capture continues only if the primary still serves.
  const serving = applyQuotaFallback(held === primaryProvider() ? held : primaryProvider()).provider;
  return serving === held || isQuotaCooldownHolding(serving, nowMs) ? null : serving;
}

function quotaProviderDisplayName(provider: string, settings: SettingsDefaults, auth?: string): string {
  switch (provider) {
    case "claude":
      return auth === "api-key" ? "your Anthropic API key" : "your Claude plan";
    case "openrouter":
      return "OpenRouter";
    case "openai-compatible": {
      const preset = resolveOpenAICompatPreset(settings.CLAUDE_MEM_OPENAI_COMPAT_PRESET);
      return preset.id === "custom" ? "your OpenAI-compatible endpoint" : preset.label;
    }
    default:
      throw new Error(`Cannot name quota notice provider: ${provider}`);
  }
}

/** Defaults are merged by the settings reader; inspect the actual choice for the opt-out hint. */
function usesDefaultClaudeBackup(): boolean {
  const override = process.env.CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER;
  if (override !== undefined) return override.trim() === "";
  try {
    const document = parseJsonWithBom<Record<string, unknown>>(readFileSync(paths.settings(), "utf8"));
    return !String(settingsTarget(document).CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER ?? "").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

/** Display-only snapshot: dispatch still owns every routing and admission decision. */
const quotaNoticeResolution: QuotaFallbackResolver = (held, nowMs, activeHolds) => {
  const settings = SettingsDefaultsManager.loadFromFile(paths.settings());
  const selected = settings.CLAUDE_MEM_PROVIDER;
  const main: SelectableProvider = (SELECTABLE_PROVIDERS as readonly string[]).includes(selected)
    ? (selected as SelectableProvider)
    : "claude";
  const backup = readQuotaFallbackProvider();
  // Where main's runs actually go, so a hold on it is a hold on the provider doing the work.
  const routed = applyQuotaFallback(main).provider;
  const mainAuth = hasAnthropicApiKey() ? "api-key" : "subscription";
  const displayName = (provider: string, auth?: string) => quotaProviderDisplayName(provider, settings, auth);
  const retryName = (provider: string, auth?: string) =>
    provider === "claude" && auth !== "api-key" ? "Claude" : displayName(provider, auth);
  const holds: ObserverQuotaNoticeHold[] = activeHolds
    .filter(
      (hold) =>
        cooldownAppliesToCurrentAccount(hold) &&
        (hold.provider === main || hold.provider === backup || hold.provider === routed),
    )
    .map((hold) => ({
      provider: hold.provider,
      ...(hold.profile ? { profile: hold.profile } : {}),
      displayName: displayName(hold.provider, hold.auth ?? mainAuth),
      retryName: retryName(hold.provider, hold.auth ?? mainAuth),
      role: hold.provider === main && !(main === "claude" && hold.auth && hold.auth !== mainAuth) ? "main" : "backup",
      until: hold.until,
      ...(hold.auth ? { auth: hold.auth } : {}),
      ...(hold.reason ? { reason: hold.reason } : {}),
    }));
  const selectedProvider = getSelectedProvider();
  const standIn =
    selectedProvider === "claude" && isQuotaCooldownHolding("claude", nowMs) ? claudeQuotaStandIn() : null;
  const serving = !isQuotaCooldownHolding(selectedProvider, nowMs) || standIn ? selectedProvider : undefined;
  const servingAuth = serving === "claude" ? (standIn ?? mainAuth) : undefined;
  const servingDisplayName =
    serving === "claude" && standIn === "api-key"
      ? "your backup API key (ANTHROPIC_FALLBACK_API_KEY)"
      : serving
        ? displayName(serving, servingAuth)
        : undefined;
  return {
    servingProvider: quotaServingProvider(held, nowMs),
    notice: {
      mainProvider: main,
      mainDisplayName: displayName(main, mainAuth),
      mainRetryName: retryName(main, mainAuth),
      ...(backup && backup !== main
        ? {
            backupProvider: backup,
            backupDisplayName: displayName(backup, mainAuth),
          }
        : {}),
      defaultClaudeBackup: usesDefaultClaudeBackup(),
      ...(serving ? { servingProvider: serving, servingDisplayName } : {}),
      ...(servingAuth ? { servingAuth } : {}),
      holds,
    },
  };
};

// The session-start notice reads the serving provider from the mirrored
// cooldown in observer-health.json. See setQuotaFallbackResolver for why the
// answer is injected from here rather than imported there.
setQuotaFallbackResolver(quotaNoticeResolution);
setUnservableProviderRouter(routeAroundUnservableProvider);

/** Dispatch for a caller that is about to start a generator. */
export function selectProviderForGenerator(): ProviderSelection {
  return selectWithQuotaFallback(primaryProvider());
}

/**
 * The provider the settings name: openrouter and openai-compatible each when
 * selected and configured, else claude.
 */
function primaryProvider(): SelectableProvider {
  if (isOpenRouterSelected() && isOpenRouterAvailable()) return "openrouter";
  if (isOpenAICompatSelected() && isOpenAICompatAvailable()) return "openai-compatible";
  return "claude";
}
