// Merged from 10 test files (hardened-options-thinking.test.ts, mode-skip-contract.test.ts, observer-thinking-option.test.ts, output-classifier.test.ts, parse-schema-drift.test.ts, parser-character-references.test.ts, parser-literal-markup.test.ts, parser-tag-whitespace.test.ts, prompt-unicode-truncation.test.ts, prompts.test.ts); each keeps its own describe block.
import { describe, expect, it, afterAll, spyOn, afterEach, beforeAll, beforeEach } from "bun:test";
import {
  buildHardenedSdkOptions,
  resolveObserverThinkingOption,
  OBSERVER_DISALLOWED_TOOLS,
} from "../../src/sdk/hardened-options.js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { OBSERVER_SESSIONS_DIR } from "../../src/shared/paths.js";
import { join } from "node:path";
import { ModeManager } from "../../src/services/domain/ModeManager.js";
import { logger } from "../../src/utils/logger.js";
import {
  classifyObserverOutput,
  describeObserverOutputShape,
  formatEmptyOutputReason,
  isAnthropicVerificationHoldObserverOutput,
  isAuthFailureObserverOutput,
  isContextOverflowObserverOutput,
  isOrgDisabledSubscriptionObserverOutput,
  isQuotaLimitedObserverOutput,
  isRateLimitedObserverOutput,
  isTransportFailureObserverOutput,
  previewOutput,
} from "../../src/sdk/output-classifier.js";
import { parseAgentXml } from "../../src/sdk/parser.js";
import { SessionStore } from "../../src/services/sqlite/SessionStore.js";
import { getObservationsByFilePath } from "../../src/services/sqlite/observations/get.js";
import { hasUnfinishedObservationBlock } from "../../src/services/worker/agents/ResponseProcessor.js";
import {
  buildObservationPromptParts,
  OBS_PROMPT_FIELD_MAX_CHARS,
  buildContinuationPrompt,
  buildInitPrompt,
  buildObservationPrompt,
  buildSummaryPrompt,
  stripImagePayloadsFromField,
} from "../../src/sdk/prompts.js";

import { type ModeConfig } from "../../src/services/domain/types.js";

describe("hardened-options-thinking.test.ts", () => {
  describe("buildHardenedSdkOptions thinking policy", () => {
    const build = (source: "Observer" | "KnowledgeAgent") =>
      buildHardenedSdkOptions({
        source,
        model: "claude-haiku-4-5",
        env: {} as NodeJS.ProcessEnv,
        pathToClaudeCodeExecutable: "/usr/bin/claude",
      });

    it("disables thinking for Observer sessions", () => {
      const opts = build("Observer");
      expect(opts.thinking).toEqual({ type: "disabled" });
      // `thinkingConfig` is the SDK's internal transport field; query() ignores it
      // when passed as an option, so setting it silently leaves thinking on.
      expect("thinkingConfig" in opts).toBe(false);
    });

    it("defaults cwd to OBSERVER_SESSIONS_DIR, creates it, and honors an explicit cwd", () => {
      expect(build("Observer").cwd).toBe(OBSERVER_SESSIONS_DIR);
      expect(existsSync(OBSERVER_SESSIONS_DIR)).toBe(true);
      const explicit = buildHardenedSdkOptions({
        source: "Observer",
        model: "claude-haiku-4-5",
        env: {} as NodeJS.ProcessEnv,
        pathToClaudeCodeExecutable: "/usr/bin/claude",
        cwd: "/tmp/explicit-cwd",
      });
      expect(explicit.cwd).toBe("/tmp/explicit-cwd");
    });
  });
});

describe("mode-skip-contract.test.ts", () => {
  // plan-18 step 2 (#3624): a skip is the <skip_summary /> sentinel, never

  // silence. The worker asks again for a queued batch whose reply is neither XML

  // nor the sentinel, so a mode that still told the observer to skip with an

  // empty reply would pay for every skip twice. Locales and the --chill variants

  // resolve through ModeManager's inheritance, so every mode file is checked as

  // the observer actually receives it.

  const MODES_DIR = join(import.meta.dir, "..", "..", "modes");

  const modeIds = readdirSync(MODES_DIR)
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length))
    .sort();

  describe("every mode states the skip contract (#3624)", () => {
    afterAll(() => {
      ModeManager.getInstance().loadMode("code");
    });

    it("covers every mode file", () => {
      expect(modeIds).toEqual(["code", "code--chill"]);
    });

    for (const modeId of modeIds) {
      it(`${modeId} asks for <skip_summary />, never an empty reply`, () => {
        const guidance = ModeManager.getInstance().loadMode(modeId).prompts.skip_guidance;
        expect(guidance).toContain('<skip_summary reason="noise" />');
        expect(guidance).not.toContain("empty response only");
        expect(guidance).not.toContain("No output necessary");
      });
    }
  });
});

