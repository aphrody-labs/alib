// Corpus extraction (graphify `extract`): per-file extraction (cached, parallel in Workers), then
// cross-file passes — type uses (inherits/implements), cross-file calls, markdown mentions,
// sourceless-stub rewiring — and `_origin: "ast"` stamping.
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { AstCache } from "../cache.ts";
import { basename, extname, fileStem, makeId } from "../ids.ts";
import type { Extraction, GEdge, GNode, RawCall, UseFact } from "../types.ts";
import { extractFile, kindFor } from "./file.ts";
import { register } from "./langs.ts";

const JS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const PARALLEL_THRESHOLD = 24;

const BUILTIN_GLOBALS = new Set(
  "String Number Boolean Object Array Symbol BigInt Date RegExp Error TypeError RangeError SyntaxError ReferenceError EvalError URIError Promise Map Set WeakMap WeakSet JSON Math Reflect Proxy Intl parseInt parseFloat isNaN isFinite encodeURIComponent decodeURIComponent encodeURI decodeURI URL URLSearchParams FormData Blob File Headers Request Response AbortController AbortSignal TextEncoder TextDecoder console str int float bool list dict set tuple bytes len range enumerate zip map filter sum min max print open isinstance type super sorted reversed any all abs round next iter hash id repr callable getattr setattr hasattr delattr vars dir".split(
    " ",
  ),
);
const GO_PREDECLARED = new Set(
  "append cap clear close complex copy delete imag len make max min new panic print println real recover".split(" "),
);

export interface ExtractStats {
  files: number;
  cached: number;
  extracted: number;
  failed: { file: string; error: string }[];
  empty: string[];
  ms: number;
}

export interface ExtractOptions {
  root: string;
  files: string[];
  cachePath?: string;
  workers?: number;
  /** Parallelism threshold; below it extraction runs on the main thread. */
  parallelThreshold?: number;
}

/** Signature of everything a JS/TS import resolution can depend on besides the file itself. */
function jsResolutionSalt(root: string, files: string[]): string {
  const h = new Bun.CryptoHasher("md5");
  for (const f of files) {
    h.update(f).update("\0");
    const b = basename(f);
    if (b === "package.json" || /^tsconfig.*\.json$/.test(b) || b === "jsconfig.json") {
      try {
        h.update(readFileSync(join(root, f)));
      } catch {}
    }
  }
  return h.digest("hex");
}

async function runWorkers(
  root: string,
  jobs: { i: number; rel: string; abs: string }[],
  n: number,
): Promise<Map<number, Extraction>> {
  const out = new Map<number, Extraction>();
  // Interleave by size so batches are balanced.
  const batches: (typeof jobs)[] = Array.from({ length: n }, () => []);
  const sized = jobs.map((j) => ({ j, size: Bun.file(j.abs).size })).sort((a, b) => b.size - a.size);
  const load = new Array(n).fill(0);
  for (const { j, size } of sized) {
    let k = 0;
    for (let x = 1; x < n; x++) if (load[x] < load[k]) k = x;
    batches[k]!.push(j);
    load[k] += size + 2048;
  }
  await Promise.all(
    batches
      .filter((b) => b.length)
      .map(
        (batch) =>
          new Promise<void>((resolve, reject) => {
            const w = new Worker(new URL("./worker.ts", import.meta.url).href);
            w.onmessage = (ev: MessageEvent<{ i: number; result: Extraction }[]>) => {
              for (const r of ev.data) out.set(r.i, r.result);
              w.terminate();
              resolve();
            };
            w.onerror = (e) => {
              w.terminate();
              reject(e);
            };
            w.postMessage({ root, jobs: batch });
          }),
      ),
  );
  return out;
}

