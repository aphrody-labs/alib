// bun-types: an index of every declaration (via the tree-sitter TypeScript grammar), raw .d.ts files as references,
// and the top-level `Bun.*` surface.
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { $, Glob } from "bun";
import { basename, join } from "node:path";
import { Tree, skill } from "../tree.ts";

const KINDS = new Set([
  "interface_declaration",
  "class_declaration",
  "abstract_class_declaration",
  "function_signature",
  "type_alias_declaration",
  "enum_declaration",
  "lexical_declaration",
  "variable_declaration",
]);
const WRAPPERS = new Set(["export_statement", "ambient_declaration", "expression_statement"]);
const MODULES = new Set(["module", "internal_module"]);

const kind = (n: SgNode) => String(n.kind());
const docComment = (n: SgNode) => {
  const c = n.prev();
  return c && kind(c) === "comment" && c.text().startsWith("/**") ? c.text() : "";
};
const firstDocLine = (n: SgNode) => {
  const c = docComment(n);
  if (!c) return "";
  return (
    c
      .slice(3, -2)
      .split("\n")
      .map((l) => l.trim().replace(/^\* ?/, ""))
      .find((l) => l && !l.startsWith("@")) ?? ""
  );
};
const nameOf = (n: SgNode) =>
  n.field("name")?.text() ??
  n
    .find({ rule: { kind: "variable_declarator" } })
    ?.field("name")
    ?.text() ??
  "?";
const unwrap = (n: SgNode) => {
  let d = n;
  while (WRAPPERS.has(kind(d))) {
    const inner = d.children().find((x) => KINDS.has(kind(x)) || MODULES.has(kind(x)) || WRAPPERS.has(kind(x)));
    if (!inner) break;
    d = inner;
  }
  return d;
};

/** Declarations of one .d.ts file, plus the names it adds to `declare module "bun"`. */
export function declarations(src: string, file: string): { lines: string[]; bun: string[]; deprecated: string[] } {
  const lines: string[] = [];
  const bun: string[] = [];
  const deprecated: string[] = [];
  const walk = (n: SgNode, mod: string) => {
    for (const c of n.children()) {
      if (kind(c) === "ERROR") {
        walk(c, mod); // tree-sitter error recovery: the declarations inside are still real
        continue;
      }
      const d = unwrap(c);
      if (WRAPPERS.has(kind(d))) continue;
      if (MODULES.has(kind(d))) {
        const body = d.field("body");
        if (body) walk(body, d.field("name")?.text() ?? "");
      } else if (KINDS.has(kind(d))) {
        const doc = firstDocLine(c);
        const label = kind(d).replace("_declaration", "").replace("_signature", "");
        const name = `${mod ? `${mod}.` : ""}${nameOf(d)}`;
        lines.push(`- \`${name}\` ${label}${doc ? ` — ${doc}` : ""}`);
        const why = /@deprecated\b\s*([^\n]*)/.exec(docComment(c))?.[1]?.replace(/\*\/$/, "").trim();
        if (why !== undefined) deprecated.push(`- \`${name}\`${why ? ` — ${why}` : ""}`);
      }
    }
  };
  const root = parse(Lang.TypeScript, src).root();
  walk(root, "");
  // `Bun.*`: functions, values and namespaces whose nearest module is `declare module "bun"`. A grammar error in
  // bun.d.ts can orphan the rest of that module at program level, so orphans there count too.
  for (const n of root.findAll({
    rule: {
      any: ["function_signature", "variable_declarator", "internal_module"].map((kind) => ({ kind })),
    },
  })) {
    const owner = n.ancestors().find((a) => MODULES.has(kind(a)));
    const inBun = owner ? kind(owner) === "module" && owner.field("name")?.text() === '"bun"' : file === "bun.d.ts";
    const name = n.field("name")?.text();
    if (
      inBun &&
      name &&
      !name.startsWith("_") &&
      n.ancestors().every((a) => kind(a) !== "interface_body" && kind(a) !== "object_type")
    )
      bun.push(name);
  }
  return { lines, bun, deprecated };
}

/** The `Bun.*` surface of bun-types at a git rev (a release tag), or undefined when the rev is not fetched. */
export async function surfaceAt(repo: string, rev: string): Promise<Set<string> | undefined> {
  const ls = await $`git -C ${repo} ls-tree --name-only ${rev} packages/bun-types/`.quiet().nothrow();
  if (ls.exitCode) return;
  const files = ls.stdout
    .toString()
    .split("\n")
    .filter((f) => f.endsWith(".d.ts"));
  const out = new Set<string>();
  for (const f of files)
    for (const b of declarations(await $`git -C ${repo} show ${rev}:${f}`.quiet().text(), basename(f)).bun) out.add(b);
  return out;
}

export async function api(
  tree: Tree,
  upstream: string,
  sha: string,
): Promise<{ surface: string[]; deprecated: number }> {
  const types = join(upstream, "packages/bun-types");
  const files = (await Array.fromAsync(new Glob("*.d.ts").scan(types))).sort();
  const surface = new Set<string>();
  const old: string[] = [];
  let count = 0;
  const rows = await Promise.all(
    files.map(async (f) => {
      const src = await Bun.file(join(types, f)).text();
      const { lines, bun, deprecated } = declarations(src, f);
      for (const b of bun) surface.add(b);
      if (deprecated.length) (old.push(`## ${f}\n\n${deprecated.join("\n")}`), (count += deprecated.length));
      const md = f.replace(".d.ts", ".md");
      tree.file(`skills/api/references/types/${f}`, src);
      tree.file(`skills/api/references/${md}`, `# ${f}\n\n${lines.join("\n")}\n`);
      return `- [${f}](references/${md}) — ${lines.length} declarations`;
    }),
  );
  const top = [...surface].sort();
  tree.file(
    "skills/api/SKILL.md",
    skill(
      {
        name: "api",
        description: `Exact Bun canary TypeScript API surface from bun-types (${rows.length} modules: ${top.slice(0, 40).join(", ")}…). Use for Bun API signatures, options, types, or whether an API exists.`,
      },
      `# Bun API (bun-types @ ${sha})

Index per module (name, kind, first JSDoc line). Full declarations: \`references/types/<file>.d.ts\`.
Deprecated declarations (${old.length ? "avoid them" : "none"}): [references/DEPRECATED.md](references/DEPRECATED.md).

${rows.join("\n")}`,
    ),
  );
  old.sort();
  tree.file("skills/api/references/DEPRECATED.md", `# Deprecated in bun-types @ ${sha}\n\n${old.join("\n\n")}\n`);
  return { surface: top, deprecated: count };
}
