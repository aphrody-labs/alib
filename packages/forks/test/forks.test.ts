import { expect, test } from "bun:test";
import { backoff, pool } from "../src/github.ts";
import { open, upsertFork, forks } from "../src/db.ts";
import { deadCandidate } from "../src/index.ts";
import { render, counts } from "../src/report.ts";
import { units } from "../src/timer.ts";

const H = (o: Record<string, string> = {}) => new Headers(o);

test("backoff", () => {
  expect(backoff(200, H(), "", 0)).toBeUndefined();
  expect(backoff(404, H(), "", 0)).toBeUndefined();
  expect(backoff(429, H({ "retry-after": "3" }), "", 0)).toBe(3000);
  expect(backoff(403, H({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "100" }), "", 0, 90_000)).toBe(11_000);
  expect(backoff(403, H(), "You have exceeded a secondary rate limit", 2)).toBe(240_000);
  expect(backoff(403, H(), "forbidden", 0)).toBeUndefined();
  expect(backoff(502, H(), "", 1)).toBe(4000);
});

test("pool keeps order and bounds concurrency", async () => {
  let live = 0,
    max = 0;
  const r = await pool([5, 1, 3, 2], 2, async (x, i) => {
    max = Math.max(max, ++live);
    await Bun.sleep(x);
    live--;
    return x * 10 + i;
  });
  expect(r).toEqual([50, 11, 32, 23]);
  expect(max).toBe(2);
  expect(await pool([], 4, async (x) => x)).toEqual([]);
});

const base = {
  repo: "o/r",
  owner: "o",
  archived: false,
  parent: "u/r",
  parentBranch: "main",
  branch: "main",
  patches: [] as string[],
};

test("upsertFork ignores pushes made by our own merge-upstream", () => {
  const db = open(":memory:");
  upsertFork(db, { ...base, pushedAt: "2026-01-01T00:00:00Z" });
  expect(forks(db)[0]!.ownPushedAt).toBe("2026-01-01T00:00:00Z");
  db.query("UPDATE repos SET synced_at = ?, sync_status = 'fast-forward' WHERE repo = 'o/r'").run(
    "2026-06-01T00:00:00Z",
  );
  upsertFork(db, { ...base, pushedAt: "2026-06-01T00:05:00Z" });
  expect(forks(db)[0]!.ownPushedAt).toBe("2026-01-01T00:00:00Z");
  upsertFork(db, { ...base, pushedAt: "2026-07-01T00:00:00Z" });
  expect(forks(db)[0]!.ownPushedAt).toBe("2026-07-01T00:00:00Z");
});

test("deadCandidate", () => {
  const now = Date.parse("2026-11-26T00:00:00Z");
  const f = {
    ...base,
    pushedAt: "2026-01-01T00:00:00Z",
    ownPushedAt: "2026-01-01T00:00:00Z",
  } as any;
  expect(deadCandidate(f, now)).toBe(true);
  expect(deadCandidate({ ...f, ownPushedAt: "2026-11-01T00:00:00Z" }, now)).toBe(false);
  expect(deadCandidate({ ...f, patches: ["aphrody/x"] }, now)).toBe(false);
  expect(deadCandidate({ ...f, archived: true }, now)).toBe(false);
  expect(deadCandidate({ ...f, parent: null }, now)).toBe(false);
});

test("render", () => {
  const sync = [
    { repo: "o/a", status: "fast-forward" },
    { repo: "o/b", status: "conflict", http: 409, message: "a|b" },
  ];
  expect(counts(sync)).toEqual({ "fast-forward": 1, conflict: 1 });
  const md = render({
    at: "2026-11-26",
    total: 2,
    archived: 0,
    sync,
    patches: [],
    releases: [],
    dead: [],
    since: "2026-11-25",
  });
  expect(md).toContain("o/b");
  expect(md).toContain("a\\|b");
});

test("units", () => {
  const u = units({ checkout: "/c", worktree: "/w", calendar: "daily" });
  expect(Object.keys(u).sort()).toEqual(["forks-sync.service", "forks-sync.timer"]);
  expect(u["forks-sync.service"]).toContain("ExecStart=%h/.bun/bin/bun /w/packages/forks/src/cli.ts sync");
  expect(u["forks-sync.service"]).toContain("/usr/bin");
  expect(u["forks-sync.timer"]).toContain("OnCalendar=daily");
});
