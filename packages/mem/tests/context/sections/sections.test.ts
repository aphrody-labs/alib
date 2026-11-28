// Merged from 3 test files (summary-renderer.test.ts, work-state-own-keys.test.ts, work-state-renderer.test.ts); each keeps its own describe block.
import { describe, it, expect } from "bun:test";
import { shouldShowSummary } from "#/services/context/sections/SummaryRenderer.js";
import { type ContextConfig, type Observation, type SessionSummary } from "#/services/context/types.js";
import { SessionStore } from "#/services/sqlite/SessionStore.js";
import {
  foldWorkStateList,
  renderWorkStateLines,
  buildWorkStateContextSection,
  renderWorkStateList,
  WORK_STATE_SECTION_HEADING,
} from "#/services/context/sections/WorkStateRenderer.js";
import { type WorkStateEntry, type WorkStateFields } from "#/services/sqlite/work-state.js";
import { WORK_STATE_RULE } from "#/shared/memory-instructions.js";

describe("summary-renderer.test.ts", () => {
  describe("shouldShowSummary", () => {
    it.each([
      ["same-batch timestamp", true, 5000, 5000, true, true],
      ["strictly newer observation", true, 5000, 6000, true, false],
      ["newer summary", true, 6000, 5000, true, true],
      ["no observation", true, 1735732800000, undefined, true, true],
      ["disabled", false, 1735732800000, undefined, true, false],
      ["empty summary", true, 1735732800000, undefined, false, false],
    ] as [string, boolean, number, number | undefined, boolean, boolean][])(
      "%s",
      (_, showLastSummary, summaryEpoch, observationEpoch, content, expected) => {
        const summary = {
          created_at_epoch: summaryEpoch,
          request: "Test request",
          investigated: content ? "Investigated things" : null,
          learned: content ? "Learned things" : null,
          completed: content ? "Completed things" : null,
          next_steps: content ? "Next steps" : null,
        } as SessionSummary;
        const observation =
          observationEpoch === undefined ? undefined : ({ created_at_epoch: observationEpoch } as Observation);
        expect(shouldShowSummary({ showLastSummary } as ContextConfig, summary, observation)).toBe(expected);
      },
    );
  });
});

describe("work-state-own-keys.test.ts", () => {
  it("retains prototype-named fields through SQLite replay and rendering", () => {
    const store = new SessionStore(":memory:");
    try {
      store.appendWorkStateEntry({
        project: "app",
        listName: "config",
        fields: JSON.parse('{"__proto__":"first","constructor":"ok"}'),
      });
      store.appendWorkStateEntry({
        project: "app",
        listName: "config",
        fields: JSON.parse('{"__proto__":"latest"}'),
      });
      const rows = store.getWorkStateEntries(["app"]);
      const folded = foldWorkStateList(rows);
      expect(Object.hasOwn(folded.state, "__proto__")).toBe(true);
      expect(folded.state.__proto__).toBe("latest");
      expect(Object.getPrototypeOf(folded.state)).toBe(Object.prototype);
      expect(renderWorkStateLines(rows, Date.now(), true).join("\n")).toContain("__proto__=latest");
      store.appendWorkStateEntry({
        project: "app",
        listName: "config",
        fields: JSON.parse('{"__proto__":null}'),
      });
      expect(renderWorkStateLines(store.getWorkStateEntries(["app"]), Date.now(), true).join("\n")).not.toContain(
        "__proto__=",
      );
    } finally {
      store.close();
    }
  });
});

