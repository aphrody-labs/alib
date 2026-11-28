// Rationale comments (`// NOTE:`, `# WHY:` …) and ADR/RFC citations (graphify `_extract_js_rationale`).
import { fileStem, makeId } from "../ids.ts";
import type { GEdge, GNode } from "../types.ts";

const JS_PREFIXES = [
  "// NOTE:",
  "// IMPORTANT:",
  "// HACK:",
  "// WHY:",
  "// RATIONALE:",
  "// TODO:",
  "// FIXME:",
  "* NOTE:",
  "* IMPORTANT:",
  "* HACK:",
  "* WHY:",
  "* RATIONALE:",
  "* TODO:",
  "* FIXME:",
];
const PY_PREFIXES = ["# NOTE:", "# IMPORTANT:", "# HACK:", "# WHY:", "# RATIONALE:", "# TODO:", "# FIXME:"];
const DOC_REF = /\b(ADR[- ]?\d{1,5}|RFC[- ]?\d{1,5})\b/gi;

const SECRET = /\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
export const redactSecrets = (s: string) => s.replace(SECRET, "[REDACTED]");

/** `textwrap.shorten(text, 80, placeholder="…")` with graphify's long-first-word fallback. */
export function shortenRationale(text: string, width = 80): string {
  const words = redactSecrets(text).split(/\s+/).filter(Boolean);
  const flat = words.join(" ");
  if (flat.length <= width) return flat;
  // textwrap also breaks after hyphens inside words ("case-different" → "case-", "different").
  const chunks: { t: string; space: boolean }[] = [];
  for (const w of words)
    w.split(/(?<=[A-Za-z0-9]-)(?=[A-Za-z0-9])/).forEach((c, i) => chunks.push({ t: c, space: i === 0 }));
  let out = "";
  for (const c of chunks) {
    const next = out ? out + (c.space ? " " : "") + c.t : c.t;
    if (next.length + 1 > width) break;
    out = next;
  }
  if (!out) return flat.slice(0, width - 1) + "…";
  return `${out}…`;
}

interface Sink {
  nodes: GNode[];
  edges: GEdge[];
  seen: Set<string>;
}

export function addRationale(ctx: { rel: string; source: string }, sink: Sink, lang: "js" | "python") {
  const stem = fileStem(ctx.rel);
  const fileNid = makeId(stem);
  const prefixes = lang === "js" ? JS_PREFIXES : PY_PREFIXES;
  const seenRefs = new Set<string>();
  const lines = ctx.source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const ln = i + 1;
    const text = lines[i]!;
    const stripped = text.trim();
    if (prefixes.some((p) => stripped.startsWith(p))) {
      const rid = makeId(stem, "rationale", String(ln));
      if (!sink.seen.has(rid)) {
        sink.seen.add(rid);
        const body = lang === "js" ? stripped.replace(/^[/* ]+/, "") : stripped;
        sink.nodes.push({
          id: rid,
          label: shortenRationale(body),
          file_type: "rationale",
          source_file: ctx.rel,
          source_location: `L${ln}`,
        });
      }
      sink.edges.push({
        source: rid,
        target: fileNid,
        relation: "rationale_for",
        confidence: "EXTRACTED",
        source_file: ctx.rel,
        source_location: `L${ln}`,
        weight: 1.0,
      });
    }
    if (lang === "js" && /^\s*(\/\/|\/\*|\*)/.test(text)) {
      for (const m of stripped.matchAll(DOC_REF)) {
        const [, kind, num] = m[1]!.match(/([A-Za-z]+)[- ]?(\d+)/)!;
        const label = kind!.toUpperCase() === "ADR" ? `ADR-${num!.padStart(4, "0")}` : `${kind!.toUpperCase()}-${num}`;
        if (seenRefs.has(label)) continue;
        seenRefs.add(label);
        const rid = makeId("docref", label);
        if (!sink.seen.has(rid)) {
          sink.seen.add(rid);
          sink.nodes.push({
            id: rid,
            label,
            file_type: "doc_ref",
            source_file: ctx.rel,
            source_location: `L${ln}`,
          });
        }
        sink.edges.push({
          source: fileNid,
          target: rid,
          relation: "cites",
          confidence: "EXTRACTED",
          source_file: ctx.rel,
          source_location: `L${ln}`,
          weight: 1.0,
        });
      }
    }
  }
}
