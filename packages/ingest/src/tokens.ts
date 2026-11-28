// o200k_base token counting (what gitingest's tiktoken call computes), pure TypeScript.
// The BPE ranks are downloaded once and cached in tiktoken's own cache location, so a
// cache written by Python tiktoken is reused and vice versa.

import { mkdir, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const RANKS_URL = "https://openaipublic.blob.core.windows.net/encodings/o200k_base.tiktoken";
export const RANKS_SHA256 = "446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d";

// tiktoken's o200k_base pat_str. JS has no inline `(?i:...)`, so the contractions are spelled
// out (Unicode simple case folding adds U+017F for "s"); `\s` is Unicode White_Space as in Rust.
const WS = String.raw`\p{White_Space}`;
const CONTRACTION = String.raw`(?:'[sSſ]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])?`;
const PIECE = new RegExp(
  [
    String.raw`[^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]*[\p{Ll}\p{Lm}\p{Lo}\p{M}]+${CONTRACTION}`,
    String.raw`[^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]+[\p{Ll}\p{Lm}\p{Lo}\p{M}]*${CONTRACTION}`,
    String.raw`\p{N}{1,3}`,
    String.raw` ?[^${WS}\p{L}\p{N}]+[\r\n/]*`,
    String.raw`[${WS}]*[\r\n]+`,
    String.raw`[${WS}]+(?![^${WS}])`,
    String.raw`[${WS}]+`,
  ].join("|"),
  "gu",
);

function cachePath(): string | null {
  const env = Bun.env;
  const dir = env.TIKTOKEN_CACHE_DIR ?? env.DATA_GYM_CACHE_DIR ?? join(tmpdir(), "data-gym-cache");
  if (dir === "") return null;
  return join(dir, new Bun.CryptoHasher("sha1").update(RANKS_URL).digest("hex"));
}

const sha256 = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

async function loadRankBytes(): Promise<Uint8Array> {
  const path = cachePath();
  if (path) {
    const f = Bun.file(path);
    if (await f.exists()) {
      const b = await f.bytes();
      if (sha256(b) === RANKS_SHA256) return b;
    }
  }
  const res = await fetch(RANKS_URL);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${RANKS_URL}`);
  const b = new Uint8Array(await res.arrayBuffer());
  if (sha256(b) !== RANKS_SHA256) throw new Error("o200k_base ranks hash mismatch");
  if (path) {
    try {
      await mkdir(join(path, ".."), { recursive: true });
      const tmp = `${path}.${crypto.randomUUID()}.tmp`;
      await Bun.write(tmp, b);
      await rename(tmp, path);
    } catch {}
  }
  return b;
}

let ranksPromise: Promise<Map<string, number>> | undefined;

/** token bytes (as a latin1 string) → rank */
function loadRanks(): Promise<Map<string, number>> {
  ranksPromise ??= loadRankBytes().then((bytes) => {
    const ranks = new Map<string, number>();
    const text = new TextDecoder().decode(bytes);
    for (const line of text.split("\n")) {
      const sp = line.indexOf(" ");
      if (sp <= 0) continue;
      ranks.set(Buffer.from(line.slice(0, sp), "base64").toString("latin1"), Number(line.slice(sp + 1)));
    }
    return ranks;
  });
  ranksPromise.catch(() => (ranksPromise = undefined));
  return ranksPromise;
}

const ASCII = /^[\x00-\x7f]*$/;
const encoder = new TextEncoder();

/** tiktoken `_byte_pair_merge`, returning only the number of resulting tokens. */
function bpeCount(piece: string, ranks: Map<string, number>): number {
  const n = piece.length;
  const parts: number[] = [];
  for (let i = 0; i <= n; i++) parts.push(i);
  const rankAt = (i: number) =>
    i + 2 < parts.length ? (ranks.get(piece.slice(parts[i], parts[i + 2])) ?? Infinity) : Infinity;
  const pairRanks: number[] = [];
  for (let i = 0; i < parts.length - 1; i++) pairRanks.push(rankAt(i));
  while (parts.length > 2) {
    let min = Infinity;
    let at = -1;
    for (let i = 0; i < pairRanks.length - 1; i++) {
      if (pairRanks[i]! < min) {
        min = pairRanks[i]!;
        at = i;
      }
    }
    if (at < 0) break;
    parts.splice(at + 1, 1);
    pairRanks.splice(at + 1, 1);
    pairRanks[at] = rankAt(at);
    if (at > 0) pairRanks[at - 1] = rankAt(at - 1);
  }
  return parts.length - 1;
}

/** Count o200k_base tokens of `text` (special tokens are encoded as plain text, like `disallowed_special=()`). */
export async function countTokens(text: string): Promise<number> {
  const ranks = await loadRanks();
  const memo = new Map<string, number>();
  let total = 0;
  for (const m of text.matchAll(PIECE)) {
    const s = m[0];
    let c = memo.get(s);
    if (c === undefined) {
      const bytes = ASCII.test(s) ? s : Buffer.from(encoder.encode(s)).toString("latin1");
      c = ranks.has(bytes) ? 1 : bpeCount(bytes, ranks);
      if (memo.size < 1 << 16) memo.set(s, c);
    }
    total += c;
  }
  return total;
}

/** gitingest `_format_token_count`: "1.2M", "3.4k" or the plain count; Python `:.1f` rounding. */
export function formatTokenCount(total: number): string {
  for (const [threshold, suffix] of [
    [1_000_000, "M"],
    [1_000, "k"],
  ] as const) {
    if (total >= threshold) return `${toFixed1(total / threshold)}${suffix}`;
  }
  return String(total);
}

/** `format(x, ".1f")`: exact-value rounding with ties to even (JS toFixed rounds exact ties up). */
function toFixed1(x: number): string {
  const q = x * 4;
  if (Number.isInteger(q) && q % 2 === 1) {
    let n = Math.floor(x * 10);
    if (n % 2 === 1) n++;
    return (n / 10).toFixed(1);
  }
  return x.toFixed(1);
}

/** Token estimate string, or null when the ranks cannot be loaded (gitingest omits the line then). */
export async function estimateTokens(text: string): Promise<string | null> {
  try {
    return formatTokenCount(await countTokens(text));
  } catch {
    return null;
  }
}
