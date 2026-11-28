// Config/manifest JSON (graphify `extract_json`): key nodes (contains), dependency imports + declares,
// `extends` edges. Data JSON is skipped. A small JSONC parser keeps per-key line numbers.
import { existsSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { basename, fileStem, makeId, normalizeId } from "../ids.ts";
import type { Extraction, GEdge, GNode } from "../types.ts";
import { relPosix } from "./resolve.ts";

type JVal =
  | { t: "object"; pairs: { key: string; line: number; value: JVal }[] }
  | { t: "array"; items: JVal[] }
  | { t: "string"; v: string }
  | { t: "other" };

class Parser {
  i = 0;
  line = 1;
  constructor(readonly s: string) {}
  ws() {
    const s = this.s;
    for (;;) {
      const c = s[this.i];
      if (c === "\n") {
        this.line++;
        this.i++;
      } else if (c === " " || c === "\t" || c === "\r" || c === "﻿") this.i++;
      else if (c === "/" && s[this.i + 1] === "/") while (this.i < s.length && s[this.i] !== "\n") this.i++;
      else if (c === "/" && s[this.i + 1] === "*") {
        const end = s.indexOf("*/", this.i + 2);
        const stop = end < 0 ? s.length : end + 2;
        for (let k = this.i; k < stop; k++) if (s[k] === "\n") this.line++;
        this.i = stop;
      } else return;
    }
  }
  str(): string {
    const q = this.s[this.i++];
    let out = "";
    while (this.i < this.s.length && this.s[this.i] !== q) {
      const c = this.s[this.i++]!;
      if (c === "\\") {
        const e = this.s[this.i++]!;
        out +=
          e === "n"
            ? "\n"
            : e === "t"
              ? "\t"
              : e === "u"
                ? String.fromCharCode(parseInt(this.s.slice(this.i, (this.i += 4)), 16))
                : e;
      } else {
        if (c === "\n") this.line++;
        out += c;
      }
    }
    this.i++;
    return out;
  }
  value(depth = 0): JVal {
    this.ws();
    const c = this.s[this.i];
    if (depth > 64) throw new Error("too deep");
    if (c === "{") {
      this.i++;
      const pairs: { key: string; line: number; value: JVal }[] = [];
      for (;;) {
        this.ws();
        if (this.s[this.i] === "}") {
          this.i++;
          break;
        }
        if (this.s[this.i] === ",") {
          this.i++;
          continue;
        }
        const ln = this.line;
        const key = this.s[this.i] === '"' || this.s[this.i] === "'" ? this.str() : this.bare();
        this.ws();
        if (this.s[this.i] !== ":") throw new Error(`expected : at ${this.line}`);
        this.i++;
        pairs.push({ key, line: ln, value: this.value(depth + 1) });
        if (this.i >= this.s.length) throw new Error("eof");
      }
      return { t: "object", pairs };
    }
    if (c === "[") {
      this.i++;
      const items: JVal[] = [];
      for (;;) {
        this.ws();
        if (this.s[this.i] === "]") {
          this.i++;
          break;
        }
        if (this.s[this.i] === ",") {
          this.i++;
          continue;
        }
        items.push(this.value(depth + 1));
        if (this.i >= this.s.length) throw new Error("eof");
      }
      return { t: "array", items };
    }
    if (c === '"' || c === "'") return { t: "string", v: this.str() };
    this.bare();
    return { t: "other" };
  }
  bare(): string {
    const start = this.i;
    while (this.i < this.s.length && !/[\s,:}\]]/.test(this.s[this.i]!)) this.i++;
    if (this.i === start) throw new Error(`unexpected ${this.s[this.i]} at line ${this.line}`);
    return this.s.slice(start, this.i);
  }
}

const CONFIG_NAMES = new Set([
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
  "composer.json",
  "deno.json",
  "deno.jsonc",
  "bower.json",
  "manifest.json",
  "app.json",
  "now.json",
  "vercel.json",
  "angular.json",
  "nest-cli.json",
  "biome.json",
  "biome.jsonc",
  "renovate.json",
  ".babelrc",
  ".babelrc.json",
  ".eslintrc.json",
  ".prettierrc.json",
  ".prettierrc",
  "babel.config.json",
]);
const CONFIG_KEYS = new Set([
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "bundleDependencies",
  "bundledDependencies",
  "extends",
  "$schema",
  "compilerOptions",
]);
const DEP_KEYS = new Set([
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "bundleDependencies",
  "bundledDependencies",
]);

