// The typed API that `execute` code calls, derived from src/api/*.ts: each exported function's signature and JSDoc,
// grouped by namespace. `search` ranks these entries; nothing is written by hand.
import { Lang, parse, type SgNode } from "@ast-grep/napi";
import { Glob } from "bun";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { sitesDir } from "../../claude/src/sources.ts";

export type Entry = {
  namespace: string;
  name: string;
  signature: string;
  doc: string;
  module: string;
};

const API = join(import.meta.dir, "api");

const docOf = (n: SgNode) => {
  const c = n.prev();
  if (!c || String(c.kind()) !== "comment" || !c.text().startsWith("/**")) return "";
  return c
    .text()
    .slice(3, -2)
    .split("\n")
    .map((l) => l.trim().replace(/^\* ?/, ""))
    .filter(Boolean)
    .join(" ");
};

/** Signature without the body: `name(params): Return`. */
const signatureOf = (fn: SgNode) => {
  const text = fn.text();
  const body = fn.field("body");
  return (body ? text.slice(0, text.length - body.text().length) : text)
    .replace(/^export\s+/, "")
    .replace(/^async\s+/, "async ")
    .trim();
};

export async function surface(): Promise<{
  entries: Entry[];
  modules: Record<string, string>;
}> {
  const entries: Entry[] = [];
  const modules: Record<string, string> = {};
  for (const f of (await Array.fromAsync(new Glob("*.ts").scan(API))).sort()) {
    if (f === "index.ts") continue;
    const namespace = basename(f, ".ts");
    const src = await Bun.file(join(API, f)).text();
    modules[namespace] =
      src
        .split("\n")
        .find((l) => l.startsWith("//"))
        ?.replace(/^\/\/\s*/, "") ?? "";
    const root = parse(Lang.TypeScript, src).root();
    for (const exp of root.findAll({ rule: { kind: "export_statement" } })) {
      const fn = exp.find({ rule: { kind: "function_declaration" } });
      const cnst = exp.find({ rule: { kind: "lexical_declaration" } });
      const type = exp.find({
        rule: {
          any: [{ kind: "type_alias_declaration" }, { kind: "interface_declaration" }],
        },
      });
      const node = fn ?? cnst ?? type;
      if (!node) continue;
      const name =
        (fn ?? type)?.field("name")?.text() ??
        cnst
          ?.find({ rule: { kind: "variable_declarator" } })
          ?.field("name")
          ?.text() ??
        "?";
      const signature = fn
        ? signatureOf(fn)
        : node
            .text()
            .replace(/^export\s+/, "")
            .slice(0, 400);
      entries.push({
        namespace,
        name,
        signature,
        doc: docOf(exp),
        module: modules[namespace]!,
      });
    }
  }
  // each installed site plugin is searchable by what it covers (its generated description)
  const sites = sitesDir();
  // none installed (a fresh machine, CI): nothing to add
  if (existsSync(sites))
    for await (const f of new Glob("*/.claude-plugin/plugin.json").scan(sites)) {
      const site = f.split("/")[0]!;
      const { description = "" } = (await Bun.file(join(sites, f)).json()) as {
        description?: string;
      };
      entries.push({
        namespace: "sites",
        name: site,
        signature: `grep("${site}", pattern: string, limit?: number) | read("${site}", path?: string)`,
        doc: description,
        module: modules.sites ?? "",
      });
    }
  return { entries, modules };
}

/** Entries ranked by how many query terms their namespace, name, doc and signature contain. */
export function rank(entries: Entry[], query: string, limit = 12) {
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length > 1);
  if (!terms.length) return entries.slice(0, limit);
  return entries
    .map((e) => {
      const hay = `${e.namespace} ${e.name} ${e.doc} ${e.signature} ${e.module}`.toLowerCase();
      const name = `${e.namespace}.${e.name}`.toLowerCase();
      return {
        e,
        s: terms.reduce((s, t) => s + (name.includes(t) ? 3 : 0) + (hay.includes(t) ? 1 : 0), 0),
      };
    })
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, limit)
    .map((x) => x.e);
}

/** Entries as TypeScript declarations, the way the model should read them. */
export const render = (entries: Entry[]) =>
  entries
    .map(
      (e) =>
        `// agentkit.${e.namespace}.${e.name}${e.doc ? ` — ${e.doc}` : ""}\n${e.signature.startsWith("type ") || e.signature.startsWith("interface ") ? e.signature : `function ${e.signature.replace(/^function\s+/, "").replace(/^async function\s+/, "")}`}`,
    )
    .join("\n\n");
