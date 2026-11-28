// gitwildmatch patterns, ported from pathspec 1.1.1 (`GitIgnoreSpecPattern`, the
// "gitwildmatch" factory gitingest uses) plus gitingest's pattern and ignore-file helpers.

/** gitingest `DEFAULT_IGNORE_PATTERNS`, in source order. */
export const DEFAULT_IGNORE_PATTERNS: readonly string[] = [
  // Python
  "*.pyc",
  "*.pyo",
  "*.pyd",
  "__pycache__",
  ".pytest_cache",
  ".coverage",
  ".tox",
  ".nox",
  ".mypy_cache",
  ".ruff_cache",
  ".hypothesis",
  "poetry.lock",
  "Pipfile.lock",
  // JavaScript
  "node_modules",
  "bower_components",
  "package-lock.json",
  "yarn.lock",
  ".npm",
  ".yarn",
  ".pnpm-store",
  "bun.lock",
  "bun.lockb",
  // Java
  "*.class",
  "*.jar",
  "*.war",
  "*.ear",
  "*.nar",
  ".gradle/",
  "build/",
  ".settings/",
  ".classpath",
  "gradle-app.setting",
  "*.gradle",
  ".project",
  // C/C++
  "*.o",
  "*.obj",
  "*.dll",
  "*.dylib",
  "*.exe",
  "*.lib",
  "*.out",
  "*.a",
  "*.pdb",
  // Binary
  "*.bin",
  // Swift/Xcode
  ".build/",
  "*.xcodeproj/",
  "*.xcworkspace/",
  "*.pbxuser",
  "*.mode1v3",
  "*.mode2v3",
  "*.perspectivev3",
  "*.xcuserstate",
  "xcuserdata/",
  ".swiftpm/",
  // Ruby
  "*.gem",
  ".bundle/",
  "vendor/bundle",
  "Gemfile.lock",
  ".ruby-version",
  ".ruby-gemset",
  ".rvmrc",
  // Rust
  "Cargo.lock",
  "**/*.rs.bk",
  "target/",
  // Go
  "pkg/",
  // .NET/C#
  "obj/",
  "*.suo",
  "*.user",
  "*.userosscache",
  "*.sln.docstates",
  "*.nupkg",
  "bin/",
  // Version control
  ".git",
  ".svn",
  ".hg",
  ".gitignore",
  ".gitattributes",
  ".gitmodules",
  // Images and media
  "*.svg",
  "*.png",
  "*.jpg",
  "*.jpeg",
  "*.gif",
  "*.ico",
  "*.pdf",
  "*.mov",
  "*.mp4",
  "*.mp3",
  "*.wav",
  // Virtual environments
  "venv",
  ".venv",
  "env",
  ".env",
  "virtualenv",
  // IDEs and editors
  ".idea",
  ".vscode",
  ".vs",
  "*.swo",
  "*.swn",
  ".settings",
  "*.sublime-*",
  // Temporary and cache files
  "*.log",
  "*.bak",
  "*.swp",
  "*.tmp",
  "*.temp",
  ".cache",
  ".sass-cache",
  ".eslintcache",
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
  // Build directories and artifacts
  "build",
  "dist",
  "target",
  "out",
  "*.egg-info",
  "*.egg",
  "*.whl",
  "*.so",
  // Documentation
  "site-packages",
  ".docusaurus",
  ".next",
  ".nuxt",
  // Database
  "*.db",
  "*.sqlite",
  "*.sqlite3",
  // Minified files, source maps, Terraform, vendored dependencies
  "*.min.js",
  "*.min.css",
  "*.map",
  "*.tfstate*",
  "vendor/",
  // Gitingest
  "digest.txt",
];

class RangeError_ extends Error {}

const REGEX_SPECIAL = /[\\^$.*+?()[\]{}|/]/;
const reEscape = (c: string) => (REGEX_SPECIAL.test(c) ? `\\${c}` : c);

