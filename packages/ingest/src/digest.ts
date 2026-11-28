// Directory walk, file reading and digest formatting: gitingest `ingestion.py`,
// `schemas/filesystem.py` and `output_formatter.py`.

import { lstat, readdir, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { processNotebook } from "./notebook.ts";
import { IGNORE_FILES, PathSpec, parseIgnoreFile } from "./patterns.ts";
import { estimateTokens } from "./tokens.ts";

export const MAX_FILE_SIZE = 10 * 1024 * 1024;
export const MAX_DIRECTORY_DEPTH = 20;
export const MAX_FILES = 10_000;
export const MAX_TOTAL_SIZE_BYTES = 500 * 1024 * 1024;
const SEPARATOR = "=".repeat(48);
const CHUNK_SIZE = 1024;
const READ_CONCURRENCY = 64;

export type NodeType = "DIRECTORY" | "FILE" | "SYMLINK";

export interface FsNode {
  name: string;
  type: NodeType;
  /** path relative to the ingestion root (repo root or local directory) */
  pathStr: string;
  path: string;
  size: number;
  fileCount: number;
  dirCount: number;
  depth: number;
  children: FsNode[];
  content?: string;
  /** basename of the symlink target */
  linkName?: string;
}

/** What the summary header needs (gitingest `IngestionQuery` subset). */
export interface QueryInfo {
  slug: string;
  userName?: string;
  repoName?: string;
  branch?: string;
  tag?: string;
  commit?: string;
  subpath: string;
}

export interface WalkOptions {
  /** absolute ingestion root; pattern paths are relative to it */
  root: string;
  ignore: PathSpec;
  include: PathSpec | null;
  maxFileSize: number;
}

/** `pathlib.PurePath(p).name` */
export function pyName(p: string): string {
  const segs = p.split("/").filter((s) => s !== "" && s !== ".");
  return segs.at(-1) ?? "";
}

const rel = (root: string, p: string) => (p === root ? "." : p.slice(root.length + 1));

/** gitingest `load_ignore_patterns` for .gitignore and .gitingestignore. Directories the walk would
 *  skip are pruned: patterns from inside them are prefixed with their path and cannot match elsewhere. */
export async function loadIgnorePatterns(root: string, ignore: PathSpec): Promise<string[]> {
  const found: Record<(typeof IGNORE_FILES)[number], string[]> = {
    ".gitignore": [],
    ".gitingestignore": [],
  };
  if (
    !(await stat(root).then(
      (s) => s.isDirectory(),
      () => false,
    ))
  )
    return [];
  const spec = new PathSpec(ignore.patterns.map((p) => p.source));
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const relDir = rel(root, dir);
    for (const name of IGNORE_FILES) {
      const e = entries.find((d) => d.name === name && d.isFile());
      if (!e) continue;
      const pats = parseIgnoreFile(await Bun.file(join(dir, name)).text(), relDir === "." ? "" : relDir);
      found[name].push(...pats);
      spec.add(pats);
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = join(dir, e.name);
      if (spec.match(rel(root, p))) continue;
      await walk(p);
    }
  };
  await walk(root);
  return [...found[".gitignore"], ...found[".gitingestignore"]];
}

interface Stats {
  totalFiles: number;
  totalSize: number;
}

function limitExceeded(stats: Stats, depth: number): boolean {
  return depth > MAX_DIRECTORY_DEPTH || stats.totalFiles >= MAX_FILES || stats.totalSize >= MAX_TOTAL_SIZE_BYTES;
}

function sortKey(n: FsNode): [number, string] {
  const name = n.name.toLowerCase();
  if (n.type === "FILE") {
    if (name === "readme" || name.startsWith("readme.")) return [0, name];
    return [name.startsWith(".") ? 2 : 1, name];
  }
  return [name.startsWith(".") ? 4 : 3, name];
}

/** Python str ordering (by code point, not UTF-16 unit). */
function cmpCodePoints(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(i)!;
    if (x !== y) return x - y;
    if (x > 0xffff) i++;
  }
  return a.length - b.length;
}

function sortChildren(node: FsNode): void {
  const keyed = node.children.map((c) => [sortKey(c), c] as const);
  keyed.sort(([a], [b]) => a[0] - b[0] || cmpCodePoints(a[1], b[1]));
  node.children = keyed.map(([, c]) => c);
}

