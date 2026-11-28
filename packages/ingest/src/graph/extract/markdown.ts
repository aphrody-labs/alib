// Markdown (graphify `extract_markdown`): page node with frontmatter, heading tree (contains),
// links to other documents (references), backtick code mentions resolved corpus-wide.
import { statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { basename, extname, fileStem, makeId } from "../ids.ts";
import { CODE_EXTENSIONS } from "../detect.ts";
import type { Extraction, GEdge, GNode, RawCall } from "../types.ts";
import { relPosix } from "./resolve.ts";

const INLINE_LINK =
  /(?<!!)\[[^\]]*\]\(\s*(?:<([^<>\n]+)>\s*(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\))?\s*|<?([^)\s>]+)>?(?:\s+[^)]*)?)\)/g;
const REF_DEF = /^\s{0,3}\[([^\]]+)\]:\s*(?:<([^<>\n]+)>(?=\s*(?:["'(]|$))|<?([^\s>]+)>?)/;
const REF_LINK = /(?<!!)\[([^\]]*)\]\[([^\]]*)\]/g;
const WIKILINK = /(?<!!)\[\[([^\]|#]+?)(?:\\?\|[^\]]*|#[^\]]*)?\]\]/g;
const CODE_SPAN = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;
const ATX = /^ {0,3}(#{1,6})[ \t]+(.+)$/;
const ATX_CLOSE = /(?:^|[ \t]+)#+[ \t]*$/;
const LINKABLE = new Set([".md", ".mdx", ".qmd", ".markdown", ".rst", ".txt"]);

const isFile = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

function escapeHtml(v: unknown): unknown {
  if (typeof v === "string") return v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  if (Array.isArray(v)) return v.map(escapeHtml);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, escapeHtml(x)]));
  return v;
}

function frontmatter(lines: string[]): [Record<string, unknown>, number] {
  if (!lines.length || lines[0]!.trim() !== "---") return [{}, 0];
  const limit = Math.min(lines.length, 201);
  for (let i = 1; i < limit; i++) {
    const s = lines[i]!.trim();
    if (s === "---" || s === "...") {
      const text = lines.slice(1, i).join("\n");
      let data: unknown = {};
      try {
        data = Bun.YAML.parse(text);
      } catch {
        data = {};
        for (const raw of lines.slice(1, i)) {
          if (!raw.slice(0, 1).trim()) continue;
          const m = raw.trim().match(/^([A-Za-z0-9_][A-Za-z0-9_\-. ]*):\s*(.*)$/);
          if (m && m[2]!.trim())
            (data as Record<string, unknown>)[m[1]!.trim()] = m[2]!.trim().replace(/^["']+|["']+$/g, "");
        }
      }
      return [
        data && typeof data === "object" && !Array.isArray(data) ? (escapeHtml(data) as Record<string, unknown>) : {},
        i + 1,
      ];
    }
  }
  return [{}, 0];
}

function resolveLink(raw: string, dir: string, wikilink: boolean): string | null {
  let t = raw.trim();
  if (!t || t.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith("//")) return null;
  t = t.split("#")[0]!.split("?")[0]!;
  try {
    t = decodeURIComponent(t);
  } catch {}
  if (!t) return null;
  let p = normalize(join(dir, t));
  if (wikilink && !extname(p)) p += ".md";
  const ext = extname(p).toLowerCase();
  if (!LINKABLE.has(ext) && !CODE_EXTENSIONS.has(ext)) {
    if (!ext && isFile(`${p}.md`)) return `${p}.md`;
    return null;
  }
  return p;
}

export function extractMarkdown(ctx: { rel: string; abs: string; root: string; source: string }): Extraction {
  const stem = fileStem(ctx.rel);
  const fileNid = makeId(stem);
  const nodes: GNode[] = [];
  const edges: GEdge[] = [];
  const raw_calls: RawCall[] = [];
  const seen = new Set<string>();
  const addNode = (id: string, label: string, ln: number, kind = "heading", extra?: Partial<GNode>) => {
    if (seen.has(id)) return;
    seen.add(id);
    nodes.push({
      id,
      label,
      file_type: "document",
      node_kind: kind,
      source_file: ctx.rel,
      source_location: `L${ln}`,
      ...extra,
    });
  };
  const addEdge = (s: string, t: string, relation: string, ln: number, extra?: Partial<GEdge>) =>
    edges.push({
      source: s,
      target: t,
      relation,
      confidence: "EXTRACTED",
      source_file: ctx.rel,
      source_location: `L${ln}`,
      weight: 1.0,
      ...extra,
    });

  const lines = ctx.source.split(/\r\n|\r|\n/);
  if (lines.at(-1) === "") lines.pop();
  const [fm, bodyStart] = frontmatter(lines);
  addNode(fileNid, basename(ctx.rel), 1, "page", Object.keys(fm).length ? { frontmatter: fm } : undefined);

  const refDefs = new Map<string, string>();
  let inFence = false;
  for (const l of lines) {
    if (l.trim().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = l.match(REF_DEF);
    if (m && (m[2] ?? m[3])) refDefs.set(m[1]!, (m[2] ?? m[3])!);
  }

  const dir = dirname(ctx.abs);
  const linked = new Set<string>();
  const cited = new Set<string>();
  const mentions = new Set<string>();
  const addLink = (raw: string, ln: number, owner: string, wikilink = false) => {
    const resolved = resolveLink(raw, dir, wikilink);
    if (!resolved) return;
    const ext = extname(resolved).toLowerCase();
    const rel = relPosix(ctx.root, resolved);
    if (CODE_EXTENSIONS.has(ext) && !LINKABLE.has(ext)) {
      const key = `${owner}\0${rel}`;
      if (cited.has(key) || !isFile(resolved)) return;
      cited.add(key);
      raw_calls.push({
        caller: fileNid,
        callee: "",
        member: false,
        file: ctx.rel,
        line: ln,
        lang: "markdown",
        path: rel,
        file_link: true,
        owner,
      } as RawCall);
      return;
    }
    if (rel.startsWith("..")) return;
    const tgt = makeId(fileStem(rel));
    if (tgt === fileNid || linked.has(tgt)) return;
    linked.add(tgt);
    addEdge(fileNid, tgt, "references", ln);
  };
  const scanLinks = (text: string, ln: number, owner: string) => {
    for (const m of text.matchAll(INLINE_LINK)) addLink((m[1] ?? m[2])!, ln, owner);
    for (const m of text.matchAll(REF_LINK)) {
      const label = m[2] || m[1]!;
      const def = refDefs.get(label);
      if (def) addLink(def, ln, owner);
    }
    for (const m of text.matchAll(WIKILINK)) addLink(m[1]!, ln, owner, true);
  };
  const addMention = (owner: string, span: string, ln: number) => {
    const s = span.trim();
    let m = s.match(/^([A-Za-z_][\w]*(?:(?:\.|::)[A-Za-z_][\w]*)*)(\(\))?$/);
    let path: string | undefined;
    if (!m) {
      const pm = s.match(/^([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)::([A-Za-z_][\w]*(?:::[A-Za-z_]\w*)*)(\(\))?$/);
      if (!pm) return;
      path = pm[1];
      m = [s, pm[2]!, pm[3] ?? ""] as unknown as RegExpMatchArray;
    }
    const names = m[1]!.split(/\.|::/);
    const key = `${owner}\0${path}\0${names.join(".")}`;
    if (mentions.has(key)) return;
    mentions.add(key);
    raw_calls.push({
      caller: owner,
      callee: names.at(-1)!,
      member: false,
      file: ctx.rel,
      line: ln,
      lang: "markdown",
      qualifiers: names.slice(0, -1),
      path,
      mention: s,
    } as RawCall);
  };

  const stack: [number, string][] = [];
  let fence: [string, number] | null = null;
  for (let i = 0; i < lines.length; i++) {
    const ln = i + 1;
    const text = lines[i]!;
    if (fence) {
      const m = text.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (m && m[1]![0] === fence[0] && m[1]!.length >= fence[1]) fence = null;
      continue;
    }
    const open = text.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (open && !(open[1]![0] === "`" && open[2]!.includes("`"))) {
      fence = [open[1]![0]!, open[1]!.length];
      continue;
    }
    if (i < bodyStart) {
      scanLinks(text, ln, fileNid);
      continue;
    }
    const h = text.match(ATX);
    const title = h ? h[2]!.trim().replace(ATX_CLOSE, "") : "";
    if (h && title) {
      const level = h[1]!.length;
      let nid = makeId(stem, title);
      if (seen.has(nid)) nid = makeId(stem, title, String(ln));
      addNode(nid, title, ln);
      while (stack.length && stack.at(-1)![0] >= level) stack.pop();
      addEdge(stack.length ? stack.at(-1)![1] : fileNid, nid, "contains", ln);
      stack.push([level, nid]);
      scanLinks(title, ln, nid);
      for (const m of title.matchAll(CODE_SPAN)) addMention(nid, m[2]!, ln);
      continue;
    }
    const owner = stack.length ? stack.at(-1)![1] : fileNid;
    scanLinks(text, ln, owner);
    for (const m of text.matchAll(CODE_SPAN)) addMention(owner, m[2]!, ln);
  }
  return { nodes, edges, raw_calls };
}
