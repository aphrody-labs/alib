// Merged from 9 test files (capture-large-source.test.ts, capture.test.ts, converter.test.ts, inference-capability.test.ts, inference-linkage.test.ts, ingress.test.ts, source-budget.test.ts, store-cleanup-backlog.test.ts, store-conversion-lease.test.ts); each keeps its own describe block.
import { afterEach, beforeEach, expect, it, afterAll, beforeAll, describe, spyOn, mock } from "bun:test";
import { Database } from "bun:sqlite";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  existsSync,
  readdirSync,
  symlinkSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  noisePixels,
  pngFromPixels,
  solidPng,
  animatedWebp,
  decodePixels,
  jpegWithExif,
  webpChunks,
} from "../helpers/png.js";
import { SessionStore } from "../../src/services/sqlite/SessionStore.js";
import {
  MediaStore,
  MEDIA_CLEANUP_MAX_ATTEMPTS,
  mediaEventKey,
  mediaReplayKey,
} from "../../src/services/media/store.js";
import { captureObservationMedia, fileSourceBudget } from "../../src/services/media/capture.js";
import {
  convertMedia,
  createMediaConverter,
  type ImageFactory,
  LOCAL_ADMISSION_WAIT_MS,
  LOCAL_CONVERSION_DEADLINE_MS,
  LOCAL_MAX_INPUT_PIXELS,
  LOCAL_MAX_SOURCE_BYTES,
} from "../../src/services/media/converter.js";
import { MediaError, MEDIA_LIMITS, type MediaProvenance } from "../../src/shared/media-contract.js";
import { createHash } from "node:crypto";
import { ingestObservation, setIngestContext } from "../../src/services/worker/http/shared.js";
import { SessionManager } from "../../src/services/worker/SessionManager.js";
import { logger } from "../../src/utils/logger.js";
import { boundObservationDispatch, LOCAL_EVENT_MAX_BYTES, scanMediaFields } from "../../src/shared/media-ingress.js";
import test from "node:test";
import assert from "node:assert/strict";
import { SettingsDefaultsManager } from "../../src/shared/SettingsDefaultsManager.js";
import {
  __resetContextWindowCacheForTests,
  resolveContextWindowTokens,
} from "../../src/services/worker/context-window.js";
import {
  localImageTurnParameters,
  qualifyCatalogModels,
  resolveObserverImageCapability,
} from "../../src/services/worker/media-capability.js";
import { parseAgentXml } from "../../src/sdk/parser.js";
import { ModeManager } from "../../src/services/domain/ModeManager.js";
import { linkAttachmentRefs, imageTurnContent, turnImageInstruction } from "../../src/services/media/inference.js";
import { mergeMediaManifest } from "../../src/services/media/linkage.js";
import { summarizeRequestBody } from "../../src/services/worker/http/middleware.js";
import { stripMemoryTags } from "../../src/utils/tag-stripping.js";
import { createSourceByteBudget } from "../../src/services/media/source-budget.js";
import { SQLITE_BUSY_TIMEOUT_MS } from "../../src/services/sqlite/connection.js";

