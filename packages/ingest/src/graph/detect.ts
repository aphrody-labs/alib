// File discovery and classification (graphify/detect.py): walk the scan root, prune noise dirs,
// honour .gitignore / .graphifyignore / .git/info/exclude, drop secrets, classify by extension.
import { readdirSync, readFileSync, statSync, existsSync, lstatSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { PathSpec } from "../patterns.ts";
import { basename, extname } from "./ids.ts";

export type FileType = "code" | "document" | "paper" | "image" | "video";

export const CODE_EXTENSIONS = new Set(
  ".py .ts .tsx .mts .cts .js .jsx .mjs .cjs .ejs .ets .go .rs .vb .cbl .cob .cobol .cpy .java .groovy .gradle .cpp .cc .cxx .c .h .hpp .cu .cuh .metal .rb .rake .swift .kt .kts .cs .scala .php .lua .luau .toc .zig .ps1 .psm1 .psd1 .ex .exs .m .mm .ml .mli .jl .vue .svelte .astro .dart .v .sv .svh .vh .sql .r .f .F .f90 .F90 .f95 .F95 .f03 .F03 .f08 .F08 .pas .pp .dpr .dpk .lpr .inc .dfm .lfm .lpk .sh .bash .json .yaml .yml .tf .tfvars .hcl .dm .dme .dmi .dmm .dmf .sln .slnx .csproj .fsproj .vbproj .xaml .razor .cshtml .cls .trigger .lisp .cl .lsp .asd .robot .resource .sol .erl .hrl .escript".split(
    " ",
  ),
);
export const DOC_EXTENSIONS = new Set([
  ".md",
  ".mdx",
  ".qmd",
  ".skill",
  ".txt",
  ".rst",
  ".html",
  ".j2",
  ".jinja",
  ".jinja2",
]);
const PAPER_EXTENSIONS = new Set([".pdf"]);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);
const OFFICE_EXTENSIONS = new Set([".docx", ".xlsx"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v", ".mp3", ".wav", ".m4a", ".ogg"]);
const BINARY_MEDIA = new Set([...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS].filter((e) => e !== ".svg"));

export const CORPUS_WARN_THRESHOLD = 50_000;
const CORPUS_UPPER_THRESHOLD = 500_000;
const FILE_COUNT_UPPER = 500;

const SKIP_DIRS = new Set([
  "venv",
  ".venv",
  "node_modules",
  "__pycache__",
  ".git",
  "dist",
  "build",
  "target",
  "site-packages",
  "lib64",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".nox",
  ".eggs",
  "graphify-out",
  "lcov-report",
  "visual-tests",
  "visual-test",
  "__snapshots__",
  "storybook-static",
  "dist-protected",
  ".next",
  ".nuxt",
  ".turbo",
  ".angular",
  ".idea",
  ".cache",
  ".parcel-cache",
  ".svelte-kit",
  ".terraform",
  ".serverless",
  ".graphify",
  ".obsidian",
  ".smart-env",
  ".worktrees",
]);
const SKIP_FILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "poetry.lock",
  "Gemfile.lock",
  "composer.lock",
  "go.sum",
  "go.work.sum",
  ".graphifyinclude",
]);
const MANIFEST_NAMES = new Set(["pyproject.toml", "cargo.toml", "go.mod", "pom.xml", "apm.yml", "apm.yaml"]);