/** pathspec `_translate_segment_glob(pattern, "raise")`. */
function translateSegmentGlob(pattern: string): string {
  let escape = false;
  let regex = "";
  const chars = [...pattern];
  const end = chars.length;
  let i = 0;
  while (i < end) {
    const char = chars[i++]!;
    if (escape) {
      escape = false;
      regex += reEscape(char);
    } else if (char === "\\") {
      escape = true;
    } else if (char === "*") {
      regex += "[^/]*";
    } else if (char === "?") {
      regex += "[^/]";
    } else if (char === "[") {
      let j = i;
      if (j < end && (chars[j] === "!" || chars[j] === "^")) j++;
      if (j < end && chars[j] === "]") j++;
      while (j < end && chars[j] !== "]") j++;
      if (j >= end) throw new RangeError_(pattern);
      j++;
      let expr = "[";
      if (chars[i] === "!" || chars[i] === "^") {
        expr += "^";
        i++;
      }
      let body = chars
        .slice(i, j - 1)
        .join("")
        .replaceAll("\\", "\\\\");
      // A leading "]" is literal in POSIX/Python brackets but closes an empty class in JS.
      if (body.startsWith("]")) body = `\\]${body.slice(1)}`;
      expr += body.replaceAll("[", "\\[") + "]";
      regex += expr;
      i = j;
    } else {
      regex += reEscape(char);
    }
  }
  if (escape) throw new Error(`Escape character found with no next character to escape: ${pattern}`);
  return regex;
}

export interface CompiledPattern {
  source: string;
  regex: RegExp;
  include: boolean;
}

/** pathspec `GitIgnoreSpecPattern.pattern_to_regex`; returns null for no-op or invalid patterns. */
export function compilePattern(pattern: string): CompiledPattern | null {
  let p = pattern;
  if (!p.endsWith("\\ ")) p = p.trimEnd();
  if (!p || p.startsWith("#") || p === "/") return null;
  let include = true;
  if (p.startsWith("!")) {
    include = false;
    p = p.slice(1);
  }
  const segs = p.split("/");
  const isDir = segs.at(-1) === "";

  if (!segs[0]) segs.shift();
  else if (segs.length === 1 || (segs.length === 2 && !segs[1])) {
    if (segs[0] !== "**") segs.unshift("**");
  }
  if (segs.length === 0) return null; // pathspec raises GitIgnorePatternError
  if (!segs.at(-1)) segs[segs.length - 1] = "**";
  for (let i = segs.length - 1; i > 0; i--) if (segs[i - 1] === "**" && segs[i] === "**") segs.splice(i, 1);

  let regex: string;
  const n = segs.length;
  if (n === 1 && segs[0] === "**") regex = isDir ? "/" : ".";
  else if (n === 2 && segs[0] === "**" && segs[1] === "*") regex = ".";
  else if (n === 3 && segs[0] === "**" && segs[1] === "*" && segs[2] === "**") regex = "/";
  else {
    const out: string[] = [];
    let needSlash = false;
    const end = n - 1;
    try {
      segs.forEach((seg, i) => {
        if (seg === "**") {
          if (i === 0) out.push("^(?:.+/)?");
          else if (i < end) {
            out.push("(?:/.+)?");
            needSlash = true;
          } else out.push("/");
        } else {
          if (i === 0) out.push("^");
          if (needSlash) out.push("/");
          out.push(seg === "*" ? "[^/]+" : translateSegmentGlob(seg));
          if (i === end) out.push("(?:/|$)");
          needSlash = true;
        }
      });
    } catch {
      return null; // invalid range notation (git discards) or dangling escape
    }
    regex = out.join("");
  }
  try {
    return { source: pattern, regex: new RegExp(regex, "u"), include };
  } catch {
    try {
      return { source: pattern, regex: new RegExp(regex), include };
    } catch {
      return null;
    }
  }
}