function newNode(type: NodeType, path: string, root: string, depth: number, size = 0): FsNode {
  return {
    name: pyName(path),
    type,
    pathStr: rel(root, path),
    path,
    size,
    fileCount: type === "DIRECTORY" ? 0 : 1,
    dirCount: 0,
    depth,
    children: [],
  };
}

async function processNode(node: FsNode, opts: WalkOptions, stats: Stats): Promise<void> {
  if (limitExceeded(stats, node.depth)) return;
  let entries;
  try {
    entries = await readdir(node.path, { withFileTypes: true });
  } catch {
    return;
  }
  type Kind = "symlink" | "file" | "dir" | "other";
  const kinds = await Promise.all(
    entries.map(
      async (
        e,
      ): Promise<{
        path: string;
        relPath: string;
        kind: Kind;
        size: number;
        isDir: boolean;
      }> => {
        const path = join(node.path, e.name);
        const relPath = rel(opts.root, path);
        let kind: Kind = e.isSymbolicLink() ? "symlink" : e.isFile() ? "file" : e.isDirectory() ? "dir" : "other";
        if (kind === "other" && !e.isFIFO() && !e.isSocket() && !e.isBlockDevice() && !e.isCharacterDevice()) {
          const s = await lstat(path).catch(() => null);
          if (s) kind = s.isSymbolicLink() ? "symlink" : s.isFile() ? "file" : s.isDirectory() ? "dir" : "other";
        }
        let size = 0;
        let isDir = kind === "dir";
        if (kind === "file") size = (await stat(path).catch(() => null))?.size ?? 0;
        else if (kind === "symlink") isDir = (await stat(path).catch(() => null))?.isDirectory() ?? false;
        return { path, relPath, kind, size, isDir };
      },
    ),
  );
  for (const k of kinds) {
    if (opts.ignore.size && opts.ignore.match(k.relPath)) continue;
    if (opts.include && !k.isDir && !opts.include.match(k.relPath)) continue;
    if (k.kind === "symlink") {
      const child = newNode("SYMLINK", k.path, opts.root, node.depth + 1);
      child.linkName = pyName(await readlink(k.path).catch(() => ""));
      stats.totalFiles++;
      node.children.push(child);
      node.fileCount++;
    } else if (k.kind === "file") {
      if (k.size > opts.maxFileSize) continue;
      if (stats.totalFiles + 1 > MAX_FILES) continue;
      if (stats.totalSize + k.size > MAX_TOTAL_SIZE_BYTES) continue;
      stats.totalFiles++;
      stats.totalSize += k.size;
      node.children.push(newNode("FILE", k.path, opts.root, node.depth + 1, k.size));
      node.size += k.size;
      node.fileCount++;
    } else if (k.kind === "dir") {
      const child = newNode("DIRECTORY", k.path, opts.root, node.depth + 1);
      await processNode(child, opts, stats);
      if (!child.children.length) continue;
      node.children.push(child);
      node.size += child.size;
      node.fileCount += child.fileCount;
      node.dirCount += 1 + child.dirCount;
    }
  }
  sortChildren(node);
}

/** Walk `dir` (inside `opts.root`) into a gitingest node tree. */
export async function walkDirectory(dir: string, opts: WalkOptions): Promise<FsNode> {
  const root = newNode("DIRECTORY", dir, opts.root, 0);
  await processNode(root, opts, { totalFiles: 0, totalSize: 0 });
  return root;
}

