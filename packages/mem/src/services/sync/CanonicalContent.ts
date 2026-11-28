import { createHash } from "crypto";

/** The record kinds a stored row can be: what chroma cleanup, imports and revision bookkeeping name. */
export type ContentKind = "observation" | "summary" | "prompt" | "work_state";

const CANONICAL_DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const UINT64_MAX = 18_446_744_073_709_551_615n;

function jsonError(message: string): never {
  throw new Error(`canonical content: ${message}`);
}

/** RFC-8259 JSON with recursively sorted object keys and preserved array order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizeJson(value, new Set()));
}

function normalizeJson(value: unknown, seen: Set<object>): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) jsonError("numbers must be finite");
    if (!Number.isSafeInteger(value) && Number.isInteger(value)) {
      jsonError("integers must be safe; use decimal strings for uint64 values");
    }
    if (Object.is(value, -0)) return 0;
    return value;
  }
  if (typeof value !== "object") jsonError(`unsupported JSON value ${typeof value}`);
  if (seen.has(value)) jsonError("cycles are not allowed");
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => normalizeJson(item, seen));
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      jsonError("objects must be plain objects");
    }
    const input = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(input).sort()) {
      const item = input[key];
      if (item === undefined) jsonError(`undefined is not allowed at ${key}`);
      output[key] = normalizeJson(item, seen);
    }
    return output;
  } finally {
    seen.delete(value);
  }
}

export function sha256Base64Url(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

/** A uint64 revision stored as decimal TEXT (schema v46). */
export function assertCanonicalDecimal(value: unknown, options: { positive?: boolean } = {}): string {
  if (typeof value !== "string" || !CANONICAL_DECIMAL.test(value)) {
    return jsonError("decimal values must be unsigned base-10 strings without leading zeroes");
  }
  if (BigInt(value) > UINT64_MAX) jsonError("decimal value exceeds uint64");
  if (options.positive && value === "0") jsonError("decimal value must be positive");
  return value;
}

export function incrementCanonicalDecimal(value: string): string {
  const canonical = assertCanonicalDecimal(value);
  if (BigInt(canonical) === UINT64_MAX) jsonError("uint64 sequence overflow");
  return (BigInt(canonical) + 1n).toString(10);
}
