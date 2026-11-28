#!/usr/bin/env bun
// agentkit forks: inventory | sync [--dry-run] [--no-issue] | releases | dead | timer [--print] [--host n1]  (--json)
import { parseArgs } from "node:util";
import { secret } from "../../auth/src/index.ts";
import { dispatch, logger, run, type Commands } from "../../core/src/index.ts";
import { open } from "./db.ts";
import { GitHub } from "./github.ts";
import { dead, finishRun, inventory, patchDrift, releaseSince, releases, startRun, sync } from "./index.ts";
import { counts, render, upsertIssue, type Report } from "./report.ts";
import { HOST, install, units } from "./timer.ts";

const log = logger("forks");

const flags = (argv: string[]) =>
  parseArgs({
    args: argv,
    options: {
      "dry-run": { type: "boolean" },
      "no-issue": { type: "boolean" },
      print: { type: "boolean" },
      json: { type: "boolean" },
      host: { type: "string", default: HOST },
    },
  }).values;

async function client() {
  const token = await secret("GITHUB_TOKEN", "GITHUB_PERSONAL_ACCESS_TOKEN");
  if (!token) throw new Error("GITHUB_TOKEN or GITHUB_PERSONAL_ACCESS_TOKEN is not set: run `agentkit auth login`");
  return new GitHub(token, { log: log.info });
}
const out = (json: boolean | undefined, v: unknown, text: () => string) =>
  console.log(json ? JSON.stringify(v, null, 2) : text());

export const commands: Commands = {
  inventory: {
    summary: "cache every fork (GraphQL) and count them per owner",
    async run(argv) {
      const f = flags(argv);
      const db = open();
      const list = await inventory(await client(), db);
      const by = Object.groupBy(list, (x) => x.owner);
      out(f.json, list, () =>
        [
          `${list.length} forks (${list.filter((x) => !x.archived).length} active) cached in ${db.filename}`,
          ...Object.entries(by).map(
            ([o, l]) =>
              `  ${o}: ${l!.length} (${l!.filter((x) => x.archived).length} archived, ${l!.filter((x) => x.patches.length).length} with patch branches)`,
          ),
        ].join("\n"),
      );
    },
  },
  releases: {
    summary: "parents released since the last run",
    async run(argv) {
      const f = flags(argv);
      const db = open();
      const gh = await client();
      const id = startRun(db, "releases");
      const list = await inventory(gh, db);
      const since = releaseSince(db, id);
      const rel = await releases(gh, db, list, since);
      finishRun(db, id, { releases: rel.length });
      out(f.json, rel, () =>
        [
          `${rel.length} parents released since ${since}`,
          ...rel.map((r) => `  ${r.parent} ${r.tag} (${r.publishedAt.slice(0, 10)})`),
        ].join("\n"),
      );
    },
  },
  dead: {
    summary: "dead-fork candidates (never archived or deleted)",
    async run(argv) {
      const f = flags(argv);
      const gh = await client();
      const d = await dead(gh, await inventory(gh, open()));
      out(f.json, d, () =>
        [
          `${d.length} dead candidates (never archived or deleted)`,
          ...d.map((x) => `  ${x.repo} (last push ${x.lastPush?.slice(0, 10) ?? "never"})`),
        ].join("\n"),
      );
    },
  },
  sync: {
    summary: "[--dry-run] [--no-issue]: merge-upstream every active fork, report to the tracking issue",
    async run(argv) {
      const f = flags(argv);
      const db = open();
      const gh = await client();
      const id = startRun(db, f["dry-run"] ? "dry-run" : "sync");
      const list = await inventory(gh, db);
      log.info(`inventory: ${list.length} forks, ${list.filter((x) => !x.archived).length} active`);
      // Dead candidates use the pre-sync push dates.
      const deadList = await dead(gh, list);
      const since = releaseSince(db, id);
      const syncRes = f["dry-run"] ? [] : await sync(gh, db, id, list, log.info);
      const patches = await patchDrift(gh, db, id, list);
      const rel = await releases(gh, db, list, since);
      const report: Report = {
        at: new Date().toISOString(),
        total: list.length,
        archived: list.filter((x) => x.archived).length,
        sync: syncRes,
        patches,
        releases: rel,
        dead: deadList,
        since,
      };
      const body = render(report);
      let url: string | undefined;
      if (f["dry-run"] || f["no-issue"]) console.log(body);
      else url = await upsertIssue(gh, body);
      const c = counts(syncRes);
      const summary = {
        synced: (c["fast-forward"] ?? 0) + (c["merge"] ?? 0),
        current: c["none"] ?? 0,
        conflicts: c["conflict"] ?? 0,
        failures: c["failed"] ?? 0,
        patchesBehind: patches.filter((p) => (p.behind ?? 0) > 0).length,
        releases: rel.length,
        dead: deadList.length,
        issue: url,
        calls: gh.calls,
      };
      finishRun(db, id, summary);
      console.log(JSON.stringify(summary));
    },
  },
  timer: {
    summary: "[--print] [--host n1]: install the nightly systemd user timer (or print its units)",
    async run(argv) {
      const f = flags(argv);
      if (f.print) for (const [n, s] of Object.entries(units())) console.log(`# ${n}\n${s}`);
      else await install(f.host!);
    },
  },
};

export const main = (argv: string[]) => dispatch("agentkit forks", commands, argv);

if (import.meta.main) await run(main);
