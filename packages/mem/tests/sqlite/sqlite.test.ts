// Merged from 51 test files (dedup-bounded-reads.test.ts, dedup-code-identifiers.test.ts, dedup-idf-veto-boundary.test.ts, dedup-rebuild-snapshot.test.ts, dedup-scan.test.ts, dedup-store.test.ts, dedup-sweep-postings.test.ts, deliverable-declaration.test.ts, file-context-json.test.ts, import-observation-provenance.test.ts, import-row-identities.test.ts, import-session-titles.test.ts, large-id-hydration.test.ts, manual-session-platform.test.ts, native-prompt-identity.test.ts, observation-null-identity.test.ts, observation-structured-identity.test.ts, project-catalog-deduplication.test.ts, project-key-case.test.ts, project-read-keys-counterexamples.test.ts, project-read-keys-covering.test.ts, project-read-keys.test.ts, prompt-number-sparse-history.test.ts, returning-reads-with-all.test.ts, session-catalog-recency.test.ts, session-catalog-summary-title.test.ts, session-store-advisor-calls.test.ts, session-store-close-release.test.ts, session-store-cwd-migration.test.ts, session-store-dedup-integration.test.ts, session-store-dedup-migration.test.ts, session-store-dedup.test.ts, session-store-deliverables.test.ts, session-store-empty-title.test.ts, session-store-migrations.test.ts, session-store-observations.test.ts, session-store-observed-metadata.test.ts, session-store-prompts.test.ts, session-store-sessions.test.ts, session-store-summaries.test.ts, session-store-tool-uses.test.ts, session-store-transactions.test.ts, session-store-work-state.test.ts, session-summary-files.test.ts, sqlite-open-failure-cleanup.test.ts, tool-link-owner.test.ts, tool-use-identity-rekey.test.ts, tool-use-platform-identity.test.ts, tool-uses-retention.test.ts, unicode-title-key-upgrade.test.ts, work-state-payload-filter.test.ts); each keeps its own describe block.
import { describe, expect, it, afterEach, beforeEach, spyOn } from "bun:test";
import { Database, type Statement } from "bun:sqlite";
import { SessionStore } from "../../src/services/sqlite/SessionStore.js";
import {
  backfillProjectDedup,
  buildProjectIdf,
  recordTier1Candidates,
  sweepProjectCandidates,
  bumpTokenDf,
  getProjectDocCount,
  computeTitleNormKey,
} from "../../src/services/sqlite/dedup-store.js";
import { classifyPair } from "../../src/services/dedup/nearDuplicate.js";
import { idf } from "../../src/services/dedup/idf.js";
import { mkdtempSync, readdirSync, readFileSync, statSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { removeTempDir } from "../helpers/temp-dir.js";
import { createDeliverablesSchema, getDeliverable, recordDeliverable } from "../../src/services/sqlite/deliverables.js";
import { getObservationsByFilePath } from "../../src/services/sqlite/observations/get.js";
import { saveMemory } from "../../src/services/memory/save-memory.js";
import { createHash } from "node:crypto";
import {
  computeObservationContentHash,
  computeObservationDetailsHash,
} from "../../src/services/sqlite/observations/store.js";
import { MemoryIngestRoutes } from "../../src/services/worker/http/routes/MemoryIngestRoutes.js";
import { type MemoryIngestDeps } from "../../src/services/memory/ingest.js";
import { SessionSearch } from "../../src/services/sqlite/SessionSearch.js";
import { OBSERVER_SESSIONS_PROJECT } from "../../src/shared/paths.js";
import { projectReadKeys, projectScopeSql } from "../../src/services/sqlite/project-read-keys.js";
import { logger } from "../../src/utils/logger.js";
import { SettingsDefaultsManager } from "../../src/shared/SettingsDefaultsManager.js";
import { mainAgentRowSql } from "../../src/shared/subagent-predicate.js";
import {
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_JOURNAL_SIZE_LIMIT_BYTES,
  LATEST_SCHEMA_VERSION,
  openConfiguredSqliteDatabase,
  openGuardedSqliteDatabase,
  SchemaNewerThanBinaryError,
} from "../../src/services/sqlite/connection.js";
import { queryObservationsMulti } from "../../src/services/context/ObservationCompiler.js";
import { type ContextConfig } from "../../src/services/context/types.js";
import { getFirstObservationCreatedAt } from "../../src/services/sqlite/observations/recent.js";
import { MAX_STORED_PROMPT_CHARS, MEDIA_PROMPT_PLACEHOLDER } from "../../src/services/sqlite/prompt-storage.js";
import {
  MAX_TOOL_PAYLOAD_BYTES,
  TOOL_USES_BATCH_DEFAULT_ROWS,
  truncatePayload,
  createToolUsesSchema,
  getToolUsesByIds,
  purgeLinkedToolUses,
  upsertToolUse,
} from "../../src/services/sqlite/tool-uses.js";
import { attachObservationFilesToSummary } from "../../src/services/worker/agents/ResponseProcessor.js";
import { configureToolUseIndex } from "../../src/services/sqlite/tool-use-search.js";
import { ingestObservation, setIngestContext } from "../../src/services/worker/http/shared.js";
import { getWorkStateEntries } from "../../src/services/sqlite/work-state.js";
import { isSharedWorkList } from "../../src/services/work-view/shared-records.mjs";
import { foldWorkStateList } from "../../src/services/context/sections/WorkStateRenderer.js";

describe("dedup-bounded-reads.test.ts", () => {
  const cfg = {
    cosineThreshold: 0.8,
    idfVetoDf: 3,
    minSharedTokens: 2,
    maxScan: 2,
    maxBackfillRows: 50000,
  };

  function seed(store: SessionStore, titles: string[], project = "project"): number[] {
    const session = store.createSDKSession(`content-${project}`, project, "prompt");
    store.updateMemorySessionId(session, `memory-${project}`);
    const insert = store.db.prepare(`INSERT INTO observations
    (memory_session_id, project, type, title, created_at, created_at_epoch)
    VALUES (?, ?, 'discovery', ?, ?, ?)`);
    const ids: number[] = [];
    store.db.transaction(() => {
      titles.forEach((title, index) =>
        ids.push(
          Number(
            insert.run(`memory-${project}`, project, title, new Date(index + 1).toISOString(), index + 1)
              .lastInsertRowid,
          ),
        ),
      );
    })();
    backfillProjectDedup(store.db, project);
    return ids;
  }

  /** Count actual rows returned by the real SQLite statements, not just query strings. */

  function metered(db: Database): {
    db: Database;
    reads: { df: number; titles: number };
  } {
    const reads = { df: 0, titles: 0 };
    return {
      reads,
      db: new Proxy(db, {
        get(target, key) {
          if (key === "prepare")
            return (sql: string) => {
              const statement = target.prepare(sql);
              return new Proxy(statement, {
                get(stmt, member) {
                  if (member === "all")
                    return (...args: unknown[]) => {
                      const rows = (stmt.all as Function).apply(stmt, args);
                      if (/SELECT token, df FROM token_df/.test(sql)) reads.df += rows.length;
                      if (/SELECT id, title FROM observations/.test(sql)) reads.titles += rows.length;
                      return rows;
                    };
                  const value = Reflect.get(stmt, member);
                  return typeof value === "function" ? value.bind(stmt) : value;
                },
              });
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    };
  }

  describe("dedup query memory bounds", () => {
    it("classifies the same recent pairs without materializing unrelated project vocabulary per insert", () => {
      const store = new SessionStore(":memory:");
      try {
        const titles = [
          ...Array.from({ length: 2000 }, (_, index) => `old-vocabulary-${index}`),
          "build the worker service module",
          "unrelated latest subject",
          "worker build the service module",
        ];
        const ids = seed(store, titles);
        const title = titles.at(-1)!;
        const reference = buildProjectIdf(store.db, "project");
        const expected = titles.slice(-3, -1).filter(
          (candidate) =>
            classifyPair(title, candidate, reference.idfFn, {
              ...cfg,
              vetoThetaIdf: idf(cfg.idfVetoDf + 1, reference.docCount),
            }).tier === "candidate",
        ).length;
        const measured = metered(store.db);
        expect(recordTier1Candidates(measured.db, "project", ids.at(-1)!, title, cfg)).toBe(expected);
        expect(expected).toBe(1);
        expect(measured.reads.titles).toBe(2);
        expect(measured.reads.df).toBeGreaterThan(0);
        expect(measured.reads.df).toBeLessThan(20);
        expect(recordTier1Candidates(measured.db, "project", ids.at(-1)!, title, cfg)).toBe(0);
      } finally {
        store.close();
      }
    });

    it("does not load an IDF model when the recent scan has no other title to compare", () => {
      const store = new SessionStore(":memory:");
      try {
        const [id] = seed(store, ["single new title"]);
        const measured = metered(store.db);
        expect(recordTier1Candidates(measured.db, "project", id, "single new title", cfg)).toBe(0);
        expect(measured.reads.df).toBe(0);
      } finally {
        store.close();
      }
    });

    it("rejects an oversized full scan after reading at most one title beyond its cap", () => {
      const store = new SessionStore(":memory:");
      try {
        seed(
          store,
          Array.from({ length: 500 }, (_, index) => `title number ${index}`),
        );
        const measured = metered(store.db);
        expect(
          sweepProjectCandidates(measured.db, "project", {
            ...cfg,
            maxBackfillRows: 10,
          }),
        ).toBe(0);
        expect(measured.reads.titles).toBe(11);
        expect(measured.reads.df).toBe(0);
        expect(store.listDedupCandidates("project")).toHaveLength(0);
      } finally {
        store.close();
      }
    });

    it("retains full-scan candidates at the cap and rare-token vetoes in the live scan", () => {
      const store = new SessionStore(":memory:");
      try {
        const titles = [
          "build the worker service module",
          "worker build the service module",
          "worker build the service different-identifier",
        ];
        const ids = seed(store, titles);
        expect(
          sweepProjectCandidates(store.db, "project", {
            ...cfg,
            maxBackfillRows: 3,
          }),
        ).toBe(1);
        expect(
          recordTier1Candidates(store.db, "project", ids[2], titles[2], {
            ...cfg,
            cosineThreshold: 0.1,
          }),
        ).toBe(0);
      } finally {
        store.close();
      }
    });

    it("handles more tokens than the legacy SQLite binding limit without changing pair scores", () => {
      const store = new SessionStore(":memory:");
      try {
        const tokens = Array.from({ length: 1100 }, (_, index) => `token-${index}`);
        const titles = [tokens.join(" "), [...tokens].reverse().join(" ")];
        const ids = seed(store, titles);
        expect(recordTier1Candidates(store.db, "project", ids[1], titles[1], cfg)).toBe(1);
        const [candidate] = store.listDedupCandidates("project");
        expect(candidate.score).toBe(1);
      } finally {
        store.close();
      }
    });
  });
});

describe("dedup-code-identifiers.test.ts", () => {
  const pairs = [
    ["Fixed C++ parser", "Fixed C parser"],
    ["Fixed C++ parser", "Fixed C# parser"],
    ["Read src/config.ts", "Read src config ts"],
    ["Updated user_name field", "Updated user name field"],
    ["Pinned v1.2 release", "Pinned v1 2 release"],
    ["Updated src/foo-bar", "Updated src/foo bar"],
    ["Updated /src/config.ts", "Updated src/config.ts"],
    ["Updated source-root/config.ts", "Updated source root/config.ts"],
    ["Updated C:\\src\\foo-bar", "Updated C:\\src\\foo bar"],
    ["Read .env", "Read env"],
    ["Updated _private field", "Updated private field"],
    ["Fixed C++.", "Fixed C."],
    ["Fixed C#.", "Fixed C."],
    ["Read src/.", "Read src/.."],
    ["Read src\\.", "Read src\\.."],
    ["Read .", "Read .."],
    ["Read /", "Read ."],
    ["Fixed C++:", "Fixed C:"],
    ["Fixed C#:", "Fixed C:"],
    ["Read C:", "Read C"],
    ["Updated @field", "Updated field"],
    ["Updated foo::bar", "Updated foo bar"],
    ["Updated foo::bar::baz", "Updated foo bar baz"],
    ["Called __init__", "Called init"],
    ["__Updated user_name field__", "Updated user name field"],
  ] as const;

  const thresholds = { cosineThreshold: 0.9, vetoThetaIdf: 1 };

  function observation(title: string) {
    return {
      type: "discovery",
      title,
      subtitle: null,
      facts: [],
      narrative: title,
      concepts: [],
      files_read: [],
      files_modified: [],
    };
  }

  describe("exact-title dedup preserves code identifiers", () => {
    let store: SessionStore;
    let previous: string | undefined;
    let sessionNumber = 0;
    beforeEach(() => {
      previous = process.env.CLAUDE_MEM_DEDUP_ENABLED;
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      store = new SessionStore(":memory:");
    });
    afterEach(() => {
      store.close();
      if (previous === undefined) delete process.env.CLAUDE_MEM_DEDUP_ENABLED;
      else process.env.CLAUDE_MEM_DEDUP_ENABLED = previous;
    });

    function save(title: string) {
      const memory = `identifier-${++sessionNumber}`;
      const id = store.createSDKSession(`content-${memory}`, "p", "prompt");
      store.updateMemorySessionId(id, memory);
      return store.storeObservation(memory, "p", observation(title));
    }

    for (const [left, right] of pairs) {
      it(`does not silently merge ${JSON.stringify(left)} into ${JSON.stringify(right)}`, () => {
        const first = save(left);
        const second = save(right);
        expect(second.id).not.toBe(first.id);
        expect(second.mergedIntoExisting).toBe(false);
        expect(store.getObservationById(first.id)?.narrative).toBe(left);
        expect(store.getObservationById(second.id)?.narrative).toBe(right);
        expect(classifyPair(left, right, () => 1, thresholds).tier).not.toBe("exact");
      });
    }

    it("finds the matching canonical row after a different identifier sharing the old key", () => {
      const c = save("Fixed C parser");
      const cpp = save("Fixed C++ parser");
      const repeat = save("FIXED C++ PARSER!");
      expect(cpp.id).not.toBe(c.id);
      expect(repeat.id).toBe(cpp.id);
      expect(repeat.mergedIntoExisting).toBe(true);
    });

    it("still merges case, surrounding punctuation and prose hyphenation variants", () => {
      const first = save("On-Demand Checkpoint.");
      expect(save("on demand checkpoint").id).toBe(first.id);
      const code = save("Fixed C++ parser");
      expect(save("**FIXED C++ PARSER!**").id).toBe(code.id);
      expect(classifyPair("On-Demand Checkpoint.", "on demand checkpoint", () => 1, thresholds).tier).toBe("exact");
    });

    for (const title of ["Read src/config.ts", "Fixed C++", "Read .env", "Pinned v1.2"]) {
      it(`ignores sentence punctuation following ${JSON.stringify(title)}`, () => {
        const first = save(title);
        const repeat = save(`${title}.`);
        expect(repeat.id).toBe(first.id);
        expect(repeat.mergedIntoExisting).toBe(true);
        expect(classifyPair(title, `${title}.`, () => 1, thresholds).tier).toBe("exact");
      });
    }

    for (const title of ["Fixed parser", "Fixed C++ parser", "Updated user_name field"]) {
      it(`ignores Markdown bold wrapping the complete title ${JSON.stringify(title)}`, () => {
        const first = save(title);
        const repeat = save(`__${title}__`);
        expect(repeat.id).toBe(first.id);
        expect(repeat.mergedIntoExisting).toBe(true);
        expect(classifyPair(title, `__${title}__`, () => 1, thresholds).tier).toBe("exact");
      });
    }
  });
});

describe("dedup-idf-veto-boundary.test.ts", () => {
  // #3038 — the IDF-veto boundary. The documented contract for CLAUDE_MEM_DEDUP_IDF_VETO_DF

  // (SettingsDefaultsManager + FuzzyDedupConfig) is: "a token appearing in <= idfVetoDf

  // records is discriminating" and so vetoes a near-duplicate. A token sitting EXACTLY at

  // idfVetoDf must therefore fire the veto.

  const CFG = {
    cosineThreshold: 0.8,
    idfVetoDf: 3,
    minSharedTokens: 2,
    maxScan: 2000,
    maxBackfillRows: 50000,
  };

  describe("dedup IDF-veto boundary (#3038)", () => {
    let store: any;
    beforeEach(() => {
      store = new SessionStore(":memory:");
    });
    afterEach(() => store.close());

    function seed(titles: string[], project = "p") {
      const id = store.createSDKSession(`c-${project}`, project, "prompt");
      store.updateMemorySessionId(id, `m-${project}`);
      let t = Date.now();
      for (const title of titles) {
        store.storeObservation(
          `m-${project}`,
          project,
          {
            type: "discovery",
            title,
            subtitle: null,
            facts: [],
            narrative: `n-${title}`,
            concepts: [],
            files_read: [],
            files_modified: [],
          },
          1,
          0,
          t++,
        );
      }
    }
    const candCount = () => (store.db.prepare("SELECT COUNT(*) c FROM observation_dedup_candidates").get() as any).c;

    it("vetoes a pair whose only distinguisher sits at exactly idfVetoDf records", () => {
      // sa..se, xa and xb each end up in EXACTLY 3 (= idfVetoDf) records.
      // The near-dup pairs below differ only by xa / xb, each a discriminating
      // token under the documented "<= idfVetoDf" rule, so none may be flagged.
      seed([
        "sa sb sc sd se xa", // obs 1
        "sa sb sc sd se xb", // obs 2 — symmetric diff {xa, xb}
        "sa sb sc sd se", // obs 3 — symmetric diff {xa} / {xb} vs 1 / 2
        "xa pone ptwo", // obs 4
        "xa qone qtwo", // obs 5 — xa now in records 1,4,5 -> df 3
        "xb rone rtwo", // obs 6
        "xb tone ttwo", // obs 7 — xb now in records 2,6,7 -> df 3
      ]);
      backfillProjectDedup(store.db, "p");

      // Precondition: the distinguishing tokens really are at the boundary df.
      const df = (token: string) =>
        (store.db.prepare("SELECT df FROM token_df WHERE project = ? AND token = ?").get("p", token) as any)?.df ?? 0;
      expect(df("xa")).toBe(CFG.idfVetoDf);
      expect(df("xb")).toBe(CFG.idfVetoDf);
      expect(df("sa")).toBe(CFG.idfVetoDf);

      const persisted = sweepProjectCandidates(store.db, "p", CFG);

      // Every near-dup pair differs only by a token in exactly idfVetoDf records,
      // which the veto must treat as discriminating -> zero candidates.
      expect(persisted).toBe(0);
      expect(candCount()).toBe(0);
    });
  });
});

describe("dedup-rebuild-snapshot.test.ts", () => {
  function insert(db: Database, title: string) {
    db.prepare(
      `INSERT INTO observations
    (memory_session_id, project, type, title, created_at, created_at_epoch)
    VALUES ('memory', 'app', 'discovery', ?, '2026-11-01T00:00:00.000Z', 1793491200000)`,
    ).run(title);
    bumpTokenDf(db, "app", title);
  }

  function seed(store: SessionStore) {
    const session = store.createSDKSession("content", "app", "prompt");
    store.updateMemorySessionId(session, "memory");
    insert(store.db, "shared original");
  }

  describe("dedup rebuild snapshot", () => {
    it("does not replace an intervening writer's IDF increments with an older snapshot", async () => {
      const directory = mkdtempSync(join(tmpdir(), "claude-mem-dedup-snapshot-"));
      const path = join(directory, "memory.db");
      const store = new SessionStore(path);
      const writer = new Database(path);
      writer.exec("PRAGMA busy_timeout = 0");
      try {
        seed(store);
        let attempted = false;
        let waitingForRebuild = false;
        const write = writer.transaction(() => insert(writer, "shared concurrent"));
        // Place a second real SQLite connection at the snapshot/write boundary.
        // An immediate rebuild transaction makes this writer wait; without it,
        // its successful increments are overwritten by the stale snapshot.
        const observed = new Proxy(store.db, {
          get(target, property) {
            if (property !== "prepare") {
              const value = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            }
            return (sql: string) => {
              const statement = target.prepare(sql);
              if (!sql.startsWith("SELECT o.id, o.title")) return statement;
              return new Proxy(statement, {
                get(query, method) {
                  if (method !== "all") {
                    const value = Reflect.get(query, method, query);
                    return typeof value === "function" ? value.bind(query) : value;
                  }
                  return (...args: any[]) => {
                    const rows = query.all(...args);
                    attempted = true;
                    try {
                      write();
                    } catch (error) {
                      if (!/locked|busy/i.test(String(error))) throw error;
                      waitingForRebuild = true;
                    }
                    return rows;
                  };
                },
              });
            };
          },
        });

        expect(backfillProjectDedup(observed, "app")).toBe(1);
        expect(attempted).toBe(true);
        if (waitingForRebuild) write();
        expect((store.db.prepare("SELECT COUNT(*) AS count FROM observations").get() as any).count).toBe(2);
        expect(getProjectDocCount(store.db, "app")).toBe(2);
        expect(store.db.prepare("SELECT token, df FROM token_df ORDER BY token").all()).toEqual([
          { token: "concurrent", df: 1 },
          { token: "original", df: 1 },
          { token: "shared", df: 2 },
        ]);
      } finally {
        writer.close();
        store.close();
        await removeTempDir(directory);
      }
    });

    it("keeps the existing model and keys intact if rebuilding fails", () => {
      const store = new SessionStore(":memory:");
      try {
        seed(store);
        store.db.exec(`CREATE TRIGGER reject_rebuild BEFORE INSERT ON token_df
        WHEN NEW.token = 'original' BEGIN SELECT RAISE(ABORT, 'rebuild failed'); END`);
        expect(() => backfillProjectDedup(store.db, "app")).toThrow("rebuild failed");
        expect(getProjectDocCount(store.db, "app")).toBe(1);
        expect((store.db.prepare("SELECT title_norm_key FROM observations").get() as any).title_norm_key).toBeNull();
        expect(store.db.prepare("SELECT token, df FROM token_df ORDER BY token").all()).toEqual([
          { token: "original", df: 1 },
          { token: "shared", df: 1 },
        ]);
      } finally {
        store.close();
      }
    });

    it("leaves a capped project untouched and releases its write reservation", () => {
      const store = new SessionStore(":memory:");
      try {
        seed(store);
        expect(backfillProjectDedup(store.db, "app", 0)).toBe(0);
        expect(getProjectDocCount(store.db, "app")).toBe(1);
        expect(store.db.inTransaction).toBe(false);
        expect((store.db.prepare("SELECT title_norm_key FROM observations").get() as any).title_norm_key).toBeNull();
      } finally {
        store.close();
      }
    });
  });
});

describe("dedup-scan.test.ts", () => {
  const CFG = {
    cosineThreshold: 0.8,
    idfVetoDf: 10,
    minSharedTokens: 2,
    maxScan: 2000,
    maxBackfillRows: 50000,
  };

  describe("dedup-scan: backfill + sweep (#3038)", () => {
    let store: any;
    beforeEach(() => {
      store = new SessionStore(":memory:");
    }); // dedup OFF by default -> no maintenance
    afterEach(() => store.close());

    function seed(titles: string[], project = "p") {
      const id = store.createSDKSession(`c-${project}`, project, "prompt");
      store.updateMemorySessionId(id, `m-${project}`);
      let t = Date.now();
      for (const title of titles) {
        store.storeObservation(
          `m-${project}`,
          project,
          {
            type: "discovery",
            title,
            subtitle: null,
            facts: [],
            narrative: `n-${title}`,
            concepts: [],
            files_read: [],
            files_modified: [],
          },
          1,
          0,
          t++,
        );
      }
    }
    const dfCount = (project = "p") =>
      (store.db.prepare("SELECT COUNT(*) c FROM token_df WHERE project = ?").get(project) as any).c;
    const docCount = (project = "p") =>
      (store.db.prepare("SELECT doc_count FROM dedup_meta WHERE project = ?").get(project) as any)?.doc_count ?? 0;
    const candCount = () => (store.db.prepare("SELECT COUNT(*) c FROM observation_dedup_candidates").get() as any).c;

    it("backfill (re)builds title_norm_key, token_df, and doc_count idempotently", () => {
      seed(["Build The Worker", "Ship The Release", "Audit The Logs"]);
      // simulate a legacy/pre-dedup DB: blank the key and clear the IDF model
      store.db.run("UPDATE observations SET title_norm_key = NULL");
      expect(dfCount()).toBe(0);

      const n = backfillProjectDedup(store.db, "p");
      expect(n).toBe(3);
      expect(docCount()).toBe(3);
      expect(dfCount()).toBeGreaterThan(0);
      const keyed = (
        store.db.prepare("SELECT COUNT(*) c FROM observations WHERE title_norm_key IS NOT NULL").get() as any
      ).c;
      expect(keyed).toBe(3);
      const buildKey = computeTitleNormKey("p", "claude", "Build The Worker");
      const row = store.db
        .prepare("SELECT title_norm_key FROM observations WHERE title = ?")
        .get("Build The Worker") as any;
      expect(row.title_norm_key).toBe(buildKey);

      // idempotent: re-run -> same df rows + doc_count (not doubled)
      const dfBefore = dfCount();
      backfillProjectDedup(store.db, "p");
      expect(dfCount()).toBe(dfBefore);
      expect(docCount()).toBe(3);
    });

    it("backfill keys a subagent row apart from a main-agent row with the same title (#3310)", () => {
      seed(["Fixed The Flaky Test", "fixed the flaky test!"]);
      const [mainRow, subRow] = store.db.prepare("SELECT id FROM observations ORDER BY id").all() as { id: number }[];
      store.db
        .prepare("UPDATE observations SET agent_id = 'agent-1', agent_type = 'Explore' WHERE id = ?")
        .run(subRow.id);

      backfillProjectDedup(store.db, "p");

      const keyOf = (id: number) =>
        (store.db.prepare("SELECT title_norm_key FROM observations WHERE id = ?").get(id) as any).title_norm_key;
      expect(keyOf(mainRow.id)).toBe(computeTitleNormKey("p", "claude", "Fixed The Flaky Test"));
      expect(keyOf(subRow.id)).toBe(computeTitleNormKey("p", "claude", "Fixed The Flaky Test", true));
      expect(keyOf(subRow.id)).not.toBe(keyOf(mainRow.id));
    });

    it("sweep finds an existing reorder near-dup and persists a review-only candidate", () => {
      seed([
        "alpha bravo charlie",
        "delta echo foxtrot",
        "golf hotel india",
        "build the worker service module",
        "worker build the service module", // reorder near-dup
      ]);
      backfillProjectDedup(store.db, "p");
      const n = sweepProjectCandidates(store.db, "p", CFG);
      expect(n).toBeGreaterThanOrEqual(1);

      const cand = store.db.prepare("SELECT method, status FROM observation_dedup_candidates LIMIT 1").get() as any;
      expect(cand.method).toBe("idf_cosine");
      expect(cand.status).toBe("pending");
    });

    it("sweep is idempotent (re-run does not duplicate candidate rows)", () => {
      seed(["build the worker service module", "worker build the service module", "totally distinct topic here"]);
      backfillProjectDedup(store.db, "p");
      const firstReturned = sweepProjectCandidates(store.db, "p", CFG);
      const after1 = candCount();
      expect(firstReturned).toBe(after1); // count == rows actually persisted
      const secondReturned = sweepProjectCandidates(store.db, "p", CFG);
      expect(candCount()).toBe(after1); // UNIQUE(observation_id,duplicate_of_id) guards the data
      expect(secondReturned).toBe(0); // and the RETURN count reflects 0 newly-persisted (not ignored dups)
    });

    it("listDedupCandidates returns candidates joined to both titles, project-scoped", () => {
      seed(["build the worker service module", "worker build the service module", "distinct subject matter"]);
      backfillProjectDedup(store.db, "p");
      sweepProjectCandidates(store.db, "p", CFG);
      const list = store.listDedupCandidates("p");
      expect(list.length).toBeGreaterThanOrEqual(1);
      expect(list[0].observation_title).toBeTruthy();
      expect(list[0].duplicate_of_title).toBeTruthy();
      expect(list[0].method).toBe("idf_cosine");
      expect(store.listDedupCandidates("other-project")).toEqual([]);
    });

    it("resolveDedupCandidate records a verdict that a rescan keeps", () => {
      seed(["build the worker service module", "worker build the service module", "distinct subject matter"]);
      backfillProjectDedup(store.db, "p");
      sweepProjectCandidates(store.db, "p", CFG);
      const [candidate] = store.listDedupCandidates("p");

      expect(store.resolveDedupCandidate(candidate.id, "distinct")).toBe(true);
      expect(sweepProjectCandidates(store.db, "p", CFG)).toBe(0);
      expect(store.listDedupCandidates("p").find((c: any) => c.id === candidate.id)?.status).toBe("distinct");

      expect(store.resolveDedupCandidate(candidate.id, "dismissed")).toBe(true);
      expect(store.listDedupCandidates("p").find((c: any) => c.id === candidate.id)?.status).toBe("dismissed");
    });

    it("resolveDedupCandidate reports an unknown id", () => {
      expect(store.resolveDedupCandidate(424242, "distinct")).toBe(false);
    });

    it("listDedupCandidates filters by status when asked", () => {
      seed([
        "build the worker service module",
        "worker build the service module",
        "ship the release notes draft",
        "draft the release notes ship",
        "distinct subject matter",
      ]);
      backfillProjectDedup(store.db, "p");
      sweepProjectCandidates(store.db, "p", CFG);
      const all = store.listDedupCandidates("p");
      expect(all.length).toBeGreaterThanOrEqual(2);
      store.resolveDedupCandidate(all[0].id, "dismissed");

      expect(store.listDedupCandidates("p", 100, "dismissed").map((c: any) => c.id)).toEqual([all[0].id]);
      expect(store.listDedupCandidates("p", 100, "pending").map((c: any) => c.id)).not.toContain(all[0].id);
      expect(store.listDedupCandidates(undefined, 100, "dismissed").map((c: any) => c.id)).toEqual([all[0].id]);
      expect(store.listDedupCandidates("p")).toHaveLength(all.length);
    });

    // `LIMIT ?` takes neither a float ("datatype mismatch") nor a negative number
    // (SQLite reads it as "no limit"), so the count is clamped before binding.
    // Three distinct near-dup pairs give enough rows for both shapes to show.
    it("listDedupCandidates clamps a fractional or negative count", () => {
      seed([
        "build the worker service module",
        "worker build the service module",
        "ship the release notes draft",
        "draft the release notes ship",
        "audit the import graph edges",
        "the import graph edges audit",
        "distinct subject matter",
      ]);
      backfillProjectDedup(store.db, "p");
      sweepProjectCandidates(store.db, "p", CFG);
      const total = store.listDedupCandidates("p").length;
      expect(total).toBe(3);

      // A float used to throw; it now truncates to a bounded read.
      expect(store.listDedupCandidates("p", 2.5)).toHaveLength(2);
      // A negative count is "no limit" to SQLite, which would return every row.
      expect(store.listDedupCandidates("p", -1)).toHaveLength(1);
      expect(store.listDedupCandidates("p", 0)).toHaveLength(1);
      // A non-finite count falls back to the default rather than binding as NaN.
      expect(store.listDedupCandidates("p", Number.NaN)).toHaveLength(total);
      expect(store.listDedupCandidates("p", Number.POSITIVE_INFINITY)).toHaveLength(total);

      // The unfiltered read binds the same clamped count, not the raw one.
      expect(store.listDedupCandidates(undefined, -1)).toHaveLength(1);
      expect(store.listDedupCandidates(undefined, 2.5)).toHaveLength(2);
      expect(store.listDedupCandidates(undefined, Number.NaN)).toHaveLength(total);
    });

    it("runDedupScan covers every project", () => {
      seed(["one alpha", "two beta"], "projA");
      seed(["three gamma", "four delta"], "projB");
      const report = store.runDedupScan();
      expect(report.map((r: any) => r.project).sort()).toEqual(["projA", "projB"]);
      expect(report.every((r: any) => r.docs === 2)).toBe(true);
    });
  });
});

describe("dedup-store.test.ts", () => {
  describe("dedup-store: token_df maintenance + IDF lookup (#3038)", () => {
    let store: any;
    beforeEach(() => {
      store = new SessionStore(":memory:");
    });
    afterEach(() => store.close());

    it("bumps df per UNIQUE title token and increments project doc_count", () => {
      bumpTokenDf(store.db, "p", "added rdlp-api crate crate"); // 'crate' twice -> counted once
      const df = (t: string) =>
        (store.db.prepare("SELECT df FROM token_df WHERE project=? AND token=?").get("p", t) as any)?.df ?? 0;
      expect(df("added")).toBe(1);
      expect(df("rdlp-api")).toBe(1);
      expect(df("crate")).toBe(1);
      expect(getProjectDocCount(store.db, "p")).toBe(1);

      bumpTokenDf(store.db, "p", "added plugin");
      expect(df("added")).toBe(2);
      expect(df("plugin")).toBe(1);
      expect(getProjectDocCount(store.db, "p")).toBe(2);
      bumpTokenDf(store.db, "p2", "added");
      expect(df("added")).toBe(2);
    });

    it("buildProjectIdf weights a rare token above a common one", () => {
      for (let i = 0; i < 20; i++) bumpTokenDf(store.db, "p", `common token-${i}`); // 'common' in all 20
      bumpTokenDf(store.db, "p", "common raretoken"); // 'raretoken' in 1
      const { idfFn, docCount } = buildProjectIdf(store.db, "p");
      expect(docCount).toBe(21);
      expect(idfFn("raretoken")).toBeGreaterThan(idfFn("common"));
      expect(idfFn("never-seen")).toBeGreaterThan(idfFn("raretoken")); // df=0 -> highest
    });

    it("computeTitleNormKey: equal for normalization-equivalent titles, distinct per project, null for empty", () => {
      expect(computeTitleNormKey("p", "claude", "On-Demand Checkpoint.")).toBe(
        computeTitleNormKey("p", "claude", "on demand checkpoint"),
      );
      expect(computeTitleNormKey("p1", "claude", "same title")).not.toBe(
        computeTitleNormKey("p2", "claude", "same title"),
      ); // project-scoped
      expect(computeTitleNormKey("p", "claude", "same title")).not.toBe(
        computeTitleNormKey("p", "codex", "same title"),
      ); // platform-scoped
      expect(computeTitleNormKey("p", null, "same title")).toBe(computeTitleNormKey("p", "claude", "same title")); // unknown platform = default
      expect(computeTitleNormKey("p", "claude", "same title", true)).not.toBe(
        computeTitleNormKey("p", "claude", "same title"),
      ); // agent-scoped (#3310)
      expect(computeTitleNormKey("p", "claude", "Added X")).not.toBe(computeTitleNormKey("p", "claude", "Removed X"));
      for (const empty of [null, "", "   ", "!!!", "🔵"]) expect(computeTitleNormKey("p", "claude", empty)).toBeNull();
    });
  });
});

describe("dedup-sweep-postings.test.ts", () => {
  const cfg = {
    cosineThreshold: 0.1,
    idfVetoDf: 10,
    minSharedTokens: 2,
    maxScan: 2000,
    maxBackfillRows: 50000,
  };

  describe("full dedup sweep across overlapping postings", () => {
    it("retains every unique reorder pair, its score and review status across interleaved projects", () => {
      const store = new SessionStore(":memory:");
      try {
        for (const project of ["project", "other"]) {
          const session = store.createSDKSession(`content-${project}`, project, "prompt");
          store.updateMemorySessionId(session, `memory-${project}`);
        }
        const insert = store.db.prepare(`INSERT INTO observations
        (memory_session_id, project, type, title, created_at, created_at_epoch)
        VALUES (?, ?, 'discovery', ?, '2026-01-01T00:00:00.000Z', 1)`);
        const expected: number[][] = [];
        store.db.transaction(() => {
          for (let group = 0; group < 12; group++) {
            const a = `topic-${group}`;
            const b = `component-${group}`;
            const titles = [
              `${a} ${b} common`,
              `${b} ${a} common`,
              `common ${a} ${a} ${b}`,
              ...Array.from({ length: 5 }, (_, member) => `${a} ${b} common revision-${group}-${member}`),
            ];
            const ids = titles.map((title) => {
              const id = Number(insert.run("memory-project", "project", title).lastInsertRowid);
              insert.run("memory-other", "other", title);
              return id;
            });
            expected.push([ids[1], ids[0]], [ids[2], ids[0]], [ids[2], ids[1]]);
          }
        })();
        backfillProjectDedup(store.db, "project");
        backfillProjectDedup(store.db, "other");
        expect(sweepProjectCandidates(store.db, "project", cfg)).toBe(expected.length);
        const candidates = store.db
          .prepare(
            `SELECT observation_id, duplicate_of_id, score, status
        FROM observation_dedup_candidates ORDER BY observation_id, duplicate_of_id`,
          )
          .all() as Array<{
          observation_id: number;
          duplicate_of_id: number;
          score: number;
          status: string;
        }>;
        expect(candidates.map((row) => [row.observation_id, row.duplicate_of_id])).toEqual(expected);
        for (const candidate of candidates) {
          expect(candidate.score).toBeCloseTo(1, 12);
          expect(candidate.status).toBe("pending");
        }
        store.db.exec("UPDATE observation_dedup_candidates SET status = 'dismissed'");
        expect(sweepProjectCandidates(store.db, "project", cfg)).toBe(0);
        expect(
          store.db.prepare("SELECT COUNT(*) count FROM observation_dedup_candidates WHERE status = 'dismissed'").get(),
        ).toEqual({ count: expected.length });

        // 'common' appears in every title and is excluded from the posting gate.
        // Repeated copies of a token must not count as additional shared tokens.
        expect(
          sweepProjectCandidates(store.db, "other", {
            ...cfg,
            minSharedTokens: 3,
          }),
        ).toBe(0);
        expect(
          store.db.prepare("SELECT COUNT(*) count FROM observation_dedup_candidates WHERE project = 'other'").get(),
        ).toEqual({ count: 0 });
      } finally {
        store.close();
      }
    });
  });
});

describe("deliverable-declaration.test.ts", () => {
  describe("deliverable declaration after an inferred copy", () => {
    const databases: Database[] = [];
    afterEach(() => databases.splice(0).forEach((db) => db.close()));

    function database() {
      const db = new Database(":memory:");
      databases.push(db);
      createDeliverablesSchema(db);
      return db;
    }

    const inferred = {
      project: "report",
      contentSessionId: "session-1",
      platformSource: "claude",
      title: "draft",
      kind: "document",
      sourcePath: "/scratch/report.pdf",
      bucketPath: "/data/deliverables/report/report-abcd1234.pdf",
      bytes: 50,
      sha256: "a".repeat(64),
      declared: false,
      toolUseId: "write-1",
      occurredAtEpoch: 1000,
      createdAtEpoch: 2000,
    };
    const declared = {
      ...inferred,
      declared: true,
      title: "Quarterly report",
      listName: "quarterly-report",
      field: "work_product",
      toolUseId: "attach-1",
      occurredAtEpoch: 3000,
      createdAtEpoch: 4000,
    };

    it("preserves an explicit title and attachment when the bytes were already captured", () => {
      const db = database();
      const first = recordDeliverable(db, inferred);
      expect(recordDeliverable(db, declared)).toEqual({
        id: first.id,
        inserted: false,
      });
      expect(getDeliverable(db, first.id)).toMatchObject({
        title: "Quarterly report",
        declared: 1,
        list_name: "quarterly-report",
        field: "work_product",
        tool_use_id: "attach-1",
        occurred_at_epoch: 3000,
        bucket_path: inferred.bucketPath,
        sha256: inferred.sha256,
        bytes: 50,
        created_at_epoch: 2000,
      });
      expect(db.query("SELECT count(*) AS n FROM deliverables").get()).toEqual({
        n: 1,
      });
    });

    it("keeps a declaration when an older inferred Stop is replayed later", () => {
      const db = database();
      const first = recordDeliverable(db, inferred);
      recordDeliverable(db, declared);
      recordDeliverable(db, { ...inferred, createdAtEpoch: 5000 });
      expect(getDeliverable(db, first.id)).toMatchObject({
        title: declared.title,
        declared: 1,
        list_name: declared.listName,
        tool_use_id: declared.toolUseId,
      });
    });

    it("still deduplicates repeated declarations and keeps sessions independent", () => {
      const db = database();
      const first = recordDeliverable(db, declared);
      recordDeliverable(db, { ...declared, title: "duplicate delivery" });
      expect(getDeliverable(db, first.id)?.title).toBe(declared.title);
      const other = recordDeliverable(db, {
        ...inferred,
        contentSessionId: "session-2",
      });
      expect(other.inserted).toBe(true);
      expect(getDeliverable(db, other.id)).toMatchObject({
        title: inferred.title,
        declared: 0,
      });
    });
  });
});

describe("file-context-json.test.ts", () => {
  it("isolates malformed modified-only metadata and searches whitespace/escaped arrays", () => {
    const store = new SessionStore(":memory:");
    try {
      const id = store.createSDKSession("modified-content", "app", "prompt");
      store.updateMemorySessionId(id, "modified-memory");
      const row = {
        memory_session_id: "modified-memory",
        project: "app",
        text: null,
        type: "discovery",
        title: "invalid",
        subtitle: null,
        facts: null,
        narrative: null,
        concepts: null,
        files_read: null,
        files_modified: null,
        prompt_number: 1,
        discovery_tokens: 0,
        created_at: new Date(1000).toISOString(),
        created_at_epoch: 1000,
      };
      const malformed = [
        "[invalid",
        '{"path":"file.ts"}',
        '"file.ts"',
        "null",
        "true",
        "42",
        "",
        " \t[invalid",
        ' \n{"path":"file.ts"}',
      ];
      // A timestamp per fixture keeps all nine as separate rows whatever the
      // import's replay match is, so every malformed value is really queried.
      for (const [index, metadata] of malformed.entries()) {
        expect(
          store.importObservation({
            ...row,
            files_modified: metadata,
            created_at_epoch: 1000 + index,
          }).imported,
        ).toBe(true);
      }
      const stored = store.db
        .query("SELECT files_modified FROM observations WHERE title = 'invalid' ORDER BY created_at_epoch")
        .all() as Array<{ files_modified: string }>;
      expect(stored.map((r) => r.files_modified)).toEqual(malformed);
      const good = store.importObservation({
        ...row,
        title: "modified",
        files_modified: ' \t\r\n["file.ts"] \n',
        created_at_epoch: 2000,
      });
      const read = store.importObservation({
        ...row,
        title: "read",
        files_read: ' ["file.ts"] ',
        created_at_epoch: 2500,
      });
      const escapedPath = 'quoted"%_\\file.ts';
      const escaped = store.importObservation({
        ...row,
        title: "escaped",
        files_modified: JSON.stringify([escapedPath]),
        created_at_epoch: 3000,
      });
      const unicode = store.importObservation({
        ...row,
        title: "unicode",
        files_modified: '["f\\u0069le.ts"]',
        created_at_epoch: 4000,
      });
      expect(getObservationsByFilePath(store.db, "file.ts", { projects: ["app"] }).map((r) => r.id)).toEqual([
        unicode.id,
        read.id,
        good.id,
      ]);
      expect(getObservationsByFilePath(store.db, escapedPath).map((r) => r.id)).toEqual([escaped.id]);
      const padded = [" ", "\t", "\r", "\n"].map((prefix, index) =>
        store.importObservation({
          ...row,
          title: "padded",
          files_modified: prefix + '["padded.ts"]',
          created_at_epoch: 5000 + index,
        }),
      );
      expect(getObservationsByFilePath(store.db, "padded.ts").map((r) => r.id)).toEqual(
        padded.map((result) => result.id).reverse(),
      );
      expect(getObservationsByFilePath(store.db, "file.ts", { projects: ["other"] })).toEqual([]);
      expect(getObservationsByFilePath(store.db, "absent.ts")).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe("import-observation-provenance.test.ts", () => {
  function session(store: SessionStore): void {
    store.ensureMemorySessionIdRegistered(store.createSDKSession("host", "app", "prompt"), "memory");
  }

  function exportedObservation(store: SessionStore): any {
    session(store);
    const result = store.storeObservation(
      "memory",
      "app",
      {
        type: "discovery",
        title: "Saved working note",
        subtitle: null,
        narrative: "Keep this decision",
        facts: [],
        concepts: ["how-it-works"],
        files_read: ["src/main.ts"],
        files_modified: [],
        metadata: JSON.stringify({
          source: "memory-file",
          sourceFingerprint: "note-revision",
          sourcePath: "/notes/decision.md",
        }),
      },
      1,
      0,
      1_700_000_000_000,
    );
    store.db
      .prepare(
        `UPDATE observations SET generated_by_model = ?, occurrence_count = ?,
    reinforcement_dates = ?, last_reinforced = ?, origin_device_id = ?, origin_local_id = ?, synced_at = ?
    WHERE id = ?`,
      )
      .run("recorded-observer", 4, '["2023-11-14","2026-11-01"]', "2026-11-01", "source-device", "99", 123, result.id);
    return store.getObservationsByIds([result.id])[0];
  }

  describe("imported observation provenance and reinforcement", () => {
    it("round-trips recorded metadata without copying device-local sync identity", () => {
      const source = new SessionStore(":memory:");
      const target = new SessionStore(":memory:");
      try {
        const exported = exportedObservation(source);
        session(target);
        const imported = target.importObservation(exported);
        const restored = target.getObservationsByIds([imported.id])[0] as any;
        for (const field of [
          "metadata",
          "generated_by_model",
          "occurrence_count",
          "reinforcement_dates",
          "last_reinforced",
        ]) {
          expect(restored[field]).toEqual(exported[field]);
        }
        expect(restored.origin_device_id).toBeNull();
        expect(restored.origin_local_id).toBeNull();
        expect(restored.synced_at).toBeNull();
        expect(target.importObservation(exported)).toEqual({
          imported: false,
          id: imported.id,
        });
      } finally {
        source.close();
        target.close();
      }
    });

    it("recognizes a restored file-memory fingerprint on the next bridge scan", () => {
      const source = new SessionStore(":memory:");
      const target = new SessionStore(":memory:");
      try {
        const exported = exportedObservation(source);
        session(target);
        const imported = target.importObservation(exported);
        const result = saveMemory(
          {
            getConnection: () => target.db,
            getSessionStore: () => target,

            getChromaSync: () => null,
          } as any,
          "app",
          {
            text: exported.narrative,
            project: "app",
            metadata: JSON.parse(exported.metadata),
          },
        );
        expect(result.id).toBe(imported.id);
        expect(target.db.query("SELECT COUNT(*) AS n FROM observations").get()).toEqual({ n: 1 });
      } finally {
        source.close();
        target.close();
      }
    });

    it("keeps legacy exports valid and does not rewrite a newer local history on replay", () => {
      const source = new SessionStore(":memory:");
      const target = new SessionStore(":memory:");
      try {
        const exported = exportedObservation(source);
        for (const field of [
          "metadata",
          "generated_by_model",
          "occurrence_count",
          "reinforcement_dates",
          "last_reinforced",
        ])
          delete exported[field];
        session(target);
        const imported = target.importObservation(exported);
        const restored = target.getObservationsByIds([imported.id])[0] as any;
        expect(restored.metadata).toBeNull();
        expect(restored.generated_by_model).toBeNull();
        expect(restored.occurrence_count).toBe(1);
        expect(restored.reinforcement_dates).toBeNull();
        target.db.prepare("UPDATE observations SET occurrence_count = 9 WHERE id = ?").run(imported.id);
        expect(target.importObservation({ ...exported, occurrence_count: 2 }).imported).toBe(false);
        expect((target.getObservationsByIds([imported.id])[0] as any).occurrence_count).toBe(9);
      } finally {
        source.close();
        target.close();
      }
    });

    it("rejects unbindable optional metadata before writing any row", () => {
      const source = new SessionStore(":memory:");
      const target = new SessionStore(":memory:");
      try {
        const exported = exportedObservation(source);
        session(target);
        for (const invalid of [
          { metadata: {} },
          { generated_by_model: [] },
          { occurrence_count: -1 },
          { reinforcement_dates: {} },
          { last_reinforced: false },
        ]) {
          expect(() => target.importObservation({ ...exported, ...invalid })).toThrow();
        }
        expect(target.db.query("SELECT COUNT(*) AS n FROM observations").get()).toEqual({ n: 0 });
      } finally {
        source.close();
        target.close();
      }
    });
  });
});

describe("import-row-identities.test.ts", () => {
  function seed() {
    const s = new SessionStore(":memory:");
    const id = s.createSDKSession("content", "app", "prompt");
    s.updateMemorySessionId(id, "memory");
    return s;
  }

  const summary = {
    memory_session_id: "memory",
    project: "app",
    request: null,
    investigated: null,
    learned: null,
    completed: null,
    next_steps: null,
    files_read: null,
    files_edited: null,
    notes: "first notes",
    prompt_number: 1,
    discovery_tokens: 0,
    created_at: new Date(1000).toISOString(),
    created_at_epoch: 1000,
  };

  it("imports every summary in a session and skips exact replay", () => {
    const s = seed();
    try {
      const first = s.importSessionSummary(summary);
      const next = {
        ...summary,
        notes: "latest notes",
        prompt_number: 2,
        created_at: new Date(2000).toISOString(),
        created_at_epoch: 2000,
      };
      const second = s.importSessionSummary(next);
      expect(second.imported).toBe(true);
      expect(second.id).not.toBe(first.id);
      expect(s.getSummaryForSession("memory")?.notes).toBe("latest notes");
      expect(s.importSessionSummary(summary)).toEqual({
        imported: false,
        id: first.id,
      });
      expect(s.importSessionSummary(next)).toEqual({
        imported: false,
        id: second.id,
      });
      expect(s.db.query("SELECT count(*) AS n FROM session_summaries").get()).toEqual({ n: 2 });
      const sameEpoch = {
        ...next,
        request: "a distinct request at the same timestamp",
      };
      const third = s.importSessionSummary(sameEpoch);
      expect(third.imported).toBe(true);
      expect(s.importSessionSummary(sameEpoch)).toEqual({
        imported: false,
        id: third.id,
      });
      expect(s.db.query("SELECT count(*) AS n FROM session_summaries").get()).toEqual({ n: 3 });
    } finally {
      s.close();
    }
  });

  it("deduplicates imported legacy observations with nullable titles", () => {
    const s = seed();
    try {
      const row = {
        ...summary,
        text: null,
        type: "discovery",
        title: null,
        subtitle: null,
        facts: null,
        narrative: "legacy observation",
        concepts: null,
        files_modified: null,
      };
      const first = s.importObservation(row);
      expect(s.importObservation(row)).toEqual({ imported: false, id: first.id });
      expect(s.importObservation({ ...row, created_at_epoch: 2000 })).toMatchObject({
        imported: true,
      });
    } finally {
      s.close();
    }
  });

  it("retains distinct summary content at the same request and timestamp", () => {
    const s = seed();
    try {
      const first = s.importSessionSummary(summary);
      const secondRow = {
        ...summary,
        notes: "different notes",
        prompt_number: 2,
      };
      const second = s.importSessionSummary(secondRow);
      expect(second.imported).toBe(true);
      expect(second.id).not.toBe(first.id);
      expect(s.importSessionSummary(secondRow)).toEqual({
        imported: false,
        id: second.id,
      });
      expect(s.getSummaryForSession("memory")?.notes).toBe("different notes");
    } finally {
      s.close();
    }
  });

  it("retains distinct nullable-title observation content at the same timestamp", () => {
    const s = seed();
    try {
      const row = {
        ...summary,
        text: null,
        type: "discovery",
        title: null,
        subtitle: null,
        facts: null,
        narrative: "first",
        concepts: null,
        files_modified: null,
      };
      const first = s.importObservation(row);
      const changed = {
        ...row,
        type: "decision",
        narrative: "second",
        agent_id: "agent-two",
      };
      const second = s.importObservation(changed);
      expect(second.imported).toBe(true);
      expect(second.id).not.toBe(first.id);
      expect(s.importObservation(changed)).toEqual({
        imported: false,
        id: second.id,
      });
      expect(s.importObservation(row)).toEqual({ imported: false, id: first.id });
    } finally {
      s.close();
    }
  });

  it("recognizes a replay after project and discovery_tokens change on the stored rows", () => {
    const s = seed();
    try {
      const row = {
        ...summary,
        text: null,
        type: "discovery",
        title: null,
        subtitle: null,
        facts: null,
        narrative: "stored before the rewrite",
        concepts: null,
        files_modified: null,
      };
      const firstSummary = s.importSessionSummary(summary);
      const firstObservation = s.importObservation(row);

      // Both columns change after a row exists, so an export taken earlier still
      // carries the old values. A turn's real token cost is filled in later...
      s.updateDiscoveryTokens([firstObservation.id], firstSummary.id, 1234);
      expect(s.importSessionSummary(summary)).toEqual({
        imported: false,
        id: firstSummary.id,
      });
      expect(s.importObservation(row)).toEqual({
        imported: false,
        id: firstObservation.id,
      });

      // ...and the cwd remap moves a session's rows to another project.
      for (const table of ["sdk_sessions", "observations", "session_summaries"]) {
        s.db.prepare(`UPDATE ${table} SET project = ? WHERE memory_session_id = ?`).run("renamed", "memory");
      }
      expect(s.importSessionSummary(summary)).toEqual({
        imported: false,
        id: firstSummary.id,
      });
      expect(s.importObservation(row)).toEqual({
        imported: false,
        id: firstObservation.id,
      });

      expect(s.db.query("SELECT count(*) AS n FROM session_summaries").get()).toEqual({ n: 1 });
      expect(s.db.query("SELECT count(*) AS n FROM observations").get()).toEqual({
        n: 1,
      });
    } finally {
      s.close();
    }
  });

  it("keeps merged_into_project on imported observations and summaries", () => {
    // An export of memory merged into another project (project merge, worktree
    // adoption) carries merged_into_project; the import must keep that link.
    const s = seed();
    try {
      const merged = {
        ...summary,
        project: "app-wt",
        merged_into_project: "app",
      };
      const summaryId = s.importSessionSummary(merged).id;
      const observationId = s.importObservation({
        ...merged,
        text: null,
        type: "discovery",
        title: "merged row",
        subtitle: null,
        facts: null,
        narrative: null,
        concepts: null,
        files_modified: null,
      }).id;
      expect(s.db.query("SELECT merged_into_project FROM session_summaries WHERE id = ?").get(summaryId)).toEqual({
        merged_into_project: "app",
      });
      expect(s.db.query("SELECT merged_into_project FROM observations WHERE id = ?").get(observationId)).toEqual({
        merged_into_project: "app",
      });
    } finally {
      s.close();
    }
  });
});

describe("import-session-titles.test.ts", () => {
  it("retains custom session titles when importing an exported session", () => {
    const source = new SessionStore(":memory:");
    const target = new SessionStore(":memory:");
    try {
      const id = source.createSDKSession("content", "app", "prompt", "Release readiness");
      source.updateMemorySessionId(id, "memory");
      const [exported] = source.getSdkSessionsBySessionIds(["memory"]);
      expect(exported.custom_title).toBe("Release readiness");
      const imported = target.importSdkSession(exported);
      expect(target.getSessionById(imported.id)?.custom_title).toBe("Release readiness");
      expect(
        target.importSdkSession({
          ...exported,
          custom_title: "Do not overwrite",
        }),
      ).toEqual({
        imported: false,
        id: imported.id,
      });
      expect(target.getSessionById(imported.id)?.custom_title).toBe("Release readiness");
    } finally {
      source.close();
      target.close();
    }
  });

  it("keeps legacy omitted and explicit null titles nullable", () => {
    const target = new SessionStore(":memory:");
    try {
      const session = {
        content_session_id: "legacy",
        memory_session_id: "memory-legacy",
        project: "app",
        platform_source: "claude",
        user_prompt: "prompt",
        started_at: new Date(1000).toISOString(),
        started_at_epoch: 1000,
        completed_at: null,
        completed_at_epoch: null,
        status: "active",
      };
      const legacy = target.importSdkSession(session);
      const nullable = target.importSdkSession({
        ...session,
        content_session_id: "nullable",
        memory_session_id: "memory-null",
        custom_title: null,
      });
      expect(target.getSessionById(legacy.id)?.custom_title).toBeNull();
      expect(target.getSessionById(nullable.id)?.custom_title).toBeNull();
    } finally {
      target.close();
    }
  });

  it("restores historical titles", () => {
    const source = new SessionStore(":memory:");
    const target = new SessionStore(":memory:");
    try {
      const id = source.createSDKSession("content", "app", "prompt", "Older backup name", "claude");
      source.updateMemorySessionId(id, "memory");
      const [exported] = source.getSdkSessionsBySessionIds(["memory"]);
      const imported = target.importSdkSession(exported);
      target.importSdkSession(exported);
      expect(target.getSessionById(imported.id)?.custom_title).toBe("Older backup name");
    } finally {
      source.close();
      target.close();
    }
  });

  it("restores legacy SQLite title strings exactly, including blank and oversized values", () => {
    const source = new SessionStore(":memory:");
    const target = new SessionStore(":memory:");
    try {
      for (const [index, title] of ["", "   ", "é".repeat(2049), "Current valid title"].entries()) {
        const id = source.createSDKSession(`content-${index}`, "app", "prompt");
        source.updateMemorySessionId(id, `memory-${index}`);
        source.db.query("UPDATE sdk_sessions SET custom_title = ? WHERE id = ?").run(title, id);
        const [exported] = source.getSdkSessionsBySessionIds([`memory-${index}`]);
        const imported = target.importSdkSession(exported);
        expect(imported.imported).toBe(true);
        expect(target.getSessionById(imported.id)?.custom_title).toBe(title);
      }
      expect(target.db.query("SELECT count(*) AS n FROM sdk_sessions").get()).toEqual({ n: 4 });
      expect(target.db.query("SELECT count(*) AS n FROM sync_outbox").get()).toEqual({ n: 0 });
    } finally {
      source.close();
      target.close();
    }
  });

  it("rejects non-string title JSON values before inserting a session", () => {
    const source = new SessionStore(":memory:");
    const target = new SessionStore(":memory:");
    try {
      const id = source.createSDKSession("content", "app", "prompt");
      source.updateMemorySessionId(id, "memory");
      const [exported] = source.getSdkSessionsBySessionIds(["memory"]);
      for (const title of [123, false, {}, []]) {
        expect(() => target.importSdkSession({ ...exported, custom_title: title as any })).toThrow();
      }
      expect(target.db.query("SELECT count(*) AS n FROM sdk_sessions").get()).toEqual({ n: 0 });
    } finally {
      source.close();
      target.close();
    }
  });
});

describe("large-id-hydration.test.ts", () => {
  describe("large native SQLite ID hydration", () => {
    let store: SessionStore;
    let ids: Record<"observations" | "summaries" | "prompts", number[]>;
    let overLimitIds: number[];
    const epoch = Date.UTC(2026, 0, 1);

    beforeEach(() => {
      store = new SessionStore(":memory:");
      ids = { observations: [], summaries: [], prompts: [] };
      for (let index = 0; index < 4; index++) {
        const project = index === 2 ? "elsewhere" : "app";
        const platform = index === 3 ? "codex" : "claude";
        const content = `content-${index}`;
        const session = store.createSDKSession(content, project, "ask", undefined, platform);
        const memory = store.ensureMemorySessionIdRegistered(session, `memory-${index}`);
        ids.observations.push(
          store.storeObservation(
            memory,
            project,
            {
              type: "discovery",
              title: `Observation ${index}`,
              subtitle: null,
              narrative: `Evidence ${index}`,
              facts: [],
              concepts: ["test-concept"],
              files_read: ["src/app.ts"],
              files_modified: [],
            },
            1,
            0,
            epoch + index,
          ).id,
        );
        ids.summaries.push(
          store.storeSummary(
            memory,
            project,
            {
              request: `Summary ${index}`,
              investigated: "",
              learned: "",
              completed: "",
              next_steps: "",
              notes: null,
            },
            1,
            0,
            epoch + index,
          ).id,
        );
        ids.prompts.push(
          store.saveUserPrompt(content, 1, `Prompt ${index}`, session, undefined, undefined, epoch + index),
        );
      }
      const option = (
        store.db.query("PRAGMA compile_options").all() as Array<{
          compile_options: string;
        }>
      ).find((row) => row.compile_options.startsWith("MAX_VARIABLE_NUMBER="))!;
      const maxVariables = Number(option.compile_options.split("=")[1]);
      // Exercise the SQLite build's real limit, without needing a large history
      // fixture. Missing candidate IDs must be ignored just as in a smaller read.
      overLimitIds = Array.from({ length: maxVariables + 1 }, (_, index) => 10000 + index);
    });

    afterEach(() => store.close());

    for (const kind of ["observations", "summaries", "prompts"] as const) {
      function hydrate(
        ids: number[],
        options: {
          limit?: number;
          project?: string;
          platformSource?: string;
          orderBy?: "date_asc" | "date_desc" | "relevance";
        } = {},
      ) {
        if (kind === "observations") return store.getObservationsByIds(ids, options);
        if (kind === "summaries") return store.getSessionSummariesByIds(ids, options);
        return store.getUserPromptsByIds(ids, options);
      }

      it(`hydrates ${kind} beyond the host-parameter limit with filters and one final limit`, () => {
        const requested = [...ids[kind], ...overLimitIds];
        const selected = hydrate(requested, {
          project: "APP",
          platformSource: "Claude Code",
          limit: 1,
        });
        expect(selected.map((row) => row.id)).toEqual([ids[kind][1]]);
        expect(
          hydrate(requested, {
            project: "app",
            platformSource: "claude",
            orderBy: "date_asc",
          }).map((row) => row.id),
        ).toEqual(ids[kind].slice(0, 2));
      });

      it(`preserves ${kind} relevance order and the empty-input behavior`, () => {
        const requested = [ids[kind][1], ids[kind][0], ids[kind][3], ...overLimitIds];
        expect(
          hydrate(requested, {
            project: "app",
            platformSource: "claude",
            orderBy: "relevance",
            limit: 2,
          }).map((row) => row.id),
        ).toEqual([ids[kind][1], ids[kind][0]]);
        expect(hydrate([])).toEqual([]);
      });
    }
  });
});

describe("manual-session-platform.test.ts", () => {
  function manualNote(title: string) {
    return {
      type: "discovery",
      title,
      subtitle: "Manual memory",
      facts: [] as string[],
      narrative: title,
      concepts: [] as string[],
      files_read: [] as string[],
      files_modified: [] as string[],
    };
  }

  describe("SessionStore manual session platform identity", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    // v15.16.0 regression: manual sessions written before the content-session
    // lookup (for example memory_session_id = content_session_id =
    // 'manual-<project>-claude') were missed, and the INSERT of the same
    // memory_session_id failed with a UNIQUE constraint, so every save in that
    // project returned 500.
    it("reuses an existing manual session whose content session id has an older shape", () => {
      const project = "legacy-project";
      const legacyId = "manual-legacy-project-claude";
      store.db
        .prepare(
          `
      INSERT INTO sdk_sessions (memory_session_id, content_session_id, project, platform_source, started_at, started_at_epoch, status)
      VALUES (?, ?, ?, 'claude', '2026-09-10T03:30:51.852Z', 1788924651852, 'active')
    `,
        )
        .run(legacyId, legacyId, project);

      const session = store.getOrCreateManualSession(project, "claude");
      store.storeObservation(session, project, manualNote("saved after upgrade"));

      expect(session).toBe(legacyId);
      expect(store.getObservationsForSession(session, "claude").map((row) => row.title)).toEqual([
        "saved after upgrade",
      ]);
      expect(store.getOrCreateManualSession(project, "claude")).toBe(legacyId);
      const count = store.db.prepare("SELECT COUNT(*) AS n FROM sdk_sessions WHERE project = ?").get(project) as {
        n: number;
      };
      expect(count.n).toBe(1);
    });

    it("keeps Cursor and Codex manual saves as separate sessions in the same project", () => {
      const project = "shared-project";
      const cursorSession = store.getOrCreateManualSession(project, "cursor");
      store.storeObservation(cursorSession, project, manualNote("cursor note"));

      const codexSession = store.getOrCreateManualSession(project, "codex");
      store.storeObservation(codexSession, project, manualNote("codex note"));

      expect(cursorSession).toBe("manual-shared-project-cursor");
      expect(codexSession).toBe("manual-shared-project-codex");
      expect(codexSession).not.toBe(cursorSession);

      const rows = store.db
        .prepare("SELECT memory_session_id, platform_source FROM sdk_sessions ORDER BY platform_source")
        .all() as Array<{ memory_session_id: string; platform_source: string }>;
      expect(rows).toEqual([
        {
          memory_session_id: "manual-shared-project-codex",
          platform_source: "codex",
        },
        {
          memory_session_id: "manual-shared-project-cursor",
          platform_source: "cursor",
        },
      ]);

      expect(store.getObservationsForSession(cursorSession, "cursor").map((row) => row.title)).toEqual(["cursor note"]);
      expect(store.getObservationsForSession(cursorSession, "codex")).toEqual([]);
      expect(store.getOrCreateManualSession(project, "cursor")).toBe(cursorSession);
      expect(
        (
          store.db
            .prepare("SELECT platform_source FROM sdk_sessions WHERE memory_session_id = ?")
            .get(cursorSession) as {
            platform_source: string;
          }
        ).platform_source,
      ).toBe("cursor");
    });
  });
});

describe("native-prompt-identity.test.ts", () => {
  describe("native prompt receipts", () => {
    it("migrates an existing prompt table and commits receipts visible to another connection", async () => {
      const dir = mkdtempSync(join(tmpdir(), "cmem-native-exit-"));
      const db = join(dir, "db.sqlite");
      let store = new SessionStore(db);
      try {
        const sid = store.createSDKSession("old-session", "project", "legacy", undefined, "hermes");
        store.saveUserPrompt("old-session", 1, "legacy", sid);
        store.db.run("DROP INDEX idx_user_prompts_legacy_window");
        store.db.run("DROP INDEX idx_user_prompts_native_identity");
        store.db.run("ALTER TABLE user_prompts DROP COLUMN native_prompt_id");
        store.db.run("ALTER TABLE user_prompts DROP COLUMN native_prompt_hash");
        store.close();
        store = new SessionStore(db);
        const receipt = store.saveNativeUserPrompt("old-session", sid, "lost-response-turn", "again");
        const second = new SessionStore(db);
        try {
          expect(second.saveNativeUserPrompt("old-session", sid, "lost-response-turn", "again")).toEqual({
            ...receipt,
            duplicate: true,
          });
        } finally {
          second.close();
        }
        expect(store.getPromptNumberFromUserPrompts("old-session", sid)).toBe(2);
        const legacy = store.db
          .query(
            "SELECT native_prompt_id, native_prompt_hash FROM user_prompts WHERE session_db_id = ? AND prompt_number = 1",
          )
          .get(sid);
        expect(legacy).toEqual({
          native_prompt_id: null,
          native_prompt_hash: null,
        });
        expect(store.getUserPrompt("old-session", 1, sid)).toBe("legacy");
      } finally {
        store.close();
        await removeTempDir(dir);
      }
    });

    it("keeps repeated real turns distinct and returns the same receipt after a lost response/restart", async () => {
      const dir = mkdtempSync(join(tmpdir(), "cmem-native-prompt-"));
      let store = new SessionStore(join(dir, "db.sqlite"));
      try {
        const sid = store.createSDKSession("native-session", "project", "again", undefined, "hermes");
        const first = store.saveNativeUserPrompt("native-session", sid, "turn-1", "again");
        const second = store.saveNativeUserPrompt("native-session", sid, "turn-2", "again");
        expect(second.id).not.toBe(first.id);
        expect(second.promptNumber).toBe(first.promptNumber + 1);
        store.close();
        store = new SessionStore(join(dir, "db.sqlite"));
        const retry = store.saveNativeUserPrompt("native-session", sid, "turn-1", "again");
        expect(retry).toEqual({ ...first, duplicate: true });
        expect(store.getPromptNumberFromUserPrompts("native-session", sid)).toBe(2);
        expect(() => store.saveNativeUserPrompt("native-session", sid, "turn-1", "different")).toThrow(
          "reused with different text",
        );
        expect(store.getPromptNumberFromUserPrompts("native-session", sid)).toBe(2);
        store.saveNativeUserPrompt("native-session", sid, "long-ask", "prefix".repeat(1000) + "first");
        expect(() =>
          store.saveNativeUserPrompt("native-session", sid, "long-ask", "prefix".repeat(1000) + "different"),
        ).toThrow("reused with different text");
        for (const invalid of ["", "white space", "x".repeat(257), "control\u0000"]) {
          expect(() => store.saveNativeUserPrompt("native-session", sid, invalid, "again")).toThrow(
            "Invalid native prompt",
          );
        }
      } finally {
        store.close();
        await removeTempDir(dir);
      }
    });

    it("scopes native IDs by session/platform, keeps old rows/imports usable, and does not reopen on a retry", () => {
      const store = new SessionStore(":memory:");
      try {
        const a = store.createSDKSession("a", "project", "text", undefined, "hermes");
        const b = store.createSDKSession("b", "project", "text", undefined, "hermes");
        const c = store.createSDKSession("a", "project", "text", undefined, "claude");
        const records = [a, b, c].map((id, i) =>
          store.saveNativeUserPrompt(i === 1 ? "b" : "a", id, "same-turn-id", "text"),
        );
        expect(new Set(records.map((record) => record.id)).size).toBe(3);
        store.db.run("UPDATE sdk_sessions SET status = 'completed' WHERE id = ?", [a]);
        store.saveNativeUserPrompt("a", a, "same-turn-id", "text");
        expect(store.getSessionById(a)?.status).toBe("completed");
        store.saveNativeUserPrompt("a", a, "next-turn-id", "text");
        expect(store.getSessionById(a)?.status).toBe("active");
        store.saveUserPrompt("b", 2, "legacy", b);
        expect(store.findRecentDuplicateUserPrompt("b", "legacy", 10_000, b)?.prompt_number).toBe(2);
        const raw = store.db
          .query("SELECT native_prompt_id FROM user_prompts WHERE session_db_id = ? AND prompt_number = 2")
          .get(b) as any;
        expect(raw.native_prompt_id).toBeNull();
        const imported = store.importUserPrompt({
          content_session_id: "b",
          prompt_number: 3,
          prompt_text: "imported",
          created_at: new Date().toISOString(),
          created_at_epoch: Date.now(),
          platform_source: "hermes",
          project: "project",
        } as any);
        expect(imported.imported).toBe(true);
        expect(store.getUserPrompt("b", 3, b)).toBe("imported");
      } finally {
        store.close();
      }
    });
  });
});

describe("observation-null-identity.test.ts", () => {
  const oldHash = (session: string, title: string, narrative: string | null) =>
    createHash("sha256")
      .update([session, title, narrative ?? ""].join("\0"))
      .digest("hex")
      .slice(0, 16);

  describe("null characters in observation identity", () => {
    it("distinguishes field boundaries while preserving ordinary hashes", () => {
      expect(computeObservationContentHash("memory", "prefix\0suffix", "body")).not.toBe(
        computeObservationContentHash("memory", "prefix", "suffix\0body"),
      );
      expect(computeObservationContentHash("memory\0prefix", "suffix", "body")).not.toBe(
        computeObservationContentHash("memory", "prefix\0suffix", "body"),
      );
      expect(computeObservationContentHash("memory", "title", "body")).toBe(oldHash("memory", "title", "body"));
    });

    for (const enabled of ["false", "true"]) {
      it(`stores distinct explicit notes and returns their own replay receipts (dedup ${enabled})`, () => {
        const before = process.env.CLAUDE_MEM_DEDUP_ENABLED;
        process.env.CLAUDE_MEM_DEDUP_ENABLED = enabled;
        const store = new SessionStore(":memory:");
        const manager = {
          getConnection: () => store.db,
          getSessionStore: () => store,

          getChromaSync: () => null,
        };
        try {
          const left = { title: "prefix\0suffix", text: "body" };
          const right = { title: "prefix", text: "suffix\0body" };
          const first = saveMemory(manager as any, "notes", left);
          const second = saveMemory(manager as any, "notes", right);
          expect(second.id).not.toBe(first.id);
          expect(saveMemory(manager as any, "notes", left).id).toBe(first.id);
          expect(saveMemory(manager as any, "notes", right).id).toBe(second.id);
          expect(store.db.query("SELECT id,title,narrative FROM observations ORDER BY id").all()).toEqual([
            { id: first.id, title: left.title, narrative: left.text },
            { id: second.id, title: right.title, narrative: right.text },
          ]);
        } finally {
          store.close();
          if (before === undefined) delete process.env.CLAUDE_MEM_DEDUP_ENABLED;
          else process.env.CLAUDE_MEM_DEDUP_ENABLED = before;
        }
      });
    }

    it("does not mistake a different legacy null-containing note for an exact replay", () => {
      const store = new SessionStore(":memory:");
      const manager = {
        getConnection: () => store.db,
        getSessionStore: () => store,

        getChromaSync: () => null,
      };
      try {
        const first = saveMemory(manager as any, "notes", {
          title: "prefix\0suffix",
          text: "body",
        });
        const row = store.db.query("SELECT memory_session_id FROM observations WHERE id=?").get(first.id) as {
          memory_session_id: string;
        };
        const legacy = oldHash(row.memory_session_id, "prefix\0suffix", "body");
        store.db.query("UPDATE observations SET content_hash=? WHERE id=?").run(legacy, first.id);
        const second = saveMemory(manager as any, "notes", {
          title: "prefix",
          text: "suffix\0body",
        });
        expect(second.id).not.toBe(first.id);
        expect(
          saveMemory(manager as any, "notes", {
            title: "prefix\0suffix",
            text: "body",
          }).id,
        ).toBe(first.id);
        expect(store.getObservationById(second.id)?.narrative).toBe("suffix\0body");
        expect(store.db.query("SELECT content_hash FROM observations WHERE id=?").get(first.id)).toEqual({
          content_hash: legacy,
        });
      } finally {
        store.close();
      }
    });

    it("keeps ingest replay receipts compatible without matching another legacy tuple", async () => {
      const store = new SessionStore(":memory:");
      const manager = {
        getSessionStore: () => store,

        getChromaSync: () => null,
      };
      const route = new MemoryIngestRoutes(manager as any);
      // Exercise the actual ingest dependency, including its pre-store replay lookup.
      const deps = (route as unknown as { buildDeps(): MemoryIngestDeps }).buildDeps();
      const input = {
        project: "notes",
        type: "discovery",
        title: "prefix\0suffix",
        narrative: "body",
        subtitle: "Imported memory (topic)",
        concepts: ["memory-import"],
        metadata: {},
        createdAtEpoch: Date.now(),
        sourceFile: "fixture.md",
      };
      try {
        const first = await deps.storeMemoryObservation(input);
        const session = store.getOrCreateManualSession("notes");
        store.db
          .query("UPDATE observations SET content_hash=? WHERE id=?")
          .run(oldHash(session, input.title, input.narrative), first.id);
        expect(await deps.storeMemoryObservation(input)).toEqual({
          id: first.id,
          deduped: true,
        });
        const changed = { ...input, title: "prefix", narrative: "suffix\0body" };
        const second = await deps.storeMemoryObservation(changed);
        expect(second.id).not.toBe(first.id);
        expect(second.deduped).toBe(false);
        expect(await deps.storeMemoryObservation(changed)).toEqual({
          id: second.id,
          deduped: true,
        });
        expect(store.db.query("SELECT COUNT(*) AS n FROM observations").get()).toEqual({ n: 2 });
      } finally {
        store.close();
      }
    });

    it("retains old row hashes and structured-variant receipts, even after the old base row is deleted", () => {
      const store = new SessionStore(":memory:");
      const session = store.createSDKSession("null-compatibility", "notes", "synthetic");
      store.updateMemorySessionId(session, "memory");
      const observation = {
        type: "discovery",
        title: "prefix\0suffix",
        narrative: "body",
        subtitle: null,
        facts: ["first"],
        concepts: [],
        files_read: [],
        files_modified: [],
      };
      const changed = { ...observation, facts: ["second"] };
      const options = { skipTitleDedup: true };
      try {
        const first = store.storeObservation("memory", "notes", observation, 0, 0, undefined, undefined, options);
        const legacy = oldHash("memory", observation.title, observation.narrative);
        store.db.query("UPDATE observations SET content_hash=? WHERE id=?").run(legacy, first.id);
        expect(store.storeObservation("memory", "notes", observation, 0, 0, undefined, undefined, options).id).toBe(
          first.id,
        );
        const second = store.storeObservation("memory", "notes", changed, 0, 0, undefined, undefined, options);
        expect(second.id).not.toBe(first.id);
        expect(store.db.query("SELECT content_hash FROM observations WHERE id=?").get(first.id)).toEqual({
          content_hash: legacy,
        });
        // Recreate a pre-fix structured variant, then remove its base row.
        store.db
          .query("UPDATE observations SET content_hash=? WHERE id=?")
          .run(computeObservationDetailsHash(legacy, changed), second.id);
        store.db.query("DELETE FROM observations WHERE id=?").run(first.id);
        expect(store.storeObservation("memory", "notes", changed, 0, 0, undefined, undefined, options).id).toBe(
          second.id,
        );
        expect(store.db.query("SELECT COUNT(*) AS n FROM observations").get()).toEqual({ n: 1 });
      } finally {
        store.close();
      }
    });

    it("does not reuse a legacy variant with matching facts but different text", () => {
      const store = new SessionStore(":memory:");
      const session = store.createSDKSession("legacy-variant-collision", "notes", "synthetic");
      store.updateMemorySessionId(session, "memory");
      const left = {
        type: "discovery",
        title: "prefix\0suffix",
        narrative: "body",
        subtitle: null,
        facts: ["first"],
        concepts: [],
        files_read: [],
        files_modified: [],
      };
      const right = {
        ...left,
        title: "prefix",
        narrative: "suffix\0body",
        facts: ["second"],
      };
      const requested = { ...left, facts: right.facts };
      const options = { skipTitleDedup: true };
      const save = (note: typeof left) =>
        store.storeObservation("memory", "notes", note, 0, 0, undefined, undefined, options);
      try {
        const first = save(left);
        const second = save(right);
        const legacy = oldHash("memory", left.title, left.narrative);
        store.db.query("UPDATE observations SET content_hash=? WHERE id=?").run(legacy, first.id);
        store.db
          .query("UPDATE observations SET content_hash=? WHERE id=?")
          .run(computeObservationDetailsHash(legacy, right), second.id);
        const actual = save(requested);
        expect(actual.id).not.toBe(second.id);
        expect(actual.id).not.toBe(first.id);
        expect(store.getObservationById(actual.id)).toMatchObject({
          title: left.title,
          narrative: left.narrative,
          facts: JSON.stringify(right.facts),
        });
        expect(save(left).id).toBe(first.id);
        expect(save(right).id).toBe(second.id);
        expect(save(requested).id).toBe(actual.id);
        expect(store.db.query("SELECT COUNT(*) AS n FROM observations").get()).toEqual({ n: 3 });
      } finally {
        store.close();
      }
    });
  });
});

describe("observation-structured-identity.test.ts", () => {
  type Observation = Parameters<SessionStore["storeObservation"]>[2];

  const observation = (changes: Partial<Observation> = {}): Observation => ({
    type: "discovery",
    title: "Build configuration",
    subtitle: null,
    narrative: null,
    facts: ["Use the amber target"],
    concepts: [],
    files_read: [],
    files_modified: [],
    ...changes,
  });

  describe("structured observation identity", () => {
    let store: SessionStore;
    let previousDedup: string | undefined;
    beforeEach(() => {
      previousDedup = process.env.CLAUDE_MEM_DEDUP_ENABLED;
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "false";
      store = new SessionStore(":memory:");
      const id = store.createSDKSession("structured-content", "project", "prompt");
      store.updateMemorySessionId(id, "structured-memory");
    });
    afterEach(() => {
      store.close();
      if (previousDedup === undefined) delete process.env.CLAUDE_MEM_DEDUP_ENABLED;
      else process.env.CLAUDE_MEM_DEDUP_ENABLED = previousDedup;
    });

    it("stores and recalls distinct fact-only observations with the same title", () => {
      const search = new SessionSearch(store.db);
      const first = observation();
      const second = observation({ facts: ["Use the violet target"] });
      const result = store.storeObservations("structured-memory", "project", [first, second, first, second], null);
      const [firstId, secondId] = result.observationIds;
      expect(firstId).not.toBe(secondId);
      expect(result.observationIds).toEqual([firstId, secondId, firstId, secondId]);
      expect(result.insertedObservationIds).toEqual([firstId, secondId]);
      expect(search.searchObservations("violet", { project: "project" }).map((row) => row.id)).toEqual([secondId]);
      expect(store.getObservationById(firstId)?.facts).toBe(JSON.stringify(first.facts));
      expect(store.getObservationById(secondId)?.facts).toBe(JSON.stringify(second.facts));
    });

    it.each([
      ["subtitle", { subtitle: "Changed compiler flags" }],
      ["type", { type: "decision" }],
      ["concepts", { concepts: ["trade-off"] }],
    ] as [string, Partial<Observation>][])("retains different %s under the same title and narrative", (_, changes) => {
      const first = store.storeObservation("structured-memory", "project", observation());
      const changed = observation(changes);
      const second = store.storeObservation("structured-memory", "project", changed);
      expect(second.id).not.toBe(first.id);
      expect(store.storeObservation("structured-memory", "project", changed).id).toBe(second.id);
      expect(store.db.query("SELECT COUNT(*) AS n FROM observations").get()).toEqual({ n: 2 });
    });

    it("keeps a legacy row and its hash while deduplicating retries of both variants", () => {
      const first = store.storeObservation("structured-memory", "project", observation());
      const legacyHash = computeObservationContentHash("structured-memory", observation().title, null);
      // Imported JSON may use different whitespace without changing the facts.
      store.db.query("UPDATE observations SET facts = ? WHERE id = ?").run('[\n  "Use the amber target"\n]', first.id);
      const changed = observation({ facts: ["Use the violet target"] });
      const second = store.storeObservation("structured-memory", "project", changed);
      expect(second.id).not.toBe(first.id);
      expect(store.storeObservation("structured-memory", "project", observation()).id).toBe(first.id);
      expect(store.storeObservation("structured-memory", "project", changed).id).toBe(second.id);
      expect(store.db.query("SELECT content_hash FROM observations WHERE id = ?").get(first.id)).toEqual({
        content_hash: legacyHash,
      });
    });

    it("preserves authored details with exact-only dedup while keeping title merging opt-in", () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      const first = observation();
      const second = observation({ facts: ["Use the violet target"] });
      const options = { skipTitleDedup: true };
      const result = store.storeObservations(
        "structured-memory",
        "project",
        [first, second, first, second],
        null,
        1,
        0,
        undefined,
        undefined,
        options,
      );
      expect(new Set(result.observationIds).size).toBe(2);
      expect(result.insertedObservationIds).toHaveLength(2);
      expect(store.db.query("SELECT SUM(occurrence_count) AS n FROM observations").get()).toEqual({ n: 2 });
      const merged = store.storeObservation(
        "structured-memory",
        "project",
        observation({ facts: ["A third variant"] }),
      );
      expect(merged.id).toBe(result.observationIds[0]);
      expect(merged.mergedIntoExisting).toBe(true);
    });

    it("still recognizes a retained variant after the legacy-hash row is deleted", () => {
      const first = store.storeObservation("structured-memory", "project", observation());
      const changed = observation({ facts: ["Use the violet target"] });
      const second = store.storeObservation("structured-memory", "project", changed);
      store.db.query("DELETE FROM observations WHERE id = ?").run(first.id);
      expect(store.storeObservation("structured-memory", "project", changed).id).toBe(second.id);
      expect(store.db.query("SELECT COUNT(*) AS n FROM observations").get()).toEqual({ n: 1 });
    });
  });
});

describe("project-catalog-deduplication.test.ts", () => {
  describe("project catalog source deduplication", () => {
    let store: SessionStore;
    let sequence: number;
    beforeEach(() => {
      store = new SessionStore(":memory:");
      sequence = 0;
    });
    afterEach(() => store.close());

    function row(project: string, source: string, epoch: number) {
      const id = store.createSDKSession(`catalog-${++sequence}`, project, "request", undefined, source);
      // Historical rows can contain source aliases; the catalog normalizes them.
      store.db.run("UPDATE sdk_sessions SET platform_source = ?, started_at_epoch = ? WHERE id = ?", [
        source,
        epoch,
        id,
      ]);
    }

    it("collapses source aliases while retaining the most recently seen project order", () => {
      row("shared", "claude-code", 1);
      row("older", "CLAUDE CODE", 5);
      row("shared", "claude", 8);
      row("latest", "claude-code", 9);
      expect(store.getProjectCatalog()).toEqual({
        projects: ["latest", "shared", "older"],
        sources: ["claude"],
        projectsBySource: { claude: ["latest", "shared", "older"] },
      });
    });

    it("keeps literal project case and each platform membership", () => {
      row("App", "claude", 3);
      row("app", "claude-code", 2);
      row("App", "codex", 1);
      expect(store.getProjectCatalog()).toEqual({
        projects: ["App", "app"],
        sources: ["claude", "codex"],
        projectsBySource: { claude: ["App", "app"], codex: ["App"] },
      });
    });

    it("supports prototype-named sources and projects as literal catalog keys", () => {
      row("__proto__", "__proto__", 3);
      row("constructor", "__proto__", 2);
      row("__proto__", "constructor", 1);
      const catalog = store.getProjectCatalog();
      expect(catalog.projects).toEqual(["__proto__", "constructor"]);
      expect(catalog.sources).toEqual(["__proto__", "constructor"]);
      expect(Object.hasOwn(catalog.projectsBySource, "__proto__")).toBe(true);
      expect(catalog.projectsBySource.__proto__).toEqual(["__proto__", "constructor"]);
      expect(catalog.projectsBySource.constructor).toEqual(["__proto__"]);
    });

    it("keeps empty and observer-only projects out of an otherwise empty catalog", () => {
      row("", "claude", 1);
      row(OBSERVER_SESSIONS_PROJECT, "codex", 2);
      expect(store.getProjectCatalog()).toEqual({
        projects: [],
        sources: [],
        projectsBySource: {},
      });
    });
  });
});

describe("project-key-case.test.ts", () => {
  // #3531 — two checkouts whose directory names differ only in case

  // (`PasteyPal` vs `pasteypal`) used to fork memory into two buckets because

  // project keys were compared with BINARY collation. Reads now compare with

  // COLLATE NOCASE; stored keys are never rewritten, so nothing is re-keyed and

  // there is nothing to remap for cloud sync.

  const NOCASE_SCHEMA_VERSION = 55;

  function seed(store: SessionStore, contentId: string, memoryId: string, project: string, title: string): void {
    const sessionDbId = store.createSDKSession(contentId, project, "prompt");
    store.ensureMemorySessionIdRegistered(sessionDbId, memoryId);
    store.storeObservation(
      memoryId,
      project,
      {
        type: "discovery",
        title,
        subtitle: null,
        facts: [],
        narrative: `${title} narrative`,
        concepts: [],
        files_read: [],
        files_modified: [],
      },
      1,
    );
  }

  describe("case-insensitive project keys (#3531)", () => {
    it("records its schema version and creates the NOCASE indexes", () => {
      const store = new SessionStore(":memory:");
      try {
        const version = store.db
          .prepare("SELECT version FROM schema_versions WHERE version = ?")
          .get(NOCASE_SCHEMA_VERSION) as { version: number } | undefined;
        expect(version?.version).toBe(NOCASE_SCHEMA_VERSION);

        const indexes = (
          store.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%nocase'")
            .all() as Array<{
            name: string;
          }>
        )
          .map((row) => row.name)
          .sort();
        expect(indexes).toEqual([
          "idx_advisor_calls_project_nocase",
          "idx_observations_merged_into_nocase",
          "idx_observations_project_nocase",
          "idx_sdk_sessions_project_nocase",
          "idx_summaries_merged_into_nocase",
          "idx_summaries_project_nocase",
        ]);
      } finally {
        store.close();
      }
    });

    it("never rewrites stored keys", () => {
      const store = new SessionStore(":memory:");
      try {
        seed(store, "content-a", "memory-a", "PasteyPal", "MACHINE_A");
        const stored = store.db.prepare("SELECT project FROM observations").all() as Array<{ project: string }>;
        expect(stored.map((row) => row.project)).toEqual(["PasteyPal"]);
      } finally {
        store.close();
      }
    });

    it("lists every stored spelling of a project for exact-match stores like Chroma", () => {
      const store = new SessionStore(":memory:");
      try {
        seed(store, "content-a", "memory-a", "PasteyPal", "MACHINE_A");
        seed(store, "content-b", "memory-b", "pasteypal", "MACHINE_B");
        seed(store, "content-c", "memory-c", "other-project", "UNRELATED");

        expect(store.getProjectReadKeys(["PASTEYPAL"]).sort()).toEqual(["PASTEYPAL", "PasteyPal", "pasteypal"]);
        expect(store.getProjectReadKeys(["never-seen"])).toEqual(["never-seen"]);
      } finally {
        store.close();
      }
    });

    it("search filters match a project across case", () => {
      const store = new SessionStore(":memory:");
      try {
        seed(store, "content-a", "memory-a", "PasteyPal", "MACHINE_A");
        seed(store, "content-b", "memory-b", "pasteypal", "MACHINE_B");
        seed(store, "content-c", "memory-c", "other-project", "UNRELATED");

        const search = new SessionSearch(store.db);
        const titles = search
          .searchObservations(undefined, { project: "pasteypal", limit: 10 })
          .map((row) => row.title)
          .sort();
        expect(titles).toEqual(["MACHINE_A", "MACHINE_B"]);
      } finally {
        store.close();
      }
    });

    it("search follows merged_into_project across case", () => {
      const store = new SessionStore(":memory:");
      try {
        // A worktree row adopted into the repo under one spelling (#3641) is found
        // by a search for another spelling of the repo.
        seed(store, "content-wt", "memory-wt", "PasteyPal/feature-x", "ADOPTED_WORKTREE");
        store.db
          .prepare("UPDATE observations SET merged_into_project = ? WHERE memory_session_id = ?")
          .run("PasteyPal", "memory-wt");
        seed(store, "content-c", "memory-c", "other-project", "UNRELATED");

        const search = new SessionSearch(store.db);
        const titles = search
          .searchObservations(undefined, { project: "pasteypal", limit: 10 })
          .map((row) => row.title);
        expect(titles).toEqual(["ADOPTED_WORKTREE"]);
      } finally {
        store.close();
      }
    });
  });
});

describe("project-read-keys-counterexamples.test.ts", () => {
  describe("whole-project promotion counterexamples", () => {
    let store: SessionStore;
    beforeEach(() => {
      store = new SessionStore(":memory:");
      const session = store.createSDKSession("source-content", "Source", "request");
      store.ensureMemorySessionIdRegistered(session, "source-memory");
      row("observations", "Source", "target");
      row("session_summaries", "source", "TARGET");
    });
    afterEach(() => store.close());

    function row(table: "observations" | "session_summaries", project: string, mergedInto: string | null) {
      const extra = table === "observations" ? ", type, title" : ", request";
      const values = table === "observations" ? ", 'discovery', 'record'" : ", 'request'";
      store.db.run(
        `INSERT INTO ${table} (memory_session_id, project, merged_into_project, created_at, created_at_epoch${extra})
      VALUES ('source-memory', ?, ?, '2026-01-01T00:00:00.000Z', 1767225600000${values})`,
        [project, mergedInto],
      );
    }

    for (const table of ["observations", "session_summaries"] as const) {
      for (const destination of [null, "", "other"]) {
        it(`does not promote a source with ${table} pointing to ${JSON.stringify(destination)}`, () => {
          row(table, "SOURCE", destination);
          expect(projectReadKeys(store.db, ["target"]).sort()).toEqual(["TARGET", "target"]);
        });
      }
    }

    it("retains all source and destination spellings for a complete merge", () => {
      row("observations", "SOURCE", "Target");
      expect(projectReadKeys(store.db, ["target"]).sort()).toEqual([
        "SOURCE",
        "Source",
        "TARGET",
        "Target",
        "source",
        "target",
      ]);
    });

    it("accepts a source split across multiple requested destinations", () => {
      row("observations", "SOURCE", "second");
      row("session_summaries", "Source", "SECOND");
      expect(projectReadKeys(store.db, ["target", "second"]).sort()).toEqual([
        "SECOND",
        "SOURCE",
        "Source",
        "TARGET",
        "second",
        "source",
        "target",
      ]);
    });
  });
});

describe("project-read-keys-covering.test.ts", () => {
  // v64: projectReadKeys runs on every SessionStart render (context cache). Its

  // merged-into lookups must be answered from an index, never by loading rows.

  // Every table access in a plan is checked, not just one: a single

  // `COVERING INDEX` in the combined plan can hide a count that reads table

  // rows (#4789 review).

  describe("projectReadKeys index use (v64)", () => {
    it("answers every lookup from a covering index", () => {
      const store = new SessionStore(":memory:");
      const prepare = store.db.prepare;
      const queries: string[] = [];
      try {
        store.db.prepare = ((...args: Parameters<typeof prepare>) => {
          queries.push(args[0]);
          return prepare.apply(store.db, args);
        }) as typeof prepare;
        try {
          projectReadKeys(store.db, ["app"]);
        } finally {
          store.db.prepare = prepare;
        }
        expect(queries.length).toBeGreaterThan(0);
        for (const sql of queries) {
          const plan = (
            store.db.query(`EXPLAIN QUERY PLAN ${sql}`).all("app") as Array<{
              detail: string;
            }>
          ).map((row) => row.detail);
          const tableAccesses = plan.filter((line) =>
            /\b(SCAN|SEARCH)\s+(observations|session_summaries|sdk_sessions)\b/.test(line),
          );
          expect(tableAccesses.length).toBeGreaterThan(0);
          for (const access of tableAccesses) {
            expect(access).toContain("USING COVERING INDEX");
          }
        }
      } finally {
        store.close();
      }
    });
  });
});

describe("project-read-keys.test.ts", () => {
  // #4782 — a project whose rows were merged into a requested one must not become

  // a read key itself. Reads follow merged_into_project per row (projectScopeSql,

  // gate P2-4), so promoting the source project would expose every unstamped row

  // of it too: one adopted row pulled the whole workspace into the read scope.

  function seedProject(store: SessionStore, hostId: string, project: string, titles: string[]): string {
    const sessionDbId = store.createSDKSession(hostId, project, "prompt");
    const memorySessionId = store.ensureMemorySessionIdRegistered(sessionDbId, "memory-" + hostId);
    let epoch = 1_700_000_000_000;
    for (const title of titles) {
      store.storeObservation(
        memorySessionId,
        project,
        {
          type: "discovery",
          title,
          subtitle: null,
          facts: [],
          narrative: "n",
          concepts: ["how-it-works"],
          files_read: [],
          files_modified: [],
        },
        1,
        0,
        epoch,
      );
      store.storeSummary(
        memorySessionId,
        project,
        {
          request: title,
          investigated: "i",
          learned: "l",
          completed: "c",
          next_steps: "n",
          notes: null,
        },
        1,
        0,
        epoch,
      );
      epoch += 60_000;
    }
    return memorySessionId;
  }

  describe("projectReadKeys adopted-row scoping (#4782)", () => {
    it("does not promote a merged-from project to a full read key", () => {
      const store = new SessionStore(":memory:");
      try {
        // The issue's scenario: one hand-picked VibeCoding row adopted into
        // nuviapel; the rest of VibeCoding stays untouched.
        seedProject(store, "source", "VibeCoding", ["ADOPTED", "KEEPS_TO_ITSELF"]);
        seedProject(store, "target", "nuviapel", ["NUVIAPEL_ROW"]);
        store.db.run(`UPDATE observations SET merged_into_project = 'nuviapel' WHERE title = 'ADOPTED'`);
        store.db.run(`UPDATE session_summaries SET merged_into_project = 'nuviapel' WHERE request = 'ADOPTED'`);

        expect(projectReadKeys(store.db, ["nuviapel"])).toEqual(["nuviapel"]);
      } finally {
        store.close();
      }
    });

    it("still reads adopted rows through the row-level merged scope (gate P2-4)", () => {
      const store = new SessionStore(":memory:");
      try {
        seedProject(store, "source", "VibeCoding", ["ADOPTED", "KEEPS_TO_ITSELF"]);
        seedProject(store, "target", "nuviapel", ["NUVIAPEL_ROW"]);
        store.db.run(`UPDATE observations SET merged_into_project = 'nuviapel' WHERE title = 'ADOPTED'`);

        const scope = projectScopeSql("o", ["nuviapel"], { includeMerged: true });
        const titles = (
          store.db
            .prepare(`SELECT title FROM observations o WHERE ${scope.sql} ORDER BY title`)
            .all(...scope.params) as Array<{ title: string }>
        ).map((row) => row.title);

        // The stamped row and the project's own rows, never the unstamped ones.
        // (Ordered by title: both seeds share one epoch, so an epoch order ties.)
        expect(titles).toEqual(["ADOPTED", "NUVIAPEL_ROW"]);
      } finally {
        store.close();
      }
    });

    it("still promotes a source project merged wholesale (gate P2-4 chain)", () => {
      const store = new SessionStore(":memory:");
      try {
        // `project merge repo/feature repo`, then `project merge repo work`:
        // every row of each source is stamped, so the chain stays readable.
        seedProject(store, "wt", "repo/feature", ["WORKTREE_RECORD"]);
        seedProject(store, "repo", "repo", ["REPO_RECORD"]);
        seedProject(store, "work", "work", ["WORK_RECORD"]);
        store.db.run(`UPDATE observations SET merged_into_project = 'repo' WHERE title = 'WORKTREE_RECORD'`);
        store.db.run(`UPDATE session_summaries SET merged_into_project = 'repo' WHERE request = 'WORKTREE_RECORD'`);
        store.db.run(`UPDATE observations SET merged_into_project = 'work' WHERE title = 'REPO_RECORD'`);
        store.db.run(`UPDATE session_summaries SET merged_into_project = 'work' WHERE request = 'REPO_RECORD'`);

        // Each source is a whole merge into a known key, so the complete chain
        // is available if work is subsequently merged into another environment.
        expect(projectReadKeys(store.db, ["work"])).toEqual(["work", "repo", "repo/feature"]);
      } finally {
        store.close();
      }
    });

    it("does not promote a project with an unstamped summary row", () => {
      const store = new SessionStore(":memory:");
      try {
        seedProject(store, "source", "VibeCoding", ["ADOPTED"]);
        seedProject(store, "target", "nuviapel", ["NUVIAPEL_ROW"]);
        store.db.run(`UPDATE observations SET merged_into_project = 'nuviapel' WHERE title = 'ADOPTED'`);
        // One summary left unstamped: the adoption never covered the whole project.
        store.db.run(`UPDATE session_summaries SET merged_into_project = NULL`);

        expect(projectReadKeys(store.db, ["nuviapel"])).toEqual(["nuviapel"]);
      } finally {
        store.close();
      }
    });

    it("expands a large project catalog without duplicating its SQLite bind slots", () => {
      const store = new SessionStore(":memory:");
      try {
        seedProject(store, "cased", "CaseSensitive", ["CATALOG_ROW"]);
        const requested = [...Array.from({ length: 4_000 }, (_, i) => "p" + i), "casesensitive"];
        expect(projectReadKeys(store.db, requested)).toEqual([...requested, "CaseSensitive"]);
      } finally {
        store.close();
      }
    });
  });
});

describe("prompt-number-sparse-history.test.ts", () => {
  let store: SessionStore;

  afterEach(() => store?.close());

  function setup() {
    store = new SessionStore(":memory:");
    const sid = store.createSDKSession("content", "project", "prompt");
    for (const [number, epoch] of [
      [5, 100],
      [7, 200],
    ]) {
      store.importUserPrompt({
        content_session_id: "content",
        platform_source: "claude-code",
        prompt_number: number,
        prompt_text: `turn ${number}`,
        created_at: new Date(epoch).toISOString(),
        created_at_epoch: epoch,
      });
    }
    return sid;
  }

  it("continues native prompt numbering after a partial history import", () => {
    const sid = setup();
    expect(store.saveNativeUserPrompt("content", sid, "next-turn", "new ask").promptNumber).toBe(8);
  });

  it("uses the persisted prompt number for delayed events, not the row count", () => {
    const sid = setup();
    expect(store.getPromptNumberFromUserPrompts("content", sid, 150)).toBe(5);
    expect(store.getPromptNumberFromUserPrompts("content", sid, 50)).toBe(0);
    expect(store.getPromptNumberFromUserPrompts("content", sid, 250)).toBe(7);
  });
});

describe("returning-reads-with-all.test.ts", () => {
  // System SQLite 3.37 (macOS 12, used by bun:sqlite there) throws

  // "SQL logic error" when a statement with RETURNING is read with `.get()`

  // (#5497). Every bun:sqlite RETURNING statement must be read with `.all()`.

  // Postgres code (`pool.query`) is not affected and is skipped.

  const SRC = join(import.meta.dir, "..", "..", "src");

  const POSTGRES_DIRS = [join(SRC, "storage", "postgres"), join(SRC, "server")];

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return /\.tsx?$/.test(name) ? [path] : [];
    });
  }

  function returningGetSites(text: string): string[] {
    const sites: string[] = [];
    // Inline SQL: `... RETURNING id\n  `).get(
    for (const match of text.matchAll(/RETURNING[^`]*`\s*\)\s*\.get\(/g)) sites.push(match[0].slice(0, 40));
    // Named SQL constants: const X = `... RETURNING ...`; later query(X).get( / prepare(X).get(
    for (const match of text.matchAll(/const\s+([A-Z0-9_]+)\s*=\s*`([^`]*)`/g)) {
      if (!/\bRETURNING\b/.test(match[2])) continue;
      const use = new RegExp(`(?:query|prepare)\\(\\s*${match[1]}\\s*\\)\\s*\\.get\\(`);
      if (use.test(text)) sites.push(`${match[1]}.get(`);
    }
    return sites;
  }

  describe("bun:sqlite RETURNING statements", () => {
    it("are read with .all(), never .get() (SQLite 3.37 throws on .get)", () => {
      const offenders = sourceFiles(SRC)
        .filter((path) => !POSTGRES_DIRS.some((dir) => path.startsWith(dir)))
        .flatMap((path) =>
          returningGetSites(readFileSync(path, "utf8")).map((site) => `${relative(SRC, path)}: ${site}`),
        );
      expect(offenders).toEqual([]);
    });

    it.each(["prepare", "query"] as const)(
      "the preload refuses prepared-variable RETURNING .get() reads from %s",
      (method) => {
        const db = new Database(":memory:");
        try {
          db.run("CREATE TABLE tripwire (id INTEGER)");
          const statement = db[method]("INSERT INTO tripwire VALUES (1) RETURNING id");
          expect(() => statement.get()).toThrow("Read SQLite RETURNING statements with .all(), not .get()");
          expect(statement.all()).toEqual([{ id: 1 }]);
          expect(db.query("SELECT id FROM tripwire").get()).toEqual({ id: 1 });
        } finally {
          db.close();
        }
      },
    );

    it("the scanner catches both inline and named-constant .get() reads", () => {
      expect(returningGetSites("db.prepare(`INSERT INTO t VALUES (?) RETURNING id\n`).get(1)")).toHaveLength(1);
      expect(
        returningGetSites("const CLAIM_SQL = `INSERT INTO t VALUES (?) RETURNING 1`;\ndb.query(CLAIM_SQL).get(1)"),
      ).toHaveLength(1);
      expect(returningGetSites("db.prepare(`INSERT INTO t VALUES (?) RETURNING id\n`).all(1)[0]")).toHaveLength(0);
    });
  });
});

describe("session-catalog-recency.test.ts", () => {
  function seed(store: SessionStore): void {
    for (let i = 0; i < 40; i++) {
      const id = store.createSDKSession(
        `catalog-${i}`,
        i % 3 === 0 ? "other" : i % 2 === 0 ? "Repo" : "repo",
        "prompt",
        `title ${i}`,
        i % 2 === 0 ? "claude" : "codex",
      );
      store.db.prepare("UPDATE sdk_sessions SET started_at_epoch = ? WHERE id = ?").run(Math.floor(i / 4), id);
      store.saveUserPrompt(`catalog-${i}`, 1, `saved ${i}`, id);
    }
  }

  describe("project session catalog recency", () => {
    for (const platformSource of [undefined, "codex"]) {
      it(`reads the actual catalog query in index order (${platformSource ?? "all platforms"})`, () => {
        const store = new SessionStore(":memory:");
        try {
          seed(store);
          const prepare = store.db.prepare;
          const statements: Statement[] = [];
          store.db.prepare = ((...args: Parameters<typeof prepare>) => {
            const statement = prepare.apply(store.db, args);
            statements.push(statement);
            return statement;
          }) as typeof prepare;
          try {
            const page = store.getSessionCatalog({
              project: "REPO",
              platformSource,
              limit: 5,
              offset: 3,
            });
            expect(page.sessions).toHaveLength(5);
            expect(page.hasMore).toBe(true);
          } finally {
            store.db.prepare = prepare;
          }
          expect(statements).toHaveLength(1);
          // SQLite expands the exact bindings from the real read; the assertion
          // does not maintain a separate copy of the catalog's SQL or predicates.
          const plan = (
            store.db.query(`EXPLAIN QUERY PLAN ${statements[0].toString()}`).all() as Array<{ detail: string }>
          ).map((row) => row.detail);
          expect(plan.some((detail) => detail.includes("USE TEMP B-TREE"))).toBe(false);
          expect(plan.some((detail) => /SEARCH s USING INDEX.*\(project=\?\)/.test(detail))).toBe(true);
        } finally {
          store.close();
        }
      });
    }

    it("preserves mixed-case project identity, tied ordering, page boundaries and item counts", () => {
      const store = new SessionStore(":memory:");
      try {
        seed(store);
        const ids = Array.from({ length: 40 }, (_, i) => i)
          .filter((i) => i % 3 !== 0)
          .reverse();
        const pages = [];
        for (let offset = 0; offset < ids.length; offset += 5) {
          const page = store.getSessionCatalog({
            project: "REPO",
            limit: 5,
            offset,
          });
          expect(page.hasMore).toBe(offset + 5 < ids.length);
          pages.push(...page.sessions);
        }
        expect(pages.map((row) => row.content_session_id)).toEqual(ids.map((i) => `catalog-${i}`));
        expect(pages.map((row) => row.project)).toEqual(ids.map((i) => (i % 2 === 0 ? "Repo" : "repo")));
        expect(pages.every((row) => row.item_count === 1)).toBe(true);
        expect(pages.map((row) => row.custom_title)).toEqual(ids.map((i) => `title ${i}`));
        expect(
          store
            .getSessionCatalog({ project: "REPO", platformSource: "codex" })
            .sessions.map((row) => row.content_session_id),
        ).toEqual(ids.filter((i) => i % 2 !== 0).map((i) => `catalog-${i}`));
        expect(store.getSessionCatalog({ project: "REPO", offset: ids.length })).toEqual({
          sessions: [],
          hasMore: false,
        });
        expect(store.getSessionCatalog({ project: "Repo " }).sessions).toEqual([]);
      } finally {
        store.close();
      }
    });

    it("reflects project moves, timestamp edits and deletions in the next page", () => {
      const store = new SessionStore(":memory:");
      try {
        seed(store);
        store.db
          .prepare("UPDATE sdk_sessions SET project = ?, started_at_epoch = ? WHERE content_session_id = ?")
          .run("REPO", 100, "catalog-0");
        expect(store.getSessionCatalog({ project: "repo", limit: 1 }).sessions[0].content_session_id).toBe("catalog-0");
        store.db.prepare("DELETE FROM sdk_sessions WHERE content_session_id = ?").run("catalog-0");
        expect(store.getSessionCatalog({ project: "repo", limit: 1 }).sessions[0].content_session_id).toBe(
          "catalog-38",
        );
        store.db.prepare("UPDATE sdk_sessions SET project = ? WHERE content_session_id = ?").run("moved", "catalog-38");
        expect(store.getSessionCatalog({ project: "repo", limit: 1 }).sessions[0].content_session_id).toBe(
          "catalog-37",
        );
      } finally {
        store.close();
      }
    });

    it("adds the ordering index when reopening an existing database without changing its rows", () => {
      const dir = mkdtempSync(join(tmpdir(), "catalog-recency-"));
      const path = join(dir, "memory.db");
      let store = new SessionStore(path);
      try {
        seed(store);
        const expected = store.getSessionCatalog();
        store.db.run("DROP INDEX IF EXISTS idx_sdk_sessions_project_nocase_recent");
        store.close();
        store = new SessionStore(path);
        expect(
          store.db.query("SELECT name FROM sqlite_master WHERE name = 'idx_sdk_sessions_project_nocase_recent'").get(),
        ).toEqual({ name: "idx_sdk_sessions_project_nocase_recent" });
        expect(store.getSessionCatalog()).toEqual(expected);
        store.close();
        store = new SessionStore(path);
        expect(store.getSessionCatalog()).toEqual(expected);
      } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("session-catalog-summary-title.test.ts", () => {
  // The Sessions list titles each row by what the session was about: the trimmed request of the

  // session's newest summary that has words (summary_title), or null when there is none.

  describe("session catalog summary_title", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    /** A session started at `startedAt`; registered with a memory session id unless `memoryId` is null. */
    function session(
      contentId: string,
      project: string,
      startedAt: number,
      memoryId: string | null = `mem-${contentId}`,
      platform = "claude",
    ): void {
      const id = store.createSDKSession(contentId, project, "first prompt", undefined, platform);
      if (memoryId) store.ensureMemorySessionIdRegistered(id, memoryId);
      store.db.prepare("UPDATE sdk_sessions SET started_at_epoch = ? WHERE id = ?").run(startedAt, id);
    }

    function summary(memoryId: string, project: string, request: string | null, createdAt: number): number {
      return Number(
        store.db
          .prepare(
            `
      INSERT INTO session_summaries (memory_session_id, project, request, created_at, created_at_epoch)
      VALUES (?, ?, ?, ?, ?)
    `,
          )
          .run(memoryId, project, request, new Date(createdAt).toISOString(), createdAt).lastInsertRowid,
      );
    }

    const row = (contentId: string) => {
      const found = store.getSessionCatalog().sessions.find((entry) => entry.content_session_id === contentId);
      if (!found) throw new Error(`${contentId} is not in the catalog`);
      return found;
    };

    it("titles a session by its newest summary, trimmed, even when an older one was saved later", () => {
      session("a", "proj", 1);
      summary("mem-a", "proj", "Older ask", 1000);
      summary("mem-a", "proj", "  Newest ask\n", 2000);
      // Saved last (higher id) but older: an import or a synced copy. Time decides, not id.
      summary("mem-a", "proj", "Late copy of an old ask", 500);

      expect(row("a").summary_title).toBe("Newest ask");
    });

    it("breaks a tie on time with the newer id", () => {
      session("tie", "proj", 1);
      summary("mem-tie", "proj", "First at 3000", 3000);
      summary("mem-tie", "proj", "Second at 3000", 3000);

      expect(row("tie").summary_title).toBe("Second at 3000");
    });

    it("skips newer summaries whose request has no words and keeps counting them", () => {
      session("blank", "proj", 1);
      summary("mem-blank", "proj", "Older ask with words", 1000);
      summary("mem-blank", "proj", "", 4000);
      summary("mem-blank", "proj", null, 5000);
      // Every character JavaScript's trim() removes, so the UI and the query agree on "no words".
      summary("mem-blank", "proj", " \t\n\r\u000b\u000c       　﻿", 6000);

      const entry = row("blank");
      expect(entry.summary_title).toBe("Older ask with words");
      expect(entry.item_count).toBe(4);
    });

    it("is null for a session with no summary, only blank summaries, or no memory session yet", () => {
      session("none", "proj", 1);
      session("only-blank", "proj", 2);
      summary("mem-only-blank", "proj", "   ", 1000);
      summary("mem-only-blank", "proj", null, 2000);
      session("unregistered", "proj", 3, null);
      session("titled", "proj", 4);
      summary("mem-titled", "proj", "Has a title", 1000);

      expect(row("none").summary_title).toBeNull();
      expect(row("only-blank").summary_title).toBeNull();
      expect(row("unregistered").summary_title).toBeNull();
      expect(row("titled").summary_title).toBe("Has a title");
      // The field is always present (null, never missing), so the viewer can tell this worker from an older one.
      expect(store.getSessionCatalog().sessions.every((entry) => "summary_title" in entry)).toBe(true);
    });

    it("never takes another session’s summary, even one saved at the same moment", () => {
      session("quiet", "proj", 1);
      session("busy", "proj", 2);
      session("elsewhere", "other-proj", 3);
      // Same time on every row: the lookup by time must still stay inside each session.
      summary("mem-quiet", "proj", "", 5000);
      summary("mem-busy", "proj", "Busy session ask", 5000);
      summary("mem-elsewhere", "other-proj", "Other project ask", 5000);
      session("own", "proj", 4);
      summary("mem-own", "proj", "Own ask", 5000);
      summary("mem-busy", "proj", "Busy session later ask", 5000);

      expect(row("quiet").summary_title).toBeNull();
      expect(row("busy").summary_title).toBe("Busy session later ask");
      expect(row("own").summary_title).toBe("Own ask");
      expect(row("elsewhere").summary_title).toBe("Other project ask");
    });

    it("keeps observer sessions out of the catalog", () => {
      session("observer", OBSERVER_SESSIONS_PROJECT, 10);
      summary("mem-observer", OBSERVER_SESSIONS_PROJECT, "Observer ask", 1000);
      session("visible", "proj", 1);

      expect(store.getSessionCatalog().sessions.map((entry) => entry.content_session_id)).toEqual(["visible"]);
    });

    it("pages, orders and filters exactly as before, with each title on its own row", () => {
      for (const [id, startedAt, platform] of [
        ["s5", 5000, "claude"],
        ["s4", 4000, "codex"],
        ["s3", 3000, "claude"],
        ["s2", 2000, "codex"],
        ["s1", 1000, "claude"],
      ] as const) {
        session(id, "Repo", startedAt, `mem-${id}`, platform);
        summary(`mem-${id}`, "Repo", `Ask of ${id}`, startedAt + 1);
      }
      session("other", "Other", 9000);

      const first = store.getSessionCatalog({ project: "repo", limit: 2 });
      expect(first.sessions.map((entry) => [entry.content_session_id, entry.summary_title])).toEqual([
        ["s5", "Ask of s5"],
        ["s4", "Ask of s4"],
      ]);
      expect(first.hasMore).toBe(true);
      const second = store.getSessionCatalog({
        project: "repo",
        limit: 2,
        offset: 2,
      });
      expect(second.sessions.map((entry) => [entry.content_session_id, entry.summary_title])).toEqual([
        ["s3", "Ask of s3"],
        ["s2", "Ask of s2"],
      ]);
      expect(second.hasMore).toBe(true);
      const last = store.getSessionCatalog({
        project: "repo",
        limit: 2,
        offset: 4,
      });
      expect(last.sessions.map((entry) => entry.content_session_id)).toEqual(["s1"]);
      expect(last.hasMore).toBe(false);
      expect(
        store
          .getSessionCatalog({ project: "REPO", platformSource: "codex" })
          .sessions.map((entry) => [entry.content_session_id, entry.summary_title]),
      ).toEqual([
        ["s4", "Ask of s4"],
        ["s2", "Ask of s2"],
      ]);
      expect(store.getSessionCatalog({ limit: 1 }).sessions).toEqual([
        expect.objectContaining({
          content_session_id: "other",
          summary_title: null,
          item_count: 0,
        }),
      ]);
    });
  });
});

describe("session-store-advisor-calls.test.ts", () => {
  describe("SessionStore advisor_calls", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    function createSession(contentSessionId: string, project = "test-project"): number {
      return store.createSDKSession(contentSessionId, project, "initial prompt");
    }

    function baseCall(sessionDbId: number, contentSessionId: string, overrides: Record<string, unknown> = {}) {
      return {
        sessionDbId,
        contentSessionId,
        project: "test-project",
        platformSource: "claude",
        toolUseId: "srvtoolu_default",
        advice: "default advice",
        occurredAtEpoch: 1000,
        ...overrides,
      };
    }

    describe("recordAdvisorCall / getAdvisorCallById", () => {
      it("persists the full advice text and context pointer verbatim", () => {
        const sessionDbId = createSession("content-advisor-1");

        const result = store.recordAdvisorCall({
          sessionDbId,
          contentSessionId: "content-advisor-1",
          project: "test-project",
          platformSource: "claude",
          toolUseId: "srvtoolu_abc123",
          advisorModel: "claude-fable-5",
          cwd: "/repo",
          lastUserMessage: "why is this failing?",
          transcriptPath: "/tmp/transcript.jsonl",
          transcriptByteOffset: 4096,
          advice: "Long detailed advice text that must survive round-tripping intact.",
          occurredAtEpoch: 1000,
        });

        expect(result.inserted).toBe(true);
        expect(result.id).toBeGreaterThan(0);

        const call = store.getAdvisorCallById(result.id);
        expect(call).not.toBeNull();
        expect(call!.advice).toBe("Long detailed advice text that must survive round-tripping intact.");
        expect(call!.tool_use_id).toBe("srvtoolu_abc123");
        expect(call!.advisor_model).toBe("claude-fable-5");
        expect(call!.last_user_message).toBe("why is this failing?");
        expect(call!.transcript_path).toBe("/tmp/transcript.jsonl");
        expect(call!.transcript_byte_offset).toBe(4096);
        expect(call!.project).toBe("test-project");
        expect(call!.platform_source).toBe("claude");
        expect(call!.session_db_id).toBe(sessionDbId);
        expect(call!.occurred_at_epoch).toBe(1000);
      });

      it("accepts null context fields", () => {
        const sessionDbId = createSession("content-advisor-2");

        const result = store.recordAdvisorCall(
          baseCall(sessionDbId, "content-advisor-2", {
            toolUseId: "srvtoolu_nulls",
            advice: "advice with no transcript pointer",
          }),
        );

        const call = store.getAdvisorCallById(result.id);
        expect(call!.advisor_model).toBeNull();
        expect(call!.cwd).toBeNull();
        expect(call!.last_user_message).toBeNull();
        expect(call!.transcript_path).toBeNull();
        expect(call!.transcript_byte_offset).toBeNull();
      });

      it("returns null for an unknown id", () => {
        expect(store.getAdvisorCallById(999999)).toBeNull();
      });
    });

    describe("getAdvisorCalls", () => {
      it("orders results by occurred_at_epoch descending and paginates", () => {
        const sessionDbId = createSession("content-advisor-3");

        store.recordAdvisorCall(
          baseCall(sessionDbId, "content-advisor-3", {
            toolUseId: "srvtoolu_1",
            advice: "first",
            occurredAtEpoch: 1000,
          }),
        );
        store.recordAdvisorCall(
          baseCall(sessionDbId, "content-advisor-3", {
            toolUseId: "srvtoolu_2",
            advice: "second",
            occurredAtEpoch: 2000,
          }),
        );
        store.recordAdvisorCall(
          baseCall(sessionDbId, "content-advisor-3", {
            toolUseId: "srvtoolu_3",
            advice: "third",
            occurredAtEpoch: 3000,
          }),
        );

        const page1 = store.getAdvisorCalls(0, 2, "test-project");
        expect(page1.items.map((i) => i.advice)).toEqual(["third", "second"]);
        expect(page1.hasMore).toBe(true);

        const page2 = store.getAdvisorCalls(2, 2, "test-project");
        expect(page2.items.map((i) => i.advice)).toEqual(["first"]);
        expect(page2.hasMore).toBe(false);
      });

      it("filters by project", () => {
        const sessionA = createSession("content-advisor-4a", "project-a");
        const sessionB = createSession("content-advisor-4b", "project-b");

        store.recordAdvisorCall(
          baseCall(sessionA, "content-advisor-4a", {
            toolUseId: "srvtoolu_a",
            project: "project-a",
            advice: "for a",
          }),
        );
        store.recordAdvisorCall(
          baseCall(sessionB, "content-advisor-4b", {
            toolUseId: "srvtoolu_b",
            project: "project-b",
            advice: "for b",
          }),
        );

        const result = store.getAdvisorCalls(0, 10, "project-a");
        expect(result.items.map((i) => i.advice)).toEqual(["for a"]);
      });
    });
  });
});

describe("session-store-close-release.test.ts", () => {
  it("closing a store releases the database file its cached statements were holding", async () => {
    const root = mkdtempSync(join(tmpdir(), "cm-close-release-"));
    try {
      const path = join(root, "memory.db");
      const store = new SessionStore(path);
      // updateMemorySessionId queues a sync op, which prepares and caches statements on this store.
      const session = store.createSDKSession("close-release", "project", "prompt");
      store.updateMemorySessionId(session, "close-release-memory");

      expect(() => store.close()).not.toThrow();
      expect(existsSync(path)).toBe(true);

      // The directory holds the database, its WAL index and this file, so it only comes away once
      // close() has released the connection. On Windows that removal is the user-visible symptom.
      await removeTempDir(root);
      expect(existsSync(root)).toBe(false);
    } finally {
      if (existsSync(root)) await removeTempDir(root);
    }
  });

  it("falls back to a lazy close, with a warning, when this Bun refuses a strict close", () => {
    const store = new SessionStore(":memory:");
    const db = store.db;
    const realClose = db.close.bind(db);
    const closeCalls: Array<boolean | undefined> = [];
    db.close = (throwOnError?: boolean) => {
      closeCalls.push(throwOnError);
      // Bun before 1.4 throws this when statements are still outstanding.
      if (throwOnError === true) throw new Error("database is locked");
      realClose(throwOnError);
    };
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      expect(() => store.close()).not.toThrow();
      expect(closeCalls).toEqual([true, false]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[1])).toContain("falling back to lazy close");
    } finally {
      warn.mockRestore();
    }
  });

  it("finalizeCachedStatements releases the file for a manager that owns the connection", async () => {
    const root = mkdtempSync(join(tmpdir(), "cm-shared-close-"));
    const path = join(root, "memory.db");
    const db = new Database(path);
    try {
      // DatabaseManager hands the store its already-open connection and closes
      // that connection itself, so the store's own close() never runs.
      const store = new SessionStore(db);
      const session = store.createSDKSession("shared-close", "project", "prompt");
      store.updateMemorySessionId(session, "shared-close-memory");

      store.finalizeCachedStatements();
      db.close();

      await removeTempDir(root);
      expect(existsSync(root)).toBe(false);
    } finally {
      if (existsSync(root)) await removeTempDir(root);
    }
  });
});

describe("session-store-cwd-migration.test.ts", () => {
  describe("sdk_sessions.cwd migration (#2864)", () => {
    // v33 rebuilds sdk_sessions from a fixed column list when the table still has
    // the old global UNIQUE(content_session_id). A cwd column added before that
    // rebuild is silently dropped, and every later ingest then fails on
    // setSessionCwd — so the column has to survive a direct pre-v33 upgrade.
    it("survives the v33 sdk_sessions rebuild when upgrading a pre-v33 database", () => {
      const db = new Database(":memory:");
      try {
        db.run(
          "CREATE TABLE schema_versions (id INTEGER PRIMARY KEY, version INTEGER UNIQUE NOT NULL, applied_at TEXT NOT NULL)",
        );
        db.run(`
        CREATE TABLE sdk_sessions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          content_session_id TEXT UNIQUE NOT NULL,
          memory_session_id TEXT UNIQUE,
          project TEXT NOT NULL,
          platform_source TEXT NOT NULL DEFAULT 'claude',
          user_prompt TEXT,
          started_at TEXT NOT NULL,
          started_at_epoch INTEGER NOT NULL,
          completed_at TEXT,
          completed_at_epoch INTEGER,
          status TEXT CHECK(status IN ('active', 'completed', 'failed')) NOT NULL DEFAULT 'active'
        )
      `);
        db.prepare("INSERT INTO schema_versions (version, applied_at) VALUES (?, ?)").run(22, new Date().toISOString());
        db.prepare(
          `
        INSERT INTO sdk_sessions (content_session_id, memory_session_id, project, started_at, started_at_epoch)
        VALUES ('legacy-content', 'legacy-memory', 'legacy-project', ?, ?)
      `,
        ).run(new Date().toISOString(), Date.now());

        const store = new SessionStore(db);
        const cols = db.prepare("PRAGMA table_info(sdk_sessions)").all() as Array<{ name: string }>;
        expect(cols.some((c) => c.name === "cwd")).toBe(true);

        const session = db.prepare("SELECT id FROM sdk_sessions WHERE content_session_id = 'legacy-content'").get() as {
          id: number;
        };
        store.setSessionCwd(session.id, "/work/legacy-project", "path");
        const stored = db.prepare("SELECT cwd, project_key_source FROM sdk_sessions WHERE id = ?").get(session.id) as {
          cwd: string;
          project_key_source: string;
        };
        expect(stored).toEqual({
          cwd: "/work/legacy-project",
          project_key_source: "path",
        });
      } finally {
        db.close();
      }
    });
  });
});

describe("session-store-dedup-integration.test.ts", () => {
  const ENV_KEYS = ["CLAUDE_MEM_DEDUP_ENABLED", "CLAUDE_MEM_DEDUP_MIN_PROJECT_DOCS"] as const;

  const saved: Record<string, string | undefined> = {};

  function obs(title: string, narrative = "n") {
    return {
      type: "discovery",
      title,
      subtitle: null as string | null,
      facts: [] as string[],
      narrative,
      concepts: [] as string[],
      files_read: [] as string[],
      files_modified: [] as string[],
    };
  }

  describe("storeObservation dedup integration (#3038)", () => {
    let store: any;
    beforeEach(() => {
      for (const k of ENV_KEYS) saved[k] = process.env[k];
      store = new SessionStore(":memory:");
    });
    afterEach(() => {
      store.close();
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });

    function session(mem: string, project = "p", platformSource?: string): string {
      const id = store.createSDKSession(`content-${mem}`, project, "prompt", undefined, platformSource);
      store.updateMemorySessionId(id, mem);
      return mem;
    }
    const rowCount = (project = "p") =>
      (store.db.prepare("SELECT COUNT(*) c FROM observations WHERE project = ?").get(project) as any).c;
    const candCount = () => (store.db.prepare("SELECT COUNT(*) c FROM observation_dedup_candidates").get() as any).c;

    it("Tier-0 keeps main-agent and subagent rows apart, so main-agent work never hides in a subagent row (#3310)", () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      const t = Date.now();
      const sub = store.storeObservation(
        session("s1"),
        "p",
        {
          ...obs("Fixed the flaky test"),
          agent_id: "agent-1",
          agent_type: "Explore",
        },
        1,
        0,
        t,
      );
      const main = store.storeObservation(session("s2"), "p", obs("fixed the flaky test."), 1, 0, t + 1000);
      expect(main.id).not.toBe(sub.id);
      expect(main.mergedIntoExisting).toBe(false);
      // What SessionStart reads with CLAUDE_MEM_CONTEXT_MAIN_AGENT_ONLY=true.
      const mainAgentIds = (
        store.db.prepare(`SELECT id FROM observations o WHERE ${mainAgentRowSql("o")}`).all() as { id: number }[]
      ).map((r) => r.id);
      expect(mainAgentIds).toEqual([main.id]);

      // Same scope still merges: another subagent, and a transcript-watch row (agent id alone = main agent).
      const sub2 = store.storeObservation(
        session("s3"),
        "p",
        {
          ...obs("FIXED the flaky test!"),
          agent_id: "agent-2",
          agent_type: "Plan",
        },
        1,
        0,
        t + 2000,
      );
      expect(sub2.id).toBe(sub.id);
      const seat = store.storeObservation(
        session("s4"),
        "p",
        { ...obs("Fixed the flaky test"), agent_id: "seat-1" },
        1,
        0,
        t + 3000,
      );
      expect(seat.id).toBe(main.id);
    });

    it("Tier-0: collapses a normalized-equal title across sessions and bumps occurrence_count", () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      const t = Date.now();
      const a = store.storeObservation(session("s1"), "p", obs("On-Demand Checkpoint."), 1, 0, t);
      const b = store.storeObservation(session("s2"), "p", obs("on demand checkpoint"), 1, 0, t + 1000);
      expect(b.id).toBe(a.id);
      expect(rowCount()).toBe(1);
      const occ = (store.db.prepare("SELECT occurrence_count FROM observations WHERE id = ?").get(a.id) as any)
        .occurrence_count;
      expect(occ).toBe(2);
    });

    it("neither a Tier-0 merge NOR a content_hash retry grows token_df/doc_count (maintenance = real inserts only)", () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      const t = Date.now();
      store.storeObservation(session("s1"), "p", obs("On-Demand Checkpoint."), 1, 0, t);
      const doc0 = (store.db.prepare("SELECT doc_count FROM dedup_meta WHERE project='p'").get() as any).doc_count;
      const df0 = (store.db.prepare("SELECT COUNT(*) c FROM token_df WHERE project='p'").get() as any).c;
      expect(doc0).toBe(1);
      expect(df0).toBeGreaterThan(0);

      store.storeObservation(session("s2"), "p", obs("on demand checkpoint"), 1, 0, t + 1000); // Tier-0 merge
      store.storeObservation("s1", "p", obs("On-Demand Checkpoint."), 1, 0, t); // content_hash retry

      const doc1 = (store.db.prepare("SELECT doc_count FROM dedup_meta WHERE project='p'").get() as any).doc_count;
      const df1 = (store.db.prepare("SELECT COUNT(*) c FROM token_df WHERE project='p'").get() as any).c;
      expect(doc1).toBe(doc0); // merge + retry add no documents
      expect(df1).toBe(df0);
      const occ = (store.db.prepare("SELECT occurrence_count FROM observations LIMIT 1").get() as any).occurrence_count;
      expect(occ).toBe(2); // exactly one merge bump (the retry did NOT bump)
    });

    it("Tier-0: does NOT collapse the same normalized title across DIFFERENT projects", () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      const t = Date.now();
      store.storeObservation(session("s1", "p1"), "p1", obs("Same Title"), 1, 0, t);
      store.storeObservation(session("s2", "p2"), "p2", obs("Same Title"), 1, 0, t + 1000);
      expect(rowCount("p1")).toBe(1);
      expect(rowCount("p2")).toBe(1);
    });

    it("disabled (default): normalized-equal cross-session titles both insert (byte-identical legacy behavior)", () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "false";
      const t = Date.now();
      store.storeObservation(session("s1"), "p", obs("On-Demand Checkpoint."), 1, 0, t);
      store.storeObservation(session("s2"), "p", obs("on demand checkpoint"), 1, 0, t + 1000);
      expect(rowCount()).toBe(2);
      expect(candCount()).toBe(0);
    });

    it("Tier-1: persists a review-only candidate for a reorder near-dup once the corpus is warm", () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      process.env.CLAUDE_MEM_DEDUP_MIN_PROJECT_DOCS = "2";
      const mem = session("s1");
      let t = Date.now();
      store.storeObservation(mem, "p", obs("alpha bravo charlie delta"), 1, 0, t++);
      store.storeObservation(mem, "p", obs("echo foxtrot golf hotel"), 1, 0, t++);
      const r1 = store.storeObservation(mem, "p", obs("build the worker service module"), 1, 0, t++);
      const r2 = store.storeObservation(mem, "p", obs("worker build the service module"), 1, 0, t++); // pure reorder
      expect(r2.id).not.toBe(r1.id); // reorder is NOT Tier-0 exact
      const cand = store.db
        .prepare(
          "SELECT method, status FROM observation_dedup_candidates WHERE observation_id = ? AND duplicate_of_id = ?",
        )
        .get(r2.id, r1.id) as any;
      expect(cand?.method).toBe("idf_cosine");
      expect(cand?.status).toBe("pending");
    });

    it("storeObservations batch: collapses an intra-batch normalized-equal pair to one row", () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      const mem = session("s1");
      const res = store.storeObservations(
        mem,
        "p",
        [obs("Foo Bar!"), obs("foo bar"), obs("Distinct One")],
        null,
        1,
        0,
        Date.now(),
      );
      expect(res.observationIds[0]).toBe(res.observationIds[1]); // the pair collapsed to one id
      expect(rowCount()).toBe(2); // {foo bar} + {distinct one}
      const occ = (
        store.db.prepare("SELECT occurrence_count FROM observations WHERE id = ?").get(res.observationIds[0]) as any
      ).occurrence_count;
      expect(occ).toBe(2);
    });

    it("storeObservations batch: disabled leaves legacy behavior (no collapse, no candidates)", () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "false";
      const mem = session("s1");
      store.storeObservations(mem, "p", [obs("Foo Bar!"), obs("foo bar")], null, 1, 0, Date.now());
      expect(rowCount()).toBe(2);
      expect(candCount()).toBe(0);
    });

    it("cold-start: below MIN_PROJECT_DOCS, Tier-1 is skipped (no candidates) but Tier-0 still merges", () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      process.env.CLAUDE_MEM_DEDUP_MIN_PROJECT_DOCS = "10";
      const mem = session("s1");
      let t = Date.now();
      const r1 = store.storeObservation(mem, "p", obs("build the worker service module"), 1, 0, t++);
      store.storeObservation(mem, "p", obs("worker build the service module"), 1, 0, t++); // reorder, but cold-start
      expect(candCount()).toBe(0);
      // Tier-0 exact still works even cold:
      const dup = store.storeObservation(mem, "p", obs("Build The Worker Service Module"), 1, 0, t++);
      expect(dup.id).toBe(r1.id);
    });

    it("Tier-0 is platform-scoped: a Codex observation never merges into a Claude row", () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      const t = Date.now();
      const claude = store.storeObservation(session("s1", "p", "claude"), "p", obs("On-Demand Checkpoint."), 1, 0, t);
      const codex = store.storeObservation(
        session("s2", "p", "codex"),
        "p",
        obs("on demand checkpoint"),
        1,
        0,
        t + 1000,
      );
      expect(codex.id).not.toBe(claude.id);
      expect(codex.mergedIntoExisting).toBe(false);
      expect(rowCount()).toBe(2);
      // ...but a second Codex session does merge into the Codex row.
      const codexAgain = store.storeObservation(
        session("s3", "p", "codex"),
        "p",
        obs("On demand checkpoint!"),
        1,
        0,
        t + 2000,
      );
      expect(codexAgain.id).toBe(codex.id);
      expect(codexAgain.mergedIntoExisting).toBe(true);
    });

    it("flags each merged item so callers can skip the fanout (Chroma, SSE, alerts) for it", () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      const t = Date.now();
      store.storeObservation(session("s1"), "p", obs("Checkpoint written"), 1, 0, t);
      const res = store.storeObservations(
        session("s2"),
        "p",
        [obs("New fact"), obs("checkpoint written"), obs("new fact!")],
        null,
        1,
        0,
        t + 1000,
      );
      // item 0 new, item 1 merges into the older row, item 2 merges into item 0 of this batch
      expect(res.mergedIntoExisting).toEqual([false, true, true]);
      expect(res.observationIds[2]).toBe(res.observationIds[0]);
    });

    it("a content_hash retry is not reported as a merge", () => {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      const mem = session("s1");
      const t = Date.now();
      const first = store.storeObservation(mem, "p", obs("Checkpoint written"), 1, 0, t);
      const retry = store.storeObservation(mem, "p", obs("Checkpoint written"), 1, 0, t);
      expect(retry.id).toBe(first.id);
      expect(retry.mergedIntoExisting).toBe(false);
    });

    it("honors CLAUDE_MEM_DEDUP_ENABLED from settings.json, not only the environment", () => {
      delete process.env.CLAUDE_MEM_DEDUP_ENABLED;
      expect(store.isDedupEnabled()).toBe(false);
      const load = spyOn(SettingsDefaultsManager, "loadFromFile").mockImplementation(() => ({
        ...SettingsDefaultsManager.getAllDefaults(),
        CLAUDE_MEM_DEDUP_ENABLED: "true",
      }));
      try {
        expect(store.isDedupEnabled()).toBe(true);
        const t = Date.now();
        const a = store.storeObservation(session("s1"), "p", obs("On-Demand Checkpoint."), 1, 0, t);
        const b = store.storeObservation(session("s2"), "p", obs("on demand checkpoint"), 1, 0, t + 1000);
        expect(b.id).toBe(a.id);
      } finally {
        load.mockRestore();
      }
    });
  });
});

describe("session-store-dedup-migration.test.ts", () => {
  function cols(store: any, t: string): string[] {
    return (store.db.query(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
  }

  describe("dedup schema migration (#3038)", () => {
    let store: any;
    beforeEach(() => {
      store = new SessionStore(":memory:");
    });
    afterEach(() => store.close());

    it("still adds the dedup columns to a DB that already recorded v56 without them", () => {
      const db = store.db;
      db.run("DROP INDEX IF EXISTS idx_observations_title_norm");
      db.run("ALTER TABLE observations DROP COLUMN title_norm_key");
      expect(cols(store, "observations")).not.toContain("title_norm_key");
      new SessionStore(db);
      expect(cols(store, "observations")).toContain("title_norm_key");
    });
  });
});

describe("session-store-dedup.test.ts", () => {
  function obs(overrides: Partial<Parameters<SessionStore["storeObservation"]>[2]> = {}) {
    return {
      type: "discovery",
      title: "Test Observation",
      subtitle: "Test Subtitle",
      facts: ["fact1"],
      narrative: "Test narrative content",
      concepts: ["concept1"],
      files_read: [],
      files_modified: [],
      ...overrides,
    };
  }

  describe("computeObservationContentHash", () => {
    it("avoids collision from field boundary ambiguity", () => {
      const h1 = computeObservationContentHash("session-abc", "debug log", "");
      const h2 = computeObservationContentHash("session-ab", "cdebug log", "");
      const h3 = computeObservationContentHash("session-", "abcdebug log", "");
      const h4 = computeObservationContentHash("", "session-abcdebug log", "");
      expect(new Set([h1, h2, h3, h4]).size).toBe(4);
    });
  });

  describe("SessionStore observation deduplication", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    // observations.memory_session_id is an enforced FK to sdk_sessions; register it first.
    function session(memorySessionId: string): string {
      const id = store.createSDKSession(`content-${memorySessionId}`, "project", "prompt");
      store.updateMemorySessionId(id, memorySessionId);
      return memorySessionId;
    }

    it("dedupes identical (memId,title,narrative) to the same id regardless of time gap", () => {
      const o = obs({ title: "Same Title", narrative: "Same Narrative" });
      const now = Date.now();
      const mem = session("mem-dedup");

      const r1 = store.storeObservation(mem, "project", o, 1, 0, now);
      const r2 = store.storeObservation(mem, "project", o, 1, 0, now + 31_000);

      expect(r2.id).toBe(r1.id);

      const count = store.db.prepare("SELECT COUNT(*) as n FROM observations").get() as { n: number };
      expect(count.n).toBe(1);
    });

    it("stores different content at the same timestamp as distinct ids with 16-char content_hash", () => {
      const now = Date.now();
      const mem = session("mem-diff");
      const r1 = store.storeObservation(mem, "project", obs({ title: "Title A", narrative: "Narrative A" }), 1, 0, now);
      const r2 = store.storeObservation(mem, "project", obs({ title: "Title B", narrative: "Narrative B" }), 1, 0, now);

      expect(r2.id).not.toBe(r1.id);

      const row = store.db.prepare("SELECT content_hash FROM observations WHERE id = ?").get(r1.id) as {
        content_hash: string;
      };
      expect(row.content_hash.length).toBe(16);
    });

    it("storeObservations batch of 3 identical inputs returns 3 equal ids and writes 1 physical row", () => {
      const o = obs({ title: "Duplicate", narrative: "Same content" });
      const mem = session("mem-batch");

      const result = store.storeObservations(mem, "project", [o, o, o], null);

      expect(result.observationIds.length).toBe(3);
      expect(result.observationIds[1]).toBe(result.observationIds[0]);
      expect(result.observationIds[2]).toBe(result.observationIds[0]);

      const count = store.db.prepare("SELECT COUNT(*) as n FROM observations").get() as { n: number };
      expect(count.n).toBe(1);
    });

    it("dedup is unaffected by agent fields and preserves the original agent fields", () => {
      const mem = session("mem-agent-dedup");
      const first = store.storeObservation(
        mem,
        "project",
        obs({
          title: "Identical Title",
          narrative: "Identical narrative body.",
          agent_type: "Explore",
          agent_id: "agent-first",
        }),
      );

      const second = store.storeObservation(
        mem,
        "project",
        obs({
          title: "Identical Title",
          narrative: "Identical narrative body.",
          agent_type: "Plan",
          agent_id: "agent-second",
        }),
      );

      expect(second.id).toBe(first.id);

      const count = store.db
        .prepare("SELECT COUNT(*) as n FROM observations WHERE memory_session_id = ?")
        .get("mem-agent-dedup") as { n: number };
      expect(count.n).toBe(1);

      const row = store.getObservationById(first.id);
      expect(row?.agent_type).toBe("Explore");
      expect(row?.agent_id).toBe("agent-first");
    });
  });
});

describe("session-store-deliverables.test.ts", () => {
  const copy = {
    project: "acme",
    contentSessionId: "c-1",
    platformSource: "claude",
    title: "Launch report",
    kind: "page",
    sourcePath: "/w/.scratch/report.html",
    bucketPath: "/data/deliverables/acme/report-3f9a1c2b.html",
    bytes: 22,
    sha256: "3f9a1c2b".repeat(8),
    declared: false,
    toolUseId: "toolu_1",
    occurredAtEpoch: 1_000,
    createdAtEpoch: 2_000,
  };

  describe("SessionStore deliverables", () => {
    let store: SessionStore | null = null;

    afterEach(() => {
      store?.close();
      store = null;
    });

    it("records one row per session and bucket copy, and finds the row a re-fired Stop already wrote", () => {
      store = new SessionStore(":memory:");
      const first = store.recordDeliverable(copy);
      expect(first.inserted).toBe(true);
      expect(store.recordDeliverable({ ...copy, title: "renamed" })).toEqual({
        id: first.id,
        inserted: false,
      });

      const row = store.getDeliverable(first.id)!;
      expect(row).toMatchObject({
        project: "acme",
        content_session_id: "c-1",
        platform_source: "claude",
        title: "Launch report",
        kind: "page",
        source_path: "/w/.scratch/report.html",
        bucket_path: "/data/deliverables/acme/report-3f9a1c2b.html",
        bytes: 22,
        declared: 0,
        tool_use_id: "toolu_1",
        occurred_at_epoch: 1_000,
        created_at_epoch: 2_000,
      });
      expect(row.created_at).toBe(new Date(2_000).toISOString());

      // The same copy attached by another session is that session's own deliverable.
      const other = store.recordDeliverable({
        ...copy,
        contentSessionId: "c-2",
        declared: true,
        listName: "launch",
        field: "work_product",
      });
      expect(other.inserted).toBe(true);
      expect(store.getDeliverable(other.id)).toMatchObject({
        content_session_id: "c-2",
        declared: 1,
        list_name: "launch",
        field: "work_product",
      });

      expect(store.getDeliverable(999)).toBeNull();
      expect(store.getDeliverable(0)).toBeNull();
    });
  });
});

describe("session-store-empty-title.test.ts", () => {
  function obs(overrides: Partial<Parameters<SessionStore["storeObservation"]>[2]> = {}) {
    return {
      type: "discovery",
      title: "A Real Observation",
      subtitle: null,
      facts: [] as string[],
      narrative: "Some narrative content",
      concepts: [] as string[],
      files_read: [] as string[],
      files_modified: [] as string[],
      ...overrides,
    };
  }

  describe("SessionStore.storeObservations empty-title handling", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    // observations.memory_session_id is an enforced FK to sdk_sessions; register it first.
    function session(memorySessionId: string): string {
      const id = store.createSDKSession(`content-${memorySessionId}`, "project", "prompt");
      store.updateMemorySessionId(id, memorySessionId);
      return memorySessionId;
    }

    it("skips observations with empty, whitespace-only, or null titles", () => {
      const mem = session("mem-empty-title");

      const result = store.storeObservations(
        mem,
        "project",
        [obs({ title: "A Real Observation" }), obs({ title: "" }), obs({ title: "   " }), obs({ title: null })],
        null,
        1,
        0,
      );

      expect(result.observationIds.length).toBe(1);

      const stored = store.getObservationsForSession(mem);
      expect(stored.length).toBe(1);
      expect(stored[0].title).toBe("A Real Observation");
    });

    it("storeObservation (single) throws on an empty title instead of returning an undefined id", () => {
      const mem = session("mem-single-empty");
      expect(() => store.storeObservation(mem, "project", obs({ title: "" }))).toThrow(/non-empty title/);
      expect(() => store.storeObservation(mem, "project", obs({ title: null }))).toThrow(/non-empty title/);
    });
  });
});

describe("session-store-migrations.test.ts", () => {
  function seedLegacyContentHashScenario(db: Database): void {
    db.run(`
    CREATE TABLE IF NOT EXISTS schema_versions (
      id INTEGER PRIMARY KEY,
      version INTEGER UNIQUE NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);

    db.run(`
    CREATE TABLE IF NOT EXISTS sdk_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content_session_id TEXT UNIQUE NOT NULL,
      memory_session_id TEXT UNIQUE,
      project TEXT NOT NULL,
      platform_source TEXT NOT NULL DEFAULT 'claude',
      user_prompt TEXT,
      started_at TEXT NOT NULL,
      started_at_epoch INTEGER NOT NULL,
      completed_at TEXT,
      completed_at_epoch INTEGER,
      status TEXT CHECK(status IN ('active', 'completed', 'failed')) NOT NULL DEFAULT 'active'
    )
  `);

    db.run(`
    CREATE TABLE IF NOT EXISTS observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_session_id TEXT NOT NULL,
      project TEXT NOT NULL,
      text TEXT,
      type TEXT NOT NULL,
      title TEXT,
      subtitle TEXT,
      facts TEXT,
      narrative TEXT,
      concepts TEXT,
      files_read TEXT,
      files_modified TEXT,
      prompt_number INTEGER,
      discovery_tokens INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      created_at_epoch INTEGER NOT NULL,
      content_hash TEXT,
      FOREIGN KEY(memory_session_id) REFERENCES sdk_sessions(memory_session_id) ON DELETE CASCADE
    )
  `);

    const now = new Date().toISOString();
    const epoch = Date.now();
    db.prepare(
      `
    INSERT INTO sdk_sessions (content_session_id, memory_session_id, project, started_at, started_at_epoch, status)
    VALUES (?, ?, ?, ?, ?, 'active')
  `,
    ).run("content-a", "session-a", "legacy-project", now, epoch);
    db.prepare(
      `
    INSERT INTO sdk_sessions (content_session_id, memory_session_id, project, started_at, started_at_epoch, status)
    VALUES (?, ?, ?, ?, ?, 'active')
  `,
    ).run("content-b", "session-b", "legacy-project", now, epoch + 1);

    db.prepare("INSERT INTO schema_versions (version, applied_at) VALUES (?, ?)").run(22, now);

    const insertObs = db.prepare(`
    INSERT INTO observations (memory_session_id, project, type, created_at, created_at_epoch, content_hash)
    VALUES (?, ?, 'discovery', ?, ?, ?)
  `);
    insertObs.run("session-a", "legacy-project", now, epoch, null);
    insertObs.run("session-a", "legacy-project", now, epoch + 1, null);
    insertObs.run("session-a", "legacy-project", now, epoch + 2, null);
    insertObs.run("session-b", "legacy-project", now, epoch + 3, null);
    insertObs.run("session-b", "legacy-project", now, epoch + 4, null);
    insertObs.run("session-a", "legacy-project", now, epoch + 5, "non-null-duplicate");
    insertObs.run("session-a", "legacy-project", now, epoch + 6, "non-null-duplicate");
  }

  function getIndexColumns(db: Database, indexName: string): string[] {
    return (
      db.query(`PRAGMA index_info(${JSON.stringify(indexName)})`).all() as Array<{
        name: string;
      }>
    ).map((col) => col.name);
  }

  function hasUniqueIndexOnColumns(db: Database, table: string, columns: string[]): boolean {
    const indexes = db.query(`PRAGMA index_list(${table})`).all() as Array<{
      name: string;
      unique: number;
    }>;
    return indexes.some((index) => {
      if (index.unique !== 1) return false;
      const indexColumns = getIndexColumns(db, index.name);
      return indexColumns.length === columns.length && indexColumns.every((column, i) => column === columns[i]);
    });
  }

  const REVISION_COLUMNS = [
    { table: "observations", column: "sync_rev" },
    { table: "session_summaries", column: "sync_rev" },
    { table: "user_prompts", column: "sync_rev" },
    { table: "sync_outbox", column: "rev" },
  ] as const;

  function replaceRevisionColumnAffinity(
    db: Database,
    table: (typeof REVISION_COLUMNS)[number]["table"],
    column: (typeof REVISION_COLUMNS)[number]["column"],
    affinity: "INTEGER" | "TEXT",
  ): void {
    const temporary = `${column}_test_affinity`;
    db.run(`ALTER TABLE ${table} ADD COLUMN ${temporary} ${affinity} NOT NULL DEFAULT 1`);
    db.run(`UPDATE ${table} SET ${temporary} = ${column}`);
    db.run(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    db.run(`ALTER TABLE ${table} RENAME COLUMN ${temporary} TO ${column}`);
  }

  function revisionColumnInfo(
    db: Database,
    table: (typeof REVISION_COLUMNS)[number]["table"],
    column: (typeof REVISION_COLUMNS)[number]["column"],
  ): { name: string; type: string; notnull: number; dflt_value: string | null } {
    return (
      db.query(`PRAGMA table_info(${table})`).all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
      }>
    ).find((info) => info.name === column)!;
  }

  function insertSchemaVersions(db: Database, throughVersion: number): void {
    const now = new Date().toISOString();
    for (let version = 4; version <= throughVersion; version++) {
      db.prepare("INSERT INTO schema_versions (version, applied_at) VALUES (?, ?)").run(version, now);
    }
  }

  function seedHistoricalSdkSchema(
    db: Database,
    throughVersion: number,
    options: { customTitle?: boolean; platformSource?: boolean } = {},
  ): void {
    const now = new Date().toISOString();
    const epoch = Date.now();

    db.run(`
    CREATE TABLE schema_versions (
      id INTEGER PRIMARY KEY,
      version INTEGER UNIQUE NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);

    db.run(`
    CREATE TABLE sdk_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content_session_id TEXT UNIQUE NOT NULL,
      memory_session_id TEXT UNIQUE,
      project TEXT NOT NULL,
      ${options.platformSource ? "platform_source TEXT NOT NULL DEFAULT 'claude'," : ""}
      user_prompt TEXT,
      started_at TEXT NOT NULL,
      started_at_epoch INTEGER NOT NULL,
      completed_at TEXT,
      completed_at_epoch INTEGER,
      status TEXT CHECK(status IN ('active', 'completed', 'failed')) NOT NULL DEFAULT 'active',
      worker_port INTEGER,
      prompt_counter INTEGER DEFAULT 0
      ${options.customTitle ? ", custom_title TEXT" : ""}
    )
  `);

    db.run(`
    CREATE TABLE observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_session_id TEXT NOT NULL,
      project TEXT NOT NULL,
      text TEXT,
      type TEXT NOT NULL,
      title TEXT,
      subtitle TEXT,
      facts TEXT,
      narrative TEXT,
      concepts TEXT,
      files_read TEXT,
      files_modified TEXT,
      prompt_number INTEGER,
      discovery_tokens INTEGER DEFAULT 0,
      content_hash TEXT,
      created_at TEXT NOT NULL,
      created_at_epoch INTEGER NOT NULL,
      FOREIGN KEY(memory_session_id) REFERENCES sdk_sessions(memory_session_id) ON DELETE CASCADE
    )
  `);

    db.run(`
    CREATE TABLE session_summaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_session_id TEXT NOT NULL,
      project TEXT NOT NULL,
      request TEXT,
      investigated TEXT,
      learned TEXT,
      completed TEXT,
      next_steps TEXT,
      files_read TEXT,
      files_edited TEXT,
      notes TEXT,
      prompt_number INTEGER,
      discovery_tokens INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      created_at_epoch INTEGER NOT NULL,
      FOREIGN KEY(memory_session_id) REFERENCES sdk_sessions(memory_session_id) ON DELETE CASCADE
    )
  `);

    if (throughVersion >= 10) {
      db.run(`
      CREATE TABLE user_prompts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content_session_id TEXT NOT NULL,
        prompt_number INTEGER NOT NULL,
        prompt_text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        created_at_epoch INTEGER NOT NULL,
        FOREIGN KEY(content_session_id) REFERENCES sdk_sessions(content_session_id) ON DELETE CASCADE
      )
    `);
    }

    if (throughVersion >= 16) {
      db.run(`
      CREATE TABLE pending_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_db_id INTEGER NOT NULL,
        content_session_id TEXT NOT NULL,
        message_type TEXT NOT NULL CHECK(message_type IN ('observation', 'summarize')),
        tool_name TEXT,
        tool_input TEXT,
        tool_response TEXT,
        cwd TEXT,
        last_user_message TEXT,
        last_assistant_message TEXT,
        prompt_number INTEGER,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'processing')),
        created_at_epoch INTEGER NOT NULL,
        FOREIGN KEY (session_db_id) REFERENCES sdk_sessions(id) ON DELETE CASCADE
      )
    `);
    }

    insertSchemaVersions(db, throughVersion);

    db.prepare(
      `
    INSERT INTO sdk_sessions (
      id, content_session_id, memory_session_id, project,
      ${options.platformSource ? "platform_source," : ""}
      user_prompt, started_at, started_at_epoch, status
    ) VALUES (?, ?, ?, ?, ${options.platformSource ? "?, " : ""}?, ?, ?, 'active')
  `,
    ).run(
      7,
      "historical-content",
      "historical-memory",
      "historical-project",
      ...(options.platformSource ? [""] : []),
      "historical prompt",
      now,
      epoch,
    );

    db.prepare(
      `
    INSERT INTO observations (
      memory_session_id, project, text, type, content_hash, created_at, created_at_epoch
    ) VALUES (?, ?, ?, 'discovery', ?, ?, ?)
  `,
    ).run("historical-memory", "historical-project", "historical observation", "historical-hash", now, epoch + 1);

    if (throughVersion >= 10) {
      db.prepare(
        `
      INSERT INTO user_prompts (content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
      VALUES (?, 1, ?, ?, ?)
    `,
      ).run("historical-content", "historical user prompt", now, epoch + 2);
    }

    if (throughVersion >= 16) {
      db.prepare(
        `
      INSERT INTO pending_messages (
        session_db_id, content_session_id, message_type, status, created_at_epoch
      ) VALUES (?, ?, 'observation', 'pending', ?)
    `,
      ).run(7, "historical-content", epoch + 3);
    }
  }

  function seedLegacyGlobalContentIdentityScenario(db: Database): void {
    const now = new Date().toISOString();
    const epoch = Date.now();

    db.run(`
    CREATE TABLE schema_versions (
      id INTEGER PRIMARY KEY,
      version INTEGER UNIQUE NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);

    db.run(`
    CREATE TABLE sdk_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content_session_id TEXT UNIQUE NOT NULL,
      memory_session_id TEXT UNIQUE,
      project TEXT NOT NULL,
      platform_source TEXT NOT NULL DEFAULT 'claude',
      user_prompt TEXT,
      started_at TEXT NOT NULL,
      started_at_epoch INTEGER NOT NULL,
      completed_at TEXT,
      completed_at_epoch INTEGER,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'completed', 'failed')),
      worker_port INTEGER,
      prompt_counter INTEGER DEFAULT 0,
      custom_title TEXT
    )
  `);

    db.run(`
    CREATE TABLE observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_session_id TEXT NOT NULL,
      project TEXT NOT NULL,
      text TEXT,
      type TEXT NOT NULL,
      title TEXT,
      subtitle TEXT,
      facts TEXT,
      narrative TEXT,
      concepts TEXT,
      files_read TEXT,
      files_modified TEXT,
      prompt_number INTEGER,
      discovery_tokens INTEGER DEFAULT 0,
      content_hash TEXT,
      agent_type TEXT,
      agent_id TEXT,
      merged_into_project TEXT,
      generated_by_model TEXT,
      metadata TEXT,
      created_at TEXT NOT NULL,
      created_at_epoch INTEGER NOT NULL,
      FOREIGN KEY(memory_session_id) REFERENCES sdk_sessions(memory_session_id) ON DELETE CASCADE ON UPDATE CASCADE
    )
  `);

    db.run(`
    CREATE TABLE session_summaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_session_id TEXT NOT NULL,
      project TEXT NOT NULL,
      request TEXT,
      investigated TEXT,
      learned TEXT,
      completed TEXT,
      next_steps TEXT,
      files_read TEXT,
      files_edited TEXT,
      notes TEXT,
      prompt_number INTEGER,
      discovery_tokens INTEGER DEFAULT 0,
      merged_into_project TEXT,
      created_at TEXT NOT NULL,
      created_at_epoch INTEGER NOT NULL,
      FOREIGN KEY(memory_session_id) REFERENCES sdk_sessions(memory_session_id) ON DELETE CASCADE ON UPDATE CASCADE
    )
  `);

    db.run(`
    CREATE TABLE user_prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content_session_id TEXT NOT NULL,
      prompt_number INTEGER NOT NULL,
      prompt_text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_at_epoch INTEGER NOT NULL,
      FOREIGN KEY(content_session_id) REFERENCES sdk_sessions(content_session_id) ON DELETE CASCADE
    )
  `);

    db.run(`
    CREATE TABLE pending_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_db_id INTEGER NOT NULL,
      content_session_id TEXT NOT NULL,
      tool_use_id TEXT,
      message_type TEXT NOT NULL CHECK(message_type IN ('observation', 'summarize')),
      tool_name TEXT,
      tool_input TEXT,
      tool_response TEXT,
      cwd TEXT,
      last_user_message TEXT,
      last_assistant_message TEXT,
      prompt_number INTEGER,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'processing')),
      created_at_epoch INTEGER NOT NULL,
      agent_type TEXT,
      agent_id TEXT,
      FOREIGN KEY (session_db_id) REFERENCES sdk_sessions(id) ON DELETE CASCADE
    )
  `);
    db.run(`
    CREATE UNIQUE INDEX ux_pending_session_tool
    ON pending_messages(content_session_id, tool_use_id)
    WHERE tool_use_id IS NOT NULL
  `);

    for (let version = 4; version <= 32; version++) {
      db.prepare("INSERT INTO schema_versions (version, applied_at) VALUES (?, ?)").run(version, now);
    }

    db.prepare(
      `
    INSERT INTO sdk_sessions (
      id, content_session_id, memory_session_id, project, platform_source,
      user_prompt, started_at, started_at_epoch, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')
  `,
    ).run(101, "shared-raw-id", "memory-legacy", "legacy-project", "", "legacy prompt", now, epoch);

    db.prepare(
      `
    INSERT INTO observations (
      memory_session_id, project, text, type, title, narrative,
      content_hash, created_at, created_at_epoch
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
    ).run(
      "memory-legacy",
      "legacy-project",
      null,
      "discovery",
      "legacy observation",
      "kept",
      "legacy-hash",
      now,
      epoch + 1,
    );

    db.prepare(
      `
    INSERT INTO session_summaries (
      memory_session_id, project, request, completed, created_at, created_at_epoch
    ) VALUES (?, ?, ?, ?, ?, ?)
  `,
    ).run("memory-legacy", "legacy-project", "legacy request", "done", now, epoch + 2);

    db.prepare(
      `
    INSERT INTO user_prompts (
      content_session_id, prompt_number, prompt_text, created_at, created_at_epoch
    ) VALUES (?, ?, ?, ?, ?)
  `,
    ).run("shared-raw-id", 1, "legacy user prompt", now, epoch + 3);

    db.prepare(
      `
    INSERT INTO pending_messages (
      session_db_id, content_session_id, tool_use_id, message_type,
      tool_name, status, created_at_epoch
    ) VALUES (?, ?, ?, 'observation', 'Read', 'pending', ?)
  `,
    ).run(101, "shared-raw-id", "tool-1", epoch + 4);
  }

  describe("SessionStore migrations", () => {
    let store: SessionStore | undefined;

    afterEach(() => {
      store?.close();
      store = undefined;
    });

    it("preserves legacy NULL content_hash rows, dedupes non-NULL duplicates, and creates the UNIQUE index (v29)", () => {
      const db = new Database(":memory:");
      try {
        seedLegacyContentHashScenario(db);
        new SessionStore(db);

        const totals = db.prepare("SELECT COUNT(*) as count FROM observations").get() as { count: number };
        expect(totals.count).toBe(6);

        const remainingNulls = db
          .prepare("SELECT COUNT(*) as count FROM observations WHERE content_hash IS NULL")
          .get() as { count: number };
        expect(remainingNulls.count).toBe(0);

        const sessionANulls = db
          .prepare(
            `
        SELECT COUNT(*) as count FROM observations
         WHERE memory_session_id = 'session-a' AND content_hash GLOB '__null_migration_*__'
      `,
          )
          .get() as { count: number };
        expect(sessionANulls.count).toBe(3);

        const sessionBNulls = db
          .prepare(
            `
        SELECT COUNT(*) as count FROM observations
         WHERE memory_session_id = 'session-b' AND content_hash GLOB '__null_migration_*__'
      `,
          )
          .get() as { count: number };
        expect(sessionBNulls.count).toBe(2);

        const duplicateHashRows = db
          .prepare(
            `
        SELECT COUNT(*) as count FROM observations
         WHERE memory_session_id = 'session-a' AND content_hash = 'non-null-duplicate'
      `,
          )
          .get() as { count: number };
        expect(duplicateHashRows.count).toBe(1);

        const index = db
          .prepare(
            `
        SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'ux_observations_session_hash'
      `,
          )
          .get() as { name: string } | undefined;
        expect(index?.name).toBe("ux_observations_session_hash");
      } finally {
        db.close();
      }
    });

    it("v41 unique origin index does not retrigger the v7 session_summaries rebuild (which would destroy sync metadata)", () => {
      // Regression guard for the v7 predicate (removeSessionSummariesUniqueConstraint):
      // it must only match table-level UNIQUE constraints (PRAGMA origin 'u'),
      // never explicitly created unique indexes (origin 'c') like v41's
      // ux_session_summaries_origin. With the old `origin !== 'pk'` predicate,
      // every constructor run after v41 rebuilt session_summaries with the
      // v7-era column list, silently NULLing synced_at / origin_device_id /
      // origin_local_id and resetting sync_rev — this test fails loudly if
      // anyone reverts the predicate.
      const db = new Database(":memory:");
      try {
        new SessionStore(db);

        db.prepare(
          `
        INSERT INTO sdk_sessions (content_session_id, memory_session_id, project, started_at, started_at_epoch, status)
        VALUES ('content-v7', 'mem-v7', 'proj-v7', ?, 1751234567000, 'active')
      `,
        ).run(new Date().toISOString());
        db.prepare(
          `
        INSERT INTO session_summaries
          (memory_session_id, project, request, created_at, created_at_epoch,
           synced_at, origin_device_id, origin_local_id, sync_rev)
        VALUES ('mem-v7', 'proj-v7', 'req', ?, 1751234567890, 123456, 'device-a', '7', 2)
      `,
        ).run(new Date().toISOString());

        // A second construction over the fully migrated DB must be a no-op for
        // session_summaries.
        new SessionStore(db);

        const row = db
          .prepare(
            `
        SELECT synced_at, origin_device_id, origin_local_id, sync_rev
        FROM session_summaries WHERE memory_session_id = 'mem-v7'
      `,
          )
          .get() as {
          synced_at: number | null;
          origin_device_id: string | null;
          origin_local_id: string | null;
          sync_rev: string;
        };
        expect(row.synced_at).toBe(123456);
        expect(row.origin_device_id).toBe("device-a");
        expect(row.origin_local_id).toBe("7");
        expect(row.sync_rev).toBe("2");

        const index = db
          .prepare(
            `
        SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'ux_session_summaries_origin'
      `,
          )
          .get() as { name: string } | undefined;
        expect(index?.name).toBe("ux_session_summaries_origin");
      } finally {
        db.close();
      }
    });

    it("is idempotent: constructing twice over the same db does not throw and leaves data unchanged", () => {
      const db = new Database(":memory:");
      try {
        new SessionStore(db);
        const first = new SessionStore(db);
        first.createSDKSession("content-idem", "project", "prompt");

        const versionsBefore = db.prepare("SELECT COUNT(*) as n FROM schema_versions").get() as { n: number };

        expect(() => new SessionStore(db)).not.toThrow();

        const versionsAfter = db.prepare("SELECT COUNT(*) as n FROM schema_versions").get() as { n: number };
        const sessions = db.prepare("SELECT COUNT(*) as n FROM sdk_sessions").get() as { n: number };

        expect(versionsAfter.n).toBe(versionsBefore.n);
        expect(sessions.n).toBe(1);
      } finally {
        db.close();
      }
    });

    it("v46 gives all fresh content and mutation revisions TEXT affinity", () => {
      const db = new Database(":memory:");
      try {
        new SessionStore(db);

        for (const target of REVISION_COLUMNS) {
          const column = revisionColumnInfo(db, target.table, target.column);
          expect(column.type).toBe("TEXT");
          expect(column.notnull).toBe(1);
          expect(column.dflt_value).toBe("'1'");
        }
        expect(db.prepare("SELECT version FROM schema_versions WHERE version = 46").get()).not.toBeNull();
      } finally {
        db.close();
      }
    });

    it("v46 upgrades INTEGER-affinity revisions atomically and idempotently without changing indexes or foreign keys", () => {
      const db = new Database(":memory:");
      const signedInt64Max = "9223372036854775807";
      try {
        new SessionStore(db);
        for (const target of REVISION_COLUMNS) {
          replaceRevisionColumnAffinity(db, target.table, target.column, "INTEGER");
          expect(revisionColumnInfo(db, target.table, target.column).type).toBe("INTEGER");
        }
        db.prepare("DELETE FROM schema_versions WHERE version = 46").run();

        db.prepare(
          `
        INSERT INTO sdk_sessions
          (content_session_id, memory_session_id, project, started_at, started_at_epoch, status)
        VALUES ('v46-content', 'v46-memory', 'v46-project', ?, 1751234567000, 'active')
      `,
        ).run(new Date().toISOString());
        db.prepare(
          `
        INSERT INTO observations
          (memory_session_id, project, type, title, content_hash, created_at, created_at_epoch, sync_rev)
        VALUES ('v46-memory', 'v46-project', 'discovery', 'v46 observation', 'v46-hash', ?, 1751234567001, ?)
      `,
        ).run(new Date().toISOString(), signedInt64Max);
        db.prepare(
          `
        INSERT INTO session_summaries
          (memory_session_id, project, request, created_at, created_at_epoch, sync_rev)
        VALUES ('v46-memory', 'v46-project', 'v46 summary', ?, 1751234567002, ?)
      `,
        ).run(new Date().toISOString(), signedInt64Max);
        db.prepare(
          `
        INSERT INTO user_prompts
          (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch, sync_rev)
        VALUES (1, 'v46-content', 1, 'v46 prompt', ?, 1751234567003, ?)
      `,
        ).run(new Date().toISOString(), signedInt64Max);
        db.prepare(
          `
        INSERT INTO sync_outbox (op_uuid, rev, body, created_at_epoch)
        VALUES ('00000000-0000-4000-8000-000000000046', ?, '{}', 1751234567004)
      `,
        ).run(signedInt64Max);

        for (const target of REVISION_COLUMNS) {
          expect(db.prepare(`SELECT typeof(${target.column}) AS storage_type FROM ${target.table}`).get()).toEqual({
            storage_type: "integer",
          });
        }
        const schemaObjectsBefore = db
          .prepare(
            `
        SELECT type, name, tbl_name, sql
        FROM sqlite_master
        WHERE tbl_name IN ('observations', 'session_summaries', 'user_prompts', 'sync_outbox')
          AND type IN ('index', 'trigger')
        ORDER BY type, name
      `,
          )
          .all();
        const foreignKeysBefore = ["observations", "session_summaries", "user_prompts"].map((table) => [
          table,
          db.query(`PRAGMA foreign_key_list(${table})`).all(),
        ]);

        new SessionStore(db);

        for (const target of REVISION_COLUMNS) {
          expect(revisionColumnInfo(db, target.table, target.column).type).toBe("TEXT");
          expect(
            db
              .prepare(
                `
          SELECT ${target.column} AS revision, typeof(${target.column}) AS storage_type
          FROM ${target.table}
        `,
              )
              .get(),
          ).toEqual({ revision: signedInt64Max, storage_type: "text" });
        }
        expect(db.prepare("SELECT COUNT(*) AS n FROM schema_versions WHERE version = 46").get()).toEqual({ n: 1 });
        expect(
          db
            .prepare(
              `
        SELECT type, name, tbl_name, sql
        FROM sqlite_master
        WHERE tbl_name IN ('observations', 'session_summaries', 'user_prompts', 'sync_outbox')
          AND type IN ('index', 'trigger')
        ORDER BY type, name
      `,
            )
            .all(),
        ).toEqual(schemaObjectsBefore);
        expect(
          ["observations", "session_summaries", "user_prompts"].map((table) => [
            table,
            db.query(`PRAGMA foreign_key_list(${table})`).all(),
          ]),
        ).toEqual(foreignKeysBefore);

        expect(() => new SessionStore(db)).not.toThrow();
        expect(db.prepare("SELECT COUNT(*) AS n FROM sync_outbox").get()).toEqual({ n: 1 });
        for (const target of REVISION_COLUMNS) {
          expect(
            db
              .query(`PRAGMA table_info(${target.table})`)
              .all()
              .filter((info: any) => info.name === target.column || info.name.endsWith("_v46")).length,
          ).toBe(1);
        }
      } finally {
        db.close();
      }
    });

    it("v46 refuses an already-rounded REAL revision and rolls the schema transaction back", () => {
      const db = new Database(":memory:");
      try {
        new SessionStore(db);
        replaceRevisionColumnAffinity(db, "observations", "sync_rev", "INTEGER");
        db.prepare("DELETE FROM schema_versions WHERE version = 46").run();
        db.prepare(
          `
        INSERT INTO sdk_sessions
          (content_session_id, memory_session_id, project, started_at, started_at_epoch, status)
        VALUES ('v46-real-content', 'v46-real-memory', 'v46-project', ?, 1751234567000, 'active')
      `,
        ).run(new Date().toISOString());
        db.prepare(
          `
        INSERT INTO observations
          (memory_session_id, project, type, title, content_hash, created_at, created_at_epoch, sync_rev)
        VALUES ('v46-real-memory', 'v46-project', 'discovery', 'rounded', 'v46-real-hash', ?, 1751234567001, ?)
      `,
        ).run(new Date().toISOString(), "18446744073709551615");
        expect(db.prepare("SELECT typeof(sync_rev) AS storage_type FROM observations").get()).toEqual({
          storage_type: "real",
        });

        expect(() => new SessionStore(db)).toThrow(/observations\.sync_rev row 1 is REAL and unrecoverably rounded/);
        expect(revisionColumnInfo(db, "observations", "sync_rev").type).toBe("INTEGER");
        expect(db.prepare("SELECT version FROM schema_versions WHERE version = 46").get()).toBeNull();
        expect(
          db
            .query("PRAGMA table_info(observations)")
            .all()
            .some((info: any) => info.name === "sync_rev_text_v46"),
        ).toBe(false);
      } finally {
        db.close();
      }
    });

    it("applies required SQLite pragmas to injected worker and search connections", () => {
      const db = new Database(":memory:");
      try {
        db.run("PRAGMA busy_timeout = 0");
        db.run("PRAGMA foreign_keys = OFF");

        new SessionStore(db);

        expect((db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout).toBe(SQLITE_BUSY_TIMEOUT_MS);
        expect((db.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
        expect((db.query("PRAGMA synchronous").get() as { synchronous: number }).synchronous).toBe(1);
        expect(
          (
            db.query("PRAGMA journal_size_limit").get() as {
              journal_size_limit: number;
            }
          ).journal_size_limit,
        ).toBe(SQLITE_JOURNAL_SIZE_LIMIT_BYTES);
        expect((db.query("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum).toBe(2);

        db.run("PRAGMA busy_timeout = 0");
        db.run("PRAGMA foreign_keys = OFF");
        new SessionSearch(db);

        expect((db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout).toBe(SQLITE_BUSY_TIMEOUT_MS);
        expect((db.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
      } finally {
        db.close();
      }
    });

    it("fresh observation and summary FKs use ON UPDATE CASCADE and ON DELETE CASCADE", () => {
      store = new SessionStore(":memory:");
      for (const table of ["observations", "session_summaries"]) {
        const fks = store.db.query(`PRAGMA foreign_key_list(${table})`).all() as Array<{
          table: string;
          on_update: string;
          on_delete: string;
        }>;
        const sessionFk = fks.find((fk) => fk.table === "sdk_sessions");
        expect(sessionFk?.on_update).toBe("CASCADE");
        expect(sessionFk?.on_delete).toBe("CASCADE");
      }
    });

    it("fresh DB uses composite sdk session identity and session-scoped prompt/pending indexes", () => {
      store = new SessionStore(":memory:");

      expect(hasUniqueIndexOnColumns(store.db, "sdk_sessions", ["content_session_id"])).toBe(false);
      expect(hasUniqueIndexOnColumns(store.db, "sdk_sessions", ["platform_source", "content_session_id"])).toBe(true);
      expect(hasUniqueIndexOnColumns(store.db, "pending_messages", ["session_db_id", "tool_use_id"])).toBe(true);

      const promptCols = new Set(
        (
          store.db.query("PRAGMA table_info(user_prompts)").all() as Array<{
            name: string;
          }>
        ).map((col) => col.name),
      );
      expect(promptCols.has("session_db_id")).toBe(true);

      const promptFks = store.db.query("PRAGMA foreign_key_list(user_prompts)").all() as Array<{
        table: string;
        from: string;
        to: string;
      }>;
      expect(promptFks.some((fk) => fk.table === "sdk_sessions" && fk.from === "session_db_id" && fk.to === "id")).toBe(
        true,
      );
      expect(promptFks.some((fk) => fk.table === "sdk_sessions" && fk.from === "content_session_id")).toBe(false);
    });

    it("directly upgrades a v23-era schema before platform_source existed", () => {
      const db = new Database(":memory:");
      try {
        seedHistoricalSdkSchema(db, 23, {
          customTitle: true,
          platformSource: false,
        });

        new SessionStore(db);

        const sessionCols = new Set(
          (
            db.query("PRAGMA table_info(sdk_sessions)").all() as Array<{
              name: string;
            }>
          ).map((col) => col.name),
        );
        expect(sessionCols.has("custom_title")).toBe(true);
        expect(sessionCols.has("platform_source")).toBe(true);

        const session = db.prepare("SELECT platform_source FROM sdk_sessions WHERE id = 7").get() as {
          platform_source: string;
        };
        expect(session.platform_source).toBe("claude");
        expect(hasUniqueIndexOnColumns(db, "sdk_sessions", ["platform_source", "content_session_id"])).toBe(true);
      } finally {
        db.close();
      }
    });

    it("directly upgrades a v24-era schema with old global content-session uniqueness", () => {
      const db = new Database(":memory:");
      try {
        seedHistoricalSdkSchema(db, 24, {
          customTitle: true,
          platformSource: true,
        });

        new SessionStore(db);

        expect(hasUniqueIndexOnColumns(db, "sdk_sessions", ["content_session_id"])).toBe(false);
        expect(hasUniqueIndexOnColumns(db, "sdk_sessions", ["platform_source", "content_session_id"])).toBe(true);
        expect(
          (
            db
              .prepare("SELECT session_db_id FROM user_prompts WHERE content_session_id = ?")
              .get("historical-content") as { session_db_id: number }
          ).session_db_id,
        ).toBe(7);
        expect(
          (
            db
              .prepare("SELECT session_db_id FROM pending_messages WHERE content_session_id = ?")
              .get("historical-content") as { session_db_id: number }
          ).session_db_id,
        ).toBe(7);
      } finally {
        db.close();
      }
    });

    it("repairs missing v35-era invariants even when version rows already exist", () => {
      const db = new Database(":memory:");
      try {
        seedHistoricalSdkSchema(db, 35, {
          customTitle: false,
          platformSource: false,
        });

        new SessionStore(db);

        const sessionCols = new Set(
          (
            db.query("PRAGMA table_info(sdk_sessions)").all() as Array<{
              name: string;
            }>
          ).map((col) => col.name),
        );
        expect(sessionCols.has("custom_title")).toBe(true);
        expect(sessionCols.has("platform_source")).toBe(true);
        expect(hasUniqueIndexOnColumns(db, "sdk_sessions", ["platform_source", "content_session_id"])).toBe(true);
        expect(hasUniqueIndexOnColumns(db, "pending_messages", ["session_db_id", "tool_use_id"])).toBe(true);
      } finally {
        db.close();
      }
    });

    it("migrates a single-platform DB without losing observations, summaries, prompts, or pending rows", () => {
      const db = new Database(":memory:");
      try {
        seedLegacyGlobalContentIdentityScenario(db);

        const migrated = new SessionStore(db);

        const legacySession = db
          .prepare(
            `
        SELECT id, platform_source
        FROM sdk_sessions
        WHERE content_session_id = 'shared-raw-id' AND platform_source = 'claude'
      `,
          )
          .get() as { id: number; platform_source: string } | undefined;
        expect(legacySession?.id).toBe(101);
        expect(legacySession?.platform_source).toBe("claude");

        expect(hasUniqueIndexOnColumns(db, "sdk_sessions", ["content_session_id"])).toBe(false);
        expect(hasUniqueIndexOnColumns(db, "sdk_sessions", ["platform_source", "content_session_id"])).toBe(true);
        expect(hasUniqueIndexOnColumns(db, "pending_messages", ["session_db_id", "tool_use_id"])).toBe(true);

        expect(
          (
            db.prepare("SELECT COUNT(*) AS n FROM observations WHERE memory_session_id = 'memory-legacy'").get() as {
              n: number;
            }
          ).n,
        ).toBe(1);
        expect(
          (
            db
              .prepare("SELECT COUNT(*) AS n FROM session_summaries WHERE memory_session_id = 'memory-legacy'")
              .get() as {
              n: number;
            }
          ).n,
        ).toBe(1);
        expect(
          (
            db.prepare("SELECT session_db_id FROM user_prompts WHERE content_session_id = ?").get("shared-raw-id") as {
              session_db_id: number;
            }
          ).session_db_id,
        ).toBe(101);
        expect(
          (
            db
              .prepare("SELECT session_db_id FROM pending_messages WHERE content_session_id = ?")
              .get("shared-raw-id") as { session_db_id: number }
          ).session_db_id,
        ).toBe(101);

        const cursorId = migrated.createSDKSession(
          "shared-raw-id",
          "cursor-project",
          "cursor prompt",
          undefined,
          "cursor",
        );
        expect(cursorId).not.toBe(101);

        expect(migrated.getPromptNumberFromUserPrompts("shared-raw-id", 101)).toBe(1);
        expect(migrated.getPromptNumberFromUserPrompts("shared-raw-id", cursorId)).toBe(0);

        migrated.saveUserPrompt("shared-raw-id", 1, "cursor user prompt", cursorId);
        expect(migrated.getPromptNumberFromUserPrompts("shared-raw-id", 101)).toBe(1);
        expect(migrated.getPromptNumberFromUserPrompts("shared-raw-id", cursorId)).toBe(1);

        db.prepare(
          `
        INSERT INTO pending_messages (
          session_db_id, content_session_id, tool_use_id, message_type, status, created_at_epoch
        ) VALUES (?, ?, ?, 'observation', 'pending', ?)
      `,
        ).run(cursorId, "shared-raw-id", "tool-1", Date.now());

        expect(
          (
            db
              .prepare("SELECT COUNT(*) AS n FROM pending_messages WHERE content_session_id = 'shared-raw-id'")
              .get() as {
              n: number;
            }
          ).n,
        ).toBe(2);
      } finally {
        db.close();
      }
    });

    it("v49 truncates prefixed concept tags so the injection query matches them again (#3379)", () => {
      const db = new Database(":memory:");
      try {
        new SessionStore(db);

        db.prepare(
          `
        INSERT INTO sdk_sessions (content_session_id, memory_session_id, project, started_at, started_at_epoch, status)
        VALUES ('content-v49', 'mem-v49', 'proj-v49', ?, 1751234567000, 'active')
      `,
        ).run(new Date().toISOString());
        const insertObs = db.prepare(`
        INSERT INTO observations (memory_session_id, project, type, title, concepts, created_at, created_at_epoch)
        VALUES ('mem-v49', 'proj-v49', 'discovery', ?, ?, ?, ?)
      `);
        const now = new Date().toISOString();
        insertObs.run("MIXED_CONCEPTS", '["how-it-works","gotcha: x"]', now, 1_700_000_000_000);
        insertObs.run("CLEAN_CONCEPTS", '["pattern"]', now, 1_700_000_001_000);

        // The fresh DB is already at v49; rewind it so the constructor re-runs
        // the backfill over the rows above (which mimic pre-v49 data).
        db.run("DELETE FROM schema_versions WHERE version = 49");
        const migrated = new SessionStore(db);

        const mixed = db.prepare("SELECT concepts FROM observations WHERE title = 'MIXED_CONCEPTS'").get() as {
          concepts: string;
        };
        expect(mixed.concepts).toBe('["how-it-works","gotcha"]');

        // Rows without a ':' are untouched byte-for-byte (WHERE clause skip).
        const clean = db.prepare("SELECT concepts FROM observations WHERE title = 'CLEAN_CONCEPTS'").get() as {
          concepts: string;
        };
        expect(clean.concepts).toBe('["pattern"]');

        // The healed row is now returned by the exact-match injection query.
        const config: ContextConfig = {
          totalObservationCount: 20,
          fullObservationCount: 3,
          sessionCount: 20,
          showReadTokens: true,
          showWorkTokens: true,
          observationTypes: new Set(["discovery"]),
          observationConcepts: new Set(["gotcha"]),
          fullObservationField: "narrative",
          showLastSummary: true,
          showLastMessage: false,
          mainAgentOnly: true,
        };
        const injected = queryObservationsMulti(migrated, ["proj-v49"], config);
        expect(injected.map((obs) => obs.title)).toEqual(["MIXED_CONCEPTS"]);
      } finally {
        db.close();
      }
    });

    it("v49 is idempotent: once recorded, a second construction leaves concepts untouched", () => {
      const db = new Database(":memory:");
      try {
        new SessionStore(db);

        db.prepare(
          `
        INSERT INTO sdk_sessions (content_session_id, memory_session_id, project, started_at, started_at_epoch, status)
        VALUES ('content-v49-idem', 'mem-v49-idem', 'proj-v49-idem', ?, 1751234567000, 'active')
      `,
        ).run(new Date().toISOString());
        // Inserted AFTER v49 was recorded — the version gate must make the
        // second construction a no-op, so this row stays exactly as written.
        db.prepare(
          `
        INSERT INTO observations (memory_session_id, project, type, title, concepts, created_at, created_at_epoch)
        VALUES ('mem-v49-idem', 'proj-v49-idem', 'discovery', 'POST_V49_ROW', '["gotcha: x"]', ?, ?)
      `,
        ).run(new Date().toISOString(), 1_700_000_000_000);

        const versionsBefore = (
          db.prepare("SELECT COUNT(*) AS n FROM schema_versions").get() as {
            n: number;
          }
        ).n;
        new SessionStore(db);
        const versionsAfter = (
          db.prepare("SELECT COUNT(*) AS n FROM schema_versions").get() as {
            n: number;
          }
        ).n;
        expect(versionsAfter).toBe(versionsBefore);

        const row = db.prepare("SELECT concepts FROM observations WHERE title = 'POST_V49_ROW'").get() as {
          concepts: string;
        };
        expect(row.concepts).toBe('["gotcha: x"]');
      } finally {
        db.close();
      }
    });

    it("v49 requeues corrected native rows for sync and leaves replicas and invalid JSON untouched", () => {
      const db = new Database(":memory:");
      try {
        new SessionStore(db);

        db.prepare(
          `
        INSERT INTO sdk_sessions (content_session_id, memory_session_id, project, started_at, started_at_epoch, status)
        VALUES ('content-v49-sync', 'mem-v49-sync', 'proj-v49-sync', ?, 1751234567000, 'active')
      `,
        ).run(new Date().toISOString());
        const now = new Date().toISOString();
        const insertObs = db.prepare(`
        INSERT INTO observations
          (memory_session_id, project, type, title, concepts, created_at, created_at_epoch,
           synced_at, sync_rev, origin_device_id, origin_local_id)
        VALUES ('mem-v49-sync', 'proj-v49-sync', 'discovery', ?, ?, ?, ?, ?, ?, ?, ?)
      `);
        // (b) native changed row: already pushed (synced_at stamped) — must be requeued.
        insertObs.run("NATIVE_CHANGED", '["gotcha: x"]', now, 1_700_000_000_000, 123456, "3", null, null);
        // (c) replica changed row: normalized locally, but its repair travels
        // from its origin device — sync fields must stay untouched.
        insertObs.run("REPLICA_CHANGED", '["gotcha: y"]', now, 1_700_000_001_000, 999, "5", "device-r", "7");
        // (d) colon-free native row: fully untouched, including sync fields.
        insertObs.run("NATIVE_CLEAN", '["pattern"]', now, 1_700_000_002_000, 777, "2", null, null);
        // (a) non-JSON concepts text containing a colon: json_each would throw —
        // the json_valid guard must skip it so the migration (and worker boot)
        // completes, leaving the row byte-identical.
        insertObs.run("INVALID_JSON", "gotcha: not json", now, 1_700_000_003_000, 555, "4", null, null);

        db.run("DELETE FROM schema_versions WHERE version = 49");
        new SessionStore(db);

        const v49 = db.prepare("SELECT version FROM schema_versions WHERE version = 49").get() as
          { version: number } | undefined;
        expect(v49?.version).toBe(49);

        const read = (title: string) =>
          db
            .prepare("SELECT concepts, synced_at, CAST(sync_rev AS TEXT) AS sync_rev FROM observations WHERE title = ?")
            .get(title) as {
            concepts: string;
            synced_at: number | null;
            sync_rev: string;
          };

        const native = read("NATIVE_CHANGED");
        expect(native.concepts).toBe('["gotcha"]');
        expect(native.synced_at).toBeNull();
        expect(native.sync_rev).toBe("4");

        const replica = read("REPLICA_CHANGED");
        expect(replica.concepts).toBe('["gotcha"]');
        expect(replica.synced_at).toBe(999);
        expect(replica.sync_rev).toBe("5");

        const clean = read("NATIVE_CLEAN");
        expect(clean.concepts).toBe('["pattern"]');
        expect(clean.synced_at).toBe(777);
        expect(clean.sync_rev).toBe("2");

        const invalid = read("INVALID_JSON");
        expect(invalid.concepts).toBe("gotcha: not json");
        expect(invalid.synced_at).toBe(555);
        expect(invalid.sync_rev).toBe("4");
      } finally {
        db.close();
      }
    });
  });
});

describe("session-store-observations.test.ts", () => {
  function obs(overrides: Partial<Parameters<SessionStore["storeObservation"]>[2]> = {}) {
    return {
      type: "discovery",
      title: "Test Observation",
      subtitle: "Test Subtitle",
      facts: ["fact1", "fact2"],
      narrative: "Test narrative content",
      concepts: ["concept1", "concept2"],
      files_read: ["/path/to/file1.ts"],
      files_modified: ["/path/to/file2.ts"],
      ...overrides,
    };
  }

  describe("SessionStore.storeObservation", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    // observations.memory_session_id is an enforced FK to sdk_sessions; register it first.
    function session(memorySessionId: string): string {
      const id = store.createSDKSession(`content-${memorySessionId}`, "project", "prompt");
      store.updateMemorySessionId(id, memorySessionId);
      return memorySessionId;
    }

    it("returns positive id and createdAtEpoch and round-trips all fields", () => {
      const result = store.storeObservation(session("mem-1"), "project", obs(), 3);

      expect(result.id).toBeGreaterThan(0);
      expect(result.createdAtEpoch).toBeGreaterThan(0);

      const row = store.getObservationById(result.id);
      expect(row).not.toBeNull();
      expect(row?.memory_session_id).toBe("mem-1");
      expect(row?.project).toBe("project");
      expect(row?.type).toBe("discovery");
      expect(row?.title).toBe("Test Observation");
      expect(row?.subtitle).toBe("Test Subtitle");
      expect(row?.narrative).toBe("Test narrative content");
      expect(JSON.parse(row?.facts as string)).toEqual(["fact1", "fact2"]);
      expect(JSON.parse(row?.concepts as string)).toEqual(["concept1", "concept2"]);
      expect(JSON.parse(row?.files_read as string)).toEqual(["/path/to/file1.ts"]);
      expect(JSON.parse(row?.files_modified as string)).toEqual(["/path/to/file2.ts"]);
      expect(row?.prompt_number).toBe(3);
    });

    it("honors overrideTimestampEpoch (epoch + ISO)", () => {
      const past = 1650000000000;
      const result = store.storeObservation(session("mem-ts"), "project", obs(), 1, 0, past);

      expect(result.createdAtEpoch).toBe(past);

      const row = store.getObservationById(result.id);
      expect(row?.created_at_epoch).toBe(past);
      expect(row?.created_at).toBe(new Date(past).toISOString());
    });

    it("defaults timestamp to now when overrideTimestampEpoch omitted", () => {
      const before = Date.now();
      const result = store.storeObservation(session("mem-now"), "project", obs());
      const after = Date.now();

      expect(result.createdAtEpoch).toBeGreaterThanOrEqual(before);
      expect(result.createdAtEpoch).toBeLessThanOrEqual(after);
    });

    it("stores null subtitle and narrative", () => {
      const result = store.storeObservation(session("mem-null"), "project", obs({ subtitle: null, narrative: null }));

      const row = store.getObservationById(result.id);
      expect(row?.subtitle).toBeNull();
      expect(row?.narrative).toBeNull();
    });

    it("getObservationById returns null for a missing id", () => {
      expect(store.getObservationById(99999)).toBeNull();
    });

    it.each([
      [{ agent_type: "Explore", agent_id: "agent-abc" }, "Explore", "agent-abc"],
      [{}, null, null],
      [{ agent_type: "Plan" }, "Plan", null],
    ] as const)("round-trips agent fields %j", (fields, agentType, agentId) => {
      const result = store.storeObservation(session("mem-agent"), "project", obs(fields));
      const row = store.getObservationById(result.id);
      expect(row?.agent_type).toBe(agentType);
      expect(row?.agent_id).toBe(agentId);
    });

    it("getFirstObservationCreatedAt returns null when empty and the earliest ISO otherwise", () => {
      expect(getFirstObservationCreatedAt(store.db)).toBeNull();

      const mem = session("mem-a");
      store.storeObservation(mem, "project", obs({ title: "Later", narrative: "b" }), 1, 0, 2000000000000);
      store.storeObservation(mem, "project", obs({ title: "Earlier", narrative: "a" }), 1, 0, 1000000000000);

      expect(getFirstObservationCreatedAt(store.db)).toBe(new Date(1000000000000).toISOString());
    });
  });

  describe("SessionStore.importObservation", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    function importedObs(memorySessionId: string | null | undefined) {
      return {
        memory_session_id: memorySessionId,
        project: "project",
        text: null,
        type: "discovery",
        title: "Imported observation",
        subtitle: null,
        facts: JSON.stringify(["fact1"]),
        narrative: "Imported narrative",
        concepts: JSON.stringify(["concept1"]),
        files_read: JSON.stringify([]),
        files_modified: JSON.stringify([]),
        prompt_number: 1,
        discovery_tokens: 0,
        created_at: new Date(1000000000000).toISOString(),
        created_at_epoch: 1000000000000,
      };
    }

    function observationCount(): number {
      return (
        store.db.prepare("SELECT COUNT(*) AS n FROM observations").get() as {
          n: number;
        }
      ).n;
    }

    // Regression: /api/import (DataRoutes.handleImport) feeds unvalidated payload
    // rows (z.array(z.unknown())) straight into importObservation. A row whose
    // memory_session_id is null/undefined must be rejected with a warning rather
    // than crashing with "NOT NULL constraint failed: observations.memory_session_id".
    // Truthiness is not enough: {}, true and 123 are truthy but are not session ids.
    for (const notASessionId of [null, undefined, {}, true, 123, "   "]) {
      it(`rejects an observation whose memory_session_id is ${JSON.stringify(notASessionId)}`, () => {
        const result = store.importObservation(importedObs(notASessionId as any) as any);

        expect(result.imported).toBe(false);
        expect(observationCount()).toBe(0);
      });
    }
  });

  describe("SessionStore.importSessionSummary", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    function importedSummary(memorySessionId: string | null | undefined) {
      return {
        memory_session_id: memorySessionId,
        project: "project",
        request: "Imported request",
        investigated: null,
        learned: null,
        completed: null,
        next_steps: null,
        files_read: null,
        files_edited: null,
        notes: null,
        prompt_number: 1,
        discovery_tokens: 0,
        created_at: new Date(1000000000000).toISOString(),
        created_at_epoch: 1000000000000,
      };
    }

    function summaryCount(): number {
      return (
        store.db.prepare("SELECT COUNT(*) AS n FROM session_summaries").get() as {
          n: number;
        }
      ).n;
    }

    // Regression: same /api/import unvalidated-payload exposure as
    // importObservation — session_summaries.memory_session_id is NOT NULL.
    it("rejects a summary with null memory_session_id without throwing or inserting", () => {
      const result = store.importSessionSummary(importedSummary(null) as any);

      expect(result.imported).toBe(false);
      expect(summaryCount()).toBe(0);
    });
  });
});

describe("session-store-observed-metadata.test.ts", () => {
  /**
   * Seed a pre-v50 database: sdk_sessions without the observed_* columns and a
   * schema_versions table without the v50 stamp. The rest of the constructor
   * chain fills in what it needs.
   */

  function seedLegacySdkSessions(db: Database): void {
    db.run(`
    CREATE TABLE IF NOT EXISTS schema_versions (
      id INTEGER PRIMARY KEY,
      version INTEGER UNIQUE NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);

    db.run(`
    CREATE TABLE IF NOT EXISTS sdk_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content_session_id TEXT NOT NULL,
      memory_session_id TEXT UNIQUE,
      project TEXT NOT NULL,
      platform_source TEXT NOT NULL DEFAULT 'claude',
      user_prompt TEXT,
      started_at TEXT NOT NULL,
      started_at_epoch INTEGER NOT NULL,
      completed_at TEXT,
      completed_at_epoch INTEGER,
      status TEXT CHECK(status IN ('active', 'completed', 'failed')) NOT NULL DEFAULT 'active'
    )
  `);

    const now = new Date().toISOString();
    db.prepare(
      `
    INSERT INTO sdk_sessions (content_session_id, memory_session_id, project, started_at, started_at_epoch, status)
    VALUES (?, ?, ?, ?, ?, 'completed')
  `,
    ).run("legacy-content", "legacy-memory", "legacy-project", now, Date.now());
  }

  describe("SessionStore observed session metadata", () => {
    let store: SessionStore | undefined;

    afterEach(() => {
      store?.close();
      store = undefined;
    });

    describe("setSessionObservedMetadata", () => {
      it("stores both fields and getSessionById returns them", () => {
        store = new SessionStore(new Database(":memory:"));
        const id = store.createSDKSession("content-observed", "project", "prompt");

        store.setSessionObservedMetadata(id, "claude-x", "max");

        const session = store.getSessionById(id);
        expect(session?.observed_model).toBe("claude-x");
        expect(session?.observed_billing).toBe("max");
      });

      it.each([
        [undefined, "pro", "claude-x", "pro"],
        ["claude-y", undefined, "claude-y", "max"],
        ["", "pro", "claude-x", "pro"],
      ] as const)(
        "preserves omitted metadata for model=%s billing=%s",
        (model, billing, expectedModel, expectedBilling) => {
          store = new SessionStore(new Database(":memory:"));
          const id = store.createSDKSession("content-coalesce", "project", "prompt");
          store.setSessionObservedMetadata(id, "claude-x", "max");
          store.setSessionObservedMetadata(id, model, billing);
          const session = store.getSessionById(id);
          expect(session?.observed_model).toBe(expectedModel);
          expect(session?.observed_billing).toBe(expectedBilling);
        },
      );

      it("overwrites the model when a later turn reports a different one", () => {
        store = new SessionStore(new Database(":memory:"));
        const id = store.createSDKSession("content-switch", "project", "prompt");

        store.setSessionObservedMetadata(id, "claude-x", "max");
        store.setSessionObservedMetadata(id, "claude-y", "max");

        expect(store.getSessionById(id)?.observed_model).toBe("claude-y");
      });

      it("does not touch other sessions", () => {
        store = new SessionStore(new Database(":memory:"));
        const a = store.createSDKSession("content-a", "project", "prompt");
        const b = store.createSDKSession("content-b", "project", "prompt");

        store.setSessionObservedMetadata(a, "claude-x", "max");

        expect(store.getSessionById(b)?.observed_model).toBeNull();
        expect(store.getSessionById(b)?.observed_billing).toBeNull();
      });
    });

    describe("migration v50 (legacy sdk_sessions without observed columns)", () => {
      it("preserves the legacy row and reads it back with null observed fields", () => {
        const db = new Database(":memory:");
        seedLegacySdkSessions(db);

        store = new SessionStore(db);

        const legacy = db.prepare("SELECT id FROM sdk_sessions WHERE content_session_id = 'legacy-content'").get() as {
          id: number;
        };
        const session = store.getSessionById(legacy.id);
        expect(session?.project).toBe("legacy-project");
        expect(session?.observed_model).toBeNull();
        expect(session?.observed_billing).toBeNull();
      });
    });
  });
});

describe("session-store-prompts.test.ts", () => {
  describe("SessionStore prompts", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    function createSession(contentSessionId: string): string {
      store.createSDKSession(contentSessionId, "test-project", "initial prompt");
      return contentSessionId;
    }

    describe("saveUserPrompt", () => {
      it("does not persist half of a supplementary character at the prompt limit", () => {
        const session = createSession("content-unicode-limit");
        const prefix = "a".repeat(MAX_STORED_PROMPT_CHARS - 2);
        const id = store.saveUserPrompt(session, 1, prefix + "🌍 and more");
        const row = store.db.prepare("SELECT prompt_text FROM user_prompts WHERE id = ?").get(id) as {
          prompt_text: string;
        };
        expect(row.prompt_text).toBe(prefix + "…");
      });

      it("stores a tag-stripped, bounded prompt_text ending in an ellipsis", () => {
        const session = createSession("content-normalized");
        const oversized = `<claude-mem-context>ignored</claude-mem-context>${"A".repeat(MAX_STORED_PROMPT_CHARS + 250)}`;

        const id = store.saveUserPrompt(session, 1, oversized);
        const stored = store.db.prepare("SELECT prompt_text FROM user_prompts WHERE id = ?").get(id) as {
          prompt_text: string;
        };

        expect(stored.prompt_text.startsWith("<claude-mem-context>")).toBe(false);
        expect(stored.prompt_text.length).toBe(MAX_STORED_PROMPT_CHARS);
        expect(stored.prompt_text.endsWith("…")).toBe(true);
      });
    });

    describe("importUserPrompt", () => {
      it("uses platform context when raw content_session_id overlaps", () => {
        const contentSessionId = "shared-import-content-id";
        const claudeSessionDbId = store.createSDKSession(
          contentSessionId,
          "claude-project",
          "claude prompt",
          undefined,
          "claude",
        );
        const cursorSessionDbId = store.createSDKSession(
          contentSessionId,
          "cursor-project",
          "cursor prompt",
          undefined,
          "cursor",
        );
        const createdAt = new Date().toISOString();

        const cursorImport = store.importUserPrompt({
          content_session_id: contentSessionId,
          platform_source: "cursor",
          prompt_number: 1,
          prompt_text: "cursor imported prompt",
          created_at: createdAt,
          created_at_epoch: 1,
        });
        const claudeImport = store.importUserPrompt({
          content_session_id: contentSessionId,
          platform_source: "claude",
          prompt_number: 1,
          prompt_text: "claude imported prompt",
          created_at: createdAt,
          created_at_epoch: 2,
        });
        const [storedCursorPrompt] = store.getUserPromptsByIds([cursorImport.id]);
        const cursorDuplicate = store.importUserPrompt({
          ...storedCursorPrompt,
          // Resolve the replay by platform, without relying on this database's id.
          session_db_id: undefined,
        });

        expect(cursorImport.imported).toBe(true);
        expect(claudeImport.imported).toBe(true);
        expect(cursorDuplicate.imported).toBe(false);
        expect(cursorDuplicate.id).toBe(cursorImport.id);

        const rows = store.db
          .prepare(
            `
        SELECT up.prompt_text, up.session_db_id, s.platform_source
        FROM user_prompts up
        JOIN sdk_sessions s ON up.session_db_id = s.id
        WHERE up.content_session_id = ?
        ORDER BY s.platform_source
      `,
          )
          .all(contentSessionId) as Array<{
          prompt_text: string;
          session_db_id: number;
          platform_source: string;
        }>;

        expect(rows).toEqual([
          {
            prompt_text: "claude imported prompt",
            session_db_id: claudeSessionDbId,
            platform_source: "claude",
          },
          {
            prompt_text: "cursor imported prompt",
            session_db_id: cursorSessionDbId,
            platform_source: "cursor",
          },
        ]);
      });
    });

    describe("findRecentDuplicateUserPrompt", () => {
      it("finds a duplicate within the window", () => {
        const session = createSession("duplicate-prompt-session");
        const id = store.saveUserPrompt(session, 1, "Repeated prompt");

        const duplicate = store.findRecentDuplicateUserPrompt(session, "Repeated prompt", 10_000);

        expect(duplicate?.id).toBe(id);
        expect(duplicate?.prompt_number).toBe(1);
        expect(duplicate?.prompt_text).toBe("Repeated prompt");
      });
    });

    describe("getPromptNumberFromUserPrompts", () => {
      it("returns 0 when none exist", () => {
        expect(store.getPromptNumberFromUserPrompts("nonexistent-session")).toBe(0);
      });

      it("counts prompts for the session", () => {
        const session = createSession("count-test-session");
        expect(store.getPromptNumberFromUserPrompts(session)).toBe(0);
        store.saveUserPrompt(session, 1, "First prompt");
        expect(store.getPromptNumberFromUserPrompts(session)).toBe(1);
        store.saveUserPrompt(session, 2, "Second prompt");
        expect(store.getPromptNumberFromUserPrompts(session)).toBe(2);
      });

      it("is session-isolated", () => {
        const a = createSession("isolation-session-a");
        const b = createSession("isolation-session-b");
        store.saveUserPrompt(a, 1, "A1");
        store.saveUserPrompt(a, 2, "A2");
        store.saveUserPrompt(b, 1, "B1");

        expect(store.getPromptNumberFromUserPrompts(a)).toBe(2);
        expect(store.getPromptNumberFromUserPrompts(b)).toBe(1);
      });

      it("handles many prompts", () => {
        const session = createSession("many-prompts-session");
        for (let i = 1; i <= 100; i++) {
          store.saveUserPrompt(session, i, `Prompt ${i}`);
        }
        expect(store.getPromptNumberFromUserPrompts(session)).toBe(100);
      });
    });

    describe("getLatestPromptTextFromUserPrompts", () => {
      it("returns null when none exist", () => {
        expect(store.getLatestPromptTextFromUserPrompts("nonexistent-session")).toBeNull();
      });

      it("returns the latest non-empty prompt_text by prompt_number", () => {
        const session = createSession("latest-prompt-session");
        store.saveUserPrompt(session, 1, "prompt1");
        store.saveUserPrompt(session, 11, "prompt11");

        expect(store.getLatestPromptTextFromUserPrompts(session)).toBe("prompt11");
      });

      it("skips empty prompt_text and returns the previous non-empty row", () => {
        const session = createSession("latest-empty-prompt-session");
        const sessionDbId = (
          store.db.prepare("SELECT id FROM sdk_sessions WHERE content_session_id = ?").get(session) as { id: number }
        ).id;
        store.saveUserPrompt(session, 1, "prompt1", sessionDbId);
        store.db
          .prepare(
            `
        INSERT INTO user_prompts
        (session_db_id, content_session_id, prompt_number, prompt_text, created_at, created_at_epoch)
        VALUES (?, ?, ?, ?, ?, ?)
      `,
          )
          .run(sessionDbId, session, 12, "   ", new Date().toISOString(), Date.now());

        expect(store.getLatestPromptTextFromUserPrompts(session, sessionDbId)).toBe("prompt1");
      });

      it("is session-isolated when the same content_session_id is shared", () => {
        const contentSessionId = "shared-latest-content-id";
        const claudeId = store.createSDKSession(contentSessionId, "claude-project", "prompt1", undefined, "claude");
        const cursorId = store.createSDKSession(
          contentSessionId,
          "cursor-project",
          "cursor first",
          undefined,
          "cursor",
        );
        store.saveUserPrompt(contentSessionId, 1, "claude prompt1", claudeId);
        store.saveUserPrompt(contentSessionId, 11, "claude prompt11", claudeId);
        store.saveUserPrompt(contentSessionId, 1, "cursor prompt1", cursorId);

        expect(store.getLatestPromptTextFromUserPrompts(contentSessionId, claudeId)).toBe("claude prompt11");
        expect(store.getLatestPromptTextFromUserPrompts(contentSessionId, cursorId)).toBe("cursor prompt1");
      });
    });
  });
});

describe("session-store-sessions.test.ts", () => {
  describe("SessionStore session lifecycle", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    describe("createSDKSession", () => {
      it("is idempotent for the same content_session_id", () => {
        const a = store.createSDKSession("content-same", "project", "prompt");
        const b = store.createSDKSession("content-same", "project", "different prompt");
        expect(b).toBe(a);
        expect(store.getSessionById(a)?.user_prompt).toBe("prompt");
      });

      it("persists a tag-stripped, bounded user_prompt ending in an ellipsis", () => {
        const oversized = `<private>hidden</private>${"B".repeat(MAX_STORED_PROMPT_CHARS + 150)}`;
        const id = store.createSDKSession("content-normalized", "project", oversized);
        const session = store.getSessionById(id);

        expect(session?.user_prompt.startsWith("<private>")).toBe(false);
        expect(session?.user_prompt.length).toBe(MAX_STORED_PROMPT_CHARS);
        expect(session?.user_prompt.endsWith("…")).toBe(true);
      });

      it("never persists a prompt that is entirely private", () => {
        // /api/sessions/init passes the raw prompt here before its privacy gate,
        // and a tool-first observer later reads this column as the user request.
        const id = store.createSDKSession(
          "content-all-private",
          "project",
          "<private>my AWS secret is AKIAEXAMPLE123</private>",
        );

        expect(store.getSessionById(id)?.user_prompt).not.toContain("AKIAEXAMPLE123");
        expect(store.getSessionById(id)?.user_prompt).not.toContain("<private>");
      });

      it.each([
        [MEDIA_PROMPT_PLACEHOLDER, "real user prompt", "real user prompt"],
        ["", "real user prompt", "real user prompt"],
        ["first real prompt", "second real prompt", "first real prompt"],
        ["a real prompt", MEDIA_PROMPT_PLACEHOLDER, "a real prompt"],
      ])("repairs placeholders without replacing real prompts (%s, %s)", (first, second, expected) => {
        const id = store.createSDKSession("content-prompt-repair", "project", first);
        store.createSDKSession("content-prompt-repair", "project", second);
        expect(store.getSessionById(id)?.user_prompt).toBe(expected);
      });
    });

    describe("getSessionById", () => {
      it("round-trips fields and defaults memory_session_id to null", () => {
        const id = store.createSDKSession("content-get", "test-project", "Test prompt");
        const session = store.getSessionById(id);

        expect(session?.id).toBe(id);
        expect(session?.content_session_id).toBe("content-get");
        expect(session?.project).toBe("test-project");
        expect(session?.user_prompt).toBe("Test prompt");
        expect(session?.memory_session_id).toBeNull();
      });

      it("returns null for a missing session", () => {
        expect(store.getSessionById(99999)).toBeNull();
      });
    });

    describe("custom_title", () => {
      it("backfills custom_title on an idempotent call if unset", () => {
        const id = store.createSDKSession("content-title-3", "project", "prompt");
        expect(store.getSessionById(id)?.custom_title).toBeNull();

        store.createSDKSession("content-title-3", "project", "prompt", "Backfilled Title");
        expect(store.getSessionById(id)?.custom_title).toBe("Backfilled Title");
      });

      it("does not overwrite an existing custom_title", () => {
        const id = store.createSDKSession("content-title-4", "project", "prompt", "Original");
        store.createSDKSession("content-title-4", "project", "prompt", "Attempted Override");
        expect(store.getSessionById(id)?.custom_title).toBe("Original");
      });

      it("treats an empty-string custom_title as null", () => {
        const id = store.createSDKSession("content-title-5", "project", "prompt", "");
        expect(store.getSessionById(id)?.custom_title).toBeNull();
      });
    });

    describe("platform_source", () => {
      it("uses claude when a legacy caller omits platform_source", () => {
        const id = store.createSDKSession("content-platform-2", "project", "prompt", undefined, "codex");
        expect(store.getSessionById(id)?.platform_source).toBe("codex");

        const defaultId = store.createSDKSession("content-platform-2", "project", "prompt");
        expect(defaultId).not.toBe(id);
        expect(store.getSessionById(defaultId)?.platform_source).toBe("claude");
      });

      it("allows the same raw content_session_id for different platform_source values", () => {
        const claudeId = store.createSDKSession("content-platform-3", "claude-project", "prompt", undefined, "claude");
        const cursorId = store.createSDKSession("content-platform-3", "cursor-project", "prompt", undefined, "cursor");

        expect(cursorId).not.toBe(claudeId);
        expect(store.getSessionById(claudeId)?.platform_source).toBe("claude");
        expect(store.getSessionById(cursorId)?.platform_source).toBe("cursor");
        expect(store.createSDKSession("content-platform-3", "later", "prompt", undefined, "claude")).toBe(claudeId);
      });
    });

    describe("updateMemorySessionId", () => {
      it("sets and allows re-update to a different value", () => {
        const id = store.createSDKSession("content-update", "project", "prompt");
        expect(store.getSessionById(id)?.memory_session_id).toBeNull();

        store.updateMemorySessionId(id, "memory-1");
        expect(store.getSessionById(id)?.memory_session_id).toBe("memory-1");

        store.updateMemorySessionId(id, "memory-2");
        expect(store.getSessionById(id)?.memory_session_id).toBe("memory-2");
      });
    });
  });
});

describe("session-store-summaries.test.ts", () => {
  function summary(overrides: Partial<Parameters<SessionStore["storeSummary"]>[2]> = {}) {
    return {
      request: "User requested feature X",
      investigated: "Explored the codebase",
      learned: "Discovered pattern Y",
      completed: "Implemented feature X",
      next_steps: "Add tests and documentation",
      notes: "Consider edge case Z" as string | null,
      ...overrides,
    };
  }

  describe("SessionStore summaries", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    // session_summaries references sdk_sessions(memory_session_id) via enforced FK.
    function session(memorySessionId: string): string {
      const id = store.createSDKSession(`content-${memorySessionId}`, "project", "prompt");
      store.updateMemorySessionId(id, memorySessionId);
      return memorySessionId;
    }

    describe("storeSummary", () => {
      it("returns a positive id and createdAtEpoch", () => {
        const result = store.storeSummary(session("mem-sum-1"), "project", summary());
        expect(result.id).toBeGreaterThan(0);
        expect(result.createdAtEpoch).toBeGreaterThan(0);
      });

      it("round-trips all fields and prompt_number via getSummaryForSession", () => {
        const mem = session("mem-sum-2");
        store.storeSummary(
          mem,
          "project",
          summary({
            request: "Refactor the database layer",
            investigated: "Analyzed current schema",
            learned: "Found N+1 query issues",
            completed: "Optimized queries",
            next_steps: "Monitor performance",
            notes: "May need caching",
          }),
          1,
          500,
        );

        const stored = store.getSummaryForSession(mem);
        expect(stored?.request).toBe("Refactor the database layer");
        expect(stored?.investigated).toBe("Analyzed current schema");
        expect(stored?.learned).toBe("Found N+1 query issues");
        expect(stored?.completed).toBe("Optimized queries");
        expect(stored?.next_steps).toBe("Monitor performance");
        expect(stored?.notes).toBe("May need caching");
        expect(stored?.prompt_number).toBe(1);
      });

      it("honors overrideTimestampEpoch", () => {
        const past = 1650000000000;
        const mem = session("mem-sum-3");
        const result = store.storeSummary(mem, "project", summary(), 1, 0, past);
        expect(result.createdAtEpoch).toBe(past);
        expect(store.getSummaryForSession(mem)?.created_at_epoch).toBe(past);
      });

      it("defaults timestamp to now when omitted", () => {
        const before = Date.now();
        const result = store.storeSummary(session("mem-sum-now"), "project", summary());
        const after = Date.now();
        expect(result.createdAtEpoch).toBeGreaterThanOrEqual(before);
        expect(result.createdAtEpoch).toBeLessThanOrEqual(after);
      });

      it("preserves null notes", () => {
        const mem = session("mem-sum-null");
        store.storeSummary(mem, "project", summary({ notes: null }));
        expect(store.getSummaryForSession(mem)?.notes).toBeNull();
      });
    });

    describe("getSummaryForSession", () => {
      it("returns null when none exists", () => {
        expect(store.getSummaryForSession("nonexistent-session")).toBeNull();
      });

      it("returns the most recent summary when multiple exist", () => {
        const mem = session("mem-multi");
        store.storeSummary(mem, "project", summary({ request: "First request" }), 1, 0, 1000000000000);
        store.storeSummary(mem, "project", summary({ request: "Second request" }), 2, 0, 2000000000000);

        const retrieved = store.getSummaryForSession(mem);
        expect(retrieved?.request).toBe("Second request");
        expect(retrieved?.prompt_number).toBe(2);
      });
    });
  });
});

