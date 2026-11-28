// Parity with graphify 0.9.120: golden-*.json hold the node ids and edge triples upstream
// `graphify update` produced for each fixture repo (generated once, no Python needed here).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { detect } from "../../src/graph/detect.ts";
import { makeId, normalizeId, fileStem } from "../../src/graph/ids.ts";
import { update } from "../../src/graph/pipeline.ts";
import type { GraphJson } from "../../src/graph/types.ts";

const FIX = join(import.meta.dir, "fixtures");
let tmp: string;
const graphs: Record<string, GraphJson> = {};

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "graph-test-"));
  for (const d of ["ts", "py", "rs", "md"]) {
    cpSync(join(FIX, d), join(tmp, d), { recursive: true });
    await update(join(tmp, d), {});
    graphs[d] = JSON.parse(readFileSync(join(tmp, d, "graphify-out", "graph.json"), "utf8"));
  }
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("ids", () => {
  test("normalize like graphify", () => {
    expect(normalizeId("Foo.Bar-baz")).toBe("foo_bar_baz");
    expect(normalizeId("__init__")).toBe("init");
    expect(makeId("src/hook", "HookInput")).toBe("src_hook_hookinput");
    expect(fileStem("test/hook.test.ts")).toBe("test/hook.test");
    expect(normalizeId("Café_日本")).toBe("café_日本");
  });
});

describe("graph.json parity with upstream graphify", () => {
  for (const d of ["ts", "py", "rs", "md"]) {
    test(`${d}: same node ids and edge triples`, () => {
      const gold = JSON.parse(readFileSync(join(import.meta.dir, `golden-${d}.json`), "utf8"));
      const g = graphs[d]!;
      expect(g.nodes.map((n) => n.id).sort()).toEqual(gold.nodes);
      expect(g.links.map((e) => `${e.source} ${e.relation} ${e.target}`).sort()).toEqual(gold.edges);
    });
  }

  test("schema: top-level keys, node and link fields", () => {
    const g = graphs.ts!;
    expect(Object.keys(g)).toEqual(["directed", "multigraph", "graph", "nodes", "links", "hyperedges"]);
    expect(g.graph).toEqual({ schema_version: 1, graphify_version: "0.9.120" });
    for (const n of g.nodes) {
      expect(Object.keys(n).slice(0, 2)).toEqual(["id", "label"]);
      expect(typeof n.norm_label).toBe("string");
      expect(n).toHaveProperty("community");
      expect(n).toHaveProperty("file_type");
    }
    for (const e of g.links) {
      expect(Object.keys(e).slice(0, 3)).toEqual(["source", "target", "relation"]);
      expect(typeof e.confidence_score).toBe("number");
      expect(e).toHaveProperty("weight");
    }
    const raw = readFileSync(join(tmp, "ts", "graphify-out", "graph.json"), "utf8");
    expect(raw).toContain('"weight":1');
  });

  test("ts: classes, methods, heritage, typed member calls", () => {
    const ids = new Map(graphs.ts!.nodes.map((n) => [n.id, n]));
    expect(ids.get("util_circle")?.label).toBe("Circle");
    expect(ids.get("util_circle_area")?.label).toBe(".area()");
    expect(ids.get("util_makepath")?._callable).toBe(true);
    const e = new Set(graphs.ts!.links.map((l) => `${l.source} ${l.relation} ${l.target}`));
    expect(e.has("util_circle inherits util_base")).toBe(true);
    expect(e.has("util_circle implements util_shape")).toBe(true);
    expect(e.has("main_run calls util_circle_area")).toBe(true);
    expect(e.has("main imports_from ref_zod")).toBe(true);
  });

  test("py: property reads, uses, nested defs", () => {
    const e = new Set(graphs.py!.links.map((l) => `${l.source} ${l.relation} ${l.context ?? ""} ${l.target}`));
    expect(e.has("pkg_models_user_to_json references property_read pkg_models_user_display")).toBe(true);
    expect([...e].some((x) => x.startsWith("pkg_service_greet calls"))).toBe(true);
  });
});

describe("incremental cache", () => {
  test("second run is served from cache and edits re-extract one file", async () => {
    const dir = join(tmp, "ts");
    const again = await update(dir, {});
    expect(again.stats.cached).toBe(again.stats.files);
    writeFileSync(join(dir, "extra.ts"), "export function extra() { return 1; }\n");
    const third = await update(dir, {});
    expect(third.stats.extracted).toBeGreaterThanOrEqual(1);
    const g = JSON.parse(readFileSync(join(dir, "graphify-out", "graph.json"), "utf8")) as GraphJson;
    expect(g.nodes.some((n) => n.id === "extra_extra")).toBe(true);
  });
});

describe("detect: ignore files through ingest's PathSpec", () => {
  test("dir-only, negation, anchored and nested patterns", () => {
    const dir = mkdtempSync(join(tmpdir(), "graph-ignore-"));
    try {
      const files: Record<string, string> = {
        ".git/HEAD": "ref: refs/heads/main\n",
        ".gitignore": "gen/\n*.tmp.ts\n!keep.tmp.ts\n/top.ts\n",
        "top.ts": "export const a = 1;\n",
        "lib/top.ts": "export const b = 1;\n",
        "gen/out.ts": "export const c = 1;\n",
        "lib/gen/out.ts": "export const d = 1;\n",
        "x.tmp.ts": "export const e = 1;\n",
        "keep.tmp.ts": "export const f = 1;\n",
        "sub/.gitignore": "local.ts\n",
        "sub/local.ts": "export const g = 1;\n",
        "sub/kept.ts": "export const h = 1;\n",
        "local.ts": "export const i = 1;\n",
      };
      for (const [rel, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), text);
      }
      expect(detect(dir).files.code.sort()).toEqual(["keep.tmp.ts", "lib/top.ts", "local.ts", "sub/kept.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
