// Merged from 16 test files (api-corpus-agent.test.ts, corpus-budget-http.test.ts, corpus-builder.test.ts, corpus-evidence.test.ts, corpus-legacy-lists.test.ts, corpus-literal-filters.test.ts, corpus-observation-scope.test.ts, corpus-project-read-keys.test.ts, corpus-store-atomic.test.ts, corpus-store-name-validation.test.ts, knowledge-agent-resume-error.test.ts, knowledge-cli-probe-http.test.ts, knowledge-multipart-answer.test.ts, knowledge-query-cancellation.test.ts, knowledge-query-deadline.test.ts, knowledge-sdk-outcomes.test.ts); each keeps its own describe block.
import { afterEach, beforeEach, describe, expect, it, mock, spyOn, test, beforeAll } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Request, type Response } from "#/services/server/http.js";
import { ApiCorpusAgent } from "#/services/worker/knowledge/ApiCorpusAgent.js";
import { createCorpusAgent } from "#/services/worker/knowledge/CorpusAgent.js";
import { CorpusRoutes } from "#/services/worker/http/routes/CorpusRoutes.js";
import { AppError } from "#/services/server/ErrorHandler.js";
import { logger } from "#/utils/logger.js";
import { CorpusStore } from "#/services/worker/knowledge/CorpusStore.js";
import { type CorpusFile } from "#/services/worker/knowledge/types.js";
import { SearchOrchestrator } from "#/services/worker/search/SearchOrchestrator.js";
import { CorpusBuilder } from "#/services/worker/knowledge/CorpusBuilder.js";
import assert from "node:assert/strict";
import { CorpusRenderer } from "#/services/worker/knowledge/CorpusRenderer.js";
import { SessionStore } from "#/services/sqlite/SessionStore.js";
import { SessionSearch } from "#/services/sqlite/SessionSearch.js";
import { SearchManager } from "#/services/worker/SearchManager.js";
import { FormattingService } from "#/services/worker/FormattingService.js";
import { TimelineService } from "#/services/worker/TimelineService.js";
import { type ChromaSync } from "#/services/sync/ChromaSync.js";
import { paths } from "#/shared/paths.js";
import { isSessionResumeError } from "#/services/worker/knowledge/KnowledgeAgent.js";

