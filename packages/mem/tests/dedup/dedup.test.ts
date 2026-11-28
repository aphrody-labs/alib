// Merged from 3 test files (normalize.test.ts, tfidf-cosine.test.ts, unicode-title-identity.test.ts); each keeps its own describe block.
import { describe, it, expect } from "bun:test";
import { normalizeTitle, tokenizeWs } from "../../src/services/dedup/normalize.js";
import { tfidfCosine } from "../../src/services/dedup/tfidfCosine.js";
import { buildIdfFn } from "../../src/services/dedup/idf.js";
import { classifyPair } from "../../src/services/dedup/nearDuplicate.js";

describe("normalize.test.ts", () => {
  describe("normalizeTitle", () => {
    it("lowercases, strips punctuation, and collapses whitespace", () => {
      expect(normalizeTitle("Fixed   the   BUG!!!")).toBe("fixed the bug");
    });

    it("collapses punctuation-only and emoji-only titles to empty (precondition for the Tier-0 empty-guard)", () => {
      // These are the inputs that make the empty-normal-form data-loss guard load-bearing.
      expect(normalizeTitle("!!!")).toBe("");
      expect(normalizeTitle("...")).toBe("");
      expect(normalizeTitle("🔵")).toBe("");
      expect(normalizeTitle("🎉🎉")).toBe("");
    });
  });

  describe("tokenizeWs", () => {
    it("splits on whitespace only and lowercases", () => {
      expect(tokenizeWs("Added rdlp-redact to rdlp-api")).toEqual(["added", "rdlp-redact", "to", "rdlp-api"]);
    });

    it("PRESERVES compound identifiers as single tokens (veto correctness)", () => {
      // If these split, idf("api") would be common and the IDF-veto would fail to fire.
      expect(tokenizeWs("Pinned versions in ffmpeg-7.1.conf")).toContain("ffmpeg-7.1.conf");
      expect(tokenizeWs("clippy violation in download.rs")).toContain("download.rs");
    });

    it("returns [] for empty/whitespace/null", () => {
      expect(tokenizeWs("")).toEqual([]);
      expect(tokenizeWs("   ")).toEqual([]);
      expect(tokenizeWs(null)).toEqual([]);
    });
  });
});

describe("tfidf-cosine.test.ts", () => {
  // Corpus model: shared words common (low idf), discriminating identifiers rare (high idf).

  const DF = new Map<string, number>([
    ["added", 500],
    ["rdlp-redact", 50],
    ["dependency", 300],
    ["to", 900],
    ["crate", 200],
    ["rdlp-api", 3],
    ["rdlp-plugin", 3],
  ]);

  const idfFn = buildIdfFn((t) => DF.get(t) ?? 0, 1000);

  const tc = (a: string, b: string) => tfidfCosine(tokenizeWs(a), tokenizeWs(b), idfFn);

  describe("tfidfCosine", () => {
    it("scores identical strings 1.0", () => {
      expect(tc("Added rdlp-redact to rdlp-api crate", "Added rdlp-redact to rdlp-api crate")).toBeCloseTo(1, 5);
    });

    it("scores a pure word-reorder ~1.0 (same token set)", () => {
      expect(tc("rdlp-redact dependency added", "added rdlp-redact dependency")).toBeCloseTo(1, 5);
    });

    it("scores LOW when the only difference is a rare discriminating token", () => {
      // "rdlp-api" vs "rdlp-plugin": high-idf tokens present on each side, absent from the
      // intersection → they inflate both norms but contribute nothing to the dot product.
      expect(
        tc("Added rdlp-redact dependency to rdlp-api crate", "Added rdlp-redact dependency to rdlp-plugin crate"),
      ).toBeLessThan(0.78);
    });

    it("scores 0 for disjoint token sets", () => {
      expect(tc("added rdlp-redact", "dependency crate")).toBe(0);
    });

    it("is symmetric", () => {
      const a = "Added rdlp-redact dependency to rdlp-api crate";
      const b = "Added rdlp-redact dependency to rdlp-plugin crate";
      expect(tc(a, b)).toBeCloseTo(tc(b, a), 10);
    });
  });
});

describe("unicode-title-identity.test.ts", () => {
  const thresholds = { cosineThreshold: 0.9, vetoThetaIdf: 1 };

  describe("Unicode title identity", () => {
    it("still refuses exact identity for standalone combining marks", () => {
      expect(normalizeTitle("\u0301")).toBe("");
      expect(classifyPair("\u0301", "\u0301", () => 1, thresholds).tier).toBe("none");
    });
  });
});