describe("capture-large-source.test.ts", () => {
  const SCRATCH = join(import.meta.dir, "../../.scratch");

  let dir: string;

  let db: Database;

  beforeEach(() => {
    mkdirSync(SCRATCH, { recursive: true });
    dir = realpathSync(mkdtempSync(join(SCRATCH, "media-large-")));
    mkdirSync(join(dir, "project"));
    db = new Database(":memory:");
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("a Read of an image file over 3 MiB and over 8192 px is captured and fitted, not rejected", async () => {
    const sessions = new SessionStore(db);
    const sessionDbId = sessions.createSDKSession("large-source-session", "project", "");
    const store = new MediaStore(db, join(dir, "data"));
    // A tall noise PNG: about 3.5 MiB and 9000 px tall, over the old source and dimension bounds.
    const width = 136,
      height = 9000;
    const file = join(dir, "project", "full-page.png");
    writeFileSync(file, pngFromPixels(noisePixels(width * height * 3, 2463534242), width, height, 3));
    expect(Bun.file(file).size).toBeGreaterThan(MEDIA_LIMITS.maxSourceBytes);

    const result = await captureObservationMedia(
      {
        enabled: true,
        sessionDbId,
        contentSessionId: "large-source-session",
        platformSource: "claude",
        toolUseId: "toolu_large_read",
        toolName: "Read",
        toolInput: { file_path: file },
        toolResponse: { type: "image", file: { path: file } },
        cwd: join(dir, "project"),
      },
      store,
    );

    expect(result.failures).toEqual([]);
    expect(result.refs).toHaveLength(1);
    const metadata = store.getMetadata(result.refs[0]!.id);
    expect(metadata.state).toBe("ready");
    expect(Math.max(metadata.viewer!.width, metadata.viewer!.height)).toBeLessThanOrEqual(MEDIA_LIMITS.maxDimension);
    expect(metadata.viewer!.byteLength).toBeLessThanOrEqual(MEDIA_LIMITS.maxEncodedCanonicalBytes);
    expect(metadata.llm!.byteLength).toBeLessThanOrEqual(MEDIA_LIMITS.maxDerivativeBytes);
  });

  it("a file capture holds its size in the worker-wide file budget only while it converts, and releases it on failure", async () => {
    const sessions = new SessionStore(db);
    const sessionDbId = sessions.createSDKSession("budget-session", "project", "");
    const file = join(dir, "project", "shot.png");
    writeFileSync(file, solidPng(64, 32, { r: 1, g: 2, b: 3, alpha: 255 }, 4));
    const size = Bun.file(file).size;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fail = false;
    const store = new MediaStore(db, join(dir, "data"), async (...args: Parameters<typeof convertMedia>) => {
      await held;
      if (fail) throw new MediaError("conversion_timeout");
      return convertMedia(...args);
    });
    const capture = (toolUseId: string) =>
      captureObservationMedia(
        {
          enabled: true,
          sessionDbId,
          contentSessionId: "budget-session",
          platformSource: "claude",
          toolUseId,
          toolName: "Read",
          toolInput: { file_path: file },
          toolResponse: { type: "image", file: { path: file } },
          cwd: join(dir, "project"),
        },
        store,
      );
    expect(fileSourceBudget.heldBytes).toBe(0);
    const converting = capture("toolu_budget_1");
    await Bun.sleep(20);
    expect(fileSourceBudget.heldBytes).toBe(size);
    release();
    expect((await converting).refs).toHaveLength(1);
    expect(fileSourceBudget.heldBytes).toBe(0);
    fail = true;
    const failed = await capture("toolu_budget_2");
    expect(failed.failures[0]).toMatchObject({ code: "conversion_timeout" });
    expect(fileSourceBudget.heldBytes).toBe(0);
  });
});

describe("capture.test.ts", () => {
  // Phase 2 durable local capture through the real ingest boundary, real SQLite

  // v69 schema, real MediaStore and the real Bun.Image converter. Scratch files live

  // in the project-local, gitignored .scratch directory.

  const SCRATCH = join(import.meta.dir, "../../.scratch");

  const FLAG = "CLAUDE_MEM_MEDIA_CAPTURE_ENABLED";

  const originalFlag = process.env[FLAG];

  let png: Buffer;

  let pngB64: string;

  let otherB64: string;

  let dir: string;

  let db: Database;

  let sessions: SessionStore;

  let media: MediaStore;

  let queued: any[];

  let privatePrompt: boolean;

  beforeAll(async () => {
    const make = (r: number) => solidPng(320, 180, { r, g: 40, b: 90, alpha: 255 }, 4);
    png = make(200);
    pngB64 = png.toString("base64");
    otherB64 = make(10).toString("base64");
  });

  afterAll(() => {
    if (originalFlag === undefined) delete process.env[FLAG];
    else process.env[FLAG] = originalFlag;
  });

  function wire(store: SessionStore, mediaStore: MediaStore) {
    setIngestContext({
      dbManager: {
        getSessionStore: () => store,
        getMediaStore: () => mediaStore,
      } as any,
      sessionManager: {
        queueObservation: async (_id: number, observation: any) => {
          queued.push(observation);
        },
      } as any,
      eventBroadcaster: { broadcastObservationQueued: () => {} } as any,
      ensureGeneratorRunning: async () => {},
    });
  }

  beforeEach(() => {
    process.env[FLAG] = "true";
    mkdirSync(SCRATCH, { recursive: true });
    dir = realpathSync(mkdtempSync(join(SCRATCH, "media-capture-")));
    mkdirSync(join(dir, "project"));
    db = new Database(":memory:");
    sessions = new SessionStore(db);
    privatePrompt = false;
    const getUserPrompt = sessions.getUserPrompt.bind(sessions);
    sessions.getUserPrompt = (...args) => (privatePrompt ? "" : getUserPrompt(...args));
    media = new MediaStore(db, join(dir, "data"));
    queued = [];
    wire(sessions, media);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const anthropic = (data = pngB64) => ({
    content: [
      { type: "text", text: "Took a screenshot of the viewport." },
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data },
      },
    ],
  });

  const realReadImageResult = (base64: string, declaredType?: string) => ({
    type: "image",
    file: {
      base64,
      ...(declaredType === undefined ? {} : { type: declaredType }),
      originalSize: 4096,
      dimensions: {
        originalWidth: 320,
        originalHeight: 180,
        displayWidth: 320,
        displayHeight: 180,
      },
    },
  });

  const SHAPES: Record<string, () => unknown> = {
    anthropic_base64: () => anthropic(),
    // Structure of a real Claude Code Read image result (bytes generated above):
    // the MIME is `file.type`, with originalSize/dimensions beside the bytes.
    claude_read_base64: () => realReadImageResult(pngB64, "image/png"),
    mcp_base64: () =>
      JSON.stringify({
        content: [
          { type: "text", text: "Browser tab: 1" },
          { type: "image", data: pngB64, mimeType: "image/png" },
        ],
      }),
    mcp_json_whitespace: () =>
      " \r\n\t" +
      JSON.stringify({
        content: [{ type: "image", data: pngB64, mimeType: "image/png" }],
      }),
    nested_json_whitespace: () => ({
      stdout:
        " \r\n\t" +
        JSON.stringify({
          content: [{ type: "image", data: pngB64, mimeType: "image/png" }],
        }),
    }),
    openai_data_url: () => ({
      content: [
        {
          type: "image_url",
          image_url: { url: "data:image/png;base64," + pngB64 },
        },
      ],
    }),
  };

  async function ingest(toolResponse: unknown, overrides: Record<string, unknown> = {}) {
    const result = await ingestObservation({
      contentSessionId: "media-session",
      toolName: "mcp__browser__screenshot",
      toolInput: { action: "screenshot" },
      toolResponse,
      cwd: join(dir, "project"),
      platformSource: "claude",
      toolUseId: "toolu_media_1",
      ...overrides,
    } as any);
    expect(result.ok).toBe(true);
    return queued.at(-1);
  }

  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;

  const noBytes = (text: string) => {
    expect(text).not.toContain(pngB64.slice(0, 64));
    expect(text).not.toContain("data:image");
  };

  describe("capture at the common ingest boundary", () => {
    for (const [shape, response] of Object.entries(SHAPES)) {
      it(`${shape} reaches conversion before stripping, retains both variants and persists no bytes in text`, async () => {
        const observation = await ingest(response());
        expect(observation.mediaRefs).toHaveLength(1);
        const [ref] = observation.mediaRefs;
        expect(ref).toEqual({
          id: expect.stringMatching(/^[0-9a-f-]{36}$/),
          label: "event1_image1",
          inspection: "uninspected",
        });
        expect(observation.mediaEventKey).toMatch(/^[0-9a-f]{64}$/);
        const metadata = media.getMetadata(ref.id);
        expect(metadata.state).toBe("ready");
        expect(metadata.viewer!.byteLength).toBeLessThanOrEqual(MEDIA_LIMITS.maxEncodedCanonicalBytes);
        expect(metadata.llm!.byteLength).toBeLessThanOrEqual(MEDIA_LIMITS.maxDerivativeBytes);
        for (const variant of ["viewer", "llm"] as const) {
          expect((await new Bun.Image(await media.readVariant(ref.id, variant)).metadata()).format).toBe("webp");
        }
        expect(typeof observation.tool_input).toBe("string");
        expect(typeof observation.tool_response).toBe("string");
        noBytes(observation.tool_response);
        expect(observation.tool_response).toContain(ref.id);
        expect(observation.tool_response).toContain("retained");
        // L3 durable tool_uses backup gets the same descriptors, not the image.
        const row = db
          .prepare("SELECT tool_input,tool_response FROM tool_uses WHERE tool_use_id=?")
          .get("toolu_media_1") as any;
        noBytes(row.tool_response);
        noBytes(row.tool_input);
        // No original source bytes or base64 enter any media record.
        const records =
          JSON.stringify(db.prepare("SELECT * FROM media_attachments").all()) +
          JSON.stringify(db.prepare("SELECT * FROM media_events").all());
        noBytes(records);
        expect(readdirSync(join(media.root, ref.id)).sort()).toEqual(["llm.webp", "viewer.webp"]);
      });
    }

    it("preserves captions and unaffected text beside the image", async () => {
      const observation = await ingest(anthropic());
      expect(observation.tool_response).toContain("Took a screenshot of the viewport.");
      expect(observation.tool_input).toContain("screenshot");
    });

    for (const unsupported of [false, true]) {
      it(`captures the valid screenshot after a rejected first image (unsupported=${unsupported})`, async () => {
        const rejectedBytes = "A".repeat(MEDIA_LIMITS.maxInlineEncodedBytes + (unsupported ? 0 : 4));
        const body = boundObservationDispatch({
          tool_name: "mcp__browser__screenshot",
          tool_input: {},
          tool_response: {
            content: [
              {
                type: "image",
                data: rejectedBytes,
                mimeType: unsupported ? "image/gif" : "image/png",
              },
              {
                type: "text",
                text: "The second image is the useful screenshot.",
              },
              { type: "image", data: pngB64, mimeType: "image/png" },
            ],
          },
        });
        const wire = JSON.stringify(body);
        expect(Buffer.byteLength(wire)).toBeLessThan(LOCAL_EVENT_MAX_BYTES);
        expect(wire).not.toContain(rejectedBytes);
        expect(wire).toContain(pngB64);
        const observation = await ingest(body.tool_response);
        expect(observation.mediaRefs).toHaveLength(1);
        const [ref] = observation.mediaRefs;
        expect((await new Bun.Image(await media.readVariant(ref.id, "viewer")).metadata()).format).toBe("webp");
        expect(observation.tool_response).toContain("The second image is the useful screenshot.");
        const row = db.prepare("SELECT tool_response FROM tool_uses WHERE tool_use_id=?").get("toolu_media_1") as any;
        noBytes(row.tool_response);
        expect(row.tool_response).not.toContain(rejectedBytes);
        expect(row.tool_response).toContain(ref.id);
      });
    }

    const rejectedShapes = {
      anthropic: () => ({
        type: "image",
        source: { type: "base64", media_type: "image/gif", data: pngB64 },
      }),
      read: () => realReadImageResult(pngB64, "image/gif"),
      mcp: () => ({ type: "image", data: pngB64, mimeType: "image/gif" }),
      openai: () => ({
        type: "image_url",
        image_url: { url: "data:image/gif;base64," + pngB64 },
      }),
    };
    for (const [shape, rejected] of Object.entries(rejectedShapes)) {
      it(`keeps the rejected ${shape} image separate from the next retained image after dispatch`, async () => {
        const body = boundObservationDispatch({
          tool_response: {
            content: [rejected(), { type: "image", data: otherB64, mimeType: "image/png" }],
          },
        });
        const observation = await ingest(body.tool_response);
        const stored = JSON.parse(observation.tool_response);
        expect(stored.content[0].media_status).toEqual({
          version: 1,
          state: "rejected",
          code: "unsupported_format",
          inspection: "uninspected",
          label: "event1_image1",
        });
        expect(observation.mediaRefs).toHaveLength(1);
        const [ref] = observation.mediaRefs;
        expect(ref.label).toBe("event1_image2");
        expect(stored.content[1].media_status).toMatchObject({
          state: "retained",
          id: ref.id,
          label: ref.label,
        });
        const attachment = db.prepare("SELECT provenance FROM media_attachments WHERE id=?").get(ref.id) as any;
        expect(JSON.parse(attachment.provenance)).toMatchObject({
          source_index: 1,
          source_pointer: "/tool_response/content/1",
        });
        const row = db.prepare("SELECT tool_response FROM tool_uses WHERE tool_use_id=?").get("toolu_media_1") as any;
        expect(row.tool_response).toBe(observation.tool_response);
      });
    }

    it("a rejected private image does not hide the following public image by reusing its label", async () => {
      const body = boundObservationDispatch({
        tool_response: {
          content: [
            { type: "text", text: "<private>" },
            rejectedShapes.mcp(),
            { type: "text", text: "</private> Public screenshot follows." },
            { type: "image", data: otherB64, mimeType: "image/png" },
          ],
        },
      });
      const observation = await ingest(body.tool_response);
      expect(observation.mediaRefs).toHaveLength(1);
      expect(observation.mediaRefs[0].label).toBe("event1_image2");
      expect(observation.tool_response).toContain("Public screenshot follows.");
      expect(observation.tool_response).not.toContain("unsupported_format");
      expect(count("SELECT COUNT(*) n FROM media_attachments")).toBe(1);
    });

    it("disabled capture (the default) stores nothing and leaves an honest disabled descriptor", async () => {
      process.env[FLAG] = "false";
      const observation = await ingest(anthropic());
      expect(observation.mediaRefs).toBeUndefined();
      expect(observation.mediaFailures).toEqual([
        {
          version: 1,
          state: "disabled",
          code: "converter_disabled",
          inspection: "uninspected",
          label: "event1_image1",
        },
      ]);
      noBytes(observation.tool_response);
      expect(count("SELECT COUNT(*) n FROM media_attachments")).toBe(0);
      expect(existsSync(media.root)).toBe(false);
    });

    it("disabled capture elides image bytes inside whitespace-prefixed JSON strings", async () => {
      process.env[FLAG] = "false";
      const observation = await ingest(SHAPES.nested_json_whitespace());
      noBytes(observation.tool_response);
      expect(observation.mediaFailures).toEqual([
        {
          version: 1,
          state: "disabled",
          code: "converter_disabled",
          inspection: "uninspected",
          label: "event1_image1",
        },
      ]);
      const row = db.prepare("SELECT tool_response FROM tool_uses WHERE tool_use_id=?").get("toolu_media_1") as any;
      noBytes(row.tool_response);
      expect(count("SELECT COUNT(*) n FROM media_attachments")).toBe(0);
    });

    it("an image inside a <private> region spanning content blocks is never captured", async () => {
      const observation = await ingest({
        content: [
          { type: "text", text: "before <private>secret screenshot follows" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: pngB64 },
          },
          { type: "text", text: "end of secret</private> after" },
        ],
      });
      expect(observation.mediaRefs).toBeUndefined();
      noBytes(observation.tool_response);
      expect(observation.tool_response).not.toContain("secret");
      expect(count("SELECT COUNT(*) n FROM media_attachments")).toBe(0);
      expect(count("SELECT COUNT(*) n FROM media_event_refs")).toBe(0);
      // A public image in the same event is still captured.
      const mixed = await ingest(
        {
          content: [
            { type: "text", text: "<private>hidden</private>" },
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: pngB64 },
            },
          ],
        },
        { toolUseId: "toolu_media_public" },
      );
      expect(mixed.mediaRefs).toHaveLength(1);
    });

    for (const enabled of ["true", "false"]) {
      it(`image bytes past the scanner walk limit never reach storage (capture ${enabled})`, async () => {
        process.env[FLAG] = enabled;
        const filler = Array.from({ length: 4100 }, (_, index) => ({
          type: "text",
          text: `line ${index}`,
        }));
        const observation = await ingest({
          content: [
            ...filler,
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: pngB64 },
            },
          ],
        });
        noBytes(observation.tool_response);
        expect(observation.tool_response).toContain("line 4099");
        expect(observation.tool_response).toContain("image data withheld from the observer");
        const row = db.prepare("SELECT tool_response FROM tool_uses WHERE tool_use_id=?").get("toolu_media_1") as any;
        noBytes(row.tool_response);
      });
    }

    it("privacy-gated events are skipped before any pixel is read or stored", async () => {
      privatePrompt = true;
      const result = await ingestObservation({
        contentSessionId: "media-session",
        toolName: "x",
        toolInput: {},
        toolResponse: anthropic(),
        cwd: join(dir, "project"),
        platformSource: "claude",
        toolUseId: "t",
      });
      expect(result).toEqual({ ok: true, status: "skipped", reason: "private" });
      expect(count("SELECT COUNT(*) n FROM media_attachments")).toBe(0);
      expect(queued).toEqual([]);
    });

    it("a corrupt inline image is rejected with a bounded failure code and no asset", async () => {
      const corrupt = Buffer.from(png.subarray(0, 64)).toString("base64");
      const observation = await ingest(anthropic(corrupt));
      expect(observation.mediaRefs).toBeUndefined();
      expect(observation.mediaFailures[0]).toMatchObject({
        state: "failed",
        code: "invalid_image",
        label: "event1_image1",
      });
      expect(count(`SELECT COUNT(*) n FROM media_attachments WHERE state='ready'`)).toBe(0);
    });

    it("an event without a platform identity stays text-only rather than inventing one", async () => {
      const observation = await ingest(anthropic(), { toolUseId: undefined });
      expect(observation.mediaRefs).toBeUndefined();
      expect(observation.mediaFailures[0]).toMatchObject({
        code: "unsupported_source",
      });
    });
  });

  describe("trusted Read file locators", () => {
    const readEvent = (filePath: string, toolName = "Read") =>
      ingest({ type: "image", file: { path: filePath } }, { toolName, toolInput: { file_path: filePath } });

    for (const spelling of ["absolute-input", "absolute-result", "normalized-relative"]) {
      it(`keeps an unchanged Read redelivery with equivalent path spellings (${spelling})`, async () => {
        const source = join(dir, "project", "same.png");
        writeFileSync(source, png);
        const inputPath = spelling === "absolute-input" ? source : "same.png";
        const resultPath =
          spelling === "absolute-result" ? source : spelling === "normalized-relative" ? "./same.png" : "same.png";
        const deliver = () =>
          ingest(
            { type: "image", file: { path: resultPath } },
            { toolName: "Read", toolInput: { file_path: inputPath } },
          );
        const first = await deliver();
        expect(first.mediaRefs).toHaveLength(1);

        const repeated = await deliver();
        expect(repeated.mediaRefs).toEqual(first.mediaRefs);
        expect(repeated.mediaFailures).toBeUndefined();
        expect(JSON.parse(repeated.tool_response).media_status).toMatchObject({
          state: "retained",
          id: first.mediaRefs[0].id,
        });
        expect(count("SELECT COUNT(*) n FROM media_attachments")).toBe(1);
        const stored = db
          .prepare("SELECT tool_response FROM tool_uses WHERE tool_use_id=?")
          .get("toolu_media_1") as any;
        expect(stored.tool_response).toContain(first.mediaRefs[0].id);
        expect(stored.tool_response).not.toContain("unsupported_source");
      });
    }

    it("rejects a Read redelivery that names a different file with identical bytes", async () => {
      writeFileSync(join(dir, "project", "first.png"), png);
      writeFileSync(join(dir, "project", "other.png"), png);
      const first = (await readEvent("first.png")).mediaRefs[0];
      const repeated = await readEvent("other.png");
      expect(repeated.mediaRefs).toBeUndefined();
      expect(repeated.mediaFailures[0]).toMatchObject({
        code: "unsupported_source",
      });
      expect(media.getMetadata(first.id).state).toBe("ready");
      expect(count("SELECT COUNT(*) n FROM media_attachments")).toBe(1);
    });

    it("captures a regular project file, and the canonical survives source removal with a rebuildable derivative", async () => {
      const source = join(dir, "project", "shot.png");
      writeFileSync(source, png);
      const observation = await readEvent(source);
      expect(observation.mediaRefs).toHaveLength(1);
      const id = observation.mediaRefs[0].id;
      const provenance = JSON.parse(
        (db.prepare("SELECT provenance FROM media_attachments WHERE id=?").get(id) as any).provenance,
      );
      expect(provenance).toMatchObject({
        source_shape: "trusted_tool_file",
        source_locator: { kind: "local_file", path: source },
      });
      rmSync(source);
      const canonical = await media.readVariant(id, "viewer");
      expect(createHash("sha256").update(canonical).digest("hex")).toBe(media.getMetadata(id).viewer!.sha256);
      // Rebuild the inference derivative from the retained canonical alone.
      const rebuilt = await convertMedia(canonical, "image/webp", "screenshot-v1");
      expect(rebuilt.llm.byteLength).toBeLessThanOrEqual(MEDIA_LIMITS.maxDerivativeBytes);
      expect([rebuilt.llm.width, rebuilt.llm.height]).toEqual([320, 180]);
    });

    it("rejects symlinks, traversal outside the project, mismatched input and non-Read tools", async () => {
      const outside = join(dir, "outside.png");
      writeFileSync(outside, png);
      symlinkSync(outside, join(dir, "project", "link.png"));
      writeFileSync(join(dir, "project", "ok.png"), png);
      const cases: Array<[unknown, Record<string, unknown>]> = [
        [
          { type: "image", file: { path: join(dir, "project", "link.png") } },
          {
            toolName: "Read",
            toolInput: { file_path: join(dir, "project", "link.png") },
          },
        ],
        [
          { type: "image", file: { path: "../outside.png" } },
          { toolName: "Read", toolInput: { file_path: "../outside.png" } },
        ],
        [
          { type: "image", file: { path: outside } },
          { toolName: "Read", toolInput: { file_path: outside } },
        ],
        [
          { type: "image", file: { path: join(dir, "project", "ok.png") } },
          {
            toolName: "Read",
            toolInput: { file_path: join(dir, "project", "other.png") },
          },
        ],
        [
          { type: "image", file: { path: join(dir, "project", "ok.png") } },
          {
            toolName: "Bash",
            toolInput: { file_path: join(dir, "project", "ok.png") },
          },
        ],
        [
          { type: "image", file: { path: join(dir, "project") } },
          { toolName: "Read", toolInput: { file_path: join(dir, "project") } },
        ],
      ];
      for (const [index, [response, overrides]] of cases.entries()) {
        const observation = await ingest(response, {
          ...overrides,
          toolUseId: "toolu_file_" + index,
        });
        expect(observation.mediaRefs).toBeUndefined();
        expect(observation.mediaFailures[0].state).toBe("failed");
        expect(["unsupported_source", "source_too_large"]).toContain(observation.mediaFailures[0].code);
      }
      expect(count("SELECT COUNT(*) n FROM media_attachments")).toBe(0);
    });

    it("a captured Read keeps its file locator only on the attachment, not in the stored response", async () => {
      const source = join(dir, "project", "locator.png");
      writeFileSync(source, png);
      const observation = await readEvent(source);
      expect(observation.mediaRefs).toHaveLength(1);
      expect(JSON.parse(observation.tool_response).file.path).toBeUndefined();
      const row = db.prepare("SELECT tool_response FROM tool_uses WHERE tool_use_id=?").get("toolu_media_1") as any;
      expect(row.tool_response).not.toContain("locator.png");
    });

    it("a Read replay after the file changed at the same path is rejected, not served stale", async () => {
      const source = join(dir, "project", "replayed.png");
      writeFileSync(source, png);
      const first = (await readEvent(source)).mediaRefs[0];
      writeFileSync(source, Buffer.from(otherB64, "base64"));
      const replay = await readEvent(source);
      expect(replay.mediaRefs).toBeUndefined();
      expect(replay.mediaFailures[0]).toMatchObject({
        code: "checksum_mismatch",
      });
      expect(media.getMetadata(first.id).state).toBe("ready");
    });

    it("a replay of a committed Read event whose file is gone is not sent to the observer again", async () => {
      const source = join(dir, "project", "committed.png");
      writeFileSync(source, png);
      const event = {
        contentSessionId: "media-session",
        toolName: "Read",
        toolInput: { file_path: source },
        toolResponse: { type: "image", file: { path: source } },
        cwd: join(dir, "project"),
        platformSource: "claude",
        toolUseId: "toolu_committed_read",
      };
      expect((await ingestObservation(event as any)).ok).toBe(true);
      expect(queued).toHaveLength(1);
      // The observer stored this event's result (what linkage commits after a stored turn).
      db.prepare(`UPDATE media_events SET result_state = 'stored'`).run();
      rmSync(source);
      const replay = await ingestObservation(event as any);
      expect(replay).toEqual({
        ok: true,
        status: "skipped",
        reason: "already_processed",
      });
      expect(queued).toHaveLength(1);
    });

    it("an unchanged Read replay through a symlinked project root keeps its attachment", async () => {
      writeFileSync(join(dir, "project", "linked.png"), png);
      const linkedRoot = join(dir, "project-link");
      symlinkSync(join(dir, "project"), linkedRoot);
      const relativeRead = () =>
        ingest(
          { type: "image", file: { path: "linked.png" } },
          {
            toolName: "Read",
            toolInput: { file_path: "linked.png" },
            cwd: linkedRoot,
          },
        );
      const first = (await relativeRead()).mediaRefs[0];
      expect(first).toBeDefined();
      const replay = await relativeRead();
      expect(replay.mediaRefs).toEqual([first]);
    });
  });

  describe("durable identity, replay and restart", () => {
    it("repeated identical events and a restarted store reuse the same attachment and files", async () => {
      const first = (await ingest(anthropic())).mediaRefs[0];
      const second = (await ingest(anthropic())).mediaRefs[0];
      expect(second).toEqual(first);
      // Restart: new process state over the same database and DATA_DIR.
      const restarted = new MediaStore(db, join(dir, "data"));
      wire(sessions, restarted);
      const third = (await ingest(anthropic())).mediaRefs[0];
      expect(third).toEqual(first);
      expect(count("SELECT COUNT(*) n FROM media_attachments")).toBe(1);
      expect(count("SELECT COUNT(*) n FROM media_events")).toBe(1);
      expect(readdirSync(restarted.root).filter((name) => name !== ".tmp")).toEqual([first.id]);
    });

    it("replay keys derive from platform event identity only, never RAM buffer IDs", async () => {
      const observation = await ingest(anthropic());
      const identity = {
        kind: "platform_event",
        id: createHash("sha256")
          .update(JSON.stringify(["claude-code", "media-session", "toolu_media_1"]))
          .digest("hex"),
      };
      expect(observation.mediaEventKey).toBe(mediaEventKey("claude-code", identity as any));
      const event = db.prepare("SELECT event_identity FROM media_events").get() as any;
      expect(JSON.parse(event.event_identity)).toEqual(identity);
      // Real SessionManager buffer assigns a RAM id; it appears in no media row.
      const manager = new SessionManager(null as any);
      (manager as any).sessions.set(1, {
        sessionDbId: 1,
        claimedMessageIds: [],
        abortController: new AbortController(),
      });
      await manager.queueObservation(1, { ...observation });
      const claimed = manager.claimNextObservation(1, () => true)!;
      expect(claimed.mediaRefs).toEqual(observation.mediaRefs);
      expect(typeof claimed.tool_response).toBe("string");
      const replayRow = db.prepare("SELECT replay_key FROM media_attachments").get() as any;
      expect(replayRow.replay_key).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(db.prepare("SELECT * FROM media_events").all())).not.toContain(
        `"${claimed._persistentId}"`,
      );
    });

    it("identical bytes in a different event keep distinct event provenance", async () => {
      const first = (await ingest(anthropic())).mediaRefs[0];
      const other = (await ingest(anthropic(), { toolUseId: "toolu_media_2" })).mediaRefs[0];
      expect(other.id).not.toBe(first.id);
    });

    it("a replay whose bytes changed for the same event/source is rejected, not silently re-pointed", async () => {
      const first = (await ingest(anthropic())).mediaRefs[0];
      const changed = await ingest(anthropic(otherB64));
      expect(changed.mediaRefs).toBeUndefined();
      expect(changed.mediaFailures[0]).toMatchObject({
        code: "checksum_mismatch",
      });
      expect(media.getMetadata(first.id).state).toBe("ready");
      expect(count("SELECT COUNT(*) n FROM media_attachments")).toBe(1);
    });
  });

  describe("interruption, deletion and cleanup", () => {
    it("does not restore raw tool data or queue an observation after deletion during media conversion", async () => {
      let entered!: () => void;
      let release!: () => void;
      const converting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const paused = new MediaStore(db, join(dir, "data"), async (bytes, mimeType, recipe) => {
        entered();
        await blocked;
        return convertMedia(bytes, mimeType, recipe);
      });
      wire(sessions, paused);

      const pending = ingest(anthropic());
      await converting;
      const session = db
        .prepare(
          `
      SELECT id, memory_session_id FROM sdk_sessions WHERE content_session_id = 'media-session'
    `,
        )
        .get() as { id: number; memory_session_id: string };
      db.transaction(() => {
        sessions.markSessionDeleted("claude", "media-session", session.memory_session_id);
        db.prepare("DELETE FROM sdk_sessions WHERE id = ?").run(session.id);
      }).immediate();
      release();
      await pending;

      expect(count("SELECT COUNT(*) n FROM tool_uses WHERE content_session_id = 'media-session'")).toBe(0);
      expect(queued).toHaveLength(0);
    });

    it("an interrupted conversion is reconciled, its temporary files removed, then replay succeeds with the same ID", async () => {
      let release!: () => void;
      const hung = new MediaStore(db, join(dir, "data"), async () => {
        // Simulate the process dying mid-conversion: leave a staged temp dir.
        const pending = (db.prepare(`SELECT id FROM media_attachments WHERE state='converting'`).get() as any).id;
        mkdirSync(join(hung.root, ".tmp", pending + "-crashed"), {
          recursive: true,
        });
        writeFileSync(join(hung.root, ".tmp", pending + "-crashed", "viewer.webp"), "partial");
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        throw new MediaError("storage_unavailable");
      });
      wire(sessions, hung);
      const inFlight = ingest(anthropic());
      await Bun.sleep(50);
      const id = (db.prepare(`SELECT id FROM media_attachments`).get() as any).id;
      expect(media.getMetadata(id).state).toBe("converting");
      // "Restart": a new store reconciles after the conversion lease expires.
      expect(readdirSync(join(media.root, ".tmp"))).toHaveLength(1);
      media.reconcile(Date.now() + 60_000);
      // One pass marks the abandoned conversion failed, queues durable cleanup
      // and drains it, removing the staged temporary directory.
      expect(media.getMetadata(id)).toMatchObject({
        state: "failed",
        failureCode: "conversion_timeout",
      });
      expect(readdirSync(join(media.root, ".tmp"))).toEqual([]);
      expect(count("SELECT COUNT(*) n FROM media_cleanup_jobs")).toBe(0);
      release();
      await inFlight;
      wire(sessions, media);
      const replay = (await ingest(anthropic())).mediaRefs[0];
      expect(replay.id).toBe(id);
      expect(media.getMetadata(id).state).toBe("ready");
      // The observer queue was never resurrected by reconciliation.
      expect(queued.filter((observation) => observation.mediaRefs)).toHaveLength(1);
    });

    it("a crash between atomic publish and the ready commit leaves no orphan after reconciliation", async () => {
      const ref = (await ingest(anthropic())).mediaRefs[0];
      db.prepare(`UPDATE media_attachments SET state='converting',variants=NULL,lease_until=1 WHERE id=?`).run(ref.id);
      media.reconcile();
      media.reconcile();
      expect(existsSync(join(media.root, ref.id))).toBe(false);
      expect(media.getMetadata(ref.id).state).toBe("failed");
    });

    it("session deletion queues cleanup before tombstoning, and cleanup retries until files are physically removed", async () => {
      const ref = (await ingest(anthropic())).mediaRefs[0];
      const sessionDbId = (db.prepare("SELECT session_db_id FROM media_events").get() as any).session_db_id;
      db.prepare("DELETE FROM sdk_sessions WHERE id=?").run(sessionDbId);
      expect(() => media.getMetadata(ref.id)).toThrow("media_not_found");
      expect(count("SELECT COUNT(*) n FROM media_cleanup_jobs")).toBe(1);
      // Storage failure: an unexpected symlink in place of the asset directory.
      const assetDir = join(media.root, ref.id);
      rmSync(assetDir, { recursive: true });
      mkdirSync(join(dir, "elsewhere"));
      writeFileSync(join(dir, "elsewhere", "keep.txt"), "not ours");
      symlinkSync(join(dir, "elsewhere"), assetDir, "dir");
      const now = Date.now();
      media.reconcile(now);
      expect(db.prepare("SELECT attempts,last_error FROM media_cleanup_jobs").get()).toEqual({
        attempts: 1,
        last_error: "storage_unavailable",
      });
      expect(existsSync(join(dir, "elsewhere", "keep.txt"))).toBe(true);
      media.reconcile(now + 1); // before retry_at: no attempt
      expect((db.prepare("SELECT attempts FROM media_cleanup_jobs").get() as any).attempts).toBe(1);
      rmSync(assetDir);
      mkdirSync(assetDir);
      media.reconcile(now + 31_000);
      expect(count("SELECT COUNT(*) n FROM media_cleanup_jobs")).toBe(0);
      expect(existsSync(assetDir)).toBe(false);
    });

    it("a shared asset linked by two observations and its event survives partial deletion", async () => {
      const observation = await ingest(anthropic());
      const ref = observation.mediaRefs[0];
      db.prepare(`UPDATE sdk_sessions SET memory_session_id='m' WHERE content_session_id='media-session'`).run();
      for (const id of [1, 2]) {
        db.prepare(
          `INSERT INTO observations(id,memory_session_id,project,type,title,created_at,created_at_epoch) VALUES(?,'m','p','discovery','t','2026-10-02T00:00:00Z',1)`,
        ).run(id);
        media.linkObservation(id, observation.mediaEventKey, [ref]);
      }
      media.deleteEvent(observation.mediaEventKey);
      db.prepare("DELETE FROM observations WHERE id=1").run();
      media.reconcile();
      expect(media.getMetadata(ref.id).state).toBe("ready");
      expect(existsSync(join(media.root, ref.id, "viewer.webp"))).toBe(true);
      db.prepare("DELETE FROM observations WHERE id=2").run();
      media.reconcile();
      expect(() => media.getMetadata(ref.id)).toThrow("media_not_found");
      expect(existsSync(join(media.root, ref.id))).toBe(false);
    });

    it("a deleted event cannot be resurrected by a late replay", async () => {
      const observation = await ingest(anthropic());
      media.deleteEvent(observation.mediaEventKey);
      const replay = await ingest(anthropic());
      expect(replay.mediaRefs).toBeUndefined();
      expect(replay.mediaFailures[0]).toMatchObject({ code: "media_not_found" });
    });
  });

  describe("real Read results: declared MIME is a hint, magic bytes are the authority", () => {
    it("a Read result with no declared type is captured by sniffing the bytes", async () => {
      const observation = await ingest(realReadImageResult(pngB64), {
        toolName: "Read",
        toolInput: { file_path: "/p/shot.png" },
      });
      expect(observation.mediaFailures).toBeUndefined();
      expect(media.getMetadata(observation.mediaRefs[0].id).state).toBe("ready");
    });

    it("a Read result whose declared type disagrees with the bytes is converted as the sniffed format", async () => {
      const observation = await ingest(realReadImageResult(pngB64, "image/jpeg"), {
        toolName: "Read",
        toolInput: { file_path: "/p/shot.png" },
      });
      expect(observation.mediaFailures).toBeUndefined();
      expect(media.getMetadata(observation.mediaRefs[0].id).state).toBe("ready");
    });

    it("the captured Read descriptor keeps originalSize and dimensions beside the retained status", async () => {
      const observation = await ingest(realReadImageResult(pngB64, "image/png"), {
        toolName: "Read",
        toolInput: { file_path: "/p/shot.png" },
      });
      const file = JSON.parse(observation.tool_response).file;
      expect(file).toMatchObject({
        type: "image/png",
        originalSize: 4096,
        dimensions: { originalWidth: 320, originalHeight: 180 },
      });
      expect(file.base64).toBeUndefined();
      noBytes(observation.tool_response);
    });
  });

  describe("status substitution leaves untouched text alone", () => {
    const captureInput = (toolResponse: unknown) => ({
      enabled: true,
      sessionDbId: 1,
      contentSessionId: "media-session",
      platformSource: "claude",
      toolUseId: "toolu_status",
      toolName: "Bash",
      toolInput: { command: "cat status.json" },
      toolResponse,
      cwd: join(dir, "project"),
    });

    it("a JSON-looking string that mentions media_status keeps its exact encoding when nothing was substituted", async () => {
      const original = '{ "media_status" : { "label" : "event1_image1" },\n  "note": "hand formatted" }';
      const result = await captureObservationMedia(captureInput(original), media);
      expect(result.toolResponse).toBe(original);
    });

    it("an object that mentions media_status keeps its identity when nothing was substituted", async () => {
      const original = {
        stdout: '{"media_status":{"label":"event1_image1"}}',
        nested: { media_status: { label: "event1_image1" } },
      };
      const result = await captureObservationMedia(captureInput(original), media);
      expect(result.toolResponse).toBe(original);
    });
  });

  // Capture is on by default, so ingest runs it for every tool event. The media

  // store is looked up only when an event holds an image: a text-only event never

  // touches media storage, and a store that cannot be reached fails that image,

  // never the event.

  describe("the media store is looked up only for an event that holds an image", () => {
    function wireStoreGetter(getMediaStore: () => MediaStore) {
      setIngestContext({
        dbManager: { getSessionStore: () => sessions, getMediaStore } as any,
        sessionManager: {
          queueObservation: async (_id: number, observation: any) => {
            queued.push(observation);
          },
        } as any,
        eventBroadcaster: { broadcastObservationQueued: () => {} } as any,
        ensureGeneratorRunning: async () => {},
      });
    }

    it("a text-only event never asks for the store", async () => {
      let lookups = 0;
      wireStoreGetter(() => {
        lookups += 1;
        return media;
      });
      const observation = await ingest(
        { stdout: "build ok" },
        { toolName: "Bash", toolInput: { command: "npm run build" } },
      );
      expect(lookups).toBe(0);
      expect(observation.mediaRefs ?? []).toEqual([]);
    });

    it("an event with two images asks once and retains both", async () => {
      let lookups = 0;
      wireStoreGetter(() => {
        lookups += 1;
        return media;
      });
      const observation = await ingest({
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: pngB64 },
          },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: otherB64 },
          },
        ],
      });
      expect(lookups).toBe(1);
      expect(observation.mediaRefs).toHaveLength(2);
    });

    it("a store that cannot be reached fails the image as storage_unavailable and still queues the event", async () => {
      wireStoreGetter(() => {
        throw new Error("Database not initialized");
      });
      const observation = await ingest(anthropic());
      expect(observation.mediaRefs ?? []).toEqual([]);
      expect(observation.tool_response).toContain("storage_unavailable");
      noBytes(observation.tool_response);
      expect(count("SELECT COUNT(*) AS n FROM media_attachments")).toBe(0);
    });
  });

  describe("scoped deletion triggers and indexed reference lookups", () => {
    const insertAttachment = (id: string, state = "failed") =>
      db
        .prepare(
          `INSERT INTO media_attachments(id,replay_key,provenance,recipe,state,created_at)
    VALUES(?,?,'{}','screenshot-v1',?,1)`,
        )
        .run(id, "replay-" + id, state);

    it("reference lookups by attachment use an index rather than scanning media_event_refs", () => {
      const plan = JSON.stringify(
        db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM media_event_refs WHERE attachment_id=?").all("x"),
      );
      // A covering-index SCAN is still a full scan; only SEARCH is a lookup.
      expect(plan).toContain("SEARCH media_event_refs USING");
      expect(plan).not.toContain("SCAN media_event_refs");
    });

    it("deleting an observation only reconsiders the attachments that observation linked", async () => {
      const unrelated = "33333333-3333-4333-8333-333333333333";
      insertAttachment(unrelated);
      const observation = await ingest(anthropic());
      const ref = observation.mediaRefs[0];
      db.prepare(`UPDATE sdk_sessions SET memory_session_id='m' WHERE content_session_id='media-session'`).run();
      db.prepare(
        `INSERT INTO observations(id,memory_session_id,project,type,title,created_at,created_at_epoch) VALUES(7,'m','p','discovery','t','2026-10-02T00:00:00Z',1)`,
      ).run();
      media.linkObservation(7, observation.mediaEventKey, [ref]);
      db.prepare(`DELETE FROM media_event_refs WHERE attachment_id=?`).run(ref.id);
      db.prepare("DELETE FROM observations WHERE id=7").run();
      expect(() => media.getMetadata(ref.id)).toThrow("media_not_found");
      expect((db.prepare("SELECT state FROM media_attachments WHERE id=?").get(unrelated) as any).state).toBe("failed");
      expect(db.prepare("SELECT 1 FROM media_cleanup_jobs WHERE attachment_id=?").get(unrelated)).toBeNull();
    });

    it("deleting a session only reconsiders the attachments its events referenced", async () => {
      const unrelated = "44444444-4444-4444-8444-444444444444";
      insertAttachment(unrelated);
      const ref = (await ingest(anthropic())).mediaRefs[0];
      const sessionDbId = (db.prepare("SELECT session_db_id FROM media_events").get() as any).session_db_id;
      db.prepare("DELETE FROM sdk_sessions WHERE id=?").run(sessionDbId);
      expect(() => media.getMetadata(ref.id)).toThrow("media_not_found");
      expect((db.prepare("SELECT state FROM media_attachments WHERE id=?").get(unrelated) as any).state).toBe("failed");
    });

    it("deleting an event only reconsiders the attachments that event referenced", async () => {
      const unrelated = "55555555-5555-4555-8555-555555555555";
      insertAttachment(unrelated);
      const observation = await ingest(anthropic());
      media.deleteEvent(observation.mediaEventKey);
      expect(() => media.getMetadata(observation.mediaRefs[0].id)).toThrow("media_not_found");
      expect((db.prepare("SELECT state FROM media_attachments WHERE id=?").get(unrelated) as any).state).toBe("failed");
    });

    it("an attachment still referenced by another session event survives a session delete", async () => {
      const ref = (await ingest(anthropic())).mediaRefs[0];
      db.prepare(
        `INSERT INTO sdk_sessions(id,content_session_id,memory_session_id,project,platform_source,started_at,started_at_epoch,status)
      VALUES(99,'other-content','other-memory','p','claude','2026-10-02T00:00:00Z',1,'completed')`,
      ).run();
      db.prepare(
        `INSERT INTO media_events(event_key,session_db_id,platform,event_identity,created_at) VALUES('other-event',99,'claude-code','{}',1)`,
      ).run();
      db.prepare(
        `INSERT INTO media_event_refs(event_key,attachment_id,label) VALUES('other-event',?,'event1_image1')`,
      ).run(ref.id);
      const sessionDbId = (
        db.prepare(`SELECT session_db_id FROM media_events WHERE event_key!='other-event'`).get() as any
      ).session_db_id;
      db.prepare("DELETE FROM sdk_sessions WHERE id=?").run(sessionDbId);
      expect(media.getMetadata(ref.id).state).toBe("ready");
    });
  });

  describe("cleanup retries and hot-path reconciliation", () => {
    it("capture does not run reconciliation on the ingest path", async () => {
      const due = "66666666-6666-4666-8666-666666666666";
      db.prepare(
        `INSERT INTO media_attachments(id,replay_key,provenance,recipe,state,created_at) VALUES(?,'r','{}','screenshot-v1','deleted',1)`,
      ).run(due);
      db.prepare(`INSERT INTO media_cleanup_jobs(attachment_id,directory,queued_at) VALUES(?,?,0)`).run(due, due);
      await ingest(anthropic());
      expect(db.prepare("SELECT 1 FROM media_cleanup_jobs WHERE attachment_id=?").get(due)).not.toBeNull();
      media.reconcile();
      expect(db.prepare("SELECT 1 FROM media_cleanup_jobs WHERE attachment_id=?").get(due)).toBeNull();
    });

    it("a cleanup job that keeps failing stops at a bounded attempt count and logs only the code", async () => {
      const ref = (await ingest(anthropic())).mediaRefs[0];
      const sessionDbId = (db.prepare("SELECT session_db_id FROM media_events").get() as any).session_db_id;
      db.prepare("DELETE FROM sdk_sessions WHERE id=?").run(sessionDbId);
      const assetDir = join(media.root, ref.id);
      rmSync(assetDir, { recursive: true });
      mkdirSync(join(dir, "elsewhere-retry"));
      symlinkSync(join(dir, "elsewhere-retry"), assetDir, "dir");
      const warn = spyOn(logger, "warn");
      try {
        for (let attempt = 0; attempt < 40; attempt++) media.reconcile(Date.now() + attempt * 24 * 60 * 60 * 1000);
        const job = db.prepare("SELECT attempts,last_error,retry_at FROM media_cleanup_jobs").get() as any;
        expect(job.attempts).toBe(MEDIA_CLEANUP_MAX_ATTEMPTS);
        expect(job.last_error).toBe("retry_limit");
        const logged = JSON.stringify(warn.mock.calls);
        expect(logged).toContain('"code":"unsupported_source"');
        expect(logged).toContain("retry limit");
        expect(logged).not.toContain(dir);
      } finally {
        warn.mockRestore();
      }
    });

    it("a conversion failure is logged with its bounded code only", async () => {
      const failing = new MediaStore(db, join(dir, "data"), async () => {
        throw new Error(`decoder exploded reading ${dir}/secret.png`);
      });
      wire(sessions, failing);
      const warn = spyOn(logger, "warn");
      try {
        const observation = await ingest(anthropic());
        expect(observation.mediaFailures[0]).toMatchObject({
          code: "storage_unavailable",
        });
        const logged = JSON.stringify(warn.mock.calls);
        expect(logged).toContain("storage_unavailable");
        expect(logged).not.toContain("secret.png");
        expect(logged).not.toContain(pngB64.slice(0, 64));
      } finally {
        warn.mockRestore();
      }
    });

    it("the capture metric carries only IDs, sizes, recipe, shape, dimensions and timing (phase 6)", async () => {
      const info = spyOn(logger, "info");
      try {
        const observation = await ingest(anthropic());
        const ref = observation.mediaRefs[0];
        const metric = info.mock.calls.find((call) => call[1] === "Media converted");
        expect(metric).toBeDefined();
        const fields = metric![2] as Record<string, unknown>;
        expect(Object.keys(fields).sort()).toEqual([
          "attachmentId",
          "conversionMs",
          "height",
          "llmBytes",
          "recipe",
          "sourceBytes",
          "sourceShape",
          "viewerBytes",
          "width",
        ]);
        expect(fields).toMatchObject({
          attachmentId: ref.id,
          recipe: "screenshot-v1",
          sourceShape: "anthropic_base64",
          sourceBytes: png.byteLength,
          width: 320,
          height: 180,
        });
        for (const value of Object.values(fields)) expect(["string", "number"]).toContain(typeof value);
        const logged = JSON.stringify(metric);
        for (const forbidden of [dir, pngB64.slice(0, 64), ref.label, "Took a screenshot", "source_pointer", ".webp"])
          expect(logged).not.toContain(forbidden);
      } finally {
        info.mockRestore();
      }
    });
  });
});

