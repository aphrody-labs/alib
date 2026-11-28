// Module resolution for imports: JS/TS (relative, tsconfig paths/baseUrl, workspace packages),
// Python (dotted modules, relative imports), Rust (`mod`), C (`#include "x"`).
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";

const JS_EXTS = [".ts", ".tsx", ".mts", ".cts", ".svelte", ".ejs", ".js", ".jsx", ".mjs", ".cjs"];
const JS_INDEX = ["index.ts", "index.tsx", "index.mts", "index.js", "index.jsx", "index.mjs", "index.cjs"];

const isFile = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};
const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Resolve a path-like JS import target to an on-disk file (graphify `_resolve_js_import_path`). */
export function resolveJsPath(candidate: string): string | null {
  candidate = normalize(candidate);
  if (isFile(candidate)) return candidate;
  if (candidate.endsWith(".js")) {
    for (const e of [".ts", ".tsx"]) if (isFile(candidate.slice(0, -3) + e)) return candidate.slice(0, -3) + e;
  } else if (candidate.endsWith(".jsx") && isFile(candidate.slice(0, -4) + ".tsx"))
    return candidate.slice(0, -4) + ".tsx";
  else if (candidate.endsWith(".mjs") && isFile(candidate.slice(0, -4) + ".mts"))
    return candidate.slice(0, -4) + ".mts";
  for (const e of JS_EXTS) if (isFile(candidate + e)) return candidate + e;
  if (isDir(candidate)) for (const i of JS_INDEX) if (isFile(join(candidate, i))) return join(candidate, i);
  return null;
}

function readJson(p: string): any {
  try {
    const text = readFileSync(p, "utf8");
    try {
      return JSON.parse(text);
    } catch {
      return Bun.JSONC.parse(text);
    }
  } catch {
    return null;
  }
}

type Tsconfig = {
  dir: string;
  base: string | null;
  paths: [string, string[]][];
};
const tsconfigCache = new Map<string, Tsconfig | null>();

function loadTsconfig(file: string, depth = 0): Tsconfig | null {
  if (tsconfigCache.has(file)) return tsconfigCache.get(file)!;
  const data = readJson(file);
  let out: Tsconfig | null = null;
  if (data && typeof data === "object") {
    const dir = dirname(file);
    let parent: Tsconfig | null = null;
    const ext = Array.isArray(data.extends) ? data.extends.at(-1) : data.extends;
    if (typeof ext === "string" && ext.startsWith(".") && depth < 8) {
      let p = join(dir, ext);
      if (!isFile(p) && isFile(p + ".json")) p += ".json";
      parent = isFile(p) ? loadTsconfig(p, depth + 1) : null;
    }
    const co = data.compilerOptions ?? {};
    const base = typeof co.baseUrl === "string" ? join(dir, co.baseUrl) : (parent?.base ?? null);
    const pathsBase = base ?? dir;
    const paths: [string, string[]][] =
      co.paths && typeof co.paths === "object"
        ? Object.entries(co.paths as Record<string, string[]>).map(([k, v]) => [
            k,
            (Array.isArray(v) ? v : []).map((t) => join(pathsBase, t)),
          ])
        : (parent?.paths ?? []);
    out = { dir, base, paths };
  }
  tsconfigCache.set(file, out);
  return out;
}

