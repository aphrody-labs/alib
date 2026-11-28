// Merged from 3 test files (checkout-search-scope.test.ts, corpus-worker-stream.test.ts, mcp-text-format.test.ts); each keeps its own describe block.
import { describe, expect, it, afterEach, beforeEach } from "bun:test";
import { withCheckoutProjects } from "../../src/servers/checkout-search-scope.js";
import { postCorpusRequestOverSse } from "../../src/servers/corpus-worker-stream.js";
import { createStreamFetchMock, trackLiveTimers, type LiveTimerTracker } from "../helpers/stream-fetch-mock.js";
import {
  formatMcpPayload,
  formatWorkerMcpResponse,
  formatWorkStateMcpResponse,
  mcpTextResult,
  workerFailureText,
} from "../../src/servers/mcp-text-format.js";
import { MEMORY_SAVE_REFUSAL_REASONS } from "../../src/shared/memory-save-refusal.js";

describe("checkout-search-scope.test.ts", () => {
  // Gate P2-5: the model only sees a checkout's current project key (the

  // SessionStart header), so an MCP search for it used to miss the memory that

  // checkout wrote under its older keys. A search for the checkout's own key now

  // covers all of them; any other project is searched exactly as asked.

  const checkout = { primary: "acme/api", allProjects: ["api", "acme/api"] };

  describe("withCheckoutProjects (gate P2-5)", () => {
    it("extends a search for the checkout's own key to every key it reads", () => {
      expect(withCheckoutProjects({ query: "retry", project: "acme/api" }, checkout)).toEqual({
        query: "retry",
        project: "acme/api",
        projects: ["api", "acme/api"],
      });
      expect(withCheckoutProjects({ project: "ACME/API" }, checkout)).toMatchObject({ projects: ["api", "acme/api"] });
    });

    it("searches any other project exactly as asked", () => {
      expect(withCheckoutProjects({ project: "other" }, checkout)).toEqual({
        project: "other",
      });
    });

    it("keeps an explicit project list, and an unscoped search unscoped", () => {
      expect(withCheckoutProjects({ project: "acme/api", projects: "acme/api" }, checkout)).toEqual({
        project: "acme/api",
        projects: "acme/api",
      });
      expect(withCheckoutProjects({ query: "retry" }, checkout)).toEqual({
        query: "retry",
      });
    });

    it("changes nothing for a checkout with a single key", () => {
      expect(withCheckoutProjects({ project: "api" }, { primary: "api", allProjects: ["api"] })).toEqual({
        project: "api",
      });
    });
  });
});