export async function extractCorpus(opts: ExtractOptions): Promise<{ extraction: Extraction; stats: ExtractStats }> {
  const t0 = performance.now();
  const { root } = opts;
  const files = opts.files.filter((f) => kindFor(f) !== null || !extname(f));
  const cache = opts.cachePath ? new AstCache(opts.cachePath) : null;
  const salt = jsResolutionSalt(root, opts.files);
  const results: (Extraction | null)[] = new Array(files.length).fill(null);
  const keys: string[] = [];
  const todo: { i: number; rel: string; abs: string }[] = [];
  let cached = 0;
  files.forEach((rel, i) => {
    const abs = join(root, rel);
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(abs);
    } catch {
      keys.push("");
      results[i] = { nodes: [], edges: [], error: "unreadable" };
      return;
    }
    const key = AstCache.key(rel, bytes, JS_EXTS.has(extname(rel).toLowerCase()) || extname(rel) === ".md" ? salt : "");
    keys.push(key);
    const hit = cache?.load(key);
    if (hit) {
      results[i] = hit;
      cached++;
    } else todo.push({ i, rel, abs });
  });
  const threshold = opts.parallelThreshold ?? PARALLEL_THRESHOLD;
  const nWorkers = Math.max(1, Math.min(opts.workers ?? availableParallelism(), Math.ceil(todo.length / 12)));
  if (todo.length >= threshold && nWorkers > 1) {
    register(); // dynamic grammars must be registered on the main thread before any worker parses
    const got = await runWorkers(root, todo, nWorkers);
    for (const j of todo)
      results[j.i] = got.get(j.i) ?? {
        nodes: [],
        edges: [],
        error: "worker lost result",
      };
  } else for (const j of todo) results[j.i] = extractFile(j.rel, j.abs, root);
  if (cache) {
    cache.saveMany(
      todo.filter((j) => !results[j.i]!.error).map((j) => ({ key: keys[j.i]!, rel: j.rel, result: results[j.i]! })),
    );
    cache.prune(new Map(files.map((f, i) => [f, keys[i]!])));
    cache.close();
  }
  const stats: ExtractStats = {
    files: files.length,
    cached,
    extracted: todo.length,
    failed: [],
    empty: [],
    ms: 0,
  };
  files.forEach((f, i) => {
    const r = results[i]!;
    if (r.error) stats.failed.push({ file: f, error: r.error });
    else if (!r.skipped && r.nodes.length <= 1 && kindFor(f) === "code") stats.empty.push(f);
  });
  currentRoot = root;
  crateCache.clear();
  const extraction = resolveCorpus(results.filter((r): r is Extraction => !!r));
  stats.ms = performance.now() - t0;
  return { extraction, stats };
}

const LANG_FAMILY: Record<string, string> = {};
for (const e of [".py", ".pyw"]) LANG_FAMILY[e] = "python";
for (const e of [".js", ".jsx", ".mjs", ".cjs", ".ejs", ".ts", ".tsx", ".mts", ".cts", ".vue", ".svelte"])
  LANG_FAMILY[e] = "js";
for (const e of [".go"]) LANG_FAMILY[e] = "go";
for (const e of [".rs"]) LANG_FAMILY[e] = "rust";
for (const e of [".java", ".kt", ".kts", ".scala"]) LANG_FAMILY[e] = "jvm";
for (const e of [".c", ".h", ".cpp", ".cc", ".cxx", ".hpp"]) LANG_FAMILY[e] = "c";
for (const e of [".rb", ".rake"]) LANG_FAMILY[e] = "ruby";
for (const e of [".sh", ".bash"]) LANG_FAMILY[e] = "bash";
export const langFamily = (sf: string | undefined) => (sf ? LANG_FAMILY[extname(sf).toLowerCase()] : undefined);

