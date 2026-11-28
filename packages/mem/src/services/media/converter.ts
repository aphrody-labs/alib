import { createHash } from "node:crypto";
import { MEDIA_LIMITS, MEDIA_RECIPES, MediaError, type MediaRecipe } from "../../shared/media-contract.js";

/**
 * Builds one Bun.Image pipeline over the source bytes. The converter makes a
 * fresh pipeline per step, since Bun.Image chainables overwrite each other.
 * https://bun.sh/docs/runtime/image
 */
export type ImageFactory = (input: Uint8Array, options: Bun.Image.ConstructorOptions) => Bun.Image;
interface WebpOptions {
  quality: number;
}
export interface MediaVariant {
  bytes: Buffer;
  sha256: string;
  width: number;
  height: number;
  byteLength: number;
  mimeType: "image/webp";
}
export interface ConvertedMedia {
  viewer: MediaVariant;
  llm: MediaVariant;
  source: {
    sha256: string;
    width: number;
    height: number;
    byteLength: number;
    mimeType: string;
  };
  recipe: MediaRecipe;
  encoderVersion: string;
  conversionMs: number;
}

function sourceMime(bytes: Buffer): string {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return "image/png";
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP")
    return "image/webp";
  throw new MediaError("unsupported_format");
}

// A decoder can expose the first frame of APNG as a still PNG. Reject its
// animation control chunk before decoding rather than silently retaining it.
// Bun.Image skips PNG CRCs, so damaged chunks are refused here.
function assertStillPng(bytes: Buffer): void {
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    if (length > bytes.length - offset - 12) throw new MediaError("invalid_image");
    if (bytes.readUInt32BE(offset + 8 + length) !== Bun.hash.crc32(bytes.subarray(offset + 4, offset + 8 + length)))
      throw new MediaError("invalid_image");
    if (bytes.toString("ascii", offset + 4, offset + 8) === "acTL") throw new MediaError("animated_image");
    offset += length + 12;
  }
}

// Animated WebP sets the VP8X animation flag and carries ANIM/ANMF chunks
// (RFC 9649, section 2.7). Reject it instead of keeping one frame.
function assertStillWebp(bytes: Buffer): void {
  const end = Math.min(bytes.length, 8 + bytes.readUInt32LE(4));
  for (let offset = 12; offset + 8 <= end;) {
    const fourCC = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (size > end - offset - 8) throw new MediaError("invalid_image");
    if (fourCC === "ANIM" || fourCC === "ANMF") throw new MediaError("animated_image");
    if (fourCC === "VP8X" && size >= 1 && (bytes[offset + 8]! & 0x02) !== 0) throw new MediaError("animated_image");
    offset += 8 + size + (size & 1);
  }
}