function isConfig(rel: string, root: JVal & { t: "object" }): boolean {
  const name = basename(rel).toLowerCase();
  if (CONFIG_NAMES.has(name)) return true;
  if (
    [".eslintrc.json", ".prettierrc.json", ".babelrc.json", "tsconfig.json", "jsconfig.json"].some((s) =>
      name.endsWith(s),
    )
  )
    return true;
  const keys = new Set(root.pairs.map((p) => p.key));
  if (keys.has("$schema") && (keys.has("$defs") || keys.has("definitions") || keys.has("$id"))) return false;
  return [...keys].some((k) => CONFIG_KEYS.has(k));
}

const isFile = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

function localExtends(abs: string, ref: string): string | null {
  if (!(ref.startsWith("./") || ref.startsWith("../") || ref.startsWith("/"))) return null;
  const cand = normalize(join(dirname(abs), ref));
  if (isFile(cand)) return cand;
  if (!ref.endsWith(".json") && isFile(`${cand}.json`)) return `${cand}.json`;
  return null;
}

export function extractJson(ctx: { rel: string; abs: string; root: string; source: string }): Extraction {
  if (ctx.source.length > 1_048_576)
    return {
      nodes: [],
      edges: [],
      skipped: "json file over 1 MiB (not indexed)",
    };
  let doc: JVal;
  try {
    doc = new Parser(ctx.source).value();
  } catch (e) {
    return { nodes: [], edges: [], error: String(e) };
  }
  if (doc.t !== "object") return { nodes: [], edges: [], skipped: "data json (non-object root)" };
  if (!isConfig(ctx.rel, doc))
    return {
      nodes: [],
      edges: [],
      skipped: "data json (not a config/manifest)",
    };
  const stem = fileStem(ctx.rel);
  const fileNid = makeId(stem);
  const nodes: GNode[] = [];
  const edges: GEdge[] = [];
  const seen = new Set<string>();
  const addNode = (id: string, label: string, ln: number, fileType = "code") => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    nodes.push({
      id,
      label,
      file_type: fileType,
      source_file: ctx.rel,
      source_location: `L${ln}`,
    });
  };
  const addEdge = (s: string, t: string, relation: string, ln: number, context?: string) => {
    if (!s || !t || s === t) return;
    edges.push({
      source: s,
      target: t,
      relation,
      confidence: "EXTRACTED",
      source_file: ctx.rel,
      source_location: `L${ln}`,
      weight: 1.0,
      ...(context ? { context } : {}),
    });
  };
  const localId = (abs: string) => makeId(fileStem(relPosix(ctx.root, abs)));
  addNode(fileNid, basename(ctx.rel), 1);
  let count = 0;
  const walk = (obj: JVal & { t: "object" }, parentNid: string, parentKey: string | null, depth: number) => {
    if (depth > 6) return;
    for (const { key, line, value } of obj.pairs) {
      if (count >= 500) return;
      count++;
      if (!key || !normalizeId(key)) continue;
      const keyNid = makeId(stem, ...(parentKey ? [parentKey] : []), key);
      if (!keyNid) continue;
      addNode(keyNid, key, line);
      addEdge(parentNid, keyNid, "contains", line);
      if (value.t === "object") walk(value, keyNid, key, depth + 1);
      else if (value.t === "array" && key === "extends") {
        for (const item of value.items) {
          if (item.t !== "string" || !item.v) continue;
          const local = localExtends(ctx.abs, item.v);
          if (local) addEdge(keyNid, localId(local), "extends", line, "import");
          else {
            const ref = makeId("ref", item.v);
            addNode(ref, item.v, line, "concept");
            addEdge(keyNid, ref, "extends", line, "import");
          }
        }
      } else if (value.t === "string") {
        const v = value.v;
        const local = key === "extends" && v ? localExtends(ctx.abs, v) : null;
        if (local) addEdge(fileNid, localId(local), "extends", line, "import");
        else if (key === "extends" && v) {
          const ref = makeId("ref", v);
          if (ref) {
            addNode(ref, v, line, "concept");
            addEdge(fileNid, ref, "extends", line, "import");
          }
        } else if (key === "$ref" && v) {
          const ref = makeId("ref", v);
          if (ref) addEdge(parentNid, ref, "references", line);
        } else if (parentKey && DEP_KEYS.has(parentKey) && v.trim()) {
          const dep = makeId("ref", key);
          if (!dep) continue;
          addNode(dep, key, line, "concept");
          addEdge(fileNid, dep, "imports", line, "import");
          addEdge(keyNid, dep, "declares", line);
          let version = v.split(/\s+/).filter(Boolean).join(" ");
          if (version.length > 40) version = `${version.slice(0, 37)}...`;
          const n = nodes.find((x) => x.id === keyNid && x.source_location === `L${line}`);
          if (n) n.label = `${key}@${version}`;
        }
      }
    }
  };
  walk(doc, fileNid, null, 0);
  return { nodes, edges };
}

export const _exists = existsSync;
