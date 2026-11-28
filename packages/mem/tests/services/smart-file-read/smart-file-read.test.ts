// Merged from 51 test files (batch-source-snapshots.test.ts, block-comment-doc.test.ts, bodyless-methods.test.ts, c-unions.test.ts, case-insensitive-extensions.test.ts, column-zero-ends.test.ts, container-index.test.ts, cpp-namespace-owners.test.ts, doc-comment-lines.test.ts, go-grouped-types.test.ts, go-receiver-methods.test.ts, go-type-aliases.test.ts, grammar-lib-reuse.test.ts, haskell-class-signatures.test.ts, interface-method-owners.test.ts, java-annotation-declarations.test.ts, java-constructors.test.ts, java-method-overloads.test.ts, java-records.test.ts, kotlin-constructors.test.ts, language-map.test.ts, large-query-batch.test.ts, lua-function-values.test.ts, markdown-native-heading-levels.test.ts, multiline-symbol-names.test.ts, pascal-case-identities.test.ts, pascal-outline.test.ts, php-enums.test.ts, python-decorator-ranges.test.ts, python-docstring-statements.test.ts, python-docstrings.test.ts, ruby-qualified-containers.test.ts, ruby-singleton-methods.test.ts, rust-api-surface.test.ts, rust-generic-impl.test.ts, rust-modules.test.ts, smart-search-relevance.test.ts, swift-extensions.test.ts, swift-initializers.test.ts, toml-quoted-tables.test.ts, tree-sitter-bin-windows.test.ts, tree-sitter-cli-conda.test.ts, tree-sitter-probe-output.test.ts, typescript-abstract-classes.test.ts, typescript-declared-functions.test.ts, typescript-module-extensions.test.ts, typescript-namespaces.test.ts, unbraced-signatures.test.ts, workspace-path-whitespace.test.ts, zig-containers.test.ts, zig-test-names.test.ts); each keeps its own describe block.
import { describe, expect, it, beforeEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readdirSync, statSync, utimesSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { nativeTest as test, nativeTest } from "./native-prerequisite.js";
import {
  parseFile,
  parseFilesBatch,
  unfoldSymbol,
  formatFoldedView,
  resolveTreeSitterBinPath,
  _resetGrammarLibOptOut,
  _isGrammarLibOptedOut,
  docCommentSummary,
  type CodeSymbol,
} from "#/services/smart-file-read/parser.js";
import { searchCodebase } from "#/services/smart-file-read/search.js";
import { execFileSync } from "node:child_process";
import { resolveDataDir } from "#/shared/paths.js";
import { detectLanguage, LANG_MAP } from "#/services/smart-file-read/language-map.js";
import assert from "node:assert/strict";
import { treeSitterExecutableFromCondaPackage } from "#/services/smart-file-read/tree-sitter-cli-conda.js";
import { fakeCondaPackage, tarOf, zipOf } from "../../helpers/fake-conda-package.js";
import { answersTreeSitterVersion } from "#/services/smart-file-read/tree-sitter-cli-provision.js";
import { resolveWithinWorkspace } from "#/services/smart-file-read/workspace-path.js";

describe("batch-source-snapshots.test.ts", () => {
  describe("native batches parse the source that was read", () => {
    for (const [relativePath, content, replacement, expectedName, expectedSignature] of [
      [
        "module.ts",
        "export function capturedSnapshot() { return 1; }",
        "export function x() { return 2; }",
        "capturedSnapshot",
        "export function capturedSnapshot()",
      ],
      [
        "module.py",
        "def captured_snapshot():\n    return 1\n",
        "def x():\n    return 2\n",
        "captured_snapshot",
        "def captured_snapshot()",
      ],
      [
        "module.rs",
        "pub fn captured_snapshot() -> i32 { 1 }",
        "pub fn x() -> i32 { 2 }",
        "captured_snapshot",
        "pub fn captured_snapshot() -> i32",
      ],
    ]) {
      test(`an edited ${relativePath} keeps capture offsets consistent with its supplied content`, () => {
        const directory = mkdtempSync(join(tmpdir(), "cm-batch-snapshot-"));
        try {
          const absolutePath = join(directory, relativePath);
          writeFileSync(absolutePath, replacement);
          const parsed = parseFilesBatch([{ absolutePath, relativePath, content }]);
          expect(parsed.get(relativePath)?.symbols.map((symbol) => symbol.name)).toEqual([expectedName]);
          expect(parsed.get(relativePath)?.symbols[0]?.signature).toBe(expectedSignature);
          expect(parsed.get(relativePath)).toEqual(parseFile(content, relativePath));
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      }, 120000);
    }

    test("a file removed after the read does not discard its language batch", () => {
      const directory = mkdtempSync(join(tmpdir(), "cm-batch-removed-"));
      try {
        const files = ["removed.ts", "remaining.ts"].map((relativePath, index) => {
          const content = `export function retained${index}() { return ${index}; }`;
          const absolutePath = join(directory, relativePath);
          writeFileSync(absolutePath, content);
          return { absolutePath, relativePath, content };
        });
        rmSync(files[0].absolutePath);
        const parsed = parseFilesBatch(files);
        for (const [index, file] of files.entries()) {
          expect(parsed.get(file.relativePath)?.symbols.map((symbol) => symbol.name)).toEqual([`retained${index}`]);
          expect(parsed.get(file.relativePath)).toEqual(parseFile(file.content, file.relativePath));
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }, 120000);

    test("unchanged files retain their original paths, imports, and symbols across languages", () => {
      const directory = mkdtempSync(join(tmpdir(), "cm-batch-control-"));
      try {
        const files = [
          [
            "space [literal].ts",
            'import { readFile } from "node:fs/promises";\nexport function readData() { return readFile("data"); }',
          ],
          ["unicode-示例.py", 'import json\nclass Reader:\n    def read(self):\n        return json.loads("null")\n'],
        ].map(([relativePath, content]) => {
          const absolutePath = join(directory, relativePath);
          writeFileSync(absolutePath, content);
          return { absolutePath, relativePath, content };
        });
        const parsed = parseFilesBatch(files);
        expect(parsed.get(files[0].relativePath)?.symbols.map((symbol) => symbol.name)).toEqual(["readData"]);
        expect(parsed.get(files[1].relativePath)?.symbols.map((symbol) => symbol.name)).toEqual(["Reader"]);
        for (const file of files)
          expect(parsed.get(file.relativePath)).toEqual(parseFile(file.content, file.relativePath));
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }, 120000);

    (process.platform === "win32" ? test.skip : test)(
      "a POSIX newline filename survives native batch identity and smart search",
      async () => {
        const directory = mkdtempSync(join(tmpdir(), "cm-batch-newline-"));
        try {
          const relativePath = "two\nlines.ts";
          const absolutePath = join(directory, relativePath);
          const content = "export function retainedMarker() { return 1; }";
          writeFileSync(absolutePath, content);
          expect(parseFilesBatch([{ absolutePath, relativePath, content }]).get(relativePath)).toEqual(
            parseFile(content, relativePath),
          );
          const result = await searchCodebase(directory, "retainedMarker");
          expect(result.matchingSymbols.map((symbol) => [symbol.filePath, symbol.symbolName])).toEqual([
            [relativePath, "retainedMarker"],
          ]);
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      },
      120000,
    );
  });
});

describe("block-comment-doc.test.ts", () => {
  // Every line inside a /* ... */ block is comment text, so the whole block is

  // the doc comment of the declaration below it, whatever its lines start with.

  describe("block comments as doc comments", () => {
    nativeTest(
      "a # line inside a block comment stays part of the comment",
      () => {
        const source = "/**\n# Adds two numbers.\n*/\nint add(int a, int b) { return a + b; }\n";
        const [add] = parseFile(source, "add.c").symbols;
        expect(add?.jsdoc).toBe("/**\n# Adds two numbers.\n*/");
      },
      120000,
    );

    nativeTest(
      "a block comment with bare text and @ lines is kept whole",
      () => {
        const source = "/**\n Adds.\n @deprecated use sum\n*/\npublic class A {}\n";
        const [a] = parseFile(source, "A.java").symbols;
        expect(a?.jsdoc).toBe("/**\n Adds.\n @deprecated use sum\n*/");
      },
      120000,
    );

    nativeTest(
      "a // line ending in */ does not open a block comment",
      () => {
        const source = "static int x = 1;\n// Matches /a*/\nint f(void) { return 0; }\n";
        const f = parseFile(source, "f.c").symbols.find((s) => s.name === "f");
        expect(f?.jsdoc).toBe("// Matches /a*/");
      },
      120000,
    );

    nativeTest(
      "a # line ending in */ does not open a block comment",
      () => {
        const source = "x = 1\n# Matches a*/\ndef f():\n    return 0\n";
        const f = parseFile(source, "f.py").symbols.find((s) => s.name === "f");
        expect(f?.jsdoc).toBe("# Matches a*/");
      },
      120000,
    );
  });
});

describe("bodyless-methods.test.ts", () => {
  const fixtures = [
    {
      filename: "Contract.swift",
      source: [
        "public protocol Repository {",
        "    /// Fetch and decode a stored value.",
        "    func fetch(",
        "        id: String,",
        "        decode: (String) -> String",
        "    ) async throws -> String",
        "    static func make<T>(value: T) -> Self where T: Codable",
        "    mutating func reset()",
        "    init(path: String)",
        "}",
        "extension Repository {",
        "    func available() -> Bool { true }",
        "}",
      ].join("\n"),
      owner: "Repository",
      methods: ["requirement fetch", "requirement make", "requirement reset", "init(path: String)"],
      signature: "func fetch( id: String, decode: (String) -> String ) async throws -> String",
      lastLine: ") async throws -> String",
    },
    {
      filename: "Contract.scala",
      source: [
        "trait Repository {",
        "    /** Fetch and decode a stored value. */",
        "    def fetch[A](",
        "        id: String",
        "    )(decode: String => A): Option[A]",
        "    def size: Int",
        "    def available(): Boolean = true",
        "}",
        "abstract class Base {",
        "    protected def save(value: String): Unit",
        "}",
      ].join("\n"),
      owner: "Repository",
      methods: ["requirement fetch", "requirement size", "available"],
      signature: "def fetch[A]( id: String )(decode: String => A): Option[A]",
      lastLine: ")(decode: String => A): Option[A]",
    },
    {
      filename: "Indented.scala",
      source: [
        "trait Repository:",
        "    /** Fetch and decode a stored value. */",
        "    def fetch[A](",
        "        id: String",
        "    )(decode: String => A): Option[A]",
        "    def size: Int",
        "    def available(): Boolean = true",
        "abstract class Base:",
        "    protected def save(value: String): Unit",
      ].join("\n"),
      owner: "Repository",
      methods: ["requirement fetch", "requirement size", "available"],
      signature: "def fetch[A]( id: String )(decode: String => A): Option[A]",
      lastLine: ")(decode: String => A): Option[A]",
    },
  ];

  describe("native bodyless method declarations", () => {
    for (const fixture of fixtures) {
      test(`retains complete contract signatures and owners in ${fixture.filename}`, () => {
        const parsed = parseFile(fixture.source, fixture.filename);
        const owner = parsed.symbols.find((symbol) => symbol.name === fixture.owner)!;
        expect(owner.children?.map((symbol) => symbol.name)).toEqual(fixture.methods);
        const method = owner.children!.find((symbol) => symbol.name === "requirement fetch")!;
        expect(method.kind).toBe("method");
        expect(method.signature).toBe(fixture.signature);
        expect(method.jsdoc).toContain("Fetch and decode a stored value.");
        expect(formatFoldedView(parsed)).toContain(fixture.signature);
        if (fixture.filename.endsWith(".scala")) {
          const base = parsed.symbols.find((symbol) => symbol.name === "Base")!;
          expect(base.children?.map((symbol) => [symbol.name, symbol.kind, symbol.signature])).toEqual([
            ["requirement save", "method", "protected def save(value: String): Unit"],
          ]);
        }
      }, 120_000);

      test(`search returns an unfoldable method identity in ${fixture.filename}`, async () => {
        const dir = mkdtempSync(join(tmpdir(), "cm-bodyless-methods-"));
        try {
          writeFileSync(join(dir, fixture.filename), fixture.source);
          const result = await searchCodebase(dir, "fetch");
          expect(result.matchingSymbols.map((symbol) => symbol.symbolName)).toEqual(["Repository.requirement fetch"]);
          const unfolded = unfoldSymbol(fixture.source, fixture.filename, result.matchingSymbols[0].symbolName)!;
          expect(unfoldSymbol(fixture.source, fixture.filename, "Repository.fetch")).toBe(unfolded);
          expect(unfoldSymbol(fixture.source, fixture.filename, "fetch")).toBe(unfolded);
          expect(unfolded).toContain("id: String");
          expect(unfolded).toContain(fixture.lastLine);
          expect(unfolded).not.toContain("func make");
          expect(unfolded).not.toContain("def size");
          expect(unfolded).not.toContain("available");
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }, 120_000);

      test(`keeps the implemented method body in ${fixture.filename}`, () => {
        const unfolded = unfoldSymbol(fixture.source, fixture.filename, "Repository.available")!;
        expect(unfolded).toContain("true");
        expect(unfolded).not.toContain("decode:");
      }, 120_000);
    }

    for (const fixture of [
      {
        filename: "Default.swift",
        declaration: "protocol P {\n    func run() -> String\n}",
        implementation: 'extension P {\n    func run() -> String { return "implemented" }\n}',
        signature: "func run() -> String",
      },
      {
        filename: "Companion.scala",
        declaration: "trait P {\n    def run(): String\n}",
        implementation: 'object P {\n    def run(): String = "implemented"\n}',
        signature: "def run(): String",
      },
    ]) {
      for (const declarationFirst of [true, false]) {
        test(`keeps a same-name implementation reachable in ${fixture.filename} (declaration first: ${declarationFirst})`, async () => {
          const parts = [fixture.declaration, fixture.implementation];
          if (!declarationFirst) parts.reverse();
          const source = parts.join("\n\n");
          // Adding a declaration must not shadow a previously usable lookup.
          expect(unfoldSymbol(source, fixture.filename, "P.run")).toContain('"implemented"');
          expect(unfoldSymbol(source, fixture.filename, "run")).toContain('"implemented"');
          const dir = mkdtempSync(join(tmpdir(), "cm-bodyless-collisions-"));
          try {
            writeFileSync(join(dir, fixture.filename), source);
            const result = await searchCodebase(dir, "run");
            expect(result.matchingSymbols.map((symbol) => symbol.symbolName).sort()).toEqual([
              "P.requirement run",
              "P.run",
            ]);
            const requirement = unfoldSymbol(source, fixture.filename, "P.requirement run");
            expect(requirement).toContain(fixture.signature);
            expect(requirement).not.toContain('"implemented"');
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        }, 120_000);
      }
    }
  });
});

describe("c-unions.test.ts", () => {
  const cSource = [
    "#include <stdint.h>",
    "",
    "union Value { int32_t i; float f; };",
    "",
    "struct Point { int x; int y; };",
    "",
    "int main(void) { union Value v = { .i = 1 }; return v.i; }",
  ].join("\n");

  const cppSource = ["namespace geo {", "union Bits { unsigned u; float f; };", "struct Box { int v; };", "}"].join(
    "\n",
  );

  describe("c-unions", () => {
    test("a C union is a struct in the outline", () => {
      const file = parseFile(cSource, "value.c");
      expect(file.symbols.map((s) => [s.name, s.kind])).toEqual([
        ["Value", "struct"],
        ["Point", "struct"],
        ["main", "function"],
      ]);
      expect(file.symbols[0].signature).toBe("union Value");
    }, 120000);

    test("a C++ union is a struct in its namespace", () => {
      const file = parseFile(cppSource, "bits.cpp");
      expect(file.symbols.map((s) => [s.name, s.kind])).toEqual([["geo", "namespace"]]);
      expect(file.symbols[0].children?.map((s) => [s.name, s.kind])).toEqual([
        ["Bits", "struct"],
        ["Box", "struct"],
      ]);
    }, 120000);
  });
});

describe("case-insensitive-extensions.test.ts", () => {
  const source = "export function answer() { return 42; }";

  const filename = "MODULE.JS";

  describe("case-insensitive-extensions", () => {
    test("keeps the result usable through batch search and unfold", async () => {
      const dir = mkdtempSync(join(tmpdir(), "cm-case-insensitive-extensions-"));
      try {
        writeFileSync(join(dir, filename), source);

        const result = await searchCodebase(dir, "answer", { maxResults: 1 });
        const match = result.matchingSymbols.find((s) => s.symbolName === "answer");
        expect(match).toBeDefined();

        expect(unfoldSymbol(source, filename, match!.symbolName)).toContain("return 42;");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120000);
  });
});

describe("column-zero-ends.test.ts", () => {
  describe("symbols that end where the next line starts", () => {
    test("a TOML table ends before the next table header", () => {
      const source = '[server]\nhost = "a"\nport = 1\n\n[db]\nurl = "b"\n';
      const file = parseFile(source, "conf.toml");

      expect(file.symbols.map((s) => [s.name, s.lineStart, s.lineEnd])).toEqual([
        ["server", 0, 3],
        ["db", 4, 5],
      ]);
      expect(unfoldSymbol(source, "conf.toml", "server")).not.toContain("[db]");
      expect(unfoldSymbol(source, "conf.toml", "server")).toContain("port = 1");
    }, 120000);

    test("an indented Scala 3 class ends before the next top-level definition", () => {
      const source = "class Counter(start: Int):\n  def next: Int = start + 1\n\ndef topLevel(x: Int): Int = x + 1\n";
      const file = parseFile(source, "Counter.scala");

      expect(file.symbols.map((s) => [s.name, s.lineStart, s.lineEnd])).toEqual([
        ["Counter", 0, 2],
        ["topLevel", 3, 3],
      ]);
      expect(unfoldSymbol(source, "Counter.scala", "Counter")).not.toContain("def topLevel");
    }, 120000);
  });
});

describe("container-index.test.ts", () => {
  test("keeps methods on their own sibling class in a wide native outline", () => {
    const count = 256;
    const source = Array.from(
      { length: count },
      (_, index) => `class Item${index} { first() { return ${index}; } second() { return ${index + 1}; } }`,
    ).join("\n");
    const file = parseFile(source, "wide.ts");
    expect(file.symbols.map((symbol) => symbol.name)).toEqual(
      Array.from({ length: count }, (_, index) => `Item${index}`),
    );
    for (const [index, symbol] of file.symbols.entries()) {
      expect(symbol.children?.map((child) => [child.name, child.kind, child.lineStart, child.lineEnd])).toEqual([
        ["first", "method", index, index],
        ["second", "method", index, index],
      ]);
    }
  }, 120_000);

  test("retains nearest lexical ownership across nested and adjacent same-line ranges", () => {
    const source =
      "namespace Outer { namespace Inner { export class Box { read() { return 1; } } } " +
      "export class Other { read() { return 2; } } export function run() { return 3; } } " +
      "class Last { read() { return 4; } } function outside() { return 5; }";
    const file = parseFile(source, "nested.ts");
    expect(file.symbols.map((symbol) => symbol.name)).toEqual(["Outer", "Last", "outside"]);
    const outer = file.symbols[0];
    expect(outer.children?.map((symbol) => [symbol.name, symbol.kind])).toEqual([
      ["Inner", "namespace"],
      ["Other", "class"],
      ["run", "function"],
    ]);
    expect(outer.children?.[0].children?.[0].children?.map((symbol) => symbol.name)).toEqual(["read"]);
    expect(outer.children?.[1].children?.map((symbol) => symbol.name)).toEqual(["read"]);
    expect(file.symbols[1].children?.map((symbol) => symbol.name)).toEqual(["read"]);
  }, 120_000);

  test("keeps top-level functions when a file has no containers", () => {
    const file = parseFile("function first() { return 1; }\nfunction second() { return 2; }", "functions.ts");
    expect(file.symbols.map((symbol) => [symbol.name, symbol.kind, symbol.children])).toEqual([
      ["first", "function", undefined],
      ["second", "function", undefined],
    ]);
  }, 120_000);

  test("native batch search and qualified unfold retain the matching class body", async () => {
    const directory = mkdtempSync(join(tmpdir(), "container-index-"));
    const source = Array.from(
      { length: 64 },
      (_, index) => `class Item${index} { unique${index}() { return 'body-${index}'; } }`,
    ).join("\n");
    try {
      writeFileSync(join(directory, "items.ts"), source);
      const result = await searchCodebase(directory, "unique37");
      expect(result.matchingSymbols[0].symbolName).toBe("Item37.unique37");
      const unfolded = unfoldSymbol(source, "items.ts", result.matchingSymbols[0].symbolName)!;
      expect(unfolded).toContain("body-37");
      expect(unfolded).not.toContain("body-36");
      expect(unfolded).not.toContain("body-38");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("cpp-namespace-owners.test.ts", () => {
  const source = `namespace Local {
  void reset() { local_body(); }
}
namespace Remote {
  namespace Inner {
    void reset() { remote_body(); }
  }
}`;

  describe("C++ namespace symbol ownership", () => {
    test("retains named and nested namespaces without turning free functions into methods", () => {
      const symbols = parseFile(source, "stores.cpp").symbols;
      expect(symbols.map((symbol) => [symbol.name, symbol.kind])).toEqual([
        ["Local", "namespace"],
        ["Remote", "namespace"],
      ]);
      expect(symbols[0].children?.map((child) => [child.name, child.kind])).toEqual([["reset", "function"]]);
      expect(symbols[1].children?.[0].name).toBe("Inner");
    }, 120000);
    test("unfolds identical free function names through their namespace chains", () => {
      const local = unfoldSymbol(source, "stores.cpp", "Local.reset");
      const remote = unfoldSymbol(source, "stores.cpp", "Remote.Inner.reset");
      expect(local).toContain("local_body");
      expect(local).not.toContain("remote_body");
      expect(remote).toContain("remote_body");
      expect(remote).not.toContain("local_body");
    }, 120000);
  });
});

describe("doc-comment-lines.test.ts", () => {
  function symbol(content: string, filename: string, path: string[]) {
    let symbols = parseFile(content, filename).symbols;
    let found;
    for (const name of path) {
      found = symbols.find((s) => s.name === name);
      expect(found).toBeDefined();
      symbols = found!.children ?? [];
    }
    return found!;
  }

  describe("smart outline doc comments take only comment lines", () => {
    test("a `#` line is code outside the languages whose comments start with it", () => {
      expect(
        symbol("class Counter {\n  #count = 0;\n  increment() { return ++this.#count; }\n}", "counter.js", [
          "Counter",
          "increment",
        ]).jsdoc,
      ).toBeUndefined();
      expect(symbol("#!/usr/bin/env node\n\nfunction main(): void {}", "cli.ts", ["main"]).jsdoc).toBeUndefined();
      expect(symbol("#include <stdio.h>\n\nint main(void) { return 0; }", "main.c", ["main"]).jsdoc).toBeUndefined();
      expect(
        symbol("#pragma once\n#include <string>\n\nclass Widget {};", "widget.hpp", ["Widget"]).jsdoc,
      ).toBeUndefined();
      expect(
        symbol("#[derive(Debug, Clone)]\npub struct Point {\n    x: i32,\n}", "lib.rs", ["Point"]).jsdoc,
      ).toBeUndefined();
    }, 120000);

    test("a `#` comment still documents what follows it, a shebang does not", () => {
      expect(symbol("# Builds the site.\nbuild() {\n  echo build\n}", "tools.sh", ["build"]).jsdoc).toBe(
        "# Builds the site.",
      );
      expect(symbol("#!/usr/bin/env bash\n\nbuild() {\n  echo build\n}", "tools.sh", ["build"]).jsdoc).toBeUndefined();
      expect(symbol("# Loads a user.\ndef load\n  1\nend", "user.rb", ["load"]).jsdoc).toBe("# Loads a user.");
    }, 120000);

    test("a Rust outer attribute is passed over, not taken as the comment", () => {
      expect(symbol("/// A documented struct.\n#[derive(Debug)]\npub struct Doc {}", "lib.rs", ["Doc"]).jsdoc).toBe(
        "/// A documented struct.",
      );
    }, 120000);

    test("an `@` line is code in languages without decorators", () => {
      expect(
        symbol("class Counter\n  @@count = 0\n  def self.increment\n    @@count += 1\n  end\nend", "counter.rb", [
          "Counter",
          "self.increment",
        ]).jsdoc,
      ).toBeUndefined();
      expect(
        symbol('@use "sass:math";\n\n.button {\n  color: red;\n}', "style.scss", [".button"]).jsdoc,
      ).toBeUndefined();
    }, 120000);
  });
});

describe("go-grouped-types.test.ts", () => {
  const source = [
    "package geo",
    "",
    "// Single is one struct.",
    "type Single struct{ A int }",
    "",
    "type (",
    "\t// Point is a 2D point.",
    "\tPoint struct{ X, Y int }",
    "\t// Coord names a point.",
    "\tCoord = Point",
    ")",
  ].join("\n");

  const filename = "geo.go";

  describe("go-grouped-types", () => {
    test("each type in a grouped declaration has its own line, signature and comment", () => {
      const file = parseFile(source, filename);
      expect(file.symbols.map((s) => [s.name, s.kind, s.lineStart])).toEqual([
        ["Single", "type", 3],
        ["Point", "type", 7],
        ["Coord", "type", 9],
      ]);
      expect(file.symbols.map((s) => s.signature)).toEqual(["type Single struct", "Point struct", "Coord = Point"]);
      expect(file.symbols.map((s) => s.jsdoc)).toEqual([
        "// Single is one struct.",
        "// Point is a 2D point.",
        "// Coord names a point.",
      ]);
    }, 120000);

    test("the first type or alias of a group without comments is listed once, as itself", () => {
      const bare = [
        "package geo",
        "",
        "type (",
        "\tA int",
        "\tB = A",
        ")",
        "",
        "type (",
        "\tC = A",
        "\tD string",
        ")",
      ].join("\n");
      const file = parseFile(bare, filename);
      expect(file.symbols.map((s) => [s.name, s.lineStart, s.lineEnd])).toEqual([
        ["A", 3, 3],
        ["B", 4, 4],
        ["C", 8, 8],
        ["D", 9, 9],
      ]);
      expect(unfoldSymbol(bare, filename, "A")).not.toContain("B = A");
      expect(unfoldSymbol(bare, filename, "C")).not.toContain("D string");
    }, 120000);

    test("a comment between `type` and `(` still lists each member once, as itself", () => {
      const commented = ["package geo", "", "type /* g */ (", "\tA int", "\tB string", ")"].join("\n");
      const file = parseFile(commented, filename);
      expect(file.symbols.map((s) => [s.name, s.lineStart, s.lineEnd])).toEqual([
        ["A", 3, 3],
        ["B", 4, 4],
      ]);
      expect(unfoldSymbol(commented, filename, "A")).not.toContain("B string");
    }, 120000);

    test("unfolding a grouped type returns that type, not the whole group", () => {
      const unfolded = unfoldSymbol(source, filename, "Coord");
      expect(unfolded).toContain("Coord = Point");
      expect(unfolded).not.toContain("Point struct");
    }, 120000);
  });
});

describe("go-receiver-methods.test.ts", () => {
  const source = `package owned
type Local struct {}
type Remote struct {}
func (l Local) Reset() { local_body() }
func (r *Remote) Reset() { remote_body() }`;

  describe("Go method receiver identity", () => {
    test("distinguishes matching method names on value and pointer receivers", () => {
      expect(
        parseFile(source, "store.go")
          .symbols.filter((s) => s.kind === "method")
          .map((s) => s.name),
      ).toEqual(["Local.Reset", "Remote.Reset"]);
    }, 120000);
    test("unfolds the chosen receiver method without selecting the other receiver", () => {
      const local = unfoldSymbol(source, "store.go", "Local.Reset");
      const remote = unfoldSymbol(source, "store.go", "Remote.Reset");
      expect(local).toContain("local_body");
      expect(local).not.toContain("remote_body");
      expect(remote).toContain("remote_body");
      expect(remote).not.toContain("local_body");
    }, 120000);
    test("still unfolds a bare method name and rejects a wrong receiver", () => {
      expect(unfoldSymbol(source, "store.go", "Reset")).toContain("local_body");
      expect(unfoldSymbol(source, "store.go", "Remote.Reset")).toContain("remote_body");
      expect(unfoldSymbol(source, "store.go", "Missing.Reset")).toBeNull();
    }, 120000);
  });

  test("keeps generic and unnamed receivers supported", () => {
    const source = `package owned
    type Store[T any] struct {}
    func (s Store[T]) Fetch() { generic_value() }
    func (s *Store[T]) Save() { generic_pointer() }
    func (Store[T]) Clear() { unnamed_receiver() }`;
    const methods = parseFile(source, "generic.go").symbols.filter((s) => s.kind === "method");
    expect(methods.map((s) => s.name)).toEqual(["Store[T].Fetch", "Store[T].Save", "Store[T].Clear"]);
    expect(unfoldSymbol(source, "generic.go", "Store[T].Save")).toContain("generic_pointer");
  }, 120000);

  test("derives Go method visibility from the method identifier, not its receiver", () => {
    const symbols = parseFile(
      `package owned
type local struct {}
type Local struct {}
func (l local) Reset() {}
func (l Local) reset() {}`,
      "visibility.go",
    ).symbols;
    expect(symbols.find((s) => s.name === "local.Reset")?.exported).toBe(true);
    expect(symbols.find((s) => s.name === "Local.reset")?.exported).toBe(false);
  }, 120000);
});

describe("go-type-aliases.test.ts", () => {
  const source = [
    "package store",
    "",
    "type Store struct{ items map[string]int }",
    "",
    "// Handler handles a request.",
    "type Handler = func(name string) error",
    "",
    "type Set[T comparable] = map[T]struct{}",
    "",
    "func (s *Store) Get(k string) int { return s.items[k] }",
  ].join("\n");

  const filename = "store.go";

  describe("go-type-aliases", () => {
    test("a type alias is a type in the outline", () => {
      const file = parseFile(source, filename);
      expect(file.symbols.map((s) => [s.name, s.kind])).toEqual([
        ["Store", "type"],
        ["Handler", "type"],
        ["Set", "type"],
        ["Store.Get", "method"],
      ]);
      expect(file.symbols[1].signature).toBe("type Handler = func(name string) error");
      expect(file.symbols[1].jsdoc).toBe("// Handler handles a request.");
      expect(file.symbols[2].signature).toBe("type Set[T comparable] = map[T]struct");
    }, 120000);
  });
});

describe("grammar-lib-reuse.test.ts", () => {
  // Grammar compile reuse (#3926): `tree-sitter query -p <grammar-dir>` implies

  // --rebuild, so the CLI recompiled the grammar from C on every smart_outline /

  // smart_search / smart_unfold call — a fixed ~700ms tax per language per call,

  // paid before a single node could be matched. The parser now builds each grammar

  // once into <data-dir>/tree-sitter-libs and queries with `-l <lib> --lang-name`.

  //

  // tests/preload.ts pins CLAUDE_MEM_DATA_DIR to a per-run temp dir, so the

  // artifacts asserted on here never land in a real ~/.claude-mem.

  const LIB_DIR = join(resolveDataDir(), "tree-sitter-libs");

  const SOURCE = "export function greet(name: string): string {\n  return `hi ${name}`;\n}\n";

  // The tree-sitter binary is a runtime prerequisite, not a build one: installs

  // that ran with --ignore-scripts have no binary and fall back to a symbol-less

  // folded view. Asserting parse output there would fail for reasons this change

  // does not own.

  function treeSitterAvailable(): boolean {
    try {
      execFileSync(resolveTreeSitterBinPath(), ["--version"], {
        stdio: "ignore",
        timeout: 10000,
      });
      return true;
    } catch {
      return false;
    }
  }

  function typescriptLib(): string {
    const entry = readdirSync(LIB_DIR).find((file) => file.startsWith("typescript."));
    if (!entry) throw new Error(`no compiled typescript grammar in ${LIB_DIR}`);
    return join(LIB_DIR, entry);
  }

  // The initial `tree-sitter build` compiles C grammar sources from scratch in a

  // fresh temp data dir (pinned by tests/preload.ts). On CI runners this can take

  // 10-30 s, so each test carries a generous per-test timeout. The first test

  // naturally warms the compiled artifact; the second benefits from the cache.

  describe.if(treeSitterAvailable())("compiled grammar reuse", () => {
    beforeEach(() => {
      _resetGrammarLibOptOut();
    });

    it("parses through a compiled artifact and does not rebuild it on the next call", () => {
      expect(parseFile(SOURCE, "greeter.ts").symbols.map((s) => s.name)).toContain("greet");

      const libPath = typescriptLib();
      const builtAt = statSync(libPath).mtimeMs;

      expect(parseFile(SOURCE, "greeter.ts").symbols.map((s) => s.name)).toContain("greet");
      expect(statSync(libPath).mtimeMs).toBe(builtAt);
    }, 120_000);

    it("rebuilds an artifact older than the grammar sources", () => {
      expect(parseFile(SOURCE, "greeter.ts").symbols.map((s) => s.name)).toContain("greet");

      // A plugin update ships new grammar packages; an artifact left over from the
      // previous version would otherwise keep parsing with the old grammar. The
      // epoch is used rather than a relative offset so the assertion does not
      // depend on how long ago node_modules was installed — npm and bun both stamp
      // grammar sources with the install time, which can be days old.
      const libPath = typescriptLib();
      utimesSync(libPath, new Date(0), new Date(0));

      expect(parseFile(SOURCE, "greeter.ts").symbols.map((s) => s.name)).toContain("greet");
      expect(statSync(libPath).mtimeMs).toBeGreaterThan(0);
    }, 120_000);
  });
});

describe("haskell-class-signatures.test.ts", () => {
  const source =
    "module Sample where\nclass Render a where\n render :: a -> String\n size :: a -> Int\nanswer x = x + 1\n";

  const filename = "classes.hs";

  describe("haskell-class-signatures", () => {
    test("native outlines retain the declaration and ordinary controls", () => {
      const file = parseFile(source, filename);
      expect(file.symbols.map((s) => s.name)).toEqual(["Render", "answer"]);
      expect(file.symbols[0].children?.map((s) => s.name)).toEqual(["render", "size"]);
      expect(formatFoldedView(file)).toContain("render");
    }, 120000);
  });

  test("retains default method implementations beside their declared signatures", () => {
    const source = 'class Render a where\n render :: a -> String\n render _ = "default"\n';
    const methods = parseFile(source, "defaults.hs").symbols[0].children;
    expect(methods?.map((s) => [s.name, s.lineStart])).toEqual([["render", 1]]);
    expect(methods?.[0].signature).toBe("render :: a -> String");
    expect(unfoldSymbol(source, "defaults.hs", "Render.render")).toContain('render _ = "default"');
  }, 120000);

  test("a local where binding does not implement the class signature", async () => {
    const source = "class C a where\n f :: a -> Int\n g x = f x\n   where\n    f _ = 42\n";
    const filename = "local.hs";
    const methods = parseFile(source, filename).symbols[0].children!;
    expect(methods.filter((symbol) => symbol.name === "f")).toHaveLength(1);
    expect(unfoldSymbol(source, filename, "C.f")).toContain("f :: a -> Int");
    expect(unfoldSymbol(source, filename, "C.f")).not.toContain("g x =");
    expect(unfoldSymbol(source, filename, "C.g.f")).toContain("f _ = 42");
    const dir = mkdtempSync(join(tmpdir(), "cm-haskell-local-"));
    try {
      writeFileSync(join(dir, filename), source);
      const result = await searchCodebase(dir, "C.f");
      expect(result.matchingSymbols.filter((symbol) => symbol.symbolName === "C.f")).toHaveLength(1);
      expect(result.matchingSymbols.find((symbol) => symbol.symbolName === "C.f")!.lineStart).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  test("a later class signature expands rather than reverses default implementation bounds", async () => {
    const source = "class C a where\n f _ = 42\n f :: a -> Int\n";
    const filename = "later.hs";
    const method = parseFile(source, filename).symbols[0].children![0];
    expect([method.lineStart, method.lineEnd]).toEqual([1, 2]);
    const unfolded = unfoldSymbol(source, filename, "C.f");
    expect(unfolded).toContain("f _ = 42");
    expect(unfolded).toContain("f :: a -> Int");
    const dir = mkdtempSync(join(tmpdir(), "cm-haskell-later-"));
    try {
      writeFileSync(join(dir, filename), source);
      const match = (await searchCodebase(dir, "C.f")).matchingSymbols.find((symbol) => symbol.symbolName === "C.f")!;
      expect(match.lineStart).toBeLessThanOrEqual(match.lineEnd);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  test("grouped and operator class signatures have independent search and unfold identities", async () => {
    const source = "class Render a where\n render, display :: a -> String\n (<>) :: a -> a -> a\n plain :: a -> Int\n";
    const filename = "grouped.hs";
    expect(parseFile(source, filename).symbols[0].children!.map((symbol) => symbol.name)).toEqual([
      "render",
      "display",
      "(<>)",
      "plain",
    ]);
    const dir = mkdtempSync(join(tmpdir(), "cm-haskell-grouped-"));
    try {
      writeFileSync(join(dir, filename), source);
      for (const [name, declaration] of [
        ["render", "render, display ::"],
        ["display", "render, display ::"],
        ["(<>)", "(<>) ::"],
      ]) {
        const match = (await searchCodebase(dir, name)).matchingSymbols.find(
          (symbol) => symbol.symbolName === `Render.${name}`,
        );
        expect(match).toBeDefined();
        expect(unfoldSymbol(source, filename, match!.symbolName)).toContain(declaration);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  test("separated class signatures unfold with their defaults without neighbouring methods", async () => {
    const sources = [
      "class C a where\n f :: a -> Int\n g :: a -> Int\n f _ = 1\n g _ = 2\n",
      "class C a where\n f _ = 1\n g :: a -> Int\n f :: a -> Int\n g _ = 2\n",
      "class C a where\n f :: a\n   -> Int\n g :: a -> Int\n f _ = 1\n g _ = 2\n",
    ];
    const dir = mkdtempSync(join(tmpdir(), "cm-haskell-separated-"));
    try {
      for (const source of sources) {
        const filename = "separated.hs";
        const methods = parseFile(source, filename).symbols[0].children!;
        expect(methods.map((method) => method.name)).toEqual(["f", "g"]);
        writeFileSync(join(dir, filename), source);
        for (const [name, other, value] of [
          ["f", "g", "1"],
          ["g", "f", "2"],
        ]) {
          const match = (await searchCodebase(dir, `C.${name}`)).matchingSymbols.find(
            (symbol) => symbol.symbolName === `C.${name}`,
          );
          expect(match).toBeDefined();
          const unfolded = unfoldSymbol(source, filename, match!.symbolName);
          expect(unfolded).toContain(`${name} :: a`);
          expect(unfolded).toContain(`${name} _ = ${value}`);
          expect(unfolded).not.toContain(`${other} :: a`);
          expect(unfolded).not.toContain(`${other} _ =`);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});

describe("interface-method-owners.test.ts", () => {
  const source = `interface Local {
  void reset();
}
interface Remote {
  void reset();
}`;

  describe("interface method ownership", () => {
    test("keeps interface methods inside their declared interface", () => {
      const symbols = parseFile(source, "Stores.java").symbols;
      expect(symbols.map((symbol) => symbol.name)).toEqual(["Local", "Remote"]);
      expect(symbols.map((symbol) => symbol.children?.map((child) => child.name))).toEqual([["reset"], ["reset"]]);
    }, 120000);
    test("unfolds a method by its interface owner", () => {
      const local = unfoldSymbol(source, "Stores.java", "Local.reset");
      const remote = unfoldSymbol(source, "Stores.java", "Remote.reset");
      expect(local).toContain("void reset();");
      expect(local).toContain("L2-2");
      expect(remote).toContain("void reset();");
      expect(remote).toContain("L5-5");
    }, 120000);
  });
});

describe("java-annotation-declarations.test.ts", () => {
  describe("Java annotation declarations", () => {
    for (const ending of ["\n", "\r\n"]) {
      test(`keeps the annotation declaration after array-valued meta-annotations (${JSON.stringify(ending)})`, () => {
        const source = [
          "@Target({",
          "  ElementType.TYPE, ElementType.METHOD",
          "})",
          "@Retention(RetentionPolicy.RUNTIME)",
          "public @interface Api {",
          "  String value();",
          "}",
        ].join(ending);
        const parsed = parseFile(source, "Api.java");
        expect(parsed.symbols[0]?.signature).toBe(
          "@Target({ ElementType.TYPE, ElementType.METHOD }) @Retention(RetentionPolicy.RUNTIME) public @interface Api",
        );
        expect(formatFoldedView(parsed)).toContain("public @interface Api");
        expect(parsed.symbols[0]?.signature).not.toContain("String value()");
        expect(unfoldSymbol(source, "Api.java", "Api")).toContain(source);
      }, 120000);
    }

    test("includes the full meta-annotated type header in native search results", async () => {
      const source = "@Target({ElementType.TYPE})\npublic @interface Api {\n  String value();\n}";
      const directory = mkdtempSync(join(tmpdir(), "owned-java-annotation-header-"));
      try {
        writeFileSync(join(directory, "Api.java"), source);
        const result = await searchCodebase(directory, "Api");
        const api = result.matchingSymbols.find((symbol) => symbol.symbolName === "Api");
        expect(api?.signature).toBe("@Target({ElementType.TYPE}) public @interface Api");
        expect(unfoldSymbol(source, "Api.java", api!.symbolName)).toContain(source);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }, 120000);

    test("retains a documented marker annotation as an interface", () => {
      const source = "/** Marks an owned API. */\npublic @interface Owned {}\nclass Adjacent {}";
      const parsed = parseFile(source, "Owned.java");
      expect(parsed.symbols.map((symbol) => [symbol.name, symbol.kind])).toEqual([
        ["Owned", "interface"],
        ["Adjacent", "class"],
      ]);
      expect(parsed.symbols[0].signature).toBe("public @interface Owned");
      expect(parsed.symbols[0].jsdoc).toContain("Marks an owned API");
      expect(formatFoldedView(parsed)).toContain("public @interface Owned");
      const unfolded = unfoldSymbol(source, "Owned.java", "Owned");
      expect(unfolded).toContain("public @interface Owned {}");
      expect(unfolded).not.toContain("class Adjacent");
    }, 120000);

    test("keeps element signatures including defaults containing braces and annotations", () => {
      const declarations = [
        "String value();",
        "boolean enabled() default true;",
        "Class<?> owner() default Object.class;",
        "Mode mode() default Mode.SAFE;",
        'String[] tags() default {"fast", "safe"};',
        'Nested nested() default @Nested("ready");',
      ];
      const source = ["public @interface Api {", ...declarations.map((line) => "  " + line), "}"].join("\n");
      const api = parseFile(source, "Api.java").symbols[0];
      expect(api?.name).toBe("Api");
      expect(api?.children?.map((symbol) => symbol.kind)).toEqual(declarations.map(() => "method"));
      expect(api?.children?.map((symbol) => symbol.signature)).toEqual(declarations);
      const tags = unfoldSymbol(source, "Api.java", "Api.tags");
      expect(tags).toContain('String[] tags() default {"fast", "safe"};');
      expect(tags).not.toContain("Nested nested()");
      const nested = unfoldSymbol(source, "Api.java", "Api.nested");
      expect(nested).toContain('Nested nested() default @Nested("ready");');
      expect(nested).not.toContain("String[] tags()");
    }, 120000);

    test("gives equal-named elements their nearest annotation owner", () => {
      const source = [
        "class Envelope {",
        "  @interface Local {",
        '    String value() default "local";',
        "  }",
        "  @interface Remote {",
        '    String value() default "remote";',
        "  }",
        '  String value() { return "method"; }',
        "}",
      ].join("\n");
      const envelope = parseFile(source, "Envelope.java").symbols[0];
      expect(envelope.children?.map((symbol) => symbol.name)).toEqual(["Local", "Remote", "value"]);
      expect(envelope.children?.slice(0, 2).map((symbol) => symbol.children?.map((child) => child.name))).toEqual([
        ["value"],
        ["value"],
      ]);
      const local = unfoldSymbol(source, "Envelope.java", "Envelope.Local.value");
      expect(local).toContain('default "local";');
      expect(local).not.toContain('default "remote";');
      expect(unfoldSymbol(source, "Envelope.java", "Envelope.Remote.value")).toContain('default "remote";');
      expect(unfoldSymbol(source, "Envelope.java", "Envelope.value")).toContain('return "method";');
    }, 120000);

    test("keeps nested ordinary types and methods inside their annotation", () => {
      const source = [
        "@interface Api {",
        "  enum Mode { SAFE }",
        "  class Helper {",
        '    String describe() { return "owned helper"; }',
        "  }",
        "  @interface Detail { String label(); }",
        "  Mode mode() default Mode.SAFE;",
        "}",
      ].join("\n");
      const api = parseFile(source, "Api.java").symbols[0];
      expect(api?.name).toBe("Api");
      expect(api?.children?.map((symbol) => [symbol.name, symbol.kind])).toEqual([
        ["Mode", "enum"],
        ["Helper", "class"],
        ["Detail", "interface"],
        ["mode", "method"],
      ]);
      expect(unfoldSymbol(source, "Api.java", "Api.Helper.describe")).toContain("owned helper");
      expect(unfoldSymbol(source, "Api.java", "Api.Detail.label")).toContain("String label();");
    }, 120000);

    test("retains multiline defaults and native columns after Unicode text", () => {
      const source = [
        "/* 配置 😀 */ public @interface Labels {",
        "  /** Ordered labels. */",
        "  String[] value() default {",
        '    "alpha  beta",',
        '    "路由"',
        "  };",
        "  String next();",
        "}",
      ].join("\n");
      const labels = parseFile(source, "Labels.java").symbols[0];
      expect(labels?.signature).toBe("public @interface Labels");
      expect(labels?.children?.[0].signature).toBe('String[] value() default { "alpha  beta", "路由" };');
      expect(labels?.children?.[0].jsdoc).toContain("Ordered labels");
      const unfolded = unfoldSymbol(source, "Labels.java", "Labels.value");
      expect(unfolded).toContain('"alpha  beta",\n    "路由"\n  };');
      expect(unfolded).not.toContain("String next();");
    }, 120000);

    test("returns independently unfoldable annotation elements through native batched search", async () => {
      const sources = {
        "Headers.java": 'class Headers {\n  @interface Route {\n    String value() default "route";\n  }\n}',
        "Metric.java": '@interface Metric {\n  String value() default "metric";\n}',
      };
      const directory = mkdtempSync(join(tmpdir(), "owned-java-annotations-"));
      try {
        for (const [name, source] of Object.entries(sources)) writeFileSync(join(directory, name), source);
        const result = await searchCodebase(directory, "value");
        expect(result.matchingSymbols.map((symbol) => symbol.symbolName).sort()).toEqual([
          "Headers.Route.value",
          "Metric.value",
        ]);
        for (const symbol of result.matchingSymbols) {
          const source = sources[symbol.filePath as keyof typeof sources];
          expect(source).toBeDefined();
          const unfolded = unfoldSymbol(source, symbol.filePath, symbol.symbolName);
          expect(unfolded).toContain(symbol.symbolName === "Metric.value" ? 'default "metric";' : 'default "route";');
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }, 120000);

    test("does not mistake annotation uses for new declarations or elements", () => {
      const source = '@Owned(value = "type")\nclass Consumer {\n  @Owned(value = "method")\n  void run() {}\n}';
      const symbols = parseFile(source, "Consumer.java").symbols;
      expect(symbols.map((symbol) => symbol.name)).toEqual(["Consumer"]);
      expect(symbols[0].children?.map((symbol) => symbol.name)).toEqual(["run"]);
      expect(unfoldSymbol(source, "Consumer.java", "Consumer.run")).toContain("void run() {}");
    }, 120000);

    test("keeps ordinary interfaces, classes, records and constructors unchanged", () => {
      const source = "interface Plain { void run(); }\nclass Impl { Impl() {} void run() {} }\nrecord Point(int x) {}";
      const symbols = parseFile(source, "Plain.java").symbols;
      expect(symbols.map((symbol) => [symbol.name, symbol.kind])).toEqual([
        ["Plain", "interface"],
        ["Impl", "class"],
        ["Point", "class"],
      ]);
      expect(symbols[0].children?.map((symbol) => symbol.name)).toEqual(["run"]);
      expect(symbols[1].children?.map((symbol) => symbol.name)).toEqual(["Impl()", "run"]);
    }, 120000);
  });
});

describe("java-constructors.test.ts", () => {
  const SOURCE =
    "class Counter {\n  public Counter(int initial) {\n    System.out.println(initial);\n  }\n  int increment() { return 1; }\n}";

  describe("Java constructor outlines", () => {
    test("captures a constructor beside its class instance methods", () => {
      const parsed = parseFile(SOURCE, "Counter.java");
      expect(parsed.symbols.map((symbol) => symbol.name)).toEqual(["Counter"]);
      expect(parsed.symbols[0].children?.map((symbol) => symbol.name)).toEqual(["Counter(int initial)", "increment"]);
      const constructor = parsed.symbols[0].children?.[0];
      expect(constructor?.kind).toBe("method");
      expect(constructor?.lineStart).toBe(1);
      expect(constructor?.lineEnd).toBe(3);
      expect(formatFoldedView(parsed)).toContain("public Counter(int initial)");
    }, 120000);

    test("retains each overloaded constructor with its own source range", () => {
      const source = "class Counter {\n  Counter() {}\n  Counter(int initial) {}\n}";
      const constructors = parseFile(source, "Counter.java").symbols[0].children;
      expect(constructors?.map((symbol) => [symbol.name, symbol.lineStart])).toEqual([
        ["Counter()", 1],
        ["Counter(int initial)", 2],
      ]);
    }, 120000);

    test("native batched search includes the constructor result", async () => {
      const dir = mkdtempSync(join(tmpdir(), "claude-mem-java-constructor-"));
      try {
        writeFileSync(join(dir, "Counter.java"), SOURCE);
        const result = await searchCodebase(dir, "Counter");
        expect(
          result.matchingSymbols.find((symbol) => symbol.symbolName === "Counter.Counter(int initial)")?.kind,
        ).toBe("method");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120000);
  });

  test("unfolds overloaded constructors independently of the class name", () => {
    const source = "class Counter {\n  Counter() { noArgs(); }\n  Counter(int initial) { withArgs(initial); }\n}";
    expect(unfoldSymbol(source, "Counter.java", "Counter")).toContain("class Counter");
    expect(unfoldSymbol(source, "Counter.java", "Counter()")).toContain("noArgs()");
    expect(unfoldSymbol(source, "Counter.java", "Counter()")).not.toContain("withArgs");
    expect(unfoldSymbol(source, "Counter.java", "Counter(int initial)")).toContain("withArgs(initial)");
    expect(unfoldSymbol(source, "Counter.java", "Counter(int initial)")).not.toContain("noArgs");
  }, 120000);
});

describe("java-method-overloads.test.ts", () => {
  const SOURCE = `class Converter {
  int convert(int value) { return value + 1; }
  String convert(String value) { return value.trim(); }
  void reset() {}
}`;

  test("assigns distinct identities to sibling Java method overloads", () => {
    const methods = parseFile(SOURCE, "Converter.java").symbols[0].children;
    expect(methods?.map((method) => method.name)).toEqual(["convert(int value)", "convert(String value)", "reset"]);
    expect(methods?.map((method) => method.lineStart)).toEqual([1, 2, 3]);
  }, 120000);

  test("unfolds each overload by its returned identity and preserves the old bare lookup", () => {
    expect(unfoldSymbol(SOURCE, "Converter.java", "Converter.convert(int value)")).toContain("return value + 1");
    const stringBody = unfoldSymbol(SOURCE, "Converter.java", "Converter.convert(String value)");
    expect(stringBody).toContain("return value.trim()");
    expect(stringBody).not.toContain("value + 1");
    expect(unfoldSymbol(SOURCE, "Converter.java", "convert(String value)")).toBe(stringBody);
    expect(unfoldSymbol(SOURCE, "Converter.java", "Converter.convert")).toContain("return value + 1");
    expect(unfoldSymbol(SOURCE, "Converter.java", "convert")).toContain("return value + 1");
  }, 120000);

  test("round trips both real search results to the corresponding method bodies", async () => {
    const directory = mkdtempSync(join(tmpdir(), "java-method-overloads-"));
    try {
      writeFileSync(join(directory, "Converter.java"), SOURCE);
      const result = await searchCodebase(directory, "convert");
      const methods = result.matchingSymbols.filter((symbol) => symbol.kind === "method");
      expect(methods.map((method) => method.symbolName)).toEqual([
        "Converter.convert(int value)",
        "Converter.convert(String value)",
      ]);
      for (const method of methods) {
        const body = unfoldSymbol(SOURCE, "Converter.java", method.symbolName);
        expect(body).toContain(method.symbolName.includes("String") ? "value.trim()" : "value + 1");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 120000);

  test("retains native multiline parameter lists on bodyless overloads", () => {
    const source = `interface Reader {
  String read(int index);
  String read(
    java.util.List<String> names,
    String... defaults
  );
}`;
    const methods = parseFile(source, "Reader.java").symbols[0].children;
    expect(methods?.map((method) => method.name)).toEqual([
      "read(int index)",
      "read( java.util.List<String> names, String... defaults )",
    ]);
    expect(unfoldSymbol(source, "Reader.java", `Reader.${methods?.[1].name}`)).toContain("String... defaults");
  }, 120000);

  test("leaves same-named methods in separate owners and existing constructors unchanged", () => {
    const source = `class Outer {
  Outer() {}
  Outer(int seed) {}
  void reset() {}
  class Inner { void reset() {} }
}`;
    const outer = parseFile(source, "Outer.java").symbols[0];
    expect(outer.children?.map((method) => method.name)).toEqual(["Outer()", "Outer(int seed)", "reset", "Inner"]);
    expect(outer.children?.[3].children?.map((method) => method.name)).toEqual(["reset"]);
    expect(unfoldSymbol(source, "Outer.java", "Outer")).toContain("class Outer");
    expect(unfoldSymbol(source, "Outer.java", "Outer.Outer(int seed)")).toContain("Outer(int seed)");
    expect(unfoldSymbol(source, "Outer.java", "Outer.Inner.reset")).toContain("void reset()");
  }, 120000);

  test("distinguishes a same-named method overload from the constructor", async () => {
    const source = `class Foo {
  Foo(int x) { System.out.println("constructor"); }
  void Foo(int x) { System.out.println("integer method"); }
  void Foo(String x) { System.out.println("string method"); }
}`;
    const methods = parseFile(source, "Foo.java").symbols[0].children!;
    expect(methods.map((method) => method.name)).toEqual(["Foo(int x)", "method Foo(int x)", "Foo(String x)"]);
    const directory = mkdtempSync(join(tmpdir(), "java-constructor-method-"));
    try {
      writeFileSync(join(directory, "Foo.java"), source);
      const result = await searchCodebase(directory, "Foo");
      const hits = result.matchingSymbols
        .filter((symbol) => symbol.kind === "method")
        .sort((a, b) => a.lineStart - b.lineStart);
      expect(hits.map((hit) => hit.symbolName)).toEqual([
        "Foo.Foo(int x)",
        "Foo.method Foo(int x)",
        "Foo.Foo(String x)",
      ]);
      for (const [index, hit] of hits.entries()) {
        const body = unfoldSymbol(source, "Foo.java", hit.symbolName);
        expect(body).toContain(['"constructor"', '"integer method"', '"string method"'][index]);
      }
      expect(unfoldSymbol(source, "Foo.java", "Foo.Foo")).toContain('"integer method"');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 120000);
});

describe("java-records.test.ts", () => {
  const source =
    "record Point(int x, int y) {\n  int total() { return x + y; }\n}\nclass Plain {\n  void regular() {}\n}\n";

  const filename = "records.java";

  describe("java-records", () => {
    test("native outlines retain the declaration and ordinary controls", () => {
      const file = parseFile(source, filename);
      expect(file.symbols.map((s) => s.name)).toEqual(["Point", "Plain"]);
      expect(file.symbols[0].children?.map((s) => s.name)).toEqual(["total"]);
      expect(formatFoldedView(file)).toContain("total");
    }, 120000);
  });

  test("keeps nested record methods with their nearest record owner", () => {
    const source = "class Outer {\n record Inner(int value) {\n int read() { return value; }\n }\n}";
    const outer = parseFile(source, "nested.java").symbols[0];
    expect(outer.children?.map((s) => s.name)).toEqual(["Inner"]);
    expect(outer.children?.[0].children?.map((s) => s.name)).toEqual(["read"]);
    expect(unfoldSymbol(source, "nested.java", "Outer.Inner.read")).toContain("return value;");
  }, 120000);
});

describe("kotlin-constructors.test.ts", () => {
  const source =
    "class Widget {\n constructor(size: Int) { println(size) }\n constructor(label: String) { println(label) }\n fun render() {}\n}\n";

  const filename = "constructors.kt";

  describe("kotlin-constructors", () => {
    test("native outlines retain the declaration and ordinary controls", () => {
      const file = parseFile(source, filename);
      expect(file.symbols[0].children?.map((s) => s.name)).toEqual([
        "constructor(size: Int)",
        "constructor(label: String)",
        "render",
      ]);
      expect(formatFoldedView(file)).toContain("constructor(label");
    }, 120000);
  });

  test("preserves multiline parameters and constructor delegation", () => {
    const source =
      "class Widget(val size: Int) {\n constructor(\n label: String,\n extra: Int\n ) : this(extra) { println(label) }\n}";
    expect(parseFile(source, "delegation.kt").symbols[0].children?.map((s) => s.name)).toEqual([
      "constructor( label: String, extra: Int )",
    ]);
    expect(unfoldSymbol(source, "delegation.kt", "Widget.constructor( label: String, extra: Int )")).toContain(
      "this(extra)",
    );
  }, 120000);
});

describe("language-map.test.ts", () => {
  describe("language-map", () => {
    it("maps extensions to smart-file-read languages", () => {
      expect(detectLanguage("/repo/src/handler.ts")).toBe("typescript");
      expect(detectLanguage("/repo/docs/guide.md")).toBe("markdown");
      expect(LANG_MAP[".yaml"]).toBe("yaml");
      expect(detectLanguage("/repo/src/Counter.pas")).toBe("pascal");
      expect(detectLanguage("/repo/src/App.dpr")).toBe("pascal");
      expect(detectLanguage("/repo/src/Counter.pp")).toBe("pascal");
    });

    it("answers unknown for an extension it has no grammar for", () => {
      expect(detectLanguage("/repo/package.json")).toBe("unknown");
      expect(detectLanguage("/repo/Makefile")).toBe("unknown");
      // .inc is shared by PHP, C and assembler includes; parsing them as Pascal
      // would return wrong symbols instead of the honest plain-text fallback.
      expect(detectLanguage("/repo/include/config.inc")).toBe("unknown");
    });

    it("matches extensions case-insensitively", () => {
      expect(detectLanguage("/repo/tools/build.PY")).toBe("python");
    });

    it("search scans every mapped extension without native symbol extraction", async () => {
      const dir = mkdtempSync(join(tmpdir(), "claude-mem-search-extensions-"));
      try {
        const extensions = Object.keys(LANG_MAP);
        for (const extension of extensions) writeFileSync(join(dir, `probe${extension}`), "probe");
        const result = await searchCodebase(dir, "probe", {
          skipSymbolExtraction: true,
        });
        expect(result.totalFilesScanned).toBe(extensions.length);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("large-query-batch.test.ts", () => {
  // One TypeScript batch of 100 files × 100 exported functions prints about

  // 3 MiB of captures with the plain function and export patterns alone, past

  // the 1 MiB stdout buffer execFileSync allows by default. Overflowing it used

  // to drop every symbol in the batch and opt the language out of its compiled

  // grammar.

  test("a language batch with more than 1 MiB of captures keeps every symbol", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-large-query-batch-"));
    const functionNames = (fileIndex: number) => Array.from({ length: 100 }, (_, index) => `f_${fileIndex}_${index}`);
    try {
      const files = Array.from({ length: 100 }, (_, fileIndex) => {
        const relativePath = `module-${fileIndex}.ts`;
        const content =
          functionNames(fileIndex)
            .map((name) => `export function ${name}() { return "${name} body"; }`)
            .join("\n") + "\n";
        const absolutePath = join(dir, relativePath);
        writeFileSync(absolutePath, content);
        return { relativePath, absolutePath, content };
      });
      const parsed = parseFilesBatch(files);
      for (const [fileIndex, file] of files.entries()) {
        expect(parsed.get(file.relativePath)!.symbols.map((symbol) => symbol.name)).toEqual(functionNames(fileIndex));
      }
      const match = (await searchCodebase(dir, "f_99_99")).matchingSymbols.find(
        (symbol) => symbol.symbolName === "f_99_99",
      );
      expect(match).toBeDefined();
      expect(unfoldSymbol(files[99].content, files[99].relativePath, match!.symbolName)).toContain("f_99_99 body");
    } finally {
      _resetGrammarLibOptOut();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});

describe("lua-function-values.test.ts", () => {
  const source =
    'local handler = function(value)\n return value + 1\nend\nService.render = function()\n return "ok"\nend\nlocal function ordinary() return 1 end\n';

  const filename = "callbacks.lua";

  describe("lua-function-values", () => {
    test("native outlines retain the declaration and ordinary controls", () => {
      const file = parseFile(source, filename);
      expect(file.symbols.map((s) => s.name)).toEqual(["handler", "Service.render", "ordinary"]);
      expect(formatFoldedView(file)).toContain("render");
    }, 120000);
  });

  test("does not assign a function value to the wrong member of a multiple assignment", () => {
    const source =
      "local first, second = 1, function() return 2 end\nlocal third, fourth = function() return 3 end, 4\nlocal valid = function() return 5 end";
    expect(parseFile(source, "multiple.lua").symbols.map((s) => s.name)).toEqual(["valid"]);
  }, 120000);
});

describe("markdown-native-heading-levels.test.ts", () => {
  describe("native Markdown heading markers", () => {
    for (const indent of [0, 1, 2, 3]) {
      for (const level of [1, 2, 3, 4, 5, 6]) {
        test(`keeps level ${level} after ${indent} leading spaces`, () => {
          const source = `${" ".repeat(indent)}${"#".repeat(level)} Heading\n\nbody\n`;
          const headings = parseFile(source, "heading.md").symbols.filter((s) => s.kind === "section");
          expect(headings.map((s) => s.signature)).toEqual([`${"#".repeat(level)} Heading`]);
        }, 120000);
      }
    }

    for (const [source, expected] of [
      ["> ### Quoted\n>\n> body\n", "### Quoted"],
      ["- #### Listed\n\n  body\n", "#### Listed"],
      ["> Setext\n> ------\n>\n> body\n", "## Setext"],
      ["- Setext\n  ------\n\n  body\n", "## Setext"],
    ]) {
      test(`uses the parsed marker for ${JSON.stringify(source.split("\n")[0])}`, () => {
        expect(
          parseFile(source, "container.md")
            .symbols.filter((s) => s.kind === "section")
            .map((s) => s.signature),
        ).toEqual([expected]);
      }, 120000);
    }

    test("unfolds an indented section through its children and stops at its sibling", () => {
      const source =
        "# Root\n\nintro\n\n ## Branch\n\nbranch body\n\n   ### Leaf\n\nleaf body\n\n  ## Sibling\n\nsibling body\n\n# Next\n\nnext body";
      const branch = unfoldSymbol(source, "tree.md", "Branch");
      expect(branch).toContain("branch body");
      expect(branch).toContain("leaf body");
      expect(branch).not.toContain("Sibling");
      const root = unfoldSymbol(source, "tree.md", "Root");
      expect(root).toContain("sibling body");
      expect(root).not.toContain("# Next");
      const folded = formatFoldedView(parseFile(source, "tree.md"));
      expect(folded.split("\n").some((line) => line.startsWith("      ### Leaf"))).toBe(true);
    }, 120000);

    test("batched search retains the native level in its folded results", async () => {
      const dir = mkdtempSync(join(tmpdir(), "native-heading-levels-"));
      try {
        writeFileSync(join(dir, "guide.md"), "# Guide\n\n   ### Configuration\n\nconfiguration details\n");
        const result = await searchCodebase(dir, "Configuration");
        expect(result.matchingSymbols.find((s) => s.symbolName === "Configuration")?.signature).toBe(
          "### Configuration",
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120000);
  });
});

describe("multiline-symbol-names.test.ts", () => {
  const source = ".first,\n.second { color: red; }\n.plain { color: blue; }\n";

  const filename = "selectors.css";

  describe("multiline-symbol-names", () => {
    test("native outlines retain the declaration and ordinary controls", () => {
      const file = parseFile(source, filename);
      expect(file.symbols.map((s) => s.name)).toEqual([".first, .second", ".plain"]);
      expect(formatFoldedView(file)).toContain("second");
    }, 120000);
  });

  test("recovers UTF-8 selectors from native byte ranges", () => {
    const file = parseFile(".café,\n.second { color: red; }\n", "unicode.css");
    expect(file.symbols.map((s) => s.name)).toEqual([".café, .second"]);
  }, 120000);

  test("drops indentation and CRLF from multi-line names", async () => {
    const nested = parseFile(".card {\n  .title,\n    .subtitle { color: red; }\n}\n", "nested.scss");
    expect(nested.symbols.map((s) => s.name)).toEqual([".card", ".title, .subtitle"]);
    const media = parseFile("@media (min-width: 1px) {\n\t.title,\n\t.subtitle { color: red; }\n}\n", "media.css");
    expect(media.symbols[0].children?.map((s) => s.name)).toEqual([".title, .subtitle"]);
    const crlf = ".first,\r\n.second { color: red; }\r\n.plain { color: blue; }\r\n";
    expect(parseFile(crlf, "crlf.css").symbols.map((s) => s.name)).toEqual([".first, .second", ".plain"]);
    const dir = mkdtempSync(join(tmpdir(), "cm-multiline-symbol-names-crlf-"));
    try {
      writeFileSync(join(dir, "crlf.css"), crlf);
      const match = (await searchCodebase(dir, "second")).matchingSymbols.find(
        (s) => s.symbolName === "\\.first, \\.second",
      );
      expect(match).toBeDefined();
      expect(unfoldSymbol(crlf, "crlf.css", match!.symbolName)).toContain("color: red;");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  test("keeps inline code in markdown heading names", () => {
    const file = parseFile("## The `foo` API\n\nBody.\n", "api.md");
    expect(file.symbols.map((s) => s.name)).toEqual(["The `foo` API"]);
    expect(formatFoldedView(file)).toContain("## The `foo` API");
  }, 120000);

  test("names a zero-width recovered name anonymous", () => {
    const file = parseFile("{ color: red; }\n.plain { color: blue; }\n", "missing.css");
    expect(file.symbols.map((s) => s.name)).toEqual(["anonymous", ".plain"]);
  }, 120000);
});

describe("pascal-case-identities.test.ts", () => {
  describe("Pascal routine identity ignores identifier case", () => {
    for (const header of [
      "procedure tCOUNTER.Reset;",
      "procedure TCounter.rESET;",
      "PROCEDURE TCounter.Reset;",
      "PrOcEdUrE tCOUNTER.rESET;",
    ]) {
      test(`attaches the implementation for ${header}`, () => {
        const source = `unit Counter;
interface
type
  TCounter = class
    procedure Reset;
  end;
implementation
${header}
begin
  WriteLn('Reset Body');
end;
end.`;
        const parsed = parseFile(source, "Counter.pas");
        expect(parsed.symbols.map((symbol) => symbol.name)).toEqual(["TCounter"]);
        const members = parsed.symbols[0].children ?? [];
        expect(members.map((symbol) => [symbol.name, symbol.kind, symbol.lineStart, symbol.lineEnd])).toEqual([
          ["Reset", "method", 7, 10],
        ]);
        expect(members[0].signature).toBe(header.replace(/tCounter\./i, ""));
        expect(unfoldSymbol(source, "Counter.pas", "TCounter.Reset")).toContain("WriteLn('Reset Body');");
      }, 120000);
    }

    test("merges standalone declarations with case-varied parameter and type names", () => {
      const source = `unit Standalone;
interface
procedure Ping(Value: Integer);
implementation
PROCEDURE pING(vALUE: iNTEGER);
begin
  WriteLn(vALUE);
end;
end.`;
      const roots = parseFile(source, "Standalone.pas").symbols;
      expect(roots.map((symbol) => [symbol.name, symbol.kind, symbol.lineStart, symbol.lineEnd])).toEqual([
        ["pING", "function", 4, 7],
      ]);
      expect(roots[0].signature).toBe("PROCEDURE pING(vALUE: iNTEGER);");
      expect(unfoldSymbol(source, "Standalone.pas", "pING")).toContain("WriteLn(vALUE);");
    }, 120000);

    test("preserves distinct overload types while matching their case-varied headers", () => {
      const source = `unit Overloads;
interface
type
  TThing = class
    procedure Run(A: Integer); overload;
    procedure Run(A: String); overload;
  end;
implementation
procedure tTHING.rUN(a: iNTEGER);
begin
  WriteLn(a + 1);
end;
PROCEDURE TTHING.RUN(A: STRING);
begin
  WriteLn(A + '!');
end;
end.`;
      const roots = parseFile(source, "Overloads.pas").symbols;
      expect(roots.map((symbol) => symbol.name)).toEqual(["TThing"]);
      expect((roots[0].children ?? []).map((symbol) => [symbol.name, symbol.lineStart, symbol.lineEnd])).toEqual([
        ["Run", 8, 11],
        ["Run", 12, 15],
      ]);
    }, 120000);

    test("attaches advanced-record methods without changing their displayed names", () => {
      const source = `unit Records;
interface
type
  TRecord = record
    procedure Reset;
  end;
implementation
PROCEDURE trecord.reset;
begin
  WriteLn('Record Body');
end;
end.`;
      const roots = parseFile(source, "Records.pas").symbols;
      expect(roots.map((symbol) => symbol.name)).toEqual(["TRecord"]);
      expect((roots[0].children ?? []).map((symbol) => symbol.name)).toEqual(["Reset"]);
      expect(unfoldSymbol(source, "Records.pas", "TRecord.Reset")).toContain("WriteLn('Record Body');");
    }, 120000);
  });
});

describe("pascal-outline.test.ts", () => {
  const SOURCE = `unit Counter;
interface
type
  TCounter = class
  private
    FValue: Integer;
  public
    procedure Reset;
    function Value: Integer;
    property Total: Integer read FValue;
  end;
implementation
procedure TCounter.Reset;
begin
  FValue := 0;
end;
function TCounter.Value: Integer;
begin
  Result := FValue;
end;
end.`;

  describe("Delphi/Pascal outlines", () => {
    test("nests class members and attaches implementation bodies to them", () => {
      const parsed = parseFile(SOURCE, "Counter.pas");
      expect(parsed.language).toBe("pascal");
      expect(parsed.symbols.map((symbol) => symbol.name)).toEqual(["TCounter"]);

      const members = parsed.symbols[0].children ?? [];
      expect(members.map((symbol) => [symbol.name, symbol.kind])).toEqual([
        ["Reset", "method"],
        ["Value", "method"],
        ["Total", "property"],
      ]);

      const reset = members.find((symbol) => symbol.name === "Reset");
      expect(reset?.lineStart).toBe(12);
      expect(reset?.lineEnd).toBe(15);

      const value = members.find((symbol) => symbol.name === "Value");
      expect(value?.lineStart).toBe(16);
      expect(value?.lineEnd).toBe(19);

      const view = formatFoldedView(parsed);
      expect(view).toContain("TCounter");
      expect(view).toContain("Reset");
      expect(view).toContain("property Total");
    }, 120000);

    test("unfolds the implementation rather than the class declaration", () => {
      const reset = unfoldSymbol(SOURCE, "Counter.pas", "TCounter.Reset");
      expect(reset).toContain("FValue := 0;");
      expect(reset).not.toContain("Result := FValue;");
    }, 120000);

    test("keeps overloaded methods separate and gives each its own body", () => {
      const source = `unit Overloads;
interface
type
  TThing = class
    procedure Run;
    procedure Run(Step: Integer);
  end;
implementation
procedure TThing.Run;
begin
  Run(1);
end;
procedure TThing.Run(Step: Integer);
begin
  WriteLn(Step);
end;
end.`;
      const members = parseFile(source, "Overloads.pas").symbols[0].children ?? [];
      expect(members.map((symbol) => [symbol.name, symbol.lineStart, symbol.lineEnd])).toEqual([
        ["Run", 8, 11],
        ["Run", 12, 15],
      ]);
    }, 120000);

    test("merges a standalone interface declaration with its implementation", () => {
      const source = `unit Standalone;
interface
procedure Ping(A: Integer);
implementation
procedure Ping(A: Integer);
begin
  WriteLn(A);
end;
end.`;
      const roots = parseFile(source, "Standalone.pas").symbols;
      expect(roots.map((symbol) => [symbol.name, symbol.kind, symbol.lineStart, symbol.lineEnd])).toEqual([
        ["Ping", "function", 4, 7],
      ]);
    }, 120000);

    test("keeps overloads that differ only in a later parameter group apart", () => {
      const source = `unit LaterParams;
interface
type
  TThing = class
    procedure Run(A: Integer; B: Integer); overload;
    procedure Run(A: Integer; B: String); overload;
  end;
procedure Walk(A: Integer; B: Integer); overload;
procedure Walk(A: Integer; B: String); overload;
implementation
procedure TThing.Run(A: Integer; B: Integer);
begin
  WriteLn(B + 1);
end;
procedure TThing.Run(A: Integer; B: String);
begin
  WriteLn(B);
end;
procedure Walk(A: Integer; B: Integer);
begin
  WriteLn(B + 2);
end;
procedure Walk(A: Integer; B: String);
begin
  WriteLn(B + '!');
end;
end.`;
      const roots = parseFile(source, "LaterParams.pas").symbols;
      const members = roots.find((symbol) => symbol.name === "TThing")?.children ?? [];
      expect(members.map((symbol) => [symbol.name, symbol.lineStart, symbol.lineEnd])).toEqual([
        ["Run", 10, 13],
        ["Run", 14, 17],
      ]);
      const walks = roots.filter((symbol) => symbol.name === "Walk");
      expect(walks.map((symbol) => [symbol.kind, symbol.lineStart, symbol.lineEnd])).toEqual([
        ["function", 18, 21],
        ["function", 22, 25],
      ]);
    }, 120000);

    test("attaches advanced-record method bodies to the record member", () => {
      const source = `unit Records;
interface
type
  TRec = record
    Count: Integer;
    procedure Reset;
  end;
implementation
procedure TRec.Reset;
begin
  Count := 0;
end;
end.`;
      const roots = parseFile(source, "R.pas").symbols;
      expect(roots.map((symbol) => symbol.name)).toEqual(["TRec"]);
      const reset = unfoldSymbol(source, "R.pas", "TRec.Reset");
      expect(reset).toContain("Count := 0;");
    }, 120000);

    test("queries through the compiled grammar library, not a per-call rebuild", () => {
      // The grammar exports tree_sitter_delphi, so `--lang-name pascal` would not
      // bind and every Pascal call would recompile the 6 MB parser.c (#3926).
      _resetGrammarLibOptOut();
      expect(parseFile(SOURCE, "Counter.pas").symbols.map((symbol) => symbol.name)).toEqual(["TCounter"]);
      expect(_isGrammarLibOptedOut("pascal")).toBe(false);
    }, 120000);

    test("native batched search finds a class method by qualified name", async () => {
      const dir = mkdtempSync(join(tmpdir(), "claude-mem-pascal-outline-"));
      try {
        writeFileSync(join(dir, "Counter.pas"), SOURCE);
        const result = await searchCodebase(dir, "Reset");
        expect(result.matchingSymbols.find((symbol) => symbol.symbolName === "TCounter.Reset")?.kind).toBe("method");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120000);
  });
});

describe("php-enums.test.ts", () => {
  const source =
    '<?php\nenum Status: string {\n case Ready = "ready";\n public function label(): string { return $this->value; }\n}\nclass Plain {}\n';

  const filename = "status.php";

  describe("php-enums", () => {
    test("native outlines retain the declaration and ordinary controls", () => {
      const file = parseFile(source, filename);
      expect(file.symbols.map((s) => s.name)).toEqual(["Status", "Plain"]);
      expect(file.symbols[0].kind).toBe("enum");
      expect(file.symbols[0].children?.map((s) => s.name)).toEqual(["label"]);
      expect(formatFoldedView(file)).toContain("label");
    }, 120000);
  });

  test("distinguishes identical method names on separate PHP enums", () => {
    const source =
      '<?php\nenum First {\n case One;\n function label() { return "first"; }\n}\nenum Second {\n case Two;\n function label() { return "second"; }\n}';
    expect(parseFile(source, "enums.php").symbols.map((s) => s.children?.map((c) => c.name))).toEqual([
      ["label"],
      ["label"],
    ]);
    expect(unfoldSymbol(source, "enums.php", "Second.label")).toContain('return "second";');
    expect(unfoldSymbol(source, "enums.php", "Second.label")).not.toContain('return "first";');
  }, 120000);
});

describe("python-decorator-ranges.test.ts", () => {
  const source = "@configure(\n value=1,\n)\ndef answer():\n return 42\n";

  const filename = "decorated.py";

  describe("python-decorator-ranges", () => {
    test("reproduces the native production behavior", () => {
      const file = parseFile(source, filename);
      expect(file.symbols.map((s) => s.name)).toEqual(["answer"]);
      expect(unfoldSymbol(source, filename, "answer")).toContain("@configure(\n value=1,\n)");
    }, 120000);
  });

  test("preserves stacked class and method decorators without changing plain definitions", () => {
    const source =
      '@outer(\n  value=1,\n)\n@inner\nclass Service:\n @staticmethod\n @configure(\n  flag=True,\n )\n def run():\n  return "owned"\n\ndef plain():\n return "plain"';
    const file = parseFile(source, "stacked.py");
    expect(file.symbols.map((s) => s.name)).toEqual(["Service", "plain"]);
    expect(file.symbols[0].lineStart).toBe(0);
    expect(file.symbols[0].children?.[0].lineStart).toBe(5);
    expect(unfoldSymbol(source, "stacked.py", "Service.run")).toContain("@staticmethod\n @configure(");
    expect(unfoldSymbol(source, "stacked.py", "Service.run")).not.toContain("@outer");
    expect(unfoldSymbol(source, "stacked.py", "plain")).toContain('return "plain"');
  }, 120000);
});

describe("python-docstring-statements.test.ts", () => {
  const source = [
    'def inline(): """Cobalt inline summary."""; return "unrelated return"',
    "",
    "def short():",
    '    "Amber short summary."',
    '    return "unrelated return"',
    "",
    "class Tiny: 'Ivory class summary.'",
    "",
    "class Owner:",
    "    def method(self): 'Jasper method summary.'; return 1",
    "",
    "def raw(): r'Saffron raw summary with \\d.'",
    "",
    'def unicode(): u"""Jade Unicode summary."""',
    "",
    "def wrapped(",
    "    value: int,",
    '): """Indigo wrapped summary."""; return value',
    "",
    "def commented():",
    "    # first comment",
    "    # second comment",
    '    """',
    "    Existing multiline summary.",
    '    """',
    "    return 2",
    "",
    "def concatenate():",
    '    """Existing concatenated""" " summary."',
    "",
    "def late():",
    "    value = 1",
    '    """Not documentation after an executable statement."""',
    "    return value",
    "",
    'def formatted(): f"""Not a docstring {1}."""',
    'def bytes_only(): b"""Not a text docstring."""',
    'def empty(): """"""; return 3',
  ].join("\n");

  describe("Python docstrings follow their native statement ranges", () => {
    for (const [name, summary] of [
      ["inline", "Cobalt inline summary."],
      ["short", "Amber short summary."],
      ["Tiny", "Ivory class summary."],
      ["raw", "Saffron raw summary with \\d."],
      ["unicode", "Jade Unicode summary."],
      ["wrapped", "Indigo wrapped summary."],
    ]) {
      test(`outlines retain the exact docstring of ${name}`, () => {
        const symbol = parseFile(source, "docs.py").symbols.find((item) => item.name === name)!;
        expect(symbol.jsdoc && docCommentSummary(symbol.jsdoc)).toBe(summary);
        expect(symbol.jsdoc).not.toContain("unrelated return");
      }, 120000);
    }

    test("method docstrings stay attached to their owning class", () => {
      const parsed = parseFile(source, "docs.py");
      const method = parsed.symbols
        .find((item) => item.name === "Owner")
        ?.children?.find((item) => item.name === "method");
      expect(method?.jsdoc && docCommentSummary(method.jsdoc)).toBe("Jasper method summary.");
      expect(formatFoldedView(parsed)).toContain("💬 Jasper method summary.");
    }, 120000);

    test("adjacent literals form one docstring without retaining their quote markers", () => {
      const symbol = parseFile(source, "docs.py").symbols.find((item) => item.name === "concatenate");
      expect(symbol?.jsdoc).toBe("Existing concatenated summary.");
    }, 120000);

    test("ordinary multiline docstrings and non-docstring controls retain their meaning", () => {
      const symbols = parseFile(source, "docs.py").symbols;
      const existing = symbols.find((item) => item.name === "commented")!;
      expect(existing.jsdoc && docCommentSummary(existing.jsdoc)).toBe("Existing multiline summary.");
      for (const name of ["late", "formatted", "bytes_only", "empty"]) {
        expect(symbols.find((item) => item.name === name)?.jsdoc).toBeUndefined();
      }
    }, 120000);

    test("smart search finds the documented definitions without indexing adjacent statements", async () => {
      const directory = mkdtempSync(join(tmpdir(), "cmem-docstring-statements-"));
      try {
        writeFileSync(join(directory, "docs.py"), source);
        for (const [query, name] of [
          ["cobalt", "inline"],
          ["amber", "short"],
          ["ivory", "Tiny"],
          ["jasper", "Owner.method"],
        ]) {
          const result = await searchCodebase(directory, query);
          expect(result.matchingSymbols.map((symbol) => symbol.symbolName)).toContain(name);
        }
        expect((await searchCodebase(directory, "unrelated")).matchingSymbols).toHaveLength(0);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }, 120000);
  });
});

describe("python-docstrings.test.ts", () => {
  const SOURCE = [
    "@dataclass",
    "class Point:",
    '    """A point in the plane."""',
    "    x: int",
    "",
    "def resize(",
    "    width: int,",
    "    height: int,",
    ") -> None:",
    '    """Resize the window."""',
    "",
    "def load():",
    '    """',
    "    Load the config.",
    '    """',
    "",
    "def pattern():",
    '    r"""Match \\d+ digits."""',
    "",
    "# A helper.",
    "def helper():",
    '    """Help."""',
    "",
    "@property",
    "def name(self):",
    "    pass",
    "",
    "@cached_property",
    "def size(self):",
    '    """"""',
    "    return 0",
  ].join("\n");

  describe("Python docstring summaries", () => {
    test("read the docstring of a definition wherever its body starts", () => {
      const outline = formatFoldedView(parseFile(SOURCE, "docs.py"));
      // after a decorator, after a multi-line signature, on the row after the
      // opening quotes, and in a raw docstring
      expect(outline).toContain("💬 A point in the plane.");
      expect(outline).toContain("💬 Resize the window.");
      expect(outline).toContain("💬 Load the config.");
      expect(outline).toContain("💬 Match \\d+ digits.");
      expect(outline).toContain("💬 Help.");
      expect(outline).not.toContain("💬 @dataclass");
      expect(outline).not.toContain("💬 # A helper.");
      // A definition without a docstring, or with an empty one, keeps the line above it.
      expect(outline).toContain("💬 @property");
      expect(outline).toContain("💬 @cached_property");
    }, 120000);

    test("search matches the docstring and still the decorator", async () => {
      const dir = mkdtempSync(join(tmpdir(), "claude-mem-python-docstrings-"));
      try {
        writeFileSync(join(dir, "docs.py"), SOURCE);
        const plane = await searchCodebase(dir, "plane");
        expect(plane.matchingSymbols.find((symbol) => symbol.symbolName === "Point")?.matchReason).toBe("jsdoc match");
        const config = await searchCodebase(dir, "config");
        expect(config.matchingSymbols.map((symbol) => symbol.symbolName)).toContain("load");
        const dataclass = await searchCodebase(dir, "dataclass");
        expect(dataclass.matchingSymbols.map((symbol) => symbol.symbolName)).toContain("Point");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120000);
  });
});

describe("ruby-qualified-containers.test.ts", () => {
  const source = `class App::Cache
  def reset
    cache_body
  end
end
module App::Helpers
  def self.find
    helpers_body
  end
end`;

  describe("Ruby qualified container declarations", () => {
    test("retains scoped class and module owners", () => {
      const symbols = parseFile(source, "cache.rb").symbols;
      expect(symbols.map((symbol) => symbol.name)).toEqual(["App::Cache", "App::Helpers"]);
      expect(symbols.map((symbol) => symbol.children?.map((child) => child.name))).toEqual([["reset"], ["self.find"]]);
    }, 120000);
    test("unfolds qualified instance and singleton identities", () => {
      expect(unfoldSymbol(source, "cache.rb", "App::Cache#reset")).toContain("cache_body");
      expect(unfoldSymbol(source, "cache.rb", "App::Helpers.find")).toContain("helpers_body");
    }, 120000);
  });

  test("keeps absolute Ruby class and module identities outside lexical ownership", () => {
    const source = `class Outer
  class ::App::Cache
    def reset
      absolute_cache_body
    end
  end
  module ::App::Helpers
    def self.find
      absolute_helpers_body
    end
  end
end`;
    expect(unfoldSymbol(source, "absolute.rb", "::App::Cache#reset")).toContain("absolute_cache_body");
    expect(unfoldSymbol(source, "absolute.rb", "::App::Helpers.find")).toContain("absolute_helpers_body");
    expect(unfoldSymbol(source, "absolute.rb", "Outer.::App::Cache#reset")).toBeNull();
  }, 120000);
});

describe("ruby-singleton-methods.test.ts", () => {
  const SOURCE = "class Counter\n  def self.reset\n    :reset\n  end\n  def increment\n    1\n  end\nend";

  describe("Ruby singleton method outlines", () => {
    test("captures class methods beside ordinary instance methods", () => {
      const parsed = parseFile(SOURCE, "counter.rb");
      expect(parsed.symbols.map((symbol) => symbol.name)).toEqual(["Counter"]);
      expect(parsed.symbols[0].children?.map((symbol) => symbol.name)).toEqual(["self.reset", "increment"]);
      expect(parsed.symbols[0].children?.map((symbol) => symbol.kind)).toEqual(["method", "method"]);
      expect(unfoldSymbol(SOURCE, "counter.rb", "self.reset")).toContain("def self.reset\n    :reset\n  end");
    }, 120000);

    test("captures a method defined on an explicit receiver outside a class", () => {
      const source = "def Counter.reset\n  :reset\nend";
      expect(parseFile(source, "receiver.rb").symbols.map((symbol) => symbol.name)).toEqual(["Counter.reset"]);
      expect(unfoldSymbol(source, "receiver.rb", "Counter.reset")).toContain(source);
    }, 120000);

    test("native batched search discovers the class method", async () => {
      const dir = mkdtempSync(join(tmpdir(), "claude-mem-ruby-singleton-"));
      try {
        writeFileSync(join(dir, "counter.rb"), SOURCE);
        const result = await searchCodebase(dir, "reset");
        expect(result.matchingSymbols.map((symbol) => symbol.symbolName)).toContain("Counter.reset");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120000);
  });

  test("distinguishes the same-named instance and singleton method", async () => {
    const source = "class Counter\n  def reset\n    :instance\n  end\n  def self.reset\n    :singleton\n  end\nend";
    const parsed = parseFile(source, "owned.rb");
    expect(parsed.symbols[0].children?.map((symbol) => symbol.name)).toEqual(["reset", "self.reset"]);
    expect(unfoldSymbol(source, "owned.rb", "reset")).toContain(":instance");
    expect(unfoldSymbol(source, "owned.rb", "self.reset")).toContain(":singleton");
    expect(unfoldSymbol(source, "owned.rb", "self.reset")).not.toContain(":instance");
    const dir = mkdtempSync(join(tmpdir(), "claude-mem-ruby-identities-"));
    try {
      writeFileSync(join(dir, "owned.rb"), source);
      const result = await searchCodebase(dir, "reset");
      expect(result.matchingSymbols.map((symbol) => symbol.symbolName)).toEqual(["Counter#reset", "Counter.reset"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  test("explicit receivers inside a class retain their actual receiver identity", async () => {
    const source =
      "class Counter\n  def Counter.reset\n    :explicit\n  end\n  def Other.reset\n    :other\n  end\nend";
    const dir = mkdtempSync(join(tmpdir(), "claude-mem-ruby-explicit-owner-"));
    try {
      writeFileSync(join(dir, "owned.rb"), source);
      const result = await searchCodebase(dir, "reset");
      expect(result.matchingSymbols.map((symbol) => symbol.symbolName).sort()).toEqual([
        "Counter.reset",
        "Other.reset",
      ]);
      expect(unfoldSymbol(source, "owned.rb", "Counter.reset")).toContain(":explicit");
      expect(unfoldSymbol(source, "owned.rb", "Other.reset")).toContain(":other");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  test("search identities round trip same-named instance and explicit singleton methods", async () => {
    const source =
      "class Counter\n  def reset\n    :instance\n  end\n  def Counter.reset\n    :explicit_singleton\n  end\nend";
    const dir = mkdtempSync(join(tmpdir(), "claude-mem-ruby-instance-singleton-"));
    try {
      writeFileSync(join(dir, "owned.rb"), source);
      const result = await searchCodebase(dir, "reset");
      expect(result.matchingSymbols.map((symbol) => symbol.symbolName)).toEqual(["Counter#reset", "Counter.reset"]);
      for (const match of result.matchingSymbols) {
        const unfolded = unfoldSymbol(source, "owned.rb", match.symbolName);
        const instance = match.lineStart === 1;
        expect(unfolded).toContain(instance ? ":instance" : ":explicit_singleton");
        expect(unfolded).not.toContain(instance ? ":explicit_singleton" : ":instance");
      }
      expect(unfoldSymbol(source, "owned.rb", "reset")).toContain(":instance");
      expect((await searchCodebase(dir, "Counter#reset")).matchingSymbols.map((symbol) => symbol.symbolName)).toEqual([
        "Counter#reset",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  test("a class name query matches the class, not every method under it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-mem-ruby-class-query-"));
    try {
      writeFileSync(join(dir, "counter.rb"), SOURCE);
      const result = await searchCodebase(dir, "Counter");
      expect(result.matchingSymbols.map((symbol) => symbol.symbolName)).toEqual(["Counter"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  test("methods defined inside class << self are class methods", async () => {
    const source = "class Counter\n  class << self\n    def build\n      :built\n    end\n  end\nend";
    const dir = mkdtempSync(join(tmpdir(), "claude-mem-ruby-singleton-class-"));
    try {
      writeFileSync(join(dir, "counter.rb"), source);
      const result = await searchCodebase(dir, "build");
      expect(result.matchingSymbols.map((symbol) => symbol.symbolName)).toEqual(["Counter.build"]);
      expect(unfoldSymbol(source, "counter.rb", "Counter.build")).toContain(":built");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  test("a class opened inside class << self keeps its own instance methods", async () => {
    const source =
      "class Counter\n  class << self\n    class Builder\n      def run\n        :run\n      end\n    end\n  end\nend";
    const dir = mkdtempSync(join(tmpdir(), "claude-mem-ruby-singleton-nested-"));
    try {
      writeFileSync(join(dir, "counter.rb"), source);
      const result = await searchCodebase(dir, "run");
      expect(result.matchingSymbols.map((symbol) => symbol.symbolName)).toEqual(["Counter.Builder#run"]);
      expect(unfoldSymbol(source, "counter.rb", "Counter.Builder#run")).toContain(":run");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  test("partial qualified Ruby queries retain their exact owner and method kind", async () => {
    const source =
      "class Counter\n  def reset\n    :instance\n  end\n  def self.reset\n    :singleton\n  end\nend\nclass Other\n  def reset\n    :other\n  end\nend";
    const dir = mkdtempSync(join(tmpdir(), "claude-mem-ruby-qualified-prefix-"));
    try {
      writeFileSync(join(dir, "owned.rb"), source);
      for (const [query, expected] of [
        ["Counter#res", "Counter#reset"],
        ["Counter.res", "Counter.reset"],
      ]) {
        const result = await searchCodebase(dir, query);
        expect(result.matchingSymbols.map((symbol) => symbol.symbolName)).toEqual([expected]);
        expect(unfoldSymbol(source, "owned.rb", expected)).toContain(
          expected.includes("#") ? ":instance" : ":singleton",
        );
      }
      expect((await searchCodebase(dir, "Counter")).matchingSymbols.map((symbol) => symbol.symbolName)).toEqual([
        "Counter",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  test("qualified Ruby queries cannot be admitted by unrelated reference comments", async () => {
    const source = `class Counter
  # Reset the instance.
  def reset
    :instance
  end
  # Reset the singleton.
  def self.reset
    :singleton
  end
end
class Other
  # See Counter#res and Counter.res for related APIs.
  def unrelated
    :other
  end
end`;
    const dir = mkdtempSync(join(tmpdir(), "claude-mem-ruby-comment-owner-"));
    try {
      writeFileSync(join(dir, "owned.rb"), source);
      for (const [query, expected] of [
        ["Counter#res", "Counter#reset"],
        ["Counter.res", "Counter.reset"],
      ]) {
        expect((await searchCodebase(dir, query)).matchingSymbols.map((symbol) => symbol.symbolName)).toEqual([
          expected,
        ]);
      }
      // Ordinary text searches still discover the reference comment.
      expect((await searchCodebase(dir, "related APIs")).matchingSymbols.map((symbol) => symbol.symbolName)).toContain(
        "Other#unrelated",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});

describe("rust-api-surface.test.ts", () => {
  const source = [
    "pub trait Decode {",
    "  type Output;",
    "  const WIDTH: usize;",
    "  fn read(&self) -> Self::Output;",
    "}",
    "pub struct Buffer;",
    "impl Decode for Buffer {",
    "  type Output = u8;",
    "  const WIDTH: usize = 1;",
    "  fn read(&self) -> u8 { 11 }",
    "}",
    "impl Other for Buffer {",
    "  fn read(&self) -> u8 { 22 }",
    "}",
    "macro_rules! wire {",
    "  ($x:expr) => { $x + 3 };",
    "}",
    "pub enum Event {",
    "  Open { port: u16 },",
    "  Close(u8),",
    "}",
    "pub mod api {",
    "  pub type Packet = Result<Vec<u8>, Error>;",
    "}",
  ].join("\n");

  test("Rust traits expose required methods, associated types and constants", () => {
    const trait = parseFile(source, "lib.rs").symbols.find((s) => s.kind === "trait");
    assert.deepEqual(
      trait?.children?.map((s) => s.name),
      ["Output", "WIDTH", "read"],
    );
    assert.match(unfoldSymbol(source, "lib.rs", "Decode.read") ?? "", /fn read\(&self\)/);
  }, 120000);

  test("distinct trait implementations on one Rust type have distinct method identities", () => {
    assert.match(unfoldSymbol(source, "lib.rs", "<Buffer as Decode>.read") ?? "", /11/);
    assert.match(unfoldSymbol(source, "lib.rs", "<Buffer as Other>.read") ?? "", /22/);
  }, 120000);

  test("Rust declarative macro definitions can be unfolded without counting invocations", () => {
    const text = source + "\nfn entry() { let _ = wire!(12); }";
    const defs = parseFile(text, "lib.rs").symbols.filter((s) => s.name === "wire");
    assert.equal(defs.length, 1);
    assert.match(unfoldSymbol(text, "lib.rs", "wire") ?? "", /\$x \+ 3/);
  }, 120000);

  test("Rust enum payload variants can be located through the enum", () => {
    const enm = parseFile(source, "lib.rs").symbols.find((s) => s.kind === "enum");
    assert.deepEqual(
      enm?.children?.map((s) => s.name),
      ["Open", "Close"],
    );
    assert.match(unfoldSymbol(source, "lib.rs", "Event.Open") ?? "", /port: u16/);
  }, 120000);

  test("Rust module type aliases retain a qualified unfoldable identity", () => {
    assert.match(unfoldSymbol(source, "lib.rs", "api.Packet") ?? "", /Result<Vec<u8>, Error>/);
  }, 120000);

  test("required trait signatures show multiline parameters, return types and where clauses", () => {
    const text = [
      "trait Read {",
      " fn read<T>(",
      "  &self, input: T,",
      " ) -> Self::Output",
      " where T: AsRef<[u8]>;",
      "}",
      "type Alias =",
      " CrossLineOnlyMarker;",
    ].join("\n");
    const parsed = parseFile(text, "lib.rs");
    const method = parsed.symbols[0].children?.[0];
    assert.match(parsed.symbols[1].signature, /type Alias = CrossLineOnlyMarker;/);
    assert.match(method?.signature ?? "", /input: T,.*-> Self::Output.*T: AsRef<\[u8\]>/);
  }, 120000);
});

describe("rust-generic-impl.test.ts", () => {
  const source = `impl<T> Store<T> {
  pub fn fetch(&self) { generic_body(); }
}
impl api::Remote {
  pub fn sync(&self) { remote_body(); }
}`;

  describe("Rust implementation ownership", () => {
    test("retains generic and qualified implementation containers", () => {
      const parsed = parseFile(source, "store.rs");
      expect(parsed.symbols.map((symbol) => symbol.name)).toEqual(["Store<T>", "api::Remote"]);
      expect(parsed.symbols.map((symbol) => symbol.children?.map((child) => child.name))).toEqual([
        ["fetch"],
        ["sync"],
      ]);
    }, 120000);
    test("unfolds a method by its generic or qualified owner", () => {
      expect(unfoldSymbol(source, "store.rs", "Store<T>.fetch")).toContain("generic_body");
      expect(unfoldSymbol(source, "store.rs", "api::Remote.sync")).toContain("remote_body");
    }, 120000);
  });

  test("retains the name and unfold identity of multiline implementation types", () => {
    const multiline = "impl<T> Store<\n  T\n> {\n  fn reset(&self) { multiline_body(); }\n}";
    const parsed = parseFile(multiline, "multiline.rs");
    expect(parsed.symbols[0].name).toBe("Store< T >");
    expect(unfoldSymbol(multiline, "multiline.rs", "Store< T >.reset")).toContain("multiline_body");
  }, 120000);
});

describe("rust-modules.test.ts", () => {
  // The Rust query had no pattern for mod_item, so the functions of an inline

  // module, such as the `#[cfg(test)] mod tests` of most Rust files, were listed

  // at the top of the file next to the ones they test.

  const SOURCE = [
    "pub mod config {",
    "    pub fn load() -> u32 { 1 }",
    "    fn parse(raw: &str) -> u32 { raw.len() as u32 }",
    "}",
    "",
    "mod parser;",
    "",
    "pub fn run() -> u32 { config::load() }",
    "",
    "#[cfg(test)]",
    "mod tests {",
    "    use super::*;",
    "",
    "    #[test]",
    "    fn runs() { assert_eq!(run(), 1); }",
    "}",
  ].join("\n");

  describe("Rust module outlines", () => {
    test("nests the items of an inline module under it", () => {
      const symbols = parseFile(SOURCE, "lib.rs").symbols;
      expect(symbols.map((symbol) => [symbol.name, symbol.kind, symbol.exported])).toEqual([
        ["config", "namespace", true],
        ["parser", "namespace", false],
        ["run", "function", true],
        ["tests", "namespace", false],
      ]);
      expect(symbols[0].children?.map((symbol) => [symbol.name, symbol.exported])).toEqual([
        ["load", true],
        ["parse", false],
      ]);
      expect(symbols[1].children).toEqual([]);
      expect(symbols[3].children?.map((symbol) => symbol.name)).toEqual(["runs"]);
    }, 120000);

    test("unfolds a module and qualifies its items in search", async () => {
      expect(unfoldSymbol(SOURCE, "lib.rs", "config")).toContain("fn parse(raw: &str)");
      const dir = mkdtempSync(join(tmpdir(), "claude-mem-rust-modules-"));
      try {
        writeFileSync(join(dir, "lib.rs"), SOURCE);
        const result = await searchCodebase(dir, "runs");
        expect(result.matchingSymbols.map((symbol) => symbol.symbolName)).toEqual(["tests.runs"]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120000);
  });
});

describe("smart-search-relevance.test.ts", () => {
  const source = "/** target */\nfunction unrelated() { return 1; }\nfunction handle(target) { return target; }\n";

  const filename = "a-docs.js";

  describe("smart-search-relevance", () => {
    test("reproduces the native production behavior", () => {
      const file = parseFile(source, filename);
      expect(file.symbols.map((s) => s.name)).toEqual(["unrelated", "handle"]);
    }, 120000);
    test("keeps the result usable through batch search and unfold", async () => {
      const dir = mkdtempSync(join(tmpdir(), "cm-smart-search-relevance-"));
      try {
        writeFileSync(join(dir, filename), source);

        const result = await searchCodebase(dir, "target", { maxResults: 1 });
        const match = result.matchingSymbols.find((s) => s.symbolName === "handle");
        expect(match).toBeDefined();
        expect(result.matchingSymbols[0].symbolName).toBe("handle");
        expect(unfoldSymbol(source, filename, match!.symbolName)).toContain("target");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120000);
  });

  test("ranks exact names above text-only matches under a one-result budget", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-score-name-"));
    try {
      writeFileSync(join(dir, "owned.js"), "/** target */\nfunction unrelated() {}\nfunction target() {}");
      const result = await searchCodebase(dir, "target", { maxResults: 1 });
      expect(result.matchingSymbols.map((s) => s.symbolName)).toEqual(["target"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  test("breaks equal relevance by qualified identity so the named owner keeps its slot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-score-owner-"));
    try {
      // Alpha.run, Beta and Beta.run all score the same on their own names, so
      // only the qualified name tells the requested owner apart.
      writeFileSync(
        join(dir, "owners.js"),
        "class Alpha {\n  run() { return 1; }\n}\nclass Beta {\n  run() { return 2; }\n}\n",
      );
      const result = await searchCodebase(dir, "Beta.run", { maxResults: 2 });
      expect(result.matchingSymbols.map((s) => s.symbolName)).toEqual(["Beta", "Beta.run"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});

describe("swift-extensions.test.ts", () => {
  const source = [
    "struct Circle {",
    "    let r: Double",
    "    func area() -> Double { .pi * r * r }",
    "}",
    "extension Circle: CustomStringConvertible {",
    '    var description: String { "Circle" }',
    "    func scaled(by f: Double) -> Circle { Circle(r: r * f) }",
    "}",
    "extension Array where Element == Circle {",
    "    func totalArea() -> Double { reduce(0) { $0 + $1.area() } }",
    "}",
    "func topLevel() {}",
  ].join("\n");

  const filename = "Shapes.swift";

  describe("swift-extensions", () => {
    test("an extension owns the methods it declares", () => {
      const file = parseFile(source, filename);
      expect(file.symbols.map((s) => [s.name, s.kind])).toEqual([
        ["Circle", "class"],
        ["Circle", "impl"],
        ["Array", "impl"],
        ["topLevel", "function"],
      ]);
      expect(file.symbols[1].signature).toBe("extension Circle: CustomStringConvertible");
      expect(file.symbols[1].children?.map((s) => [s.name, s.kind])).toEqual([["scaled", "method"]]);
      expect(file.symbols[2].children?.map((s) => s.name)).toEqual(["totalArea"]);
    }, 120000);

    test("search and unfold address an extension method through its type", async () => {
      const dir = mkdtempSync(join(tmpdir(), "cm-swift-extensions-"));
      try {
        writeFileSync(join(dir, filename), source);
        const result = await searchCodebase(dir, "scaled");
        expect(result.matchingSymbols.map((s) => s.symbolName)).toEqual(["Circle.scaled"]);
        expect(unfoldSymbol(source, filename, "Circle.scaled")).toContain("Circle(r: r * f)");
        expect(unfoldSymbol(source, filename, "Array.totalArea")).toContain("reduce(0)");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120000);
  });
});

describe("swift-initializers.test.ts", () => {
  const source =
    'struct Widget {\n init(size: Int) { print(size) }\n init(label: String) { print(label) }\n func render() {}\n}\nclass Service {\n deinit { print("done") }\n}\n';

  const filename = "lifecycle.swift";

  describe("swift-initializers", () => {
    test("native outlines retain the declaration and ordinary controls", () => {
      const file = parseFile(source, filename);
      expect(file.symbols[0].children?.map((s) => s.name)).toEqual([
        "init(size: Int)",
        "init(label: String)",
        "render",
      ]);
      expect(file.symbols[1].children?.map((s) => s.name)).toEqual(["deinit"]);
      expect(formatFoldedView(file)).toContain("init(label");
    }, 120000);
  });

  test("initializer identities use native parameters despite modifiers and default closures", () => {
    const source =
      'class Widget {\n public convenience init<T>(value: T, other: Int = 3) { self.init(size: other) }\n init?(size: Int) { print(size) }\n init(callback: () -> Int = { return 1 }) { print(callback()) }\n init() { print("empty") }\n}';
    expect(parseFile(source, "parameters.swift").symbols[0].children?.map((s) => s.name)).toEqual([
      "init<T>(value: T, other: Int)",
      "init(size: Int)",
      "init(callback: () -> Int)",
      "init()",
    ]);
  }, 120000);

  test("constraint-specific initializer search results unfold their own bodies", async () => {
    const source =
      'struct Generic {\n init<T>(value: T) where T: BinaryInteger { print("integer body") }\n init<T>(value: T) where T: StringProtocol { print("string body") }\n init<T: Equatable>(value: T) { print("equatable body") }\n init<T: Hashable>(value: T) { print("hashable body") }\n}';
    const filename = "generic.swift";
    const names = parseFile(source, filename).symbols[0].children!.map((symbol) => symbol.name);
    expect(new Set(names).size).toBe(4);
    const dir = mkdtempSync(join(tmpdir(), "cm-swift-constraints-"));
    try {
      writeFileSync(join(dir, filename), source);
      const result = await searchCodebase(dir, "init");
      for (const [constraint, body] of [
        ["BinaryInteger", "integer"],
        ["StringProtocol", "string"],
        ["Equatable", "equatable"],
        ["Hashable", "hashable"],
      ]) {
        const match = result.matchingSymbols.find((symbol) => symbol.symbolName.includes(constraint));
        expect(match).toBeDefined();
        const unfolded = unfoldSymbol(source, filename, match!.symbolName)!;
        expect(unfolded).toContain(`print("${body} body")`);
        for (const other of ["integer", "string", "equatable", "hashable"].filter((value) => value !== body))
          expect(unfolded).not.toContain(`print("${other} body")`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  test("unfolds the complete native deinitializer body", () => {
    const unfolded = unfoldSymbol(source, filename, "Service.deinit");
    expect(unfolded).toContain('print("done")');
    expect(unfolded).not.toContain("func render()");
  }, 120000);
});

describe("toml-quoted-tables.test.ts", () => {
  const source = "[server]\nport=1234\n[\"quoted.name\"]\nenabled=true\n[['items']]\nid=1\n";

  const filename = "settings.toml";

  describe("toml-quoted-tables", () => {
    test("native outlines retain the declaration and ordinary controls", () => {
      const file = parseFile(source, filename);
      expect(file.symbols.map((s) => s.name)).toEqual(["server", '"quoted.name"', "'items'"]);
      expect(formatFoldedView(file)).toContain("quoted");
    }, 120000);
  });

  test("preserves bare and mixed dotted headers without duplicate symbols", () => {
    const file = parseFile('[server.http]\nport=80\n[server."quoted"]\nport=81\n', "mixed.toml");
    expect(file.symbols.map((s) => s.name)).toEqual(["server.http", 'server."quoted"']);
  }, 120000);
});

describe("tree-sitter-bin-windows.test.ts", () => {
  // Windows portability audit (#3644): tree-sitter-cli installs `tree-sitter.exe`

  // on Windows, not a bare `tree-sitter`. The old lookup joined the package dir

  // with the POSIX name only, so existsSync() always missed on win32 and the

  // resolver silently fell through to a bare `tree-sitter` on PATH — smart file

  // parsing / structural search then returned empty results with no error.

  describe("Windows #3644 - tree-sitter binary resolution", () => {
    it("resolves a tree-sitter.exe path on win32", () => {
      const binPath = resolveTreeSitterBinPath("win32");
      expect(binPath.toLowerCase().endsWith("tree-sitter.exe")).toBe(true);
    });

    it("never resolves a .exe path on POSIX platforms", () => {
      const linuxPath = resolveTreeSitterBinPath("linux");
      const darwinPath = resolveTreeSitterBinPath("darwin");
      expect(linuxPath.toLowerCase().endsWith(".exe")).toBe(false);
      expect(darwinPath.toLowerCase().endsWith(".exe")).toBe(false);
      expect(linuxPath.endsWith("tree-sitter")).toBe(true);
      expect(darwinPath.endsWith("tree-sitter")).toBe(true);
    });
  });
});

describe("tree-sitter-cli-conda.test.ts", () => {
  // The glibc-compatible tree-sitter build ships as a conda-forge package (#4758).

  describe("reading bin/tree-sitter out of a .conda package", () => {
    const executable = Buffer.from('#!/bin/sh\necho "tree-sitter 0.26.9"\n');

    it("returns the executable bytes from pkg-*.tar.zst", () => {
      expect(treeSitterExecutableFromCondaPackage(fakeCondaPackage(executable)).equals(executable)).toBe(true);
    });

    it("finds the executable after other files in the tarball, past their padding", () => {
      const pkg = Buffer.from(
        Bun.zstdCompressSync(
          tarOf({
            "info/about.json": Buffer.alloc(700, 0x61),
            "bin/tree-sitter": executable,
          }),
        ),
      );
      const archive = zipOf({ "pkg-tree-sitter-cli-0.26.9-test_0.tar.zst": pkg });

      expect(treeSitterExecutableFromCondaPackage(archive).equals(executable)).toBe(true);
    });

    it("rejects a file that is not a zip", () => {
      expect(() => treeSitterExecutableFromCondaPackage(Buffer.from("<html>not found</html>"))).toThrow(
        /not a zip archive/,
      );
    });

    it("rejects a package without a pkg tarball", () => {
      expect(() => treeSitterExecutableFromCondaPackage(zipOf({ "metadata.json": Buffer.from("{}") }))).toThrow(
        /no pkg-\*\.tar\.zst entry/,
      );
    });

    it("rejects a deflated pkg entry instead of misreading it", () => {
      const pkg = Buffer.from(Bun.zstdCompressSync(tarOf({ "bin/tree-sitter": executable })));
      const name = "pkg-tree-sitter-cli-0.26.9-test_0.tar.zst";

      expect(() => treeSitterExecutableFromCondaPackage(zipOf({ [name]: pkg }, [name]))).toThrow(
        /is compressed \(method 8\), expected stored/,
      );
    });

    it("rejects a pkg tarball without bin/tree-sitter", () => {
      const pkg = Buffer.from(Bun.zstdCompressSync(tarOf({ "bin/other": executable })));

      expect(() => treeSitterExecutableFromCondaPackage(zipOf({ "pkg-x.tar.zst": pkg }))).toThrow(
        /no bin\/tree-sitter/,
      );
    });
  });
});

describe("tree-sitter-probe-output.test.ts", () => {
  type ProbeCallback = (error: NodeJS.ErrnoException | null, stdout: string | Buffer, stderr: string | Buffer) => void;

  /** Answers after the caller's try block, like a real child process's callback. */

  function execFileAnswering(error: NodeJS.ErrnoException | null, stdout: string | Buffer, stderr: string | Buffer) {
    return (_file: string, _args: readonly string[], _options: unknown, callback: ProbeCallback) => {
      queueMicrotask(() => callback(error, stdout, stderr));
      return { stdin: { end() {} } };
    };
  }

  /** A probe that never settles is the failure this test file exists for. */

  function settlesWithinSecond<T>(promise: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the probe never settled")), 1000);
      timer.unref?.();
      promise.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }

  describe("answersTreeSitterVersion output handling", () => {
    it("accepts a version answer that arrives as a Buffer", async () => {
      const probe = await settlesWithinSecond(
        answersTreeSitterVersion(
          "/missing",
          execFileAnswering(null, Buffer.from("tree-sitter 0.26.9\n"), Buffer.from("")),
        ),
      );

      expect(probe).toEqual({ usable: true });
    });

    it("reads a spawn failure from Buffer stderr instead of throwing", async () => {
      const error = Object.assign(new Error("spawn tree-sitter ENOENT"), {
        code: "ENOENT",
      });
      const probe = await settlesWithinSecond(
        answersTreeSitterVersion(
          "/missing",
          execFileAnswering(error, Buffer.from(""), Buffer.from("libc: cannot load\nsecond line")),
        ),
      );

      expect(probe).toEqual({ usable: false, reason: "libc: cannot load" });
    });

    it("still reads string output", async () => {
      const probe = await settlesWithinSecond(
        answersTreeSitterVersion("/missing", execFileAnswering(null, "tree-sitter 0.26.9\n", "")),
      );

      expect(probe).toEqual({ usable: true });
    });
  });
});

describe("typescript-abstract-classes.test.ts", () => {
  // tree-sitter-typescript parses `abstract class` as abstract_class_declaration and

  // its bodiless members as abstract_method_signature, not as the class_declaration

  // and method_definition nodes the outline query matched.

  const SOURCE = [
    "export abstract class Shape {",
    "  abstract area(): number;",
    '  describe(): string { return "shape"; }',
    "}",
    "",
    "abstract class Repository<T> {",
    "  protected abstract load(id: string): Promise<T>;",
    "}",
  ].join("\n");

  describe("TypeScript abstract class outlines", () => {
    for (const file of ["shape.ts", "shape.tsx"]) {
      test(`lists an abstract class with its abstract and concrete members in ${file}`, () => {
        const parsed = parseFile(SOURCE, file);
        expect(parsed.symbols.map((symbol) => [symbol.name, symbol.kind, symbol.exported])).toEqual([
          ["Shape", "class", true],
          ["Repository", "class", false],
        ]);
        expect(parsed.symbols[0].children?.map((symbol) => [symbol.name, symbol.lineStart])).toEqual([
          ["area", 1],
          ["describe", 2],
        ]);
        expect(parsed.symbols[1].children?.map((symbol) => symbol.name)).toEqual(["load"]);
        const folded = formatFoldedView(parsed);
        expect(folded).toContain("export abstract class Shape");
        expect(folded).toContain("abstract area(): number;");
        expect(folded).toContain("protected abstract load(id: string): Promise<T>;");
      }, 120000);
    }

    test("unfolds an abstract class and one of its abstract methods", () => {
      const shape = unfoldSymbol(SOURCE, "shape.ts", "Shape");
      expect(shape).toContain("abstract area(): number;");
      expect(shape).toContain("describe(): string");
      expect(shape).not.toContain("Repository");
      expect(unfoldSymbol(SOURCE, "shape.ts", "Repository.load")).toContain(
        "protected abstract load(id: string): Promise<T>;",
      );
    }, 120000);
  });
});

describe("typescript-declared-functions.test.ts", () => {
  // TypeScript's declaration output commonly uses `export declare function`.

  // The grammar wraps its function_signature in an ambient_declaration.

  const source = [
    "/** Decode an owned packet. */",
    "export declare function decodePacket(input: Uint8Array): string;",
    "declare function internalTrace(message: string): void;",
    "export interface Options { verbose: boolean }",
  ].join("\n");

  describe("declared TypeScript functions", () => {
    for (const file of ["api.d.ts", "api.ts", "api.tsx"]) {
      test(
        "includes exported and local declarations in " + file,
        () => {
          const parsed = parseFile(source, file);
          expect(parsed.symbols.map((symbol) => [symbol.name, symbol.kind, symbol.exported])).toEqual([
            ["decodePacket", "function", true],
            ["internalTrace", "function", false],
            ["Options", "interface", true],
          ]);
          expect(parsed.symbols[0].signature).toBe("export declare function decodePacket(input: Uint8Array): string;");
          expect(parsed.symbols[0].jsdoc).toContain("Decode an owned packet");
          const folded = formatFoldedView(parsed);
          expect(folded).toContain("decodePacket [exported]");
          expect(folded).toContain("declare function internalTrace(message: string): void;");
          const unfolded = unfoldSymbol(source, file, "decodePacket");
          expect(unfolded).toContain("/** Decode an owned packet. */");
          expect(unfolded).toContain("export declare function decodePacket");
          expect(unfolded).not.toContain("internalTrace");
        },
        120000,
      );
    }

    test("keeps multiline object types and the terminating semicolon in the signature", () => {
      const declaration = [
        "export declare function parseOptions<T extends { name: string }>(",
        "  value: T,",
        '  options: { mode: "a  b" },',
        "): { value: T; ok: boolean };",
      ].join("\n");
      const parsed = parseFile(declaration, "options.d.ts");
      expect(parsed.symbols[0]?.signature).toBe(
        'export declare function parseOptions<T extends { name: string }>( value: T, options: { mode: "a  b" }, ): { value: T; ok: boolean };',
      );
      expect(unfoldSymbol(declaration, "options.d.ts", "parseOptions")).toContain(declaration);
    }, 120000);

    test("searches a declaration through its namespace using the native batch parser", async () => {
      const declaration = [
        "export namespace Native {",
        "  export declare function readPacket(input: Uint8Array): string;",
        "}",
        "namespace Private {",
        "  declare function readPacket(input: Uint8Array): number;",
        "}",
      ].join("\n");
      const directory = mkdtempSync(join(tmpdir(), "owned-ts-declarations-"));
      try {
        writeFileSync(join(directory, "packets.ts"), declaration);
        const result = await searchCodebase(directory, "readPacket");
        expect(result.matchingSymbols.map((symbol) => symbol.symbolName).sort()).toEqual([
          "Native.readPacket",
          "Private.readPacket",
        ]);
        const unfolded = unfoldSymbol(declaration, "packets.ts", "Private.readPacket");
        expect(unfolded).toContain("declare function readPacket(input: Uint8Array): number;");
        expect(unfolded).not.toContain(": string;");
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }, 120000);

    test("keeps implemented overloads and plain JavaScript functions unfoldable", () => {
      const implemented = [
        "export function convert(input: string): string;",
        "export function convert(input: number): number;",
        "export function convert(input: string | number) { return input; }",
      ].join("\n");
      expect(unfoldSymbol(implemented, "implementation.ts", "convert")).toContain("return input;");
      expect(parseFile(implemented, "implementation.ts").symbols.map((symbol) => symbol.name)).toEqual(["convert"]);
      const javascript = 'export function readPacket() { return "owned body"; }';
      expect(parseFile(javascript, "packets.js").symbols.map((symbol) => symbol.name)).toEqual(["readPacket"]);
      expect(unfoldSymbol(javascript, "packets.js", "readPacket")).toContain('return "owned body"');
    }, 120000);
  });
});

describe("typescript-module-extensions.test.ts", () => {
  const source = 'export function moduleEntry(): string { return "module body"; }';

  describe("TypeScript module extension support", () => {
    for (const extension of ["mts", "cts"]) {
      test(`outlines and unfolds .${extension} using the TypeScript grammar`, () => {
        const outline = parseFile(source, `entry.${extension}`);
        expect(outline.language).toBe("typescript");
        expect(outline.symbols.some((symbol) => symbol.name === "moduleEntry")).toBe(true);
        expect(unfoldSymbol(source, `entry.${extension}`, "moduleEntry")).toContain("module body");
      }, 120000);
    }
    test("discovers both module formats in native batched symbol search", async () => {
      const root = mkdtempSync(join(tmpdir(), "cm-ts-modules-"));
      try {
        writeFileSync(join(root, "entry.mts"), source);
        writeFileSync(join(root, "entry.cts"), source);
        const results = await searchCodebase(root, "moduleEntry");
        expect(results.matchingSymbols.map((symbol) => symbol.filePath).sort()).toEqual(["entry.cts", "entry.mts"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 120000);
  });
});

describe("typescript-namespaces.test.ts", () => {
  // tree-sitter-typescript parses `namespace X {}` as internal_module and

  // `module "x" {}` as module. The outline query matched neither, so their

  // members were listed at the top of the file, as if they had no owner.

  const SOURCE = [
    "export namespace Validation {",
    "  export function isZip(s: string): boolean { return /^\\d{5}$/.test(s); }",
    "  export namespace Inner {",
    "    export function deep() {}",
    "  }",
    "}",
    "",
    "namespace Geometry.Shapes {",
    "  export class Circle {}",
    "}",
    "",
    'declare module "express" {',
    "  interface Request { user?: string }",
    "}",
  ].join("\n");

  describe("TypeScript namespace outlines", () => {
    for (const file of ["shapes.ts", "shapes.tsx"]) {
      test(`nests the members of namespaces and modules in ${file}`, () => {
        const symbols = parseFile(SOURCE, file).symbols;
        expect(symbols.map((symbol) => [symbol.name, symbol.kind, symbol.exported])).toEqual([
          ["Validation", "namespace", true],
          ["Geometry.Shapes", "namespace", false],
          ['"express"', "namespace", false],
        ]);
        expect(symbols[0].children?.map((symbol) => symbol.name)).toEqual(["isZip", "Inner"]);
        expect(symbols[0].children?.[1].children?.map((symbol) => symbol.name)).toEqual(["deep"]);
        expect(symbols[1].children?.map((symbol) => symbol.name)).toEqual(["Circle"]);
        expect(symbols[2].children?.map((symbol) => symbol.name)).toEqual(["Request"]);
      }, 120000);
    }

    test("unfolds a namespace and qualifies its members in search", async () => {
      expect(unfoldSymbol(SOURCE, "shapes.ts", "Validation")).toContain("export function deep()");
      const dir = mkdtempSync(join(tmpdir(), "claude-mem-ts-namespace-"));
      try {
        writeFileSync(join(dir, "shapes.ts"), SOURCE);
        const result = await searchCodebase(dir, "deep");
        expect(result.matchingSymbols.map((symbol) => symbol.symbolName)).toEqual(["Validation.Inner.deep"]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120000);
  });
});

describe("unbraced-signatures.test.ts", () => {
  // A `{` in a Python, Ruby or Lua body opens a dict, a hash, a block or a table,

  // not the body, so it must not end the signature.

  function signatures(source: string, file: string): Record<string, string> {
    const result: Record<string, string> = {};
    const visit = (symbols: CodeSymbol[] | undefined) => {
      for (const symbol of symbols ?? []) {
        result[symbol.name] = symbol.signature;
        visit(symbol.children);
      }
    };
    visit(parseFile(source, file).symbols);
    return result;
  }

  describe("signatures of languages without braced bodies", () => {
    test("Ruby signatures end after the parameters, the superclass or the name", () => {
      const source = [
        "class User < ApplicationRecord",
        "  def initialize(name,",
        '                 currency = "(")',
        "    @attrs = { name: name }",
        "  end",
        "",
        "  def each_name # yields each name",
        "    names.each { |n| yield n }",
        "  end",
        "",
        "  def to_json(*args)",
        '    logger.info("serializing #{id}")',
        "  end",
        "end",
      ].join("\n");
      expect(signatures(source, "user.rb")).toEqual({
        User: "class User < ApplicationRecord",
        initialize: 'def initialize(name, currency = "(")',
        each_name: "def each_name",
        to_json: "def to_json(*args)",
      });
    }, 120000);

    test("Lua signatures end after the parameters", () => {
      const source = [
        "local function build(name,",
        "                     size)",
        "  local t = { name = name, size = size }",
        "  return t",
        "end",
        "",
        "M.render = function(items)",
        "  return { items = items }",
        "end",
      ].join("\n");
      expect(signatures(source, "build.lua")).toEqual({
        build: "local function build(name, size)",
        "M.render": "M.render = function(items)",
      });
    }, 120000);

    test("Python signatures end after the parameters, the return type or the superclasses", () => {
      const source = [
        "class Config(",
        "    Base,",
        "    metaclass=Meta,",
        "):",
        "    def make(",
        "        self,",
        '        sep: str = ":",',
        "    ) -> dict[str, int]:",
        '        return {"sep": sep}',
        "",
        "    def one(self): return {}",
        "",
        "class Stack[T]:",
        "    def first[U](self, items: list[U]) -> U:",
        "        return items[0]",
      ].join("\n");
      expect(signatures(source, "config.py")).toEqual({
        Config: "class Config( Base, metaclass=Meta, )",
        make: 'def make( self, sep: str = ":", ) -> dict[str, int]',
        one: "def one(self)",
        Stack: "class Stack[T]",
        first: "def first[U](self, items: list[U]) -> U",
      });
    }, 120000);

    test("Python triple-quoted defaults do not end a signature, even over rows", () => {
      const source = [
        'def quote(x="""say "): hello"""):',
        "    pass",
        "",
        "def long_default(",
        '    text="""first row (',
        'still in the string: done""",',
        "    flag=True,",
        "):",
        "    pass",
      ].join("\n");
      expect(signatures(source, "quote.py")).toEqual({
        quote: 'def quote(x="""say "): hello""")',
        long_default: 'def long_default( text="""first row ( still in the string: done""", flag=True, )',
      });
    }, 120000);

    test("a Ruby regexp bracket keeps the body out of the signature", () => {
      const source = [
        "def match(pattern = /\\(/)",
        "  puts pattern",
        "end",
        "",
        "def bracket(pattern = /[(]/)",
        "  puts pattern",
        "end",
      ].join("\n");
      // The parse tree knows where a regexp ends, with an escaped `(` or an unescaped one.
      expect(signatures(source, "match.rb")).toEqual({
        match: "def match(pattern = /\\(/)",
        bracket: "def bracket(pattern = /[(]/)",
      });
    }, 120000);
  });
});

describe("workspace-path-whitespace.test.ts", () => {
  const workspace = mkdtempSync(join(tmpdir(), "cm-path-spaces-"));

  afterAll(() => rmSync(workspace, { recursive: true, force: true }));

  describe("literal smart tool file paths", () => {
    it("keeps a requested filename distinct from its trimmed neighbor", async () => {
      const literal = join(workspace, " padded.ts");
      writeFileSync(literal, "export const expected = true;");
      writeFileSync(join(workspace, "padded.ts"), "export const wrong = true;");
      expect(await resolveWithinWorkspace(" padded.ts", workspace)).toBe(realpathSync(literal));
    });
    (process.platform === "win32" ? it.skip : it)("retains a trailing space in an absolute file path", async () => {
      const literal = join(workspace, "absolute.ts ");
      writeFileSync(literal, "export const absolute = true;");
      expect(await resolveWithinWorkspace(literal, workspace)).toBe(realpathSync(literal));
    });
  });
});

describe("zig-containers.test.ts", () => {
  const source = [
    'const std = @import("std");',
    "",
    "/// A point in the plane.",
    "pub const Point = struct {",
    "    x: f32,",
    "    y: f32,",
    "",
    "    pub fn add(self: Point, other: Point) Point {",
    "        return .{ .x = self.x + other.x, .y = self.y + other.y };",
    "    }",
    "};",
    "",
    "pub const Color = enum { red, green, blue };",
    "",
    "const Shape = union(enum) {",
    "    circle: f32,",
    "",
    "    fn area(self: Shape) f32 {",
    "        return switch (self) {",
    "            .circle => |r| 3.14 * r * r,",
    "        };",
    "    }",
    "};",
    "",
    "pub fn main() void {}",
  ].join("\n");

  const filename = "shapes.zig";

  describe("zig-containers", () => {
    test("a struct, enum or union declaration owns the functions it declares", () => {
      const file = parseFile(source, filename);
      expect(file.symbols.map((s) => [s.name, s.kind])).toEqual([
        ["Point", "class"],
        ["Color", "class"],
        ["Shape", "class"],
        ["main", "function"],
      ]);
      expect(file.symbols[0].signature).toBe("pub const Point = struct");
      expect(file.symbols[0].jsdoc).toBe("/// A point in the plane.");
      expect(file.symbols[0].children?.map((s) => [s.name, s.kind])).toEqual([["add", "method"]]);
      expect(file.symbols[2].children?.map((s) => s.name)).toEqual(["area"]);
    }, 120000);
  });
});

describe("zig-test-names.test.ts", () => {
  const source =
    'test "first case" {\n const first = 1;\n}\ntest "second case" {\n const second = 2;\n}\nfn ordinary() void {}\n';

  const filename = "checks.zig";

  describe("zig-test-names", () => {
    test("native outlines retain the declaration and ordinary controls", () => {
      const file = parseFile(source, filename);
      expect(file.symbols.map((s) => s.name)).toEqual(['"first case"', '"second case"', "ordinary"]);
      expect(formatFoldedView(file)).toContain("second");
    }, 120000);
  });

  test("retains anonymous Zig test blocks and ordinary functions once", () => {
    expect(
      parseFile("test { const owned = 1; }\nfn ordinary() void {}\n", "anonymous.zig").symbols.map((s) => s.name),
    ).toEqual(["anonymous", "ordinary"]);
  }, 120000);

  test("retains identifier-named Zig tests across outline, search and unfold", async () => {
    const source =
      "test sample_identifier {\n const identified = 42;\n}\ntest { const anonymous_control = 1; }\nfn ordinary() void {}\n";
    const filename = "identifier.zig";
    const file = parseFile(source, filename);
    expect(file.symbols.map((symbol) => symbol.name)).toEqual(["test sample_identifier", "anonymous", "ordinary"]);
    expect(formatFoldedView(file)).toContain("test sample_identifier");
    const dir = mkdtempSync(join(tmpdir(), "cm-zig-identifier-"));
    try {
      writeFileSync(join(dir, filename), source);
      const result = await searchCodebase(dir, "sample_identifier");
      const match = result.matchingSymbols.find((symbol) => symbol.symbolName === "test sample_identifier");
      expect(match).toBeDefined();
      expect(unfoldSymbol(source, filename, match!.symbolName)).toContain("const identified = 42;");
      expect(unfoldSymbol(source, filename, match!.symbolName)).not.toContain("anonymous_control");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);

  // A doctest is named by the declaration it documents, so the two must keep

  // separate identities: unfolding `add` returns the function, not its test.

  test("keeps a Zig doctest apart from the declaration it documents", () => {
    const source =
      "test add {\n    try expect(add(1, 2) == 3);\n}\npub fn add(a: i32, b: i32) i32 {\n    return a + b;\n}\n";
    const filename = "math.zig";
    expect(parseFile(source, filename).symbols.map((symbol) => symbol.name)).toEqual(["test add", "add"]);
    const declaration = unfoldSymbol(source, filename, "add");
    expect(declaration).toContain("return a + b;");
    expect(declaration).not.toContain("expect(");
    expect(unfoldSymbol(source, filename, "test add")).toContain("expect(add(1, 2) == 3)");
  }, 120000);
});
