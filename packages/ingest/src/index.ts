// Library entry: `ingest(source, opts)` → { summary, tree, content }, gitingest `ingest_async`.

import { realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { config } from "../../core/src/index.ts";
import {
  type Digest,
  type FsNode,
  type QueryInfo,
  MAX_FILE_SIZE,
  fileNode,
  formatNode,
  loadContents,
  loadIgnorePatterns,
  pyName,
  walkDirectory,
} from "./digest.ts";
import { PathSpec, processPatterns } from "./patterns.ts";
import { Auth, type Clone, type RemoteQuery, cloneRemote, isRemoteSource, parseRemote } from "./remote.ts";

export type { Digest } from "./digest.ts";
export type { RemoteQuery } from "./remote.ts";
export { Auth, parseRemote } from "./remote.ts";
export { countTokens, formatTokenCount } from "./tokens.ts";
export { DEFAULT_IGNORE_PATTERNS, PathSpec } from "./patterns.ts";

export interface IngestOptions {
  /** skip files larger than this many bytes (default 10 MiB) */
  maxFileSize?: number;
  /** gitwildmatch patterns; strings may hold several comma/space separated patterns */
  includePatterns?: string | string[];
  excludePatterns?: string | string[];
  branch?: string;
  tag?: string;
  /** also ingest files matched by .gitignore / .gitingestignore */
  includeGitignored?: boolean;
  includeSubmodules?: boolean;
  /** GitHub token; defaults to $AGENTKIT_INGEST_TOKEN or $GITHUB_TOKEN, then `gh auth token` when access fails */
  token?: string;
}

/** The text gitingest writes to `-o`: tree, blank line, file contents. */
export const formatDigest = (d: Digest) => `${d.tree}\n${d.content}`;

export async function ingest(source: string, opts: IngestOptions = {}): Promise<Digest> {
  let src = source.trim();
  if (src.endsWith(".git")) src = src.slice(0, -4);
  if (isRemoteSource(src)) {
    const { query, auth } = await parseRemote(
      src,
      opts.token || config("ingest", { token: undefined as string | undefined }, { token: "GITHUB_TOKEN" }).token,
    );
    return ingestRemote(query, auth, opts);
  }
  return run(null, src, opts);
}

/** Ingest an already parsed remote (exported for tests that clone from `file://`). */
export function ingestRemote(query: RemoteQuery, auth: Auth, opts: IngestOptions = {}): Promise<Digest> {
  return run({ query, auth }, "", opts);
}

async function run(
  remote: { query: RemoteQuery; auth: Auth } | null,
  src: string,
  opts: IngestOptions,
): Promise<Digest> {
  const { ignore, include } = processPatterns(opts.excludePatterns, opts.includePatterns);
  const ignoreSpec = new PathSpec(ignore);
  const includeSpec = include ? new PathSpec(include) : null;

  let root: string;
  let target: string;
  let info: QueryInfo;
  let blob = false;
  let clone: Clone | undefined;

  if (remote) {
    const { query, auth } = remote;
    if (opts.tag) {
      query.tag = opts.tag;
      query.commit = undefined;
    }
    if (opts.branch) {
      query.branch = opts.branch;
      query.commit = undefined;
    }
    if (query.tag) query.branch = undefined;
    clone = await cloneRemote(query, auth, {
      ignore: ignoreSpec,
      include: includeSpec,
      includeGitignored: !!opts.includeGitignored,
      includeSubmodules: !!opts.includeSubmodules,
    });
    root = clone.localPath;
    const sub = query.subpath.replace(/^\/+|\/+$/g, "");
    target = sub ? join(root, sub) : root;
    blob = query.type === "blob";
    info = { ...query, commit: clone.commit };
  } else {
    root = resolve(src);
    root = await realpath(root).catch(() => root);
    target = root;
    info = {
      slug: src === "." ? pyName(root) : src.replace(/^\/+|\/+$/g, ""),
      subpath: "/",
    };
  }

  try {
    if (!opts.includeGitignored) ignoreSpec.add(await loadIgnorePatterns(root, ignoreSpec));
    const st = await stat(target).catch(() => null);
    if (!st) throw new Error(`${info.slug} cannot be found`);
    let node: FsNode;
    if (blob || st.isFile()) {
      if (!st.isFile()) throw new Error(`Path ${target} is not a file`);
      node = await fileNode(target, blob ? root : target);
      if (!blob) node.pathStr = node.name; // gitingest prints "FILE: ." here
    } else {
      node = await walkDirectory(target, {
        root,
        ignore: ignoreSpec,
        include: includeSpec,
        maxFileSize: opts.maxFileSize ?? MAX_FILE_SIZE,
      });
    }
    await loadContents(node);
    return await formatNode(node, info);
  } finally {
    await clone?.cleanup();
  }
}