const nearestCache = new Map<string, string | null>();
function nearest(dir: string, names: string[]): string | null {
  const key = `${dir}\0${names.join(",")}`;
  if (nearestCache.has(key)) return nearestCache.get(key)!;
  let found: string | null = null;
  for (let d = dir; ;) {
    for (const n of names) if (isFile(join(d, n))) found ??= join(d, n);
    if (found) break;
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  nearestCache.set(key, found);
  return found;
}

function resolveAlias(raw: string, startDir: string): string | null {
  const cfgPath = nearest(startDir, ["tsconfig.json", "jsconfig.json"]);
  const cfg = cfgPath ? loadTsconfig(cfgPath) : null;
  if (!cfg) return null;
  for (const [pat, targets] of cfg.paths) {
    const star = pat.indexOf("*");
    let rest: string | null = null;
    if (star < 0) rest = raw === pat ? "" : null;
    else if (raw.startsWith(pat.slice(0, star)) && raw.endsWith(pat.slice(star + 1)) && raw.length >= pat.length - 1)
      rest = raw.slice(star, raw.length - (pat.length - star - 1));
    if (rest === null) continue;
    for (const t of targets) {
      const hit = resolveJsPath(t.replace("*", rest));
      if (hit) return hit;
    }
  }
  if (cfg.base) {
    const hit = resolveJsPath(join(cfg.base, raw));
    if (hit) return hit;
  }
  return null;
}

type Workspace = Map<string, string>; // package name -> dir
const workspaceCache = new Map<string, Workspace>();

function workspaceFor(startDir: string): Workspace {
  // The outermost package.json declaring `workspaces` above startDir.
  let rootPkg: string | null = null;
  for (let d = startDir; ;) {
    const p = join(d, "package.json");
    if (isFile(p) && readJson(p)?.workspaces) rootPkg = p;
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  const key = rootPkg ?? "";
  const hit = workspaceCache.get(key);
  if (hit) return hit;
  const ws: Workspace = new Map();
  if (rootPkg) {
    const root = dirname(rootPkg);
    const data = readJson(rootPkg);
    const pats: string[] = Array.isArray(data.workspaces) ? data.workspaces : (data.workspaces?.packages ?? []);
    for (const pat of pats) {
      for (const m of new Bun.Glob(`${pat.replace(/\/+$/, "")}/package.json`).scanSync({
        cwd: root,
        onlyFiles: true,
      })) {
        if (m.includes("node_modules")) continue;
        const name = readJson(join(root, m))?.name;
        if (typeof name === "string") ws.set(name, dirname(join(root, m)));
      }
    }
  }
  workspaceCache.set(key, ws);
  return ws;
}

function packageEntry(dir: string, sub: string): string | null {
  const pkg = readJson(join(dir, "package.json")) ?? {};
  const pick = (v: unknown): string | null => {
    if (typeof v === "string") return v;
    if (v && typeof v === "object") {
      for (const k of ["bun", "import", "default", "require", "types", "node"]) {
        const r = pick((v as Record<string, unknown>)[k]);
        if (r) return r;
      }
    }
    return null;
  };
  const exp = pkg.exports;
  if (exp && typeof exp === "object" && !Array.isArray(exp)) {
    const key = sub ? `./${sub}` : ".";
    const target = pick(exp[key]) ?? (sub ? null : pick(exp));
    if (target) {
      const hit = resolveJsPath(join(dir, target));
      if (hit) return hit;
    }
  } else if (typeof exp === "string" && !sub) {
    const hit = resolveJsPath(join(dir, exp));
    if (hit) return hit;
  }
  if (sub) return resolveJsPath(join(dir, sub)) ?? resolveJsPath(join(dir, "src", sub));
  for (const k of ["module", "main"])
    if (typeof pkg[k] === "string") {
      const hit = resolveJsPath(join(dir, pkg[k]));
      if (hit) return hit;
    }
  return resolveJsPath(join(dir, "src", "index")) ?? resolveJsPath(join(dir, "index"));
}

function resolveWorkspace(raw: string, startDir: string): string | null {
  const ws = workspaceFor(startDir);
  if (!ws.size) return null;
  const parts = raw.split("/");
  const name = raw.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
  const dir = ws.get(name);
  if (!dir) return null;
  return packageEntry(dir, parts.slice(raw.startsWith("@") ? 2 : 1).join("/"));
}

/** Resolve a JS/TS specifier imported from `fromAbs` to an on-disk file, or null for external packages. */
export function resolveJsModule(raw: string, fromAbs: string): string | null {
  const startDir = dirname(fromAbs);
  if (raw.startsWith(".") || raw.startsWith("/")) {
    const spec = raw.split("#")[0]!.split("?")[0]!;
    return resolveJsPath(raw.startsWith("/") ? spec : join(startDir, spec));
  }
  return resolveAlias(raw, startDir) ?? resolveWorkspace(raw, startDir);
}

/** `ref` stub id seed for an unresolved specifier: the package root (`@scope/pkg` or `pkg`). */
export function packageRoot(raw: string): string {
  const parts = raw.split("/");
  return raw.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

/** Resolve a Python `import a.b` / `from .x import y` module to a file under root. */
export function resolvePyModule(module: string, fromAbs: string, root: string): string | null {
  let level = 0;
  while (module[level] === ".") level++;
  const dotted = module.slice(level);
  const segs = dotted ? dotted.split(".") : [];
  const bases: string[] = [];
  if (level > 0) {
    let base = dirname(fromAbs);
    for (let i = 1; i < level; i++) base = dirname(base);
    bases.push(base);
  } else {
    bases.push(root, join(root, "src"), dirname(fromAbs));
    // package roots: walk up while __init__.py exists
    let d = dirname(fromAbs);
    while (isFile(join(d, "__init__.py")) && d.startsWith(root)) d = dirname(d);
    bases.push(d);
  }
  for (const b of bases) {
    const p = join(b, ...segs);
    if (segs.length && isFile(`${p}.py`)) return `${p}.py`;
    if (isFile(join(p, "__init__.py"))) return join(p, "__init__.py");
  }
  return null;
}

export const relPosix = (root: string, abs: string) => relative(root, abs).split("\\").join("/");
export const exists = existsSync;