describe("converter.test.ts", () => {
  const rejects = (code: string) => (error: unknown) => error instanceof MediaError && error.code === code;

  const bunImage: ImageFactory = (input, options) => new Bun.Image(input, options);

  const makePng = async (width = 80, height = 40) => solidPng(width, height, { r: 255, g: 0, b: 0, alpha: 128 }, 4);

  // Chunks that would carry input metadata into a stored WebP.

  const METADATA_CHUNKS = ["EXIF", "XMP ", "ICCP"];

  test("both variants are real bounded WebP, preserve alpha and never return source bytes", async () => {
    const source = await makePng(1700, 900);
    const result = await convertMedia(source, "image/png");
    assert.equal(result.recipe, "screenshot-v1");
    assert.match(result.encoderVersion, /^bun-image-\d+\.\d+\.\d+/);
    assert.equal(result.encoderVersion, `bun-image-${Bun.version}`);
    assert.equal(result.source.width, 1700);
    for (const variant of [result.viewer, result.llm]) {
      const metadata = await new Bun.Image(variant.bytes).metadata();
      assert.equal(metadata.format, "webp");
      const chunks = webpChunks(variant.bytes);
      assert.ok(chunks.includes("ALPH"), "alpha is kept");
      for (const chunk of METADATA_CHUNKS) assert.equal(chunks.includes(chunk), false, chunk);
      assert.equal(variant.byteLength, variant.bytes.length);
      assert.equal(variant.sha256.length, 64);
      assert.equal(metadata.width, variant.width);
      assert.equal(metadata.height, variant.height);
      assert.notDeepEqual(variant.bytes, source);
    }
    assert.equal(result.viewer.width, 1700);
    assert.equal(result.viewer.height, 900);
    assert.equal(Math.max(result.llm.width, result.llm.height), 1536);
    assert.ok(result.llm.byteLength <= MEDIA_LIMITS.maxDerivativeBytes);
    const { channels, pixels } = await decodePixels(result.viewer.bytes);
    assert.equal(channels, 4);
    assert.ok(pixels[3]! >= 126 && pixels[3]! <= 129);
  });

  test("JPEG orientation is applied and private EXIF/GPS metadata is removed", async () => {
    // Metadata writes only create a synthetic adversarial input fixture.
    const jpeg = await new Bun.Image(solidPng(80, 40, { r: 0, g: 0, b: 255 })).jpeg().bytes();
    const source = jpegWithExif(jpeg, { orientation: 6, description: "private-fixture-caption" });
    assert.ok(source.includes("Exif\0\0"));
    assert.deepEqual(await new Bun.Image(source, { autoOrient: false }).metadata(), {
      width: 80,
      height: 40,
      format: "jpeg",
    });
    assert.equal((await new Bun.Image(source).metadata()).width, 40, "the fixture's orientation is read");
    const result = await convertMedia(source, "image/jpeg", "photo-v1");
    assert.equal(result.source.width, 80);
    assert.equal(result.source.height, 40);
    assert.equal(result.viewer.width, 40);
    assert.equal(result.viewer.height, 80);
    for (const variant of [result.viewer, result.llm]) {
      const chunks = webpChunks(variant.bytes);
      for (const chunk of METADATA_CHUNKS) assert.equal(chunks.includes(chunk), false, chunk);
      assert.equal(variant.bytes.includes("private-fixture-caption"), false);
      assert.equal(variant.bytes.includes("Exif"), false);
    }
  });

  test("WebP input, no enlargement, MIME spoof, empty, truncated and unsupported inputs", async () => {
    const png = await makePng();
    const webp = await new Bun.Image(png).webp().buffer();
    const result = await convertMedia(webp, "image/webp");
    assert.equal(result.llm.width, 80);
    await assert.rejects(convertMedia(png, "image/jpeg"), rejects("mime_mismatch"));
    await assert.rejects(convertMedia(Buffer.alloc(0), "image/png"), rejects("invalid_image"));
    await assert.rejects(convertMedia(png.subarray(0, 45), "image/png"), rejects("invalid_image"));
    await assert.rejects(convertMedia(Buffer.from("<svg/>"), "image/svg+xml"), rejects("unsupported_format"));
    await assert.rejects(
      convertMedia(Buffer.alloc(LOCAL_MAX_SOURCE_BYTES + 1), "image/png"),
      rejects("source_too_large"),
    );
  });

  test("a truncated JPEG or a PNG with a damaged chunk is refused, not decoded with missing pixels", async () => {
    const jpeg = await new Bun.Image(pngFromPixels(noisePixels(64 * 64 * 3, 7), 64, 64, 3)).jpeg().buffer();
    assert.equal((await convertMedia(jpeg, "image/jpeg")).viewer.width, 64);
    await assert.rejects(convertMedia(jpeg.subarray(0, jpeg.length - 2), "image/jpeg"), rejects("invalid_image"));
    await assert.rejects(
      convertMedia(jpeg.subarray(0, Math.floor(jpeg.length / 2)), "image/jpeg"),
      rejects("invalid_image"),
    );
    const damaged = Buffer.from(await makePng());
    damaged[45] ^= 0xff; // inside the IDAT data, so only its CRC can tell
    await assert.rejects(convertMedia(damaged, "image/png"), rejects("invalid_image"));
  });

  test(
    "a source over the canonical dimension or pixel bound is fitted into it, not rejected",
    { timeout: 20_000 },
    async () => {
      const tall = await convertMedia(await makePng(200, 9000), "image/png");
      assert.equal(tall.source.height, 9000);
      assert.equal(Math.max(tall.viewer.width, tall.viewer.height), MEDIA_LIMITS.maxDimension);
      const wide = await convertMedia(await makePng(6000, 4001), "image/png");
      assert.ok(wide.viewer.width * wide.viewer.height <= MEDIA_LIMITS.maxPixels);
      assert.ok(wide.viewer.width * wide.viewer.height > MEDIA_LIMITS.maxPixels * 0.99, "fitted, not shrunk further");
      for (const result of [tall, wide])
        assert.ok(Math.max(result.llm.width, result.llm.height) <= MEDIA_LIMITS.maxDerivativeDimension);
    },
  );

  test("the decoder still refuses input over Bun.Image's default pixel limit", async () => {
    assert.equal(LOCAL_MAX_INPUT_PIXELS, 16383 * 16383);
    // A 16384x16384 PNG header over a tiny body: a decompression bomb.
    const bomb = Buffer.from(
      "89504e470d0a1a0a0000000d494844520000400000004000080200000026aa87d30000000849444154789c030000000001480689d20000000049454e44ae426082",
      "hex",
    );
    await assert.rejects(convertMedia(bomb, "image/png"), rejects("pixel_limit"));
  });

  test("animated WebP and APNG controls are rejected instead of extracting frame one", async () => {
    const frame = (color: { r: number; g: number; b: number }) =>
      new Bun.Image(solidPng(2, 2, color)).webp({ quality: 80 }).bytes();
    const animated = animatedWebp([await frame({ r: 255, g: 0, b: 0 }), await frame({ r: 0, g: 0, b: 255 })], 2, 2);
    assert.deepEqual(webpChunks(animated), ["VP8X", "ANIM", "ANMF", "ANMF"]);
    await assert.rejects(convertMedia(animated, "image/webp"), rejects("animated_image"));
    const png = await makePng();
    const control = Buffer.alloc(20);
    control.writeUInt32BE(8, 0);
    control.write("acTL", 4);
    control.writeUInt32BE(2, 8);
    control.writeUInt32BE(Bun.hash.crc32(control.subarray(4, 16)), 16);
    const apng = Buffer.concat([png.subarray(0, 33), control, png.subarray(33)]);
    await assert.rejects(convertMedia(apng, "image/png"), rejects("animated_image"));
  });

  test("with no admission wait, a second caller fails busy and the slot is held until native work settles", async () => {
    let release!: (value: ImageFactory) => void;
    const loader = new Promise<ImageFactory>((resolve) => {
      release = resolve;
    });
    const convert = createMediaConverter({
      deadlineMs: 15,
      admissionWaitMs: 0,
      loadDecoder: () => loader,
    });
    const png = await makePng();
    const first = convert(png, "image/png");
    await assert.rejects(convert(png, "image/png"), rejects("conversion_busy"));
    await assert.rejects(first, rejects("conversion_timeout"));
    await assert.rejects(convert(png, "image/png"), rejects("conversion_busy"));
    release(bunImage);
    // The converter that timed out admits work again once its native work
    // settles; the wait is bounded so a converter stuck busy fails the test.
    let recovered: unknown = "conversion_busy";
    for (let wait = 0; wait < 100 && recovered === "conversion_busy"; wait++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      recovered = await convert(png, "image/png").then(
        (result) => result.viewer.width,
        (error: MediaError) => error.code,
      );
    }
    assert.notEqual(recovered, "conversion_busy");
    const next = createMediaConverter({ loadDecoder: async () => bunImage });
    assert.equal((await next(png, "image/png")).viewer.width, 80);
  });

  test("local bounds: 20 s deadline and 20 s admission wait are the most a converter accepts", () => {
    assert.equal(LOCAL_CONVERSION_DEADLINE_MS, 20_000);
    assert.equal(LOCAL_ADMISSION_WAIT_MS, 20_000);
    assert.throws(
      () => createMediaConverter({ deadlineMs: LOCAL_CONVERSION_DEADLINE_MS + 1 }),
      rejects("invalid_manifest"),
    );
    assert.throws(
      () => createMediaConverter({ admissionWaitMs: LOCAL_ADMISSION_WAIT_MS + 1 }),
      rejects("invalid_manifest"),
    );
    assert.throws(() => createMediaConverter({ admissionWaitMs: -1 }), rejects("invalid_manifest"));
  });

  test("a second caller waits for the slot, first come first served, and both convert", async () => {
    let release!: (value: ImageFactory) => void;
    const loader = new Promise<ImageFactory>((resolve) => {
      release = resolve;
    });
    const convert = createMediaConverter({
      admissionWaitMs: 5_000,
      loadDecoder: () => loader,
    });
    const finished: string[] = [];
    const first = convert(await makePng(80, 40), "image/png").then((result) => {
      finished.push("first");
      return result;
    });
    const second = convert(await makePng(60, 30), "image/png").then((result) => {
      finished.push("second");
      return result;
    });
    const third = convert(await makePng(40, 20), "image/png").then((result) => {
      finished.push("third");
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(finished, []);
    release(bunImage);
    const results = await Promise.all([first, second, third]);
    assert.deepEqual(
      results.map((result) => result.viewer.width),
      [80, 60, 40],
    );
    assert.deepEqual(finished, ["first", "second", "third"]);
  });

  test("a caller that waits longer than the admission wait fails busy, and the queue keeps working", async () => {
    let release!: (value: ImageFactory) => void;
    const loader = new Promise<ImageFactory>((resolve) => {
      release = resolve;
    });
    const convert = createMediaConverter({
      admissionWaitMs: 30,
      loadDecoder: () => loader,
    });
    const png = await makePng();
    const first = convert(png, "image/png");
    await assert.rejects(convert(png, "image/png"), rejects("conversion_busy"));
    release(bunImage);
    assert.equal((await first).viewer.width, 80);
    // The waiter that gave up left the queue; the slot was not handed to it.
    assert.equal((await convert(png, "image/png")).viewer.width, 80);
  });

  test("after a conversion times out, the next caller waits for its native work instead of failing busy", async () => {
    let release!: (value: ImageFactory) => void;
    const held = new Promise<ImageFactory>((resolve) => {
      release = resolve;
    });
    let loads = 0;
    const convert = createMediaConverter({
      deadlineMs: 200,
      admissionWaitMs: 5_000,
      loadDecoder: () => (++loads === 1 ? held : Promise.resolve(bunImage)),
    });
    const png = await makePng();
    const first = convert(png, "image/png");
    const next = convert(png, "image/png");
    await assert.rejects(first, rejects("conversion_timeout"));
    // The timed-out work still holds the slot; the waiter gets it once that
    // work settles, and its own deadline starts only then.
    setTimeout(() => release(bunImage), 100);
    assert.equal((await next).viewer.width, 80);
    assert.equal(loads, 2);
  });

  test("every decode step is bounded by the input pixel limit and applies EXIF orientation when it encodes", async () => {
    const steps: Bun.Image.ConstructorOptions[] = [];
    const recording: ImageFactory = (input, options) => {
      steps.push(options);
      return new Bun.Image(input, options);
    };
    await createMediaConverter({ loadDecoder: async () => recording })(await makePng(), "image/png");
    assert.ok(steps.length >= 3, "metadata and both encodes build a pipeline");
    assert.deepEqual(steps[0], { maxPixels: LOCAL_MAX_INPUT_PIXELS, autoOrient: false });
    for (const options of steps.slice(1))
      assert.deepEqual(options, { maxPixels: LOCAL_MAX_INPUT_PIXELS, autoOrient: true });
  });

  async function noisyJpeg(dimension: number): Promise<Buffer> {
    const png = pngFromPixels(noisePixels(dimension * dimension * 3, 123456789), dimension, dimension, 3);
    return new Bun.Image(png).jpeg({ quality: 90 }).buffer();
  }

  // A lossless WebP has a VP8L bitstream chunk; a lossy one has "VP8 ".

  const isLossyWebp = (bytes: Buffer) => bytes.includes("VP8 ") && !bytes.includes("VP8L");

  const fitted = (source: Buffer, longestEdge: number, quality: number) =>
    new Bun.Image(source)
      .resize(longestEdge, longestEdge, { fit: "inside", withoutEnlargement: true })
      .webp({ quality })
      .buffer();

  const derivativeBytes = (source: Buffer, quality: number) =>
    fitted(source, MEDIA_LIMITS.maxDerivativeDimension, quality);

  test("every copy of both recipes is lossy WebP: quality 80 for screenshot-v1, 90 for photo-v1", async () => {
    const source = await makePng(1700, 900);
    const screenshot = await convertMedia(source, "image/png");
    assert.deepEqual(screenshot.viewer.bytes, await new Bun.Image(source).webp({ quality: 80 }).buffer());
    assert.deepEqual(screenshot.llm.bytes, await derivativeBytes(source, 80));
    const photo = await convertMedia(source, "image/png", "photo-v1");
    assert.deepEqual(photo.viewer.bytes, await new Bun.Image(source).webp({ quality: 90 }).buffer());
    assert.deepEqual(photo.llm.bytes, await derivativeBytes(source, 90));
    for (const variant of [screenshot.viewer, screenshot.llm, photo.viewer, photo.llm]) {
      assert.ok(isLossyWebp(variant.bytes), "no lossless or near-lossless copy is stored");
    }
  });

  test(
    "a screenshot canonical over 1 MiB at quality 80 is shrunk at quality 80 until it fits",
    { timeout: 30_000 },
    async () => {
      assert.equal(MEDIA_LIMITS.maxEncodedCanonicalBytes, 1024 * 1024);
      const source = await noisyJpeg(1600);
      assert.ok(
        (await new Bun.Image(source).webp({ quality: 80 }).buffer()).length > MEDIA_LIMITS.maxEncodedCanonicalBytes,
        "fixture must be over the encoded canonical ceiling at quality 80",
      );
      const result = await convertMedia(source, "image/jpeg");
      assert.ok(result.viewer.byteLength <= MEDIA_LIMITS.maxEncodedCanonicalBytes);
      assert.ok(result.viewer.width < 1600 && result.viewer.width === result.viewer.height);
      assert.deepEqual(result.viewer.bytes, await fitted(source, result.viewer.width, 80));
      assert.ok(isLossyWebp(result.viewer.bytes));
      assert.ok(result.llm.byteLength <= MEDIA_LIMITS.maxDerivativeBytes);
    },
  );

  test(
    "a screenshot derivative over the ceiling at quality 80 is shrunk at quality 80 until it fits",
    { timeout: 20_000 },
    async () => {
      const source = await noisyJpeg(800);
      assert.ok(
        (await derivativeBytes(source, 80)).length > MEDIA_LIMITS.maxDerivativeBytes,
        "fixture must be over the derivative ceiling at quality 80",
      );
      const result = await convertMedia(source, "image/jpeg");
      assert.ok(result.llm.byteLength <= MEDIA_LIMITS.maxDerivativeBytes);
      assert.ok(result.llm.width < 800);
      assert.deepEqual(result.llm.bytes, await fitted(source, result.llm.width, 80));
    },
  );

  test("a photo derivative over the ceiling is shrunk at quality 90", { timeout: 20_000 }, async () => {
    const source = await noisyJpeg(600);
    assert.ok((await derivativeBytes(source, 90)).length > MEDIA_LIMITS.maxDerivativeBytes);
    const result = await convertMedia(source, "image/jpeg", "photo-v1");
    assert.ok(result.llm.byteLength <= MEDIA_LIMITS.maxDerivativeBytes);
    assert.deepEqual(result.llm.bytes, await fitted(source, result.llm.width, 90));
  });

  test("the application deadline covers a shrink round", { timeout: 20_000 }, async () => {
    const source = await noisyJpeg(800);
    // Wrap the real decoder so a shrink encode (resized below the 800 px
    // source) never settles until released; only the deadline can end it.
    let shrinkStarted = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowShrink: ImageFactory = (input, options) => {
      const instance = new Bun.Image(input, options);
      const resize = instance.resize.bind(instance);
      const buffer = instance.buffer.bind(instance);
      instance.resize = (width, height, resizeOptions) => {
        if (width < 800) {
          shrinkStarted = true;
          instance.buffer = async () => {
            await held;
            return buffer();
          };
        }
        return resize(width, height, resizeOptions);
      };
      return instance;
    };
    const convert = createMediaConverter({
      deadlineMs: 1500,
      loadDecoder: async () => slowShrink,
    });
    try {
      await assert.rejects(convert(source, "image/jpeg"), rejects("conversion_timeout"));
      assert.equal(shrinkStarted, true, "the timeout must come from the shrink encode");
    } finally {
      release();
    }
  });

  test("real decode and encode work is included in the application deadline", async () => {
    const source = await makePng(4000, 3000);
    const convert = createMediaConverter({
      deadlineMs: 1,
      loadDecoder: async () => bunImage,
    });
    await assert.rejects(convert(source, "image/png"), rejects("conversion_timeout"));
  });

  test("missing decoder is a safe media failure and larger deadlines cannot bypass policy", async () => {
    const missing = createMediaConverter({
      loadDecoder: async () => {
        throw new MediaError("decoder_unavailable");
      },
    });
    await assert.rejects(missing(await makePng(), "image/png"), rejects("decoder_unavailable"));
    assert.throws(
      () => createMediaConverter({ deadlineMs: LOCAL_CONVERSION_DEADLINE_MS + 1000 }),
      rejects("invalid_manifest"),
    );
  });

  test("the owner quota stays at the value Pro enforces", () => {
    // Pro's src/lib/media/contract.ts and drizzle/0107 enforce 25 GiB (uploads past
    // it answer 413 quota_exceeded; claude-mem-pro#396). The shared contract must not
    // promise more until Pro changes first.
    assert.equal(MEDIA_LIMITS.ownerQuotaBytes, 25 * 1024 * 1024 * 1024);
  });
});

describe("inference-capability.test.ts", () => {
  // Phase 4 capability qualification: frozen capability.json fixtures, the

  // shared context-window catalogue cache (TTL 3600 s ok / 60 s fail, one

  // in-flight request) and alias cases.

  const fixture = JSON.parse(
    readFileSync(new URL("../fixtures/media-v1/inference/capability.json", import.meta.url), "utf8"),
  );

  const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

  const CUSTOM_URL = "https://endpoint.example/v1/chat/completions";

  const caseNamed = (name: string) =>
    fixture.qualification_cases.find((entry: { name: string }) => entry.name === name);

  let inferenceFlag = "true";

  let settingsSpy: ReturnType<typeof spyOn>;

  let originalFetch: typeof fetch;

  let fetchCalls: string[];

  function mockFetch(handler: (url: string) => Response | Promise<Response>) {
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      fetchCalls.push(url);
      return handler(url);
    }) as unknown as typeof fetch;
  }

  function catalogResponse(models: unknown[]) {
    return new Response(JSON.stringify({ data: models }), { status: 200 });
  }

  beforeEach(() => {
    __resetContextWindowCacheForTests();

    inferenceFlag = "true";
    fetchCalls = [];
    originalFetch = globalThis.fetch;
    settingsSpy = spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
      ...SettingsDefaultsManager.getAllDefaults(),
      CLAUDE_MEM_MEDIA_INFERENCE_ENABLED: inferenceFlag,
    }));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    settingsSpy.mockRestore();
    mock.restore();
  });

  describe("qualification_cases (capability.json)", () => {
    for (const qualification of fixture.qualification_cases) {
      it(qualification.name, () => {
        const result = qualifyCatalogModels(
          qualification.catalog.map((entry: Record<string, unknown>) => ({
            id: entry.id,
            canonical_slug: entry.canonical_slug ?? null,
            alias_target: entry.alias_target ?? null,
            context_length: null,
            architecture: entry.architecture ?? null,
            supported_parameters: entry.supported_parameters ?? null,
          })),
          qualification.requested,
          qualification.required_parameters,
        );
        expect(result).toEqual(qualification.expected);
      });
    }

    it("the worker requires reasoning only when it sends the typed effort to openrouter.ai", () => {
      expect(localImageTurnParameters({ apiUrl: OPENROUTER_URL })).toEqual(["max_tokens", "temperature"]);
      expect(
        localImageTurnParameters({
          apiUrl: OPENROUTER_URL,
          reasoningEffort: "low",
        }),
      ).toEqual(["max_tokens", "temperature", "reasoning"]);
      expect(localImageTurnParameters({ apiUrl: CUSTOM_URL, reasoningEffort: "low" })).toEqual([
        "max_tokens",
        "temperature",
      ]);
    });

    it("requires every model parameter CLAUDE_MEM_OPENROUTER_EXTRA_BODY sends, but not request options", () => {
      const extraBody = {
        top_p: 0.9,
        provider: { sort: "price" },
        reasoning: { effort: "low" },
        usage: { include: true },
        max_tokens: 1,
        seed: 7,
      };
      expect(localImageTurnParameters({ apiUrl: OPENROUTER_URL, extraBody })).toEqual([
        "max_tokens",
        "temperature",
        "top_p",
        "reasoning",
        "seed",
      ]);
      expect(
        localImageTurnParameters({
          apiUrl: OPENROUTER_URL,
          reasoningEffort: "low",
          extraBody,
        }),
      ).toEqual(["max_tokens", "temperature", "reasoning", "top_p", "seed"]);
      // A custom endpoint never receives the extra body's vendor fields.
      expect(localImageTurnParameters({ apiUrl: CUSTOM_URL, extraBody })).toEqual(["max_tokens", "temperature"]);
    });

    it("an extra-body parameter the model does not list disqualifies it", async () => {
      mockFetch(() => catalogResponse(caseNamed("alias_to_image_capable").catalog));
      const config = {
        apiUrl: OPENROUTER_URL,
        apiKey: "k",
        model: "~deepseek/deepseek-flash-latest",
        fallbackModels: [] as string[],
      };
      expect(
        await resolveObserverImageCapability({
          ...config,
          extraBody: { top_p: 0.9 },
        }),
      ).toEqual({ supported: false, reason: "missing_parameters" });
      expect(
        await resolveObserverImageCapability({
          ...config,
          extraBody: { provider: { sort: "price" } },
        }),
      ).toMatchObject({ supported: true });
    });
  });

  describe("direct OpenRouter qualification through the shared catalogue cache", () => {
    const imageCase = caseNamed("alias_to_image_capable");
    const config = (overrides: Record<string, unknown> = {}) => ({
      apiUrl: OPENROUTER_URL,
      apiKey: "sk-or-test",
      model: imageCase.requested,
      fallbackModels: [] as string[],
      ...overrides,
    });

    it("qualifies an alias that resolves to an image-capable model", async () => {
      mockFetch(() => catalogResponse(imageCase.catalog));
      expect(await resolveObserverImageCapability(config())).toMatchObject({
        supported: true,
      });
    });

    it("follows an alias moved to a text-only model", async () => {
      mockFetch(() => catalogResponse(caseNamed("alias_to_text_only").catalog));
      expect(await resolveObserverImageCapability(config())).toEqual({
        supported: false,
        reason: "model_not_image_capable",
      });
    });

    it("fails closed on a missing alias target and on an alias cycle", async () => {
      mockFetch(() => catalogResponse(caseNamed("alias_missing_target").catalog));
      expect(await resolveObserverImageCapability(config({ model: "~example/latest" }))).toEqual({
        supported: false,
        reason: "model_unresolved",
      });
      __resetContextWindowCacheForTests();
      mockFetch(() => catalogResponse(caseNamed("alias_cycle").catalog));
      expect(await resolveObserverImageCapability(config({ model: "~example/a" }))).toEqual({
        supported: false,
        reason: "model_unresolved",
      });
    });

    it("requires reasoning support when the typed effort is sent", async () => {
      const catalog = [
        {
          ...imageCase.catalog[1],
          supported_parameters: ["max_tokens", "temperature"],
        },
        imageCase.catalog[0],
      ];
      mockFetch(() => catalogResponse(catalog));
      expect(await resolveObserverImageCapability(config({ reasoningEffort: "low" }))).toEqual({
        supported: false,
        reason: "missing_parameters",
      });
      expect(await resolveObserverImageCapability(config())).toMatchObject({
        supported: true,
      });
    });

    it("requires every configured fallback model to qualify", async () => {
      mockFetch(() => catalogResponse(caseNamed("local_fallback_list_requires_every_model").catalog));
      expect(
        await resolveObserverImageCapability(
          config({
            model: "example/vision",
            fallbackModels: ["example/text-only"],
          }),
        ),
      ).toEqual({ supported: false, reason: "model_not_image_capable" });
      expect(
        await resolveObserverImageCapability(config({ model: "example/vision", fallbackModels: [] })),
      ).toMatchObject({ supported: true });
    });

    it("one catalogue GET serves context windows and qualification, with one request in flight", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockFetch(async () => {
        await gate;
        return catalogResponse([
          ...imageCase.catalog.map((entry: object) => ({
            ...entry,
            context_length: 131072,
          })),
        ]);
      });
      const pending = Promise.all([
        resolveObserverImageCapability(config()),
        resolveObserverImageCapability(config()),
        resolveContextWindowTokens("openrouter", "deepseek/deepseek-v4.1-flash", OPENROUTER_URL),
      ]);
      release();
      const [first, second, window] = await pending;
      expect(first).toMatchObject({ supported: true });
      expect(second).toMatchObject({ supported: true });
      expect(window).toBe(131072);
      expect(fetchCalls).toEqual(["https://openrouter.ai/api/v1/models"]);
    });

    it("caches a success for 3600 s and an outage for 60 s", async () => {
      let now = 1_000_000;
      const clock = spyOn(Date, "now").mockImplementation(() => now);
      try {
        mockFetch(() => catalogResponse(imageCase.catalog));
        await resolveObserverImageCapability(config());
        now += 3_599_000;
        await resolveObserverImageCapability(config());
        expect(fetchCalls).toHaveLength(1);
        now += 2_000;
        mockFetch(() => new Response("down", { status: 503 }));
        expect(await resolveObserverImageCapability(config())).toEqual({
          supported: false,
          reason: "catalog_unavailable",
        });
        expect(fetchCalls).toHaveLength(2);
        now += 59_000;
        expect(await resolveObserverImageCapability(config())).toEqual({
          supported: false,
          reason: "catalog_unavailable",
        });
        expect(fetchCalls).toHaveLength(2);
        now += 2_000;
        mockFetch(() => catalogResponse(imageCase.catalog));
        expect(await resolveObserverImageCapability(config())).toMatchObject({
          supported: true,
        });
        expect(fetchCalls).toHaveLength(3);
      } finally {
        clock.mockRestore();
      }
    });

    it("treats a network failure as catalog_unavailable, never as an error", async () => {
      mockFetch(() => {
        throw new Error("offline");
      });
      expect(await resolveObserverImageCapability(config())).toEqual({
        supported: false,
        reason: "catalog_unavailable",
      });
    });

    it("is off by default and independent of the capture flag", async () => {
      inferenceFlag = SettingsDefaultsManager.getAllDefaults().CLAUDE_MEM_MEDIA_INFERENCE_ENABLED;
      expect(inferenceFlag).toBe("false");
      settingsSpy.mockImplementation(() => ({
        ...SettingsDefaultsManager.getAllDefaults(),
        CLAUDE_MEM_MEDIA_CAPTURE_ENABLED: "true",
      }));
      mockFetch(() => catalogResponse(imageCase.catalog));
      expect(await resolveObserverImageCapability(config())).toEqual({
        supported: false,
        reason: "inference_disabled",
      });
      expect(fetchCalls).toHaveLength(0);
    });

    it("never qualifies an arbitrary OpenAI-compatible base URL", async () => {
      mockFetch(() => catalogResponse(imageCase.catalog));
      for (const apiUrl of ["https://api.deepseek.com/chat/completions", "http://localhost:1234/v1/chat/completions"]) {
        expect(await resolveObserverImageCapability(config({ apiUrl }))).toEqual({
          supported: false,
          reason: "endpoint_unsupported",
        });
      }
      expect(fetchCalls).toHaveLength(0);
    });
  });
});

