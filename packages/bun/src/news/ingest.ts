// Mirror oven-sh/bun PRs, issues, discussions, releases, commits and the bun.com blog into SQLite.
// The first run backfills all history (resumable checkpoints); later runs walk newest-updated first down to the watermark.
import { gql, log } from "./github.ts";
import type { Item, Kind, NewsDb } from "./db.ts";

const REPO = `repository(owner:"oven-sh",name:"bun")`;
const BODY_MAX = 6000;
const clip = (s?: string | null) => (s ?? "").slice(0, BODY_MAX);
const labels = (n: any) => (n.labels?.nodes ?? []).map((l: any) => l.name).join(",");
const base = (n: any, kind: Kind) => ({
  id: n.id,
  kind,
  number: n.number ?? null,
  title: n.title,
  body: clip(n.body),
  author: n.author?.login ?? null,
  url: n.url,
  created_at: n.createdAt,
  updated_at: n.updatedAt,
});

type Connection = {
  kind: Kind;
  conn: string;
  order: string;
  fields: string;
  map: (n: any) => Item;
};
export const CONNECTIONS: Connection[] = [
  {
    kind: "pr",
    conn: "pullRequests",
    order: "UPDATED_AT",
    fields:
      "id number title body url state merged mergedAt createdAt updatedAt author{login} labels(first:20){nodes{name}} additions deletions changedFiles",
    map: (n) => ({
      ...base(n, "pr"),
      state: n.merged ? "MERGED" : n.state,
      labels: labels(n),
      extra: JSON.stringify({
        mergedAt: n.mergedAt,
        additions: n.additions,
        deletions: n.deletions,
        files: n.changedFiles,
      }),
    }),
  },
  {
    kind: "issue",
    conn: "issues",
    order: "UPDATED_AT",
    fields:
      "id number title body url state stateReason createdAt updatedAt author{login} labels(first:20){nodes{name}} reactions{totalCount} comments{totalCount}",
    map: (n) => ({
      ...base(n, "issue"),
      state: n.stateReason ? `${n.state}:${n.stateReason}` : n.state,
      labels: labels(n),
      extra: JSON.stringify({
        reactions: n.reactions.totalCount,
        comments: n.comments.totalCount,
      }),
    }),
  },
  {
    kind: "discussion",
    conn: "discussions",
    order: "UPDATED_AT",
    fields:
      "id number title body url createdAt updatedAt author{login} category{name} answer{id} upvoteCount comments{totalCount}",
    map: (n) => ({
      ...base(n, "discussion"),
      state: n.answer ? "ANSWERED" : "OPEN",
      labels: n.category?.name ?? "",
      extra: JSON.stringify({
        upvotes: n.upvoteCount,
        comments: n.comments.totalCount,
      }),
    }),
  },
  {
    kind: "release",
    conn: "releases",
    order: "CREATED_AT",
    fields: "id tagName name description url isPrerelease createdAt updatedAt publishedAt author{login}",
    map: (n) => ({
      ...base(
        {
          ...n,
          title: n.name || n.tagName,
          body: n.description,
          createdAt: n.publishedAt ?? n.createdAt,
        },
        "release",
      ),
      state: n.isPrerelease ? "PRERELEASE" : "RELEASE",
      labels: n.tagName,
      extra: "{}",
    }),
  },
];

/** Page through one connection; returns items written. */
async function connection(db: NewsDb, c: Connection, maxPages: number) {
  const st = db.cursor(c.kind);
  const q = `query($n:Int!,$after:String){${REPO}{${c.conn}(first:$n,after:$after,orderBy:{field:${c.order},direction:DESC}){pageInfo{hasNextPage endCursor} nodes{${c.fields}}}}}`;
  let cursor = st.backfilled ? null : st.cursor;
  let newest = st.watermark;
  let total = 0;
  for (let page = 1; page <= maxPages; page++) {
    const { nodes, pageInfo } = (await gql(q, { n: 50, after: cursor })).repository[c.conn];
    const rows: Item[] = nodes.filter(Boolean).map(c.map);
    db.upsert(rows);
    total += rows.length;
    for (const r of rows) if (!newest || r.updated_at > newest) newest = r.updated_at;
    cursor = pageInfo.endCursor;
    const caughtUp = st.backfilled && st.watermark && rows.length > 0 && rows.at(-1)!.updated_at <= st.watermark;
    if (!pageInfo.hasNextPage || caughtUp) {
      db.save({ kind: c.kind, cursor: null, backfilled: 1, watermark: newest });
      break;
    }
    if (!st.backfilled) db.save({ ...st, cursor, watermark: newest });
    if (page % 20 === 0) log(`${c.kind}: ${total} items…`);
  }
  return total;
}