describe("corpus-worker-stream.test.ts", () => {
  // Production is idle 30 s / cap 15 min with a 10 s worker heartbeat; scaled 1000x down here.

  const SCALED_TIMING = { idleTimeoutMs: 60, absoluteCapMs: 2_000 };

  const PING_INTERVAL_MS = 20;

  const SSE_HEADERS = { "content-type": "text/event-stream" };

  /** callWorker's success rendering for body requests (unchanged between JSON and SSE modes). */

  const renderToolText = (json: unknown) => JSON.stringify(json, null, 2);

  describe("postCorpusRequestOverSse (MCP callWorker corpus path)", () => {
    const originalFetch = globalThis.fetch;
    let timers: LiveTimerTracker;

    beforeEach(() => {
      timers = trackLiveTimers();
    });
    afterEach(() => {
      timers.restore();
      globalThis.fetch = originalFetch;
    });

    function useScript(...scripts: Parameters<typeof createStreamFetchMock>) {
      const fetchMock = createStreamFetchMock(...scripts);
      globalThis.fetch = fetchMock.fetch;
      return fetchMock;
    }

    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

    it("survives a prime far longer than the idle window while pings arrive, and returns the JSON-mode body", async () => {
      const primeBody = { session_id: "sess-123", name: "alpha" };
      const fetchMock = useScript({
        headers: SSE_HEADERS,
        body: [
          { chunk: ": ping\n\n" },
          // 15 pings x 20 ms = 300 ms, five times the 60 ms idle window.
          { pings: 15, intervalMs: PING_INTERVAL_MS },
          {
            chunk: `event: result\ndata: ${JSON.stringify(primeBody)}\n\n`,
            delayMs: PING_INTERVAL_MS,
          },
        ],
      });

      const result = await postCorpusRequestOverSse("/api/corpus/alpha/prime", {}, SCALED_TIMING);

      expect(result).toEqual(primeBody);
      expect(renderToolText(result)).toBe(renderToolText(primeBody));
      const init = fetchMock.calls[0].init!;
      expect(init.method).toBe("POST");
      expect((init.headers as Record<string, string>).Accept).toBe("text/event-stream");
      expect(fetchMock.calls[0].url.endsWith("/api/corpus/alpha/prime")).toBe(true);
      await settle();
      expect(timers.liveCount()).toBe(0);
    });

    it("maps an error event back to the exact error text callWorker produced from a JSON error response", async () => {
      const notFoundBody = {
        error: 'Corpus "zeta" not found',
        fix: "Check the corpus name or build a new one",
        available: ["alpha"],
      };
      useScript({
        headers: SSE_HEADERS,
        body: [
          { chunk: ": ping\n\n" },
          {
            chunk: `event: error\ndata: ${JSON.stringify({ ...notFoundBody, status: 404 })}\n\n`,
          },
        ],
      });

      await expect(postCorpusRequestOverSse("/api/corpus/zeta/prime", {}, SCALED_TIMING)).rejects.toThrow(
        `Worker API error (404): ${JSON.stringify(notFoundBody)}`,
      );
    });

    it("uses the media type rather than case or parameter text to select the stream parser", async () => {
      const body = { answer: "done" };
      const event = `event: result\ndata: ${JSON.stringify(body)}\n\n`;
      useScript({
        headers: { "content-type": "TEXT/Event-Stream; charset=utf-8" },
        body: [{ chunk: event }],
      });
      expect(await postCorpusRequestOverSse("/api/corpus/c/query", {}, SCALED_TIMING)).toEqual(body);
      useScript({
        headers: {
          "content-type": 'application/json; profile="text/event-stream"',
        },
        body: [{ chunk: JSON.stringify(body) }],
      });
      expect(await postCorpusRequestOverSse("/api/corpus/c/query", {}, SCALED_TIMING)).toEqual(body);
    });

    it("keeps the JSON error text for a request rejected before the stream opened", async () => {
      useScript({
        status: 400,
        headers: { "content-type": "application/json" },
        body: [{ chunk: '{"error":"bad"}' }],
      });

      await expect(postCorpusRequestOverSse("/api/corpus", { name: "" }, SCALED_TIMING)).rejects.toThrow(
        'Worker API error (400): {"error":"bad"}',
      );
    });

    it("accepts a single JSON body from a worker that predates SSE", async () => {
      useScript({
        headers: { "content-type": "application/json" },
        body: [{ chunk: '{"answer":"42","session_id":"s"}' }],
      });

      expect(await postCorpusRequestOverSse("/api/corpus/alpha/query", { question: "q" }, SCALED_TIMING)).toEqual({
        answer: "42",
        session_id: "s",
      });
    });

    it("gives up after the idle window when the worker goes silent", async () => {
      useScript({
        headers: SSE_HEADERS,
        body: [{ chunk: ": ping\n\n" }, { hang: true }],
      });

      await expect(postCorpusRequestOverSse("/api/corpus/alpha/prime", {}, SCALED_TIMING)).rejects.toThrow(
        `Request timed out after ${SCALED_TIMING.idleTimeoutMs}ms idle`,
      );
      await settle();
      expect(timers.liveCount()).toBe(0);
    });

    it("fails when the stream ends without a terminal event", async () => {
      useScript({ headers: SSE_HEADERS, body: [{ chunk: ": ping\n\n" }] });

      await expect(postCorpusRequestOverSse("/api/corpus/alpha/prime", {}, SCALED_TIMING)).rejects.toThrow(
        "SSE stream ended before a terminal event (result, error)",
      );
    });
  });
});