describe("inference-linkage.test.ts", () => {
  // Phase 4 parser and linkage contracts: parser-outcomes.json through the real

  // parser plus linkAttachmentRefs, and manifest-merge.json through

  // mergeMediaManifest.

  const read = (name: string) =>
    readFileSync(new URL(`../fixtures/media-v1/inference/${name}`, import.meta.url), "utf8");

  const parserOutcomes = JSON.parse(read("parser-outcomes.json"));

  const manifestMerge = JSON.parse(read("manifest-merge.json"));

  const twoImageRequest = JSON.parse(read("request-two-images.json"));

  let modeSpy: ReturnType<typeof spyOn>;

  beforeAll(() => {
    modeSpy = spyOn(ModeManager, "getInstance").mockImplementation(
      () =>
        ({
          getActiveMode: () => ({
            observation_types: [{ id: "discovery" }, { id: "change" }],
            observation_concepts: [],
          }),
        }) as never,
    );
  });

  afterAll(() => modeSpy.mockRestore());

  describe("parser-outcomes.json", () => {
    for (const parserCase of parserOutcomes.cases) {
      it(parserCase.name, () => {
        const response = parserCase.response_file ? read(parserCase.response_file) : parserCase.response;
        const parsed = parseAgentXml(response);
        expect(parsed.valid).toBe(parserCase.expected.valid);
        const observations = parsed.valid ? parsed.observations : [];
        const outcome = linkAttachmentRefs(observations, parserCase.supplied);
        expect(outcome.observations).toEqual(parserCase.expected.observations);
        expect(outcome.unassigned).toEqual(parserCase.expected.unassigned);
      });
    }

    it("grammar comes first: wrong case and out-of-range ordinals are invalid_label", () => {
      const supplied = [{ label: "event1_image1", event: 1 }];
      const outcome = linkAttachmentRefs(
        [{ attachments: ["EVENT1_IMAGE1"] }, { attachments: ["event1_image9"] }],
        supplied,
      );
      expect(
        outcome.observations.flatMap((observation) => observation.rejected.map((rejection) => rejection.reason)),
      ).toEqual(["invalid_label", "invalid_label"]);
      expect(outcome.unassigned).toEqual(["event1_image1"]);
    });

    it("reads only the first lowercase <attachments> block, case-sensitively", () => {
      const parsed = parseAgentXml(
        "<observation><type>discovery</type><title>t</title>" +
          "<attachments><attachment>event1_image2</attachment></attachments>" +
          "<attachments><attachment>event1_image1</attachment></attachments></observation>",
      );
      expect(parsed.valid && parsed.observations[0].attachments).toEqual(["event1_image2"]);
    });

    it("strips <attachments> in the salvage path without counting it as schema drift", () => {
      const parsed = parseAgentXml(
        "<observation>Screenshot shows the login form\n<attachments><attachment>event1_image1</attachment></attachments></observation>",
      );
      expect(parsed.valid).toBe(true);
      if (!parsed.valid) return;
      expect(parsed.schemaDrift).toBeUndefined();
      expect(parsed.observations[0].title).toBe("Screenshot shows the login form");
      expect(parsed.observations[0].narrative).toBeNull();
      expect(parsed.observations[0].attachments).toEqual(["event1_image1"]);
    });

    it("bounds the parsed element count and text length", () => {
      const many = Array.from({ length: 40 }, () => `<attachment>${"x".repeat(500)}</attachment>`).join("");
      const parsed = parseAgentXml(
        `<observation><type>discovery</type><title>t</title><attachments>${many}</attachments></observation>`,
      );
      if (!parsed.valid) throw new Error("expected valid");
      expect(parsed.observations[0].attachments!.length).toBeLessThanOrEqual(16);
      expect(parsed.observations[0].attachments!.every((label) => label.length <= 128)).toBe(true);
    });

    it("observations without the element keep the existing parse shape", () => {
      const parsed = parseAgentXml("<observation><type>discovery</type><title>t</title></observation>");
      if (!parsed.valid) throw new Error("expected valid");
      expect("attachments" in parsed.observations[0]).toBe(false);
    });
  });

  describe("request content parts (request-two-images.json)", () => {
    it("rebuilds the fixture final user message from the turn string and images", () => {
      const finalMessage = twoImageRequest.body.messages.at(-1);
      const images = finalMessage.content
        .filter((part: { type: string }) => part.type === "image_url")
        .map((part: { image_url: { url: string } }, index: number) => ({
          requestLabel: twoImageRequest.request_labels[index].request_label,
          dataUrl: part.image_url.url,
        }));
      expect(imageTurnContent(finalMessage.content[0].text, images)).toEqual(finalMessage.content);
      expect(finalMessage.content[1].text).toBe(turnImageInstruction(["event1_image1", "event1_image2"]));
    });
  });

  describe("manifest-merge.json", () => {
    for (const mergeCase of manifestMerge.cases) {
      it(mergeCase.name, () => {
        if (mergeCase.expected_error) {
          let thrown: unknown;
          try {
            mergeMediaManifest(mergeCase.existing_metadata, mergeCase.new_refs);
          } catch (error) {
            thrown = error;
          }
          expect(thrown).toBeInstanceOf(MediaError);
          expect((thrown as MediaError).code).toBe(mergeCase.expected_error);
          return;
        }
        const merged = mergeMediaManifest(mergeCase.existing_metadata, mergeCase.new_refs);
        expect(merged.metadata).toEqual(mergeCase.expected_metadata);
        expect(merged.changed).toBe(mergeCase.manifest_changed);
        expect(merged.eventLevel.map((ref) => ref.id)).toEqual(mergeCase.expected_event_level ?? []);
      });
    }

    it("keeps overflow true once set, even when a later merge fits nothing new", () => {
      const existing = {
        cmem_media_v1: { version: 1, attachments: [], overflow: true },
      };
      const merged = mergeMediaManifest(existing, [
        {
          id: "11111111-1111-4111-8111-111111111111",
          label: "event1_image1",
          inspection: "inspected",
        },
      ]);
      expect(merged.manifest.overflow).toBe(true);
    });
  });
});