/** pathspec `PathSpec.from_lines("gitwildmatch", lines)`: the last matching pattern decides. */
export class PathSpec {
  readonly patterns: CompiledPattern[];
  constructor(lines: Iterable<string>) {
    this.patterns = [];
    for (const line of lines) {
      if (!line) continue;
      const c = compilePattern(line);
      if (c) this.patterns.push(c);
    }
  }
  get size(): number {
    return this.patterns.length;
  }
  add(lines: Iterable<string>): void {
    for (const c of new PathSpec(lines).patterns) this.patterns.push(c);
    this.runs = undefined;
  }
  /** Runs of consecutive patterns with the same polarity, each merged into one alternation regex
   *  (evaluated natively); the last run that matches decides, exactly like last-pattern-wins. */
  private runs?: { regex: RegExp[]; include: boolean }[];
  private compiledRuns(): { regex: RegExp[]; include: boolean }[] {
    if (this.runs) return this.runs;
    const runs: { pats: CompiledPattern[]; include: boolean }[] = [];
    for (const p of this.patterns) {
      const last = runs.at(-1);
      if (last && last.include === p.include) last.pats.push(p);
      else runs.push({ pats: [p], include: p.include });
    }
    this.runs = runs.map(({ pats, include }) => {
      const uni = pats.filter((p) => p.regex.unicode);
      const rest = pats.filter((p) => !p.regex.unicode).map((p) => p.regex);
      let regex: RegExp[];
      try {
        regex = uni.length ? [new RegExp(uni.map((p) => `(?:${p.regex.source})`).join("|"), "u"), ...rest] : rest;
      } catch {
        regex = pats.map((p) => p.regex);
      }
      return { regex, include };
    });
    return this.runs;
  }
  match(file: string): boolean {
    return this.decide(file) ?? false;
  }
  /** What the last matching pattern says about `file` (true: ignored or included), undefined when none matches. */
  decide(file: string): boolean | undefined {
    let f = file;
    if (f.startsWith("/")) f = f.slice(1);
    else if (f.startsWith("./")) f = f.slice(2);
    const runs = this.compiledRuns();
    for (let i = runs.length - 1; i >= 0; i--) {
      const r = runs[i]!;
      if (r.regex.some((re) => re.test(f))) return r.include;
    }
    return undefined;
  }
}

const PATTERN_SPLIT = /[,\s]+/u;

/** gitingest `_parse_patterns`: split on commas/whitespace, normalise back-slashes, dedupe. */
export function parsePatterns(patterns: string | Iterable<string>): string[] {
  const list = typeof patterns === "string" ? [patterns] : [...patterns];
  const out = new Set<string>();
  for (const pat of list)
    for (const part of pat.trim().split(PATTERN_SPLIT)) if (part) out.add(part.replaceAll("\\", "/"));
  return [...out];
}

/** gitingest `process_patterns`: defaults + excludes, minus any pattern also given as an include. */
export function processPatterns(
  exclude?: string | Iterable<string>,
  include?: string | Iterable<string>,
): { ignore: string[]; include: string[] | null } {
  const ignore = new Set(DEFAULT_IGNORE_PATTERNS);
  if (exclude) for (const p of parsePatterns(exclude)) ignore.add(p);
  let inc: string[] | null = null;
  if (include) {
    const parsed = parsePatterns(include);
    if (parsed.length) {
      inc = parsed;
      for (const p of parsed) ignore.delete(p);
    }
  }
  return { ignore: [...ignore], include: inc };
}

/** `pathlib.PurePosixPath(...).as_posix()` normalisation: drop empty and "." segments. */
function posixJoin(...parts: string[]): string {
  const segs = parts.flatMap((p) => p.split("/")).filter((s) => s !== "" && s !== ".");
  return segs.length ? segs.join("/") : ".";
}

/** gitingest `_parse_ignore_file`: one ignore file → root-relative patterns. */
export function parseIgnoreFile(text: string, relDir: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r\n|\n|\r/)) {
    let line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    if (negated) line = line.slice(1);
    line = line.replace(/^\/+/, "");
    const body = posixJoin(relDir, line);
    out.push(negated ? `!${body}` : body);
  }
  return out;
}

export const IGNORE_FILES = [".gitignore", ".gitingestignore"] as const;
