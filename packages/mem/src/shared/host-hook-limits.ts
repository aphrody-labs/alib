import { HOOK_TIMEOUTS, getTimeout, hookProcessOverheadMs } from "./hook-constants.js";

/**
 * How long Claude Code lets the SessionStart context hook run before it kills
 * the hook and drops its output: the context hook's `timeout` in src/hooks.ts.
 */
export const SESSION_START_HOOK_LIMIT_MS = 60_000;

/**
 * The request budget for the server-runtime SessionStart read (POST
 * /v1/context): what the SessionStart limit leaves after the hook's own
 * overhead (hookProcessOverheadMs, the same allowance the UserPromptSubmit
 * budget uses), and never more than the client's default request timeout.
 */
export function serverSessionStartBudgetMs(): number {
  const clientDefaultMs = getTimeout(HOOK_TIMEOUTS.API_REQUEST);
  return Math.max(1_000, Math.min(clientDefaultMs, SESSION_START_HOOK_LIMIT_MS - hookProcessOverheadMs()));
}
