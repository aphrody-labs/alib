import { test } from "bun:test";
import { nativeTest } from "./native-prerequisite.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchCodebase } from "#/services/smart-file-read/search.js";

test("a path-only search over more source bytes than the heap completes", async () => {
  const root = mkdtempSync(join(tmpdir(), "smart-search-heap-"));
  try {
    const padding = "x".repeat(355_000);
    for (let i = 0; i < 256; i++) writeFileSync(join(root, `lookup-${i}.ts`), `// ${i}\n//${padding}`);
    const entry = join(root, "entry.ts");
    writeFileSync(
      entry,
      `import { searchCodebase } from ${JSON.stringify(join(process.cwd(), "src/services/smart-file-read/search.ts"))};
        const result = await searchCodebase(process.argv[2], 'lookup', { skipSymbolExtraction: true });
        console.log(JSON.stringify([result.totalFilesScanned, result.matchingFiles.length]));`,
    );
    // a small-heap Bun (--smol) runs the search in a child process
    const bundle = join(tmpdir(), `smart-search-heap-${process.pid}.mjs`);
    const built = await Bun.build({ entrypoints: [entry], packages: "external", target: "bun", format: "esm" });
    writeFileSync(bundle, await built.outputs[0]!.text());
    rmSync(entry);
    const child = spawnSync(process.execPath, ["--smol", bundle, root], {
      encoding: "utf8",
      timeout: 30_000,
    });
    rmSync(bundle, { force: true });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout.trim()), [256, 20]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

nativeTest(
  "keeps native symbols from both sides of a source batch boundary",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "smart-search-native-batches-"));
    try {
      const padding = "// " + "x".repeat(460_000);
      for (let i = 0; i < 20; i++) {
        writeFileSync(join(root, `part-${i}.ts`), `${padding}\nexport function marker${i}() {}\n`);
      }
      const result = await searchCodebase(root, "marker", { maxResults: 20 });
      assert.equal(result.totalFilesScanned, 20);
      assert.equal(new Set(result.matchingSymbols.map((hit) => hit.symbolName)).size, 20);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  120_000,
);