// Bun.Image decodes a truncated JPEG with grey blocks where data is missing.
// Refuse a JPEG whose segments and scans do not reach an EOI marker.
function assertCompleteJpeg(bytes: Buffer): void {
  for (let offset = 2; offset + 2 <= bytes.length;) {
    if (bytes[offset] !== 0xff) throw new MediaError("invalid_image");
    const marker = bytes[offset + 1]!;
    if (marker === 0xd9) return;
    if (marker === 0xff) {
      offset++;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (offset + 4 > bytes.length) break;
    offset += 2 + bytes.readUInt16BE(offset + 2);
    if (marker !== 0xda) continue;
    // Entropy-coded data runs to the next marker other than a stuffed 0x00 or a restart.
    while (offset + 1 < bytes.length) {
      const next = bytes[offset + 1]!;
      if (bytes[offset] === 0xff && next !== 0 && (next < 0xd0 || next > 0xd7)) break;
      offset++;
    }
  }
  throw new MediaError("invalid_image");
}

/**
 * Every stored copy is lossy WebP; nothing is encoded lossless or near-lossless
 * (owner, 2026-11-05/06: "screenshots never need to be multiple megabytes" and
 * "never lossless"). docs/media-contract-v1.md, "Recipes", has the evidence.
 *
 * screenshot-v1, both copies: quality 80. Measured on 2026-11-06 with the 29
 * real screenshots of .agent-jobs/files.txt (sharp 0.35.5, one libvips thread,
 * the encoder before Bun.Image):
 * - Canonical at full size: median 80 KiB, largest 406 KiB (2880x6716); it was
 *   median 170 KiB, largest 2031 KiB as lossless. CPU per encode: median
 *   0.20 s, largest 0.85 s (lossless: 0.76 s and 5.29 s).
 * - Derivative (1536 px): median 54 KiB, largest 121 KiB (near-lossless 90:
 *   153 KiB and 872 KiB, 3 of 29 over the 256 KiB ceiling).
 * - Text stays readable at 1:1 in both copies, checked by eye on dark UI, a
 *   light terminal and colored monospace text. Quality 90 costs 1.4 times the
 *   bytes (canonical median 113 KiB) for no readable difference.
 * Quality 80 was already the v1 derivative retry, so no screenshot copy gets a
 * setting the contract had not used before.
 */
const SCREENSHOT_WEBP: WebpOptions = { quality: 80 };
/** photo-v1, both copies: quality 90, unchanged from v1 (it was already lossy). */
const PHOTO_WEBP: WebpOptions = { quality: 90 };

/**
 * Local capture keeps every image the decoder can safely read: an image over a
 * canonical bound is fitted into it instead of rejected
 * (docs/media-contract-v1.md, "Where the size bounds apply"). The canonical is
 * the copy uploaded to Pro, so fitting it locally is what makes the upload fit
 * Pro's bounds (8192 a side, 24 MP, MEDIA_LIMITS.maxEncodedCanonicalBytes).
 *
 * Still over its byte ceiling: shrink the longest edge so the pixel count
 * scales by the byte overshoot, aiming 10% under the ceiling so one round
 * usually lands (WebP size grows about with pixel count). Rounds repeat until
 * it fits; every round shrinks the image, and the conversion deadline bounds
 * them.
 */
const SHRINK_TARGET_SHARE_OF_CEILING = 0.9;
/**
 * Decoder input bound for local capture: Bun.Image's default maxPixels
 * (16383 x 16383, also WebP's largest side and sharp's limitInputPixels), its
 * decompression-bomb guard, checked from the header before any pixel buffer.
 * Measured 2026-11-05 with sharp: fitting a 16383x16383 PNG took 0.9 s and
 * peaked at 512 MiB of memory; a 2800x23880 full-page screenshot (66.9 MP)
 * took 4.5 s and 324 MiB. One conversion runs at a time.
 */
export const LOCAL_MAX_INPUT_PIXELS = 16383 * 16383;
/**
 * File source bound for local capture (abuse protection on worker memory; the
 * file is read whole). Measured 2026-11-05: screenshot PNGs take about 0.32
 * bytes per pixel (the 66.9 MP full-page screenshot was 20.4 MiB), so a
 * screenshot at LOCAL_MAX_INPUT_PIXELS is about 82 MiB. Inline images stay
 * bounded by the 5 MB event JSON cap (MEDIA_LIMITS.maxInlineEncodedBytes).
 */
export const LOCAL_MAX_SOURCE_BYTES = 96 * 1024 * 1024;

async function loadDecoder(): Promise<ImageFactory> {
  if (typeof Bun === "undefined" || typeof Bun.Image !== "function") throw new MediaError("decoder_unavailable");
  return (input, options) => new Bun.Image(input, options);
}

/**
 * Local worker capture bounds (docs/media-contract-v1.md, "Where the
 * conversion bounds apply"). This converter runs only in the local worker,
 * off the hook path: the PostToolUse hook writes a spool file and returns, and
 * the worker converts while it drains the spool. Pro's upload route keeps the
 * 5 s deadline and fail-at-once admission in MEDIA_LIMITS, which are about its
 * shared instances and its route's 59 s budget.
 *
 * Deadline, 20 s. Measured on 2026-11-05 with sharp and 27 real screenshots on
 * a 10-core Mac (the contract section has the runs): a conversion runs on
 * about one core (wall time matched CPU time at load 18 to 30), typical Retina
 * screenshots need 2.1 to 4.3 s, and the slowest accepted one (2880x6716)
 * needs 5.8 s, which already fails a 5 s deadline with spare cores. Under
 * load average 30 to 50, 11 of the 27 needed over 5 s and the slowest needed
 * 16.4 s. 20 s covers all 27 at that load.
 */
export const LOCAL_CONVERSION_DEADLINE_MS = 20_000;
/**
 * Admission wait, 20 s: one conversion runs at a time, and a second caller
 * waits its turn instead of failing at once. The callers that convert are the
 * hook-spool drain and the in-process transcript watcher; each converts one
 * image at a time, so a waiter normally waits behind at most one conversion,
 * which the deadline bounds at 20 s. A caller still waiting after that fails
 * `conversion_busy`, which is logged and kept on the observation's descriptor.
 */
export const LOCAL_ADMISSION_WAIT_MS = 20_000;

/**
 * One conversion at a time keeps native memory and CPU bounded; a caller
 * waits for the slot for at most admissionWaitMs (0 fails busy at once).
 * The application deadline starts once a caller holds the slot, before the
 * decoder loads. Bun.Image runs each step off the JavaScript thread and has
 * no timeout of its own, so the deadline timer rejects the caller, and the
 * deadline is checked again between steps. A timed-out conversion keeps the
 * slot until its native step settles.
 * The lower deadline/wait/load seams let tests prove this without accepting
 * larger limits or triggering a paid request.
 */
export function createMediaConverter(
  options: {
    deadlineMs?: number;
    admissionWaitMs?: number;
    loadDecoder?: () => Promise<ImageFactory>;
  } = {},
) {
  const deadlineMs = options.deadlineMs ?? LOCAL_CONVERSION_DEADLINE_MS;
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0 || deadlineMs > LOCAL_CONVERSION_DEADLINE_MS) {
    throw new MediaError("invalid_manifest");
  }
  const admissionWaitMs = options.admissionWaitMs ?? LOCAL_ADMISSION_WAIT_MS;
  if (!Number.isFinite(admissionWaitMs) || admissionWaitMs < 0 || admissionWaitMs > LOCAL_ADMISSION_WAIT_MS) {
    throw new MediaError("invalid_manifest");
  }
  let active = 0;
  const waiting: Array<() => void> = [];
  const admit = async (): Promise<void> => {
    if (active < MEDIA_LIMITS.maxConcurrentConversions) {
      active++;
      return;
    }
    if (admissionWaitMs === 0) throw new MediaError("conversion_busy");
    await new Promise<void>((resolve, reject) => {
      const turn = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(turn), 1);
        reject(new MediaError("conversion_busy"));
      }, admissionWaitMs);
      waiting.push(turn);
    });
  };
  // First come, first served: the slot passes straight to the oldest waiter.
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };
  return async function convertMedia(
    source: Uint8Array,
    claimedMime: string,
    recipe: MediaRecipe = "screenshot-v1",
  ): Promise<ConvertedMedia> {
    if (source.byteLength === 0) throw new MediaError("invalid_image");
    if (source.byteLength > LOCAL_MAX_SOURCE_BYTES) throw new MediaError("source_too_large");
    if (!MEDIA_RECIPES.includes(recipe)) throw new MediaError("invalid_manifest");
    await admit();
    const started = performance.now();
    let expired = false;
    let timer: ReturnType<typeof setTimeout>;
    const checkDeadline = () => {
      if (expired || performance.now() - started >= deadlineMs) throw new MediaError("conversion_timeout");
    };
    const work = (async (): Promise<ConvertedMedia> => {
      try {
        // A private copy: Bun.Image borrows its input while a step runs.
        const bytes = Buffer.from(source);
        const mimeType = sourceMime(bytes);
        if (claimedMime !== mimeType) throw new MediaError("mime_mismatch");
        if (mimeType === "image/png") assertStillPng(bytes);
        if (mimeType === "image/webp") assertStillWebp(bytes);
        if (mimeType === "image/jpeg") assertCompleteJpeg(bytes);
        const image = await (options.loadDecoder ?? loadDecoder)();
        checkDeadline();
        // Header dimensions as stored, before EXIF orientation, and never
        // unlimited input.
        const metadata = await image(bytes, { maxPixels: LOCAL_MAX_INPUT_PIXELS, autoOrient: false }).metadata();
        checkDeadline();
        if (!["png", "jpeg", "webp"].includes(metadata.format)) throw new MediaError("unsupported_format");
        const { width, height } = metadata;
        if (!width || !height) throw new MediaError("invalid_image");
        if (width * height > LOCAL_MAX_INPUT_PIXELS) throw new MediaError("pixel_limit");
        const sourceLongestEdge = Math.max(width, height);
        // Longest edge that fits the canonical dimension and pixel bounds.
        const canonicalLongestEdge = Math.min(
          sourceLongestEdge,
          Math.floor(
            sourceLongestEdge *
              Math.min(
                MEDIA_LIMITS.maxDimension / sourceLongestEdge,
                Math.sqrt(MEDIA_LIMITS.maxPixels / (width * height)),
              ),
          ),
        );
        const encode = async (longestEdge: number, webpOptions: WebpOptions): Promise<MediaVariant> => {
          checkDeadline();
          // autoOrient applies EXIF orientation; WebP output carries no
          // EXIF/XMP. Bun.Image keeps the source ICC profile so colors hold.
          let pipeline = image(bytes, { maxPixels: LOCAL_MAX_INPUT_PIXELS, autoOrient: true });
          if (longestEdge < sourceLongestEdge) {
            // Full-frame fit, with no upscaling or semantic cropping.
            pipeline = pipeline.resize(longestEdge, longestEdge, { fit: "inside", withoutEnlargement: true });
          }
          const data = await pipeline.webp(webpOptions).buffer();
          checkDeadline();
          return {
            bytes: data,
            sha256: createHash("sha256").update(data).digest("hex"),
            width: pipeline.width,
            height: pipeline.height,
            byteLength: data.length,
            mimeType: "image/webp",
          };
        };
        const shrinkUntilFits = async (
          variant: MediaVariant,
          ceiling: number,
          webpOptions: WebpOptions,
        ): Promise<MediaVariant> => {
          while (variant.byteLength > ceiling) {
            const longestEdge = Math.max(variant.width, variant.height);
            const next = Math.min(
              longestEdge - 1,
              Math.floor(longestEdge * Math.sqrt((ceiling * SHRINK_TARGET_SHARE_OF_CEILING) / variant.byteLength)),
            );
            if (next < 1)
              throw new MediaError(
                ceiling === MEDIA_LIMITS.maxEncodedCanonicalBytes ? "canonical_too_large" : "derivative_too_large",
              );
            variant = await encode(next, webpOptions);
          }
          return variant;
        };
        const webp = recipe === "screenshot-v1" ? SCREENSHOT_WEBP : PHOTO_WEBP;
        const viewer = await shrinkUntilFits(
          await encode(canonicalLongestEdge, webp),
          MEDIA_LIMITS.maxEncodedCanonicalBytes,
          webp,
        );
        const derivativeLongestEdge = Math.min(sourceLongestEdge, MEDIA_LIMITS.maxDerivativeDimension);
        const llm = await shrinkUntilFits(
          await encode(derivativeLongestEdge, webp),
          MEDIA_LIMITS.maxDerivativeBytes,
          webp,
        );
        return {
          viewer,
          llm,
          source: {
            sha256: createHash("sha256").update(bytes).digest("hex"),
            width,
            height,
            byteLength: bytes.length,
            mimeType,
          },
          recipe,
          encoderVersion: `bun-image-${Bun.version}`,
          conversionMs: performance.now() - started,
        };
      } catch (error) {
        if (error instanceof MediaError) throw error;
        // Decoder errors can contain backend details. Keep stable safe codes.
        // https://bun.sh/docs/runtime/image (Bun.Image.ErrorCode)
        if ((error as { code?: unknown } | null)?.code === "ERR_IMAGE_TOO_MANY_PIXELS")
          throw new MediaError("pixel_limit");
        throw new MediaError("invalid_image");
      }
    })().finally(release);
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new MediaError("conversion_timeout"));
      }, deadlineMs);
    });
    try {
      return await Promise.race([work, deadline]);
    } finally {
      clearTimeout(timer!);
    }
  };
}

// The converter is plain Bun: no native module loads at startup or on the
// first captured image.
export const convertMedia = createMediaConverter();
