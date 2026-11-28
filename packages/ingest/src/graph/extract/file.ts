// Per-file dispatch: pick the extractor for a path and run it (pure; runs inside Workers).
import { readFileSync } from "node:fs";
import { basename, extname } from "../ids.ts";
import type { Extraction } from "../types.ts";
import { extractCode } from "./engine.ts";
import { extractJson } from "./json.ts";
import { langFor } from "./langs.ts";
import { extractMarkdown } from "./markdown.ts";
import { extractRust } from "./rust.ts";
import { MANIFESTS, extractManifest } from "./manifest.ts";

export const MARKDOWN_EXTS = new Set([".md", ".mdx", ".qmd", ".markdown"]);

export type FileKind = "code" | "json" | "markdown" | "manifest" | null;

export function kindFor(rel: string, head?: string): FileKind {
  const ext = extname(rel).toLowerCase();
  if (MANIFESTS[basename(rel).toLowerCase()]) return "manifest";
  if (ext === ".json" || basename(rel) === ".babelrc" || basename(rel) === ".prettierrc") return "json";
  if (MARKDOWN_EXTS.has(ext)) return "markdown";
  return langFor(rel, head) ? "code" : null;
}

function decode(buf: Uint8Array): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder("utf-16le").decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder("utf-16be").decode(buf.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf).replace(/^﻿/, "");
  } catch {
    return new TextDecoder("windows-1252").decode(buf);
  }
}

export function readSource(abs: string): string {
  return decode(readFileSync(abs));
}

export function extractFile(rel: string, abs: string, root: string, source = readSource(abs)): Extraction {
  const ctx = { rel, abs, root, source };
  try {
    const kind = kindFor(rel, source.slice(0, 200));
    if (kind === "json") return extractJson(ctx);
    if (kind === "markdown") return extractMarkdown(ctx);
    if (kind === "manifest") return extractManifest(ctx);
    const lang = langFor(rel, source.slice(0, 4096));
    if (!lang) return { nodes: [], edges: [], skipped: "no extractor" };
    if (lang === "rust") return extractRust(ctx);
    return extractCode(lang, ctx);
  } catch (e) {
    return {
      nodes: [],
      edges: [],
      error: `${(e as Error).name}: ${(e as Error).message}`,
    };
  }
}