describe("session-store-tool-uses.test.ts", () => {
  interface TableColumnInfo {
    name: string;
  }

  function toolUsesColumns(db: Database): string[] {
    return (db.query("PRAGMA table_info(tool_uses)").all() as TableColumnInfo[]).map((col) => col.name);
  }

  function hasTable(db: Database, name: string): boolean {
    return (
      (db.query("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").all(name) as unknown[]).length > 0
    );
  }

  function baseInput(overrides: Record<string, unknown> = {}) {
    return {
      toolUseId: "toolu_01",
      contentSessionId: "content-session-a",
      project: "claude-mem",
      toolName: "Read",
      toolInput: '{"file_path":"/tmp/a.ts"}',
      toolResponse: '{"ok":true}',
      cwd: "/workspace/claude-mem",
      promptNumber: 3,
      ...overrides,
    } as Parameters<SessionStore["upsertToolUse"]>[0];
  }

  describe("SessionStore tool_uses (v51)", () => {
    let store: SessionStore | undefined;

    afterEach(() => {
      store?.close();
      store = undefined;
    });

    describe("migration", () => {
      it("creates tool_uses on a fresh database with the frozen column set", () => {
        const db = new Database(":memory:");
        store = new SessionStore(db);

        expect(hasTable(db, "tool_uses")).toBe(true);

        const columns = toolUsesColumns(db);
        for (const expected of [
          "id",
          "tool_use_id",
          "content_session_id",
          "memory_session_id",
          "session_db_id",
          "project",
          "platform_source",
          "tool_name",
          "tool_input",
          "tool_response",
          "cwd",
          "prompt_number",
          "agent_type",
          "agent_id",
          "observation_id",
          "or_generation_id",
          "or_session_id",
          "content_hash",
          "created_at",
          "created_at_epoch",
        ]) {
          expect(columns).toContain(expected);
        }
      });

      it("carries the Receipt-frozen OR join columns and no cost column", () => {
        const db = new Database(":memory:");
        store = new SessionStore(db);

        const columns = toolUsesColumns(db);
        expect(columns).toContain("or_generation_id");
        expect(columns).toContain("or_session_id");
        // Receipt freeze 2026-09-06: dollars live on OR stamps / the spend log.
        expect(columns).not.toContain("cost_usd");
        expect(columns.some((c) => c.includes("cost"))).toBe(false);
        expect(columns.some((c) => c.includes("micros"))).toBe(false);
      });
    });

    describe("upsertToolUse", () => {
      it("inserts a row and returns its id", () => {
        store = new SessionStore(new Database(":memory:"));
        const id = store.upsertToolUse(baseInput());

        expect(id).toBeGreaterThan(0);

        const [row] = store.queryToolUses({
          contentSessionId: "content-session-a",
        });
        expect(row.tool_name).toBe("Read");
        expect(row.tool_input).toBe('{"file_path":"/tmp/a.ts"}');
        expect(row.tool_response).toBe('{"ok":true}');
        expect(row.project).toBe("claude-mem");
        expect(row.platform_source).toBe("claude");
        expect(row.content_hash).toBeTruthy();
        expect(row.observation_id).toBeNull();
      });

      it("is idempotent on replay of the same (content_session_id, tool_use_id)", () => {
        store = new SessionStore(new Database(":memory:"));
        const first = store.upsertToolUse(baseInput());
        const second = store.upsertToolUse(baseInput());

        expect(second).toBe(first);
        expect(store.queryToolUses({ contentSessionId: "content-session-a" })).toHaveLength(1);
      });

      it("lets a replay fill in a tool_response the first write lacked", () => {
        store = new SessionStore(new Database(":memory:"));
        store.upsertToolUse(baseInput({ toolResponse: null }));
        store.upsertToolUse(baseInput({ toolResponse: '{"ok":true}' }));

        const [row] = store.queryToolUses({
          contentSessionId: "content-session-a",
        });
        expect(row.tool_response).toBe('{"ok":true}');
      });

      it("treats the same tool_use_id in a different session as a distinct row", () => {
        store = new SessionStore(new Database(":memory:"));
        store.upsertToolUse(baseInput());
        store.upsertToolUse(baseInput({ contentSessionId: "content-session-b" }));

        expect(store.queryToolUses({})).toHaveLength(2);
      });

      it("skips a tool event with no tool_use_id rather than inserting a duplicate-prone row", () => {
        store = new SessionStore(new Database(":memory:"));
        expect(store.upsertToolUse(baseInput({ toolUseId: "" }))).toBeNull();
        expect(store.queryToolUses({})).toHaveLength(0);
      });

      it("stores the OR join keys when a stamper supplies them", () => {
        store = new SessionStore(new Database(":memory:"));
        store.upsertToolUse(
          baseInput({
            orGenerationId: "gen-abc123",
            orSessionId: "job:content-session-a",
          }),
        );

        const [row] = store.queryToolUses({});
        expect(row.or_generation_id).toBe("gen-abc123");
        expect(row.or_session_id).toBe("job:content-session-a");
      });

      it("truncates an oversized payload at the soft cap with a marker", () => {
        store = new SessionStore(new Database(":memory:"));
        const huge = "x".repeat(MAX_TOOL_PAYLOAD_BYTES + 5000);
        store.upsertToolUse(baseInput({ toolResponse: huge }));

        const [row] = store.queryToolUses({});
        expect(row.tool_response!.length).toBeLessThan(huge.length);
        expect(row.tool_response).toContain("[truncated:");
      });

      it("never splits a multi-byte character when truncating", () => {
        const value = "€".repeat(MAX_TOOL_PAYLOAD_BYTES); // 3 bytes each
        const truncated = truncatePayload(value);
        expect(truncated).toContain("[truncated:");
        expect(truncated.includes("�")).toBe(false);
      });
    });

    describe("linkToolUsesToObservation", () => {
      it("links the named tool uses and backfills memory_session_id", () => {
        store = new SessionStore(new Database(":memory:"));
        store.upsertToolUse(baseInput({ toolUseId: "toolu_01" }));
        store.upsertToolUse(baseInput({ toolUseId: "toolu_02" }));

        const updated = store.linkToolUsesToObservation({
          contentSessionId: "content-session-a",
          toolUseIds: ["toolu_01", "toolu_02"],
          observationId: 4242,
          memorySessionId: "memory-session-a",
        });

        expect(updated).toBe(2);
        for (const row of store.queryToolUses({})) {
          expect(row.observation_id).toBe(4242);
          expect(row.memory_session_id).toBe("memory-session-a");
        }
      });

      it("ignores an empty id list", () => {
        store = new SessionStore(new Database(":memory:"));
        expect(
          store.linkToolUsesToObservation({
            contentSessionId: "content-session-a",
            toolUseIds: [],
            observationId: 1,
          }),
        ).toBe(0);
      });
    });

    describe("getToolUsesByIds", () => {
      it("fetches by numeric row id", () => {
        store = new SessionStore(new Database(":memory:"));
        const id = store.upsertToolUse(baseInput())!;

        const rows = store.getToolUsesByIds([id]);
        expect(rows).toHaveLength(1);
        expect(rows[0].tool_use_id).toBe("toolu_01");
      });

      it("fetches by opaque tool_use_id string", () => {
        store = new SessionStore(new Database(":memory:"));
        store.upsertToolUse(baseInput());

        const rows = store.getToolUsesByIds(["toolu_01"]);
        expect(rows).toHaveLength(1);
      });

      it("applies a project filter", () => {
        store = new SessionStore(new Database(":memory:"));
        const id = store.upsertToolUse(baseInput())!;

        expect(store.getToolUsesByIds([id], { project: "claude-mem" })).toHaveLength(1);
        expect(store.getToolUsesByIds([id], { project: "other-project" })).toHaveLength(0);
      });

      // `tool_use_id` is only unique per (content_session_id, tool_use_id), so the
      // same opaque id may appear under many sessions. The id array cap alone does
      // not bound the row count: one accepted id must still fetch a bounded slice.
      it("bounds the row count when limit is omitted, even if one id spans many sessions", () => {
        store = new SessionStore(new Database(":memory:"));
        const spanned = TOOL_USES_BATCH_DEFAULT_ROWS + 50;
        for (let i = 0; i < spanned; i++) {
          store.upsertToolUse(baseInput({ contentSessionId: `session-${i}` }));
        }
        expect(store.queryToolUses({ limit: 500 })).toHaveLength(spanned);

        const rows = store.getToolUsesByIds(["toolu_01"]);
        expect(rows).toHaveLength(TOOL_USES_BATCH_DEFAULT_ROWS);
        expect(rows.length).toBeLessThan(spanned);
      });

      it("still honours an explicit limit over the omitted-limit default", () => {
        store = new SessionStore(new Database(":memory:"));
        for (let i = 0; i < TOOL_USES_BATCH_DEFAULT_ROWS + 50; i++) {
          store.upsertToolUse(baseInput({ contentSessionId: `session-${i}` }));
        }

        expect(store.getToolUsesByIds(["toolu_01"], { limit: 3 })).toHaveLength(3);
        expect(store.getToolUsesByIds(["toolu_01"], { limit: 150 })).toHaveLength(150);
      });

      it("returns [] for an empty or unusable id list", () => {
        store = new SessionStore(new Database(":memory:"));
        expect(store.getToolUsesByIds([])).toEqual([]);
        expect(store.getToolUsesByIds(["   "])).toEqual([]);
      });
    });

    describe("queryToolUses / countToolUses", () => {
      it("filters by tool_name and orders newest first", () => {
        store = new SessionStore(new Database(":memory:"));
        store.upsertToolUse(baseInput({ toolUseId: "a", toolName: "Read", createdAtEpoch: 1000 }));
        store.upsertToolUse(baseInput({ toolUseId: "b", toolName: "Edit", createdAtEpoch: 2000 }));
        store.upsertToolUse(baseInput({ toolUseId: "c", toolName: "Read", createdAtEpoch: 3000 }));

        const reads = store.queryToolUses({ toolName: "Read" });
        expect(reads.map((r) => r.tool_use_id)).toEqual(["c", "a"]);
      });

      it("counts DISTINCT tool_use_id per tool for Receipt tallies", () => {
        store = new SessionStore(new Database(":memory:"));
        store.upsertToolUse(baseInput({ toolUseId: "a", toolName: "Read" }));
        store.upsertToolUse(baseInput({ toolUseId: "a", toolName: "Read" })); // replay
        store.upsertToolUse(baseInput({ toolUseId: "b", toolName: "Read" }));
        store.upsertToolUse(baseInput({ toolUseId: "c", toolName: "Edit" }));

        expect(store.countToolUses({ contentSessionId: "content-session-a" })).toEqual([
          { tool_name: "Read", uses: 2 },
          { tool_name: "Edit", uses: 1 },
        ]);
      });
    });
  });
});