async function commits(db: NewsDb, maxPages: number) {
  const st = db.cursor("commit");
  const q = `query($n:Int!,$after:String,$since:GitTimestamp){${REPO}{defaultBranchRef{target{... on Commit{
    history(first:$n,after:$after,since:$since){pageInfo{hasNextPage endCursor}
      nodes{oid messageHeadline messageBody url committedDate additions deletions author{name user{login}} associatedPullRequests(first:1){nodes{number}}}}}}}}}`;
  let cursor = st.backfilled ? null : st.cursor;
  let newest = st.watermark;
  let total = 0;
  for (let page = 1; page <= maxPages; page++) {
    const h = (
      await gql(q, {
        n: 100,
        after: cursor,
        since: st.backfilled ? st.watermark : null,
      })
    ).repository.defaultBranchRef.target.history;
    const rows: Item[] = h.nodes.map((n: any) => ({
      id: n.oid,
      kind: "commit",
      number: n.associatedPullRequests.nodes[0]?.number ?? null,
      title: n.messageHeadline,
      body: clip(n.messageBody),
      author: n.author?.user?.login ?? n.author?.name ?? null,
      state: null,
      url: n.url,
      labels: "",
      created_at: n.committedDate,
      updated_at: n.committedDate,
      extra: JSON.stringify({ additions: n.additions, deletions: n.deletions }),
    }));
    db.upsert(rows);
    total += rows.length;
    for (const r of rows) if (!newest || r.updated_at > newest) newest = r.updated_at;
    cursor = h.pageInfo.endCursor;
    if (!h.pageInfo.hasNextPage) {
      db.save({
        kind: "commit",
        cursor: null,
        backfilled: 1,
        watermark: newest,
      });
      break;
    }
    if (!st.backfilled) db.save({ ...st, cursor, watermark: newest });
  }
  return total;
}

/** RSS 2.0 items → rows. `Bun.XML.parse` gives one object for a single <item>, an array for several. */
export function parseRss(xml: string): Item[] {
  const text = (v: unknown) => (typeof v === "string" ? v : ((v as any)?.["#text"] ?? "")).trim();
  const channel = (Bun.XML.parse(xml) as any).rss?.channel ?? {};
  return [channel.item ?? []].flat().map((it: any) => {
    const url = text(it.link);
    const date = new Date(text(it.pubDate) || Date.now()).toISOString();
    return {
      id: `blog:${url}`,
      kind: "blog",
      number: null,
      title: text(it.title),
      body: clip(text(it.description).replace(/<[^>]+>/g, "")),
      author: text(it["dc:creator"]) || text(it.author) || null,
      state: null,
      url,
      labels: [it.category ?? []].flat().map(text).join(","),
      created_at: date,
      updated_at: date,
      extra: "{}",
    };
  });
}

async function blog(db: NewsDb) {
  const rows = parseRss(
    await (
      await fetch("https://bun.com/rss.xml", {
        signal: AbortSignal.timeout(30_000),
      })
    ).text(),
  );
  db.upsert(rows);
  return rows.length;
}

export const SOURCES = ["blog", "release", "pr", "issue", "discussion", "commit"] as const;

/** Run the selected sources concurrently (they share GitHub's rate budget, which `gql` waits on). Returns failures. */
export async function ingest(
  db: NewsDb,
  { only = [...SOURCES], maxPages = Infinity }: { only?: string[]; maxPages?: number } = {},
) {
  const run: Record<string, () => Promise<number>> = {
    blog: () => blog(db),
    commit: () => commits(db, maxPages),
    ...Object.fromEntries(CONNECTIONS.map((c) => [c.kind, () => connection(db, c, maxPages)])),
  };
  const results = await Promise.allSettled(
    only.map(async (k) => {
      const source = run[k];
      if (!source) throw new Error(`unknown source ${k}`);
      return [k, await source()] as const;
    }),
  );
  let failed = 0;
  results.forEach((r, i) => {
    if (r.status === "fulfilled") log(`${r.value[0]}: +${r.value[1]}`);
    else (failed++, log(`${only[i]} FAILED: ${(r.reason as Error).message}`));
  });
  return failed;
}