describe("work-state-renderer.test.ts", () => {
  const NOW_EPOCH = Date.UTC(2026, 9, 2, 12, 0, 0);

  const MINUTE_MS = 60_000;

  const DAY_MS = 24 * 60 * MINUTE_MS;

  let nextEntryId = 1;

  function entry(listName: string, fields: WorkStateFields, ageMs: number): WorkStateEntry {
    return {
      id: nextEntryId++,
      project: "acme",
      list_name: listName,
      fields,
      created_at_epoch: NOW_EPOCH - ageMs,
    };
  }

  // The release the notch fixture modelled: 13.25.2 blocked on the npm token, then 13.25.3.

  function releaseEntries(): WorkStateEntry[] {
    return [
      entry("release", { version: "13.25.2", status: "blocked", blocked_on: "npm token" }, 3 * DAY_MS),
      entry("release", { task: "publish", status: "todo" }, 3 * DAY_MS),
      entry(
        "release",
        {
          task: "pointer-comments",
          status: "todo",
          issues: "3606 3794 4065 3829",
        },
        3 * DAY_MS,
      ),
      entry("release", { task: "timeout-decision", status: "todo" }, 3 * DAY_MS),
      entry("release", { version: "13.25.3", status: "active", blocked_on: null }, 5 * MINUTE_MS),
      entry("release", { task: "publish", status: "dropped", reason: "superseded by 13.25.3" }, 5 * MINUTE_MS),
      entry("release", { task: "pointer-comments", status: "doing" }, 5 * MINUTE_MS),
    ];
  }

  describe("foldWorkStateList", () => {
    it("keeps the latest value of each key, separately for the list state and each task", () => {
      const folded = foldWorkStateList([
        entry("plan", { phase: "plan", step: 1 }, 10 * MINUTE_MS),
        entry("plan", { task: "write-tests", status: "todo" }, 9 * MINUTE_MS),
        entry("plan", { step: 2 }, 8 * MINUTE_MS),
        entry("plan", { task: "write-tests", status: "done", note: "all green" }, 7 * MINUTE_MS),
        entry("plan", { task: "open-pr" }, 6 * MINUTE_MS),
      ]);

      expect(folded.state).toEqual({ phase: "plan", step: 2 });
      expect(folded.stateUpdatedAtEpoch).toBe(NOW_EPOCH - 8 * MINUTE_MS);
      expect([...folded.tasks.keys()]).toEqual(["write-tests", "open-pr"]);
      expect(folded.tasks.get("write-tests")).toEqual({
        fields: { task: "write-tests", status: "done", note: "all green" },
        updatedAtEpoch: NOW_EPOCH - 7 * MINUTE_MS,
      });
    });
  });

  describe("renderWorkStateList", () => {
    it("shows what is open with how long ago each item last changed, skipping cleared keys", () => {
      expect(renderWorkStateList("release", foldWorkStateList(releaseEntries()), NOW_EPOCH)).toEqual([
        "- release: version=13.25.3, status=active, updated 5 minutes ago",
        "  - [doing] pointer-comments (issues=3606 3794 4065 3829), updated 5 minutes ago",
        "  - [todo] timeout-decision, updated about 3 days ago",
      ]);
    });

    it("hides done and dropped tasks, and a list whose own status is done", () => {
      const finished = foldWorkStateList([
        entry("migration", { migration: "sqlite-v8", status: "done" }, MINUTE_MS),
        entry("migration", { task: "backup", status: "done" }, MINUTE_MS),
        entry("migration", { task: "rollback-plan", status: "dropped" }, MINUTE_MS),
      ]);

      expect(renderWorkStateList("migration", finished, NOW_EPOCH)).toEqual([]);
    });

    it("still shows a task left open in a list that was closed", () => {
      const closedWithOpenTask = foldWorkStateList([
        entry("migration", { migration: "sqlite-v8", status: "done" }, MINUTE_MS),
        entry("migration", { task: "drop-old-table", status: "todo" }, MINUTE_MS),
      ]);

      expect(renderWorkStateList("migration", closedWithOpenTask, NOW_EPOCH)).toEqual([
        "- migration",
        "  - [todo] drop-old-table, updated 1 minute ago",
      ]);
    });

    it("shows closed items when asked to", () => {
      const lines = renderWorkStateList("release", foldWorkStateList(releaseEntries()), NOW_EPOCH, true);

      expect(lines).toContain("  - [dropped] publish (reason=superseded by 13.25.3), updated 5 minutes ago");
    });
  });

  describe("renderWorkStateLines", () => {
    it("puts the most recently written list first", () => {
      const entries = [entry("todo", { task: "update-docs", status: "todo" }, 2 * DAY_MS), ...releaseEntries()];

      const lines = renderWorkStateLines(entries, NOW_EPOCH);

      expect(lines[0]).toStartWith("- release:");
      expect(lines.slice(-2)).toEqual(["- todo", "  - [todo] update-docs, updated about 2 days ago"]);
    });
  });

  describe("buildWorkStateContextSection", () => {
    it("lists what is still open and leaves the rule to the MCP server instructions", () => {
      const section = buildWorkStateContextSection(releaseEntries(), NOW_EPOCH);

      expect(section).toStartWith(`${WORK_STATE_SECTION_HEADING}\n- release: version=13.25.3`);
      expect(section).toEndWith("  - [todo] timeout-decision, updated about 3 days ago");
      expect(section).not.toContain("# Work state: your to-do lists");
      expect(section).not.toContain(WORK_STATE_RULE.split("\n")[1]);
    });

    it("leaves the owner-goals snapshot to the Goals panel in My Work", () => {
      const entries = [
        ...releaseEntries(),
        entry(
          "owner-goals",
          {
            task: "Priority: Ship it",
            status: "todo",
            evidence: "2026-10-18 22:11 | ship it",
          },
          MINUTE_MS,
        ),
        entry(
          "owner-goals/2025-11-18",
          {
            task: "Open ask: Old ask",
            status: "todo",
            evidence: "2025-11-20 10:00 | old ask",
          },
          MINUTE_MS,
        ),
      ];
      const section = buildWorkStateContextSection(entries, NOW_EPOCH);
      expect(section).not.toContain("owner-goals");
      expect(section).toContain("- release: version=13.25.3");
    });

    it("leaves My Focus areas and placements to My Work", () => {
      const entries = [
        ...releaseEntries(),
        entry("my-focus", { task: "Focus area: fa_viewer", name: "Viewer", status: "suggested" }, MINUTE_MS),
      ];
      const section = buildWorkStateContextSection(entries, NOW_EPOCH);
      expect(section).not.toContain("my-focus");
      expect(section).toContain("- release: version=13.25.3");
    });

    it("renders nothing when nothing is open", () => {
      expect(buildWorkStateContextSection([], NOW_EPOCH)).toBe("");
      const closed = [entry("release", { task: "ship", status: "done" }, MINUTE_MS)];
      expect(buildWorkStateContextSection(closed, NOW_EPOCH)).toBe("");
    });

    it("stays within its character limit and says how many lines it left out", () => {
      const entries = releaseEntries();
      const fullSection = buildWorkStateContextSection(entries, NOW_EPOCH);
      const characterLimit = fullSection.length - 40;

      const truncatedSection = buildWorkStateContextSection(entries, NOW_EPOCH, characterLimit);

      expect(truncatedSection.length).toBeLessThanOrEqual(characterLimit);
      expect(truncatedSection).toMatch(/\n- \.\.\.\d+ more lines?; read them with work_state_read$/);
      const keptPart = truncatedSection.slice(0, truncatedSection.lastIndexOf("\n- ..."));
      expect(fullSection.startsWith(keptPart)).toBe(true);
    });
  });
});