describe("session-store-transactions.test.ts", () => {
  function obs(overrides: Partial<Parameters<SessionStore["storeObservations"]>[2][number]> = {}) {
    return {
      type: "discovery",
      title: "Test Observation",
      subtitle: "Test Subtitle",
      facts: ["fact1"],
      narrative: "Test narrative content",
      concepts: ["concept1"],
      files_read: [],
      files_modified: [],
      ...overrides,
    };
  }

  function summary(overrides: Partial<NonNullable<Parameters<SessionStore["storeObservations"]>[3]>> = {}) {
    return {
      request: "req",
      investigated: "inv",
      learned: "learn",
      completed: "done",
      next_steps: "next",
      notes: "notes" as string | null,
      ...overrides,
    };
  }

  describe("SessionStore.storeObservations", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    // observations/session_summaries reference sdk_sessions(memory_session_id) via enforced FK.
    function session(memorySessionId: string): string {
      const id = store.createSDKSession(`content-${memorySessionId}`, "project", "prompt");
      store.updateMemorySessionId(id, memorySessionId);
      return memorySessionId;
    }

    it("stores N observations atomically with null summaryId when no summary", () => {
      const inputs = [
        obs({ title: "A", narrative: "a" }),
        obs({ title: "B", narrative: "b" }),
        obs({ title: "C", narrative: "c" }),
      ];

      const result = store.storeObservations(session("mem-tx"), "project", inputs, null, undefined, 0, 1700000000000);

      expect(result.observationIds.length).toBe(3);
      expect(result.summaryId).toBeNull();
      expect(result.createdAtEpoch).toBe(1700000000000);
    });

    it("shares one timestamp across the whole batch", () => {
      const inputs = [obs({ title: "A", narrative: "a" }), obs({ title: "B", narrative: "b" })];
      store.storeObservations(session("mem-ts"), "project", inputs, null, undefined, 0, 1700000000000);

      const epochs = store.db.prepare("SELECT DISTINCT created_at_epoch FROM observations").all() as Array<{
        created_at_epoch: number;
      }>;
      expect(epochs.length).toBe(1);
      expect(epochs[0].created_at_epoch).toBe(1700000000000);
    });

    it("stores observations + summary together with a retrievable summary", () => {
      const result = store.storeObservations(
        session("mem-with-summary"),
        "project",
        [obs({ title: "A", narrative: "a" })],
        summary({ request: "do the thing" }),
      );

      expect(result.summaryId).not.toBeNull();
      expect(store.getSummaryForSession("mem-with-summary")?.request).toBe("do the thing");
    });

    it("handles an empty observations array", () => {
      const result = store.storeObservations(session("mem-empty"), "project", [], null);
      expect(result.observationIds.length).toBe(0);
      expect(result.summaryId).toBeNull();
    });

    it("handles summary-only (no observations)", () => {
      const result = store.storeObservations(session("mem-summary-only"), "project", [], summary());
      expect(result.observationIds.length).toBe(0);
      expect(result.summaryId).not.toBeNull();
    });

    it("commits tool-use identity with a summary-only or empty result", () => {
      const summarySession = session("mem-summary-terminal");
      const emptySession = session("mem-empty-terminal");
      const identity = (contentSessionId: string, toolUseId: string) => ({
        platformSource: "claude",
        contentSessionId,
        toolUseIds: [toolUseId],
      });
      store.storeObservations(summarySession, "project", [], summary(), undefined, 0, undefined, undefined, {
        committedToolUses: identity("content-mem-summary-terminal", "toolu_summary"),
      });
      store.storeObservations(emptySession, "project", [], null, undefined, 0, undefined, undefined, {
        committedToolUses: identity("content-mem-empty-terminal", "toolu_empty"),
      });
      expect(store.hasCommittedToolUse("claude", "content-mem-summary-terminal", "toolu_summary")).toBe(true);
      expect(store.hasCommittedToolUse("claude", "content-mem-empty-terminal", "toolu_empty")).toBe(true);
      expect(store.hasCommittedToolUse("codex", "content-mem-empty-terminal", "toolu_empty")).toBe(false);
    });

    it("rolls back observations when a terminal marker cannot be written", () => {
      const memorySessionId = session("mem-marker-rollback");
      store.db.run(`
      CREATE TRIGGER reject_terminal_marker BEFORE INSERT ON committed_observation_tool_uses
      BEGIN SELECT RAISE(ABORT, 'marker write failed'); END
    `);
      expect(() =>
        store.storeObservations(memorySessionId, "project", [obs()], null, undefined, 0, undefined, undefined, {
          committedToolUses: {
            platformSource: "claude",
            contentSessionId: "content-mem-marker-rollback",
            toolUseIds: ["toolu_rollback"],
          },
        }),
      ).toThrow("marker write failed");
      expect(
        (
          store.db
            .prepare("SELECT COUNT(*) AS n FROM observations WHERE memory_session_id = ?")
            .get(memorySessionId) as {
            n: number;
          }
        ).n,
      ).toBe(0);
      expect(store.hasCommittedToolUse("claude", "content-mem-marker-rollback", "toolu_rollback")).toBe(false);
    });

    it("recreates the terminal ledger when opening a prior schema", () => {
      const db = store.db;
      db.run("DROP TABLE committed_observation_tool_uses");
      db.run("DELETE FROM schema_versions WHERE version = 73");
      db.run("PRAGMA user_version = 72");
      store = new SessionStore(db);
      store.markCommittedToolUses({
        platformSource: "claude",
        contentSessionId: "prior-session",
        toolUseIds: ["toolu_prior"],
      });
      expect(store.hasCommittedToolUse("claude", "prior-session", "toolu_prior")).toBe(true);
      expect(db.prepare("SELECT version FROM schema_versions WHERE version = 73").get()).toEqual({ version: 73 });
    });

    it("applies promptNumber to every observation in the batch", () => {
      store.storeObservations(
        session("mem-prompt"),
        "project",
        [obs({ title: "A", narrative: "a" }), obs({ title: "B", narrative: "b" })],
        null,
        7,
      );

      const rows = store.db
        .prepare("SELECT prompt_number FROM observations WHERE memory_session_id = ?")
        .all("mem-prompt") as Array<{ prompt_number: number }>;
      expect(rows.length).toBe(2);
      expect(rows.every((r) => r.prompt_number === 7)).toBe(true);
    });

    it("updateDiscoveryTokens back-patches observations and the summary", () => {
      const result = store.storeObservations(
        session("mem-backfill"),
        "project",
        [obs({ title: "A", narrative: "a" }), obs({ title: "B", narrative: "b" })],
        summary(),
        1,
        0,
      );

      store.updateDiscoveryTokens(result.observationIds, result.summaryId, 4096);

      const obsRows = store.db
        .prepare("SELECT discovery_tokens FROM observations WHERE memory_session_id = ?")
        .all("mem-backfill") as Array<{ discovery_tokens: number }>;
      expect(obsRows.length).toBe(2);
      expect(obsRows.every((r) => r.discovery_tokens === 4096)).toBe(true);

      const summaryRow = store.db
        .prepare("SELECT discovery_tokens FROM session_summaries WHERE id = ?")
        .get(result.summaryId) as { discovery_tokens: number };
      expect(summaryRow.discovery_tokens).toBe(4096);
    });

    it("updateDiscoveryTokens is a no-op with no rows to patch", () => {
      expect(() => store.updateDiscoveryTokens([], null, 4096)).not.toThrow();
    });

    it("insertedObservationIds excludes a row deduplicated onto an earlier turn", () => {
      const mem = session("mem-dedup-insert");
      const duplicate = obs({ title: "Same", narrative: "same" });

      const first = store.storeObservations(mem, "project", [duplicate], null, 1);
      expect(first.insertedObservationIds).toEqual(first.observationIds);

      const second = store.storeObservations(mem, "project", [duplicate], null, 2);
      // The later turn returns the historical id for sync, but must report it as
      // NOT newly inserted so a result-usage backfill leaves the original untouched.
      expect(second.observationIds).toEqual(first.observationIds);
      expect(second.insertedObservationIds).toEqual([]);
    });

    it("deduplicates repeated stops for the same turn and merges summary fields (#5225)", () => {
      const mem = session("mem-dedup-summary-5225");
      const firstSummary = summary({
        request: "Fix authentication bug",
        investigated: "Investigated auth middleware and headers",
        learned: "Token was expiring prematurely",
        completed: "Patched token refresh logic",
        next_steps: "",
        notes: null,
        files_read: ["src/auth.ts"],
        files_edited: ["src/auth.ts"],
      });

      const first = store.storeObservations(mem, "project", [], firstSummary, 1, 100);
      expect(first.summaryId).not.toBeNull();
      expect(first.summaryUpdated).toBe(false);

      const firstId = first.summaryId;

      // A background task notification wakes up the agent; it stops again on prompt 1
      // with a second summary where completed/learned are empty but next_steps is added
      const secondSummary = summary({
        request: "Fix authentication bug",
        investigated: "",
        learned: "",
        completed: "",
        next_steps: "Add integration tests for token refresh",
        notes: "Verified locally",
        files_read: ["tests/auth.test.ts"],
        files_edited: [],
      });

      const second = store.storeObservations(mem, "project", [], secondSummary, 1, 50);
      expect(second.summaryId).toBe(firstId);
      expect(second.summaryUpdated).toBe(true);

      // Verify only ONE summary row exists in database for this turn
      const rows = store.db
        .prepare("SELECT * FROM session_summaries WHERE memory_session_id = ? AND prompt_number = ?")
        .all("mem-dedup-summary-5225", 1) as any[];
      expect(rows.length).toBe(1);

      const row = rows[0];
      expect(row.id).toBe(firstId);
      expect(row.request).toBe("Fix authentication bug");
      // Content did not shrink: previous values preserved for empty fields
      expect(row.investigated).toBe("Investigated auth middleware and headers");
      expect(row.learned).toBe("Token was expiring prematurely");
      expect(row.completed).toBe("Patched token refresh logic");
      // New fields were applied
      expect(row.next_steps).toBe("Add integration tests for token refresh");
      expect(row.notes).toBe("Verified locally");
      // Files were merged
      expect(JSON.parse(row.files_read)).toEqual(["src/auth.ts", "tests/auth.test.ts"]);
      expect(JSON.parse(row.files_edited)).toEqual(["src/auth.ts"]);
      // Tokens kept maximum
      expect(row.discovery_tokens).toBe(100);

      // Prompt 2 creates a separate summary as expected
      const third = store.storeObservations(mem, "project", [], summary({ request: "New request" }), 2);
      expect(third.summaryId).not.toBe(firstId);
      const allSummaries = store.db
        .prepare("SELECT id, prompt_number FROM session_summaries WHERE memory_session_id = ? ORDER BY id ASC")
        .all("mem-dedup-summary-5225") as any[];
      expect(allSummaries.length).toBe(2);
      expect(allSummaries.map((s) => s.prompt_number)).toEqual([1, 2]);
    });

    it("does not overwrite remote-owned replica summaries when storing local turn (#5228)", () => {
      const mem = session("mem-remote-check");
      // Simulate a replica summary synced from a remote device
      store.db
        .prepare(
          `
      INSERT INTO session_summaries
        (memory_session_id, project, request, prompt_number, origin_device_id, origin_local_id, created_at, created_at_epoch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
        )
        .run(
          "mem-remote-check",
          "project",
          "Remote summary from device B",
          1,
          "device-B",
          "remote-id-1",
          "2026-01-01T00:00:00Z",
          1000,
        );

      const remoteRow = store.db
        .prepare("SELECT * FROM session_summaries WHERE origin_device_id = ?")
        .get("device-B") as any;
      expect(remoteRow).toBeDefined();

      // Local turn executes on the same session and prompt number
      const localResult = store.storeObservations(
        mem,
        "project",
        [],
        summary({ request: "Local summary from this machine" }),
        1,
      );

      // It must NOT update the remote replica row in place; it must insert a native row
      expect(localResult.summaryUpdated).toBe(false);
      expect(localResult.summaryId).not.toBe(remoteRow.id);

      // Verify remote replica row is completely preserved
      const preservedRemote = store.db.prepare("SELECT * FROM session_summaries WHERE id = ?").get(remoteRow.id) as any;
      expect(preservedRemote.request).toBe("Remote summary from device B");
      expect(preservedRemote.origin_device_id).toBe("device-B");

      // Verify new native row exists
      const nativeRow = store.db
        .prepare("SELECT * FROM session_summaries WHERE id = ?")
        .get(localResult.summaryId) as any;
      expect(nativeRow.request).toBe("Local summary from this machine");
      expect(nativeRow.origin_device_id).toBeNull();
    });

    it("updateDiscoveryTokens preserves the maximum and does not shrink token counts (#5228)", () => {
      const mem = session("mem-token-shrink-check");
      const res = store.storeObservations(mem, "project", [], summary({ request: "Token test" }), 1, 500);
      expect(res.summaryId).not.toBeNull();

      // Verify initial tokens
      let row = store.db
        .prepare("SELECT discovery_tokens FROM session_summaries WHERE id = ?")
        .get(res.summaryId) as any;
      expect(row.discovery_tokens).toBe(500);

      // Backfill with a smaller token count (e.g. 150) must not shrink the saved count
      store.updateDiscoveryTokens([], res.summaryId, 150);
      row = store.db.prepare("SELECT discovery_tokens FROM session_summaries WHERE id = ?").get(res.summaryId) as any;
      expect(row.discovery_tokens).toBe(500);

      // Backfill with a larger token count (e.g. 1200) should increase it
      store.updateDiscoveryTokens([], res.summaryId, 1200);
      row = store.db.prepare("SELECT discovery_tokens FROM session_summaries WHERE id = ?").get(res.summaryId) as any;
      expect(row.discovery_tokens).toBe(1200);
    });

    it("takes next_steps from the latest stop of the turn, even when empty (#5225)", () => {
      const mem = session("mem-next-steps-latest");
      // Stop 1 happens while a background task is still running
      store.storeObservations(
        mem,
        "project",
        [],
        summary({
          completed: "Started the build in the background",
          next_steps: "Wait for the background build, then check the log",
        }),
        1,
      );

      // Stop 2 after the <task-notification>: the build is done, nothing is left
      const second = store.storeObservations(
        mem,
        "project",
        [],
        summary({
          completed: "Build passed; read the log",
          next_steps: "",
        }),
        1,
      );
      expect(second.summaryUpdated).toBe(true);

      const row = store.db
        .prepare("SELECT completed, next_steps FROM session_summaries WHERE id = ?")
        .get(second.summaryId) as any;
      expect(row.completed).toBe("Build passed; read the log");
      expect(row.next_steps).toBe("");
    });

    it("updates the newest row when the turn already holds duplicates from before the fix (#5225)", () => {
      const mem = session("mem-existing-duplicates");
      const first = store.storeObservations(mem, "project", [], summary({ completed: "oldest" }), 1);
      store.db
        .prepare(
          `INSERT INTO session_summaries (memory_session_id, project, request, completed, prompt_number, created_at, created_at_epoch)
       VALUES (?, 'project', 'request', 'newest', 1, '2026-01-01T00:00:00.000Z', 1767225600000)`,
        )
        .run(mem);
      const newest = store.db.prepare("SELECT MAX(id) AS id FROM session_summaries").get() as { id: number };
      expect(newest.id).not.toBe(first.summaryId);

      const repeat = store.storeObservations(mem, "project", [], summary({ completed: "merged" }), 1);

      expect(repeat.summaryId).toBe(newest.id);
      const oldest = store.db
        .prepare("SELECT completed FROM session_summaries WHERE id = ?")
        .get(first.summaryId) as any;
      expect(oldest.completed).toBe("oldest");
    });

    it("keeps a stored file list that is not JSON instead of dropping it on a repeated stop (#5225)", () => {
      const mem = session("mem-bad-file-list");
      const first = store.storeObservations(mem, "project", [], summary({ files_read: ["a.ts"] }), 1);
      store.db
        .prepare("UPDATE session_summaries SET files_read = ? WHERE id = ?")
        .run("legacy/path.ts", first.summaryId);

      store.storeObservations(mem, "project", [], summary({ files_read: ["b.ts"] }), 1);

      const row = store.db.prepare("SELECT files_read FROM session_summaries WHERE id = ?").get(first.summaryId) as any;
      expect(JSON.parse(row.files_read)).toEqual(["legacy/path.ts", "b.ts"]);
    });

    it("prepares a turn's statements once, not on every stored turn", () => {
      const mem = session("mem-cached-statements");
      let toolUse = 0;
      const turn = (promptNumber: number, observations: ReturnType<typeof obs>[]) => {
        const stored = store.storeObservations(
          mem,
          "project",
          observations,
          summary(),
          promptNumber,
          0,
          undefined,
          undefined,
          {
            committedToolUses: {
              platformSource: "claude",
              contentSessionId: "content-mem-cached-statements",
              toolUseIds: [`toolu_${++toolUse}`],
            },
          },
        );
        store.updateDiscoveryTokens(stored.observationIds, stored.summaryId, 100 + toolUse);
        return stored;
      };
      // One prompt's two stops reach every cached statement of the turn: the first inserts the observations and the
      // summary; the repeat updates the summary, re-finds the exact observation (lookupExistingStmt), takes the old
      // NUL-tuple hash lookup (`previous`) and merges a same-title variant into it (Tier-0 occurrence_count).
      const stops = (promptNumber: number, title: string) => {
        turn(promptNumber, [
          obs({ title, narrative: title, files_read: ["a.ts"] }),
          obs({ title: `${title} tuple`, narrative: "a\x00b" }),
        ]);
        turn(promptNumber, [
          obs({ title, narrative: title, files_read: ["a.ts"] }),
          obs({ title: `${title} tuple`, narrative: "a\x00b" }),
          obs({ title, narrative: `${title} again` }),
        ]);
      };
      // The statements the cache owns. reinforceObservation (reinforcement_dates) and findTier0Canonical
      // (title_norm_key) live in other modules and are left out on purpose.
      const cachedTurnSql = [
        /INSERT OR IGNORE INTO committed_observation_tool_uses/,
        /INSERT OR IGNORE INTO observation_files/,
        /FROM sdk_sessions WHERE memory_session_id/,
        /INSERT INTO observations/,
        /FROM observations WHERE memory_session_id = \? AND content_hash = \?/,
        /FROM observations\s+WHERE memory_session_id = \? AND content_hash IN/,
        /UPDATE observations SET occurrence_count/,
        /FROM session_summaries/,
        /UPDATE session_summaries SET\s+request/,
        /INSERT INTO session_summaries/,
        /UPDATE observations SET discovery_tokens/,
        /UPDATE session_summaries SET discovery_tokens/,
      ];
      const preparedTurnSql = (spy: ReturnType<typeof spyOn>) =>
        spy.mock.calls.map(([sql]) => String(sql)).filter((sql) => cachedTurnSql.some((pattern) => pattern.test(sql)));

      // Tier-0 merges run only with dedup on.
      const savedDedup = process.env.CLAUDE_MEM_DEDUP_ENABLED;
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      const firstSpy = spyOn(store.db, "prepare");
      try {
        stops(1, "First");
        // Every listed statement is reached, so the check below covers each of them.
        const firstSql = preparedTurnSql(firstSpy);
        expect(cachedTurnSql.filter((pattern) => !firstSql.some((sql) => pattern.test(sql))).map(String)).toEqual([]);
      } finally {
        firstSpy.mockRestore();
      }

      const prepareSpy = spyOn(store.db, "prepare");
      try {
        stops(2, "Second");
        expect(preparedTurnSql(prepareSpy)).toEqual([]);
      } finally {
        prepareSpy.mockRestore();
        if (savedDedup === undefined) delete process.env.CLAUDE_MEM_DEDUP_ENABLED;
        else process.env.CLAUDE_MEM_DEDUP_ENABLED = savedDedup;
      }
      expect(store.hasCommittedToolUse("claude", "content-mem-cached-statements", `toolu_${toolUse}`)).toBe(true);
      const merged = store.db
        .prepare(
          "SELECT occurrence_count FROM observations WHERE memory_session_id = ? AND title = 'Second' ORDER BY id LIMIT 1",
        )
        .get(mem) as { occurrence_count: number };
      expect(merged.occurrence_count).toBe(2);
    });
  });
});

describe("session-store-work-state.test.ts", () => {
  describe("SessionStore work state (v61)", () => {
    let store: SessionStore | null = null;

    afterEach(() => {
      store?.close();
      store = null;
    });

    it("returns entries oldest first with their fields as written, including null", () => {
      store = new SessionStore(":memory:");
      store.appendWorkStateEntry({
        project: "acme",
        listName: "release",
        fields: { version: "13.25.2", blocked_on: "npm token" },
        createdAtEpoch: 1_000,
      });
      store.appendWorkStateEntry({
        project: "acme",
        listName: "release",
        fields: { blocked_on: null, attempt: 2, shipped: false },
        createdAtEpoch: 2_000,
      });

      const entries = store.getWorkStateEntries(["acme"]);

      expect(entries.map((entry) => entry.fields)).toEqual([
        { version: "13.25.2", blocked_on: "npm token" },
        { blocked_on: null, attempt: 2, shipped: false },
      ]);
      expect(entries.map((entry) => entry.created_at_epoch)).toEqual([1_000, 2_000]);
      expect(entries.every((entry) => entry.list_name === "release" && entry.project === "acme")).toBe(true);
    });

    it("reads every requested project key, case-insensitively, and leaves other projects out", () => {
      store = new SessionStore(":memory:");
      store.appendWorkStateEntry({
        project: "acme",
        listName: "release",
        fields: { version: "1.0" },
      });
      store.appendWorkStateEntry({
        project: "acme/feature-tree",
        listName: "todo",
        fields: { task: "tests" },
      });
      store.appendWorkStateEntry({
        project: "other",
        listName: "todo",
        fields: { task: "unrelated" },
      });

      const entries = store.getWorkStateEntries(["ACME", "acme/feature-tree"]);

      expect(entries.map((entry) => entry.project)).toEqual(["acme", "acme/feature-tree"]);
      expect(store.getWorkStateEntries([])).toEqual([]);
    });

    it("narrows to one list when named", () => {
      store = new SessionStore(":memory:");
      store.appendWorkStateEntry({
        project: "acme",
        listName: "release",
        fields: { version: "1.0" },
      });
      store.appendWorkStateEntry({
        project: "acme",
        listName: "todo",
        fields: { task: "tests" },
      });

      expect(store.getWorkStateEntries(["acme"], "todo").map((entry) => entry.list_name)).toEqual(["todo"]);
    });
  });
});

describe("session-summary-files.test.ts", () => {
  describe("session_summaries files_read / files_edited (#3517)", () => {
    let store: SessionStore;

    beforeEach(() => {
      store = new SessionStore(":memory:");
    });

    afterEach(() => {
      store.close();
    });

    it("attachObservationFilesToSummary keeps claimed file evidence for summary-only responses", () => {
      const summary = attachObservationFilesToSummary(
        {
          request: "r",
          investigated: "i",
          learned: "l",
          completed: "c",
          next_steps: "n",
          notes: null,
          files_read: [],
          files_edited: [],
        },
        [
          {
            files_read: ["src/verified.ts"],
            files_modified: ["src/verified-edit.ts"],
          },
        ],
      );

      expect(summary?.files_read).toEqual(["src/verified.ts"]);
      expect(summary?.files_edited).toEqual(["src/verified-edit.ts"]);
    });

    it("storeObservations writes rolled-up files_read and files_edited", () => {
      const sessionDbId = store.createSDKSession("content-3517", "proj-3517", "prompt");
      store.ensureMemorySessionIdRegistered(sessionDbId, "mem-3517");

      const result = store.storeObservations(
        "mem-3517",
        "proj-3517",
        [
          {
            type: "discovery",
            title: "Read auth",
            subtitle: null,
            facts: [],
            narrative: "read auth",
            concepts: [],
            files_read: ["src/auth.ts"],
            files_modified: [],
          },
          {
            type: "change",
            title: "Edit auth",
            subtitle: null,
            facts: [],
            narrative: "edit auth",
            concepts: [],
            files_read: ["src/auth.ts"],
            files_modified: ["src/auth.ts", "src/login.ts"],
          },
        ],
        {
          request: "fix login",
          investigated: "auth flow",
          learned: "token refresh",
          completed: "patched",
          next_steps: "ship",
          notes: null,
        },
        1,
        10,
      );

      expect(result.summaryId).not.toBeNull();
      const row = store.db
        .prepare("SELECT files_read, files_edited FROM session_summaries WHERE id = ?")
        .get(result.summaryId!) as { files_read: string; files_edited: string };

      expect(JSON.parse(row.files_read)).toEqual(["src/auth.ts"]);
      expect(JSON.parse(row.files_edited)).toEqual(["src/auth.ts", "src/login.ts"]);
    });

    it("storeSummary writes empty JSON arrays instead of NULL", () => {
      const sessionDbId = store.createSDKSession("content-3517b", "proj-3517b", "prompt");
      store.ensureMemorySessionIdRegistered(sessionDbId, "mem-3517b");

      const { id } = store.storeSummary("mem-3517b", "proj-3517b", {
        request: "r",
        investigated: "i",
        learned: "l",
        completed: "c",
        next_steps: "n",
        notes: null,
      });

      const row = store.db.prepare("SELECT files_read, files_edited FROM session_summaries WHERE id = ?").get(id) as {
        files_read: string;
        files_edited: string;
      };

      expect(row.files_read).toBe("[]");
      expect(row.files_edited).toBe("[]");
    });
  });
});

describe("sqlite-open-failure-cleanup.test.ts", () => {
  function fixture(run: (dbPath: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), "sqlite-open-cleanup-"));
    const dbPath = join(dir, "database.db");
    const seed = new Database(dbPath);
    seed.run("CREATE TABLE original (value TEXT)");
    seed.close();
    try {
      run(dbPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Observe real handles and statements without changing any SQLite result. */

  function observeHandles(dbPath: string) {
    const handles = new Set<Database>();
    const statements: Statement[] = [];
    const run = Database.prototype.run;
    const prepare = Database.prototype.prepare;
    const runSpy = spyOn(Database.prototype, "run").mockImplementation(function (this: Database, ...args: any[]) {
      if (this.filename === dbPath) handles.add(this);
      return (run as Function).apply(this, args);
    } as any);
    const prepareSpy = spyOn(Database.prototype, "prepare").mockImplementation(function (
      this: Database,
      ...args: any[]
    ) {
      const statement = (prepare as Function).apply(this, args);
      if (this.filename === dbPath) {
        handles.add(this);
        statements.push(statement);
      }
      return statement;
    } as any);
    return {
      handles,
      statements,
      cleanup() {
        prepareSpy.mockRestore();
        runSpy.mockRestore();
        for (const handle of handles) {
          try {
            handle.close(true);
          } catch {}
        }
      },
    };
  }

  describe("owned SQLite connection initialization", () => {
    it("closes a read-only handle when enabling WAL fails", () =>
      fixture((dbPath) => {
        const observed = observeHandles(dbPath);
        try {
          expect(() => openConfiguredSqliteDatabase(dbPath, { readonly: true })).toThrow(/readonly|read-only/i);
          expect(observed.handles.size).toBe(1);
          const [handle] = observed.handles;
          expect(() => handle.prepare("SELECT 1").get()).toThrow();
        } finally {
          observed.cleanup();
        }
        const probe = new Database(dbPath);
        try {
          expect(probe.query("PRAGMA journal_mode").get()).toEqual({
            journal_mode: "delete",
          });
        } finally {
          probe.close();
        }
      }));

    it("releases the refused newer-schema handle and every statement created during its guard", () =>
      fixture((dbPath) => {
        const newer = new Database(dbPath);
        newer.run(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION + 1}`);
        newer.close();
        const observed = observeHandles(dbPath);
        try {
          let failure: unknown;
          try {
            openGuardedSqliteDatabase(dbPath);
          } catch (error) {
            failure = error;
          }
          expect(failure instanceof SchemaNewerThanBinaryError).toBe(true);
          expect(observed.handles.size).toBe(1);
          expect(observed.statements.length).toBeGreaterThan(0);
          for (const statement of observed.statements) expect(() => statement.get()).toThrow();
          const [handle] = observed.handles;
          expect(() => handle.prepare("SELECT 1")).toThrow();
        } finally {
          observed.cleanup();
        }
      }));

    it("keeps the initialization failure when closing also throws", () =>
      fixture((dbPath) => {
        const newer = new Database(dbPath);
        newer.run(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION + 1}`);
        newer.close();
        const observed = observeHandles(dbPath);
        const close = Database.prototype.close;
        let closes = 0;
        const closeSpy = spyOn(Database.prototype, "close").mockImplementation(function (
          this: Database,
          strict?: boolean,
        ) {
          close.call(this, strict);
          closes++;
          throw new Error("secondary cleanup failure");
        });
        try {
          let failure: unknown;
          try {
            openGuardedSqliteDatabase(dbPath);
          } catch (error) {
            failure = error;
          }
          expect(closes).toBe(1);
          expect(failure instanceof SchemaNewerThanBinaryError).toBe(true);
        } finally {
          closeSpy.mockRestore();
          observed.cleanup();
        }
      }));

    it("finalizes each owned statement before attempting strict close", () =>
      fixture((dbPath) => {
        // Bun versions predating automatic statement finalization in close(true)
        // reject strict close with SQLITE_BUSY if even one prepared query remains.
        // Observe the statements before invoking close, independently of the
        // installed runtime's automatic cleanup behavior.
        for (const newerSchema of [false, true]) {
          const seed = new Database(dbPath);
          seed.run(`PRAGMA user_version = ${newerSchema ? LATEST_SCHEMA_VERSION + 1 : 0}`);
          seed.close();
          const observed = observeHandles(dbPath);
          const close = Database.prototype.close;
          let closes = 0;
          let liveStatementsAtClose = 0;
          const closeSpy = spyOn(Database.prototype, "close").mockImplementation(function (
            this: Database,
            strict?: boolean,
          ) {
            closes++;
            for (const statement of observed.statements) {
              try {
                statement.get();
                liveStatementsAtClose++;
              } catch {}
            }
            return close.call(this, strict);
          });
          try {
            expect(() =>
              newerSchema
                ? openGuardedSqliteDatabase(dbPath)
                : openConfiguredSqliteDatabase(dbPath, { readonly: true }),
            ).toThrow();
            expect(observed.statements.length).toBeGreaterThan(0);
            expect(closes).toBe(1);
            expect(liveStatementsAtClose).toBe(0);
          } finally {
            closeSpy.mockRestore();
            observed.cleanup();
          }
        }
      }));

    it("returns a live configured connection on success for its caller to own", () =>
      fixture((dbPath) => {
        for (const open of [openConfiguredSqliteDatabase, openGuardedSqliteDatabase]) {
          const db = open(dbPath);
          try {
            db.run("INSERT INTO original VALUES ('retained')");
            expect(db.query("PRAGMA journal_mode").get()).toEqual({
              journal_mode: "wal",
            });
          } finally {
            db.close();
          }
        }
      }));
  });
});

describe("tool-link-owner.test.ts", () => {
  it("does not change the first observation memory owner when a later batch reclaims a tool", () => {
    const s = new SessionStore(":memory:");
    try {
      s.upsertToolUse({
        toolUseId: "tool",
        contentSessionId: "content",
        toolName: "Read",
        project: "app",
      });
      expect(
        s.linkToolUsesToObservation({
          contentSessionId: "content",
          toolUseIds: ["tool"],
          observationId: 1,
          memorySessionId: "owner1",
        }),
      ).toBe(1);
      expect(
        s.linkToolUsesToObservation({
          contentSessionId: "content",
          toolUseIds: ["tool"],
          observationId: 2,
          memorySessionId: "owner2",
        }),
      ).toBe(0);
      expect(s.queryToolUses()[0]).toMatchObject({
        observation_id: 1,
        memory_session_id: "owner1",
      });
    } finally {
      s.close();
    }
  });

  it("allows the same owner to backfill a previously unknown memory session", () => {
    const s = new SessionStore(":memory:");
    try {
      s.upsertToolUse({
        toolUseId: "tool",
        contentSessionId: "content",
        toolName: "Read",
        project: "app",
      });
      s.linkToolUsesToObservation({
        contentSessionId: "content",
        toolUseIds: ["tool"],
        observationId: 1,
      });
      s.linkToolUsesToObservation({
        contentSessionId: "content",
        toolUseIds: ["tool"],
        observationId: 2,
        memorySessionId: "wrong",
      });
      expect(s.queryToolUses()[0].memory_session_id).toBeNull();
      s.linkToolUsesToObservation({
        contentSessionId: "content",
        toolUseIds: ["tool"],
        observationId: 1,
        memorySessionId: "correct",
      });
      expect(s.queryToolUses()[0]).toMatchObject({
        observation_id: 1,
        memory_session_id: "correct",
      });
    } finally {
      s.close();
    }
  });

  it("lets the first authoritative observation replace an inferred session", () => {
    const store = new SessionStore(":memory:");
    try {
      store.upsertToolUse({
        toolUseId: "tool",
        contentSessionId: "content",
        toolName: "Read",
        project: "app",
        memorySessionId: "inferred",
      });
      store.linkToolUsesToObservation({
        contentSessionId: "content",
        toolUseIds: ["tool"],
        observationId: 1,
        memorySessionId: "authoritative",
      });
      expect(store.queryToolUses()[0]).toMatchObject({
        observation_id: 1,
        memory_session_id: "authoritative",
      });
    } finally {
      store.close();
    }
  });

  it("keeps a linked owner when a replay refreshes the raw tool payload", () => {
    const store = new SessionStore(":memory:");
    try {
      store.upsertToolUse({
        toolUseId: "tool",
        contentSessionId: "content",
        toolName: "Read",
        project: "app",
        memorySessionId: "inferred",
        toolInput: "first",
      });
      store.linkToolUsesToObservation({
        contentSessionId: "content",
        toolUseIds: ["tool"],
        observationId: 1,
        memorySessionId: "authoritative",
      });
      store.upsertToolUse({
        toolUseId: "tool",
        contentSessionId: "content",
        toolName: "Read",
        project: "app",
        memorySessionId: "other",
        toolResponse: "replayed result",
      });
      store.linkToolUsesToObservation({
        contentSessionId: "content",
        toolUseIds: ["tool"],
        observationId: 2,
        memorySessionId: "other",
      });
      expect(store.queryToolUses({ memorySessionId: "authoritative" })[0]).toMatchObject({
        observation_id: 1,
        memory_session_id: "authoritative",
        tool_response: "replayed result",
      });
      expect(store.queryToolUses({ memorySessionId: "other" })).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe("tool-use-identity-rekey.test.ts", () => {
  it("keeps a linked tool use discoverable under its observation memory identity after a session rekey", () => {
    const store = new SessionStore(":memory:");
    try {
      const sid = store.createSDKSession("rekey-content", "rekey-project", "Read the file");
      store.updateMemorySessionId(sid, "first-memory");
      const toolId = store.upsertToolUse({
        toolUseId: "read-file",
        contentSessionId: "rekey-content",
        sessionDbId: sid,
        memorySessionId: "first-memory",
        project: "rekey-project",
        toolName: "Read",
        toolInput: '{"file_path":"src/file.ts"}',
        toolResponse: "File contents",
      });
      const otherSid = store.createSDKSession("other-content", "rekey-project", "Other session");
      store.updateMemorySessionId(otherSid, "other-memory");
      const otherToolId = store.upsertToolUse({
        toolUseId: "read-file",
        contentSessionId: "other-content",
        sessionDbId: otherSid,
        memorySessionId: "other-memory",
        project: "rekey-project",
        toolName: "Read",
      });
      const observation = store.storeObservation(
        "first-memory",
        "rekey-project",
        {
          type: "discovery",
          title: "Read file contents",
          subtitle: null,
          narrative: "Read the file",
          facts: [],
          concepts: [],
          files_read: ["src/file.ts"],
          files_modified: [],
        },
        1,
      );
      store.linkToolUsesToObservation({
        contentSessionId: "rekey-content",
        toolUseIds: ["read-file"],
        observationId: observation.id,
        memorySessionId: "first-memory",
      });
      expect(store.queryToolUses({ memorySessionId: "first-memory" }).map((row) => row.id)).toEqual([toolId!]);
      store.updateMemorySessionId(sid, "new-provider-memory");
      expect(store.getObservationById(observation.id)?.memory_session_id).toBe("new-provider-memory");
      expect(store.queryToolUses({ memorySessionId: "new-provider-memory" }).map((row) => row.id)).toEqual([toolId!]);
      expect(store.queryToolUses({ memorySessionId: "first-memory" })).toEqual([]);
      expect(store.queryToolUses({ memorySessionId: "other-memory" }).map((row) => row.id)).toEqual([otherToolId!]);
    } finally {
      store.close();
    }
  });

  it("rolls back the parent and observation cascade if the receipt update fails", () => {
    const store = new SessionStore(":memory:");
    try {
      const sid = store.createSDKSession("rollback-content", "rekey-project", "Read the file");
      store.updateMemorySessionId(sid, "first-memory");
      store.upsertToolUse({
        toolUseId: "read-file",
        contentSessionId: "rollback-content",
        sessionDbId: sid,
        memorySessionId: "first-memory",
        project: "rekey-project",
        toolName: "Read",
      });
      const observation = store.storeObservation(
        "first-memory",
        "rekey-project",
        {
          type: "discovery",
          title: "Read file",
          subtitle: null,
          narrative: null,
          facts: [],
          concepts: [],
          files_read: [],
          files_modified: [],
        },
        1,
      );
      store.db.run(`CREATE TRIGGER reject_receipt_rekey BEFORE UPDATE OF memory_session_id ON tool_uses
      BEGIN SELECT RAISE(ABORT, 'owned receipt failure'); END`);
      expect(() => store.updateMemorySessionId(sid, "new-provider-memory")).toThrow("owned receipt failure");
      expect(store.getSessionById(sid).memory_session_id).toBe("first-memory");
      expect(store.getObservationById(observation.id)?.memory_session_id).toBe("first-memory");
      expect(store.queryToolUses({ memorySessionId: "first-memory" })).toHaveLength(1);
      expect(store.queryToolUses({ memorySessionId: "new-provider-memory" })).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe("tool-use-platform-identity.test.ts", () => {
  const contentSessionId = "shared-raw-session";

  const toolUseId = "shared-raw-call";

  it("keeps overlapping host tool identities separate through native ingest, replay and raw search", async () => {
    const store = new SessionStore(":memory:");
    const queued: number[] = [];
    setIngestContext({
      dbManager: { getSessionStore: () => store } as never,
      sessionManager: {
        queueObservation: (id: number) => {
          queued.push(id);
        },
      } as never,
      eventBroadcaster: { broadcastObservationQueued: () => {} } as never,
    });
    try {
      for (const platformSource of ["claude", "codex", "claude"]) {
        const result = await ingestObservation({
          contentSessionId,
          toolUseId,
          platformSource,
          toolName: "Read",
          cwd: "/workspace/raw-project",
          toolInput: { file_path: "src/config.ts" },
          toolResponse: `${platformSource} distinct evidence`,
        });
        expect(result.ok).toBe(true);
      }
      expect(queued).toHaveLength(3);
      const rows = store.queryToolUses({ contentSessionId });
      expect(rows).toHaveLength(2);
      const search = new SessionSearch(store.db, { toolUseIndexEnabled: true });
      for (const platform of ["claude", "codex"]) {
        const selected = store.getToolUsesByIds([toolUseId], {
          contentSessionId,
          platformSource: platform,
        });
        expect(selected).toHaveLength(1);
        expect(selected[0].tool_response).toContain(`${platform} distinct evidence`);
        expect(search.searchToolUses("evidence", { platformSource: platform }).toolUses.map((row) => row.id)).toEqual([
          selected[0].id,
        ]);
      }
    } finally {
      store.close();
    }
  });

  it("links an observation only to the tool receipt from its platform", () => {
    const store = new SessionStore(":memory:");
    try {
      const ids: Record<string, number> = {};
      for (const platformSource of ["claude", "codex"]) {
        ids[platformSource] = store.upsertToolUse({
          contentSessionId,
          toolUseId,
          platformSource,
          project: "raw-project",
          toolName: "Read",
          toolResponse: platformSource,
        })!;
      }
      store.linkToolUsesToObservation({
        contentSessionId,
        toolUseIds: [toolUseId],
        platformSource: "codex",
        observationId: 22,
        memorySessionId: "codex-memory",
      });
      store.linkToolUsesToObservation({
        contentSessionId,
        toolUseIds: [toolUseId],
        observationId: 11,
        memorySessionId: "claude-memory",
      });
      const rows = store.db
        .query("SELECT id, platform_source, observation_id, memory_session_id FROM tool_uses ORDER BY platform_source")
        .all();
      expect(rows).toEqual([
        {
          id: ids.claude,
          platform_source: "claude",
          observation_id: 11,
          memory_session_id: "claude-memory",
        },
        {
          id: ids.codex,
          platform_source: "codex",
          observation_id: 22,
          memory_session_id: "codex-memory",
        },
      ]);
    } finally {
      store.close();
    }
  });

  it("upgrades the legacy backup table without losing row IDs, receipt metadata, FTS, triggers or sequence history", async () => {
    const directory = mkdtempSync(join(tmpdir(), "cmem-tool-platform-"));
    const file = join(directory, "legacy.sqlite");
    let store = new SessionStore(file);
    try {
      // Recreate precisely the v51/v74 uniqueness boundary before seeding the
      // historical backup. The other production tables retain their real DDL.
      const table = store.db.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='tool_uses'").get() as {
        sql: string;
      };
      const dependents = store.db
        .query(
          "SELECT sql FROM sqlite_master WHERE tbl_name='tool_uses' AND type IN ('index', 'trigger') AND sql IS NOT NULL",
        )
        .all() as Array<{ sql: string }>;
      store.db.run("DROP TABLE tool_uses");
      store.db.run(
        table.sql.replace(
          /UNIQUE\(platform_source, content_session_id, tool_use_id\)/,
          "UNIQUE(content_session_id, tool_use_id)",
        ),
      );
      for (const item of dependents) store.db.run(item.sql);
      store.db.run("DELETE FROM schema_versions WHERE version > 74");
      store.db.run("PRAGMA user_version = 74");
      store.db.run(
        `INSERT INTO tool_uses
      (id, tool_use_id, content_session_id, project, platform_source, tool_name, tool_input, tool_response,
       observation_id, memory_session_id, or_generation_id, or_session_id, content_hash, created_at, created_at_epoch)
      VALUES (7, ?, ?, 'raw-project', 'claude', 'Read', '{"file":"config"}', 'legacy evidence',
        42, 'legacy-memory', 'generation-42', 'job:shared-raw-session', 'retained-hash', '2026-01-01T00:00:00.000Z', 1767225600000)`,
        [toolUseId, contentSessionId],
      );
      store.db.run("UPDATE sqlite_sequence SET seq = 100 WHERE name = 'tool_uses'");
      configureToolUseIndex(store.db, true);
      store.db.run("CREATE INDEX retained_tool_input_index ON tool_uses(tool_name, id)");
      store.db.run("CREATE TABLE receipt_audit(id INTEGER)");
      store.db.run(
        "CREATE TRIGGER retained_tool_insert AFTER INSERT ON tool_uses BEGIN INSERT INTO receipt_audit VALUES(new.id); END",
      );
      const before = store.getToolUsesByIds([7])[0];
      store.close();
      store = new SessionStore(file);
      expect(store.getToolUsesByIds([7])[0]).toEqual(before);
      const id = store.upsertToolUse({
        contentSessionId,
        toolUseId,
        platformSource: "codex",
        project: "raw-project",
        toolName: "Read",
        toolResponse: "new platform evidence",
      })!;
      expect(id).toBeGreaterThan(100);
      expect(store.queryToolUses({ contentSessionId })).toHaveLength(2);
      expect(store.db.query("SELECT id FROM receipt_audit").all()).toEqual([{ id }]);
      expect(
        store.db.query("SELECT name FROM sqlite_master WHERE name='retained_tool_input_index'").get(),
      ).not.toBeNull();
      const search = new SessionSearch(store.db);
      expect(search.searchToolUses("legacy", { platformSource: "claude" }).toolUses.map((row) => row.id)).toEqual([7]);
      expect(search.searchToolUses("new", { platformSource: "codex" }).toolUses.map((row) => row.id)).toEqual([id]);
      store.db.run("INSERT INTO tool_uses_fts(tool_uses_fts, rank) VALUES('integrity-check', 1)");
      store.close();
      store = new SessionStore(file);
      expect(store.getToolUsesByIds([7])[0]).toEqual(before);
      expect(
        store.upsertToolUse({
          contentSessionId,
          toolUseId,
          platformSource: "codex",
          project: "raw-project",
          toolName: "Read",
        }),
      ).toBe(id);
      expect(store.queryToolUses({ contentSessionId })).toHaveLength(2);
    } finally {
      store.close();
      await removeTempDir(directory);
    }
  });
});

describe("tool-uses-retention.test.ts", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  const NOW = Date.UTC(2026, 9, 7, 12, 0, 0);

  function seed(db: Database, toolUseId: string, ageDays: number, observationId: number | null): number {
    const id = upsertToolUse(db, {
      toolUseId,
      contentSessionId: "content-session-a",
      project: "claude-mem",
      toolName: "Read",
      toolInput: '{"file_path":"/tmp/a.ts"}',
      toolResponse: '{"ok":true}',
      createdAtEpoch: NOW - ageDays * DAY_MS,
    });
    if (id === null) throw new Error("seed row was not written");
    if (observationId !== null) {
      db.prepare("UPDATE tool_uses SET observation_id = ? WHERE id = ?").run(observationId, id);
      createObservations(db, [observationId]);
    }
    return id;
  }

  function freshDb(): Database {
    const db = new Database(":memory:");
    createToolUsesSchema(db);
    // The purge only trusts a link to an observation that still exists.
    db.run("CREATE TABLE observations (id INTEGER PRIMARY KEY)");
    return db;
  }

  /** Make every observation id the seeds link to exist, except the ones listed. */

  function createObservations(db: Database, ids: number[]): void {
    const insert = db.prepare("INSERT OR IGNORE INTO observations (id) VALUES (?)");
    for (const id of ids) insert.run(id);
  }

  function remainingToolUseIds(db: Database): string[] {
    return (
      db.query("SELECT tool_use_id FROM tool_uses ORDER BY id").all() as Array<{
        tool_use_id: string;
      }>
    ).map((row) => row.tool_use_id);
  }

  describe("purgeLinkedToolUses", () => {
    it("does nothing when retention is 0, however old the rows are", () => {
      const db = freshDb();
      seed(db, "old-linked", 400, 11);
      seed(db, "old-unlinked", 400, null);

      expect(purgeLinkedToolUses(db, 0, NOW)).toBe(0);
      expect(remainingToolUseIds(db)).toEqual(["old-linked", "old-unlinked"]);
    });

    it("applies the age cutoff exactly: a row 30 days old stays, one a day older goes", () => {
      const db = freshDb();
      seed(db, "exactly-30", 30, 11);
      seed(db, "just-over", 31, 11);

      expect(purgeLinkedToolUses(db, 30, NOW)).toBe(1);
      expect(remainingToolUseIds(db)).toEqual(["exactly-30"]);
    });

    it("purges a mixed table selectively and reports how many rows went", () => {
      const db = freshDb();
      seed(db, "old-linked-a", 90, 1);
      seed(db, "old-linked-b", 60, 2);
      seed(db, "old-unlinked", 90, null);
      seed(db, "recent-linked", 1, 3);
      seed(db, "recent-unlinked", 1, null);

      expect(purgeLinkedToolUses(db, 30, NOW)).toBe(2);
      expect(remainingToolUseIds(db)).toEqual(["old-unlinked", "recent-linked", "recent-unlinked"]);
    });

    it("keeps a row whose observation was deleted: it is then the only copy of that I/O", () => {
      const db = freshDb();
      seed(db, "orphaned", 90, 11);
      seed(db, "still-linked", 90, 12);
      db.prepare("DELETE FROM observations WHERE id = ?").run(11);

      expect(purgeLinkedToolUses(db, 30, NOW)).toBe(1);
      expect(remainingToolUseIds(db)).toEqual(["orphaned"]);
    });

    it("makes get_tool_uses on a purged id return the existing not-found shape", () => {
      const db = freshDb();
      const id = seed(db, "old-linked", 40, 11);
      expect(getToolUsesByIds(db, [id])).toHaveLength(1);

      purgeLinkedToolUses(db, 30, NOW);

      expect(getToolUsesByIds(db, [id])).toEqual([]);
      expect(getToolUsesByIds(db, ["old-linked"])).toEqual([]);
    });

    it("is a no-op on a database without a tool_uses table", () => {
      const db = new Database(":memory:");
      expect(purgeLinkedToolUses(db, 30, NOW)).toBe(0);
    });
  });
});

describe("unicode-title-key-upgrade.test.ts", () => {
  const observation = (title: string) => ({
    type: "discovery",
    title,
    subtitle: null,
    narrative: title,
    facts: [],
    concepts: [],
    files_read: [],
    files_modified: [],
  });

  function legacyKey(title: string, platform = "claude", agent = "main") {
    const normalized = title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    return createHash("sha256")
      .update(`project\x00${platform}\x00${agent}\x00${normalized}`)
      .digest("hex")
      .slice(0, 32);
  }

  it("rebuilds old Unicode keys before storage can merge a distinct incoming title", async () => {
    const root = mkdtempSync(join(tmpdir(), "cm-unicode-upgrade-"));
    const saved = process.env.CLAUDE_MEM_DEDUP_ENABLED;
    let store: SessionStore | undefined;
    try {
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "false";
      const path = join(root, "memory.db");
      store = new SessionStore(path);
      const sid = store.createSDKSession("original", "project", "prompt");
      store.updateMemorySessionId(sid, "old");
      const hindi = store.storeObservation("old", "project", observation("कि"), 1).id;
      const accent = store.storeObservation("old", "project", observation("Cafe\u0301 fix"), 1).id;
      for (const [id, title] of [
        [hindi, "कि"],
        [accent, "Cafe\u0301 fix"],
      ] as const) {
        store.db.run("UPDATE observations SET title_norm_key = ? WHERE id = ?", [legacyKey(title), id]);
      }
      store.db.run("DELETE FROM schema_versions WHERE version = 65");
      store.close();
      store = new SessionStore(path);
      expect(store.db.query("SELECT title_norm_key FROM observations WHERE id = ?").get(hindi)).toEqual({
        title_norm_key: computeTitleNormKey("project", "claude", "कि"),
      });
      process.env.CLAUDE_MEM_DEDUP_ENABLED = "true";
      for (const mem of ["new", "accent"]) {
        const id = store.createSDKSession(mem, "project", "prompt");
        store.updateMemorySessionId(id, mem);
      }
      const distinct = store.storeObservation("new", "project", observation("क"), 1);
      expect(distinct.id).not.toBe(hindi);
      expect(distinct.mergedIntoExisting).toBe(false);
      expect(store.db.query("SELECT occurrence_count FROM observations WHERE id = ?").get(hindi)).toEqual({
        occurrence_count: 1,
      });
      expect(store.storeObservation("accent", "project", observation("Café fix"), 1).id).toBe(accent);
      const before = store.db.query("SELECT id, title_norm_key, occurrence_count FROM observations ORDER BY id").all();
      store.close();
      store = new SessionStore(path);
      expect(store.db.query("SELECT id, title_norm_key, occurrence_count FROM observations ORDER BY id").all()).toEqual(
        before,
      );
    } finally {
      store?.close();
      await removeTempDir(root);
      if (saved === undefined) delete process.env.CLAUDE_MEM_DEDUP_ENABLED;
      else process.env.CLAUDE_MEM_DEDUP_ENABLED = saved;
    }
  });

  it("rolls back every key and the migration marker if a key update fails", () => {
    const store = new SessionStore(":memory:");
    try {
      const sid = store.createSDKSession("atomic", "project", "prompt");
      store.updateMemorySessionId(sid, "atomic");
      const first = store.storeObservation("atomic", "project", observation("कि"), 1).id;
      const second = store.storeObservation("atomic", "project", observation("कि second"), 1).id;
      store.db.run("UPDATE observations SET title_norm_key = 'old'");
      store.db.run("DELETE FROM schema_versions WHERE version = 65");
      store.db.run(
        `CREATE TRIGGER fail_key_update BEFORE UPDATE OF title_norm_key ON observations WHEN old.id = ${second} BEGIN SELECT RAISE(ABORT, 'fixture key failure'); END`,
      );
      expect(() => new SessionStore(store.db)).toThrow("fixture key failure");
      expect(store.db.query("SELECT title_norm_key FROM observations WHERE id = ?").get(first)).toEqual({
        title_norm_key: "old",
      });
      expect(store.db.query("SELECT version FROM schema_versions WHERE version = 65").get()).toBeNull();
      store.db.run("DROP TRIGGER fail_key_update");
      new SessionStore(store.db);
      expect(store.db.query("SELECT title_norm_key FROM observations WHERE id = ?").get(first)).toEqual({
        title_norm_key: computeTitleNormKey("project", "claude", "कि"),
      });
    } finally {
      store.close();
    }
  });

  it("preserves platform and subagent scopes while refreshing keys", () => {
    const store = new SessionStore(":memory:");
    try {
      const keys: Array<{ id: number; platform: string; subagent: boolean }> = [];
      for (const [memory, platform, subagent] of [
        ["main", "claude", false],
        ["codex", "codex", false],
        ["sub", "claude", true],
      ] as const) {
        const sid = store.createSDKSession(memory, "project", "prompt", undefined, platform);
        store.updateMemorySessionId(sid, memory);
        const id = store.storeObservation(
          memory,
          "project",
          {
            ...observation("कि"),
            ...(subagent ? { agent_id: "agent-1", agent_type: "Explore" } : {}),
          },
          1,
        ).id;
        store.db.run("UPDATE observations SET title_norm_key = ? WHERE id = ?", [
          legacyKey("कि", platform, subagent ? "subagent" : "main"),
          id,
        ]);
        keys.push({ id, platform, subagent });
      }
      store.db.run("DELETE FROM schema_versions WHERE version = 65");
      new SessionStore(store.db);
      for (const row of keys) {
        expect(store.db.query("SELECT title_norm_key FROM observations WHERE id = ?").get(row.id)).toEqual({
          title_norm_key: computeTitleNormKey("project", row.platform, "कि", row.subagent),
        });
      }
      expect(new Set(keys.map((row) => computeTitleNormKey("project", row.platform, "कि", row.subagent))).size).toBe(3);
    } finally {
      store.close();
    }
  });
});

describe("work-state-payload-filter.test.ts", () => {
  function metered(db: Database) {
    const reads = { rows: 0, bytes: 0, queries: 0 };
    return {
      reads,
      db: new Proxy(db, {
        get(target, key) {
          if (key === "prepare")
            return (sql: string) => {
              const statement = target.prepare(sql);
              return new Proxy(statement, {
                get(stmt, member) {
                  if (member === "all")
                    return (...args: unknown[]) => {
                      const rows = (stmt.all as Function).apply(stmt, args);
                      if (sql.includes("FROM work_state_entries")) {
                        reads.queries++;
                        reads.rows += rows.length;
                        reads.bytes += rows.reduce(
                          (sum: number, row: { fields: string }) => sum + Buffer.byteLength(row.fields),
                          0,
                        );
                      }
                      return rows;
                    };
                  const value = Reflect.get(stmt, member);
                  return typeof value === "function" ? value.bind(stmt) : value;
                },
              });
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    };
  }

  describe("work-state reads exclude shared payloads in SQLite", () => {
    it("does not transfer shared My Work payloads into a small SessionStart history", () => {
      const store = new SessionStore(":memory:");
      try {
        for (let i = 0; i < 80; i++) {
          store.appendWorkStateEntry({
            project: "repo",
            listName: "__my_work_v1:entry",
            fields: { payload: "x".repeat(48000) },
            createdAtEpoch: i,
          });
        }
        store.appendWorkStateEntry({
          project: "repo",
          listName: "release",
          fields: { next: "verify" },
          createdAtEpoch: 100,
        });
        const measured = metered(store.db);
        expect(getWorkStateEntries(measured.db, ["REPO"]).map((row) => row.fields)).toEqual([{ next: "verify" }]);
        expect(measured.reads.rows).toBe(1);
        expect(measured.reads.bytes).toBeLessThan(100);
      } finally {
        store.close();
      }
    });

    it("matches the reserved version grammar exactly, including future versions and similar authored names", () => {
      const store = new SessionStore(":memory:");
      try {
        const names = [
          "__my_work_v1:entry",
          "__my_work_v002:manifest",
          "__my_work_v99:anything",
          "__my_work_v1:",
          "__my_work_v1:entry:part",
          "__my_work_v:notes",
          "__my_work_v1draft:notes",
          "__my_work_v1.2:notes",
          "__my_work_v١:notes",
          "__MY_WORK_V1:notes",
          "prefix__my_work_v1:notes",
          "__my_work_v1",
          "__my_work_v1\n:notes",
          "ordinary",
        ];
        names.forEach((listName, index) =>
          store.appendWorkStateEntry({
            project: "repo",
            listName,
            fields: { task: listName },
            createdAtEpoch: index,
          }),
        );
        const expected = names.filter((name) => !isSharedWorkList(name));
        const measured = metered(store.db);
        expect(getWorkStateEntries(measured.db, ["repo"]).map((row) => row.list_name)).toEqual(expected);
        expect(measured.reads.rows).toBe(expected.length);
      } finally {
        store.close();
      }
    });

    it("preserves complete public history and project/list scope while avoiding a named shared-list read", () => {
      const store = new SessionStore(":memory:");
      try {
        store.appendWorkStateEntry({
          project: "repo",
          listName: "release",
          fields: { next: "test", owner: "me" },
          createdAtEpoch: 100,
        });
        store.appendWorkStateEntry({
          project: "other",
          listName: "release",
          fields: { next: "unrelated" },
          createdAtEpoch: 200,
        });
        store.appendWorkStateEntry({
          project: "repo",
          listName: "__my_work_v2:entry",
          fields: { payload: "shared" },
          createdAtEpoch: 300,
        });
        store.appendWorkStateEntry({
          project: "repo",
          listName: "release",
          fields: { next: null, status: "done" },
          createdAtEpoch: 400,
        });
        const measured = metered(store.db);
        const entries = getWorkStateEntries(measured.db, ["REPO"], "release");
        expect(entries).toHaveLength(2);
        expect(foldWorkStateList(entries).state).toEqual({
          next: null,
          owner: "me",
          status: "done",
        });
        const before = measured.reads.queries;
        expect(getWorkStateEntries(measured.db, ["repo"], "__my_work_v2:entry")).toEqual([]);
        expect(measured.reads.queries).toBe(before);
      } finally {
        store.close();
      }
    });
  });
});