describe("ingress.test.ts", () => {
  // Phase 2 dispatch/ingest boundary. Shapes copy the L1 live-path fixtures in

  // tests/worker/observer-image-strip-live-path.test.ts; bounds come from the

  // frozen media contract. No converter or network is used here.

  const PNG_HEAD = "iVBORw0KGgo";

  const b64 = (chars: number) => PNG_HEAD + "A".repeat(chars - PNG_HEAD.length - 1) + "=";

  const SMALL = b64(4000);

  const SHAPES = {
    anthropic_base64: {
      content: [
        { type: "text", text: "viewport 1280x720" },
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: SMALL },
        },
      ],
    },
    claude_read_base64: {
      type: "image",
      file: { base64: SMALL, media_type: "image/png" },
    },
    mcp_base64: {
      content: [
        { type: "text", text: "Browser tab: 1" },
        { type: "image", data: SMALL, mimeType: "image/png" },
      ],
    },
    openai_data_url: {
      content: [
        {
          type: "image_url",
          image_url: { url: "data:image/png;base64," + SMALL },
        },
      ],
    },
  } as const;

  describe("recognized native shapes", () => {
    for (const [shape, response] of Object.entries(SHAPES)) {
      it(`${shape} becomes a typed capture candidate and leaves no bytes in the text`, () => {
        const scanned = scanMediaFields({ action: "screenshot" }, response, "capture");
        expect(scanned.candidates).toHaveLength(1);
        expect(scanned.candidates[0]).toMatchObject({
          shape,
          label: "event1_image1",
          mimeType: "image/png",
          encoded: SMALL,
        });
        const text = JSON.stringify(scanned.toolResponse);
        expect(text).not.toContain(PNG_HEAD);
        expect(text).not.toContain("data:image");
        expect(text).toContain("image data withheld from the observer");
        expect(scanned.failures).toEqual([]);
      });
    }

    it("JSON-encoded tool responses (Codex MCP) are scanned and stay a string", () => {
      const response = JSON.stringify(SHAPES.mcp_base64);
      const scanned = scanMediaFields({}, response, "capture");
      expect(scanned.candidates).toHaveLength(1);
      expect(typeof scanned.toolResponse).toBe("string");
      expect(scanned.toolResponse as string).toContain("Browser tab: 1");
      expect(scanned.toolResponse as string).not.toContain(PNG_HEAD);
    });

    it("a typed Read file locator is a candidate, but a bare path string never is", () => {
      const typed = scanMediaFields(
        { file_path: "/p/shot.png" },
        { type: "image", file: { path: "/p/shot.png" } },
        "capture",
      );
      expect(typed.candidates).toEqual([
        {
          shape: "trusted_tool_file",
          filePath: "/p/shot.png",
          pointer: "/tool_response",
          label: "event1_image1",
        },
      ]);
      const bare = scanMediaFields({ file_path: "/p/shot.png" }, "Saved screenshot to /p/shot.png", "capture");
      expect(bare.candidates).toEqual([]);
      const url = scanMediaFields(
        {},
        {
          type: "image",
          source: { type: "url", url: "https://example.test/x.png" },
        },
        "capture",
      );
      expect(url.candidates).toEqual([]);
    });

    it("unsupported formats and loose data URLs are elided with honest failure state", () => {
      const svg = scanMediaFields(
        {},
        {
          type: "image",
          source: { type: "base64", media_type: "image/svg+xml", data: SMALL },
        },
        "capture",
      );
      expect(svg.candidates).toEqual([]);
      expect(svg.failures[0]).toMatchObject({
        state: "rejected",
        code: "unsupported_format",
        inspection: "uninspected",
      });
      const loose = scanMediaFields({}, { meta: { screenshot: "data:image/jpeg;base64," + SMALL } }, "capture");
      expect(JSON.stringify(loose.toolResponse)).not.toContain(PNG_HEAD);
      expect(loose.failures[0]).toMatchObject({ code: "unsupported_source" });
    });

    it("disabled capture leaves bounded text and disabled state, never bytes", () => {
      const scanned = scanMediaFields({}, SHAPES.anthropic_base64, "disabled");
      expect(scanned.candidates).toEqual([]);
      expect(scanned.failures).toEqual([
        {
          version: 1,
          state: "disabled",
          code: "converter_disabled",
          inspection: "uninspected",
          label: "event1_image1",
        },
      ]);
      const text = JSON.stringify(scanned.toolResponse);
      expect(text).not.toContain(PNG_HEAD);
      expect(text).toContain("viewport 1280x720");
    });

    it("more than four images in one event rejects the excess", () => {
      const content = Array.from({ length: 6 }, () => ({
        type: "image",
        data: SMALL,
        mimeType: "image/png",
      }));
      const scanned = scanMediaFields({}, { content }, "capture");
      expect(scanned.candidates.map((c) => c.label)).toEqual([
        "event1_image1",
        "event1_image2",
        "event1_image3",
        "event1_image4",
      ]);
      expect(scanned.failures.map((f) => f.code)).toEqual(["source_too_large", "source_too_large"]);
    });

    it("an image-free payload keeps its identity and encoding", () => {
      const input = { command: "git status" };
      const response = { stdout: "clean" };
      const scanned = scanMediaFields(input, response, "capture");
      expect(scanned.toolInput).toBe(input);
      expect(scanned.toolResponse).toBe(response);
    });
  });

  describe("pre-dispatch inline bounds", () => {
    it("keeps accepted bytes for small events so the worker can convert them", () => {
      const body = {
        tool_name: "x",
        tool_input: {},
        tool_response: SHAPES.anthropic_base64,
      };
      const bounded = boundObservationDispatch(body);
      expect(JSON.stringify(bounded.tool_response)).toContain(SMALL);
    });

    it("sanitizes multi-image base64 above the aggregate inline bound before HTTP, keeping text and the 5mb cap", () => {
      const big = b64(1_500_000);
      const content = [
        { type: "text", text: "USEFUL CAPTION before images" },
        ...Array.from({ length: 5 }, () => ({
          type: "image",
          source: { type: "base64", media_type: "image/png", data: big },
        })),
        { type: "text", text: "USEFUL CAPTION after images" },
      ];
      const body = {
        contentSessionId: "s",
        tool_name: "mcp__browser__screenshot",
        tool_input: { action: "shots" },
        tool_response: { content },
      };
      expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(LOCAL_EVENT_MAX_BYTES);
      const bounded = boundObservationDispatch(body);
      const wire = JSON.stringify(bounded);
      expect(Buffer.byteLength(wire)).toBeLessThan(LOCAL_EVENT_MAX_BYTES);
      expect(wire).toContain("USEFUL CAPTION before images");
      expect(wire).toContain("USEFUL CAPTION after images");
      // Two 1.5M bodies fit the 4 MiB aggregate; the rest become descriptors.
      expect(wire.split(big).length - 1).toBe(2);
      expect(wire.match(/"code":"source_too_large"/g)?.length).toBe(3);
      expect(MEDIA_LIMITS.maxInlineEncodedBytes).toBe(4 * 1024 * 1024);
    });

    it("an event still oversized after image removal is clipped head/tail below the cap", () => {
      const wall = "HEAD-MARKER " + "x".repeat(6 * 1024 * 1024) + " TAIL-MARKER";
      const body = {
        tool_name: "Bash",
        tool_input: { command: "make" },
        tool_response: {
          stdout: wall,
          content: [{ type: "image", data: SMALL, mimeType: "image/png" }],
        },
      };
      const wire = JSON.stringify(boundObservationDispatch(body));
      expect(Buffer.byteLength(wire)).toBeLessThan(LOCAL_EVENT_MAX_BYTES);
      expect(wire).toContain("HEAD-MARKER");
      expect(wire).toContain("TAIL-MARKER");
      expect(wire).not.toContain(PNG_HEAD);
    });

    for (const stage of ["dispatch", "capture"] as const) {
      it(`a rejected middle image does not consume the remaining inline allowance (${stage})`, () => {
        const accepted = b64(1_000_000);
        const rejected = b64(MEDIA_LIMITS.maxInlineEncodedBytes - 1_000_000 + 4);
        const response = {
          content: [accepted, rejected, accepted].map((data) => ({
            type: "image",
            data,
            mimeType: "image/png",
          })),
        };
        const scanned = scanMediaFields({}, response, stage);
        expect(scanned.candidates.map((candidate) => candidate.label)).toEqual(["event1_image1", "event1_image3"]);
        expect(scanned.failures).toEqual([
          {
            version: 1,
            state: "rejected",
            code: "source_too_large",
            inspection: "uninspected",
            label: "event1_image2",
          },
        ]);
        expect(scanned.candidates.reduce((total, candidate) => total + candidate.encoded!.length, 0)).toBeLessThan(
          MEDIA_LIMITS.maxInlineEncodedBytes,
        );
      });
    }

    // The worker stores stripMemoryTags(JSON.stringify(field)); a clip that cuts
    // away one side of a <private> pair must not leave the text between exposed.
    const workerStoredText = (value: unknown) => stripMemoryTags(JSON.stringify(value));

    it("a clip whose elided middle holds the <private> opener never exposes the private text", () => {
      const stdout =
        "public head " +
        "x".repeat(1024 * 1024) +
        "<private>" +
        "y".repeat(5 * 1024 * 1024) +
        " SECRET-TAIL-TOKEN </private> public tail";
      const body = {
        tool_name: "Bash",
        tool_input: { command: "cat log" },
        tool_response: { stdout },
      };
      expect(workerStoredText(body.tool_response)).not.toContain("SECRET-TAIL-TOKEN");
      const bounded = boundObservationDispatch(body);
      expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThan(LOCAL_EVENT_MAX_BYTES);
      expect(workerStoredText(bounded.tool_response)).not.toContain("SECRET-TAIL-TOKEN");
      expect(workerStoredText(bounded.tool_response)).toContain("public head");
    });

    it("a clip that drops the closing tag of a <private> region spanning entries never exposes the private text", () => {
      const filler = "z".repeat(30 * 1024);
      const lines = Array.from({ length: 200 }, () => filler);
      lines[0] = "public first line";
      lines[1] = "<private>SECRET-ARRAY-TOKEN";
      lines[199] = "end of secret</private>";
      const body = {
        tool_name: "Bash",
        tool_input: { command: "cat lines" },
        tool_response: { lines },
      };
      expect(workerStoredText(body.tool_response)).not.toContain("SECRET-ARRAY-TOKEN");
      const bounded = boundObservationDispatch(body);
      expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThan(LOCAL_EVENT_MAX_BYTES);
      expect(workerStoredText(bounded.tool_response)).not.toContain("SECRET-ARRAY-TOKEN");
      expect(workerStoredText(bounded.tool_response)).toContain("public first line");
    });

    it("request log summaries carry no image body", () => {
      const summary = summarizeRequestBody("POST", "/api/sessions/observations", {
        tool_name: "Read",
        tool_input: {
          file_path: "/a.png",
          image: {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: SMALL },
          },
        },
      });
      expect(summary).not.toContain(PNG_HEAD);
    });
  });

  // Structure copied from a real Claude Code Read image result (bytes generated

  // here, never copied): Claude Code names the MIME `file.type`, not

  // `file.media_type`, and carries originalSize/dimensions beside the bytes.

  const realReadImageResult = (base64: string, declaredType: string | null = "image/png") => ({
    type: "image",
    file: {
      base64,
      ...(declaredType === null ? {} : { type: declaredType }),
      originalSize: 90376,
      dimensions: {
        originalWidth: 1440,
        originalHeight: 900,
        displayWidth: 1440,
        displayHeight: 900,
      },
    },
  });

  describe("walk bounds never rewrite image-free payloads", () => {
    const globWithFiveThousandFilenames = {
      filenames: Array.from({ length: 5000 }, (_, index) => `/repo/src/generated/file-${index}.ts`),
      durationMs: 12,
      numFiles: 5000,
      truncated: false,
    };
    const buildNestedObject = (levels: number): unknown => {
      let nested: unknown = { leaf: "deepest value", count: 1 };
      for (let level = 0; level < levels; level++) nested = { level, child: nested };
      return nested;
    };

    for (const [name, toolResponse] of [
      ["a Glob result with 5000 filenames", globWithFiveThousandFilenames],
      ["a 25-level nested object", buildNestedObject(25)],
      [
        "a 25-level nested object encoded as JSON text that mentions image_url",
        JSON.stringify({ note: "image_url", nested: buildNestedObject(25) }),
      ],
    ] as const) {
      it(`${name} passes through dispatch and capture byte-identical`, () => {
        const body = {
          contentSessionId: "s",
          tool_name: "Glob",
          tool_input: { pattern: "**/*.ts", nested: buildNestedObject(25) },
          tool_response: toolResponse,
        };
        expect(JSON.stringify(boundObservationDispatch(body))).toBe(JSON.stringify(body));
        for (const stage of ["dispatch", "capture", "disabled"] as const) {
          const scanned = scanMediaFields(body.tool_input, toolResponse, stage);
          expect(JSON.stringify(scanned.toolInput)).toBe(JSON.stringify(body.tool_input));
          expect(JSON.stringify(scanned.toolResponse)).toBe(JSON.stringify(toolResponse));
          expect(JSON.stringify(scanned)).not.toContain("invalid_manifest");
          expect(scanned.failures).toEqual([]);
        }
      });
    }

    it("reports reaching the walk limit as a flag, not as a media failure", () => {
      const scanned = scanMediaFields({}, globWithFiveThousandFilenames, "capture");
      expect(scanned.walkLimitReached).toBe(true);
      expect(scanMediaFields({}, { stdout: "small" }, "capture").walkLimitReached).toBe(false);
    });

    it("an image inside the bound is still recognized when a huge list follows it", () => {
      const scanned = scanMediaFields({}, { image: SHAPES.mcp_base64, ...globWithFiveThousandFilenames }, "capture");
      expect(scanned.candidates).toHaveLength(1);
      expect(JSON.stringify(scanned.toolResponse)).not.toContain(PNG_HEAD);
      expect(JSON.stringify(scanned.toolResponse)).toContain("file-4999.ts");
    });
  });

  describe("real Claude Code Read image results", () => {
    it("file.type names the MIME, so the image is a capture candidate rather than unsupported_format", () => {
      const scanned = scanMediaFields({ file_path: "/p/shot.png" }, realReadImageResult(SMALL), "capture");
      expect(scanned.failures).toEqual([]);
      expect(scanned.candidates).toEqual([
        {
          shape: "claude_read_base64",
          encoded: SMALL,
          mimeType: "image/png",
          pointer: "/tool_response",
          label: "event1_image1",
        },
      ]);
    });

    it("file.media_type is still accepted", () => {
      const scanned = scanMediaFields({}, SHAPES.claude_read_base64, "capture");
      expect(scanned.candidates[0]).toMatchObject({
        shape: "claude_read_base64",
        mimeType: "image/png",
      });
    });

    it("a Read image with no declared MIME is left to the worker magic-byte check", () => {
      const scanned = scanMediaFields({}, realReadImageResult(SMALL, null), "capture");
      expect(scanned.failures).toEqual([]);
      expect(scanned.candidates[0]).toMatchObject({
        shape: "claude_read_base64",
        encoded: SMALL,
      });
      expect(scanned.candidates[0].mimeType).toBeUndefined();
    });

    it("a declared unsupported Read MIME is still rejected early", () => {
      const scanned = scanMediaFields({}, realReadImageResult(SMALL, "image/gif"), "capture");
      expect(scanned.candidates).toEqual([]);
      expect(scanned.failures[0]).toMatchObject({ code: "unsupported_format" });
    });

    it("dispatch keeps the real Read bytes so the worker can convert them", () => {
      const body = {
        tool_name: "Read",
        tool_input: { file_path: "/p/shot.png" },
        tool_response: realReadImageResult(SMALL),
      };
      expect(JSON.stringify(boundObservationDispatch(body))).toBe(JSON.stringify(body));
    });

    it("elision replaces only the byte field and keeps originalSize, dimensions and type", () => {
      const scanned = scanMediaFields({}, realReadImageResult(SMALL), "disabled");
      const file = (scanned.toolResponse as { file: Record<string, unknown> }).file;
      expect(file.base64).toBeUndefined();
      expect(file).toMatchObject({
        elided: "image data withheld from the observer",
        bytes: SMALL.length,
        type: "image/png",
        originalSize: 90376,
        dimensions: {
          originalWidth: 1440,
          originalHeight: 900,
          displayWidth: 1440,
          displayHeight: 900,
        },
      });
      expect(JSON.stringify(scanned.toolResponse)).not.toContain(PNG_HEAD);
    });
  });
});