/** Corpus-level passes over per-file results. */
export function resolveCorpus(perFile: Extraction[]): Extraction {
  const nodes: GNode[] = [];
  const edges: GEdge[] = [];
  const rawCalls: RawCall[] = [];
  const uses: UseFact[] = [];
  for (const r of perFile) {
    nodes.push(...r.nodes);
    edges.push(...r.edges);
    if (r.raw_calls) rawCalls.push(...r.raw_calls);
    if (r.uses) uses.push(...r.uses);
  }
  // Same id from several files (sourceless stubs, ref nodes): keep the first sourced one.
  const byId = new Map<string, GNode>();
  for (const n of nodes) {
    const prev = byId.get(n.id);
    if (!prev || (!prev.source_file && n.source_file)) byId.set(n.id, n);
  }

  const fileNodeOf = new Map<string, string>(); // source_file → file node id
  for (const n of byId.values())
    if (n.source_file && n.label === basename(n.source_file)) fileNodeOf.set(n.source_file, n.id);
  const labelIndex = new Map<string, string[]>();
  for (const n of byId.values()) {
    if (!n.source_file || n.file_type === "rationale" || n.file_type === "document" || n.file_type === "concept")
      continue;
    const key = n.label.replace(/^\.+/, "").replace(/\(\)$/, "");
    if (!key) continue;
    let arr = labelIndex.get(key);
    if (!arr) labelIndex.set(key, (arr = []));
    arr.push(n.id);
  }
  const symbolImports = new Map<string, Set<string>>();
  const moduleImports = new Map<string, Set<string>>();
  const pairs = new Set<string>();
  for (const e of edges) {
    pairs.add(`${e.source}\0${e.target}`);
    const m =
      e.relation === "imports"
        ? symbolImports
        : e.relation === "imports_from" && !e._rust_use_binding
          ? moduleImports
          : null;
    if (!m) continue;
    let s = m.get(e.source);
    if (!s) m.set(e.source, (s = new Set()));
    s.add(e.target);
  }
  // `from pkg import X` where pkg/__init__.py re-exports X: follow to the defining module.
  for (const e of edges) {
    if (e.relation !== "imports" || byId.has(e.target) || typeof e.target_file !== "string" || !e.import_name) continue;
    let file = e.target_file as string;
    for (let depth = 0; depth < 4 && file.endsWith("__init__.py"); depth++) {
      const initNid = fileNodeOf.get(file) ?? makeId(fileStem(file));
      const hop = edges.find(
        (x) => x.source === initNid && x.relation === "imports" && x.import_name === e.import_name,
      );
      if (!hop) break;
      if (byId.has(hop.target)) {
        e.target = hop.target;
        break;
      }
      file = String(hop.target_file ?? "");
    }
  }
  // Unresolvable symbol imports are dropped (graphify only emits them for declared symbols); the
  // first import of a (file, target) pair wins.
  {
    const seenImp = new Set<string>();
    const kept: GEdge[] = [];
    for (const e of [...edges].sort((a, b) =>
      a.relation === b.relation && a.source === b.source && a.target === b.target ? lineOf(a) - lineOf(b) : 0,
    ))
      void e;
    const firstLine = new Map<string, number>();
    for (const e of edges) {
      if (e.relation !== "imports" || !e.import_name) continue;
      const k = `${e.source}\0${e.target}\0${e.relation}`;
      const l = lineOf(e);
      if (!firstLine.has(k) || l < firstLine.get(k)!) firstLine.set(k, l);
    }
    for (const e of edges) {
      if (e.relation === "imports" && e.import_name && !byId.has(e.target)) continue;
      if (e.relation === "imports" && e.import_name) {
        const k = `${e.source}\0${e.target}\0${e.relation}`;
        if (seenImp.has(k) || lineOf(e) !== firstLine.get(k)) continue;
        seenImp.add(k);
      }
      kept.push(e);
    }
    edges.length = 0;
    edges.push(...kept);
  }
  for (const e of edges)
    if (e.relation === "imports") {
      let s2 = symbolImports.get(e.source);
      if (!s2) symbolImports.set(e.source, (s2 = new Set()));
      s2.add(e.target);
    }
  const nodeFile = (id: string) => {
    const sf = byId.get(id)?.source_file;
    return sf ? (fileNodeOf.get(sf) ?? makeId(fileStem(sf))) : undefined;
  };
  const methodIds = new Set(edges.filter((e) => e.relation === "method").map((e) => e.target));
  const callableIds = new Set([...byId.values()].filter((n) => n._callable).map((n) => n.id));

  // ── type uses: inherits / implements / embeds ─────────────────────────────
  for (const u of uses) {
    const fileNid = fileNodeOf.get(u.file) ?? makeId(fileStem(u.file));
    let cands = (labelIndex.get(u.name) ?? []).filter((c) => !methodIds.has(c));
    const sameFile = cands.filter((c) => byId.get(c)?.source_file === u.file);
    const imported = cands.filter(
      (c) => symbolImports.get(fileNid)?.has(c) || moduleImports.get(fileNid)?.has(nodeFile(c) ?? ""),
    );
    let target: string | undefined;
    let confidence = "EXTRACTED";
    if (sameFile.length === 1) target = sameFile[0];
    else if (imported.length === 1) target = imported[0];
    else {
      const fam = langFamily(u.file);
      cands = cands.filter((c) => langFamily(byId.get(c)?.source_file) === fam);
      if (cands.length === 1 && fam !== "js") {
        target = cands[0];
        confidence = "INFERRED";
      }
    }
    if (!target || target === u.source) continue;
    edges.push({
      source: u.source,
      target,
      relation: u.relation,
      confidence,
      ...(confidence === "INFERRED" ? { confidence_score: 0.85 } : {}),
      context: u.context,
      source_file: u.file,
      source_location: `L${u.line}`,
      weight: 1.0,
    });
  }

  // ── typed member calls (TS/JS receiver tables) ────────────────────────────
  const methodsOf = new Map<string, Map<string, string>>();
  for (const e of edges) {
    if (e.relation !== "method") continue;
    const l = byId.get(e.target)?.label;
    if (!l) continue;
    let m = methodsOf.get(e.source);
    if (!m) methodsOf.set(e.source, (m = new Map()));
    m.set(l.replace(/^\./, "").replace(/\(\)$/, ""), e.target);
  }
  for (const rc of rawCalls) {
    const r = rc as RawCall & {
      receiver_type?: string;
      receiver_exact?: boolean;
    };
    if (!r.member || !r.receiver_type) continue;
    const callerFile = fileNodeOf.get(rc.file) ?? makeId(fileStem(rc.file));
    const types = (labelIndex.get(r.receiver_type) ?? []).filter((c) => {
      if (methodIds.has(c)) return false;
      const n = byId.get(c)!;
      return (
        n.source_file === rc.file ||
        symbolImports.get(callerFile)?.has(c) ||
        moduleImports.get(callerFile)?.has(nodeFile(c) ?? "")
      );
    });
    if (types.length !== 1) continue;
    const tgt = methodsOf.get(types[0]!)?.get(rc.callee);
    if (!tgt || tgt === rc.caller || pairs.has(`${rc.caller}\0${tgt}`)) continue;
    pairs.add(`${rc.caller}\0${tgt}`);
    edges.push({
      source: rc.caller,
      target: tgt,
      relation: "calls",
      context: "call",
      confidence: r.receiver_exact ? "EXTRACTED" : "INFERRED",
      confidence_score: r.receiver_exact ? 1.0 : 0.85,
      source_file: rc.file,
      source_location: `L${rc.line}`,
      weight: 1.0,
    });
  }

  // ── rust: module-scoped calls (`execution::execute()`) and `self.m()` on impls in other files ──
  for (const rc of rawCalls) {
    const r = rc as RawCall & {
      scoped?: boolean;
      scope_qualifier?: string;
      rust_self_type?: string;
    };
    if (rc.lang !== "rust" || !(r.scoped || r.rust_self_type)) continue;
    let tgt: string | undefined;
    if (r.scoped) {
      const segs = r
        .scope_qualifier!.split("::")
        .map((s) => s.split("<")[0]!.trim())
        .filter(Boolean);
      const last = segs.at(-1);
      if (!last || ["crate", "super", "self"].includes(last) || /^[A-Z]/.test(last)) continue;
      const crate = rustCrateRoot(rc.file);
      const surv = (labelIndex.get(rc.callee) ?? []).filter((c) => {
        const n = byId.get(c)!;
        if (!n.source_file.endsWith(".rs") || n.label.startsWith(".") || rustCrateRoot(n.source_file) !== crate)
          return false;
        const parts = n.source_file.replace(/\.rs$/, "").split("/");
        let i = parts.length - 1;
        if (parts[i] === last) i--;
        else if (parts[i] === "mod" && parts[i - 1] === last) i -= 2;
        else return false;
        for (let j = segs.length - 2; j >= 0; j--) {
          if (["crate", "super", "self"].includes(segs[j]!)) break;
          if (parts[i] !== segs[j]) return false;
          i--;
        }
        return true;
      });
      if (surv.length !== 1) continue;
      tgt = surv[0];
    } else {
      const owners = (labelIndex.get(lastSegmentRs(r.rust_self_type!)) ?? []).filter(
        (o) => !methodIds.has(o) && byId.get(o)!.source_file.endsWith(".rs"),
      );
      const ms = owners.map((o) => methodsOf.get(o)?.get(rc.callee)).filter((x): x is string => !!x);
      if (new Set(ms).size !== 1) continue;
      tgt = ms[0];
    }
    if (!tgt || tgt === rc.caller || pairs.has(`${rc.caller}\0${tgt}`)) continue;
    pairs.add(`${rc.caller}\0${tgt}`);
    edges.push({
      source: rc.caller,
      target: tgt,
      relation: "calls",
      context: "call",
      confidence: "EXTRACTED",
      confidence_score: 1.0,
      source_file: rc.file,
      source_location: `L${rc.line}`,
      weight: 1.0,
    });
  }

  // ── cross-file calls ──────────────────────────────────────────────────────
  for (const rc of rawCalls) {
    if ((rc as RawCall & { scoped?: boolean }).scoped) continue;
    if (rc.lang === "markdown") continue;
    if (rc.member || !rc.callee || BUILTIN_GLOBALS.has(rc.callee)) continue;
    if (rc.lang === "bash") continue;
    if (rc.lang === "go" && GO_PREDECLARED.has(rc.callee)) continue;
    const fam = langFamily(rc.file);
    let cands = (labelIndex.get(rc.callee) ?? []).filter((c) => {
      const f = langFamily(byId.get(c)?.source_file);
      return f === undefined || f === fam;
    });
    if (rc.lang === "go") cands = cands.filter((c) => !methodIds.has(c));
    const q = (rc as RawCall & { qualifier?: string }).qualifier;
    if (q) {
      // `Type::fn()` — prefer a method of a type labelled `q`
      const owners = new Set((labelIndex.get(q) ?? []).filter((o) => !methodIds.has(o)));
      const scoped = edges
        .filter((e) => e.relation === "method" && owners.has(e.source) && cands.includes(e.target))
        .map((e) => e.target);
      cands = scoped.length ? scoped : cands.filter((c) => !methodIds.has(c));
    }
    if (!cands.length) continue;
    const callerFile = fileNodeOf.get(rc.file) ?? makeId(fileStem(rc.file));
    const syms = symbolImports.get(callerFile) ?? new Set();
    const mods = moduleImports.get(callerFile) ?? new Set();
    const evidence = (c: string) => syms.has(c) || mods.has(nodeFile(c) ?? "");
    let tgt: string | undefined;
    let hasEvidence = false;
    if (cands.length === 1) {
      tgt = cands[0];
      hasEvidence =
        evidence(tgt!) ||
        (rc.lang === "go" && nodeFile(tgt!) !== undefined && dirOf(byId.get(tgt!)!.source_file) === dirOf(rc.file));
    } else {
      const s = cands.filter((c) => syms.has(c));
      if (s.length === 1) {
        tgt = s[0];
        hasEvidence = true;
      } else {
        const m = cands.filter((c) => mods.has(nodeFile(c) ?? ""));
        if (m.length === 1) tgt = m[0];
        else {
          const same = cands.filter((c) => dirOf(byId.get(c)!.source_file) === dirOf(rc.file));
          if (same.length === 1) tgt = same[0];
          else continue;
        }
      }
    }
    if (!tgt || !byId.get(tgt)?.source_file) continue;
    if (!hasEvidence && fam === "js") continue;
    if (tgt === rc.caller || pairs.has(`${rc.caller}\0${tgt}`)) continue;
    pairs.add(`${rc.caller}\0${tgt}`);
    const tl = byId.get(tgt)!.label;
    const rustCtor = rc.file.endsWith(".rs") && !tl.endsWith(")");
    edges.push({
      source: rc.caller,
      target: tgt,
      relation: rustCtor ? "references" : "calls",
      context: rustCtor ? "constructor" : "call",
      confidence: hasEvidence ? "EXTRACTED" : "INFERRED",
      confidence_score: hasEvidence ? 1.0 : 0.85,
      source_file: rc.file,
      source_location: `L${rc.line}`,
      weight: 1.0,
    });
  }

  // ── markdown mentions and source-file citations ───────────────────────────
  for (const rc of rawCalls) {
    if (rc.lang !== "markdown") continue;
    const r = rc as RawCall & {
      path?: string;
      file_link?: boolean;
      owner?: string;
      qualifiers?: string[];
      mention?: string;
    };
    if (r.file_link) {
      const tgt = fileNodeOf.get(r.path!);
      if (!tgt) continue;
      const src = r.owner ?? rc.caller;
      if (pairs.has(`${src}\0${tgt}`)) continue;
      pairs.add(`${src}\0${tgt}`);
      edges.push({
        source: src,
        target: tgt,
        relation: "references",
        confidence: "EXTRACTED",
        context: "citation",
        source_file: rc.file,
        source_location: `L${rc.line}`,
        weight: 1.0,
      });
      continue;
    }
    let cands = (labelIndex.get(rc.callee) ?? []).filter((c) => byId.get(c)?.file_type === "code");
    if (r.path) cands = cands.filter((c) => byId.get(c)!.source_file.endsWith(r.path!));
    if (r.qualifiers?.length) {
      const q = r.qualifiers.at(-1)!;
      const owners = new Set((labelIndex.get(q) ?? []).filter((o) => !methodIds.has(o)));
      const scoped = edges
        .filter(
          (e) =>
            (e.relation === "method" || e.relation === "contains") && owners.has(e.source) && cands.includes(e.target),
        )
        .map((e) => e.target);
      const fileScoped = cands.filter((c) => fileStem(byId.get(c)!.source_file).split("/").pop() === q);
      cands = scoped.length ? scoped : fileScoped;
    }
    if (cands.length !== 1) continue;
    const tgt = cands[0]!;
    const label = byId.get(tgt)!.label;
    // A bare lowercase single word reads as prose unless it was written as a call or is clearly code-shaped.
    const codeShaped =
      !!r.path ||
      !!r.qualifiers?.length ||
      /\(\)$/.test(r.mention ?? "") ||
      /[A-Z_]/.test(rc.callee) ||
      (callableIds.has(tgt) && /[A-Z_]|\(\)/.test(label + (r.mention ?? "")));
    if (!codeShaped) continue;
    if (pairs.has(`${rc.caller}\0${tgt}`)) continue;
    pairs.add(`${rc.caller}\0${tgt}`);
    const exact = !!r.path;
    edges.push({
      source: rc.caller,
      target: tgt,
      relation: "references",
      confidence: exact ? "EXTRACTED" : "INFERRED",
      confidence_score: exact ? 1.0 : 0.85,
      context: "mention",
      source_file: rc.file,
      source_location: `L${rc.line}`,
      weight: 1.0,
    });
  }

  // ── python `uses`: a top-level def/class naming a from-imported class or constant ──
  for (const u of uses) {
    if (u.relation !== "py_uses") continue;
    const t = byId.get(u.name);
    if (
      !t ||
      !t.source_file ||
      t.label.endsWith(")") ||
      t.label.startsWith("_") ||
      t.file_type === "rationale" ||
      u.source === u.name
    )
      continue;
    edges.push({
      source: u.source,
      target: u.name,
      relation: "uses",
      confidence: "INFERRED",
      confidence_score: 0.95,
      source_file: u.file,
      source_location: `L${u.line}`,
      weight: 0.8,
    });
  }

  // ── sourceless stubs: repoint onto an imported symbol of the referencing file, else
  //    the unique same-language definition; unresolved stubs shared by several files get
  //    per-file ids (graphify `_disambiguate_colliding_node_ids`). ──
  const stubOrigins = new Map<string, Set<string>>();
  for (const n of nodes) {
    if (n.source_file || n.type === "external") continue;
    const o = (n as GNode & { origin_file?: string }).origin_file;
    if (!o) continue;
    let set = stubOrigins.get(n.id);
    if (!set) stubOrigins.set(n.id, (set = new Set()));
    set.add(o);
  }
  const importedByLabel = (file: string, labelName: string) => {
    const fnid = fileNodeOf.get(file) ?? makeId(fileStem(file));
    for (const t of symbolImports.get(fnid) ?? []) if (byId.get(t)?.label.replace(/\(\)$/, "") === labelName) return t;
    return undefined;
  };
  const variantIds = new Set(edges.filter((e) => e.relation === "case_of").map((e) => e.target));
  const remap = new Map<string, string>();
  for (const [id, origins] of stubOrigins) {
    const n = byId.get(id)!;
    const fam = langFamily([...origins][0]);
    const real = (labelIndex.get(n.label) ?? []).filter(
      (c) => !methodIds.has(c) && !variantIds.has(c) && langFamily(byId.get(c)?.source_file) === fam,
    );
    if (real.length === 1) remap.set(id, real[0]!);
  }
  const perFileStub = new Map<string, string>(); // `${file}\0${stub}` → per-file stub id
  const newStubs: GNode[] = [];
  for (const e of edges) {
    const stub = byId.get(e.target);
    if (!stub || stub.source_file || stub.type === "external" || !stubOrigins.has(e.target)) continue;
    const imported = importedByLabel(e.source_file, stub.label);
    if (imported) {
      e.target = imported;
      continue;
    }
    if (remap.has(e.target)) continue;
    if (stubOrigins.get(e.target)!.size > 1) {
      const key = `${e.source_file}\0${e.target}`;
      let nid = perFileStub.get(key);
      if (!nid) {
        nid = makeId(e.source_file, stub.label);
        perFileStub.set(key, nid);
        newStubs.push({
          id: nid,
          label: stub.label,
          file_type: "code",
          source_file: "",
          source_location: "",
        });
      }
      e.target = nid;
    }
  }
  const referenced = new Set<string>();
  for (let i = edges.length - 1; i >= 0; i--) if (edges[i]!._rust_use_group) edges.splice(i, 1);
  for (const e of edges) {
    e.source = remap.get(e.source) ?? e.source;
    e.target = remap.get(e.target) ?? e.target;
    e._origin = "ast";
    referenced.add(e.source).add(e.target);
    delete e.target_file;
    delete e._rust_use_binding;
    delete e.import_name;
  }
  const finalNodes: GNode[] = [];
  for (const n of [...byId.values(), ...newStubs]) {
    if (remap.has(n.id)) continue;
    if (stubOrigins.has(n.id) && !referenced.has(n.id)) continue;
    delete (n as GNode & { origin_file?: string }).origin_file;
    n._origin = "ast";
    finalNodes.push(n);
  }
  return { nodes: finalNodes, edges };
}

/** Directory holding the nearest Cargo.toml above a .rs file (crate identity). */
const crateCache = new Map<string, string>();
function rustCrateRoot(file: string): string {
  const hit = crateCache.get(file);
  if (hit !== undefined) return hit;
  let d = dirOf(file);
  let found = "";
  for (;;) {
    if (existsSync(join(currentRoot, d, "Cargo.toml"))) {
      found = d;
      break;
    }
    if (!d) break;
    d = dirOf(d);
  }
  crateCache.set(file, found);
  return found;
}
let currentRoot = ".";
const lastSegmentRs = (s: string) => s.split("<")[0]!.split("::").pop()!.trim();
const lineOf = (e: GEdge) => Number(String(e.source_location ?? "L0").slice(1)) || 0;
const dirOf = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf("/")));