describe("api-corpus-agent.test.ts", () => {
  // The corpus on the selected provider is an opt-in: the default is the Claude Agent SDK.

  const OPENROUTER_SETTINGS = {
    CLAUDE_MEM_CORPUS_AGENT: "api",
    CLAUDE_MEM_PROVIDER: "openrouter",
    CLAUDE_MEM_OPENROUTER_API_KEY: "sk-or-test",
    CLAUDE_MEM_OPENROUTER_MODEL: "vendor/model",
  };

  const CLAUDE_SETTINGS = { CLAUDE_MEM_PROVIDER: "claude" };

  interface FetchCall {
    url: string;
    headers: Record<string, string>;
    body: Record<string, any>;
  }

  /** Replace global fetch with a recorder that answers with the given replies in order. */

  function fakeFetch(replies: Array<{ status?: number; body?: unknown; text?: string }>): {
    calls: FetchCall[];
    restore: () => void;
  } {
    const calls: FetchCall[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: any, init: any = {}) => {
      calls.push({
        url: String(input),
        headers: init.headers ?? {},
        body: JSON.parse(String(init.body ?? "{}")),
      });
      const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
      const status = reply.status ?? 200;
      const text = reply.text ?? JSON.stringify(reply.body ?? { choices: [{ message: { content: "the answer" } }] });
      return new Response(text, {
        status,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    return {
      calls,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }

  const chatAnswer = (content: string) => ({
    body: { choices: [{ message: { content } }] },
  });

  const providerRefusal = (status: number, message: string) => ({
    status,
    text: JSON.stringify({ error: { message } }),
  });

  function createObservation(id: number, title: string, extra: Partial<CorpusFile["observations"][number]> = {}) {
    return {
      id,
      type: "decision",
      title,
      subtitle: null,
      narrative: null,
      facts: [],
      concepts: [],
      files_read: [],
      files_modified: [],
      project: "cmem",
      created_at: "2026-04-14T00:00:00.000Z",
      created_at_epoch: 1776038400000 + id,
      ...extra,
    };
  }

  function createCorpus(overrides: Partial<CorpusFile> = {}): CorpusFile {
    return {
      version: 1,
      name: "alpha",
      description: "A corpus",
      created_at: "2026-04-14T00:00:00.000Z",
      updated_at: "2026-04-14T00:00:00.000Z",
      filter: {},
      stats: {
        observation_count: 3,
        token_estimate: 120,
        date_range: {
          earliest: "2026-04-14T00:00:00.000Z",
          latest: "2026-04-16T00:00:00.000Z",
        },
        type_breakdown: { decision: 3 },
      },
      system_prompt: "Answer questions using ONLY the observations provided in this corpus.",
      session_id: null,
      observations: [
        createObservation(1, "Corpus questions run on the selected provider", {
          concepts: ["provider", "corpus"],
          facts: ["The corpus agent follows the settings, not the code."],
        }),
        createObservation(2, "Observer timeout raised to thirty seconds", {
          narrative: "The observer gave up too early on long transcripts.",
        }),
        createObservation(3, "Search result ranking tuned", {
          facts: ["Hybrid search weighs the semantic score against the lexical one."],
        }),
      ],
      ...overrides,
    };
  }

  /** A store that keeps what was written, so the test can see what a call persisted. */

  function createStore(seed: CorpusFile | null = null) {
    const written: CorpusFile[] = [];
    const store = {
      write: (corpus: CorpusFile) => {
        written.push(corpus);
      },
      read: (name: string) => written.find((entry) => entry.name === name) ?? (seed?.name === name ? seed : null),
      list: () => (seed ? [{ name: seed.name }] : []),
      delete: () => false,
    } as unknown as CorpusStore;
    return { store, written };
  }

  /**
   * A settings file in a temp dir, with every CLAUDE_MEM_* env var out of the
   * way (an env var would override the file and change what is under test).
   */

  async function withSettings<T>(file: Record<string, string>, body: (path: string) => Promise<T> | T): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), "api-corpus-"));
    const saved = { ...process.env };
    try {
      for (const key of Object.keys(process.env)) if (key.startsWith("CLAUDE_MEM_")) delete process.env[key];
      const path = join(dir, "settings.json");
      writeFileSync(path, JSON.stringify(file));
      return await body(path);
    } finally {
      for (const key of Object.keys(process.env)) if (key.startsWith("CLAUDE_MEM_")) delete process.env[key];
      Object.assign(process.env, saved);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  describe("the API corpus agent answers on the selected provider", () => {
    let restoreFetch: (() => void) | null = null;

    beforeEach(() => {
      restoreFetch = null;
    });
    afterEach(() => {
      restoreFetch?.();
      restoreFetch = null;
    });

    it("primes without a model call and with a synthetic session id", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([chatAnswer("never used")]);
        restoreFetch = fetchMock.restore;
        const { store, written } = createStore();
        const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
        const corpus = createCorpus();

        const sessionId = await agent.prime(corpus);

        expect(sessionId).toMatch(/^api:openrouter:[0-9a-f]{16}$/);
        expect(corpus.session_id).toBe(sessionId);
        expect(written.map((entry) => entry.session_id)).toEqual([sessionId]);
        // Priming costs the provider nothing: there is no session to load.
        expect(fetchMock.calls).toHaveLength(0);
      });
    });

    it("does not prime on a provider that cannot answer, and writes nothing", async () => {
      await withSettings(
        {
          CLAUDE_MEM_CORPUS_AGENT: "api",
          CLAUDE_MEM_PROVIDER: "openrouter",
          CLAUDE_MEM_OPENROUTER_MODEL: "vendor/model",
        },
        async (settingsPath) => {
          const fetchMock = fakeFetch([chatAnswer("never used")]);
          restoreFetch = fetchMock.restore;
          const { store, written } = createStore();
          const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);

          const error = await agent.prime(createCorpus()).catch((e: unknown) => e);

          expect((error as AppError).code).toBe("PROVIDER_NOT_AUTHENTICATED");
          expect(written).toHaveLength(0);
          expect(fetchMock.calls).toHaveLength(0);
        },
      );
    });

    it("does not prime for a caller that already gave up", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const { store, written } = createStore();
        const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
        const abortController = new AbortController();
        abortController.abort();
        const corpus = createCorpus();

        await expect(agent.prime(corpus, { abortController })).rejects.toBeDefined();

        expect(written).toHaveLength(0);
        expect(corpus.session_id).toBeNull();
      });
    });

    it("keeps the corpus deadline and output cap when My Work has overrides", async () => {
      await withSettings(
        {
          ...OPENROUTER_SETTINGS,
          CLAUDE_MEM_WORK_VIEW_API_TIMEOUT_MS: "1800000",
          CLAUDE_MEM_WORK_VIEW_MAX_OUTPUT_TOKENS: "100000",
        },
        async (settingsPath) => {
          const fetchMock = fakeFetch([chatAnswer("the answer")]);
          restoreFetch = fetchMock.restore;
          const agent = new ApiCorpusAgent(createStore().store, "openrouter", settingsPath);
          const corpus = createCorpus();
          await agent.prime(corpus);
          const timer = spyOn(AbortSignal, "timeout");
          try {
            await agent.query(corpus, "which provider answers corpus questions?");
            expect(timer.mock.calls).toEqual([[600_000]]);
            expect(fetchMock.calls[0].body.max_tokens).toBe(16_000);
          } finally {
            timer.mockRestore();
          }
        },
      );
    });

    it("answers a question from the corpus and sends only the matching observations", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([chatAnswer("Corpus questions run on the selected provider.")]);
        restoreFetch = fetchMock.restore;
        const { store } = createStore();
        const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
        const corpus = createCorpus();
        await agent.prime(corpus);

        const result = await agent.query(corpus, "which provider answers corpus questions?");

        expect(result.answer).toBe("Corpus questions run on the selected provider.");
        expect(result.session_id).toBe(corpus.session_id);
        expect(result.observations_sent).toBe(1);
        expect(result.observations_matching).toBe(1);
        const prompt = String(fetchMock.calls.at(-1)!.body.messages[1].content);
        expect(prompt).toContain("Corpus questions run on the selected provider");
        expect(prompt).not.toContain("Observer timeout raised to thirty seconds");
        // The question itself reaches the provider.
        expect(prompt).toContain("which provider answers corpus questions?");
        expect(fetchMock.calls.at(-1)!.body.messages[0].content).toContain("ONLY the observations");
      });
    });

    describe("Unicode evidence selection", () => {
      const cases = [
        {
          name: "decomposed question against a composed title",
          question: "re\u0301sume\u0301",
          title: "Résumé",
        },
        {
          name: "composed question against a decomposed title",
          question: "résumé",
          title: "Re\u0301sume\u0301",
        },
        {
          name: "Hindi vowel marks in stored facts",
          question: "किताब",
          title: "Older source",
          extra: { facts: ["किताब"] },
        },
        {
          name: "Bengali vowel marks in concepts",
          question: "কিতাব",
          title: "Older source",
          extra: { concepts: ["কিতাব"] },
        },
        {
          name: "Hebrew points in narrative",
          question: "כָּתַב",
          title: "Older source",
          extra: { narrative: "כָּתַב" },
        },
        {
          name: "canonical file-path words",
          question: "résumé",
          title: "Older source",
          extra: { files_read: ["docs/re\u0301sume\u0301.md"] },
        },
        {
          name: "canonical project words",
          question: "Café",
          title: "Older source",
          extra: { project: "Cafe\u0301" },
        },
        {
          name: "canonically reordered combining marks",
          question: "a\u0327\u0301b",
          title: "a\u0301\u0327b",
        },
        {
          name: "canonical Unicode prefixes",
          question: "re\u0301su",
          title: "résumé",
        },
        {
          name: "existing decomposed Hangul syllables",
          question: "가",
          title: "가",
        },
        {
          name: "equivalent composed Hangul syllables",
          question: "가",
          title: "가",
        },
        {
          name: "existing decomposed Hangul prefixes",
          question: "가나",
          title: "가나다",
        },
        {
          name: "equivalent composed Hangul prefixes",
          question: "가나",
          title: "가나다",
        },
        {
          name: "existing ASCII prefixes",
          question: "AUTH",
          title: "Authentication",
        },
        {
          name: "existing identifier and number tokens",
          question: "API_v2",
          title: "API_v2 update",
        },
        {
          name: "a two-Han-character query inside a Chinese title",
          question: "登录",
          title: "修复第三方登录超时",
        },
        {
          name: "a two-Han-character query inside a Japanese title",
          question: "設定",
          title: "新しい設定を保存した",
        },
        {
          name: "a hiragana query inside a Japanese title",
          question: "あと",
          title: "このあと確認した",
        },
        {
          name: "a two-katakana query inside a Japanese title",
          question: "メモ",
          title: "共有メモを保存した",
        },
        {
          name: "a prolonged sound mark inside a Japanese term",
          question: "サーバー",
          title: "Older source",
          extra: { facts: ["ローカルサーバーを再起動した"] },
        },
        {
          name: "a mixed Han and kana substring",
          question: "設定を",
          title: "新しい設定を保存した",
        },
        {
          name: "a canonically equivalent kana substring",
          question: "か\u3099め",
          title: "更新後のがめんを確認した",
        },
        {
          name: "a Han substring containing a supplementary character",
          question: "𠮷野",
          title: "地域の𠮷野店を調べた",
        },
      ];

      for (const testCase of cases) {
        it(`retains the matching observation for ${testCase.name}`, async () => {
          await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
            const fetchMock = fakeFetch([chatAnswer("Answer from the selected evidence.")]);
            restoreFetch = fetchMock.restore;
            const { store } = createStore();
            const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
            const corpus = createCorpus({
              observations: [
                createObservation(41, testCase.title, testCase.extra),
                // If tokenization loses the match, the recency fallback spends
                // the entire excerpt budget here and drops the older source.
                createObservation(42, "Unrelated recent note", {
                  narrative: "padding ".repeat(8000),
                }),
              ],
            });
            const original = JSON.stringify(corpus.observations);
            await agent.prime(corpus);

            const result = await agent.query(corpus, testCase.question);

            expect(result.observations_matching).toBe(1);
            expect(result.observations_sent).toBe(1);
            expect(result.observations_truncated).toBe(0);
            expect(fetchMock.calls).toHaveLength(1);
            const prompt = String(fetchMock.calls[0].body.messages[1].content);
            expect(prompt).toContain("(#41)");
            expect(prompt).not.toContain("(#42)");
            expect(prompt).toContain(testCase.title);
            expect(prompt).toContain(`Question: ${testCase.question}`);
            expect(JSON.stringify(corpus.observations)).toBe(original);
          });
        });
      }

      it("scores an exact Han word above an otherwise equal, newer substring match", async () => {
        await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
          const fetchMock = fakeFetch([chatAnswer("Selected the matching evidence.")]);
          restoreFetch = fetchMock.restore;
          const { store } = createStore();
          const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
          const corpus = createCorpus({
            observations: [
              createObservation(41, "設定"),
              createObservation(42, "新しい設定を保存した"),
              createObservation(43, "Unrelated recent note"),
            ],
          });
          await agent.prime(corpus);

          const result = await agent.query(corpus, "設定");

          expect(result.observations_matching).toBe(2);
          const prompt = String(fetchMock.calls[0].body.messages[1].content);
          expect(prompt).toContain("(#41)");
          expect(prompt).toContain("(#42)");
          expect(prompt.indexOf("(#41)")).toBeLessThan(prompt.indexOf("(#42)"));
          expect(prompt).not.toContain("(#43)");
        });
      });

      it("does not add ASCII infix or single-character Han substring matches", async () => {
        await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
          const fetchMock = fakeFetch([chatAnswer("Selected the matching evidence.")]);
          restoreFetch = fetchMock.restore;
          const { store } = createStore();
          const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
          const corpus = createCorpus({
            observations: [
              createObservation(41, "Authentication"),
              createObservation(42, "Retokenize"),
              createObservation(43, "再設定した"),
              createObservation(44, "地域の𠮷野店を調べた"),
            ],
          });
          await agent.prime(corpus);

          const result = await agent.query(corpus, "auth token 設 𠮷");

          expect(result.observations_matching).toBe(1);
          const prompt = String(fetchMock.calls[0].body.messages[1].content);
          expect(prompt).toContain("(#41)");
          expect(prompt).not.toContain("(#42)");
          expect(prompt).not.toContain("(#43)");
          expect(prompt).not.toContain("(#44)");
        });
      });

      it("keeps differently accented words distinct", async () => {
        await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
          const fetchMock = fakeFetch([chatAnswer("Continue the paused operation.")]);
          restoreFetch = fetchMock.restore;
          const { store } = createStore();
          const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
          const corpus = createCorpus({
            observations: [createObservation(41, "résumé"), createObservation(42, "resume")],
          });
          await agent.prime(corpus);

          const result = await agent.query(corpus, "resume");

          expect(result.observations_matching).toBe(1);
          const prompt = String(fetchMock.calls[0].body.messages[1].content);
          expect(prompt).toContain("(#42)");
          expect(prompt).not.toContain("(#41)");
        });
      });

      it("does not turn different vowel marks into the same word", async () => {
        await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
          const fetchMock = fakeFetch([chatAnswer("Selected the requested word.")]);
          restoreFetch = fetchMock.restore;
          const { store } = createStore();
          const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
          const corpus = createCorpus({
            observations: [createObservation(41, "किताब"), createObservation(42, "कातिब")],
          });
          await agent.prime(corpus);

          const result = await agent.query(corpus, "किताब");

          expect(result.observations_matching).toBe(1);
          const prompt = String(fetchMock.calls[0].body.messages[1].content);
          expect(prompt).toContain("(#41)");
          expect(prompt).not.toContain("(#42)");
        });
      });
    });

    it("says so when only part of the matching observations fit the budget", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([chatAnswer("Partial answer.")]);
        restoreFetch = fetchMock.restore;
        const { store } = createStore();
        const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
        // 40 matching observations of about 2,500 estimated tokens each: far over the 12,000-token budget.
        const bulky = "provider ".repeat(1100);
        const corpus = createCorpus({
          observations: Array.from({ length: 40 }, (_, index) =>
            createObservation(index + 1, `Provider note ${index + 1}`, {
              narrative: bulky,
            }),
          ),
        });
        await agent.prime(corpus);

        const result = await agent.query(corpus, "provider?");

        expect(result.observations_matching).toBe(40);
        expect(result.observations_sent).toBeGreaterThan(0);
        expect(result.observations_sent).toBeLessThan(40);
        const prompt = String(fetchMock.calls[0].body.messages[1].content);
        expect(prompt).toContain(`partial excerpt: ${result.observations_sent} of the 40 observations`);
      });
    });

    it("does not call the excerpt partial when every matching observation fits", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([chatAnswer("Complete answer.")]);
        restoreFetch = fetchMock.restore;
        const { store } = createStore();
        const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
        const corpus = createCorpus();
        await agent.prime(corpus);

        const result = await agent.query(corpus, "which provider answers corpus questions?");

        expect(String(fetchMock.calls[0].body.messages[1].content)).not.toContain("partial excerpt");
        expect(result.observations_truncated).toBe(0);
      });
    });

    it("says so when nothing matches and the most recent observations left out the rest of the corpus", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([chatAnswer("The corpus does not hold the answer.")]);
        restoreFetch = fetchMock.restore;
        const { store } = createStore();
        const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
        const bulky = "provider ".repeat(1100);
        const corpus = createCorpus({
          observations: Array.from({ length: 40 }, (_, index) =>
            createObservation(index + 1, `Provider note ${index + 1}`, {
              narrative: bulky,
            }),
          ),
        });
        await agent.prime(corpus);

        const result = await agent.query(corpus, "zebra quokka?");

        expect(result.observations_matching).toBe(0);
        expect(result.observations_in_corpus).toBe(40);
        expect(result.observations_sent).toBeGreaterThan(0);
        expect(result.observations_sent).toBeLessThan(40);
        const prompt = String(fetchMock.calls[0].body.messages[1].content);
        expect(prompt).toContain(
          `No observation matches the question, so this is only the ${result.observations_sent} most recent of the 40 in the corpus.`,
        );
        expect(prompt).not.toContain("observations that match the question fit");
      });
    });

    it("does not call a whole-corpus fallback partial", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([chatAnswer("The corpus does not hold the answer.")]);
        restoreFetch = fetchMock.restore;
        const { store } = createStore();
        const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
        const corpus = createCorpus();
        await agent.prime(corpus);

        const result = await agent.query(corpus, "zebra quokka?");

        expect(result.observations_matching).toBe(0);
        expect(result.observations_sent).toBe(3);
        expect(result.observations_in_corpus).toBe(3);
        expect(String(fetchMock.calls[0].body.messages[1].content)).not.toContain("No observation matches");
      });
    });

    it("answers an empty corpus without a paid call", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([chatAnswer("never used")]);
        restoreFetch = fetchMock.restore;
        const { store } = createStore();
        const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
        const corpus = createCorpus({ observations: [] });
        await agent.prime(corpus);

        const result = await agent.query(corpus, "anything?");

        expect(fetchMock.calls).toHaveLength(0);
        expect(result.answer).toContain("holds no observations");
        expect(result.observations_sent).toBe(0);
        expect(result.observations_in_corpus).toBe(0);
      });
    });

    it("cuts an observation that alone exceeds the budget and says so", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([chatAnswer("Answer from the start of the note.")]);
        restoreFetch = fetchMock.restore;
        const { store } = createStore();
        const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
        // About 135,000 estimated tokens in one saved note: more than ten times the 12,000-token budget.
        const corpus = createCorpus({
          observations: [
            createObservation(7, "Provider note", {
              narrative: "provider ".repeat(60_000),
            }),
          ],
        });
        await agent.prime(corpus);

        const result = await agent.query(corpus, "provider?");

        const prompt = String(fetchMock.calls[0].body.messages[1].content);
        // The budget is 12,000 x 4 characters; the prompt carries that plus its own framing, not the whole note.
        expect(prompt.length).toBeLessThan(12_000 * 4 + 2_000);
        expect(prompt).toContain("The text of observation #7 was cut to fit");
        expect(prompt).toContain("[cut: this observation continues beyond the excerpt budget]");
        expect(result.observations_sent).toBe(1);
        expect(result.observations_matching).toBe(1);
        expect(result.observations_truncated).toBe(1);
      });
    });

    it("does not leave half of an emoji behind when it cuts", async () => {
      const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
      // Two titles one character apart: whichever way the cut falls, one of them lands inside a pair.
      for (const title of ["a", "ab"]) {
        await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
          const fetchMock = fakeFetch([chatAnswer("ok")]);
          restoreFetch = fetchMock.restore;
          const { store } = createStore();
          const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
          const corpus = createCorpus({
            observations: [createObservation(1, title, { narrative: "😀".repeat(100_000) })],
          });
          await agent.prime(corpus);

          const result = await agent.query(corpus, title);

          expect(result.observations_truncated).toBe(1);
          expect(lone.test(String(fetchMock.calls[0].body.messages[1].content))).toBe(false);
        });
        restoreFetch?.();
        restoreFetch = null;
      }
    });

    it("reports a corpus that was never primed as not primed", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([chatAnswer("never used")]);
        restoreFetch = fetchMock.restore;
        const { store } = createStore();
        const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);

        const error = await agent.query(createCorpus(), "anything?").catch((e: unknown) => e);

        expect(error).toBeInstanceOf(AppError);
        expect((error as AppError).statusCode).toBe(409);
        expect((error as AppError).code).toBe("CORPUS_NOT_PRIMED");
        // A corpus that is not primed costs the provider nothing.
        expect(fetchMock.calls).toHaveLength(0);
      });
    });

    it("reports a corpus primed by the Claude agent as not primed", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([chatAnswer("never used")]);
        restoreFetch = fetchMock.restore;
        const { store } = createStore();
        const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
        const corpus = createCorpus({ session_id: "a-claude-sdk-session-id" });

        const error = await agent.query(corpus, "anything?").catch((e: unknown) => e);

        expect((error as AppError).statusCode).toBe(409);
        expect((error as AppError).code).toBe("CORPUS_NOT_PRIMED");
        expect(fetchMock.calls).toHaveLength(0);
      });
    });

    it("invalidates the session id when the corpus is rebuilt", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([chatAnswer("loaded")]);
        restoreFetch = fetchMock.restore;
        const { store } = createStore();
        const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
        const corpus = createCorpus();
        await agent.prime(corpus);
        const primedId = corpus.session_id;

        // A rebuild writes a new version of the corpus.
        const rebuilt = { ...corpus, updated_at: "2026-05-01T00:00:00.000Z" };
        const error = await agent.query(rebuilt, "which provider answers corpus questions?").catch((e: unknown) => e);

        expect((error as AppError).statusCode).toBe(409);
        expect((error as AppError).code).toBe("CORPUS_NOT_PRIMED");
        expect(primedId).toMatch(/^api:openrouter:[0-9a-f]{16}$/);
        // A stale corpus costs the provider nothing.
        expect(fetchMock.calls).toHaveLength(0);
      });
    });

    it("primes again on reprime, without a model call", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([chatAnswer("loaded")]);
        restoreFetch = fetchMock.restore;
        const { store } = createStore();
        const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
        const corpus = createCorpus();

        const sessionId = await agent.reprime(corpus);

        expect(sessionId).toMatch(/^api:openrouter:[0-9a-f]{16}$/);
        expect(corpus.session_id).toBe(sessionId);
        expect(fetchMock.calls).toHaveLength(0);
      });
    });

    it("answers a 401 as PROVIDER_NOT_AUTHENTICATED and never asks anyone else", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([providerRefusal(401, "invalid api key")]);
        restoreFetch = fetchMock.restore;
        const { store } = createStore();
        const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
        const corpus = createCorpus();
        await agent.prime(corpus);
        const callsAfterPrime = fetchMock.calls.length;

        const error = await agent.query(corpus, "which provider answers corpus questions?").catch((e: unknown) => e);

        expect(error).toBeInstanceOf(AppError);
        expect((error as AppError).statusCode).toBe(401);
        expect((error as AppError).code).toBe("PROVIDER_NOT_AUTHENTICATED");
        // One request to the provider that refused, and no second account.
        expect(fetchMock.calls).toHaveLength(callsAfterPrime + 1);
        expect(fetchMock.calls.every((call) => call.url.includes("openrouter.ai"))).toBe(true);
      });
    });

    it("answers an exhausted quota as PROVIDER_QUOTA_EXHAUSTED", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([providerRefusal(429, "rate limited")]);
        restoreFetch = fetchMock.restore;
        const { store } = createStore();
        const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
        const corpus = createCorpus();
        await agent.prime(corpus);

        const error = await agent.query(corpus, "which provider answers corpus questions?").catch((e: unknown) => e);

        expect((error as AppError).statusCode).toBe(429);
        expect((error as AppError).code).toBe("PROVIDER_QUOTA_EXHAUSTED");
        expect(fetchMock.calls).toHaveLength(1);
      });
    });

    it("spends nothing after a refusal: no retry, no replay, nothing persisted", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([providerRefusal(429, "rate limited")]);
        restoreFetch = fetchMock.restore;
        const { store, written } = createStore();
        const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
        const corpus = createCorpus();
        await agent.prime(corpus);
        const primedId = corpus.session_id;

        const error = await agent.query(corpus, "which provider answers corpus questions?").catch((e: unknown) => e);
        expect((error as AppError).code).toBe("PROVIDER_QUOTA_EXHAUSTED");
        const callsAfterFailure = fetchMock.calls.length;

        // An outage must not create later, unrequested inference spend: nothing
        // runs on its own after the refusal.
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(fetchMock.calls).toHaveLength(callsAfterFailure);
        // The failed query persisted nothing: the corpus is still the primed one.
        expect(written).toHaveLength(1);
        expect(corpus.session_id).toBe(primedId);
      });
    });

    it("fails with PROVIDER_NOT_AUTHENTICATED when the provider has no key", async () => {
      await withSettings(
        {
          CLAUDE_MEM_PROVIDER: "openrouter",
          CLAUDE_MEM_OPENROUTER_MODEL: "vendor/model",
        },
        async (settingsPath) => {
          const fetchMock = fakeFetch([chatAnswer("never used")]);
          restoreFetch = fetchMock.restore;
          const { store } = createStore();
          const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);

          const error = await agent.prime(createCorpus()).catch((e: unknown) => e);

          expect((error as AppError).statusCode).toBe(401);
          expect((error as AppError).code).toBe("PROVIDER_NOT_AUTHENTICATED");
          expect(fetchMock.calls).toHaveLength(0);
        },
      );
    });
  });

  describe("CorpusRoutes with the API corpus agent", () => {
    class FakeResponse extends EventEmitter {
      statusCode = 200;
      jsonBodies: unknown[] = [];
      headersSent = false;
      ended = false;
      status(code: number) {
        this.statusCode = code;
        return this;
      }
      setHeader() {}
      write() {
        this.headersSent = true;
        return true;
      }
      json(body: unknown) {
        this.headersSent = true;
        this.jsonBodies.push(body);
        this.ended = true;
        return this;
      }
      end() {
        this.ended = true;
        return this;
      }
    }

    function createRequest(name: string, body: any = {}) {
      return {
        body,
        params: { name },
        path: `/api/corpus/${name}/query`,
        query: {},
        headers: {},
        socket: new EventEmitter(),
      } as unknown as Request;
    }

    function captureHandler(routes: CorpusRoutes, targetPath: string): (req: Request, res: Response) => void {
      let handler: ((req: Request, res: Response) => void) | undefined;
      const mockApp: any = {
        get: mock(() => {}),
        delete: mock(() => {}),
        post: mock((path: string, ...rest: any[]) => {
          if (path === targetPath) handler = rest[rest.length - 1];
        }),
      };
      routes.setupRoutes(mockApp);
      if (!handler) throw new Error(`${targetPath} not registered`);
      return handler;
    }

    async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
      const startedAt = Date.now();
      while (!condition()) {
        if (Date.now() - startedAt > timeoutMs) throw new Error("waitFor timed out");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }

    it("answers 409 CORPUS_NOT_PRIMED for a corpus that was never primed", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([chatAnswer("never used")]);
        try {
          const corpus = createCorpus();
          const { store } = createStore(corpus);
          const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
          const routes = new CorpusRoutes(store, { build: mock(() => Promise.resolve(corpus)) } as any, agent);
          const handler = captureHandler(routes, "/api/corpus/:name/query");
          const res = new FakeResponse();

          handler(createRequest("alpha", { question: "why?" }), res as unknown as Response);
          await waitFor(() => res.ended);

          expect(res.statusCode).toBe(409);
          expect(res.jsonBodies).toEqual([
            {
              error: 'Corpus "alpha" has no session — call prime first',
              code: "CORPUS_NOT_PRIMED",
            },
          ]);
          expect(fetchMock.calls).toHaveLength(0);
        } finally {
          fetchMock.restore();
        }
      });
    });

    it("forwards how much of the corpus the answer saw", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([chatAnswer("Corpus questions run on the selected provider.")]);
        try {
          const corpus = createCorpus();
          const { store } = createStore(corpus);
          const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
          await agent.prime(corpus);
          const routes = new CorpusRoutes(store, { build: mock(() => Promise.resolve(corpus)) } as any, agent);
          const handler = captureHandler(routes, "/api/corpus/:name/query");
          const res = new FakeResponse();

          handler(
            createRequest("alpha", {
              question: "which provider answers corpus questions?",
            }),
            res as unknown as Response,
          );
          await waitFor(() => res.ended);

          expect(res.statusCode).toBe(200);
          expect(res.jsonBodies[0]).toMatchObject({
            answer: "Corpus questions run on the selected provider.",
            observations_sent: 1,
            observations_matching: 1,
            observations_in_corpus: 3,
            observations_truncated: 0,
          });
        } finally {
          fetchMock.restore();
        }
      });
    });

    it("answers 401 PROVIDER_NOT_AUTHENTICATED when the provider refuses", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([providerRefusal(401, "invalid api key")]);
        const errorSink = mock(() => {});
        logger.setErrorSink(errorSink);
        try {
          const corpus = createCorpus();
          const { store } = createStore(corpus);
          const agent = new ApiCorpusAgent(store, "openrouter", settingsPath);
          await agent.prime(corpus);
          const routes = new CorpusRoutes(store, { build: mock(() => Promise.resolve(corpus)) } as any, agent);
          const handler = captureHandler(routes, "/api/corpus/:name/query");
          const res = new FakeResponse();

          handler(createRequest("alpha", { question: "why?" }), res as unknown as Response);
          await waitFor(() => res.ended);

          expect(res.statusCode).toBe(401);
          expect((res.jsonBodies[0] as { code?: string }).code).toBe("PROVIDER_NOT_AUTHENTICATED");
          // A provider that refuses is the owner's problem, not a server fault.
          expect(errorSink).not.toHaveBeenCalled();
          expect(fetchMock.calls).toHaveLength(1);
        } finally {
          logger.setErrorSink(null);
          fetchMock.restore();
        }
      });
    });
  });

  describe("the Anthropic SDK is not loaded on the API provider path", () => {
    const fixture = String.raw`
    import { mock } from 'bun:test';
    const sdkLoads = [];
    // The Anthropic SDK module is replaced by a recorder: if anything imports
    // it, the recorder knows, and the real SDK never runs.
    mock.module('@anthropic-ai/claude-agent-sdk', () => {
      sdkLoads.push('anthropic-sdk');
      return { query: () => { throw new Error('the Anthropic SDK must not run in this test'); } };
    });
    const { createCorpusAgent } = await import('./src/services/worker/knowledge/CorpusAgent.ts');
    const store = { write: () => {}, read: () => null };
    const apiAgent = await createCorpusAgent(store, process.env.API_SETTINGS);
    const apiName = (await apiAgent.current()).constructor.name;
    const afterApi = sdkLoads.length;
    const claudeAgent = await createCorpusAgent(store, process.env.CLAUDE_SETTINGS);
    const claudeName = (await claudeAgent.current()).constructor.name;
    console.log(JSON.stringify({
      afterApi,
      afterClaude: sdkLoads.length,
      apiAgent: apiName,
      claudeAgent: claudeName,
    }));
  `;

    it("loads the Claude agent only when the corpus agent is not set to api", async () => {
      const dir = mkdtempSync(join(tmpdir(), "api-corpus-sdk-"));
      try {
        const apiSettings = join(dir, "api.json");
        const claudeSettings = join(dir, "claude.json");
        writeFileSync(apiSettings, JSON.stringify(OPENROUTER_SETTINGS));
        writeFileSync(claudeSettings, JSON.stringify(CLAUDE_SETTINGS));
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../../.."),
          env: {
            ...process.env,
            API_SETTINGS: apiSettings,
            CLAUDE_SETTINGS: claudeSettings,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
        const outcome = JSON.parse(new TextDecoder().decode(run.stdout).trim().split("\n").at(-1)!);

        // The API provider: the Anthropic SDK module was never loaded.
        expect(outcome.afterApi).toBe(0);
        expect(outcome.apiAgent).toBe("ApiCorpusAgent");
        // The Claude provider: the dynamic import loaded it (and with it the SDK).
        expect(outcome.afterClaude).toBe(1);
        expect(outcome.claudeAgent).toBe("KnowledgeAgent");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("the corpus agent factory follows CLAUDE_MEM_CORPUS_AGENT", () => {
    const OPENAI_COMPAT = {
      CLAUDE_MEM_PROVIDER: "openai-compatible",
      CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: "https://llm.test/v1",
      CLAUDE_MEM_OPENAI_COMPAT_MODEL: "local/model",
    };

    it("returns the Claude agent on openrouter when the setting is empty (the default)", async () => {
      await withSettings(
        {
          CLAUDE_MEM_PROVIDER: "openrouter",
          CLAUDE_MEM_OPENROUTER_API_KEY: "sk-or-test",
          CLAUDE_MEM_OPENROUTER_MODEL: "vendor/model",
        },
        async (settingsPath) => {
          const { store } = createStore();
          const agent = await createCorpusAgent(store, settingsPath);
          expect((await agent.current()).constructor.name).toBe("KnowledgeAgent");
        },
      );
    });

    it("returns the Claude agent on openai-compatible and openrouter when the setting is empty", async () => {
      for (const settings of [OPENAI_COMPAT, { CLAUDE_MEM_PROVIDER: "openrouter" }]) {
        await withSettings(settings, async (settingsPath) => {
          const { store } = createStore();
          const agent = await createCorpusAgent(store, settingsPath);
          expect((await agent.current()).constructor.name).toBe("KnowledgeAgent");
        });
      }
    });

    it("refuses a corpus primed by the API agent once the setting is emptied, without calling the Claude SDK", async () => {
      await withSettings(OPENROUTER_SETTINGS, async (settingsPath) => {
        const fetchMock = fakeFetch([chatAnswer("never used")]);
        try {
          const { store } = createStore();
          const agent = await createCorpusAgent(store, settingsPath);
          const corpus = createCorpus();
          corpus.session_id = await agent.prime(corpus);
          expect(corpus.session_id.startsWith("api:")).toBe(true);

          // The owner opts out: the next query would go to the Claude agent.
          writeFileSync(
            settingsPath,
            JSON.stringify({
              ...OPENROUTER_SETTINGS,
              CLAUDE_MEM_CORPUS_AGENT: "",
            }),
          );
          const error = await agent.query(corpus, "which provider answers corpus questions?").catch((e: unknown) => e);

          expect(error).toBeInstanceOf(AppError);
          expect((error as AppError).statusCode).toBe(409);
          expect((error as AppError).code).toBe("CORPUS_NOT_PRIMED");
          expect(fetchMock.calls).toHaveLength(0);
        } finally {
          fetchMock.restore();
        }
      });
    });

    it("does not fall through to Claude on a value it does not know, and reads api in any case", async () => {
      for (const unknown of ["openrouter", "claude", "apii", "on"]) {
        await withSettings({ ...OPENROUTER_SETTINGS, CLAUDE_MEM_CORPUS_AGENT: unknown }, async (settingsPath) => {
          const { store } = createStore();
          const agent = await createCorpusAgent(store, settingsPath);
          for (const call of [
            () => agent.prime(createCorpus()),
            () => agent.query(createCorpus(), "q?"),
            () => agent.reprime(createCorpus()),
          ]) {
            const error = await call().catch((e: unknown) => e);
            expect(error).toBeInstanceOf(AppError);
            expect((error as AppError).statusCode).toBe(400);
            expect((error as AppError).code).toBe("CORPUS_AGENT_UNAVAILABLE");
          }
        });
      }
      for (const spelled of ["API", " Api "]) {
        await withSettings({ ...OPENROUTER_SETTINGS, CLAUDE_MEM_CORPUS_AGENT: spelled }, async (settingsPath) => {
          const { store } = createStore();
          const agent = await createCorpusAgent(store, settingsPath);
          expect((await agent.current()).constructor.name).toBe("ApiCorpusAgent");
        });
      }
    });

    it("returns the API agent for an OpenAI-compatible provider when set to api", async () => {
      await withSettings({ ...OPENAI_COMPAT, CLAUDE_MEM_CORPUS_AGENT: "api" }, async (settingsPath) => {
        const { store } = createStore();
        const agent = await createCorpusAgent(store, settingsPath);
        expect((await agent.current()).constructor.name).toBe("ApiCorpusAgent");
      });
    });

    it("fails clearly, and does not fall back to Claude, when api is set on a provider that is not an API endpoint", async () => {
      for (const provider of ["claude"]) {
        await withSettings({ CLAUDE_MEM_PROVIDER: provider, CLAUDE_MEM_CORPUS_AGENT: "api" }, async (settingsPath) => {
          const fetchMock = fakeFetch([chatAnswer("never used")]);
          try {
            const { store, written } = createStore();
            const agent = await createCorpusAgent(store, settingsPath);
            const corpus = createCorpus();

            for (const call of [
              () => agent.prime(corpus),
              () => agent.query(corpus, "anything?"),
              () => agent.reprime(corpus),
            ]) {
              const error = await call().catch((e: unknown) => e);
              expect(error).toBeInstanceOf(AppError);
              expect((error as AppError).statusCode).toBe(400);
              expect((error as AppError).code).toBe("CORPUS_AGENT_UNAVAILABLE");
            }
            expect(written).toHaveLength(0);
            expect(fetchMock.calls).toHaveLength(0);
          } finally {
            fetchMock.restore();
          }
        });
      }
    });
  });

  describe("the corpus agent follows a setting change without a restart", () => {
    it("answers on the API provider once the setting is api, and on Claude again once it is emptied", async () => {
      const dir = mkdtempSync(join(tmpdir(), "api-corpus-switch-"));
      try {
        const settingsPath = join(dir, "settings.json");
        const base = { CLAUDE_MEM_PROVIDER: "openrouter" };
        writeFileSync(settingsPath, JSON.stringify(base));
        const { store } = createStore();
        const agent = await createCorpusAgent(store, settingsPath);
        expect((await agent.current()).constructor.name).toBe("KnowledgeAgent");
        writeFileSync(settingsPath, JSON.stringify({ ...base, CLAUDE_MEM_CORPUS_AGENT: "api" }));
        expect((await agent.current()).constructor.name).toBe("ApiCorpusAgent");
        // No key is configured, so the call fails on the provider's own error and never reaches the Claude agent.
        await expect(
          agent.query({ name: "c", session_id: null, observations: [] } as never, "q"),
        ).rejects.toMatchObject({
          code: "CORPUS_NOT_PRIMED",
        });
        writeFileSync(settingsPath, JSON.stringify(base));
        expect((await agent.current()).constructor.name).toBe("KnowledgeAgent");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("corpus-budget-http.test.ts", () => {
  const fixture = String.raw`
  import express from './src/services/server/http.ts';
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { SessionSearch } from './src/services/sqlite/SessionSearch.ts';
  import { SearchOrchestrator } from './src/services/worker/search/SearchOrchestrator.ts';
  import { CorpusBuilder } from './src/services/worker/knowledge/CorpusBuilder.ts';
  import { CorpusStore } from './src/services/worker/knowledge/CorpusStore.ts';
  import { CorpusRoutes } from './src/services/worker/http/routes/CorpusRoutes.ts';
  import { ChromaSync } from './src/services/sync/ChromaSync.ts';
  import { ChromaMcpManager } from './src/services/sync/ChromaMcpManager.ts';
  const store = new SessionStore(':memory:');
  const sid = store.createSDKSession('corpus-budget-content', 'budget-project', 'ask');
  store.ensureMemorySessionIdRegistered(sid, 'corpus-budget-memory');
  const epoch = Date.now();
  const docs = [];
  for (let n = 0; n < 520; n++) {
    const id = store.storeObservation('corpus-budget-memory', 'budget-project', {
      type: 'discovery', title: 'Captured finding ' + n, subtitle: null,
      narrative: 'Recorded fact for module ' + n, facts: ['module-' + n],
      concepts: [], files_read: [], files_modified: []
    }, n + 1, 0, epoch - n * 1000).id;
    docs.push({ id: 'obs_' + id + '_narrative', metadata: {
      doc_type: 'observation', sqlite_id: id, project: 'budget-project', created_at_epoch: epoch - n * 1000
    } });
  }
  const calls = [];
  // Only ranked transport results are controlled. The real ChromaSync handles
  // transport counts, metadata filters and fragment deduplication.
  ChromaMcpManager.getInstance().callTool = async (tool, args) => {
    if (tool === 'chroma_create_collection') return {};
    if (tool !== 'chroma_query_documents') throw new Error('Unexpected vector tool: ' + tool);
    calls.push(args);
    const hits = docs.slice(0, args.n_results);
    return { ids: [hits.map(d => d.id)], metadatas: [hits.map(d => d.metadata)], distances: [hits.map((_, n) => n / 1000)] };
  };
  const corpusStore = new CorpusStore();
  const vector = process.env.CORPUS_VECTOR === '1' ? new ChromaSync('budget-project') : null;
  const builder = new CorpusBuilder(store, new SearchOrchestrator(new SessionSearch(store.db), store, vector), corpusStore);
  const app = express(); app.use(express.json());
  new CorpusRoutes(corpusStore, builder, {}).setupRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/corpus';
  const requests = [];
  try {
    for (const input of JSON.parse(process.env.CORPUS_REQUESTS)) {
      const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
      const body = await response.json();
      const saved = corpusStore.read(input.name);
      const metadata = await (await fetch(url + '/' + input.name)).json();
      requests.push({ status: response.status, count: body.stats?.observation_count,
        persisted: saved?.observations.length, reread: metadata.stats?.observation_count,
        filter: saved?.filter, ids: saved?.observations.map(o => o.id) });
    }
    console.log(JSON.stringify({ requests, calls, available: store.db.prepare('SELECT COUNT(*) AS n FROM observations').get().n }));
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); store.close();
  }
`;

  function run(vector: boolean, requests: Record<string, unknown>[]) {
    const dir = mkdtempSync(join(tmpdir(), "corpus-budget-"));
    try {
      const result = Bun.spawnSync([process.execPath, "-e", fixture], {
        cwd: join(import.meta.dir, "../../.."),
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          CLAUDE_MEM_DATA_DIR: join(dir, "data"),
          CLAUDE_CONFIG_DIR: join(dir, "config"),
          CORPUS_VECTOR: vector ? "1" : "0",
          CORPUS_REQUESTS: JSON.stringify(requests),
          DO_NOT_TRACK: "1",
        },
      });
      if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
      return JSON.parse(new TextDecoder().decode(result.stdout).trim().split("\n").at(-1)!);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  describe("corpus observation budget through registered HTTP routes", () => {
    it("uses the documented 500-observation default and preserves an explicit smaller limit", () => {
      const result = run(false, [
        { name: "default-budget", project: "budget-project" },
        { name: "small-budget", project: "budget-project", limit: 4 },
      ]);
      expect(result.available).toBe(520);
      expect(result.requests.map((r: { status: number }) => r.status)).toEqual([200, 200]);
      expect(result.requests.map((r: { count: number }) => r.count)).toEqual([500, 4]);
      expect(result.requests.map((r: { persisted: number }) => r.persisted)).toEqual([500, 4]);
      expect(result.requests.map((r: { reread: number }) => r.reread)).toEqual([500, 4]);
      expect(result.requests[0].filter.limit).toBeUndefined();
      expect(result.requests[1].filter.limit).toBe(4);
    });

    it("honors an explicit semantic corpus budget above the interactive 100-candidate window", () => {
      const result = run(true, [
        {
          name: "semantic-budget",
          project: "budget-project",
          query: "unindexed meaning request",
          limit: 150,
        },
        {
          name: "semantic-default",
          project: "budget-project",
          query: "unindexed meaning request",
        },
        {
          name: "semantic-small",
          project: "budget-project",
          query: "unindexed meaning request",
          limit: 4,
        },
      ]);
      expect(result.available).toBe(520);
      expect(result.requests[0].status).toBe(200);
      expect(result.requests[0].count).toBe(150);
      expect(result.requests[0].persisted).toBe(150);
      expect(result.requests[0].reread).toBe(150);
      expect(new Set(result.requests[0].ids).size).toBe(150);
      expect(result.requests[0].filter.limit).toBe(150);
      expect(result.requests.map((r: { count: number }) => r.count)).toEqual([150, 500, 4]);
      expect(result.requests.map((r: { persisted: number }) => r.persisted)).toEqual([150, 500, 4]);
      expect(result.requests.map((r: { reread: number }) => r.reread)).toEqual([150, 500, 4]);
    });
  });
});

describe("corpus-builder.test.ts", () => {
  const bugfixObservation = {
    id: 42,
    memory_session_id: "session-bugfix",
    project: "corpus-project",
    text: null,
    type: "bugfix" as const,
    title: "Preserve corpus observation filters",
    subtitle: null,
    facts: "[]",
    narrative: "The corpus search keeps the selected observation type.",
    concepts: "[]",
    files_read: "[]",
    files_modified: "[]",
    prompt_number: 1,
    discovery_tokens: 0,
    created_at: "2025-01-01T00:00:00.000Z",
    created_at_epoch: 1735689600000,
  };

  const featureObservation = {
    ...bugfixObservation,
    id: 43,
    memory_session_id: "session-feature",
    type: "feature" as const,
    title: "Unrelated feature observation",
  };

  describe("CorpusBuilder observation type filters", () => {
    it("passes types through the search layer before phase-two hydration", async () => {
      const searchObservations = mock((_query: string | undefined, options: { type?: string[] }) => {
        // Model the default search page: without the observation-type filter the
        // requested bugfix is beyond the page and is never available to hydrate.
        return options.type?.includes("bugfix") ? [bugfixObservation] : [featureObservation];
      });
      const searchOrchestrator = new SearchOrchestrator(
        {
          searchObservations,
          searchSessions: mock(() => []),
          searchUserPrompts: mock(() => []),
        } as any,
        {} as any,
        null,
      );
      const getObservationsByIds = mock((ids: number[], options: { type?: string[] }) => {
        const rows = ids.includes(bugfixObservation.id) ? [bugfixObservation] : [];
        return options.type?.includes("bugfix") ? rows : [];
      });
      const write = mock(() => undefined);
      const builder = new CorpusBuilder({ getObservationsByIds } as any, searchOrchestrator, { write } as any);

      const corpus = await builder.build("bugfixes", "Bugfix observations", {
        types: ["bugfix"],
      });

      expect(searchObservations).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({
          type: ["bugfix"],
        }),
      );
      expect(getObservationsByIds).toHaveBeenCalledWith(
        [bugfixObservation.id],
        expect.objectContaining({
          type: ["bugfix"],
        }),
      );
      expect(corpus.observations).toHaveLength(1);
      expect(corpus.observations[0]?.id).toBe(bugfixObservation.id);
      expect(write).toHaveBeenCalledWith(corpus);
    });
  });

  // A corpus is defined by its stored filter. Without dates, the implicit 90-day window that

  // interactive Chroma search applies would silently drop everything older than 90 days on each

  // rebuild, so an ageing corpus would trip the shrink guard and need force to refresh.

  describe("CorpusBuilder recency window", () => {
    it("keeps Chroma matches older than 90 days when the filter has no date range", async () => {
      const dayMs = 24 * 60 * 60 * 1000;
      const recent = {
        ...bugfixObservation,
        id: 51,
        created_at_epoch: Date.now() - dayMs,
      };
      const old = {
        ...bugfixObservation,
        id: 52,
        created_at_epoch: Date.now() - 200 * dayMs,
      };
      const rowsById = new Map([
        [recent.id, recent],
        [old.id, old],
      ]);
      const getObservationsByIds = mock((ids: number[]) => ids.map((id) => rowsById.get(id)).filter(Boolean));
      const queryChroma = mock(() =>
        Promise.resolve({
          ids: [recent.id, old.id],
          distances: [0.1, 0.2],
          metadatas: [
            {
              sqlite_id: recent.id,
              doc_type: "observation",
              created_at_epoch: recent.created_at_epoch,
            },
            {
              sqlite_id: old.id,
              doc_type: "observation",
              created_at_epoch: old.created_at_epoch,
            },
          ],
        }),
      );
      const sessionStore = {
        getObservationsByIds,
        getSessionSummariesByIds: mock(() => []),
        getUserPromptsByIds: mock(() => []),
      };
      const searchOrchestrator = new SearchOrchestrator(
        {
          searchObservations: mock(() => []),
          searchSessions: mock(() => []),
          searchUserPrompts: mock(() => []),
        } as any,
        sessionStore as any,
        { queryChroma } as any,
      );
      const builder = new CorpusBuilder(sessionStore as any, searchOrchestrator, {
        write: mock(() => undefined),
      } as any);

      const corpus = await builder.build("everything-about-corpora", "", {
        query: "corpus filters",
      });

      expect(corpus.observations.map((o) => o.id).sort()).toEqual([recent.id, old.id]);
    });
  });
});

describe("corpus-evidence.test.ts", () => {
  async function build(rows: object[]) {
    const builder = new CorpusBuilder(
      { getObservationsByIds: () => rows } as any,
      { search: async () => ({ results: { observations: rows } }) } as any,
      { write() {} } as any,
    );
    return builder.build("investigation", "Archive", {});
  }

  const row = {
    id: 173,
    type: "decision",
    project: "store",
    title: "Same title",
    created_at_epoch: 1000,
    created_at: new Date(1000).toISOString(),
  };

  test("a text-only observation carries its evidence into a knowledge session", async () => {
    const corpus = await build([
      { ...row, text: "Keep the old checkpoint." },
      { ...row, id: 174, narrative: "Current narrative", text: "stale text" },
    ]);
    const rendered = new CorpusRenderer().renderCorpus(corpus);
    assert.match(rendered, /Keep the old checkpoint/);
    assert.match(rendered, /Current narrative/);
    assert.doesNotMatch(rendered, /stale text/);
  });

  test("equally named observations expose their source identifiers for citation", async () => {
    const corpus = await build([row, { ...row, id: 174 }]);
    const rendered = new CorpusRenderer().renderCorpus(corpus);
    assert.match(rendered, /#173\b/);
    assert.match(rendered, /#174\b/);
  });

  test("custom mode types count numerically even when an ID names an object property", async () => {
    const corpus = await build([
      { ...row, type: "constructor" },
      { ...row, id: 174, type: "constructor" },
    ]);
    assert.equal(corpus.stats.type_breakdown.constructor, 2);
  });
});

describe("corpus-legacy-lists.test.ts", () => {
  const row = {
    id: 11,
    type: "discovery",
    title: "Storage layout",
    project: "archive",
    created_at_epoch: 1000,
    created_at: new Date(1000).toISOString(),
    files_read: "[]",
    files_modified: "[]",
  };

  async function build(facts: string, concepts: string) {
    const rows = [{ ...row, facts, concepts }];
    return new CorpusBuilder(
      { getObservationsByIds: () => rows } as any,
      { search: async () => ({ results: { observations: rows } }) } as any,
      { write() {} } as any,
    ).build("archive", "", {}, { writeFile: false });
  }

  test("keeps plain legacy facts and concepts in knowledge context", async () => {
    const corpus = await build("检查点保存在独立目录", "恢复流程");
    expect(corpus.observations[0].facts).toEqual(["检查点保存在独立目录"]);
    expect(corpus.observations[0].concepts).toEqual(["恢复流程"]);
    expect(new CorpusRenderer().renderCorpus(corpus)).toContain("检查点保存在独立目录");
  });

  test("decodes JSON-string legacy facts and concepts without losing evidence", async () => {
    const corpus = await build(JSON.stringify("The checkpoint is durable."), JSON.stringify("recovery"));
    expect(corpus.observations[0].facts).toEqual(["The checkpoint is durable."]);
    expect(corpus.observations[0].concepts).toEqual(["recovery"]);
  });

  test("keeps structured list entries and excludes blank or non-string items", async () => {
    const corpus = await build('["first", "", "  ", null, 12, "second"]', '["recovery"]');
    expect(corpus.observations[0].facts).toEqual(["first", "second"]);
    expect(corpus.observations[0].concepts).toEqual(["recovery"]);
  });
});

describe("corpus-literal-filters.test.ts", () => {
  const fixture = String.raw`
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { SessionSearch } from './src/services/sqlite/SessionSearch.ts';
  import { SearchOrchestrator } from './src/services/worker/search/SearchOrchestrator.ts';
  import { CorpusBuilder } from './src/services/worker/knowledge/CorpusBuilder.ts';
  const store = new SessionStore(':memory:');
  const sid = store.createSDKSession('host', 'literal-project', 'ask');
  store.ensureMemorySessionIdRegistered(sid, 'memory');
  const make = (title, concepts, files_read) => store.storeObservation('memory', 'literal-project', {
    type: 'discovery', title, subtitle: null, narrative: title, facts: [], concepts, files_read, files_modified: []
  }, 1);
  make('Wanted literal', ['tradeoff, measured'], ['src/report,final.ts']);
  make('Unrelated split match', ['tradeoff'], ['src/report.ts']);
  const search = new SessionSearch(store.db);
  const builder = new CorpusBuilder(store, new SearchOrchestrator(search, store, null), {});
  try {
    const file = await builder.build('literal-file', '', { project: 'literal-project', files: ['src/report,final.ts'] }, { writeFile: false });
    const concept = await builder.build('literal-concept', '', { project: 'literal-project', concepts: ['tradeoff, measured'] }, { writeFile: false });
    const alternatives = await builder.build('alternatives', '', { project: 'literal-project', files: ['src/report,final.ts', 'src/report.ts'] }, { writeFile: false });
    console.log(JSON.stringify({ file: file.observations.map(o => o.title), concept: concept.observations.map(o => o.title), alternatives: alternatives.observations.map(o => o.title) }));
  } finally { store.close(); }
`;

  describe("corpus literal array filters", () => {
    it("preserves commas inside filenames and concepts through production search", () => {
      const dir = mkdtempSync(join(tmpdir(), "corpus-literals-"));
      try {
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../../.."),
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
        expect(result.file).toEqual(["Wanted literal"]);
        expect(result.concept).toEqual(["Wanted literal"]);
        expect(result.alternatives.sort()).toEqual(["Unrelated split match", "Wanted literal"]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("corpus-observation-scope.test.ts", () => {
  const fixture = String.raw`
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { SessionSearch } from './src/services/sqlite/SessionSearch.ts';
  import { SearchOrchestrator } from './src/services/worker/search/SearchOrchestrator.ts';
  import { CorpusBuilder } from './src/services/worker/knowledge/CorpusBuilder.ts';
  import { ChromaSync } from './src/services/sync/ChromaSync.ts';
  import { ChromaMcpManager } from './src/services/sync/ChromaMcpManager.ts';
  const store = new SessionStore(':memory:');
  const sid = store.createSDKSession('host', 'scope-project', 'ask');
  store.ensureMemorySessionIdRegistered(sid, 'memory');
  const epoch = Date.now();
  const make = title => store.storeObservation('memory', 'scope-project', {
    type: 'discovery', title, subtitle: null, narrative: title, facts: [], concepts: [], files_read: [], files_modified: []
  }, 1, 0, epoch).id;
  const first = make('One meaning-related finding'); const second = make('Another meaning-related finding');
  const doc = (id, doc_type, sqlite_id) => ({ id, metadata: { doc_type, sqlite_id, project: 'scope-project', created_at_epoch: epoch } });
  const docs = [doc('obs_' + first + '_narrative', 'observation', first)];
  for (let i = 0; i < 150; i++) {
    const id = store.saveUserPrompt('host', i + 1, 'A related opening task ' + i, sid);
    docs.push(doc('prompt_' + id, 'user_prompt', id));
  }
  docs.push(doc('obs_' + second + '_narrative', 'observation', second));
  const matches = (where, meta) => !where || (where.$and ? where.$and.every(w => matches(w, meta)) : where.$or ? where.$or.some(w => matches(w, meta)) : Object.entries(where).every(([key, value]) => typeof value === 'object' && value.$in ? value.$in.includes(meta[key]) : meta[key] === value));
  const calls = [];
  ChromaMcpManager.getInstance().callTool = async (tool, args) => {
    if (tool === 'chroma_create_collection') return {};
    if (tool !== 'chroma_query_documents') throw new Error('unexpected tool ' + tool);
    calls.push(args);
    const hits = docs.filter(d => matches(args.where, d.metadata)).slice(0, args.n_results);
    return { ids: [hits.map(d => d.id)], metadatas: [hits.map(d => d.metadata)], distances: [hits.map((d, i) => i / 1000)] };
  };
  try {
    const builder = new CorpusBuilder(store, new SearchOrchestrator(new SessionSearch(store.db), store, new ChromaSync('scope-project')), {});
    const corpus = await builder.build('semantic', '', { project: 'scope-project', query: 'unindexed semantic request', limit: 10 }, { writeFile: false });
    console.log(JSON.stringify({ titles: corpus.observations.map(o => o.title), observationIds: [first, second], calls }));
  } finally { store.close(); }
`;

  describe("corpus observation-only semantic selection", () => {
    it("keeps prompts from consuming the observation candidate budget", () => {
      const dir = mkdtempSync(join(tmpdir(), "corpus-scope-"));
      try {
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../../.."),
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
        expect(result.titles.sort()).toEqual(["Another meaning-related finding", "One meaning-related finding"]);
        // The category reaches Chroma as a doc_type clause or, when the fallback is
        // narrowed to the rows in scope (#5091), as exactly the observations' ids.
        const ascending = (ids: number[] = []) => [...ids].sort((a, b) => a - b);
        const observationIds = JSON.stringify(ascending(result.observationIds));
        expect(
          result.calls.some(
            (call: { where?: any }) =>
              JSON.stringify(call.where ?? {}).includes("observation") ||
              JSON.stringify(ascending(call.where?.sqlite_id?.$in)) === observationIds,
          ),
        ).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("corpus-project-read-keys.test.ts", () => {
  let store: SessionStore;

  afterEach(() => store?.close());

  function fixture() {
    store = new SessionStore(":memory:");
    const rows: Array<{ id: number; project: string; created_at_epoch: number }> = [];
    const add = (project: string, title: string, mergedInto?: string) => {
      const sid = store.createSDKSession(title, project, "prompt");
      const memory = store.ensureMemorySessionIdRegistered(sid, "memory-" + title);
      const epoch = Date.now();
      const { id } = store.storeObservation(
        memory,
        project,
        {
          type: "discovery",
          title,
          subtitle: null,
          narrative: "needle",
          facts: [],
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
        0,
        epoch,
      );
      if (mergedInto) store.db.run("UPDATE observations SET merged_into_project = ? WHERE id = ?", [mergedInto, id]);
      rows.push({ id, project, created_at_epoch: epoch });
      return id;
    };
    // A whole repo merge must retain the worktree rows it had already adopted.
    const own = add("work", "own");
    const repo = add("repo", "repo", "work");
    const worktree = add("repo/feature", "worktree", "repo");
    const adopted = add("private", "adopted", "work");
    add("private", "unadopted");
    add("unrelated", "unrelated");
    // Whole merges retain every generation, not only the first adopted worktree.
    const deep = add("deep", "adopted-through-chain", "repo/feature");
    // A partial source is not a read key. Neither its direct nor deeper adopted
    // descendants may cross that boundary into work, even in semantic results.
    add("private/feature", "unadopted-child", "private");
    add("private/deep", "unadopted-grandchild", "private/feature");
    const search = new SessionSearch(store.db);
    const chroma = {
      queryChroma: async () => ({
        ids: rows.map((row) => row.id),
        distances: rows.map(() => 0.1),
        metadatas: rows.map((row) => ({
          ...row,
          sqlite_id: row.id,
          doc_type: "observation",
        })),
      }),
    } as unknown as ChromaSync;
    return {
      search,
      chroma,
      expected: [own, repo, worktree, adopted, deep].sort((a, b) => a - b),
    };
  }

  describe("corpus project scope matches interactive memory retrieval", () => {
    for (const mode of ["filter-only", "keyword", "semantic", "semantic-empty"] as const) {
      it(`keeps whole merge chains without crossing partial adoption (${mode})`, async () => {
        const { search, chroma, expected } = fixture();
        const query = mode === "filter-only" ? undefined : "needle";
        const vector = mode.startsWith("semantic") ? chroma : null;
        if (mode === "semantic-empty")
          chroma.queryChroma = async () => ({
            ids: [],
            distances: [],
            metadatas: [],
          });
        const manager = new SearchManager(search, store, vector, new FormattingService(), new TimelineService());
        const interactive = await manager.search({
          project: "work",
          query,
          type: "observations",
          format: "json",
          limit: 50,
        });
        expect(
          interactive.observations.map((row: { id: number }) => row.id).sort((a: number, b: number) => a - b),
        ).toEqual(expected);
        const builder = new CorpusBuilder(store, new SearchOrchestrator(search, store, vector), {} as any);
        const corpus = await builder.build(
          "merged-project",
          "",
          { project: "work", query, limit: 50 },
          { writeFile: false },
        );
        expect(corpus.observations.map((row) => row.id).sort((a, b) => a - b)).toEqual(expected);
        expect(corpus.filter.project).toBe("work");
      });
    }
  });
});

describe("corpus-store-atomic.test.ts", () => {
  function corpus(name: string, description: string): CorpusFile {
    return {
      version: 1,
      name,
      description,
      created_at: "2026-11-02",
      updated_at: "2026-11-02",
      filter: {},
      stats: {
        observation_count: 0,
        token_estimate: 0,
        date_range: { earliest: "", latest: "" },
        type_breakdown: {},
      },
      system_prompt: "",
      session_id: null,
      observations: [],
    };
  }

  describe("CorpusStore interrupted writes", () => {
    it("preserves an existing corpus when the replacement write fails after writing bytes", () => {
      const store = new CorpusStore();
      const name = `atomic-failure-${process.pid}`;
      const original = corpus(name, "previous successful build");
      store.write(original);
      const file = join(paths.corpora(), `${name}.corpus.json`);
      const before = fs.readFileSync(file, "utf8");
      const writeFile = fs.writeFileSync;
      const writeFd = fs.writeSync;
      const failure = Object.assign(new Error("simulated disk full"), {
        code: "ENOSPC",
      });
      let injected = 0;
      const fileSpy = spyOn(fs, "writeFileSync").mockImplementation((target: any) => {
        writeFile(target, "{");
        injected++;
        throw failure;
      });
      const fdSpy = spyOn(fs, "writeSync").mockImplementation((fd: number) => {
        writeFd(fd, Buffer.from("{"));
        injected++;
        throw failure;
      });
      try {
        expect(() => store.write(corpus(name, "new build"))).toThrow("simulated disk full");
        expect(injected).toBe(1);
        expect(fs.readFileSync(file, "utf8")).toBe(before);
        expect(store.read(name)).toEqual(original);
        expect(
          fs.readdirSync(paths.corpora()).filter((entry) => entry.includes(name) && entry.endsWith(".tmp")),
        ).toEqual([]);
      } finally {
        fileSpy.mockRestore();
        fdSpy.mockRestore();
        store.delete(name);
      }
    });
  });
});

describe("corpus-store-name-validation.test.ts", () => {
  /**
   * A corpus name outside [a-zA-Z0-9._-] is bad client input, not a server fault.
   * The store must reject it with a 400 AppError so BaseRouteHandler.handleError
   * returns a clean 400 and never routes it to error tracking as a 500 exception.
   */

  describe("CorpusStore name validation", () => {
    const badNames = ["bad name", "has/slash", "café", "a b c", "../escape"];

    for (const name of badNames) {
      it(`throws a 400 AppError from read() for "${name}"`, () => {
        const store = new CorpusStore();
        let thrown: unknown;
        try {
          store.read(name);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(AppError);
        expect((thrown as AppError).statusCode).toBe(400);
      });

      it(`throws a 400 AppError from delete() for "${name}"`, () => {
        const store = new CorpusStore();
        let thrown: unknown;
        try {
          store.delete(name);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(AppError);
        expect((thrown as AppError).statusCode).toBe(400);
      });
    }

    it("accepts a valid name (read returns null when absent, no throw)", () => {
      const store = new CorpusStore();
      expect(store.read("valid.name_1-2")).toBeNull();
    });
  });
});

describe("knowledge-agent-resume-error.test.ts", () => {
  describe("KnowledgeAgent isSessionResumeError", () => {
    it("matches the SDK error for a session the CLI cannot resume", () => {
      // Shape produced by the Agent SDK: exit error + stderr tail carrying the CLI line.
      const sdkError = new Error(
        "Claude Code process exited with code 1. stderr: No conversation found with session ID: 7f3c2a10-0000-4000-8000-000000000000",
      );
      expect(isSessionResumeError(sdkError)).toBe(true);
    });

    it('does not reprime on generic errors that merely mention sessions or "not found"', () => {
      for (const message of [
        "Claude Code process exited with code 1",
        "Claude Code executable not found at /usr/local/bin/claude",
        "Model not found",
        "session expired",
        "invalid session token",
        "Failed to resume streaming response",
        "Claude Code process aborted by user",
        "No conversation found to continue",
      ]) {
        expect(isSessionResumeError(new Error(message))).toBe(false);
      }
    });
  });
});

describe("knowledge-cli-probe-http.test.ts", () => {
  // The real executable resolver launches this local CLI. It waits for a health

  // request to release it, with a deadline so the blocking baseline still exits.

  const cliProgram = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.KNOWLEDGE_PROBE_TEST_DIR;
const args = process.argv.slice(2);
const mode = fs.readFileSync(path.join(dir, 'mode'), 'utf8');
const log = value => fs.appendFileSync(path.join(dir, 'probes.jsonl'), JSON.stringify(value) + '\n');
if (mode === 'incompatible') {
  log({ args });
  if (args.includes('--permission-mode')) {
    process.stderr.write('dontAsk is not supported\n');
    process.exit(1);
  }
  console.log('2.0.42 (Claude Code)');
} else {
  fs.writeFileSync(path.join(dir, 'started'), 'ready');
  const deadline = Date.now() + 1200;
  const timer = setInterval(() => {
    const released = fs.existsSync(path.join(dir, 'released'));
    if (!released && Date.now() < deadline) return;
    clearInterval(timer);
    log({ args, healthServedDuringProbe: released });
    console.log('2.1.999 (Claude Code)');
  }, 10);
}
`;

  const fixture = String.raw`
  import { mock } from 'bun:test';
  import express from './src/services/server/http.ts';
  import { existsSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
  import { join } from 'node:path';
  import { once } from 'node:events';
  const directory = process.env.KNOWLEDGE_PROBE_TEST_DIR;
  const cliPath = join(directory, 'claude with spaces');
  writeFileSync(cliPath, ${JSON.stringify(cliProgram)}, { mode: 0o755 });
  let sdkCalls = [];
  mock.module('@anthropic-ai/claude-agent-sdk', () => ({ query: ({ options }) => {
    sdkCalls.push({ path: options.pathToClaudeCodeExecutable, permissionMode: options.permissionMode,
      tools: options.tools, allowedTools: options.allowedTools });
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'fixture-session' };
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Fixture answer' }] } };
      yield { type: 'result', subtype: 'success', is_error: false, session_id: 'fixture-session' };
    })();
  } }));
  const envModule = await import('./src/shared/EnvManager.ts');
  mock.module('./src/shared/EnvManager.ts', () => ({ ...envModule, buildIsolatedEnvWithFreshOAuth: async () => ({ PATH: process.env.PATH }) }));
  const { _internals, findClaudeExecutable, resetClaudeExecutableCache } = await import('./src/shared/find-claude-executable.ts');
  _internals.loadSettings = () => ({ CLAUDE_CODE_PATH: cliPath });
  const { KnowledgeAgent } = await import('./src/services/worker/knowledge/KnowledgeAgent.ts');
  const { CorpusStore } = await import('./src/services/worker/knowledge/CorpusStore.ts');
  const { CorpusRoutes } = await import('./src/services/worker/http/routes/CorpusRoutes.ts');
  const store = new CorpusStore();
  const app = express();
  app.use(express.json());
  app.get('/health', (_req, res) => {
    writeFileSync(join(directory, 'released'), 'health served');
    res.json({ ok: true });
  });
  new CorpusRoutes(store, {}, new KnowledgeAgent(store)).setupRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const outcomes = [];
  try {
    for (const scenario of ['prime', 'query', 'incompatible', 'launch-failure']) {
      resetClaudeExecutableCache();
      sdkCalls = [];
      for (const name of ['started', 'released', 'probes.jsonl']) rmSync(join(directory, name), { force: true });
      writeFileSync(join(directory, 'mode'), scenario === 'incompatible' ? 'incompatible' : 'capable');
      writeFileSync(cliPath, scenario === 'launch-failure' ? '#!/nonexistent-knowledge-fixture-interpreter\n' : ${JSON.stringify(cliProgram)}, { mode: 0o755 });
      const corpus = { version: 1, name: 'fixture', description: '', created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(), filter: {},
        stats: { observation_count: 0, token_estimate: 0, date_range: { earliest: '', latest: '' }, type_breakdown: {} },
        system_prompt: 'Use only this corpus', session_id: scenario === 'query' ? 'previous-session' : null, observations: [] };
      store.write(corpus);
      const operation = scenario === 'query' ? 'query' : 'prime';
      const request = () => fetch(origin + '/api/corpus/fixture/' + operation, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: 'Question' }),
      });
      const pending = request();
      if (scenario === 'prime' || scenario === 'query') {
        const deadline = Date.now() + 5000;
        while (!existsSync(join(directory, 'started')) && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        if (!existsSync(join(directory, 'started'))) throw new Error('CLI probe did not start');
        const health = await fetch(origin + '/health');
        if (!health.ok) throw new Error('Health request failed');
      }
      const response = await pending;
      const body = await response.json();
      if (scenario === 'prime' || scenario === 'query') {
        const repeated = await request();
        if (!repeated.ok) throw new Error('Cached request failed: ' + await repeated.text());
      }
      const logPath = join(directory, 'probes.jsonl');
      const probes = existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
      outcomes.push({ scenario, status: response.status, body, probes, sdkCalls,
        diskSession: store.read('fixture').session_id });
    }

    // Concurrent observers use the same resolver before waiting for an SDK
    // slot. Count actual CLI children, while health still releases the probe.
    resetClaudeExecutableCache();
    for (const name of ['started', 'released', 'probes.jsonl']) rmSync(join(directory, name), { force: true });
    writeFileSync(cliPath, ${JSON.stringify(cliProgram)}, { mode: 0o755 });
    writeFileSync(join(directory, 'mode'), 'capable');
    const parallel = Promise.all(Array.from({ length: 8 }, () => findClaudeExecutable('SDK')));
    const deadline = Date.now() + 5000;
    while (!existsSync(join(directory, 'started')) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    if (!existsSync(join(directory, 'started'))) throw new Error('Concurrent CLI probe did not start');
    await fetch(origin + '/health');
    const paths = await parallel;
    const readProbes = () => readFileSync(join(directory, 'probes.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    outcomes.push({ scenario: 'concurrent', paths, probes: readProbes() });

    // A shared failure is not a negative cache: updating the same executable
    // must let the next request retry without a worker restart.
    resetClaudeExecutableCache();
    rmSync(join(directory, 'probes.jsonl'), { force: true });
    writeFileSync(join(directory, 'mode'), 'incompatible');
    const failed = await Promise.allSettled(Array.from({ length: 4 }, () => findClaudeExecutable('SDK')));
    const failureProbes = readProbes();
    writeFileSync(join(directory, 'mode'), 'capable');
    const recovered = await findClaudeExecutable('SDK');
    outcomes.push({ scenario: 'concurrent-failure', errors: failed.map(result => result.status === 'rejected' ? String(result.reason) : null),
      failureProbes, paths: [recovered], probes: readProbes() });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  console.log(JSON.stringify(outcomes));
`;

  interface Outcome {
    scenario: string;
    status: number;
    body: { code?: string; session_id?: string; answer?: string; error?: string };
    probes: Array<{ args: string[]; healthServedDuringProbe?: boolean }>;
    sdkCalls: Array<{
      path: string;
      permissionMode: string;
      tools: string[];
      allowedTools: string[];
    }>;
    diskSession: string | null;
    paths?: string[];
    errors?: Array<string | null>;
    failureProbes?: Array<{ args: string[] }>;
  }

  // POSIX executable fixtures exercise real child processes; Windows discovery

  // and capability decisions remain covered by find-claude-executable.test.ts.

  describe.skipIf(process.platform === "win32")("knowledge CLI probes and concurrent HTTP requests", () => {
    let outcomes: Outcome[];
    const outcome = (scenario: string) => outcomes.find((value) => value.scenario === scenario)!;

    beforeAll(() => {
      const directory = mkdtempSync(join(tmpdir(), "knowledge-cli-http-"));
      try {
        const child = Bun.spawnSync([process.execPath, "--preload", "./tests/preload.ts", "-e", fixture], {
          cwd: join(import.meta.dir, "../../.."),
          env: {
            ...process.env,
            KNOWLEDGE_PROBE_TEST_DIR: directory,
            CLAUDE_MEM_DATA_DIR: join(directory, "data"),
            CLAUDE_CONFIG_DIR: join(directory, "config"),
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 30000,
        });
        if (child.exitCode !== 0) throw new Error(new TextDecoder().decode(child.stderr));
        outcomes = JSON.parse(new TextDecoder().decode(child.stdout).trim().split("\n").at(-1)!);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }, 35000);

    for (const scenario of ["prime", "query"]) {
      it(`serves health while the ${scenario} request awaits a native CLI capability probe`, () => {
        expect(outcome(scenario).probes[0].healthServedDuringProbe).toBe(true);
      });

      it(`keeps ${scenario} results, capability flags, cached resolution and tool denial intact`, () => {
        const result = outcome(scenario);
        expect(result.status).toBe(200);
        expect(result.diskSession).toBe("fixture-session");
        expect(result.probes).toHaveLength(1);
        expect(result.probes[0].args).toEqual(["--permission-mode", "dontAsk", "--version"]);
        expect(result.sdkCalls).toHaveLength(2);
        for (const call of result.sdkCalls) {
          expect(call.path.endsWith("claude with spaces")).toBe(true);
          expect(call.permissionMode).toBe("dontAsk");
          expect(call.tools).toEqual([]);
          expect(call.allowedTools).toEqual([]);
        }
        if (scenario === "query") expect(result.body.answer).toBe("Fixture answer");
      });
    }

    it("still reports a CLI that rejects dontAsk as setup-required without starting an SDK request", () => {
      const result = outcome("incompatible");
      expect(result.status).toBe(424);
      expect(result.body.code).toBe("CLAUDE_CLI_SETUP_REQUIRED");
      expect(result.sdkCalls).toEqual([]);
      expect(result.probes.map((probe) => probe.args)).toEqual([
        ["--permission-mode", "dontAsk", "--version"],
        ["--version"],
      ]);
    });

    it("keeps a present but unspawnable CLI as a server fault", () => {
      const result = outcome("launch-failure");
      expect(result.status).toBe(500);
      expect(result.sdkCalls).toEqual([]);
      expect(result.body.error).toContain("ENOENT");
    });

    it("shares one native capability process across concurrent observer resolutions", () => {
      const result = outcome("concurrent");
      expect(result.paths).toHaveLength(8);
      expect(new Set(result.paths).size).toBe(1);
      expect(result.probes).toHaveLength(1);
      expect(result.probes[0].args).toEqual(["--permission-mode", "dontAsk", "--version"]);
      expect(result.probes[0].healthServedDuringProbe).toBe(true);
    });

    it("shares a native failure but retries the same path after the executable is updated", () => {
      const result = outcome("concurrent-failure");
      expect(result.errors).toHaveLength(4);
      expect(result.errors!.every((error) => error?.includes("too old"))).toBe(true);
      expect(result.failureProbes!.map((probe) => probe.args)).toEqual([
        ["--permission-mode", "dontAsk", "--version"],
        ["--version"],
      ]);
      expect(result.paths![0].endsWith("claude with spaces")).toBe(true);
      expect(result.probes).toHaveLength(3);
    });
  });
});

describe("knowledge-multipart-answer.test.ts", () => {
  // The real KnowledgeAgent and CorpusStore run in an isolated child. Only the

  // external SDK stream, CLI discovery and credential preparation are replaced.

  // https://code.claude.com/docs/en/agent-sdk/streaming-output#message-flow:

  // each assistant message carries its own completed content block, even when

  // several blocks share one API message ID.

  const fixture = String.raw`
  import { mock } from 'bun:test';
  let scenario = '';
  let calls = [];
  let sequence = 0;
  const session = 'current-knowledge-session';
  const first = 'The database indexes source evidence (#7).\n\n';
  const second = 'The worker retains the original prompt (#8).';
  const assistant = (block) => ({
    type: 'assistant', session_id: session, uuid: 'frame-' + (++sequence),
    parent_tool_use_id: null,
    message: { id: 'msg-complete-answer', type: 'message', role: 'assistant',
      model: 'protocol-fixture', content: [block], stop_reason: null,
      stop_sequence: null, usage: { input_tokens: 12, output_tokens: 20 } },
  });
  const success = () => ({
    type: 'result', session_id: session, subtype: 'success', is_error: false,
    result: first + second,
  });
  mock.module('@anthropic-ai/claude-agent-sdk', () => ({
    query: ({ options }) => {
      calls.push({ resume: options.resume ?? null, tools: options.tools });
      return (async function* () {
        if (scenario === 'resume' && options.resume === 'old-session') {
          yield { type: 'result', session_id: 'unsaved-session',
            subtype: 'error_during_execution', is_error: true,
            errors: ['No conversation found with session ID: old-session'] };
          return;
        }
        yield { type: 'system', subtype: 'init', session_id: session };
        if (!options.resume) {
          yield assistant({ type: 'text', text: 'Primed corpus acknowledgement.' });
          yield success();
          return;
        }
        yield assistant({ type: 'text', text: scenario === 'single' ? first + second : first });
        if (scenario !== 'single') {
          yield assistant({ type: 'thinking', thinking: 'not answer text', signature: 'fixture' });
          yield assistant({ type: 'text', text: second });
        }
        if (scenario === 'textless-tail') {
          yield assistant({ type: 'redacted_thinking', data: 'not answer text' });
        }
        if (scenario === 'missing') return;
        if (scenario === 'failure') {
          yield { type: 'result', session_id: session, subtype: 'error_max_turns',
            is_error: true, errors: ['turn budget exceeded'] };
          return;
        }
        yield success();
        if (scenario === 'process-exit') throw new Error('process exit after successful result');
      })();
    },
  }));
  mock.module('./src/shared/EnvManager.ts', () => ({
    buildIsolatedEnvWithFreshOAuth: async () => ({ PATH: process.env.PATH }),
  }));
  mock.module('./src/shared/find-claude-executable.ts', () => ({
    findClaudeExecutable: () => '/protocol-fixture/claude',
    isClaudeExecutableUnspawnable: () => false,
  }));
  const { KnowledgeAgent } = await import('./src/services/worker/knowledge/KnowledgeAgent.ts');
  const { CorpusStore } = await import('./src/services/worker/knowledge/CorpusStore.ts');
  const store = new CorpusStore();
  const agent = new KnowledgeAgent(store);
  const outcomes = [];
  for (scenario of ['multipart', 'textless-tail', 'process-exit', 'resume', 'single', 'failure', 'missing']) {
    calls = [];
    const corpus = {
      version: 1, name: scenario, description: 'Knowledge answer fixture',
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      filter: {}, stats: { observation_count: 0, token_estimate: 0,
        date_range: { earliest: '', latest: '' }, type_breakdown: {} },
      system_prompt: 'Answer only from the corpus', session_id: 'old-session', observations: [],
    };
    store.write(corpus);
    let result, error;
    try { result = await agent.query(corpus, 'Which evidence is retained?'); }
    catch (caught) { error = String(caught); }
    outcomes.push({
      scenario, result, error, calls, memorySession: corpus.session_id,
      diskSession: store.read(corpus.name).session_id,
    });
  }
  console.log(JSON.stringify(outcomes));
`;

  interface Outcome {
    scenario: string;
    result?: { answer: string; session_id: string };
    error?: string;
    calls: Array<{ resume: string | null; tools: string[] }>;
    memorySession: string;
    diskSession: string;
  }

  describe("complete knowledge answers across SDK content blocks", () => {
    let outcomes: Outcome[] = [];
    const answer = "The database indexes source evidence (#7).\n\nThe worker retains the original prompt (#8).";

    beforeAll(() => {
      const directory = mkdtempSync(join(tmpdir(), "knowledge-multipart-"));
      try {
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../../.."),
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: join(directory, "data"),
            CLAUDE_CONFIG_DIR: join(directory, "config"),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
        outcomes = JSON.parse(new TextDecoder().decode(run.stdout).trim().split("\n").at(-1)!);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    for (const scenario of ["multipart", "textless-tail", "process-exit", "resume", "single"]) {
      it("returns the complete answer for " + scenario, () => {
        const outcome = outcomes.find((entry) => entry.scenario === scenario)!;
        expect(outcome.error).toBeUndefined();
        expect(outcome.result).toEqual({
          answer,
          session_id: "current-knowledge-session",
        });
        expect(outcome.memorySession).toBe("current-knowledge-session");
        expect(outcome.diskSession).toBe("current-knowledge-session");
        expect(outcome.calls.map((call) => call.resume)).toEqual(
          scenario === "resume" ? ["old-session", null, "current-knowledge-session"] : ["old-session"],
        );
        expect(outcome.calls.every((call) => call.tools.length === 0)).toBe(true);
      });
    }

    for (const scenario of ["failure", "missing"]) {
      it("rejects " + scenario + " without returning partial text or persisting its session", () => {
        const outcome = outcomes.find((entry) => entry.scenario === scenario)!;
        expect(outcome.result).toBeUndefined();
        expect(outcome.error).toContain(
          scenario === "failure" ? "turn budget exceeded" : "ended without a successful result",
        );
        expect(outcome.memorySession).toBe("old-session");
        expect(outcome.diskSession).toBe("old-session");
        expect(outcome.calls.map((call) => call.resume)).toEqual(["old-session"]);
      });
    }
  });
});

describe("knowledge-query-cancellation.test.ts", () => {
  // Run the production agent and file store in isolation. Only the external SDK

  // protocol and executable/OAuth discovery are replaced; no Claude process or

  // host credentials are used.

  const fixture = String.raw`
  import { mock } from 'bun:test';
  let scenario = '';
  let sdkCalls = [];
  let controller;
  const aborted = new Error('caller disconnected');
  function sdkQuery({ options }) {
    sdkCalls.push(options.resume ?? null);
    return (async function* () {
      if (scenario.includes('reprime') && options.resume === 'old-session') {
        yield { type: 'result', subtype: 'error_during_execution', is_error: true,
          errors: ['No conversation found with session ID: old-session'] };
        return;
      }
      const session_id = options.resume ? 'answer-session' : 'primed-session';
      yield { type: 'system', subtype: 'init', session_id };
      if (options.resume) yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Complete answer' }] } };
      yield { type: 'result', subtype: 'success', is_error: false, session_id, result: 'done' };
      // A cancelled SDK stream can finish normally instead of throwing.
      if (scenario.includes('abort') && (options.resume || scenario === 'prime-abort')) controller.abort(aborted);
    })();
  }
  mock.module('@anthropic-ai/claude-agent-sdk', () => ({ query: sdkQuery }));
  mock.module('./src/shared/EnvManager.ts', () => ({ buildIsolatedEnvWithFreshOAuth: async () => ({ PATH: process.env.PATH }) }));
  mock.module('./src/shared/find-claude-executable.ts', () => ({ findClaudeExecutable: () => '/fixture/claude', isClaudeExecutableUnspawnable: () => false }));
  const { KnowledgeAgent } = await import('./src/services/worker/knowledge/KnowledgeAgent.ts');
  const { CorpusStore } = await import('./src/services/worker/knowledge/CorpusStore.ts');
  const store = new CorpusStore();
  const agent = new KnowledgeAgent(store);
  const outcomes = [];
  for (scenario of ['query-abort', 'query-reprime-abort', 'query-success', 'query-reprime-success', 'prime-abort']) {
    controller = new AbortController();
    sdkCalls = [];
    const corpus = { version: 1, name: scenario, description: '', created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(), filter: {},
      stats: { observation_count: 0, token_estimate: 0, date_range: { earliest: '', latest: '' }, type_breakdown: {} },
      system_prompt: 'Use only this corpus', session_id: scenario === 'prime-abort' ? null : 'old-session', observations: [] };
    store.write(corpus);
    let result; let abortedAsRequested = false; let unexpectedError;
    try {
      result = scenario === 'prime-abort'
        ? await agent.prime(corpus, { abortController: controller })
        : await agent.query(corpus, 'question', { abortController: controller });
    } catch (error) {
      abortedAsRequested = error === aborted;
      if (!abortedAsRequested) unexpectedError = String(error);
    }
    outcomes.push({ scenario, result, abortedAsRequested, unexpectedError,
      memorySession: corpus.session_id, diskSession: store.read(corpus.name).session_id, sdkCalls });
  }
  console.log(JSON.stringify(outcomes));
`;

  interface Outcome {
    scenario: string;
    result?: { answer: string; session_id: string };
    abortedAsRequested: boolean;
    unexpectedError?: string;
    memorySession: string | null;
    diskSession: string | null;
    sdkCalls: Array<string | null>;
  }

  describe("knowledge query cancellation at SDK completion", () => {
    let outcomes: Outcome[];
    const outcomeFor = (scenario: string) => outcomes.find((entry) => entry.scenario === scenario)!;

    beforeAll(() => {
      const dir = mkdtempSync(join(tmpdir(), "knowledge-query-cancel-"));
      try {
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../../.."),
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: join(dir, "data"),
            CLAUDE_CONFIG_DIR: join(dir, "config"),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
        outcomes = JSON.parse(new TextDecoder().decode(run.stdout).trim().split("\n").at(-1)!);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("rejects a quietly aborted query without persisting its session or retrying", () => {
      const outcome = outcomeFor("query-abort");
      expect(outcome.abortedAsRequested).toBe(true);
      expect(outcome.result).toBeUndefined();
      expect(outcome.unexpectedError).toBeUndefined();
      expect(outcome.memorySession).toBe("old-session");
      expect(outcome.diskSession).toBe("old-session");
      expect(outcome.sdkCalls).toEqual(["old-session"]);
    });

    it("keeps the successful reprime session when its follow-up query is abandoned", () => {
      const outcome = outcomeFor("query-reprime-abort");
      expect(outcome.abortedAsRequested).toBe(true);
      expect(outcome.result).toBeUndefined();
      expect(outcome.unexpectedError).toBeUndefined();
      expect(outcome.memorySession).toBe("primed-session");
      expect(outcome.diskSession).toBe("primed-session");
      expect(outcome.sdkCalls).toEqual(["old-session", null, "primed-session"]);
    });

    it("still persists complete normal and reprime query results", () => {
      for (const scenario of ["query-success", "query-reprime-success"]) {
        const outcome = outcomeFor(scenario);
        expect(outcome.abortedAsRequested).toBe(false);
        expect(outcome.unexpectedError).toBeUndefined();
        expect(outcome.result).toEqual({
          answer: "Complete answer",
          session_id: "answer-session",
        });
        expect(outcome.diskSession).toBe("answer-session");
      }
    });

    it("preserves the existing no-persistence rule for an abandoned prime", () => {
      const outcome = outcomeFor("prime-abort");
      expect(outcome.abortedAsRequested).toBe(true);
      expect(outcome.result).toBeUndefined();
      expect(outcome.memorySession).toBeNull();
      expect(outcome.diskSession).toBeNull();
      expect(outcome.sdkCalls).toEqual([null]);
    });
  });
});

describe("knowledge-query-deadline.test.ts", () => {
  // Run the production KnowledgeAgent and CorpusStore in isolation. Only the

  // external SDK protocol and executable/OAuth discovery are replaced; no Claude

  // process or host credentials are used.

  const fixture = String.raw`
  import { mock } from 'bun:test';

  let scenario = '';
  let sdkCalls = [];

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function sdkQuery({ options }) {
    const callRecord = {
      resume: options.resume ?? null,
      hasAbortController: Boolean(options.abortController),
      aborted: false,
      returned: false,
    };
    options.abortController?.signal.addEventListener('abort', () => {
      callRecord.aborted = true;
    }, { once: true });
    sdkCalls.push(callRecord);

    const iterator = (async function* () {
      try {
        if (scenario === 'query-stall' || scenario === 'prime-stall' || scenario === 'caller-abort-stall') {
          await new Promise(() => {});
        }
        if (scenario === 'query-silent-under-cap') {
          // A large prime or answer is one content block: the SDK says nothing
          // between init and the finished block. Stay silent for most of the
          // 160ms cap, then answer; nothing may kill this as stalled.
          yield { type: 'system', subtype: 'init', session_id: 'active-session' };
          await sleep(110);
          yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Paris' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, session_id: 'active-session', result: 'done' };
          return;
        }
        if (scenario === 'query-chatty-past-cap') {
          // Keeps yielding every 20ms and never finishes; the 160ms absolute
          // cap must still terminate the call.
          while (true) {
            yield { type: 'system', subtype: 'status', session_id: 'old-session' };
            await sleep(20);
          }
        }
        if (scenario === 'reprime-stall') {
          if (options.resume === 'old-session') {
            yield {
              type: 'result',
              subtype: 'error_during_execution',
              is_error: true,
              errors: ['No conversation found with session ID: old-session'],
            };
            return;
          }
          // Auto-reprime hangs forever.
          await new Promise(() => {});
        }
        if (scenario === 'reprime-retry-stall') {
          if (options.resume === 'old-session') {
            yield {
              type: 'result',
              subtype: 'error_during_execution',
              is_error: true,
              errors: ['No conversation found with session ID: old-session'],
            };
            return;
          }
          if (!options.resume) {
            yield { type: 'system', subtype: 'init', session_id: 'primed-session' };
            yield { type: 'result', subtype: 'success', is_error: false, session_id: 'primed-session', result: 'done' };
            return;
          }
          // Retried query hangs forever.
          await new Promise(() => {});
        }
      } finally {
        callRecord.returned = true;
      }
    })();

    return iterator;
  }

  mock.module('@anthropic-ai/claude-agent-sdk', () => ({ query: sdkQuery }));
  // A setup step that never settles: a hung which/where.exe or OAuth refresh.
  mock.module('./src/shared/EnvManager.ts', () => ({
    buildIsolatedEnvWithFreshOAuth: () => scenario === 'setup-oauth-stall'
      ? new Promise(() => {})
      : Promise.resolve({ PATH: process.env.PATH }),
  }));
  mock.module('./src/shared/find-claude-executable.ts', () => ({
    findClaudeExecutable: () => scenario === 'setup-executable-stall' || scenario === 'setup-caller-abort'
      ? new Promise(() => {})
      : Promise.resolve('/fixture/claude'),
    isClaudeExecutableUnspawnable: () => false,
  }));

  const { KnowledgeAgent } = await import('./src/services/worker/knowledge/KnowledgeAgent.ts');
  const { CorpusStore } = await import('./src/services/worker/knowledge/CorpusStore.ts');
  const store = new CorpusStore();
  const agent = new KnowledgeAgent(store, { absoluteCapMs: 160 });

  const scenarios = [
    'query-stall',
    'prime-stall',
    'query-silent-under-cap',
    'query-chatty-past-cap',
    'reprime-stall',
    'reprime-retry-stall',
    'caller-abort-stall',
    'setup-executable-stall',
    'setup-oauth-stall',
    'setup-caller-abort',
  ];

  const outcomes = [];
  for (scenario of scenarios) {
    sdkCalls = [];
    const corpus = {
      version: 1,
      name: scenario,
      description: '',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      filter: {},
      stats: { observation_count: 0, token_estimate: 0, date_range: { earliest: '', latest: '' }, type_breakdown: {} },
      system_prompt: 'Use only this corpus',
      session_id: scenario === 'prime-stall' || scenario === 'setup-oauth-stall' ? null : 'old-session',
      observations: [],
    };
    store.write(corpus);

    const callerController = new AbortController();
    const callerReason = new Error('caller hung up');
    if (scenario === 'caller-abort-stall' || scenario === 'setup-caller-abort') {
      setTimeout(() => callerController.abort(callerReason), 25);
    }

    const startedAt = Date.now();
    let settled = false;
    let result;
    let errorMessage;
    let errorStatus;
    let errorCode;
    let matchedCallerReason = false;

    const callPromise = scenario === 'prime-stall' || scenario === 'setup-oauth-stall'
      ? agent.prime(corpus, { abortController: callerController })
      : agent.query(corpus, 'question', { abortController: callerController });

    const guard = new Promise((resolve) => setTimeout(() => resolve('TIMED_OUT_IN_TEST'), 600));
    const race = await Promise.race([
      callPromise.then(
        (val) => { settled = true; result = val; return 'OK'; },
        (err) => {
          settled = true;
          errorMessage = err instanceof Error ? err.message : String(err);
          errorStatus = err?.statusCode;
          errorCode = err?.code;
          matchedCallerReason = err === callerReason;
          return 'ERR';
        },
      ),
      guard,
    ]);

    const elapsedMs = Date.now() - startedAt;
    outcomes.push({
      scenario,
      race,
      settled,
      elapsedMs,
      result,
      errorMessage,
      errorStatus,
      errorCode,
      matchedCallerReason,
      callerAborted: callerController.signal.aborted,
      memorySession: corpus.session_id,
      diskSession: store.read(corpus.name).session_id,
      sdkCalls,
    });
  }

  console.log(JSON.stringify(outcomes));
  process.exit(0);
`;

  interface SdkCallRecord {
    resume: string | null;
    hasAbortController: boolean;
    aborted: boolean;
    returned: boolean;
  }

  interface Outcome {
    scenario: string;
    race: string;
    settled: boolean;
    elapsedMs: number;
    result?: { answer: string; session_id: string };
    errorMessage?: string;
    errorStatus?: number;
    errorCode?: string;
    matchedCallerReason: boolean;
    callerAborted: boolean;
    memorySession: string | null;
    diskSession: string | null;
    sdkCalls: SdkCallRecord[];
  }

  describe("knowledge query and prime deadlines", () => {
    let outcomes: Outcome[] = [];
    const outcomeFor = (scenario: string) => outcomes.find((entry) => entry.scenario === scenario)!;

    beforeAll(() => {
      const dir = mkdtempSync(join(tmpdir(), "knowledge-query-deadline-"));
      try {
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../../.."),
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: join(dir, "data"),
            CLAUDE_CONFIG_DIR: join(dir, "config"),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
        outcomes = JSON.parse(new TextDecoder().decode(run.stdout).trim().split("\n").at(-1)!);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("fails a stalled query at the absolute cap with 504 and aborts the SDK controller", () => {
      const outcome = outcomeFor("query-stall");
      expect(outcome.settled).toBe(true);
      expect(outcome.race).toBe("ERR");
      expect(outcome.errorStatus).toBe(504);
      expect(outcome.errorCode).toBe("KNOWLEDGE_QUERY_TIMEOUT");
      expect(outcome.callerAborted).toBe(false);
      expect(outcome.sdkCalls).toHaveLength(1);
      expect(outcome.sdkCalls[0].hasAbortController).toBe(true);
      expect(outcome.sdkCalls[0].aborted).toBe(true);
      expect(outcome.memorySession).toBe("old-session");
      expect(outcome.diskSession).toBe("old-session");
    });

    it("fails a stalled prime at the absolute cap with 504 and aborts the SDK controller", () => {
      const outcome = outcomeFor("prime-stall");
      expect(outcome.settled).toBe(true);
      expect(outcome.race).toBe("ERR");
      expect(outcome.errorStatus).toBe(504);
      expect(outcome.errorCode).toBe("KNOWLEDGE_PRIME_TIMEOUT");
      expect(outcome.callerAborted).toBe(false);
      expect(outcome.sdkCalls).toHaveLength(1);
      expect(outcome.sdkCalls[0].hasAbortController).toBe(true);
      expect(outcome.sdkCalls[0].aborted).toBe(true);
      expect(outcome.memorySession).toBeNull();
      expect(outcome.diskSession).toBeNull();
    });

    it("lets a long-silent stream that answers inside the cap succeed", () => {
      const outcome = outcomeFor("query-silent-under-cap");
      expect(outcome.settled).toBe(true);
      expect(outcome.race).toBe("OK");
      expect(outcome.result).toEqual({
        answer: "Paris",
        session_id: "active-session",
      });
      expect(outcome.sdkCalls[0].aborted).toBe(false);
      expect(outcome.diskSession).toBe("active-session");
    });

    it("enforces the absolute cap on a chatty stream that never finishes", () => {
      const outcome = outcomeFor("query-chatty-past-cap");
      expect(outcome.settled).toBe(true);
      expect(outcome.race).toBe("ERR");
      expect(outcome.errorStatus).toBe(504);
      expect(outcome.errorCode).toBe("KNOWLEDGE_QUERY_TIMEOUT");
      expect(outcome.callerAborted).toBe(false);
      expect(outcome.sdkCalls).toHaveLength(1);
      expect(outcome.sdkCalls[0].aborted).toBe(true);
    });

    it("bounds the auto-reprime step when a resumed session is missing", () => {
      const outcome = outcomeFor("reprime-stall");
      expect(outcome.settled).toBe(true);
      expect(outcome.race).toBe("ERR");
      expect(outcome.errorStatus).toBe(504);
      expect(outcome.errorCode).toBe("KNOWLEDGE_PRIME_TIMEOUT");
      expect(outcome.sdkCalls.map((c) => c.resume)).toEqual(["old-session", null]);
      expect(outcome.sdkCalls[1].aborted).toBe(true);
    });

    it("bounds the retried query after auto-reprime and preserves the primed session", () => {
      const outcome = outcomeFor("reprime-retry-stall");
      expect(outcome.settled).toBe(true);
      expect(outcome.race).toBe("ERR");
      expect(outcome.errorStatus).toBe(504);
      expect(outcome.errorCode).toBe("KNOWLEDGE_QUERY_TIMEOUT");
      expect(outcome.sdkCalls.map((c) => c.resume)).toEqual(["old-session", null, "primed-session"]);
      expect(outcome.sdkCalls[2].aborted).toBe(true);
      expect(outcome.diskSession).toBe("primed-session");
    });

    it("propagates caller abort to the SDK controller and settles even when the stream ignores abort", () => {
      const outcome = outcomeFor("caller-abort-stall");
      expect(outcome.settled).toBe(true);
      expect(outcome.race).toBe("ERR");
      expect(outcome.matchedCallerReason).toBe(true);
      expect(outcome.callerAborted).toBe(true);
      expect(outcome.sdkCalls).toHaveLength(1);
      expect(outcome.sdkCalls[0].aborted).toBe(true);
    });

    it("bounds a stalled Claude CLI lookup with the same deadline, before any SDK call", () => {
      const outcome = outcomeFor("setup-executable-stall");
      expect(outcome.settled).toBe(true);
      expect(outcome.race).toBe("ERR");
      expect(outcome.errorStatus).toBe(504);
      expect(outcome.errorCode).toBe("KNOWLEDGE_QUERY_TIMEOUT");
      expect(outcome.sdkCalls).toHaveLength(0);
      expect(outcome.diskSession).toBe("old-session");
    });

    it("bounds a stalled OAuth refresh with the same deadline, before any SDK call", () => {
      const outcome = outcomeFor("setup-oauth-stall");
      expect(outcome.settled).toBe(true);
      expect(outcome.race).toBe("ERR");
      expect(outcome.errorStatus).toBe(504);
      expect(outcome.errorCode).toBe("KNOWLEDGE_PRIME_TIMEOUT");
      expect(outcome.sdkCalls).toHaveLength(0);
      expect(outcome.diskSession).toBeNull();
    });

    it("settles on caller abort during a stalled setup step", () => {
      const outcome = outcomeFor("setup-caller-abort");
      expect(outcome.settled).toBe(true);
      expect(outcome.race).toBe("ERR");
      expect(outcome.matchedCallerReason).toBe(true);
      expect(outcome.sdkCalls).toHaveLength(0);
    });
  });
});

describe("knowledge-sdk-outcomes.test.ts", () => {
  const fixture = String.raw`
  import { mock } from 'bun:test';
  let scenario = '';
  let sdkCalls = [];
  mock.module('@anthropic-ai/claude-agent-sdk', () => ({ query: ({ options }) => {
    sdkCalls.push(options.resume ?? null);
    return (async function* () {
      if (scenario === 'query-resume-not-found') {
        // What the CLI writes in stream-json mode when --resume names a session it has no transcript for, before exiting 1.
        if (options.resume === 'old-session') {
          yield { type: 'result', session_id: 'unsaved-session', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: old-session'] };
          throw new Error('Claude Code process exited with code 1');
        }
        yield { type: 'system', subtype: 'init', session_id: 'reprimed-session' };
        if (options.resume) yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Reprimed answer' }] } };
        yield { type: 'result', session_id: 'reprimed-session', subtype: 'success', is_error: false, result: 'done' };
        return;
      }
      yield { type: 'system', subtype: 'init', session_id: 'new-session' };
      if (scenario.includes('signed-out')) {
        // What the SDK returns when the Claude CLI has no credential.
        yield { type: 'result', session_id: 'new-session', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' };
        return;
      }
      if (scenario.includes('query')) yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Partial answer' }] } };
      if (scenario.includes('throw-before')) throw new Error('network failed before result');
      if (scenario.includes('missing')) return;
      yield { type: 'result', session_id: 'new-session', subtype: scenario.includes('success') || scenario.includes('is-error') ? 'success' : 'error_max_turns', is_error: scenario.includes('is-error') || scenario.endsWith('-error') && !scenario.includes('subtype-error'), errors: ['turn budget exceeded'], ...(scenario.includes('is-error') ? { result: 'API Error: prompt is too long' } : {}) };
      if (scenario.includes('throw-after')) throw new Error('process exit after result');
    })();
  } }));
  // These external boundaries are replaced so the fixture never reads host credentials or starts Claude.
  mock.module('./src/shared/EnvManager.ts', () => ({ buildIsolatedEnvWithFreshOAuth: async () => ({ PATH: process.env.PATH }) }));
  mock.module('./src/shared/find-claude-executable.ts', () => ({ findClaudeExecutable: () => '/fixture/claude', isClaudeExecutableUnspawnable: () => false }));
  const { KnowledgeAgent } = await import('./src/services/worker/knowledge/KnowledgeAgent.ts');
  const { CorpusStore } = await import('./src/services/worker/knowledge/CorpusStore.ts');
  const { logger } = await import('./src/utils/logger.ts');
  let sinkErrors = [];
  logger.setErrorSink((error) => sinkErrors.push(error.message));
  const store = new CorpusStore();
  const agent = new KnowledgeAgent(store);
  const outcomes = [];
  for (scenario of ['prime-error', 'query-error', 'prime-is-error', 'query-is-error', 'prime-subtype-error', 'query-subtype-error', 'prime-throw-before', 'query-throw-before', 'prime-missing', 'query-missing', 'prime-success', 'query-success', 'prime-success-throw-after', 'query-success-throw-after', 'query-resume-not-found', 'prime-signed-out', 'query-signed-out']) {
    sdkCalls = [];
    sinkErrors = [];
    const corpus = { version: 1, name: scenario, description: '', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), filter: {}, stats: { observation_count: 0, token_estimate: 0, date_range: { earliest: '', latest: '' }, type_breakdown: {} }, system_prompt: 'Answer using only the corpus', session_id: scenario.includes('query') ? 'old-session' : null, observations: [] };
    store.write(corpus);
    let result; let error; let errorStatus; let errorCode;
    try { result = scenario.includes('query') ? await agent.query(corpus, 'question') : await agent.prime(corpus); }
    catch (e) { error = String(e); errorStatus = e.statusCode; errorCode = e.code; }
    outcomes.push({ scenario, result, error, errorStatus, errorCode, sinkErrors, memorySession: corpus.session_id, diskSession: store.read(corpus.name).session_id, sdkCalls });
  }
  console.log(JSON.stringify(outcomes));
`;

  interface Outcome {
    scenario: string;
    result?: any;
    error?: string;
    errorStatus?: number;
    errorCode?: string;
    /** The messages of the errors that reached the logger's error sink. */
    sinkErrors: string[];
    memorySession: string | null;
    diskSession: string | null;
    /** The `resume` session id of each SDK call, in order (null for a prime). */
    sdkCalls: Array<string | null>;
  }

  describe("knowledge agent SDK outcomes", () => {
    let outcomes: Outcome[] = [];
    const outcomeFor = (scenario: string): Outcome => outcomes.find((entry) => entry.scenario === scenario)!;

    beforeAll(() => {
      const dir = mkdtempSync(join(tmpdir(), "knowledge-outcomes-"));
      try {
        const run = Bun.spawnSync([process.execPath, "-e", fixture], {
          cwd: join(import.meta.dir, "../../.."),
          env: {
            ...process.env,
            CLAUDE_MEM_DATA_DIR: join(dir, "data"),
            CLAUDE_CONFIG_DIR: join(dir, "config"),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
        outcomes = JSON.parse(new TextDecoder().decode(run.stdout).trim().split("\n").at(-1)!);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("persists only successful terminal outcomes and rejects partial failures", () => {
      for (const entry of outcomes) {
        if (entry.scenario === "query-resume-not-found") continue;
        // None of these failures is an expired session, so none may pay for a reprime.
        expect(entry.sdkCalls, entry.scenario).toHaveLength(1);
        if (entry.scenario.includes("success")) {
          expect(entry.error).toBeUndefined();
          expect(entry.memorySession).toBe("new-session");
          expect(entry.diskSession).toBe("new-session");
          if (entry.scenario.includes("query")) {
            expect(entry.result.answer).toBe("Partial answer");
            expect(entry.result.session_id).toBe("new-session");
          } else expect(entry.result).toBe("new-session");
        } else {
          expect(entry.error, entry.scenario).toBeDefined();
          expect(entry.result).toBeUndefined();
          expect(entry.memorySession).toBe(entry.scenario.includes("query") ? "old-session" : null);
          expect(entry.diskSession).toBe(entry.memorySession);
        }
      }
    });

    it("puts the failed result text in the error", () => {
      for (const scenario of ["prime-is-error", "query-is-error"]) {
        expect(outcomeFor(scenario).error, scenario).toContain("API Error: prompt is too long");
      }
      for (const scenario of ["prime-error", "query-error", "prime-subtype-error", "query-subtype-error"]) {
        expect(outcomeFor(scenario).error, scenario).toContain("turn budget exceeded");
      }
    });

    it("rejects a signed-out CLI with a 401 that stays out of the error sink", () => {
      for (const scenario of ["prime-signed-out", "query-signed-out"]) {
        const entry = outcomeFor(scenario);
        expect(entry.errorStatus, scenario).toBe(401);
        expect(entry.errorCode, scenario).toBe("CLAUDE_NOT_AUTHENTICATED");
        expect(entry.error, scenario).toContain("Run /login");
        expect(entry.sinkErrors, scenario).toEqual([]);
      }
    });

    it("reprimes and asks again when the resumed session no longer exists", () => {
      const entry = outcomeFor("query-resume-not-found");
      expect(entry.error).toBeUndefined();
      expect(entry.result).toEqual({
        answer: "Reprimed answer",
        session_id: "reprimed-session",
      });
      expect(entry.memorySession).toBe("reprimed-session");
      expect(entry.diskSession).toBe("reprimed-session");
      // The failed resume, the reprime, then the question again on the new session.
      expect(entry.sdkCalls).toEqual(["old-session", null, "reprimed-session"]);
    });
  });
});