describe("mcp-text-format.test.ts", () => {
  describe("complete work-state read guidance", () => {
    it("marks a shortened read and points to the complete export within the UTF-8 limit", () => {
      const result = formatWorkStateMcpResponse("任務".repeat(10_000));
      expect(Buffer.byteLength(result.content[0].text)).toBeLessThanOrEqual(32 * 1024);
      expect(result._meta).toEqual({ "claude-mem/truncated": true });
      expect(result.content[0].text).toContain("/api/work-state/export");
      expect(result.content[0].text).not.toContain("request fewer selected records");
      expect(result.content[0].text).not.toContain("\uFFFD");
    });

    it("keeps a complete small read unchanged", () => {
      const result = formatWorkStateMcpResponse("- release\n  - [done] publish");
      expect(result.content[0].text).toBe("- release\n  - [done] publish");
      expect(result._meta).toEqual({ "claude-mem/truncated": false });
    });
  });

  describe("purpose-specific model responses", () => {
    it("confirms note writes without echoing the stored note or internal metadata", () => {
      const result = formatMcpPayload("save", {
        success: true,
        id: 42,
        title: "A durable lesson",
        project: "p",
        text: "PRIVATE_NOTE_BODY",
        metadata: { secret: "PRIVATE_METADATA" },
      });
      expect(result.content[0].text).toBe("Saved memory #42: A durable lesson. Project: p.");
      expect(result).not.toHaveProperty("structuredContent");
      expect(JSON.stringify(result)).not.toContain("PRIVATE_");
      expect(formatMcpPayload("save", { duplicate: true, id: 42 }).content[0].text).toContain("already saved");
    });
    it("words every save refusal the worker can send, and names a reason it does not know", () => {
      for (const reason of MEMORY_SAVE_REFUSAL_REASONS) {
        const result = formatMcpPayload("save", {
          success: false,
          skipped: true,
          reason,
        });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toStartWith("Not saved: ");
        // Worded for the reader, not the raw reason id.
        expect(result.content[0].text).not.toContain(reason);
      }
      // The words, unchanged since they were a literal comparison; a new reason fails here until it is worded.
      expect(
        MEMORY_SAVE_REFUSAL_REASONS.map(
          (reason) => formatMcpPayload("save", { success: false, skipped: true, reason }).content[0].text,
        ),
      ).toEqual(["Not saved: this checkout is excluded by CLAUDE_MEM_EXCLUDED_PROJECTS."]);
      expect(
        formatMcpPayload("save", {
          success: false,
          skipped: true,
          reason: "a_reason_this_version_does_not_know",
        }).content[0].text,
      ).toBe("Not saved: a_reason_this_version_does_not_know.");
      expect(formatMcpPayload("save", { success: false }).content[0].text).toBe("Not saved.");
    });
    it("returns only a title index for a search, then curated details for explicitly selected rows", () => {
      const row = {
        id: 8,
        title: "Auth redirect decision",
        project: "p",
        narrative: "SELECTED_NARRATIVE",
        facts: '["A useful fact"]',
        metadata: "PRIVATE_METADATA",
        sdk_session_id: "PRIVATE_SESSION",
        token_usage: 91234,
      };
      const index = formatMcpPayload("search", { observations: [row] });
      expect(index.content[0].text).toContain("#8 — Auth redirect decision");
      expect(JSON.stringify(index)).not.toContain("SELECTED_NARRATIVE");
      const untitled = formatMcpPayload("search", {
        observations: [
          {
            id: 9,
            content: '{"narrative":"PRIVATE_INDEX_BODY","metadata":"PRIVATE_INDEX_METADATA"}',
          },
        ],
      });
      expect(untitled.content[0].text).toContain("Untitled memory");
      expect(JSON.stringify(untitled)).not.toContain("PRIVATE_INDEX_");
      const details = formatMcpPayload("observations", [row]);
      expect(details.content[0].text).toContain("SELECTED_NARRATIVE");
      expect(details.content[0].text).toContain("- A useful fact");
      expect(JSON.stringify(details)).not.toContain("PRIVATE_");
      expect(JSON.stringify(details)).not.toContain("91234");
    });
    it("keeps every selected identity in a large batch and accurately reports detail truncation", () => {
      const observations = Array.from({ length: 80 }, (_, i) => ({
        id: i + 1,
        title: `Selected memory ${i + 1}`,
        narrative: "😀".repeat(20_000),
      }));
      const text = formatMcpPayload("observations", observations).content[0].text;
      expect(text).toStartWith("Selected observations (80).");
      for (const observation of observations)
        expect(text).toContain(`#${observation.id} — Selected memory ${observation.id}\n`);
      expect(text).toContain("Response shortened");
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(256 * 1024);
      expect(text).not.toContain("\ufffd");
    });
    it("preserves colliding local record kinds and gives supported follow-up routes", () => {
      const payload = {
        observations: [
          {
            id: 7,
            title: "Observation seven",
            narrative: "PRIVATE_OBSERVATION_BODY",
          },
        ],
        sessions: [{ id: 7, request: "Session seven", summary: "PRIVATE_SESSION_BODY" }],
        prompts: [
          {
            id: 7,
            prompt_text: "Prompt seven",
            metadata: "PRIVATE_PROMPT_METADATA",
          },
        ],
      };
      for (const result of [
        formatMcpPayload("search", payload),
        formatWorkerMcpResponse("search", {
          content: [{ type: "text", text: JSON.stringify(payload) }],
        }),
      ]) {
        const text = result.content[0].text;
        expect(text).toContain("#7 — Observation seven");
        expect(text).toContain("#S7 — Session seven");
        expect(text).toContain("#P7 — Prompt seven");
        expect(text).toContain("S-prefixed session ID");
        expect(text).toContain("For P-prefixed prompts, use timeline(query=...)");
        expect(text).toContain("selected numeric observation IDs only; never pass S/P IDs");
        expect(text).not.toContain("PRIVATE_");
      }
      const typed = formatMcpPayload("search", {
        sessions: [{ id: "S7", request: "Already typed" }],
      });
      expect(typed.content[0].text).toContain("#S7 — Already typed");
      expect(typed.content[0].text).not.toContain("#SS7");
    });
    it("names the agent that made each record, and adds no tag without provenance", () => {
      const index = formatMcpPayload("search", {
        observations: [
          {
            id: 8,
            title: "Auth redirect decision",
            project: "p",
            platformSource: "cursor",
          },
          { id: 9, title: "Local row", project: "p", platform_source: "codex" },
          {
            id: 10,
            title: "Before provenance",
            project: "p",
            platformSource: null,
          },
        ],
      }).content[0].text;
      expect(index).toContain("#8 — Auth redirect decision (p) [via cursor]");
      expect(index).toContain("#9 — Local row (p) [via codex]");
      expect(index).toContain("#10 — Before provenance (p)");
      expect(index).not.toContain("#10 — Before provenance (p) [via");
      const details = formatMcpPayload("observations", [
        {
          id: "uuid",
          projectId: "p",
          title: "Server note",
          content: "Body",
          platformSource: "cowork",
        },
      ]).content[0].text;
      expect(details).toContain("[via cowork]");
    });
    it("renders requested indexes beyond twenty and provides compact dated server context", () => {
      const rows = Array.from({ length: 35 }, (_, i) => ({
        id: i + 1,
        title: `Memory ${i + 1}`,
        narrative: "PRIVATE_INDEX_BODY",
      }));
      const index = formatMcpPayload("search", { observations: rows }).content[0].text;
      expect(index).toContain("(35 of 35 results)");
      expect(index).toContain("#35 — Memory 35");
      expect(index).not.toContain("PRIVATE_INDEX_BODY");
      const timeline = formatMcpPayload("server-timeline", {
        observations: [
          {
            id: "server-id",
            metadata: { title: "A contextual decision" },
            content: "A short relevant context. ".repeat(100),
            createdAtEpoch: Date.UTC(2026, 9, 20),
          },
        ],
      }).content[0].text;
      expect(timeline).toContain("2026-10-20 00:00 UTC");
      expect(timeline).toContain("A short relevant context.");
      expect(timeline).toContain("Next: get_observations");
      expect(timeline.length).toBeLessThan(500);
    });
    it("supports server content and returns a single context rendering", () => {
      expect(
        formatMcpPayload("observations", [
          {
            id: "uuid",
            projectId: "p",
            content: "A useful server lesson",
            metadata: { secret: "PRIVATE_METADATA" },
          },
        ]).content[0].text,
      ).toContain("A useful server lesson");
      const context = formatMcpPayload("context", {
        context: "CURATED_CONTEXT",
        observations: [{ content: "DUPLICATED_BODY" }],
      });
      expect(context.content[0].text).toContain("CURATED_CONTEXT");
      expect(JSON.stringify(context)).not.toContain("DUPLICATED_BODY");
    });
    it("labels untitled server notes with bounded evidence and summaries with their request", () => {
      const result = formatMcpPayload("server-search", {
        observations: [
          {
            id: "plain",
            content: "Use staging for deployment rehearsals. ".repeat(20),
            metadata: { secret: "PRIVATE_METADATA" },
          },
          {
            id: "summary",
            content: "PRIVATE_SUMMARY_BODY",
            metadata: {
              request: "How did we stop login redirects?",
              secret: "PRIVATE_METADATA",
            },
          },
        ],
      });
      const text = result.content[0].text;
      expect(text).toContain("#plain — Excerpt: Use staging for deployment rehearsals.");
      expect(text).toContain("#summary — How did we stop login redirects?");
      expect(text).toContain("Next: timeline(anchor=ID) for server context");
      expect(text).not.toContain("mem_search");
      expect(text).not.toContain("PRIVATE_");
      expect(text.length).toBeLessThan(600);
      expect(result).not.toHaveProperty("structuredContent");
    });
    it("discloses selected tool I/O as a bounded readable tree without database columns", () => {
      const result = formatMcpPayload("tool-uses", [
        {
          id: 1,
          tool_name: "Read",
          tool_input: '{"file_path":"src/app.ts"}',
          tool_response: '{"content":"selected file"}',
          memory_session_id: "PRIVATE_SESSION",
        },
      ]);
      expect(result.content[0].text).toContain("Input:\nfile_path: src/app.ts");
      expect(result.content[0].text).toContain("Response:\ncontent: selected file");
      expect(JSON.stringify(result)).not.toContain("PRIVATE_SESSION");
    });
    it("selects corpus state and answers without model prompts or session payloads", () => {
      const corpus = {
        name: "auth",
        description: "Auth knowledge",
        stats: { observation_count: 12, token_estimate: 340 },
        session_id: null,
        system_prompt: "PRIVATE_PROMPT",
        observations: [{ narrative: "PRIVATE_CORPUS_BODY" }],
      };
      expect(formatMcpPayload("corpus-build", corpus).content[0].text).toContain(
        "12 observations; 340 estimated tokens; not primed",
      );
      const list = formatWorkerMcpResponse("corpus-list", {
        content: [{ type: "text", text: JSON.stringify([corpus]) }],
        structuredContent: corpus,
      });
      expect(list.content[0].text).toContain("Knowledge corpora");
      expect(JSON.stringify(list)).not.toContain("PRIVATE_");
      expect(list).not.toHaveProperty("structuredContent");
      expect(
        formatMcpPayload("corpus-query", {
          answer: "Selected answer",
          session_id: "PRIVATE_SESSION",
        }).content[0].text,
      ).toBe("Corpus answer:\n\nSelected answer");
    });
    it("says when a corpus answer saw only part of the matching observations", () => {
      const partial = formatMcpPayload("corpus-query", {
        answer: "A",
        session_id: "s",
        observations_sent: 7,
        observations_matching: 40,
      }).content[0].text;
      expect(partial).toBe(
        "Corpus answer:\n\nPartial excerpt: the answer saw 7 of the 40 observations that match the question.\n\nA",
      );
      expect(
        formatMcpPayload("corpus-query", {
          answer: "A",
          observations_sent: 3,
          observations_matching: 3,
        }).content[0].text,
      ).toBe("Corpus answer:\n\nA");
      expect(formatMcpPayload("corpus-query", { answer: "A" }).content[0].text).toBe("Corpus answer:\n\nA");
    });
    it("says when nothing matched and the excerpt is only the most recent observations", () => {
      const fallback = formatMcpPayload("corpus-query", {
        answer: "A",
        observations_sent: 5,
        observations_matching: 0,
        observations_in_corpus: 40,
      }).content[0].text;
      expect(fallback).toBe(
        "Corpus answer:\n\nPartial excerpt: no observation matches the question, so the answer saw only the 5 most recent of the 40 in the corpus.\n\nA",
      );
      expect(
        formatMcpPayload("corpus-query", {
          answer: "A",
          observations_sent: 3,
          observations_matching: 0,
          observations_in_corpus: 3,
        }).content[0].text,
      ).toBe("Corpus answer:\n\nA");
    });
    it("does not read a null count as zero", () => {
      const nulls = formatMcpPayload("corpus-query", {
        answer: "A",
        observations_sent: 5,
        observations_matching: null,
        observations_in_corpus: 40,
        observations_truncated: null,
      }).content[0].text;
      expect(nulls).toBe("Corpus answer:\n\nA");
    });
    it("says when the text of an observation was cut to fit the excerpt budget", () => {
      const cut = formatMcpPayload("corpus-query", {
        answer: "A",
        observations_sent: 1,
        observations_matching: 1,
        observations_truncated: 1,
      }).content[0].text;
      expect(cut).toBe(
        "Corpus answer:\n\nCut: the text of 1 observation the answer saw was shortened to fit the excerpt budget.\n\nA",
      );
      const both = formatMcpPayload("corpus-query", {
        answer: "A",
        observations_sent: 2,
        observations_matching: 9,
        observations_truncated: 1,
      }).content[0].text;
      expect(both).toContain("Partial excerpt: the answer saw 2 of the 9");
      expect(both).toContain("Cut: the text of 1 observation the answer saw");
      expect(
        formatMcpPayload("corpus-query", {
          answer: "A",
          observations_sent: 1,
          observations_matching: 1,
          observations_truncated: 0,
        }).content[0].text,
      ).toBe("Corpus answer:\n\nA");
    });
    it("keeps the excerpt notices when a long answer is shortened", () => {
      const text = formatMcpPayload("corpus-query", {
        answer: "x".repeat(100_000),
        observations_sent: 2,
        observations_matching: 9,
        observations_truncated: 1,
      }).content[0].text;
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(32 * 1024);
      expect(text.startsWith("Corpus answer:\n\nPartial excerpt: the answer saw 2 of the 9")).toBe(true);
      expect(text).toContain("Cut: the text of 1 observation the answer saw");
    });
    it("cuts long titles and excerpts without splitting an emoji", () => {
      const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
      const index = formatMcpPayload("search", {
        prompts: [
          {
            id: 3,
            prompt_text: `${"x".repeat(179)}😀 and the rest of the prompt`,
          },
        ],
      }).content[0].text;
      expect(index).toContain(`#P3 — ${"x".repeat(179)}\n`);
      expect(index).not.toMatch(loneSurrogate);
      const timeline = formatMcpPayload("server-timeline", {
        observations: [{ id: "e", content: `${"x".repeat(159)}😀 and more context` }],
      }).content[0].text;
      expect(timeline).toContain(`#e — Excerpt: ${"x".repeat(159)}…`);
      expect(timeline).not.toMatch(loneSurrogate);
    });
    it("preserves operation receipts, actionable error advice, and valid bounded UTF-8", () => {
      expect(
        formatMcpPayload("event", {
          event: { id: "e" },
          generationJob: {
            id: "j",
            status: "queued",
            payload: "PRIVATE_PAYLOAD",
          },
        }).content[0].text,
      ).toBe("Recorded event #e. Generation job j: queued.");
      expect(
        formatMcpPayload("job", {
          generationJob: {
            id: "j",
            status: "failed",
            payload: "PRIVATE_PAYLOAD",
          },
        }).content[0].text,
      ).toBe("Generation job j: failed.");
      const error = workerFailureText(
        'Worker API error (409): {"error":"Rebuild would shrink corpus","fix":"Previous corpus kept","filter":{"secret":"PRIVATE_FILTER"}}',
      );
      expect(error).toContain("Previous corpus kept");
      expect(error).not.toContain("PRIVATE_FILTER");
      const text = mcpTextResult("😀".repeat(40_000)).content[0].text;
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(32 * 1024);
      expect(text).not.toContain("\ufffd");
      expect(text).toContain("Response shortened");
    });
    it("never passes an accidental JSON text envelope or duplicate structured content through", () => {
      const result = formatWorkerMcpResponse("save", {
        content: [
          {
            type: "text",
            text: '{"id":42,"title":"Receipt","metadata":"PRIVATE_METADATA"}',
          },
        ],
        structuredContent: { metadata: "PRIVATE_METADATA" },
      });
      expect(result.content[0].text).toStartWith("Saved memory #42");
      expect(() => JSON.parse(result.content[0].text)).toThrow();
      expect(JSON.stringify(result)).not.toContain("PRIVATE_METADATA");
      expect(
        formatWorkerMcpResponse("search", {
          content: [{ type: "text", text: "Existing readable Markdown" }],
        }).content[0].text,
      ).toBe("Existing readable Markdown");
    });
  });

  it("displays the same UTC minute for legacy seconds, SQLite milliseconds and server timestamps", () => {
    const instant = Date.UTC(2025, 9, 3, 9, 20);
    for (const timestamp of [
      { created_at_epoch: instant / 1000 },
      { created_at_epoch: instant },
      { createdAtEpoch: instant },
    ]) {
      const result = formatMcpPayload("observations", [{ id: 1, title: "Recorded", ...timestamp }]);
      expect(result.content[0].text).toContain("2025-10-03 09:20 UTC");
    }
  });
});
