// Remote sources: URL parsing (gitingest `query_parser.py` + `utils/query_parser_utils.py`) and a
// lean partial clone: one shallow `--filter=blob:none` fetch for the trees, then one batched fetch
// of just the blobs the walk can keep, then a pathspec checkout of those paths.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_DIRECTORY_DEPTH } from "./digest.ts";
import { IGNORE_FILES, PathSpec } from "./patterns.ts";

export const KNOWN_GIT_HOSTS = [
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "gitea.com",
  "codeberg.org",
  "gist.github.com",
];

export interface RemoteQuery {
  host: string;
  userName: string;
  repoName: string;
  url: string;
  slug: string;
  subpath: string;
  type?: "tree" | "blob";
  branch?: string;
  tag?: string;
  commit?: string;
}

const PAT = /^(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59})$/;

export const isGithubHost = (url: string) => {
  try {
    return new URL(url).hostname.startsWith("github.");
  } catch {
    return false;
  }
};

export function isRemoteSource(source: string): boolean {
  return /^https?:\/\//i.test(source) || KNOWN_GIT_HOSTS.some((h) => source.includes(h));
}

const looksLikeGitHost = (h: string) => /^(git|gitlab|github)\./.test(h);
function validateHost(host: string): void {
  const h = host.toLowerCase();
  if (!KNOWN_GIT_HOSTS.includes(h) && !looksLikeGitHost(h)) throw new Error(`Unknown domain '${h}' in URL`);
}

function userAndRepo(path: string): [string, string] {
  const parts = path
    .toLowerCase()
    .replace(/^\/+|\/+$/g, "")
    .split("/");
  if (parts.length < 2) throw new Error(`Invalid repository URL '${path}'`);
  return [parts[0]!, parts[1]!];
}