describe("observer-thinking-option.test.ts", () => {
  /**
   * Regression coverage for #4732: gateways that map every `claude-*` model to an
   * always-thinking upstream reject `thinking:{type:"disabled"}` with HTTP 400
   * (code 1210), and every observer batch was dropped. The thinking param must be
   * operator-configurable (`CLAUDE_MEM_OBSERVER_THINKING =
   * disabled | enabled[:budget] | omit`, default = the historical `disabled`).
   */

  describe("resolveObserverThinkingOption (#4732)", () => {
    let warnSpy: ReturnType<typeof spyOn>;

    afterEach(() => {
      warnSpy?.mockRestore();
    });

    it("defaults to disabled when the setting is unset (historical behavior)", () => {
      expect(resolveObserverThinkingOption(undefined)).toEqual({
        type: "disabled",
      });
      expect(resolveObserverThinkingOption("")).toEqual({ type: "disabled" });
    });

    it('keeps disabled for the explicit "disabled" spelling', () => {
      expect(resolveObserverThinkingOption("disabled")).toEqual({
        type: "disabled",
      });
      expect(resolveObserverThinkingOption(" DISABLED ")).toEqual({
        type: "disabled",
      });
    });

    it('parses "omit" as the drop-the-field sentinel', () => {
      expect(resolveObserverThinkingOption("omit")).toBe("omit");
      expect(resolveObserverThinkingOption("OMIT")).toBe("omit");
    });

    it('parses "adaptive" for models that accept no thinking budget', () => {
      expect(resolveObserverThinkingOption("adaptive")).toEqual({
        type: "adaptive",
      });
      expect(resolveObserverThinkingOption(" Adaptive ")).toEqual({
        type: "adaptive",
      });
    });

    it('parses "enabled" with the 1024 default budget', () => {
      expect(resolveObserverThinkingOption("enabled")).toEqual({
        type: "enabled",
        budgetTokens: 1024,
      });
    });

    it('parses "enabled:<budget>" with an explicit positive budget', () => {
      expect(resolveObserverThinkingOption("enabled:2048")).toEqual({
        type: "enabled",
        budgetTokens: 2048,
      });
    });

    it("raises a budget below the API minimum to 1024, with a warning", () => {
      warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
      expect(resolveObserverThinkingOption("enabled:500")).toEqual({
        type: "enabled",
        budgetTokens: 1024,
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it("falls back to the default budget for a non-positive or non-numeric budget", () => {
      expect(resolveObserverThinkingOption("enabled:0")).toEqual({
        type: "enabled",
        budgetTokens: 1024,
      });
      expect(resolveObserverThinkingOption("enabled:-5")).toEqual({
        type: "enabled",
        budgetTokens: 1024,
      });
      expect(resolveObserverThinkingOption("enabled:abc")).toEqual({
        type: "enabled",
        budgetTokens: 1024,
      });
    });

    it("treats an unrecognized value as disabled and warns once per parse", () => {
      warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
      expect(resolveObserverThinkingOption("sometimes")).toEqual({
        type: "disabled",
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("buildHardenedSdkOptions thinking override (#4732)", () => {
    const build = (
      thinking: Parameters<typeof buildHardenedSdkOptions>[0]["thinking"],
      source: "Observer" | "KnowledgeAgent" = "Observer",
    ) =>
      buildHardenedSdkOptions({
        source,
        thinking,
        model: "claude-haiku-4-5",
        env: {} as NodeJS.ProcessEnv,
        pathToClaudeCodeExecutable: "/usr/bin/claude",
      });

    it("drops the thinking field entirely for omit — the always-thinking gateway workaround", () => {
      expect("thinking" in build("omit")).toBe(false);
    });

    it("passes an enabled thinking option through for Observer", () => {
      expect(build({ type: "enabled", budgetTokens: 1024 }).thinking).toEqual({
        type: "enabled",
        budgetTokens: 1024,
      });
    });

    it("still never sets thinking for KnowledgeAgent, whatever the override says", () => {
      expect("thinking" in build("omit", "KnowledgeAgent")).toBe(false);
      expect("thinking" in build({ type: "enabled", budgetTokens: 1024 }, "KnowledgeAgent")).toBe(false);
    });

    it("leaves the lockdown boundary untouched when the thinking override is applied", () => {
      for (const thinking of ["omit", { type: "enabled", budgetTokens: 4096 }] as const) {
        const opts = build(thinking);
        expect(opts.tools).toEqual([]);
        expect(opts.allowedTools).toEqual([]);
        expect(opts.disallowedTools).toEqual([...OBSERVER_DISALLOWED_TOOLS]);
        expect(opts.permissionMode).toBe("dontAsk");
        expect(opts.mcpServers).toEqual({});
        expect(opts.settingSources).toEqual([]);
        expect(opts.strictMcpConfig).toBe(true);
        expect(opts.additionalDirectories).toEqual([]);
      }
    });
  });
});

describe("output-classifier.test.ts", () => {
  describe("classifyObserverOutput (plan-11 #2485)", () => {
    it("classifies valid <observation> XML as xml", () => {
      const xml = `<observation>
      <type>discovery</type>
      <title>A real finding</title>
    </observation>`;
      expect(classifyObserverOutput(xml)).toBe("xml");
    });

    it("classifies <summary> XML as xml", () => {
      expect(classifyObserverOutput("<summary><request>do x</request></summary>")).toBe("xml");
    });

    it("classifies <skip_summary/> as xml", () => {
      expect(classifyObserverOutput('<skip_summary reason="nothing to do"/>')).toBe("xml");
    });

    it("classifies empty string as idle", () => {
      expect(classifyObserverOutput("")).toBe("idle");
    });

    it("classifies whitespace-only output as idle", () => {
      expect(classifyObserverOutput("   \n\t  ")).toBe("idle");
    });

    it("classifies a non-string as idle (fail-safe)", () => {
      expect(classifyObserverOutput(undefined)).toBe("idle");
      expect(classifyObserverOutput(null)).toBe("idle");
    });

    it("classifies conversational prose as prose", () => {
      expect(classifyObserverOutput("Skipping — repeated log scan with no new findings.")).toBe("prose");
    });

    it("classifies former poison marker strings as ordinary prose", () => {
      expect(classifyObserverOutput("This session has been exhausted, I cannot continue.")).toBe("prose");
      expect(classifyObserverOutput("Error: prompt is too long for this model.")).toBe("prose");
      expect(classifyObserverOutput("I hit the context window, so there is no XML.")).toBe("prose");
    });

    it("does not let former poison markers override XML-shaped output", () => {
      expect(classifyObserverOutput("session exhausted <observation></observation>")).toBe("xml");
    });
  });

  describe("isQuotaLimitedObserverOutput", () => {
    it("detects Claude weekly-limit prose", () => {
      expect(isQuotaLimitedObserverOutput("Claude usage limit reached. Your weekly limit will reset soon.")).toBe(true);
    });

    it("detects subscription quota prose", () => {
      expect(
        isQuotaLimitedObserverOutput("Your subscription quota has been exhausted. Please try again after it resets."),
      ).toBe(true);
    });

    it("detects the wordings Claude Code actually writes on a limit hit", () => {
      expect(isQuotaLimitedObserverOutput("You've hit your session limit · resets 5:50pm (America/Los_Angeles)")).toBe(
        true,
      );
      expect(
        isQuotaLimitedObserverOutput(
          "You've reached your Fable 5 limit. Run /usage-credits to continue or switch models with /model.",
        ),
      ).toBe(true);
      expect(
        isQuotaLimitedObserverOutput(
          "You're out of usage credits. Run /usage-credits to keep using Fable 5 or /model to switch models.",
        ),
      ).toBe(true);
    });

    it("detects the Anthropic API credit-balance wording returned as assistant text", () => {
      // #4632: on an API key with no credit, the SDK returns the billing notice
      // as the whole assistant response instead of raising an error.
      expect(isQuotaLimitedObserverOutput("Credit balance is too low")).toBe(true);
      expect(
        isQuotaLimitedObserverOutput(
          "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
        ),
      ).toBe(true);
    });

    it("detects the credit-balance notice inside the CLI 400 envelope", () => {
      expect(
        isQuotaLimitedObserverOutput(
          'API Error: 400 {"error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}',
        ),
      ).toBe(true);
    });

    it("does not treat prose that merely narrates a low credit balance as quota prose", () => {
      expect(
        isQuotaLimitedObserverOutput(
          "The deploy failed because the credit balance is too low on the staging key; nothing was recorded.",
        ),
      ).toBe(false);
    });
  });

  describe("isRateLimitedObserverOutput (#5428)", () => {
    // The exact reply the reporter's observer received from Claude Code.
    const REPORTED_429_REPLY =
      "API Error: Request rejected (429) · The request was rate limited. Its source could not be identified. Retry after the indicated delay.";

    it("detects a Claude provider 429 returned as reply text", () => {
      // The CLI prints the rate limit as the assistant response instead of
      // throwing. That text used to classify as prose, and the second reply
      // confirmed the queued batch away.
      expect(isRateLimitedObserverOutput(REPORTED_429_REPLY)).toBe(true);
      expect(isRateLimitedObserverOutput("API Error: 429 Too Many Requests")).toBe(true);
      expect(
        isRateLimitedObserverOutput(
          'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}',
        ),
      ).toBe(true);
      expect(
        isRateLimitedObserverOutput(
          "The request was rate limited. Its source could not be identified. Retry after the indicated delay.",
        ),
      ).toBe(true);
    });

    it("is a throttle, not a spent allowance or a transport failure", () => {
      // A quota match would book the half-hour quota cooldown for a throttle.
      expect(isQuotaLimitedObserverOutput(REPORTED_429_REPLY)).toBe(false);
      expect(isQuotaLimitedObserverOutput("API Error: 429 Too Many Requests")).toBe(false);
      expect(isTransportFailureObserverOutput(REPORTED_429_REPLY)).toBe(false);
      expect(isTransportFailureObserverOutput("API Error: 429 Too Many Requests")).toBe(false);
    });

    it("does not treat a 429 or rate-limit wording in ordinary prose, a file count, or XML as a rate limit", () => {
      expect(isRateLimitedObserverOutput("You have 429 files to review")).toBe(false);
      expect(isRateLimitedObserverOutput("No observations to record.")).toBe(false);
      expect(isRateLimitedObserverOutput("API Error: 4290 records were imported")).toBe(false);
      expect(
        isRateLimitedObserverOutput(
          "The retry notes mention status 429, but this batch completed with nothing new to store.",
        ),
      ).toBe(false);
      expect(isRateLimitedObserverOutput("The request was rate limited during testing; nothing new to record.")).toBe(
        false,
      );
      expect(
        isRateLimitedObserverOutput(
          "Fixed the bug where the request was rate limited. Retry after the indicated delay.",
        ),
      ).toBe(false);
      expect(isRateLimitedObserverOutput("The request was rate limited. Logged nothing new for this batch.")).toBe(
        false,
      );
      expect(
        isRateLimitedObserverOutput(
          "The request was rate limited. Its source could not be identified. Retry after the indicated delay. Then we fixed it.",
        ),
      ).toBe(false);
      expect(
        isRateLimitedObserverOutput(
          "<observation><title>Request rejected (429)</title><narrative>The request was rate limited.</narrative></observation>",
        ),
      ).toBe(false);
    });
  });

  describe("isQuotaLimitedObserverOutput (continued)", () => {
    it("does not treat XML that mentions a limit as quota prose", () => {
      expect(
        isQuotaLimitedObserverOutput("<observation><title>Hit the session limit while testing</title></observation>"),
      ).toBe(false);
    });

    it("does not treat context-window prose as quota prose", () => {
      expect(isQuotaLimitedObserverOutput("I hit the context window and cannot produce valid XML.")).toBe(false);
    });

    it("does not treat ordinary observer prose as quota prose", () => {
      expect(isQuotaLimitedObserverOutput("No observations to record.")).toBe(false);
    });
  });

  describe("isAuthFailureObserverOutput", () => {
    it("detects common authentication-failure prose", () => {
      expect(isAuthFailureObserverOutput("Failed to authenticate. API Error: 401")).toBe(true);
      expect(isAuthFailureObserverOutput("Authentication failed with HTTP 403.")).toBe(true);
      expect(isAuthFailureObserverOutput("Authentication failure; please run /login.")).toBe(true);
      expect(isAuthFailureObserverOutput("Please run /login to authenticate again.")).toBe(true);
      expect(isAuthFailureObserverOutput("Authentication required, run /login to continue.")).toBe(true);
      expect(isAuthFailureObserverOutput("401 Unauthorized")).toBe(true);
      expect(isAuthFailureObserverOutput("403 Forbidden")).toBe(true);
      expect(isAuthFailureObserverOutput("Status: 401")).toBe(true);
      expect(isAuthFailureObserverOutput("Request failed with 403")).toBe(true);
    });

    it("detects the organization-disabled subscription notice (#4677)", () => {
      // Returned as the whole assistant response when the account's org has
      // disabled Claude subscription access for Claude Code.
      const notice =
        "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access";
      expect(isAuthFailureObserverOutput(notice)).toBe(true);
      // Disjoint from the quota and transport detectors: transport defers to
      // auth, and quota must not claim an account-policy refusal.
      expect(isQuotaLimitedObserverOutput(notice)).toBe(false);
      expect(isTransportFailureObserverOutput(notice)).toBe(false);
    });

    it("does not treat prose narrating an organization policy as an auth failure", () => {
      expect(
        isAuthFailureObserverOutput(
          "The admin explained that your organization has disabled Claude subscription access for Claude Code, so nothing was recorded.",
        ),
      ).toBe(false);
      // Opens with the notice's words but runs on: an observation, not the CLI.
      expect(
        isAuthFailureObserverOutput(
          "Your organization has disabled Claude subscription access for Claude Code, so we updated the setup guide to use API keys.",
        ),
      ).toBe(false);
    });

    it("matches the org notice alone or with its own remediation only", () => {
      expect(
        isOrgDisabledSubscriptionObserverOutput(
          "Your organization has disabled Claude subscription access for Claude Code",
        ),
      ).toBe(true);
      expect(
        isOrgDisabledSubscriptionObserverOutput(
          "Your organization has disabled Claude subscription access for Claude Code.",
        ),
      ).toBe(true);
      expect(isOrgDisabledSubscriptionObserverOutput("Not logged in · Please run /login")).toBe(false);
      expect(isAuthFailureObserverOutput("Not logged in · Please run /login")).toBe(true);
    });

    it("does not classify XML, ordinary prose, or unrelated numeric output as auth failure", () => {
      expect(isAuthFailureObserverOutput("<observation><title>HTTP 401</title></observation>")).toBe(false);
      expect(isAuthFailureObserverOutput("The request returned 500 and produced no XML.")).toBe(false);
      expect(isAuthFailureObserverOutput("No observations to record.")).toBe(false);
      expect(isAuthFailureObserverOutput("Please run /login in the observed project instructions.")).toBe(false);
      expect(isAuthFailureObserverOutput("The project authentication guide says to run /login before testing.")).toBe(
        false,
      );
    });
  });

  describe("isAnthropicVerificationHoldObserverOutput (#5251)", () => {
    const response =
      "API Error: Your account can't receive replies from Claude right now. You can find the next step in the Anthropic Verification Portal: https://portal.anthropic.com/verify?org=org-fixture";

    it("recognises the complete Claude CLI verification-hold response", () => {
      expect(isAnthropicVerificationHoldObserverOutput(response)).toBe(true);
    });

    it("does not match an observation discussing account verification", () => {
      expect(
        isAnthropicVerificationHoldObserverOutput(
          "<observation><title>Account verification</title><narrative>The portal returned an API Error.</narrative></observation>",
        ),
      ).toBe(false);
      expect(
        isAnthropicVerificationHoldObserverOutput(
          "The account cannot receive replies from Claude until verification is complete.",
        ),
      ).toBe(false);
    });
  });

  describe("isContextOverflowObserverOutput (#3800)", () => {
    it("recognises the exact wording reported in the field", () => {
      // The reporter logged this verbatim, 2,264 times in one day.
      expect(isContextOverflowObserverOutput("Prompt is too long")).toBe(true);
    });

    it("recognises other provider phrasings of a context-window overflow", () => {
      expect(isContextOverflowObserverOutput("Input is too long")).toBe(true);
      expect(isContextOverflowObserverOutput("The conversation is too long.")).toBe(true);
      expect(isContextOverflowObserverOutput("This model's maximum context length is 200000 tokens.")).toBe(true);
      expect(isContextOverflowObserverOutput("context window exceeded")).toBe(true);
      expect(isContextOverflowObserverOutput("Your messages exceed the context window for this model.")).toBe(true);
      expect(isContextOverflowObserverOutput("Please reduce the length of the messages and try again.")).toBe(true);
    });

    it("does not classify XML output as overflow, even when it discusses long prompts", () => {
      expect(isContextOverflowObserverOutput("<observation><title>Prompt is too long</title></observation>")).toBe(
        false,
      );
      expect(isContextOverflowObserverOutput("<skip_summary/>")).toBe(false);
    });

    it("does not classify empty, unrelated, quota, or auth prose as overflow", () => {
      expect(isContextOverflowObserverOutput("")).toBe(false);
      expect(isContextOverflowObserverOutput("   ")).toBe(false);
      expect(isContextOverflowObserverOutput(42)).toBe(false);
      expect(isContextOverflowObserverOutput("No observations to record.")).toBe(false);
      expect(isContextOverflowObserverOutput("The file is too long to read in one go.")).toBe(false);
      expect(isContextOverflowObserverOutput("You have reached your Claude usage limit. Try again later.")).toBe(false);
      expect(isContextOverflowObserverOutput("Authentication failed; run /login.")).toBe(false);
    });

    it("is disjoint from the quota and auth classifiers on real overflow text", () => {
      const overflow = "Prompt is too long";
      expect(isContextOverflowObserverOutput(overflow)).toBe(true);
      expect(isQuotaLimitedObserverOutput(overflow)).toBe(false);
      expect(isAuthFailureObserverOutput(overflow)).toBe(false);
    });
  });

  describe("previewOutput", () => {
    it("collapses whitespace and trims", () => {
      expect(previewOutput("  hello\n\n  world  ")).toBe("hello world");
    });

    it("truncates long output and reports remaining length", () => {
      const long = "x".repeat(300);
      const preview = previewOutput(long, 50);
      expect(preview.startsWith("x".repeat(50))).toBe(true);
      expect(preview).toContain("+250 chars");
    });

    it("describes non-string input", () => {
      expect(previewOutput(42)).toContain("non-string");
    });
  });

  describe("isAuthFailureObserverOutput recognises the CLI signed-out wording (#3606)", () => {
    // Reported from a 25-session fleet: after a reboot logged the default
    // ~/.claude profile out, every batch came back as this prose. None of the
    // existing patterns mention it — they all key on the word "authentication" —
    // so the response fell through to the prose branch, which calls
    // confirmClaimedMessages. 857 batches were confirmed and dropped over three
    // hours, and no observation was written.
    const SIGNED_OUT = [
      "Not logged in · Please run /login",
      "Not logged in",
      "Invalid API key · Please run /login",
      "Please run /login",
      // The status line may stand alone, or introduce its remediation.
      "Not logged in.",
      "Not logged in: run /login",
      "Not logged in — Please run /login",
    ];

    for (const output of SIGNED_OUT) {
      it(`preserves the batch for: ${output}`, () => {
        expect(isAuthFailureObserverOutput(output)).toBe(true);
      });
    }

    // The same words in a completed observation must stay prose. Preserving a
    // batch that already succeeded pauses the generator and retries it, so a
    // false positive here is the mirror of the bug being fixed.
    const NARRATIVE = [
      "The observer noted the session was not logged in during the reboot window.",
      "Please run /login in the observed project instructions.",
      "The project authentication guide says to run /login before testing.",
      'Documented that "Not logged in" is the wording the CLI uses when signed out.',
      // Reported on review: anchoring alone does not separate the CLI's status
      // line from an observation that OPENS with the same words. Preserving one
      // of these resets a batch that already succeeded and pauses the generator.
      "Not logged in during the reboot window; the observer recorded no new findings.",
      "Not logged in. The observer recorded no new findings for this batch.",
      "Not logged in sessions were reviewed and the retry path documented.",
      // Reported on the second review round: a separator after the status is
      // not enough either, so the status must be the WHOLE response.
      "Not logged in — the observer recorded nothing new.",
      "Not logged in: sessions were reviewed and the retry path documented.",
      "Not logged in · the reboot window is documented in the runbook.",
    ];

    for (const prose of NARRATIVE) {
      it(`leaves prose alone: ${prose.slice(0, 45)}…`, () => {
        expect(isAuthFailureObserverOutput(prose)).toBe(false);
      });
    }

    it("still leaves XML alone", () => {
      expect(isAuthFailureObserverOutput("<observation><title>Not logged in</title></observation>")).toBe(false);
    });
  });

  describe("isTransportFailureObserverOutput (#3752)", () => {
    it("classifies the CLI error the child returns instead of crashing", () => {
      // Verbatim from the issue report.
      expect(
        isTransportFailureObserverOutput(
          "API Error: Connection refused - a firewall or proxy may be blocking it (ConnectionRefused)",
        ),
      ).toBe(true);
    });

    it("classifies the common transport surfaces", () => {
      expect(isTransportFailureObserverOutput("connect ECONNREFUSED 127.0.0.1:443")).toBe(true);
      expect(isTransportFailureObserverOutput("getaddrinfo ENOTFOUND api.anthropic.com")).toBe(true);
      expect(isTransportFailureObserverOutput("fetch failed")).toBe(true);
      expect(isTransportFailureObserverOutput("Error: socket hang up ECONNRESET")).toBe(true);
      expect(isTransportFailureObserverOutput("API Error: 503 Service Unavailable")).toBe(true);
      expect(isTransportFailureObserverOutput("Request failed with 502")).toBe(true);
    });

    // A false positive requeues the batch AND pauses the generator, so the
    // detector has to stay off observer narrative that merely discusses network
    // failure — exactly the kind of thing this project's own observations say.
    it("does not classify observer prose that merely talks about connectivity", () => {
      expect(
        isTransportFailureObserverOutput(
          "Traced the flake to a proxy that drops idle sockets; the retry now handles the connection reset.",
        ),
      ).toBe(false);
      expect(isTransportFailureObserverOutput("No observations to record.")).toBe(false);
      expect(isTransportFailureObserverOutput("")).toBe(false);
      expect(isTransportFailureObserverOutput(null)).toBe(false);
    });

    it("does not steal XML output", () => {
      expect(
        isTransportFailureObserverOutput("<observation><title>fetch failed on cold start</title></observation>"),
      ).toBe(false);
    });

    // 401/403 must keep reaching the auth branch, which gives the user a /login
    // remediation instead of retrying against a provider that will keep refusing.
    it("leaves authentication failures to the auth detector", () => {
      expect(isTransportFailureObserverOutput("API Error: 401 Unauthorized")).toBe(false);
      expect(isTransportFailureObserverOutput("Authentication failed. Please run /login to authenticate.")).toBe(false);
    });
  });

  describe("isTransportFailureObserverOutput rejects narrative (review on #3752)", () => {
    // The three cases the reviewer reproduced. Each contains a transport term
    // that an unanchored search matched, and each is an ordinary completed
    // observation — confirming it is correct, requeueing it is a retry loop.
    const NARRATIVES = [
      "The observer noted that fetch failed during the previous deploy and the rollback restored service.",
      "The observer documented ECONNRESET on the idle pool and the fix that followed.",
      "The observer recorded that the upstream returned HTTP 503 for four minutes.",
    ];

    for (const prose of NARRATIVES) {
      it(`does not classify: ${prose.slice(0, 44)}…`, () => {
        expect(isTransportFailureObserverOutput(prose)).toBe(false);
      });
    }

    it("still classifies the same terms when they lead the response", () => {
      expect(isTransportFailureObserverOutput("fetch failed")).toBe(true);
      expect(isTransportFailureObserverOutput("ECONNRESET")).toBe(true);
      expect(isTransportFailureObserverOutput("HTTP 503 Service Unavailable")).toBe(true);
      expect(isTransportFailureObserverOutput("503 Service Unavailable")).toBe(true);
      expect(isTransportFailureObserverOutput("socket hang up")).toBe(true);
    });

    it("does not classify a narrative that merely opens with the word error", () => {
      expect(
        isTransportFailureObserverOutput("Error handling in the fetch layer was reviewed; no changes were needed."),
      ).toBe(false);
    });
  });

  describe("isTransportFailureObserverOutput separates envelope from diagnosis (review on #3752)", () => {
    // `API Error:` is what the CLI prefixes to everything it failed at. It fronts
    // a dead socket and a rejected request the same way, and the two want
    // opposite handling: the transport branch resets the claimed batch to pending
    // and aborts the session for a later retry, which for a request the server
    // understood and refused is a loop that never terminates.
    const PERSISTENT = [
      "API Error: 400 Bad Request",
      "API Error: invalid model",
      "API Error: model not found: claude-nonexistent",
      "HTTP error: 404 Not Found",
      'Request error: unsupported parameter "max_tokens"',
      "API Error: 422 Unprocessable Entity",
    ];

    for (const output of PERSISTENT) {
      it(`does not requeue a persistent failure: ${output}`, () => {
        expect(isTransportFailureObserverOutput(output)).toBe(false);
      });
    }

    // The same envelope, now naming a condition that means the request never got
    // an answer. These must still requeue.
    const TRANSPORT = [
      "API Error: Connection refused - a firewall or proxy may be blocking it (ConnectionRefused)",
      "API Error: fetch failed",
      "API Error: socket hang up",
      "HTTP error: ETIMEDOUT",
      "Request error: getaddrinfo ENOTFOUND api.anthropic.com",
      "API Error: TLS handshake failed",
      "API Error: 503 Service Unavailable",
      "Request error: 502",
    ];

    for (const output of TRANSPORT) {
      it(`still requeues: ${output}`, () => {
        expect(isTransportFailureObserverOutput(output)).toBe(true);
      });
    }

    // The nouns that ARE the condition need no separate diagnosis — but they do
    // have to be reporting an error rather than naming one.
    it("keeps the self-describing envelopes free of a condition requirement", () => {
      expect(isTransportFailureObserverOutput("Fetch error: upstream closed")).toBe(true);
      expect(isTransportFailureObserverOutput("Network error")).toBe(true);
      expect(isTransportFailureObserverOutput("Connection error - ECONNRESET")).toBe(true);
      expect(isTransportFailureObserverOutput("Connection error: peer reset the stream")).toBe(true);
    });

    // Anchoring does not save the self-describing envelopes: this prose STARTS
    // with the token. Reported on the first round of this branch, and the whole
    // reason the report test exists.
    const ENVELOPE_PROSE = [
      "Connection error handling was reviewed; no changes were needed.",
      "Network error recovery is already covered by the retry wrapper.",
      "Fetch error paths were consolidated into one helper.",
      "API error handling for connection resets was reviewed.",
      "Request error messages now include the socket address.",
    ];

    for (const prose of ENVELOPE_PROSE) {
      it(`does not requeue completed prose: ${prose.slice(0, 40)}…`, () => {
        expect(isTransportFailureObserverOutput(prose)).toBe(false);
      });
    }

    // Punctuation does not make an envelope a report — the narrative can be
    // punctuated too. Reported on this branch after the rebase; the unpunctuated
    // list above was the whole test, so a colon walked straight through it.
    const PUNCTUATED_ENVELOPE_PROSE = [
      "Network error: recovery is already covered by the retry wrapper",
      "Connection error: handling was reviewed, and no changes were needed",
      "Fetch error: paths were consolidated into one helper",
      "Network error: connection handling is being refactored this sprint",
    ];

    for (const prose of PUNCTUATED_ENVELOPE_PROSE) {
      it(`does not requeue punctuated prose: ${prose.slice(0, 40)}…`, () => {
        expect(isTransportFailureObserverOutput(prose)).toBe(false);
      });
    }

    // The API and bare-`Error:` families had the same hole, and a network
    // condition did not close it: the generic noun the prose is *about* is the
    // same noun the condition list is made of.
    const PUNCTUATED_ENVELOPE_PROSE_WITH_CONDITION = [
      "API Error: connection handling was reviewed",
      "HTTP error: the socket timeout has been raised to 30s",
      "Request error: proxy support was added to the client",
      "Error: connection pooling is now handled by the driver",
    ];

    for (const prose of PUNCTUATED_ENVELOPE_PROSE_WITH_CONDITION) {
      it(`does not requeue an explained condition: ${prose.slice(0, 40)}…`, () => {
        expect(isTransportFailureObserverOutput(prose)).toBe(false);
      });
    }

    // The 5xx path is independent of all of this, which is what makes the clause
    // test affordable on the API family: a real server failure is still caught
    // however its prose reads.
    it("still reports a 5xx behind an API envelope, clause or not", () => {
      expect(isTransportFailureObserverOutput("API Error: 503 Service Unavailable, the gateway is down")).toBe(true);
      expect(isTransportFailureObserverOutput("Request error: 502")).toBe(true);
    });

    // …and the clause test must not swallow a real failure that happens to be
    // written as one. A concrete failure word re-admits it; a generic network
    // noun deliberately does not, since that is what the prose above is made of.
    it("still reports a clause that names a concrete failure", () => {
      expect(isTransportFailureObserverOutput("Connection error: the connection was reset by peer")).toBe(true);
      expect(isTransportFailureObserverOutput("Network error: the provider is unreachable")).toBe(true);
      expect(isTransportFailureObserverOutput("Fetch error: the request has timed out")).toBe(true);
    });

    // A 4xx must not slip through on the strength of an unrelated number.
    it("does not treat a 4xx as retryable because a 5xx-shaped number appears later", () => {
      expect(isTransportFailureObserverOutput("API Error: 400 Bad Request")).toBe(false);
      expect(isTransportFailureObserverOutput("API Error: 429 Too Many Requests")).toBe(false);
    });
  });

  // #3460 (danemil): CLI stream cuts and deadlines that the anchored detector

  // missed. Each was classified prose, so its claimed batch was confirmed away.

  describe("isTransportFailureObserverOutput — CLI stream cuts and deadlines (#3460)", () => {
    const cliFailures = [
      "API Error: Connection closed mid-response. The response above may be incomplete.",
      "API Error: Connection closed mid-response",
      "Connection closed mid-response. The response above may be incomplete.",
      "API ERROR:   Connection   Closed\n  Mid-Response.",
      "API Error: Request timed out.",
      "Request error: request timed out",
      "API Error: premature close",
      "Error: premature close",
      "Error: stream ended unexpectedly",
    ];
    for (const output of cliFailures) {
      it(`preserves the batch for: ${output.replace(/\s+/g, " ").slice(0, 60)}`, () => {
        expect(isTransportFailureObserverOutput(output)).toBe(true);
      });
    }

    // The same words inside an observer's narrative must stay prose: a false
    // positive requeues completed work and pauses the generator.
    const prose = [
      "The Read tool failed with ECONNRESET while fetching the config file.",
      "Connection closed mid-response handling was reviewed and is covered by the retry wrapper.",
      "The observed test run showed the stream ended unexpectedly; the retry wrapper now handles it.",
      "API Error: request timed out handling was added to the retry wrapper",
      "Request timed out errors are now retried with backoff.",
    ];
    for (const output of prose) {
      it(`leaves prose alone: ${output.slice(0, 50)}…`, () => {
        expect(isTransportFailureObserverOutput(output)).toBe(false);
      });
    }

    it("does not steal XML that mentions a dropped connection", () => {
      expect(
        isTransportFailureObserverOutput(
          "<observation><title>Connection closed mid-response in the retry path</title></observation>",
        ),
      ).toBe(false);
      expect(isTransportFailureObserverOutput('<skip_summary reason="premature close in observed code"/>')).toBe(false);
    });
  });

  describe("describeObserverOutputShape and formatEmptyOutputReason (#3454)", () => {
    it("returns no-content-blocks for null", () => {
      const r = describeObserverOutputShape(null);
      expect(r.shape).toBe("no-content-blocks");
      expect(r.blockKinds).toEqual([]);
      expect(formatEmptyOutputReason(r)).toBe("no-content-blocks");
    });

    it("returns no-content-blocks for undefined", () => {
      const r = describeObserverOutputShape(undefined);
      expect(r.shape).toBe("no-content-blocks");
      expect(formatEmptyOutputReason(r)).toBe("no-content-blocks");
    });

    it("returns unrecognized-content for a plain object", () => {
      const r = describeObserverOutputShape({});
      expect(r.shape).toBe("unrecognized-content");
      expect(r.blockKinds).toEqual([]);
      expect(formatEmptyOutputReason(r)).toBe("unrecognized-content");
    });

    it("returns unrecognized-content for a number", () => {
      const r = describeObserverOutputShape(42);
      expect(r.shape).toBe("unrecognized-content");
    });

    it("returns no-content-blocks for an empty array", () => {
      const r = describeObserverOutputShape([]);
      expect(r.shape).toBe("no-content-blocks");
      expect(r.blockKinds).toEqual([]);
    });

    it("returns text for a non-blank string", () => {
      const r = describeObserverOutputShape("<observation/>");
      expect(r.shape).toBe("text");
      expect(r.blockKinds).toEqual([]);
      expect(formatEmptyOutputReason(r)).toBeUndefined();
    });

    it("returns blank-text for whitespace string", () => {
      const r = describeObserverOutputShape("   ");
      expect(r.shape).toBe("blank-text");
      expect(formatEmptyOutputReason(r)).toBe("blank-text");
    });

    it("returns text for array with non-blank text block", () => {
      const r = describeObserverOutputShape([{ type: "text", text: "hello" }]);
      expect(r.shape).toBe("text");
      expect(r.blockKinds).toEqual(["text"]);
      expect(formatEmptyOutputReason(r)).toBeUndefined();
    });

    it("returns blank-text for array with blank text block", () => {
      const r = describeObserverOutputShape([{ type: "text", text: "" }]);
      expect(r.shape).toBe("blank-text");
      expect(r.blockKinds).toEqual(["text"]);
      expect(formatEmptyOutputReason(r)).toBe("blank-text");
    });

    it("returns non-text-blocks-only(tool_use) for tool_use block", () => {
      const r = describeObserverOutputShape([{ type: "tool_use", name: "bash", input: {} }]);
      expect(r.shape).toBe("non-text-blocks-only");
      expect(r.blockKinds).toEqual(["tool_use"]);
      expect(formatEmptyOutputReason(r)).toBe("non-text-blocks-only(tool_use)");
    });

    it("returns non-text-blocks-only(thinking,tool_use) for mixed non-text blocks", () => {
      const r = describeObserverOutputShape([
        { type: "thinking", thinking: "thought" },
        { type: "tool_use", name: "bash", input: {} },
      ]);
      expect(r.shape).toBe("non-text-blocks-only");
      expect(r.blockKinds).toEqual(["thinking", "tool_use"]);
      expect(formatEmptyOutputReason(r)).toBe("non-text-blocks-only(thinking,tool_use)");
    });

    it('whitelist boundary: unknown type becomes "other" and output contains no input substring', () => {
      const malicious = "wat-<script>alert(1)</script>";
      const r = describeObserverOutputShape([{ type: malicious }]);
      expect(r.shape).toBe("non-text-blocks-only");
      expect(r.blockKinds).toEqual(["other"]);
      const reason = formatEmptyOutputReason(r);
      expect(reason).toBe("non-text-blocks-only(other)");
      expect(reason).not.toContain(malicious);
    });

    it("totality: nested array [[]]] does not throw", () => {
      expect(() => describeObserverOutputShape([[]])).not.toThrow();
    });

    it("totality: array with null element does not throw", () => {
      expect(() => describeObserverOutputShape([null])).not.toThrow();
      const r = describeObserverOutputShape([null]);
      expect(r.blockKinds).toContain("other");
    });

    it("totality: array of primitives does not throw", () => {
      expect(() => describeObserverOutputShape([1, "raw", true, undefined])).not.toThrow();
      const r = describeObserverOutputShape([1, "raw", true, undefined]);
      expect(r.blockKinds).toEqual(["other"]);
    });

    it("totality: array with plain object (no type) does not throw", () => {
      expect(() => describeObserverOutputShape([{}])).not.toThrow();
      const r = describeObserverOutputShape([{}]);
      expect(r.blockKinds).toContain("other");
    });

    it("totality: block with throwing type getter does not throw", () => {
      const evil = Object.defineProperty({}, "type", {
        get() {
          throw new Error("boom");
        },
      });
      expect(() => describeObserverOutputShape([evil])).not.toThrow();
      const r = describeObserverOutputShape([evil]);
      expect(r.blockKinds).toContain("other");
    });

    it("totality: block with throwing text getter does not throw (Preservation Invariant 2)", () => {
      const block = Object.defineProperties(
        {},
        {
          type: {
            get() {
              return "text";
            },
            enumerable: true,
          },
          text: {
            get() {
              throw new Error("boom");
            },
            enumerable: true,
          },
        },
      );
      expect(() => describeObserverOutputShape([block])).not.toThrow();
      const r = describeObserverOutputShape([block]);
      expect(r.blockKinds).toContain("text");
      expect(r.shape).toBe("blank-text");
    });
  });
});

describe("parse-schema-drift.test.ts", () => {
  // #3461: an observation written in tags outside the schema (<kind>/<detail>

  // instead of <type>/<title>) is still salvaged into a row, but the parser now

  // says so, so the worker can correct the turn instead of letting the model copy it.

  describe("parseAgentXml schema-drift flag (#3461)", () => {
    beforeAll(() => {
      ModeManager.getInstance().loadMode("code");
    });

    it("flags the unknown tags of a salvaged block, and still returns its row", () => {
      const result = parseAgentXml(
        "<observation><kind>bugfix</kind><detail>Fixed the retry loop</detail></observation>",
      );
      expect(result.valid).toBe(true);
      if (!result.valid) return;
      expect(result.observations).toHaveLength(1);
      expect(result.schemaDrift).toEqual(["detail", "kind"]);
    });

    it("does not flag a block written in the schema", () => {
      const result = parseAgentXml(
        "<observation><type>bugfix</type><title>Fixed it</title><narrative>n</narrative></observation>",
      );
      expect(result.valid).toBe(true);
      if (!result.valid) return;
      expect(result.schemaDrift).toBeUndefined();
    });

    it("does not flag an extra tag beside the schema's own fields (nothing was salvaged)", () => {
      const result = parseAgentXml(
        "<observation><type>bugfix</type><title>Fixed it</title><severity>high</severity></observation>",
      );
      expect(result.valid).toBe(true);
      if (!result.valid) return;
      expect(result.schemaDrift).toBeUndefined();
    });

    it("matches tags case-insensitively, like the rest of the parser", () => {
      const result = parseAgentXml("<observation><Kind>bugfix</Kind><Detail>Fixed</Detail></observation>");
      expect(result.valid).toBe(true);
      if (!result.valid) return;
      expect(result.schemaDrift).toEqual(["detail", "kind"]);
    });

    it("leaves a content-free block invalid: there is nothing to salvage", () => {
      expect(parseAgentXml("<observation><kind></kind></observation>").valid).toBe(false);
    });
  });
});

describe("parser-character-references.test.ts", () => {
  function observation(raw: string) {
    const manager = ModeManager.getInstance();
    const state = manager as unknown as {
      activeMode: unknown;
      activeModeId: unknown;
    };
    const previousMode = state.activeMode;
    const previousModeId = state.activeModeId;
    try {
      manager.loadMode("code");
      const result = parseAgentXml(raw);
      if (!result.valid || result.observations.length !== 1) throw new Error("Expected one observation");
      return result.observations[0];
    } finally {
      state.activeMode = previousMode;
      state.activeModeId = previousModeId;
    }
  }

  describe("XML character references at the observer boundary", () => {
    it("decodes field and array values after extracting the XML markup", () => {
      const result = observation(`<observation><type>discovery</type>
      <title>Quotes &quot;double&quot; and &apos;single&apos;</title>
      <subtitle>A &amp; B</subtitle><narrative>x &lt; y &gt; z</narrative>
      <facts><fact>Literal &amp;lt;tag&amp;gt;</fact></facts>
      <files_read><file>src/A&amp;B.ts</file></files_read>
      <files_modified><file>src/&#x65E5;&#26412;.ts</file></files_modified>
    </observation>`);
      expect(result.title).toBe("Quotes \"double\" and 'single'");
      expect(result.subtitle).toBe("A & B");
      expect(result.narrative).toBe("x < y > z");
      expect(result.facts).toEqual(["Literal &lt;tag&gt;"]);
      expect(result.files_read).toEqual(["src/A&B.ts"]);
      expect(result.files_modified).toEqual(["src/日本.ts"]);
    });
    it("restores the real file name used by native file context lookup", () => {
      const store = new SessionStore(":memory:");
      try {
        const sid = store.createSDKSession("content", "project", "prompt");
        store.ensureMemorySessionIdRegistered(sid, "memory");
        const parsed = observation(
          "<observation><type>discovery</type><title>A &amp; B</title><files_read><file>src/A&amp;B.ts</file></files_read></observation>",
        );
        const saved = store.storeObservation("memory", "project", parsed, 1).id;
        expect(
          getObservationsByFilePath(store.db, "src/A&B.ts", {
            projects: ["project"],
          }).map((row) => row.id),
        ).toEqual([saved]);
      } finally {
        store.close();
      }
    });
    it("preserves encoded edge whitespace in real file names", () => {
      const store = new SessionStore(":memory:");
      try {
        for (const [encoded, path] of [
          ["src/edge.ts&#32;", "src/edge.ts "],
          ["&#32;src/edge.ts", " src/edge.ts"],
          ["src/inside&#32;space.ts", "src/inside space.ts"],
        ]) {
          const sdkId = store.createSDKSession(encoded, "project", "prompt");
          store.ensureMemorySessionIdRegistered(sdkId, encoded);
          const parsed = observation(
            `<observation><type>discovery</type><title>File</title><files_read><file>  ${encoded}  </file></files_read></observation>`,
          );
          expect(parsed.files_read).toEqual([path]);
          const saved = store.storeObservation(encoded, "project", parsed, 1).id;
          expect(
            getObservationsByFilePath(store.db, path, {
              projects: ["project"],
            }).map((row) => row.id),
          ).toEqual([saved]);
        }
      } finally {
        store.close();
      }
    });
    it("decodes summary fields and quoted skip reasons without double-decoding", () => {
      const summary = parseAgentXml(
        "<summary><request>Ship &amp; verify &#x1F642;</request><learned>&lt;tag&gt; is text</learned></summary>",
      );
      expect(summary.valid && summary.summary?.request).toBe("Ship & verify 🙂");
      expect(summary.valid && summary.summary?.learned).toBe("<tag> is text");
      const skip = parseAgentXml('<skip_summary reason="Already &quot;done&quot; &amp;lt;literal&amp;gt;"/>');
      expect(skip.valid && skip.summary?.skip_reason).toBe('Already "done" &lt;literal&gt;');
    });
    it("rejects summaries whose decoded content is only whitespace", () => {
      for (const field of ["request", "investigated", "learned", "completed", "next_steps"]) {
        for (const whitespace of ["&#32;", "&#x20;", "&#9;&#10;&#13;", " &#32;\n&#x20; "]) {
          const result = parseAgentXml(`<summary><${field}>${whitespace}</${field}></summary>`);
          expect(result.valid).toBe(false);
        }
      }
    });
    it("omits decoded whitespace-only array entries before native storage", () => {
      const store = new SessionStore(":memory:");
      try {
        const sid = store.createSDKSession("blank-array-content", "project", "prompt");
        store.ensureMemorySessionIdRegistered(sid, "blank-array-memory");
        const parsed = observation(`<observation><type>discovery</type><title>Recorded a finding</title>
        <facts><fact>  </fact><fact>&#32;&#9;&#10;</fact><fact>Useful fact</fact></facts>
        <files_read><file>&#32;</file><file>src/edge.ts&#32;</file></files_read>
      </observation>`);
        store.storeObservation("blank-array-memory", "project", parsed, 1);
        const row = store.db.query("SELECT facts, files_read FROM observations").get() as {
          facts: string;
          files_read: string;
        };
        expect(JSON.parse(row.facts)).toEqual(["Useful fact"]);
        expect(JSON.parse(row.files_read)).toEqual(["src/edge.ts "]);
      } finally {
        store.close();
      }
    });

    it("preserves encoded whitespace around meaningful summary content", () => {
      const result = parseAgentXml(
        "<summary><request>&#32;Fix the bug&#32;</request><learned>&#9;&#10;</learned></summary>",
      );
      expect(result.valid).toBe(true);
      if (result.valid) {
        expect(result.summary?.request).toBe(" Fix the bug ");
        expect(result.summary?.learned).toBeNull();
      }
    });
    it("retains ordinary unescaped values and undeclared names as before", () => {
      const state = ModeManager.getInstance() as unknown as {
        activeMode: unknown;
        activeModeId: unknown;
      };
      const previousMode = state.activeMode;
      const previousModeId = state.activeModeId;
      const parsed = observation(
        "<observation><type>discovery</type><title>A & B &unknown;</title><facts><fact>Plain fact</fact></facts></observation>",
      );
      expect(parsed.title).toBe("A & B &unknown;");
      expect(parsed.facts).toEqual(["Plain fact"]);
      expect(
        observation("<observation><type>discovery</type><title>&#0; &#x110000; &#xD800;</title></observation>").title,
      ).toBe("&#0; &#x110000; &#xD800;");
      expect(
        observation("<observation><type>discovery</type><title><![CDATA[&amp;]]></title></observation>").title,
      ).toBe("<![CDATA[&amp;]]>");
      expect(state.activeMode).toBe(previousMode);
      expect(state.activeModeId).toBe(previousModeId);
      expect(() => observation("invalid XML")).toThrow("Expected one observation");
      expect(state.activeMode).toBe(previousMode);
      expect(state.activeModeId).toBe(previousModeId);
    });
  });
});

describe("parser-literal-markup.test.ts", () => {
  const state = ModeManager.getInstance() as unknown as {
    activeMode: unknown;
    activeModeId: unknown;
  };

  let previousMode: unknown;

  let previousModeId: unknown;

  beforeEach(() => {
    previousMode = state.activeMode;
    previousModeId = state.activeModeId;
    ModeManager.getInstance().loadMode("code");
  });

  afterEach(() => {
    state.activeMode = previousMode;
    state.activeModeId = previousModeId;
  });

  describe("observer XML literal markup", () => {
    it("retains a whole observation when its narrative documents a closing observation tag", () => {
      const narrative = "<![CDATA[Before </observation> <title>example</title> after]]>";
      const parsed = parseAgentXml(
        `<observation><type>discovery</type><title>Parser behavior</title><narrative>${narrative}</narrative><facts><fact>The text continues.</fact></facts></observation>`,
      );
      expect(parsed.valid).toBe(true);
      if (!parsed.valid) throw new Error("Expected observation");
      expect(parsed.observations).toHaveLength(1);
      expect(parsed.observations[0]).toMatchObject({
        title: "Parser behavior",
        narrative,
        facts: ["The text continues."],
      });
      const store = new SessionStore(":memory:");
      try {
        const session = store.getOrCreateManualSession("literal-markup");
        const { id } = store.storeObservation(session, "literal-markup", parsed.observations[0], 1);
        expect(store.getObservationById(id)).toMatchObject({
          narrative,
          facts: JSON.stringify(["The text continues."]),
        });
      } finally {
        store.close();
      }
    });

    it("retains summary fields that document their own closing tags", () => {
      const learned = "<![CDATA[Do not end at </learned> or </summary>.]]>";
      const parsed = parseAgentXml(
        `<summary><request>Explain the parser</request><learned>${learned}</learned><completed>Documented</completed></summary>`,
      );
      expect(parsed.valid).toBe(true);
      if (!parsed.valid) throw new Error("Expected summary");
      expect(parsed.summary).toMatchObject({ learned, completed: "Documented" });
    });

    it("keeps literal array closers inside their original fact", () => {
      const fact = "<![CDATA[Keep </fact> and </facts> literal.]]>";
      const parsed = parseAgentXml(
        `<observation><type>discovery</type><title>Fact syntax</title><facts><fact>${fact}</fact><fact>Another fact</fact></facts></observation>`,
      );
      expect(parsed.valid).toBe(true);
      if (!parsed.valid) throw new Error("Expected observation");
      expect(parsed.observations[0].facts).toEqual([fact, "Another fact"]);
    });

    it("ignores commented document and field examples when choosing actual content", () => {
      const parsed = parseAgentXml(
        "<!-- <summary><request>Example only</request></summary> --><observation><type>discovery</type><!-- <title>Old title</title> --><title>Actual title</title></observation>",
      );
      expect(parsed.valid).toBe(true);
      if (!parsed.valid) throw new Error("Expected observation");
      expect(parsed.summary).toBeNull();
      expect(parsed.observations.map((row) => row.title)).toEqual(["Actual title"]);
    });

    it("does not let a literal closing tag complete an unfinished observation", () => {
      const raw = "<observation><title>X</title><narrative><![CDATA[Literal </observation>]]>";
      expect(parseAgentXml(raw)).toEqual({ valid: false });
      expect(hasUnfinishedObservationBlock(raw)).toBe(true);
    });

    it("keeps an observation whose text mentions an unterminated comment or CDATA opener", () => {
      const narrative = "Parser now skips <!-- markers in templates.";
      const raw = `<observation><type>discovery</type><title>HTML comments</title><narrative>${narrative}</narrative><facts><fact>Also <![CDATA[ openers</fact></facts></observation>`;
      const parsed = parseAgentXml(raw);
      expect(parsed.valid).toBe(true);
      if (!parsed.valid) throw new Error("Expected observation");
      expect(parsed.observations).toHaveLength(1);
      expect(parsed.observations[0]).toMatchObject({
        title: "HTML comments",
        narrative,
      });
      expect(parsed.observations[0].facts).toEqual(["Also <![CDATA[ openers"]);
      expect(hasUnfinishedObservationBlock(raw)).toBe(false);
    });
    it("keeps separate observations when a bare opener precedes a later comment", () => {
      const first = "Parser skips <!-- markers in templates.";
      const second = "Keep <!-- example --> in documentation.";
      const raw =
        "<observation><type>discovery</type><title>First</title>" +
        `<narrative>${first}</narrative><facts><fact>First fact</fact></facts></observation>` +
        "<observation><type>bugfix</type><title>Second</title>" +
        `<narrative>${second}</narrative><facts><fact>Second fact</fact></facts></observation>`;
      const parsed = parseAgentXml(raw);
      expect(parsed.valid).toBe(true);
      if (!parsed.valid) throw new Error("Expected observations");
      expect(
        parsed.observations.map((row) => ({
          type: row.type,
          title: row.title,
          narrative: row.narrative,
          facts: row.facts,
        })),
      ).toEqual([
        {
          type: "discovery",
          title: "First",
          narrative: first,
          facts: ["First fact"],
        },
        {
          type: "bugfix",
          title: "Second",
          narrative: second,
          facts: ["Second fact"],
        },
      ]);
      expect(hasUnfinishedObservationBlock(raw)).toBe(false);
      const store = new SessionStore(":memory:");
      try {
        const session = store.getOrCreateManualSession("comment-boundaries");
        const stored = parsed.observations.map((row) => {
          const { id } = store.storeObservation(session, "comment-boundaries", row, 1);
          return store.getObservationById(id);
        });
        expect(stored.map((row) => [row?.title, row?.narrative, row?.facts])).toEqual([
          ["First", first, JSON.stringify(["First fact"])],
          ["Second", second, JSON.stringify(["Second fact"])],
        ]);
      } finally {
        store.close();
      }
    });

    it("preserves valid comment and CDATA boundaries across separate records", () => {
      const first = "<![CDATA[Before <!-- opener and </observation> <observation> after]]>";
      const second = "<!-- Example </observation> <observation> --> actual text";
      const raw =
        "<!-- <observation><title>Example only</title></observation> -->" +
        `<observation><title>First</title><narrative>${first}</narrative></observation>` +
        `<observation><title>Second</title><narrative>${second}</narrative></observation>`;
      const parsed = parseAgentXml(raw);
      expect(parsed.valid).toBe(true);
      if (!parsed.valid) throw new Error("Expected observations");
      expect(parsed.observations.map((row) => [row.title, row.narrative])).toEqual([
        ["First", first],
        ["Second", second],
      ]);
      expect(hasUnfinishedObservationBlock(raw)).toBe(false);
    });

    it("does not let a later comment close an unfinished second record", () => {
      const raw =
        "<observation><title>First</title><narrative>Skips <!-- markers</narrative></observation>" +
        "<observation><title>Second</title><narrative><!-- example </observation> --></narrative>";
      const parsed = parseAgentXml(raw);
      expect(parsed.valid).toBe(true);
      if (!parsed.valid) throw new Error("Expected completed first observation");
      expect(parsed.observations.map((row) => [row.title, row.narrative])).toEqual([["First", "Skips <!-- markers"]]);
      expect(hasUnfinishedObservationBlock(raw)).toBe(true);
    });
  });
});

describe("parser-tag-whitespace.test.ts", () => {
  const modeState = ModeManager.getInstance() as unknown as {
    activeMode: unknown;
    activeModeId: unknown;
  };

  let previousMode: unknown;

  let previousModeId: unknown;

  beforeEach(() => {
    previousMode = modeState.activeMode;
    previousModeId = modeState.activeModeId;
    ModeManager.getInstance().loadMode("code");
  });

  afterEach(() => {
    modeState.activeMode = previousMode;
    modeState.activeModeId = previousModeId;
  });

  const observation =
    "<observation><type>bugfix</type><title>Retain the result</title><subtitle>Schema whitespace</subtitle><narrative>A complete explanation.</narrative><facts><fact>One &amp; two</fact></facts><concepts><concept>how-it-works</concept></concepts><files_read><file>src/input.ts</file></files_read><files_modified><file>src/output.ts</file></files_modified></observation>";

  const padded = (raw: string, space: string, side: "open" | "close" | "both") =>
    raw.replace(/<(\/?)([a-z_]+)>/g, (tag, close, name) =>
      side === "both" || Boolean(close) === (side === "close") ? `<${close}${name}${space}>` : tag,
    );

  describe("XML whitespace before a tag delimiter", () => {
    for (const space of [" ", "\t", "\r", "\n", " \t\r\n"]) {
      for (const side of ["open", "close", "both"] as const) {
        it(`retains complete observations with ${JSON.stringify(space)} in ${side} tags`, () => {
          expect(parseAgentXml(padded(observation, space, side))).toEqual(parseAgentXml(observation));
        });
      }

      it(`retains summaries and notes with ${JSON.stringify(space)} in tags`, () => {
        const summary =
          "<summary><request>Fix parsing</request><investigated>Tag syntax</investigated><learned>Use XML whitespace</learned><completed>Corrected</completed><next_steps>Ship</next_steps><notes>Keep details &amp; examples</notes></summary>";
        expect(parseAgentXml(padded(summary, space, "both"))).toEqual(parseAgentXml(summary));
      });

      it(`distinguishes a complete reply from a cut tail with ${JSON.stringify(space)}`, () => {
        expect(hasUnfinishedObservationBlock(padded(observation, space, "both"))).toBe(false);
        expect(hasUnfinishedObservationBlock(observation + `<observation${space}><title>Unfinished`)).toBe(true);
      });
    }

    it("preserves the final restarted type and the stray-closer fallback", () => {
      const restarted = parseAgentXml(
        "<observation ><type >bugfix</parameter > <type\t>discovery</type\n><title >Actual title</title ></observation >",
      );
      expect(restarted.valid).toBe(true);
      if (!restarted.valid) throw new Error("Expected complete observation");
      expect(restarted.observations[0].type).toBe("discovery");
      const stray = parseAgentXml(
        "<observation ><type >bugfix</parameter ><title >Actual title</title ></observation >",
      );
      expect(stray.valid).toBe(true);
      if (!stray.valid) throw new Error("Expected complete observation");
      expect(stray.observations[0].type).toBe("bugfix");
    });

    it("keeps padded closing tags in CDATA literal and persists all fields", () => {
      const narrative = "<![CDATA[Literal </observation > and </narrative\n> stay inside the note.]]>";
      const raw = `<observation ><type >discovery</type ><title >Delimiter examples</title ><narrative >${narrative}</narrative ><facts ><fact >A &amp; B</fact ></facts ></observation >`;
      const parsed = parseAgentXml(raw);
      expect(parsed.valid).toBe(true);
      if (!parsed.valid) throw new Error("Expected complete observation");
      expect(parsed.observations).toHaveLength(1);
      expect(hasUnfinishedObservationBlock(raw)).toBe(false);
      const store = new SessionStore(":memory:");
      try {
        const session = store.getOrCreateManualSession("tag-whitespace");
        const { id } = store.storeObservation(session, "tag-whitespace", parsed.observations[0], 1);
        expect(store.getObservationById(id)).toMatchObject({
          title: "Delimiter examples",
          narrative,
          facts: JSON.stringify(["A & B"]),
        });
      } finally {
        store.close();
      }
    });

    it("does not salvage type-only records as content", () => {
      expect(parseAgentXml("<observation ><type >bugfix</type ></observation >")).toEqual({ valid: false });
    });

    it("does not treat a commented padded closing tag as completion", () => {
      const raw = "<observation ><title >Incomplete</title ><!-- </observation > -->";
      expect(parseAgentXml(raw)).toEqual({ valid: false });
      expect(hasUnfinishedObservationBlock(raw)).toBe(true);
    });

    it("keeps the attachment label and no-attribute contracts", () => {
      const parsed = parseAgentXml(
        "<observation ><type >discovery</type ><title >Image</title ><attachments><attachment>event1_image1</attachment></attachments><ATTACHMENTS><attachment>event2_image1</attachment></ATTACHMENTS></observation >",
      );
      expect(parsed.valid).toBe(true);
      if (!parsed.valid) throw new Error("Expected complete observation");
      expect(parsed.observations[0].attachments).toEqual(["event1_image1"]);
      expect(parseAgentXml('<observation id="x"><title>Unsupported attributes</title></observation>')).toEqual({
        valid: false,
      });
    });

    for (const invalid of ["\u00a0", "\v", "\f", "\u2028"]) {
      it(`does not extend XML tag whitespace to ${JSON.stringify(invalid)}`, () => {
        expect(parseAgentXml(padded(observation, invalid, "both"))).toEqual({
          valid: false,
        });
      });
    }
  });
});

describe("prompt-unicode-truncation.test.ts", () => {
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  describe("observation truncation keeps Unicode scalar values intact", () => {
    it("does not split emoji when truncating individual tool fields", () => {
      const parts = buildObservationPromptParts(
        {
          id: 1,
          tool_name: "Read",
          tool_input: JSON.stringify("😀".repeat(300)),
          tool_output: JSON.stringify("😀".repeat(300)),
          created_at_epoch: 1,
        },
        200,
      );
      expect(parts.parameters).not.toMatch(loneSurrogate);
      expect(parts.outcome).not.toMatch(loneSurrogate);
      expect(parts.parameters).toContain("<elided chars=");
    });
  });
});

describe("prompts.test.ts", () => {
  const summaryMode = {
    prompts: {
      header_summary_checkpoint: "summary checkpoint",
      summary_instruction: "summarize the session",
      summary_context_label: "last assistant message",
      summary_format_instruction: "return summary XML",
      xml_summary_request_placeholder: "request",
      xml_summary_investigated_placeholder: "investigated",
      xml_summary_learned_placeholder: "learned",
      xml_summary_completed_placeholder: "completed",
      xml_summary_next_steps_placeholder: "next steps",
      xml_summary_notes_placeholder: "notes",
      summary_footer: "summary footer",
    },
  } as any;

  describe("buildObservationPrompt", () => {
    it("withholds native image bytes in whitespace-prefixed nested JSON while retaining the caption", () => {
      const bytes = "iVBORw0KGgo" + "A".repeat(4000);
      const output = {
        stdout:
          " \r\n\t" +
          JSON.stringify({
            content: [
              { type: "text", text: "Viewport ready" },
              { type: "image", data: bytes, mimeType: "image/png" },
            ],
          }),
      };
      const prompt = buildObservationPrompt({
        id: 1,
        tool_name: "Bash",
        tool_input: "{}",
        tool_output: JSON.stringify(output),
        created_at_epoch: Date.now(),
        cwd: "/repo",
      });
      expect(prompt).toContain("Viewport ready");
      expect(prompt).toContain("image data withheld from the observer");
      expect(prompt).not.toContain(bytes);
      const plain = {
        stdout: ' \r\n\t{ "image_url": "an ordinary field", "count": 3 }',
      };
      expect(stripImagePayloadsFromField(plain)).toBe(plain);
    });

    it("instructs the observer to avoid prose skip responses", () => {
      const prompt = buildObservationPrompt({
        id: 1,
        tool_name: "exec_command",
        tool_input: JSON.stringify({ cmd: "pwd" }),
        tool_output: JSON.stringify({ output: "/repo" }),
        created_at_epoch: Date.now(),
        cwd: "/repo",
      });

      expect(prompt).toContain(
        'Return either one or more <observation>...</observation> blocks, or <skip_summary reason="noise" />',
      );
      expect(prompt).toContain(
        "Concrete debugging findings from logs, queue state, database rows, session routing, or code-path inspection",
      );
      expect(prompt).toContain(
        'Never reply with an empty response, or with prose such as "Skipping", "No substantive tool executions"',
      );
      // The sentinel is the only no-op answer; anything else is re-asked once, then dropped.
      expect(prompt).toContain("Only <observation> blocks or the <skip_summary /> sentinel complete this tool use");
    });

    it("explains redaction markers only when the observed tool use carries one", () => {
      const base = {
        id: 1,
        tool_name: "Bash",
        tool_output: JSON.stringify({ output: "ok" }),
        created_at_epoch: Date.now(),
        cwd: "/repo",
      };
      const plain = buildObservationPrompt({
        ...base,
        tool_input: JSON.stringify({ command: "ls" }),
      });
      const redacted = buildObservationPrompt({
        ...base,
        tool_input: JSON.stringify({
          command: "curl -H 'Authorization: Bearer <redacted type='openai_key'/>'",
        }),
      });
      expect(plain).not.toContain("<redacted type='...'/>");
      expect(redacted).toContain(`If you see a "<redacted type='...'/>" marker`);
    });

    it("explains redacted markers in summary prompts", () => {
      const prompt = buildSummaryPrompt(
        {
          id: 1,
          memory_session_id: "memory-session-1",
          project: "/repo",
          user_prompt: "summarize",
          last_assistant_message: "Used <redacted type='openai_key'/> during setup.",
        },
        summaryMode,
      );

      expect(prompt).toContain("Used <redacted type='openai_key'/> during setup.");
      expect(prompt).toContain(`If you see a "<redacted type='...'/>" marker`);
      expect(prompt).toContain(
        "do not infer the literal value or copy the marker itself into generated memory content.",
      );
    });

    it("offers the skip sentinel, not silence, when there is nothing to summarize", () => {
      const prompt = buildSummaryPrompt(
        {
          id: 1,
          memory_session_id: "memory-session-1",
          project: "/repo",
          user_prompt: "summarize",
          last_assistant_message: "Nothing happened.",
        },
        summaryMode,
      );

      expect(prompt).toContain(
        'reply with exactly <skip_summary reason="nothing durable" /> instead of an empty response or prose',
      );
      expect(prompt).toContain("at least one of <investigated>, <learned>, <completed>, or <notes>");
      expect(prompt).toContain("Do not invent progress to fill fields; notes-only summaries are accepted.");
    });
  });

  // #5023: a fresh observer generation opens with the init or continuation

  // prompt, and the 100000-char generation budget is checked before its first

  // observation, so the user's request in it is bounded like one tool field.

  describe("framing prompts bound the user request (#5023)", () => {
    const CODE_MODE = JSON.parse(readFileSync(join(import.meta.dir, "../../modes/code.json"), "utf8")) as ModeConfig;
    const hugePrompt = "HEAD_SENTINEL" + "p".repeat(200_000) + "TAIL_SENTINEL";
    const userRequestOf = (prompt: string): string => prompt.match(/<user_request>([\s\S]*?)<\/user_request>/)![1];
    const templateChars = (build: (userPrompt: string) => string): number => build("").length;

    const builders: Array<[string, (userPrompt: string) => string]> = [
      ["buildInitPrompt", (userPrompt) => buildInitPrompt("repo", "content-5023", userPrompt, CODE_MODE)],
      ["buildContinuationPrompt", (userPrompt) => buildContinuationPrompt(userPrompt, 3, "content-5023", CODE_MODE)],
    ];

    it.each(builders)("%s keeps the head and tail of a 200k-char prompt within the field limit", (_name, build) => {
      const prompt = build(hugePrompt);
      const request = userRequestOf(prompt);
      expect(request.startsWith("HEAD_SENTINEL")).toBe(true);
      expect(request.endsWith("TAIL_SENTINEL")).toBe(true);
      expect(request).toContain(`original_size_chars="${hugePrompt.length}" reason="oversize"`);
      expect(request.length).toBeLessThanOrEqual(OBS_PROMPT_FIELD_MAX_CHARS);
      expect(prompt.length).toBeLessThanOrEqual(OBS_PROMPT_FIELD_MAX_CHARS + templateChars(build));
    });

    it.each(builders)("%s embeds a prompt within the limit unchanged", (_name, build) => {
      const fits = "q".repeat(OBS_PROMPT_FIELD_MAX_CHARS);
      expect(userRequestOf(build(fits))).toBe(fits);
    });
  });

  describe("buildObservationPrompt oversized field truncation (#2468)", () => {
    it("truncates an oversized outcome field with an elided marker, keeping head and tail", () => {
      const huge = "HEAD_SENTINEL" + "A".repeat(60_000) + "TAIL_SENTINEL";
      const prompt = buildObservationPrompt({
        id: 1,
        tool_name: "Read",
        tool_input: JSON.stringify({ file: "big.txt" }),
        tool_output: JSON.stringify({ content: huge }),
        created_at_epoch: Date.now(),
        cwd: "/repo",
      });

      expect(prompt).toContain("<elided");
      expect(prompt).toContain('reason="oversize"');
      // head and tail of the raw value are preserved
      expect(prompt).toContain("HEAD_SENTINEL");
      expect(prompt).toContain("TAIL_SENTINEL");
      // the oversized field is actually shrunk well below its raw 60k size
      expect(prompt.length).toBeLessThan(40_000);
    });

    it("leaves a small field untouched (no elided marker)", () => {
      const prompt = buildObservationPrompt({
        id: 2,
        tool_name: "exec_command",
        tool_input: JSON.stringify({ cmd: "pwd" }),
        tool_output: JSON.stringify({ output: "/repo" }),
        created_at_epoch: Date.now(),
        cwd: "/repo",
      });

      // The prompt always carries a static "<elided chars=... />" instruction line,
      // so assert on the actual truncation marker (reason="oversize") instead.
      expect(prompt).not.toContain('reason="oversize"');
    });
  });

  describe("buildObservationPrompt image-payload stripping (#3730)", () => {
    const BASE64 = "iVBORw0KGgoAAAANSUhEUg" + "A".repeat(200_000);

    it("withholds image bytes, preserves the caption and MIME, and stays below the truncation cap", () => {
      const toolOutput = JSON.stringify({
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
      });
      for (const toolName of ["mcp__claude-in-chrome__computer", "mcp__claude-in-chrome__browser_batch"]) {
        const prompt = buildObservationPrompt({
          id: 1,
          tool_name: toolName,
          tool_input: JSON.stringify({ action: "screenshot" }),
          tool_output: toolOutput,
          created_at_epoch: Date.now(),
          cwd: "/repo",
        });

        expect(/A{200,}/.test(prompt)).toBe(false);
        expect(prompt).not.toContain("iVBORw0KGgo");
        expect(prompt).toContain("Took a screenshot of the viewport");
        expect(prompt).toContain("image data withheld from the observer");
        expect(prompt).toContain("image/png");
        expect(prompt.length).toBeLessThan(2_000);
      }
    });

    it("strips images nested inside arrays and objects", () => {
      const prompt = buildObservationPrompt({
        id: 5,
        tool_name: "mcp__browser__batch",
        tool_input: JSON.stringify({
          steps: [{ shot: { type: "image", source: { data: BASE64 } } }],
        }),
        tool_output: JSON.stringify({
          results: {
            pages: [{ blocks: [{ type: "image", source: { data: BASE64 } }] }],
          },
        }),
        created_at_epoch: Date.now(),
        cwd: "/repo",
      });

      expect(/A{200,}/.test(prompt)).toBe(false);
    });

    it("strips an OpenAI-style inlined data: URL", () => {
      const prompt = buildObservationPrompt({
        id: 6,
        tool_name: "some_openai_tool",
        tool_input: JSON.stringify({}),
        tool_output: JSON.stringify({
          content: [
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64," + BASE64 },
            },
          ],
        }),
        created_at_epoch: Date.now(),
        cwd: "/repo",
      });

      expect(/A{200,}/.test(prompt)).toBe(false);
      expect(prompt).toContain("image data withheld from the observer");
    });

    it("leaves a plain http image URL alone — it is short and it carries signal", () => {
      const prompt = buildObservationPrompt({
        id: 7,
        tool_name: "some_openai_tool",
        tool_input: JSON.stringify({}),
        tool_output: JSON.stringify({
          content: [
            {
              type: "image_url",
              image_url: { url: "https://example.com/shot.png" },
            },
          ],
        }),
        created_at_epoch: Date.now(),
        cwd: "/repo",
      });

      expect(prompt).toContain("https://example.com/shot.png");
    });

    it("does not touch ordinary tool output", () => {
      const prompt = buildObservationPrompt({
        id: 8,
        tool_name: "exec_command",
        tool_input: JSON.stringify({ cmd: "pwd" }),
        tool_output: JSON.stringify({
          output: "/repo",
          type: "image_of_the_day",
        }),
        created_at_epoch: Date.now(),
        cwd: "/repo",
      });

      expect(prompt).toContain("/repo");
      expect(prompt).toContain("image_of_the_day");
      expect(prompt).not.toContain("withheld");
    });
  });

  describe("buildObservationPrompt keeps url-backed image sources (#3730 review)", () => {
    it("still elides an Anthropic source whose url is an inlined data: URL", () => {
      const prompt = buildObservationPrompt({
        id: 10,
        tool_name: "mcp__browser__shot",
        tool_input: JSON.stringify({}),
        tool_output: JSON.stringify({
          content: [
            {
              type: "image",
              source: {
                type: "url",
                url: "data:image/png;base64," + "A".repeat(100_000),
              },
            },
          ],
        }),
        created_at_epoch: Date.now(),
        cwd: "/repo",
      });

      expect(/A{200,}/.test(prompt)).toBe(false);
      expect(prompt).toContain("image data withheld from the observer");
    });

    it("elides an uppercase DATA: URI the same as lowercase data:", () => {
      const prompt = buildObservationPrompt({
        id: 11,
        tool_name: "mcp__browser__shot",
        tool_input: JSON.stringify({}),
        tool_output: JSON.stringify({
          content: [
            {
              type: "image",
              source: {
                type: "url",
                url: "DATA:image/png;base64," + "A".repeat(100_000),
              },
            },
          ],
        }),
        created_at_epoch: Date.now(),
        cwd: "/repo",
      });

      expect(/A{200,}/.test(prompt)).toBe(false);
      expect(prompt).toContain("image data withheld from the observer");
    });
  });

  describe("buildObservationPrompt strips the MCP image block shape", () => {
    // An MCP tool result carries the bytes on the block itself:
    // { type: 'image', data: '<base64>', mimeType } — no `source`, no `file`.
    const BASE64 = "/9j/4AAQSkZJRgABAQAAAQ" + "A".repeat(200_000);

    function mcpScreenshotOutcome() {
      return JSON.stringify({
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
      });
    }

    it("keeps no base64 run from an MCP image block, and says what it withheld", () => {
      const prompt = buildObservationPrompt({
        id: 12,
        tool_name: "mcp__cua_repl__js",
        tool_input: JSON.stringify({ code: "await tab.screenshot()" }),
        tool_output: mcpScreenshotOutcome(),
        created_at_epoch: Date.now(),
        cwd: "/repo",
      });

      expect(/A{200,}/.test(prompt)).toBe(false);
      expect(prompt).toContain("Browser tab: 1");
      expect(prompt).toContain("image data withheld from the observer");
      expect(prompt).toContain(String(BASE64.length));
      expect(prompt).toContain("image/png");
    });

    it("leaves an image block whose data is not a string alone", () => {
      const prompt = buildObservationPrompt({
        id: 13,
        tool_name: "mcp__cua_repl__js",
        tool_input: JSON.stringify({}),
        tool_output: JSON.stringify({
          content: [{ type: "image", data: { ref: "frame-1" } }],
        }),
        created_at_epoch: Date.now(),
        cwd: "/repo",
      });

      expect(prompt).toContain("frame-1");
      expect(prompt).not.toContain("image data withheld from the observer");
    });
  });

  describe("buildObservationPrompt elides an inlined data:image URL wherever it sits", () => {
    // A browser tool can return a screenshot as a plain string field of an
    // ordinary object — no content block around it.
    const BASE64 = "/9j/4AAQSkZJRgABAQAAAQ" + "A".repeat(200_000);

    function build(toolOutput: unknown) {
      return buildObservationPrompt({
        id: 14,
        tool_name: "mcp__cua_repl__js",
        tool_input: JSON.stringify({}),
        tool_output: JSON.stringify(toolOutput),
        created_at_epoch: Date.now(),
        cwd: "/repo",
      });
    }

    it("replaces the payload with a marker that keeps the mime type and byte count", () => {
      const prompt = build({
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

      expect(/A{200,}/.test(prompt)).toBe(false);
      expect(prompt).toContain(`data:image/jpeg;base64,<elided ${BASE64.length} bytes>`);
      expect(prompt).toContain("http://127.0.0.1:8765/");
      expect(prompt).toContain('"tabId": "1"');
    });

    it("elides an uppercase DATA: URL in a string the same way", () => {
      const prompt = build({ shots: ["DATA:image/png;base64," + BASE64] });

      expect(/A{200,}/.test(prompt)).toBe(false);
      expect(prompt).toContain(`<elided ${BASE64.length} bytes>`);
    });

    it("leaves a small data URL alone — an icon is cheap and may carry signal", () => {
      const icon = "data:image/png;base64," + "B".repeat(100);
      const prompt = build({ favicon: icon });

      expect(prompt).toContain(icon);
    });

    it("leaves a data URL that is not an image alone", () => {
      const prompt = build({
        note: "data:text/plain;base64," + "C".repeat(2_000),
      });

      expect(/C{2000}/.test(prompt)).toBe(true);
    });
  });

  describe("stripImagePayloadsFromField looks inside string values that are themselves JSON", () => {
    // A tool result can reach the observer serialized twice, or carry its
    // content blocks as JSON text inside a string field. The image is then not
    // an object in the parsed field, and no shape matched it.
    const BASE64 = "/9j/4AAQSkZJRgABAQAAAQ" + "A".repeat(200_000);
    const result = {
      content: [
        { type: "text", text: 'Browser tab: 1, Title: "katalog"' },
        { type: "image", data: BASE64, mimeType: "image/png" },
      ],
      isError: false,
    };

    it("strips inside a double-encoded field", () => {
      const field = JSON.stringify(JSON.stringify(result));
      const out = stripImagePayloadsFromField(field);

      expect(typeof out).toBe("string");
      expect(/A{200,}/.test(out as string)).toBe(false);
      const inner = JSON.parse(out as string);
      expect(inner.content[0].text).toContain("Browser tab: 1");
      expect(inner.content[1]).toMatchObject({
        type: "image",
        bytes: BASE64.length,
        mimeType: "image/png",
      });
    });

    it("strips inside a JSON string nested in an ordinary field, and re-serializes only that string", () => {
      const field = JSON.stringify({
        exitCode: 0,
        stdout: JSON.stringify(result),
      });
      const out = stripImagePayloadsFromField(field) as {
        exitCode: number;
        stdout: string;
      };

      expect(out.exitCode).toBe(0);
      expect(typeof out.stdout).toBe("string");
      expect(/A{200,}/.test(out.stdout)).toBe(false);
      expect(JSON.parse(out.stdout).content[0].text).toContain("Browser tab: 1");
    });

    it("returns the field it was given when a nested JSON string has no image in it", () => {
      const nested = JSON.stringify({
        rows: Array.from({ length: 40 }, (_, i) => ({ id: i, name: `row ${i}` })),
      });
      const parsedField = { stdout: nested };
      expect(stripImagePayloadsFromField(parsedField)).toBe(parsedField);

      const textField = JSON.stringify(parsedField);
      expect(stripImagePayloadsFromField(textField)).toBe(textField);
    });

    it("does not parse a short string", () => {
      const short = JSON.stringify({ type: "image", data: "abc" });
      const parsedField = { note: short };
      expect(short.length).toBeLessThan(256);
      expect(stripImagePayloadsFromField(parsedField)).toBe(parsedField);
    });

    it("leaves a long string that only looks like JSON alone", () => {
      const parsedField = { stdout: "{ not json " + "x".repeat(500) };
      expect(stripImagePayloadsFromField(parsedField)).toBe(parsedField);
    });
  });

  describe("stripImagePayloadsFromField is idempotent and bounded on the new shapes", () => {
    // A field is stripped twice: before the condense pass and again at prompt
    // build. The second pass must return what the first produced, unchanged.
    const BASE64 = "/9j/4AAQSkZJRgABAQAAAQ" + "A".repeat(200_000);
    const cases: Record<string, unknown> = {
      "MCP image block": {
        content: [{ type: "image", data: BASE64, mimeType: "image/png" }],
      },
      "data:image URL string": {
        screenshot: { tabId: "1", url: "data:image/jpeg;base64," + BASE64 },
      },
      "double-encoded field": JSON.stringify({
        content: [{ type: "image", data: BASE64 }],
      }),
    };

    for (const [name, payload] of Object.entries(cases)) {
      it(`a second pass leaves the ${name} as the first pass left it`, () => {
        const once = stripImagePayloadsFromField(JSON.stringify(payload));
        expect(once).not.toBe(JSON.stringify(payload));
        expect(stripImagePayloadsFromField(once)).toBe(once);
        expect(stripImagePayloadsFromField(JSON.stringify(once))).toBe(JSON.stringify(once));
      });
    }

    it("elides a data:image URL inside a nested JSON string", () => {
      const field = {
        stdout: JSON.stringify({
          tabId: "1",
          url: "data:image/png;base64," + BASE64,
        }),
      };
      const out = stripImagePayloadsFromField(field) as { stdout: string };

      expect(JSON.parse(out.stdout)).toEqual({
        tabId: "1",
        url: `data:image/png;base64,<elided ${BASE64.length} bytes>`,
      });
    });

    it("parses a nested JSON string only within the depth guard", () => {
      const image = JSON.stringify({ type: "image", data: BASE64 });
      const nest = (levels: number): unknown => {
        let node: unknown = image;
        for (let i = 0; i < levels; i++) node = { a: node };
        return node;
      };

      const shallow = nest(3);
      expect(stripImagePayloadsFromField(shallow)).not.toBe(shallow);
      const deep = nest(20);
      expect(stripImagePayloadsFromField(deep)).toBe(deep);
    });
  });

  describe("stripImagePayloadsFromField parses a nested JSON string only when it may hold an image", () => {
    const BASE64 = "/9j/4AAQSkZJRgABAQAAAQ" + "A".repeat(200_000);

    it("returns an image-free 300 KB JSON string untouched without parsing it", () => {
      // An accessibility tree mentions images in prose; that is not a payload.
      const rows = Array.from({ length: 3_000 }, (_, i) => ({
        id: i,
        text: `image Igor ${i}`,
        path: `/assets/${i}.png`,
      }));
      const nested = JSON.stringify({ rows });
      expect(nested.length).toBeGreaterThan(150_000);
      const field = {
        stdout: nested + " ".repeat(Math.max(0, 300_000 - nested.length)),
      };
      const parse = spyOn(JSON, "parse");
      try {
        expect(stripImagePayloadsFromField(field)).toBe(field);
        expect(parse).toHaveBeenCalledTimes(0);
      } finally {
        parse.mockRestore();
      }
    });

    it("still strips an image block nested two string levels deep, where its quotes are escaped", () => {
      const inner = JSON.stringify({
        content: [{ type: "image", data: BASE64 }],
        pad: "p".repeat(300),
      });
      const field = { stdout: JSON.stringify({ result: inner }) };
      const out = stripImagePayloadsFromField(field) as { stdout: string };

      expect(/A{200,}/.test(out.stdout)).toBe(false);
      expect(JSON.parse(JSON.parse(out.stdout).result).content[0]).toMatchObject({
        type: "image",
        bytes: BASE64.length,
      });
    });
  });
});