function isNoiseDir(name: string, parent: string): boolean {
  if (SKIP_DIRS.has(name) || name.endsWith("_venv") || name.endsWith(".egg-info")) return true;
  const dir = join(parent, name);
  if (name === "env" || name === ".env" || name.endsWith("_env"))
    return existsSync(join(dir, "pyvenv.cfg")) || existsSync(join(dir, "bin", "activate"));
  if (name === "coverage")
    return (
      existsSync(join(dir, "lcov.info")) ||
      existsSync(join(dir, "coverage-final.json")) ||
      existsSync(join(dir, "lcov-report"))
    );
  if (name === "out") return safeList(dir).some((f) => /\.(js\.map|class|d\.ts)$/.test(f) || f === "index.html");
  if (name === "obj") return safeList(dir).some((f) => f.endsWith(".nuget.g.props") || f === "project.assets.json");
  if (name === "snapshots") return basename(parent) === "__tests__" || safeList(dir).some((f) => f.endsWith(".snap"));
  if (name === "worktrees" && basename(parent).startsWith(".")) return true;
  if (name === "graphify" && basename(parent) === "skills" && basename(join(parent, "..")).startsWith(".")) return true;
  return false;
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

// ── sensitive files ──────────────────────────────────────────────────────────
const CREDENTIAL_DIRS = new Set([".ssh", ".gnupg", ".aws", ".gcloud"]);
const AMBIGUOUS_SENSITIVE_DIRS = new Set(["secrets", ".secrets", "credentials"]);
const SENSITIVE_PATTERNS = [
  /(^|[\\/])\.(env|envrc)(\.|$)/i,
  /\.(pem|key|p12|pfx|cert|crt|der|p8)$/i,
  /(^|[^A-Za-z0-9])(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.pub)?$/i,
  /^secring(\.(gpg|pgp))?$/i,
  /(\.netrc|\.pgpass|\.htpasswd|\.npmrc|\.pypirc|\.git-credentials|\.boto)$/i,
];
const KEYWORD_PATTERNS = [
  /(?<![a-zA-Z0-9])(credential|secret|passwd|password|private_key)s?(?![a-zA-Z])/gi,
  /(?<![a-zA-Z0-9])tokens?(?![a-zA-Z])/gi,
  /(?<![a-zA-Z0-9])service[._-]?account(?![a-zA-Z])/gi,
];
const PROSE_EXTS = new Set([".md", ".markdown", ".rst", ".org", ".adoc", ".tex"]);
const SECRET_PRONE_DATA = new Set([
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".config",
  ".xml",
  ".properties",
  ".env",
  ".txt",
  ".tfvars",
]);

const stemOf = (name: string) => {
  const i = name.lastIndexOf(".");
  const s = i > 0 ? name.slice(0, i) : name;
  return s.replace(/^\.+/, "") || s;
};
const graphableSource = (rel: string) =>
  classifyFile(rel) === "code" && !SECRET_PRONE_DATA.has(extname(rel).toLowerCase());

function keywordHit(name: string): boolean {
  const stem = stemOf(name);
  for (const pat of KEYWORD_PATTERNS) {
    let hit = false;
    for (const m of stem.matchAll(pat)) {
      hit = true;
      if (m.index! + m[0].length === stem.length) return true;
    }
    if (hit && stem.split(/[-_\s.]+/).filter(Boolean).length <= 2) return true;
  }
  return false;
}

function proseNote(name: string): boolean {
  if (!PROSE_EXTS.has(extname(name).toLowerCase())) return false;
  const stem = stemOf(name);
  if (/^tokens$/i.test(stem)) return true;
  return !KEYWORD_PATTERNS.some((p) => new RegExp(`^(?:${p.source})$`, "i").test(stem));
}

export function isSensitive(rel: string): boolean {
  const parts = rel.split("/");
  const parents = parts.slice(0, -1).map((p) => p.toLowerCase());
  if (parents.some((p) => CREDENTIAL_DIRS.has(p))) return true;
  if (parents.some((p) => AMBIGUOUS_SENSITIVE_DIRS.has(p)) && !graphableSource(rel)) return true;
  const name = parts.at(-1)!;
  const envTemplate = /\.(example|sample|template|dist)$/i.test(name) && /^\.(env|envrc)\./i.test(name);
  if (SENSITIVE_PATTERNS.some((p) => p.test(name)) && !envTemplate) return true;
  if (keywordHit(name)) return !(graphableSource(rel) || proseNote(name));
  return false;
}

// ── classification ───────────────────────────────────────────────────────────
const SHEBANG_INTERPRETERS = new Set([
  "python",
  "python3",
  "node",
  "bun",
  "deno",
  "bash",
  "sh",
  "zsh",
  "ruby",
  "perl",
  "php",
  "lua",
]);

export function classifyFile(rel: string, abs?: string): FileType | null {
  const name = basename(rel).toLowerCase();
  if (MANIFEST_NAMES.has(name)) return "code";
  if (name.endsWith(".blade.php")) return "code";
  const ext = extname(rel);
  const lower = ext.toLowerCase();
  if (!ext) return abs ? shebangType(abs) : null;
  if (CODE_EXTENSIONS.has(ext) || CODE_EXTENSIONS.has(lower)) return "code";
  if (PAPER_EXTENSIONS.has(lower))
    return rel.split("/").some((p) => /\.(imageset|xcassets|appiconset|colorset|launchimage)$/.test(p))
      ? null
      : "paper";
  if (IMAGE_EXTENSIONS.has(lower)) return "image";
  if (DOC_EXTENSIONS.has(lower)) return "document";
  if (OFFICE_EXTENSIONS.has(lower)) return "document";
  if (VIDEO_EXTENSIONS.has(lower)) return "video";
  return null;
}

function shebangType(abs: string): FileType | null {
  try {
    const fd = Bun.file(abs);
    if (fd.size === 0 || fd.size > 50_000_000) return null;
    const head = readFileSync(abs, { encoding: "latin1" }).slice(0, 256);
    const m = head.match(/^#!\s*(\S+)(?:\s+(\S+))?/);
    if (!m) return null;
    let interp = basename(m[1]!);
    if (interp === "env" && m[2]) interp = basename(m[2]);
    interp = interp.replace(/[\d.]+$/, "");
    return SHEBANG_INTERPRETERS.has(interp) || SHEBANG_INTERPRETERS.has(`${interp}3`) ? "code" : null;
  } catch {
    return null;
  }
}

// ── ignore files ─────────────────────────────────────────────────────────────
// gitwildmatch through ingest's PathSpec (pathspec port): one ignore file → one rule set relative to its directory.
type Rule = { base: string; spec: PathSpec };

export const parseIgnore = (text: string, base: string): Rule[] => [{ base, spec: new PathSpec(text.split(/\r?\n/)) }];

/** True when `absPath` is ignored; the last matching pattern of the last rule set that matches wins. */
export function ignoredBy(rules: Rule[], absPath: string, isDir: boolean): boolean {
  let ignored = false;
  for (const r of rules) {
    const rel = relative(r.base, absPath);
    if (!rel || rel.startsWith("..")) continue;
    ignored = r.spec.decide(isDir ? `${rel}/` : rel) ?? ignored;
  }
  return ignored;
}

function readIgnore(dir: string, gitignore: boolean): Rule[] {
  const rules: Rule[] = [];
  const names = gitignore ? [".gitignore", ".graphifyignore"] : [".graphifyignore"];
  for (const n of names) {
    const p = join(dir, n);
    if (existsSync(p)) rules.push(...parseIgnore(readFileSync(p, "utf8"), dir));
  }
  return rules;
}

function findVcsRoot(start: string): string | null {
  for (let d = start; ;) {
    if (existsSync(join(d, ".git"))) return d;
    const up = resolve(d, "..");
    if (up === d) return null;
    d = up;
  }
}

export type Detection = {
  files: Record<FileType, string[]>;
  total_files: number;
  total_words: number;
  needs_graph: boolean;
  warning: string | null;
  skipped_sensitive: string[];
  unclassified: string[];
  ignored: string[];
  pruned_noise_dirs: string[];
  scan_root: string;
};

export type DetectOptions = {
  gitignore?: boolean;
  excludes?: string[];
  followSymlinks?: boolean;
  outDir?: string;
  countWords?: boolean;
};

/** Walk `root`; returned paths are POSIX, relative to root. */
export function detect(rootIn: string, opts: DetectOptions = {}): Detection {
  const root = resolve(rootIn);
  const gitignore = opts.gitignore ?? true;
  const files: Record<FileType, string[]> = {
    code: [],
    document: [],
    paper: [],
    image: [],
    video: [],
  };
  const skipped: string[] = [];
  const unclassified: string[] = [];
  const ignored: string[] = [];
  const pruned: string[] = [];
  const outName = opts.outDir ? basename(opts.outDir) : "graphify-out";
  let words = 0;

  const base: Rule[] = [];
  if (gitignore) {
    const vcs = findVcsRoot(root);
    if (vcs) {
      const excl = join(vcs, ".git", "info", "exclude");
      if (existsSync(excl)) base.push(...parseIgnore(readFileSync(excl, "utf8"), vcs));
      // inherit ignore files of ancestors between the VCS root and the scan root
      for (let d = resolve(root, ".."); vcs !== root && d.startsWith(vcs); d = resolve(d, "..")) {
        base.unshift(...readIgnore(d, true));
        if (d === vcs) break;
      }
    }
  }
  for (const pat of opts.excludes ?? []) base.push(...parseIgnore(pat, root));

  const walk = (dir: string, rules: Rule[]) => {
    rules = [...rules, ...readIgnore(dir, gitignore)];
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const abs = join(dir, e.name);
      let isDir = e.isDirectory();
      let isFile = e.isFile();
      if (e.isSymbolicLink()) {
        if (!opts.followSymlinks) {
          try {
            const st = statSync(abs);
            if (st.isDirectory()) continue;
            isFile = st.isFile();
          } catch {
            continue;
          }
          if (!resolve(abs).startsWith(root)) continue;
        } else {
          try {
            const st = statSync(abs);
            isDir = st.isDirectory();
            isFile = st.isFile();
          } catch {
            continue;
          }
        }
      }
      const rel = relative(root, abs).split("\\").join("/");
      if (isDir) {
        if (e.name === outName || isNoiseDir(e.name, dir)) {
          pruned.push(`${rel}/`);
          continue;
        }
        if (ignoredBy(rules, abs, true)) {
          ignored.push(`${rel}/`);
          continue;
        }
        walk(abs, rules);
        continue;
      }
      if (!isFile || SKIP_FILES.has(e.name)) continue;
      if (ignoredBy(rules, abs, false)) {
        ignored.push(rel);
        continue;
      }
      if (isSensitive(rel)) {
        skipped.push(rel);
        continue;
      }
      const t = classifyFile(rel, abs);
      if (!t) {
        unclassified.push(rel);
        continue;
      }
      files[t].push(rel);
      if (opts.countWords !== false && !BINARY_MEDIA.has(extname(rel).toLowerCase())) words += countWords(abs);
    }
  };
  walk(root, base);
  for (const k of Object.keys(files) as FileType[]) files[k].sort();
  const total = Object.values(files).reduce((a, v) => a + v.length, 0);
  const needs = words >= CORPUS_WARN_THRESHOLD;
  const warning = !needs
    ? `Corpus is ~${words.toLocaleString("en-US")} words - fits in a single context window. You may not need a graph.`
    : words >= CORPUS_UPPER_THRESHOLD || total >= FILE_COUNT_UPPER
      ? `Large corpus: ${total} files · ~${words.toLocaleString("en-US")} words. Semantic extraction will be expensive (many Claude tokens). Consider running on a subfolder.`
      : null;
  return {
    files,
    total_files: total,
    total_words: words,
    needs_graph: needs,
    warning,
    skipped_sensitive: skipped,
    unclassified: unclassified.sort(),
    ignored: ignored.sort(),
    pruned_noise_dirs: pruned.sort(),
    scan_root: root,
  };
}

function countWords(abs: string): number {
  try {
    const st = lstatSync(abs);
    if (st.size > 20_000_000) return 0;
    const text = readFileSync(abs, "utf8");
    let n = 0;
    for (const _ of text.matchAll(/\S+/g)) n++;
    return n;
  } catch {
    return 0;
  }
}
