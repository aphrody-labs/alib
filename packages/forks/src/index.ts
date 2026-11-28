// The fork job: inventory → dead candidates (pre-sync pushes) → merge-upstream → patch-branch drift → releases.
import { finishRun, forks, lastRun, prune, startRun, upsertFork, type DB, type Fork } from "./db.ts";
import { GitHub, pool } from "./github.ts";

export const OWNERS = ["aphrody-labs", "aphrody-dev"];
export const PATCH_PREFIXES = ["aphrody/", "claude/"];
export const CONCURRENCY = 8;
export const DEAD_DAYS = 90;

export type SyncResult = {
  repo: string;
  status: string;
  http?: number;
  mergeType?: string;
  message?: string;
};
export type PatchDrift = {
  repo: string;
  parent: string;
  branch: string;
  behind?: number;
  ahead?: number;
  error?: string;
};
export type Release = {
  parent: string;
  tag: string;
  name: string;
  url: string;
  publishedAt: string;
  forks: string[];
};
export type Dead = { repo: string; parent: string; lastPush: string | null };

const enc = (b: string) => b.split("/").map(encodeURIComponent).join("/");
const errMsg = (d: any) => (typeof d === "string" ? d : (d?.message ?? JSON.stringify(d))).slice(0, 200);

const QUERY = `query($login: String!, $after: String) {
  repositoryOwner(login: $login) {
    repositories(first: 100, after: $after, isFork: true, ownerAffiliations: OWNER) {
      pageInfo { hasNextPage endCursor }
      nodes {
        nameWithOwner isFork isArchived pushedAt
        defaultBranchRef { name }
        parent { nameWithOwner defaultBranchRef { name } }
        aphrody: refs(refPrefix: "refs/heads/", query: "aphrody/", first: 100) { nodes { name } }
        claude: refs(refPrefix: "refs/heads/", query: "claude/", first: 100) { nodes { name } }
      }
    }
  }
}`;

export const isPatch = (b: string) => PATCH_PREFIXES.some((p) => b.startsWith(p));

/** GraphQL over every owner → sqlite. Returns the full cached inventory. */
export async function inventory(gh: GitHub, db: DB, owners = OWNERS): Promise<Fork[]> {
  const now = new Date().toISOString();
  for (const login of owners) {
    let after: string | null = null;
    do {
      const data: any = await gh.graphql(QUERY, { login, after });
      const conn = data.repositoryOwner?.repositories;
      if (!conn) throw new Error(`no such owner: ${login}`);
      for (const n of conn.nodes) {
        if (!n.isFork) continue;
        const branches = [...n.aphrody.nodes, ...n.claude.nodes].map((r: any) => r.name as string).filter(isPatch);
        upsertFork(
          db,
          {
            repo: n.nameWithOwner,
            owner: login,
            archived: n.isArchived,
            parent: n.parent?.nameWithOwner ?? null,
            parentBranch: n.parent?.defaultBranchRef?.name ?? null,
            branch: n.defaultBranchRef?.name ?? null,
            pushedAt: n.pushedAt,
            patches: [...new Set(branches)].sort(),
          },
          now,
        );
      }
      after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
    } while (after);
  }
  prune(db, now);
  return forks(db);
}

/** Commits `head` (fork:branch) is behind / ahead of `base` in the parent. */
export async function compare(gh: GitHub, parent: string, base: string, fork: string, head: string) {
  const owner = fork.split("/")[0];
  const r = await gh.get(`/repos/${parent}/compare/${enc(base)}...${owner}:${enc(head)}?per_page=1`);
  if (r.status !== 200) throw new Error(`compare ${r.status}: ${errMsg(r.data)}`);
  return {
    behind: r.data.behind_by as number,
    ahead: r.data.ahead_by as number,
  };
}

/** ahead_by 0, no patch branch, no own push in DEAD_DAYS. Never archives or deletes. */
export function deadCandidate(f: Fork, now = Date.now()) {
  if (f.archived || !f.parent || f.patches.length) return false;
  const last = f.ownPushedAt ?? f.pushedAt;
  return !last || now - Date.parse(last) > DEAD_DAYS * 86_400_000;
}

export async function dead(gh: GitHub, list: Fork[], now = Date.now()): Promise<Dead[]> {
  const cands = list.filter((f) => deadCandidate(f, now) && f.branch && f.parentBranch);
  const res = await pool(cands, CONCURRENCY, async (f) => {
    const c = await compare(gh, f.parent!, f.parentBranch!, f.repo, f.branch!).catch(() => undefined);
    return c && c.ahead === 0
      ? {
          repo: f.repo,
          parent: f.parent!,
          lastPush: f.ownPushedAt ?? f.pushedAt,
        }
      : undefined;
  });
  return res.filter((d): d is Dead => !!d);
}