export async function fileNode(path: string, root: string): Promise<FsNode> {
  const s = await stat(path);
  const node = newNode("FILE", path, root, 0, s.size);
  return node;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Drop a multi-byte UTF-8 sequence cut off by the 1 KiB sniffing window. gitingest itself
 *  reports such text files as "[Binary file]"; that is a bug, not behaviour worth copying. */
function trimPartialUtf8(chunk: Uint8Array): Uint8Array {
  for (let back = 1; back <= Math.min(3, chunk.length); back++) {
    const b = chunk[chunk.length - back]!;
    if (b >= 0x80 && b < 0xc0) continue; // continuation byte
    if (b >= 0xc0) {
      const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2;
      if (back < need) return chunk.subarray(0, chunk.length - back);
    }
    break;
  }
  return chunk;
}

function decodes(b: Uint8Array): boolean {
  try {
    utf8.decode(b);
    return true;
  } catch {
    return false;
  }
}

/** Python text-mode read: strict UTF-8, universal newlines. */
const universalNewlines = (s: string) => s.replace(/\r\n?/g, "\n");

/** gitingest `FileSystemNode.content`. */
export async function readContent(node: FsNode): Promise<string> {
  if (node.type === "SYMLINK") return "";
  if (node.type === "DIRECTORY") throw new Error("Cannot read content of a directory node");
  let bytes: Uint8Array;
  try {
    bytes = await Bun.file(node.path).bytes();
  } catch {
    return "Error reading file";
  }
  if (node.path.endsWith(".ipynb") && pyName(node.path) !== ".ipynb") {
    try {
      return processNotebook(universalNewlines(new TextDecoder().decode(bytes)));
    } catch (e) {
      return `Error processing notebook: ${(e as Error).message}`;
    }
  }
  if (bytes.length === 0) return "[Empty file]";
  let chunk = bytes.subarray(0, CHUNK_SIZE);
  if (bytes.length > CHUNK_SIZE) chunk = trimPartialUtf8(chunk);
  if (!decodes(chunk)) return "[Binary file]";
  try {
    return universalNewlines(utf8.decode(bytes));
  } catch (e) {
    return `Error reading file with 'utf-8': ${(e as Error).message}`;
  }
}

function collectFiles(node: FsNode, out: FsNode[] = []): FsNode[] {
  if (node.type === "DIRECTORY") for (const c of node.children) collectFiles(c, out);
  else out.push(node);
  return out;
}

/** Read every file under `node` concurrently. */
export async function loadContents(node: FsNode): Promise<void> {
  const files = collectFiles(node);
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const f = files[next++]!;
      f.content = await readContent(f);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, files.length) }, worker));
}

function contentString(node: FsNode): string {
  const header = `${node.type}: ${node.pathStr}` + (node.type === "SYMLINK" ? ` -> ${node.linkName}` : "");
  return [SEPARATOR, header, SEPARATOR, node.content ?? ""].join("\n") + "\n\n";
}

function gatherContents(node: FsNode): string {
  if (node.type !== "DIRECTORY") return contentString(node);
  return node.children.map(gatherContents).join("\n");
}

function treeStructure(q: QueryInfo, node: FsNode, prefix = "", isLast = true): string {
  if (!node.name) node.name = q.slug;
  let name = node.name;
  if (node.type === "DIRECTORY") name += "/";
  else if (node.type === "SYMLINK") name += ` -> ${node.linkName}`;
  let out = `${prefix}${isLast ? "└── " : "├── "}${name}\n`;
  if (node.type === "DIRECTORY" && node.children.length) {
    const p = prefix + (isLast ? "    " : "│   ");
    node.children.forEach((c, i) => (out += treeStructure(q, c, p, i === node.children.length - 1)));
  }
  return out;
}

function summaryPrefix(q: QueryInfo, singleFile: boolean): string {
  const parts: string[] = [];
  parts.push(q.userName ? `Repository: ${q.userName}/${q.repoName}` : `Directory: ${q.slug}`);
  if (q.tag) parts.push(`Tag: ${q.tag}`);
  else if (q.branch && q.branch !== "main" && q.branch !== "master") parts.push(`Branch: ${q.branch}`);
  if (q.commit) parts.push(`Commit: ${q.commit}`);
  if (q.subpath !== "/" && !singleFile) parts.push(`Subpath: ${q.subpath}`);
  return parts.join("\n") + "\n";
}

/** Python `str.splitlines()` line count. */
function countLines(s: string): number {
  if (!s) return 0;
  const parts = s.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (parts.at(-1) === "") parts.pop();
  return parts.length;
}

export interface Digest {
  summary: string;
  tree: string;
  content: string;
}

/** gitingest `format_node`. Contents must already be loaded. */
export async function formatNode(node: FsNode, q: QueryInfo): Promise<Digest> {
  const single = node.type === "FILE";
  let summary = summaryPrefix(q, single);
  if (node.type === "DIRECTORY") summary += `Files analyzed: ${node.fileCount}\n`;
  else if (single) {
    summary += `File: ${node.name}\n`;
    summary += `Lines: ${countLines(node.content ?? "").toLocaleString("en-US")}\n`;
  }
  const tree = "Directory structure:\n" + treeStructure(q, node);
  const content = gatherContents(node);
  const tokens = await estimateTokens(tree + content);
  if (tokens) summary += `\nEstimated tokens: ${tokens}`;
  return { summary, tree, content };
}