describe("source-budget.test.ts", () => {
  it("callers that do not fit wait first come first served, and each release admits the next", async () => {
    const budget = createSourceByteBudget(100);
    const releaseFirst = await budget.reserve(70);
    const order: string[] = [];
    const second = budget.reserve(50).then((release) => {
      order.push("second");
      return release;
    });
    const third = budget.reserve(10).then((release) => {
      order.push("third");
      return release;
    });
    await Bun.sleep(5);
    // The 10-byte caller fits but does not overtake the 50-byte caller ahead of it.
    expect(order).toEqual([]);
    expect(budget.waitingCount).toBe(2);
    releaseFirst();
    const [releaseSecond, releaseThird] = await Promise.all([second, third]);
    expect(order).toEqual(["second", "third"]);
    expect(budget.heldBytes).toBe(60);
    releaseSecond();
    releaseSecond(); // a second call is a no-op
    releaseThird();
    expect(budget.heldBytes).toBe(0);
  });

  it("a reservation larger than the whole budget fails source_too_large instead of waiting forever", async () => {
    const budget = createSourceByteBudget(100);
    await expect(budget.reserve(101)).rejects.toBeInstanceOf(MediaError);
    expect(budget.waitingCount).toBe(0);
  });
});

describe("store-cleanup-backlog.test.ts", () => {
  const SCRATCH = join(import.meta.dir, "../../.scratch");

  const TARGET = "ffffffff-ffff-4fff-8fff-ffffffffffff";

  let directory: string;

  let db: Database;

  let sessions: SessionStore;

  let store: MediaStore;

  beforeEach(() => {
    mkdirSync(SCRATCH, { recursive: true });
    directory = realpathSync(mkdtempSync(join(SCRATCH, "media-cleanup-backlog-")));
    db = new Database(":memory:");
    sessions = new SessionStore(db);
    store = new MediaStore(db, directory);
    mkdirSync(join(store.root, ".tmp"), { recursive: true });
  });

  afterEach(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });

  // The durable state left by a process that died after staging a variant but

  // before publishing its directory and committing the ready state.

  function recordInterruptedCapture(id: string, sessionDbId: number, leaseUntil: number): void {
    const provenance: MediaProvenance = {
      version: 1,
      attachment_id: id,
      platform: "claude-code",
      event_identity: {
        kind: "platform_event",
        id: id.replaceAll("-", "").padEnd(64, "0"),
      },
      source_shape: "anthropic_base64",
      source_pointer: "/content/0",
      source_index: 0,
      source_sha256: "a".repeat(64),
      recipe: "screenshot-v1",
    };
    const event = mediaEventKey(provenance.platform, provenance.event_identity);
    db.prepare(
      `INSERT INTO media_events(event_key,session_db_id,platform,event_identity,created_at)
    VALUES(?,?,?,?,1)`,
    ).run(event, sessionDbId, provenance.platform, JSON.stringify(provenance.event_identity));
    db.prepare(
      `INSERT INTO media_attachments(id,replay_key,provenance,recipe,state,lease_until,created_at)
    VALUES(?,?,?,'screenshot-v1','converting',?,1)`,
    ).run(id, mediaReplayKey(provenance), JSON.stringify(provenance), leaseUntil);
    db.prepare(`INSERT INTO media_event_refs(event_key,attachment_id,label) VALUES(?,?,'event1_image1')`).run(
      event,
      id,
    );
  }

  function stage(id: string, attempt: number): void {
    const target = join(store.root, ".tmp", id + "-" + attempt.toString().padStart(4, "0"));
    mkdirSync(target);
    writeFileSync(join(target, "viewer.webp"), "interrupted image bytes");
  }

  function stages(id: string): string[] {
    return readdirSync(join(store.root, ".tmp")).filter((name) => name.startsWith(id + "-"));
  }

  describe("durable cleanup with a populated staging directory", () => {
    for (const reason of ["expired conversion", "deleted session"] as const) {
      it(`removes files beyond the first 128 directory entries after ${reason}`, () => {
        const background = sessions.createSDKSession("background", "project", "");
        const targetSession = sessions.createSDKSession("target", "project", "");
        const ids = Array.from(
          { length: 129 },
          (_, i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`,
        );
        for (const id of ids) stage(id, 0);
        const entries = readdirSync(join(store.root, ".tmp"));
        // Filesystems need not enumerate alphabetically. Pick the last actual
        // entry so the regression does not depend on directory ordering.
        const target = entries[128].slice(0, 36);
        for (const id of ids) {
          recordInterruptedCapture(
            id,
            id === target ? targetSession : background,
            id === target && reason === "expired conversion" ? 1 : Number.MAX_SAFE_INTEGER,
          );
        }
        if (reason === "deleted session") db.prepare("DELETE FROM sdk_sessions WHERE id=?").run(targetSession);

        store.reconcile(2);

        expect(stages(target)).toEqual([]);
        expect(readdirSync(join(store.root, ".tmp"))).toHaveLength(128);
        expect(db.prepare("SELECT 1 FROM media_cleanup_jobs WHERE attachment_id=?").get(target)).toBeNull();
        expect(db.prepare(`SELECT COUNT(*) AS count FROM media_attachments WHERE state='converting'`).get()).toEqual({
          count: 128,
        });
      });
    }

    it("keeps a cleanup receipt until all of one attachment's staging files have been removed", () => {
      const session = sessions.createSDKSession("multiple-interruptions", "project", "");
      recordInterruptedCapture(TARGET, session, 1);
      for (let i = 0; i < 130; i++) stage(TARGET, i);

      store.reconcile(2);

      expect(stages(TARGET)).toHaveLength(2);
      expect(
        db.prepare("SELECT attempts,last_error FROM media_cleanup_jobs WHERE attachment_id=?").get(TARGET),
      ).toEqual({
        attempts: 0,
        last_error: null,
      });

      store.reconcile(3);

      expect(stages(TARGET)).toEqual([]);
      expect(db.prepare("SELECT 1 FROM media_cleanup_jobs WHERE attachment_id=?").get(TARGET)).toBeNull();
    });
  });
});

describe("store-conversion-lease.test.ts", () => {
  const SCRATCH = join(import.meta.dir, "../../.scratch");

  let dir: string;

  let db: Database;

  beforeEach(() => {
    mkdirSync(SCRATCH, { recursive: true });
    dir = realpathSync(mkdtempSync(join(SCRATCH, "media-lease-")));
    db = new Database(":memory:");
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reconcile leaves a live conversion alone for its whole admission wait and deadline", async () => {
    const sessions = new SessionStore(db);
    const sessionDbId = sessions.createSDKSession("lease-session", "project", "");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = new MediaStore(db, join(dir, "data"), async (...args: Parameters<typeof convertMedia>) => {
      await held;
      return convertMedia(...args);
    });
    const bytes = solidPng(64, 32, { r: 9, g: 80, b: 200, alpha: 255 }, 4);
    const startedAt = Date.now();
    const capture = store.capture({
      sessionDbId,
      label: "event1_image1",
      bytes,
      mimeType: "image/png",
      provenance: {
        version: 1,
        platform: "claude-code",
        event_identity: { kind: "platform_event", id: "a".repeat(64) },
        source_shape: "anthropic_base64",
        source_pointer: "/content/0",
        source_index: 0,
        source_sha256: createHash("sha256").update(bytes).digest("hex"),
        recipe: "screenshot-v1",
      },
    });
    await Bun.sleep(20);
    const state = () =>
      (
        db.prepare(`SELECT state FROM media_attachments`).get() as {
          state: string;
        }
      ).state;
    expect(state()).toBe("converting");
    // A capture may wait for the slot and then run to its deadline; reconcile
    // must not fail it in that time (it did at 30 s before the local bounds).
    const liveFor = LOCAL_ADMISSION_WAIT_MS + LOCAL_CONVERSION_DEADLINE_MS + 2 * SQLITE_BUSY_TIMEOUT_MS;
    store.reconcile(startedAt + liveFor - 1_000);
    expect(state()).toBe("converting");
    release();
    const ref = await capture;
    expect(store.getMetadata(ref.id).state).toBe("ready");
  });
});