export async function syncOne(gh: GitHub, f: Fork): Promise<SyncResult> {
  if (!f.parent)
    return {
      repo: f.repo,
      status: "failed",
      message: "parent repository is gone",
    };
  if (!f.branch)
    return {
      repo: f.repo,
      status: "failed",
      message: "empty repository (no default branch)",
    };
  const r = await gh
    .request("POST", `/repos/${f.repo}/merge-upstream`, { branch: f.branch })
    .catch((e) => ({ status: 0, data: String(e) }) as any);
  if (r.status === 200)
    return {
      repo: f.repo,
      status: r.data.merge_type ?? "none",
      http: 200,
      mergeType: r.data.merge_type,
      message: r.data.message,
    };
  if (r.status === 409)
    return {
      repo: f.repo,
      status: "conflict",
      http: 409,
      message: errMsg(r.data),
    };
  return {
    repo: f.repo,
    status: "failed",
    http: r.status,
    message: errMsg(r.data),
  };
}

export async function sync(
  gh: GitHub,
  db: DB,
  run: number,
  list: Fork[],
  log = (_: string) => {},
): Promise<SyncResult[]> {
  const active = list.filter((f) => !f.archived);
  let done = 0;
  return pool(active, CONCURRENCY, async (f) => {
    const r = await syncOne(gh, f);
    const at = new Date().toISOString();
    db.query(
      "INSERT OR REPLACE INTO syncs (run, repo, status, http, merge_type, message) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(run, r.repo, r.status, r.http ?? null, r.mergeType ?? null, r.message ?? null);
    db.query("UPDATE repos SET synced_at = ?, sync_status = ? WHERE repo = ?").run(at, r.status, r.repo);
    if (++done % 25 === 0 || done === active.length) log(`sync ${done}/${active.length}`);
    return r;
  });
}

/** Patch branches are not rebased: only report how far each is behind the parent's default branch. */
export async function patchDrift(gh: GitHub, db: DB, run: number, list: Fork[]): Promise<PatchDrift[]> {
  const items = list
    .filter((f) => !f.archived && f.parent && f.parentBranch)
    .flatMap((f) => f.patches.map((branch) => ({ f, branch })));
  return pool(items, CONCURRENCY, async ({ f, branch }) => {
    const d: PatchDrift = { repo: f.repo, parent: f.parent!, branch };
    try {
      Object.assign(d, await compare(gh, f.parent!, f.parentBranch!, f.repo, branch));
    } catch (e) {
      d.error = (e as Error).message;
    }
    db.query("INSERT OR REPLACE INTO patches (run, repo, branch, behind, ahead, error) VALUES (?, ?, ?, ?, ?, ?)").run(
      run,
      d.repo,
      branch,
      d.behind ?? null,
      d.ahead ?? null,
      d.error ?? null,
    );
    return d;
  });
}

/** Parents whose latest release was published after `since`. */
export async function releases(gh: GitHub, db: DB, list: Fork[], since: string): Promise<Release[]> {
  const byParent = new Map<string, string[]>();
  for (const f of list)
    if (!f.archived && f.parent) byParent.set(f.parent, [...(byParent.get(f.parent) ?? []), f.repo]);
  const now = new Date().toISOString();
  const found = await pool([...byParent], CONCURRENCY, async ([parent, repos]) => {
    const r = await gh.get(`/repos/${parent}/releases/latest`);
    if (r.status !== 200) return;
    const rel: Release = {
      parent,
      tag: r.data.tag_name,
      name: r.data.name || r.data.tag_name,
      url: r.data.html_url,
      publishedAt: r.data.published_at,
      forks: repos,
    };
    db.query(
      `INSERT INTO releases (parent, tag, name, url, published_at, checked_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (parent) DO UPDATE SET tag = excluded.tag, name = excluded.name, url = excluded.url,
        published_at = excluded.published_at, checked_at = excluded.checked_at`,
    ).run(parent, rel.tag, rel.name, rel.url, rel.publishedAt, now);
    return rel.publishedAt && Date.parse(rel.publishedAt) > Date.parse(since) ? rel : undefined;
  });
  return found.filter((r): r is Release => !!r).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
}

/** "since" for release detection: the previous finished run, else 24 h ago (the nightly window). */
export function releaseSince(db: DB, run: number) {
  return lastRun(db, ["sync", "releases"], run) ?? new Date(Date.now() - 86_400_000).toISOString();
}

export { finishRun, startRun };