async function repoExistsHttp(url: string, token?: string): Promise<boolean> {
  const headers: Record<string, string> = {};
  let target = url;
  if (token && isGithubHost(url)) {
    const u = new URL(url);
    const [owner, repo] = u.pathname.replace(/^\/|\/$/g, "").split("/");
    const api = u.hostname === "github.com" ? "https://api.github.com" : `https://${u.hostname}/api/v3`;
    target = `${api}/repos/${owner}/${repo}`;
    headers.Authorization = `Bearer ${token}`;
  }
  try {
    const res = await fetch(target, {
      method: "HEAD",
      headers,
      redirect: "follow",
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** gitingest `_normalise_source` → { host, path } */
async function normaliseSource(raw: string, token?: string): Promise<{ host: string; path: string }> {
  const s = decodeURIComponent(raw);
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(s);
  if (scheme) {
    if (!/^https?$/i.test(scheme[1]!)) throw new Error(`Invalid URL scheme '${scheme[1]!.toLowerCase()}' in URL`);
    const u = new URL(s);
    validateHost(u.host);
    return { host: u.host, path: u.pathname };
  }
  const first = s.split("/", 1)[0]!.toLowerCase();
  if (first.includes(".")) {
    validateHost(first);
    const u = new URL(`https://${s}`);
    return { host: u.host, path: u.pathname };
  }
  const [user, repo] = userAndRepo(s);
  for (const domain of KNOWN_GIT_HOSTS) {
    if (await repoExistsHttp(`https://${domain}/${user}/${repo}`, domain.startsWith("github.") ? token : undefined))
      return { host: domain, path: `/${s}` };
  }
  throw new Error(`Could not find a valid repository host for '${user}/${repo}'.`);
}

/** Token for a GitHub host: explicit/GITHUB_TOKEN first, else `gh auth token` on demand. */
export class Auth {
  private ghTried = false;
  constructor(
    public token: string | undefined,
    private host: string,
  ) {
    if (token && host.startsWith("github.") && !PAT.test(token))
      console.error("Warning: GitHub token does not look like a personal access token");
  }
  get applies(): boolean {
    return !!this.token && this.host.startsWith("github.");
  }
  /** Try `gh auth token` once; true if a new token was obtained. */
  async tryGh(): Promise<boolean> {
    if (this.token || this.ghTried || !this.host.startsWith("github.") || !Bun.which("gh")) return false;
    this.ghTried = true;
    const r = Bun.spawnSync(["gh", "auth", "token", "--hostname", this.host], {
      stderr: "ignore",
    });
    const t = r.stdout.toString().trim();
    if (r.exitCode === 0 && t) {
      this.token = t;
      return true;
    }
    return false;
  }
  /** Extra header passed through GIT_CONFIG_* so the token never shows up in argv. */
  env(): Record<string, string> {
    if (!this.applies) return {};
    const basic = Buffer.from(`x-oauth-basic:${this.token}`).toString("base64");
    return {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `http.https://${this.host}/.extraheader`,
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    };
  }
}

export class GitError extends Error {}

const AUTHISH =
  /could not read Username|Authentication failed|Repository not found|not found|terminal prompts disabled|403|401/i;

export async function git(
  args: string[],
  opts: {
    cwd?: string;
    auth?: Auth;
    stdin?: string;
    env?: Record<string, string>;
  } = {},
): Promise<string> {
  const run = async () => {
    const proc = Bun.spawn(["git", ...args], {
      cwd: opts.cwd,
      stdin: opts.stdin === undefined ? "ignore" : new TextEncoder().encode(opts.stdin),
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...Bun.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "",
        ...opts.auth?.env(),
        ...opts.env,
      },
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { out, err, code };
  };
  let r = await run();
  if (r.code !== 0 && opts.auth && AUTHISH.test(r.err) && (await opts.auth.tryGh())) r = await run();
  if (r.code !== 0) {
    if (AUTHISH.test(r.err) && /fetch|ls-remote/.test(args.join(" ")))
      throw new GitError("Repository not found. Make sure it is public or that you have provided a valid token.");
    throw new GitError(`Command failed: git ${args.join(" ")}\nError: ${r.err.trim()}`);
  }
  return r.out;
}

const isCommitHash = (s: string) => /^[0-9a-fA-F]{40}$/.test(s);

/** gitingest `parse_remote_repo`, resolving branch/tag names with a single `ls-remote`. */
export async function parseRemote(source: string, token?: string): Promise<{ query: RemoteQuery; auth: Auth }> {
  const { host, path } = await normaliseSource(source, token);
  const a = new Auth(token, host);
  const [user, repo] = userAndRepo(path);
  const url = `https://${host}/${user}/${repo}`;
  const query: RemoteQuery = {
    host,
    userName: user,
    repoName: repo,
    url,
    slug: `${user}-${repo}`,
    subpath: "/",
  };
  const parts = path
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .slice(2);
  if (parts[0] === "-") parts.shift(); // GitLab: /-/tree/<ref>
  if (!parts.length) return { query, auth: a };
  const kind = parts.shift()!;
  if (kind === "issues" || kind === "pull") {
    console.error(`Warning: Issues and pull requests are not yet supported: ${url}. Returning repository root.`);
    return { query, auth: a };
  }
  if (kind !== "tree" && kind !== "blob") throw new Error(`'${kind}' is not a valid PathKind`);
  query.type = kind;
  if (!parts.length) {
    console.error(`Warning: No extra path parts: ${url}. Returning repository root.`);
    return { query, auth: a };
  }
  if (isCommitHash(parts[0]!)) query.commit = parts.shift()!;
  else {
    let heads: string[] = [];
    let tags: string[] = [];
    try {
      const out = await git(["ls-remote", "--heads", "--tags", "--refs", url], {
        auth: a,
      });
      for (const line of out.split("\n")) {
        const ref = line.split("\t")[1];
        if (ref?.startsWith("refs/heads/")) heads.push(ref.slice(11));
        else if (ref?.startsWith("refs/tags/")) tags.push(ref.slice(10));
      }
    } catch (e) {
      if (e instanceof GitError && e.message.startsWith("Repository not found")) throw e;
      console.error(`Warning: Failed to fetch refs: ${(e as Error).message}`);
      tags = [parts[0]!];
    }
    const pick = (names: string[]) => {
      const set = new Set(names);
      for (let n = 1; n <= parts.length; n++) {
        const cand = parts.slice(0, n).join("/");
        if (set.has(cand)) {
          parts.splice(0, n);
          return cand;
        }
      }
      return undefined;
    };
    query.tag = pick(tags);
    if (!query.tag) query.branch = pick(heads);
  }
  if (parts.length && (query.commit || query.branch || query.tag)) query.subpath += parts.join("/");
  return { query, auth: a };
}

interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
  path: string;
}

function parseLsTree(out: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const rec of out.split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    const [mode, type, oid] = rec.slice(0, tab).split(" ");
    entries.push({
      mode: mode!,
      type: type!,
      oid: oid!,
      path: rec.slice(tab + 1),
    });
  }
  return entries;
}

const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

export interface CloneOptions {
  ignore: PathSpec;
  include: PathSpec | null;
  includeGitignored: boolean;
  includeSubmodules: boolean;
}

export interface Clone {
  dir: string;
  localPath: string;
  commit: string;
  cleanup(): Promise<void>;
}

/** Shallow partial clone of `q` holding only the files the walk can select. */
export async function cloneRemote(q: RemoteQuery, auth: Auth, opts: CloneOptions): Promise<Clone> {
  const dir = await mkdtemp(join(tmpdir(), "ingest-"));
  const localPath = join(dir, q.slug);
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    await git(["-c", "init.defaultBranch=main", "init", "-q", localPath]);
    const g = (args: string[], o: Parameters<typeof git>[1] = {}) => git(args, { cwd: localPath, ...o });
    await g(["remote", "add", "origin", q.url]);
    const ref = q.commit ?? (q.tag ? `refs/tags/${q.tag}` : q.branch ? `refs/heads/${q.branch}` : "HEAD");
    await g(["fetch", "-q", "--depth=1", "--filter=blob:none", "--no-tags", "origin", ref], { auth });
    const commit = (await g(["rev-parse", "FETCH_HEAD^{commit}"])).trim();

    const sub = q.subpath.replace(/^\/+|\/+$/g, "");
    const walkRoot = sub; // file (blob) or directory, relative to the repo root
    const all = parseLsTree(await g(["ls-tree", "-r", "-z", "--full-tree", commit]));
    const wanted: TreeEntry[] = [];
    const ancestors = new Set<string>([""]);
    for (let p = walkRoot; p; p = parentOf(p)) ancestors.add(p);

    if (q.type === "blob") {
      const e = all.find((x) => x.path === sub);
      if (e && e.type === "blob") wanted.push(e);
      for (const x of all) if (pyBase(x.path) === ".gitattributes" && ancestors.has(parentOf(x.path))) wanted.push(x);
    } else {
      const inScope = (p: string) => !walkRoot || p.startsWith(`${walkRoot}/`);
      const dirOk = new Map<string, boolean>();
      // Would the walk descend into `d` (repo-relative directory inside the walk root)?
      const descend = (d: string): boolean => {
        if (d === walkRoot) return true;
        let ok = dirOk.get(d);
        if (ok === undefined) {
          const depth = d.split("/").length - (walkRoot ? walkRoot.split("/").length : 0);
          ok = descend(parentOf(d)) && depth <= MAX_DIRECTORY_DEPTH && !opts.ignore.match(d);
          dirOk.set(d, ok);
        }
        return ok;
      };
      for (const e of all) {
        const base = pyBase(e.path);
        const parent = parentOf(e.path);
        const meta =
          base === ".gitattributes" || (!opts.includeGitignored && (IGNORE_FILES as readonly string[]).includes(base));
        if (meta && (ancestors.has(parent) || (inScope(e.path) && descend(parent)))) {
          if (e.type === "blob") wanted.push(e);
          continue;
        }
        if (opts.includeSubmodules && base === ".gitmodules" && parent === "") {
          wanted.push(e);
          continue;
        }
        if (!inScope(e.path)) continue;
        if (e.type === "commit") {
          if (opts.includeSubmodules && descend(parent) && !opts.ignore.match(e.path)) wanted.push(e);
          continue;
        }
        if (e.type !== "blob") continue;
        // cheapest test first: the include spec is usually one pattern, the ignore spec ~170
        if (opts.include && e.mode !== "120000" && !opts.include.match(e.path)) continue;
        if (!descend(parent) || opts.ignore.match(e.path)) continue;
        wanted.push(e);
      }
    }

    const blobs = [...new Set(wanted.filter((e) => e.type === "blob").map((e) => e.oid))];
    if (blobs.length) {
      await g(
        [
          "-c",
          "fetch.negotiationAlgorithm=noop",
          "fetch",
          "-q",
          "origin",
          "--no-tags",
          "--no-write-fetch-head",
          "--recurse-submodules=no",
          "--filter=blob:none",
          "--stdin",
        ],
        { auth, stdin: blobs.join("\n") + "\n" },
      );
    }
    if (wanted.length) {
      await g(["checkout", "-q", commit, "--pathspec-from-file=-", "--pathspec-file-nul"], {
        stdin: wanted.map((e) => e.path).join("\0") + "\0",
        env: { GIT_LITERAL_PATHSPECS: "1", GIT_NO_LAZY_FETCH: "1" },
      });
    }
    if (opts.includeSubmodules && wanted.some((e) => e.type === "commit")) {
      await g(["submodule", "update", "--init", "--recursive", "--depth=1"], {
        auth,
      });
    }
    return { dir, localPath, commit, cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

const pyBase = (p: string) => p.slice(p.lastIndexOf("/") + 1);
