// Generic tree-sitter extractor (graphify `_extract_generic`), driven by LangConfig.
// Emits file / class / function / method / module-variable nodes, contains / method / imports /
// imports_from / re_exports / inherits / implements / calls edges, same-file call resolution, and
// raw calls + type-use facts for the corpus-level resolver.
import type { SgNode } from "@ast-grep/napi";
import { DeclIds, basename, fileStem, makeId, normalizeId } from "../ids.ts";
import type { Extraction, GEdge, GNode, RawCall, UseFact } from "../types.ts";
import { CONFIGS, parseSource, type LangConfig, type LangKey } from "./langs.ts";
import { packageRoot, relPosix, resolveJsModule, resolvePyModule } from "./resolve.ts";
import { addRationale, shortenRationale } from "./rationale.ts";

export interface FileCtx {
  rel: string;
  abs: string;
  root: string;
  source: string;
}

const JS_LANGS = new Set<LangKey>(["typescript", "tsx", "javascript"]);
const JS_FN_VALUES = new Set(["arrow_function", "function_expression", "function", "generator_function"]);
const CONST_VALUE_KINDS = new Set([
  "object",
  "array",
  "as_expression",
  "satisfies_expression",
  "call_expression",
  "new_expression",
]);

const line = (n: SgNode) => n.range().start.line + 1;
const named = (n: SgNode) => n.children().filter((c) => c.isNamed());
const kindOf = (n: SgNode) => n.kind() as string;

function stringValue(n: SgNode): string {
  const frag = n.children().find((c) => c.kind() === "string_fragment" || c.kind() === "string_content");
  return frag ? frag.text() : n.text().replace(/^[`'"]+|[`'" ]+$/g, "");
}

export function extractCode(lang: LangKey, ctx: FileCtx): Extraction {
  const cfg = CONFIGS[lang];
  let root: SgNode;
  try {
    root = parseSource(lang, ctx.source.endsWith("\n") ? ctx.source : `${ctx.source}\n`).root();
  } catch (e) {
    return { nodes: [], edges: [], error: String(e) };
  }
  return new Walker(lang, cfg, ctx).run(root);
}

class Walker {
  nodes: GNode[] = [];
  edges: GEdge[] = [];
  rawCalls: RawCall[] = [];
  uses: UseFact[] = [];
  seen = new Set<string>();
  stem: string;
  fileNid: string;
  decl: DeclIds;
  /** name → nid of top-level callables / types declared in this file. */
  local = new Map<string, string>();
  /** class nid → method name → method nid. */
  methods = new Map<string, Map<string, string>>();
  bodies: { nid: string; body: SgNode; cls?: string }[] = [];
  tracked = new Set<number>();
  callPairs = new Set<string>();
  typePaths = new Map<string, string>();

  constructor(
    readonly lang: LangKey,
    readonly cfg: LangConfig,
    readonly ctx: FileCtx,
  ) {
    this.stem = fileStem(ctx.rel);
    this.fileNid = makeId(this.stem);
    this.decl = new DeclIds([this.fileNid]);
  }

  run(root: SgNode): Extraction {
    this.addNode(this.fileNid, basename(this.ctx.rel), this.ctx.source ? 1 : null);
    if (JS_LANGS.has(this.lang)) this.buildTypeTable(root);
    if (this.lang === "python") this.buildPyTypeTable(root);
    this.walk(root, undefined);
    if (this.lang === "python")
      // function-local `from x import y` binds symbols (graphify keeps those; local `import x` it does not)
      for (const imp of root.findAll({
        rule: { kind: "import_from_statement" },
      }))
        this.pyImport(imp, true);
    // Calls: tracked bodies with their own caller, then everything else at module scope from the file.
    for (const b of this.bodies) this.walkCalls(b.body, b.nid, b.cls, true);
    // Module scope: only closures passed to top-level call statements (`describe("x", () => …)`)
    // are attributed to the file node, like graphify's #3124 branch; bare top-level calls are not.
    if (JS_LANGS.has(this.lang))
      for (const body of this.moduleClosures(root)) this.walkCalls(body, this.fileNid, undefined, true);
    if (JS_LANGS.has(this.lang)) addRationale(this.ctx, this, "js");
    if (this.lang === "python") {
      this.pythonDocstrings(root);
      this.pyUses(root);
    }
    return {
      nodes: this.nodes,
      edges: this.edges,
      raw_calls: this.rawCalls,
      uses: this.uses,
    };
  }

  /** Bodies of the topmost closures inside expression statements that are calls, outside any declaration. */
  moduleClosures(root: SgNode): SgNode[] {
    const out: SgNode[] = [];
    const topmost = (n: SgNode) => {
      for (const c of n.children()) {
        if (JS_FN_VALUES.has(kindOf(c))) {
          const b = c.field("body");
          if (b && !this.tracked.has(b.id())) out.push(b);
        } else topmost(c);
      }
    };
    const visit = (n: SgNode) => {
      for (const c of n.children()) {
        const k = kindOf(c);
        if (!c.isNamed() || this.cfg.boundaryTypes.has(k) || this.cfg.classTypes.has(k) || JS_FN_VALUES.has(k))
          continue;
        if (k === "expression_statement") {
          const call = c.children().find((x) => x.kind() === "call_expression" || x.kind() === "new_expression");
          if (call) topmost(call);
          continue;
        }
        if (k === "lexical_declaration" || k === "variable_declaration") continue;
        visit(c);
      }
    };
    visit(root);
    return out;
  }

  // ── emit helpers ──────────────────────────────────────────────────────────
  addNode(nid: string, label: string, ln: number | null, extra?: Partial<GNode>): void {
    if (this.seen.has(nid)) return;
    this.seen.add(nid);
    this.nodes.push({
      id: nid,
      label,
      file_type: "code",
      source_file: this.ctx.rel,
      source_location: ln === null ? null : `L${ln}`,
      ...extra,
    });
  }

  addEdge(source: string, target: string, relation: string, ln: number, extra?: Partial<GEdge>): void {
    this.edges.push({
      source,
      target,
      relation,
      confidence: "EXTRACTED",
      source_file: this.ctx.rel,
      source_location: `L${ln}`,
      weight: 1.0,
      ...extra,
    });
  }

  declNode(nid: string, name: string, kind: string, label: string, ln: number, extra?: Partial<GNode>): string {
    const id = this.decl.resolve(nid, name, kind, this.seen);
    this.addNode(id, label, ln, extra);
    return id;
  }

  /** A type name used here but maybe declared elsewhere: same-file declaration, else a sourceless stub. */
  ensureNamed(name: string, origin: string): string {
    const declared = this.local.get(name) ?? this.decl.lookup(name);
    if (declared) return declared;
    const nid = makeId(name);
    if (!this.seen.has(nid)) {
      this.seen.add(nid);
      this.nodes.push({
        id: nid,
        label: name,
        file_type: "code",
        source_file: "",
        source_location: "",
        origin_file: origin,
      });
    }
    return nid;
  }

  // ── declarations ──────────────────────────────────────────────────────────
  walk(node: SgNode, cls: string | undefined): void {
    const t = kindOf(node);
    if (this.cfg.importTypes.has(t) && this.imports(node)) return;
    if (this.cfg.classTypes.has(t)) return this.cls(node, cls);
    if (this.cfg.functionTypes.has(t)) return void this.fn(node, cls);
    if (JS_LANGS.has(this.lang) && (t === "lexical_declaration" || t === "variable_declaration") && !cls) {
      const p = node.parent()?.kind();
      if (p === "program" || p === "export_statement") return this.jsVars(node);
      return;
    }
    if (this.lang === "rust" && t === "impl_item") return this.rustImpl(node);
    if (this.lang === "rust" && (t === "const_item" || t === "static_item") && !cls) return this.constItem(node);
    if (this.lang === "go" && (t === "const_declaration" || t === "var_declaration") && !cls) return this.goVars(node);
    if (this.lang === "c" || this.lang === "cpp") {
      if (t === "type_definition") return this.cTypedef(node);
    }
    if (t === "decorated_definition") {
      const def = node.field("definition");
      if (def) this.walk(def, cls);
      return;
    }
    // Do not dive into expressions for declarations: they are walked for calls only.
    for (const c of node.children()) if (c.isNamed()) this.walk(c, cls);
  }

  nameOf(node: SgNode): string | null {
    const n = node.field("name");
    if (n) return n.text();
    if (this.lang === "go" && node.kind() === "type_spec") return null;
    for (const c of node.children()) {
      const k = kindOf(c);
      if (
        k === "identifier" ||
        k === "type_identifier" ||
        k === "constant" ||
        k === "property_identifier" ||
        k === "word"
      )
        return c.text();
    }
    return null;
  }

  cls(node: SgNode, parent: string | undefined): void {
    const t = kindOf(node);
    let name = this.nameOf(node);
    if (!name && (this.lang === "c" || this.lang === "cpp") && !node.field("body")) return;
    if (!name) return;
    if (this.lang === "ruby") name = name.replace(/^::/, "");
    const ln = line(node);
    let nid = parent ? makeId(parent, name) : makeId(this.stem, name);
    nid = this.declNode(nid, name, "type", name, ln, {
      _callable: true,
      _callable_class: true,
    });
    const parentPath = parent ? this.typePaths.get(parent) : undefined;
    const typePath = parentPath ? `${parentPath}.${name}` : name;
    this.typePaths.set(nid, typePath);
    const n = this.nodes.find((x) => x.id === nid)!;
    n.metadata = { ...(n.metadata ?? {}), type_path: typePath };
    if (!parent) this.local.set(name, nid);
    this.addEdge(parent && parent !== nid ? parent : this.fileNid, nid, "contains", ln);
    this.heritage(node, nid);
    if (JS_LANGS.has(this.lang)) this.recordFields(node, nid);
    // Class body: members.
    let body = node.field("body");
    if (this.lang === "go") body = node.field("type");
    if (this.lang === "ruby") body = node.children().find((c) => c.kind() === "body_statement") ?? null;
    if (!body) return;
    if (this.lang === "go") {
      const k = kindOf(body);
      if (k === "interface_type")
        for (const m of named(body))
          if (m.kind() === "method_elem" || m.kind() === "method_spec")
            this.method(m, nid, m.field("name")?.text() ?? "");
      return;
    }
    for (const m of body.children()) {
      if (!m.isNamed()) continue;
      const mk = kindOf(m);
      if (this.cfg.functionTypes.has(mk)) this.fn(m, nid);
      else if (this.cfg.classTypes.has(mk)) this.cls(m, nid);
      else if (mk === "decorated_definition") {
        const def = m.field("definition");
        if (def && this.cfg.functionTypes.has(kindOf(def))) this.fn(def, nid);
        else if (def && this.cfg.classTypes.has(kindOf(def))) this.cls(def, nid);
      } else if (JS_LANGS.has(this.lang) && (mk === "public_field_definition" || mk === "field_definition")) {
        const v = m.field("value");
        const pname = m.field("name")?.text();
        if (v && pname && JS_FN_VALUES.has(kindOf(v))) this.method(m, nid, pname, v.field("body") ?? v);
        else if (v) this.bodies.push({ nid, body: v, cls: nid });
      } else if (this.lang === "rust" || this.lang === "java" || this.lang === "cpp") {
        if (mk === "field_declaration" && this.lang === "cpp") {
          const d = m.field("declarator");
          if (d?.kind() === "function_declarator") {
            const fname = d.field("declarator")?.text();
            if (fname) this.method(m, nid, fname, null);
          }
        }
      }
    }
  }

  heritage(node: SgNode, nid: string): void {
    const ln = line(node);
    const push = (name: string, relation: string, at = ln) => {
      const clean = name.replace(/<.*$/s, "").split(/\.|::/).pop()!.trim();
      if (clean)
        this.uses.push({
          source: nid,
          name: clean,
          relation,
          context: "type",
          file: this.ctx.rel,
          line: at,
        });
    };
    if (JS_LANGS.has(this.lang)) {
      for (const c of node.children()) {
        const k = kindOf(c);
        if (k === "class_heritage") {
          let saw = false;
          for (const clause of c.children()) {
            const ck = kindOf(clause);
            if (ck === "extends_clause" || ck === "implements_clause") {
              saw = true;
              for (const x of named(clause))
                if (/identifier|generic_type|member_expression/.test(kindOf(x)))
                  push(x.text(), ck === "extends_clause" ? "inherits" : "implements", line(clause));
            }
          }
          if (!saw) for (const x of named(c)) push(x.text(), "inherits", line(c));
        } else if (k === "extends_type_clause") for (const x of named(c)) push(x.text(), "inherits", line(c));
      }
    } else if (this.lang === "python") {
      const sup = node.field("superclasses");
      if (sup)
        for (const a of named(sup)) {
          const k = kindOf(a);
          if (k === "identifier") this.addEdge(nid, this.ensureNamed(a.text(), this.ctx.rel), "inherits", ln);
          else if (k === "subscript") {
            const v = a.field("value");
            if (v?.kind() === "identifier") this.addEdge(nid, this.ensureNamed(v.text(), this.ctx.rel), "inherits", ln);
          }
        }
    } else if (this.lang === "java") {
      const sup = node.field("superclass");
      if (sup) for (const x of named(sup)) push(x.text(), "inherits");
      const ifs = node.field("interfaces");
      if (ifs) for (const x of ifs.findAll({ rule: { kind: "type_identifier" } })) push(x.text(), "implements");
      for (const c of node.children())
        if (c.kind() === "extends_interfaces")
          for (const x of c.findAll({ rule: { kind: "type_identifier" } })) push(x.text(), "inherits");
    } else if (this.lang === "cpp") {
      for (const c of node.children())
        if (c.kind() === "base_class_clause")
          for (const x of named(c))
            if (/type_identifier|qualified_identifier|template_type/.test(kindOf(x))) push(x.text(), "inherits");
    } else if (this.lang === "ruby") {
      const sup = node.field("superclass");
      if (sup) for (const x of named(sup)) push(x.text(), "inherits");
    } else if (this.lang === "rust" && kindOf(node) === "trait_item") {
      const b = node.field("bounds");
      if (b) for (const x of named(b)) if (x.kind() === "type_identifier") push(x.text(), "inherits");
    } else if (this.lang === "go") {
      const ty = node.field("type");
      if (ty?.kind() === "struct_type")
        for (const f of ty.findAll({ rule: { kind: "field_declaration" } }))
          if (!f.field("name")) {
            const tn = f.field("type");
            if (tn) push(tn.text().replace(/^\*/, ""), "embeds");
          }
    }
  }

  fn(node: SgNode, cls: string | undefined): string | null {
    const t = kindOf(node);
    let name: string | null;
    if (this.lang === "c" || this.lang === "cpp") name = cFuncName(node.field("declarator"));
    else name = this.nameOf(node);
    if (!name) return null;
    if (this.lang === "go" && t === "method_declaration") {
      const recv = node.field("receiver");
      const tn = recv?.find({ rule: { kind: "type_identifier" } })?.text();
      if (tn) {
        const owner = this.local.get(tn) ?? makeId(this.stem, tn);
        return this.method(node, owner, name, node.field("body"));
      }
    }
    if (cls) return this.method(node, cls, name, this.bodyOf(node));
    if ((this.lang === "c" || this.lang === "cpp") && name.includes("::")) {
      const [owner, meth] = [name.slice(0, name.lastIndexOf("::")), name.slice(name.lastIndexOf("::") + 2)];
      const ownerNid = this.local.get(owner.split("::").pop()!) ?? makeId(this.stem, owner.split("::").pop()!);
      return this.method(node, ownerNid, meth, this.bodyOf(node));
    }
    const ln = line(node);
    const nid = this.declNode(makeId(this.stem, name), name, "fn", `${name}()`, ln, { _callable: true });
    this.local.set(name, nid);
    this.addEdge(this.fileNid, nid, "contains", ln);
    const body = this.bodyOf(node);
    if (body) this.track(nid, body);
    if (this.lang === "python") this.pyFunctionExtras(node, nid, body);
    return nid;
  }

  bodyOf(node: SgNode): SgNode | null {
    return (
      node.field("body") ??
      node.children().find((c) => /block|compound_statement|statement_block|body_statement/.test(kindOf(c))) ??
      null
    );
  }

  method(node: SgNode, cls: string, name: string, body?: SgNode | null): string {
    const ln = line(node);
    if (this.lang === "ruby") name = name.replace(/[?!=]$/, (m) => (m === "?" ? "_q" : m === "!" ? "_bang" : "_set"));
    const nid = this.declNode(makeId(cls, name), name, "fn", `.${name}()`, ln, {
      _callable: true,
    });
    let m = this.methods.get(cls);
    if (!m) this.methods.set(cls, (m = new Map()));
    m.set(name, nid);
    this.addEdge(cls, nid, "method", ln);
    if (body === undefined) body = this.bodyOf(node);
    if (body) this.track(nid, body, cls);
    if (this.lang === "python") {
      this.pyFunctionExtras(node, nid, body ?? null, cls);
      const deco = node.parent()?.kind() === "decorated_definition" ? node.parent()! : null;
      if (
        deco
          ?.children()
          .some((d) => d.kind() === "decorator" && /^@\s*(functools\.)?(property|cached_property)\s*$/.test(d.text()))
      ) {
        let ps = this.properties.get(cls);
        if (!ps) this.properties.set(cls, (ps = new Map()));
        ps.set(name, nid);
      }
    }
    return nid;
  }

  properties = new Map<string, Map<string, string>>();
  paramsOf = new Map<string, Set<string>>();
  paramNames(nid: string): Set<string> {
    return this.paramsOf.get(nid) ?? new Set();
  }

  /** Python: annotation references (parameter_type / return_type / generic_arg) and nested defs. */
  pyFunctionExtras(node: SgNode, nid: string, body: SgNode | null, cls?: string, nestedDef = false) {
    const ln = line(node);
    const ps = new Set<string>();
    for (const p of node.field("parameters")?.children() ?? []) {
      const id =
        p.kind() === "identifier" ? p : (p.field("name") ?? p.children().find((c) => c.kind() === "identifier"));
      if (id) ps.add(id.text());
    }
    this.paramsOf.set(nid, ps);
    const refs: [string, string][] = [];
    for (const p of node.field("parameters")?.children() ?? [])
      if (p.kind() === "typed_parameter" || p.kind() === "typed_default_parameter")
        pyTypeRefs(p.field("type"), false, refs);
    const ret: [string, string][] = [];
    pyTypeRefs(node.field("return_type"), false, ret);
    if (!nestedDef) {
      for (const [name, role] of refs)
        this.typeRef(nid, name, role === "generic_arg" ? "generic_arg" : "parameter_type", ln);
      for (const [name, role] of ret)
        this.typeRef(nid, name, role === "generic_arg" ? "generic_arg" : "return_type", ln);
    }
    if (!body) return;
    // nested defs: own node under the enclosing function, own call scope
    const visit = (n: SgNode) => {
      for (const c of n.children()) {
        const k = kindOf(c);
        if (
          k === "function_definition" ||
          (k === "decorated_definition" && c.field("definition")?.kind() === "function_definition")
        ) {
          const def = k === "function_definition" ? c : c.field("definition")!;
          const name = def.field("name")?.text();
          if (!name) continue;
          const nl = line(def);
          const child = this.declNode(makeId(nid, name), name, "fn", `${name}()`, nl, { _callable: true });
          this.addEdge(nid, child, "contains", nl);
          let m = this.nested.get(nid);
          if (!m) this.nested.set(nid, (m = new Map()));
          m.set(name, child);
          this.scopeParent.set(child, nid);
          const b = def.field("body");
          if (b) this.track(child, b, cls);
          this.pyFunctionExtras(def, child, b, cls, true);
        } else if (k !== "class_definition" && k !== "lambda") visit(c);
      }
    };
    visit(body);
  }

  pyUses(root: SgNode) {
    if (!this.importAlias.size) return;
    for (let top of root.children()) {
      if (top.kind() === "decorated_definition") top = top.field("definition") ?? top;
      const k = kindOf(top);
      if (k !== "class_definition" && k !== "function_definition") continue;
      const name = top.field("name")?.text();
      const src = name ? this.local.get(name) : undefined;
      if (!src) continue;
      const first = new Map<string, number>();
      for (const id of top.findAll({
        rule: {
          kind: "identifier",
          not: { inside: { kind: "import_from_statement", stopBy: "end" } },
        },
      })) {
        const t = id.text();
        if (this.importAlias.has(t) && !first.has(t)) first.set(t, line(id));
      }
      for (const [t, ln] of first)
        this.uses.push({
          source: src,
          name: this.importAlias.get(t)!,
          relation: "py_uses",
          file: this.ctx.rel,
          line: ln,
        });
    }
  }

  nested = new Map<string, Map<string, string>>();
  scopeParent = new Map<string, string>();

  typeRef(src: string, name: string, context: string, ln: number) {
    const tgt = this.ensureNamed(name, this.ctx.rel);
    if (tgt !== src) this.addEdge(src, tgt, "references", ln, { context });
  }

  track(nid: string, body: SgNode, cls?: string) {
    this.bodies.push({ nid, body, cls });
    this.tracked.add(body.id());
  }

  jsVars(node: SgNode): void {
    for (const d of node.children()) {
      if (d.kind() !== "variable_declarator") continue;
      const nameNode = d.field("name");
      const value = d.field("value");
      if (!nameNode || nameNode.kind() !== "identifier" || !value) continue;
      const name = nameNode.text();
      const ln = line(d);
      if (JS_FN_VALUES.has(kindOf(value))) {
        const nid = this.declNode(makeId(this.stem, name), name, "fn", `${name}()`, ln, { _callable: true });
        this.local.set(name, nid);
        this.addEdge(this.fileNid, nid, "contains", ln);
        this.track(nid, value.field("body") ?? value);
      } else if (value.kind() === "class") {
        const nid = this.declNode(makeId(this.stem, name), name, "type", name, ln, {
          _callable: true,
          _callable_class: true,
          metadata: { type_path: name },
        });
        this.local.set(name, nid);
        this.addEdge(this.fileNid, nid, "contains", ln);
        const body = value.field("body");
        if (body) for (const m of body.children()) if (m.kind() === "method_definition") this.fn(m, nid);
      } else {
        if (node.kind() !== "lexical_declaration") continue;
        if (
          value.kind() === "call_expression" &&
          value.field("function")?.text() === "require" &&
          /^['"`]\./.test(value.field("arguments")?.text().slice(1) ?? "")
        )
          continue;
        const exported = node.parent()?.kind() === "export_statement";
        if (!exported && !CONST_VALUE_KINDS.has(kindOf(value))) continue;
        const nid = this.declNode(makeId(this.stem, name), name, "var", name, ln);
        this.local.set(name, nid);
        this.addEdge(this.fileNid, nid, "contains", ln);
        let inner: SgNode | null = value;
        while (inner && (inner.kind() === "as_expression" || inner.kind() === "satisfies_expression"))
          inner = named(inner)[0] ?? null;
        if (inner && (inner.kind() === "call_expression" || inner.kind() === "new_expression")) {
          // closures in the initializer (`const h = wrap(() => …)`) call on behalf of the const
          const stack = [inner];
          while (stack.length) {
            const n = stack.pop()!;
            for (const c of n.children()) {
              if (JS_FN_VALUES.has(kindOf(c))) {
                const b = c.field("body");
                if (b) this.track(nid, b);
              } else stack.push(c);
            }
          }
        }
      }
    }
  }

  pyAssign(node: SgNode): void {
    const a = node.children().find((c) => c.kind() === "assignment");
    const left = a?.field("left");
    if (!a || left?.kind() !== "identifier") return;
    const name = left.text();
    if (name === "__all__" || /^__\w+__$/.test(name)) return;
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) return; // module constants only
    const ln = line(node);
    const nid = this.declNode(makeId(this.stem, name), name, "var", name, ln);
    this.local.set(name, nid);
    this.addEdge(this.fileNid, nid, "contains", ln);
  }

  constItem(node: SgNode): void {
    const name = node.field("name")?.text();
    if (!name) return;
    const ln = line(node);
    const nid = this.declNode(makeId(this.stem, name), name, "var", name, ln);
    this.local.set(name, nid);
    this.addEdge(this.fileNid, nid, "contains", ln);
  }

  goVars(node: SgNode): void {
    for (const spec of node.findAll({
      rule: { any: [{ kind: "const_spec" }, { kind: "var_spec" }] },
    })) {
      for (const n of spec.children()) {
        if (n.kind() !== "identifier" || n.text() === "_") continue;
        const ln = line(spec);
        const nid = this.declNode(makeId(this.stem, n.text()), n.text(), "var", n.text(), ln);
        this.local.set(n.text(), nid);
        this.addEdge(this.fileNid, nid, "contains", ln);
      }
    }
  }

  cTypedef(node: SgNode): void {
    for (const c of named(node)) if (this.cfg.classTypes.has(kindOf(c)) && c.field("body")) this.cls(c, undefined);
    const d = node.field("declarator");
    if (d?.kind() === "type_identifier") {
      const ln = line(node);
      const nid = this.declNode(makeId(this.stem, d.text()), d.text(), "type", d.text(), ln, {
        _callable: true,
        _callable_class: true,
        metadata: { type_path: d.text() },
      });
      this.local.set(d.text(), nid);
      this.addEdge(this.fileNid, nid, "contains", ln);
    }
  }

  rustImpl(node: SgNode): void {
    const ty = node.field("type");
    if (!ty) return;
    const tname = (ty.kind() === "generic_type" ? ty.field("type")?.text() : ty.text())?.split("::").pop();
    if (!tname) return;
    const owner = this.local.get(tname) ?? makeId(this.stem, tname);
    if (!this.seen.has(owner)) {
      // impl for a type declared in another file: anchor methods on a sourceless stub of that type.
      this.ensureNamed(tname, this.ctx.rel);
    }
    const ownerNid = this.seen.has(owner) ? owner : makeId(tname);
    const trait = node.field("trait");
    if (trait) {
      const tr = (trait.kind() === "generic_type" ? trait.field("type")?.text() : trait.text())?.split("::").pop();
      if (tr)
        this.uses.push({
          source: ownerNid,
          name: tr,
          relation: "implements",
          context: "type",
          file: this.ctx.rel,
          line: line(node),
        });
    }
    const body = node.field("body");
    if (!body) return;
    for (const m of body.children())
      if (m.kind() === "function_item") this.method(m, ownerNid, m.field("name")?.text() ?? "", m.field("body"));
  }

  // ── imports ───────────────────────────────────────────────────────────────
  /** Returns true when the node was fully handled (no declaration walk needed). */
  imports(node: SgNode): boolean {
    if (JS_LANGS.has(this.lang)) return this.jsImport(node);
    if (this.lang === "python") return (this.pyImport(node), true);
    if (this.lang === "go") return (this.goImport(node), true);
    if (this.lang === "rust") return this.rustUse(node);
    if (this.lang === "java") return (this.javaImport(node), true);
    if (this.lang === "c" || this.lang === "cpp") return (this.cInclude(node), true);
    return false;
  }

  jsImport(node: SgNode): boolean {
    const reexport = node.kind() === "export_statement";
    let mod: SgNode | null = null;
    for (const c of node.children()) {
      if (c.kind() === "string") {
        mod = c;
        break;
      }
      if (c.kind() === "import_require_clause") {
        mod = c.children().find((s) => s.kind() === "string") ?? null;
        break;
      }
    }
    if (reexport && !mod) return false; // `export const …` / `export function …`: walk the declaration
    if (!mod) return true;
    const typeOnly = node.children().some((c) => c.kind() === "type" && !c.isNamed());
    const raw = stringValue(mod).trim();
    if (!raw) return true;
    const ln = line(node);
    const resolved = resolveJsModule(raw, this.ctx.abs);
    const inRoot = resolved && !relPosix(this.ctx.root, resolved).startsWith("..");
    const targetRel = resolved && inRoot ? relPosix(this.ctx.root, resolved) : null;
    const tgt = targetRel ? makeId(fileStem(targetRel)) : makeId("ref", packageRoot(raw));
    this.addEdge(this.fileNid, tgt, "imports_from", ln, {
      context: reexport ? "re-export" : "import",
      ...(typeOnly ? { type_only: true } : {}),
    });
    if (!targetRel) return true;
    const tstem = fileStem(targetRel);
    if (reexport) {
      for (const c of node.children())
        if (c.kind() === "export_clause")
          for (const spec of c.children())
            if (spec.kind() === "export_specifier") {
              const sym = spec.field("name")?.text();
              if (sym && sym !== "default")
                this.addEdge(this.fileNid, makeId(tstem, sym), "re_exports", ln, {
                  context: "re-export",
                  ...(typeOnly ? { type_only: true } : {}),
                });
            }
    } else {
      for (const c of node.children())
        if (c.kind() === "import_clause")
          for (const sub of c.children())
            if (sub.kind() === "named_imports")
              for (const spec of sub.children())
                if (spec.kind() === "import_specifier") {
                  const sym = spec.field("name")?.text();
                  if (sym) {
                    this.addEdge(this.fileNid, makeId(tstem, sym), "imports", ln, { context: "import" });
                    const alias = spec.field("alias")?.text() ?? sym;
                    this.importAlias.set(alias, makeId(tstem, sym));
                  }
                }
    }
    return true;
  }

  importAlias = new Map<string, string>();
  handledImports = new Set<number>();
  /** Python `import x [as y]`: local name → module node id (module-qualified calls target the module). */
  moduleAlias = new Map<string, string>();

  pyImport(node: SgNode, local = false): void {
    if (this.handledImports.has(node.id())) return;
    this.handledImports.add(node.id());
    const ln = line(node);
    if (node.kind() === "import_statement") {
      for (const c of named(node)) {
        const modNode = c.kind() === "aliased_import" ? c.field("name") : c;
        if (!modNode) continue;
        const mod = modNode.text();
        const hit = resolvePyModule(mod, this.ctx.abs, this.ctx.root);
        const tgt = hit && hit !== this.ctx.abs ? makeId(fileStem(relPosix(this.ctx.root, hit))) : makeId(mod);
        this.addEdge(this.fileNid, tgt, "imports", ln, { context: "import" });
        const alias = c.kind() === "aliased_import" ? c.field("alias")?.text() : mod.includes(".") ? undefined : mod;
        if (alias && node.parent()?.kind() === "module") this.moduleAlias.set(alias, tgt);
      }
      return;
    }
    const modNode = node.field("module_name");
    if (!modNode) return;
    const mod = modNode.text();
    const hit = resolvePyModule(mod, this.ctx.abs, this.ctx.root);
    const tgtRel = hit && hit !== this.ctx.abs ? relPosix(this.ctx.root, hit) : null;
    const reexport = basename(this.ctx.rel) === "__init__.py" && this.ctx.source.includes("__all__");
    const rel = reexport ? "re_exports" : "imports_from";
    const ctxName = reexport ? "export" : "import";
    let missing = makeId(mod.replace(/^\.+/, ""));
    if (!tgtRel && mod.startsWith(".")) {
      // unresolved relative module: id of the path it would live at (graphify `_missing_relative_module_name`)
      let level = 0;
      while (mod[level] === ".") level++;
      let base = this.ctx.rel.includes("/") ? this.ctx.rel.slice(0, this.ctx.rel.lastIndexOf("/")) : "";
      for (let i = 1; i < level; i++) base = base.includes("/") ? base.slice(0, base.lastIndexOf("/")) : "";
      missing = makeId(base, ...mod.slice(level).split("."));
    }
    if (!local) this.addEdge(this.fileNid, tgtRel ? makeId(fileStem(tgtRel)) : missing, rel, ln, { context: ctxName });
    for (const c of node.children()) {
      if (c.id() === modNode.id() || !c.isNamed()) continue;
      const nameNode = c.kind() === "aliased_import" ? c.field("name") : c.kind() === "dotted_name" ? c : null;
      if (!nameNode) continue;
      const sym = nameNode.text();
      const alias = c.kind() === "aliased_import" ? (c.field("alias")?.text() ?? sym) : sym;
      if (!tgtRel) continue;
      // `from pkg import submodule` binds a module, otherwise a symbol of the target file.
      const subHit = resolvePyModule(`${mod.endsWith(".") ? mod : mod + "."}${sym}`, this.ctx.abs, this.ctx.root);
      if (subHit && subHit !== this.ctx.abs) {
        if (!local)
          this.addEdge(this.fileNid, makeId(fileStem(relPosix(this.ctx.root, subHit))), rel, ln, { context: ctxName });
        continue;
      }
      const target = makeId(fileStem(tgtRel), sym);
      this.addEdge(this.fileNid, target, "imports", ln, {
        context: "import",
        target_file: tgtRel,
        import_name: sym,
      });
      this.importAlias.set(alias, target);
    }
  }

  goImport(node: SgNode): void {
    for (const spec of node.findAll({ rule: { kind: "import_spec" } })) {
      const path = spec.field("path");
      if (!path) continue;
      const raw = stringValue(path);
      this.addEdge(this.fileNid, makeId("ref", raw), "imports_from", line(spec), {
        context: "import",
        go_import_path: raw,
      });
    }
  }

  rustUse(node: SgNode): boolean {
    const ln = line(node);
    if (node.kind() === "mod_item") {
      if (node.field("body")) return false; // inline module: walk its items
      const name = node.field("name")?.text();
      if (!name) return true;
      const dir = this.ctx.abs.slice(0, this.ctx.abs.lastIndexOf("/"));
      const own = basename(this.ctx.abs);
      const base =
        own === "mod.rs" || own === "lib.rs" || own === "main.rs" ? dir : `${dir}/${own.replace(/\.rs$/, "")}`;
      for (const cand of [`${base}/${name}.rs`, `${base}/${name}/mod.rs`]) {
        if (Bun.file(cand).size > 0 || require("node:fs").existsSync(cand)) {
          this.addEdge(this.fileNid, makeId(fileStem(relPosix(this.ctx.root, cand))), "imports_from", ln, {
            context: "import",
          });
          return true;
        }
      }
      return true;
    }
    if (node.kind() === "extern_crate_declaration") {
      const name = node.field("name")?.text();
      if (name)
        this.addEdge(this.fileNid, makeId("ref", name), "imports_from", ln, {
          context: "import",
        });
      return true;
    }
    const arg = node.field("argument");
    if (!arg) return true;
    const text = arg.text().replace(/\s+/g, "");
    const first = text.split("::")[0]!.replace(/[{}]/g, "");
    if (!first) return true;
    if (["crate", "self", "super"].includes(first)) {
      // Leaf symbols of a crate-local use become imports to be resolved by name.
      for (const leaf of text.replace(/^.*?::/, "").split(/[{},]/)) {
        const sym = leaf.split("::").pop()!.split(" as ")[0]!;
        if (sym && sym !== "*" && sym !== "self") this.rustUses.push({ sym, line: ln });
      }
      return true;
    }
    if (["std", "core", "alloc"].includes(first) || /^[a-z_][a-z0-9_]*$/.test(first))
      this.addEdge(this.fileNid, makeId("ref", first), "imports_from", ln, {
        context: "import",
      });
    return true;
  }

  rustUses: { sym: string; line: number }[] = [];

  javaImport(node: SgNode): void {
    const text = node
      .text()
      .replace(/^import\s+(static\s+)?/, "")
      .replace(/;\s*$/, "")
      .trim();
    const parts = text.split(".");
    const sym = parts.at(-1)!;
    this.addEdge(this.fileNid, makeId("ref", parts.slice(0, -1).join(".") || text), "imports_from", line(node), {
      context: "import",
    });
    if (sym !== "*") this.rustUses.push({ sym, line: line(node) });
  }

  cInclude(node: SgNode): void {
    const p = node.field("path");
    if (!p) return;
    const ln = line(node);
    if (p.kind() === "system_lib_string") {
      this.addEdge(this.fileNid, makeId("ref", p.text().slice(1, -1)), "imports_from", ln, { context: "include" });
      return;
    }
    const raw = stringValue(p);
    const cand = `${this.ctx.abs.slice(0, this.ctx.abs.lastIndexOf("/"))}/${raw}`;
    const fs = require("node:fs") as typeof import("node:fs");
    const abs = require("node:path").normalize(cand) as string;
    if (fs.existsSync(abs))
      this.addEdge(this.fileNid, makeId(fileStem(relPosix(this.ctx.root, abs))), "imports_from", ln, {
        context: "include",
      });
    else
      this.addEdge(this.fileNid, makeId("ref", raw), "imports_from", ln, {
        context: "include",
      });
  }

  // ── calls ─────────────────────────────────────────────────────────────────
  walkCalls(node: SgNode, caller: string, cls: string | undefined, start = false): void {
    const t = kindOf(node);
    if (!start) {
      if (this.cfg.boundaryTypes.has(t) || this.cfg.classTypes.has(t)) return;
      if (this.tracked.has(node.id())) return;
      if (this.cfg.descendTypes.has(t)) {
        const b = node.field("body");
        if (b && this.tracked.has(b.id())) return;
      }
      if ((this.lang === "rust" && t === "impl_item") || (this.lang === "python" && t === "decorated_definition"))
        return;
    }
    if (this.cfg.callTypes.has(t)) this.call(node, caller, cls);
    if (this.lang === "python") {
      if (t === "attribute" && cls) {
        // `self.prop` read of a @property declared on the enclosing class
        const obj = node.field("object");
        const attr = node.field("attribute")?.text();
        const parent = node.parent();
        const isCallee = parent?.kind() === "call" && parent.field("function")?.id() === node.id();
        const isStore = parent?.kind() === "assignment" && parent.field("left")?.id() === node.id();
        const target = attr ? this.properties.get(cls)?.get(attr) : undefined;
        if (obj?.text() === "self" && target && !isCallee && !isStore && target !== caller) {
          const key = `${caller}\0${target}\0prop`;
          if (!this.callPairs.has(key)) {
            this.callPairs.add(key);
            this.addEdge(caller, target, "references", line(node), {
              context: "property_read",
            });
          }
        }
      } else if (t === "argument_list") {
        // a function passed by name as an argument is an indirect call
        const params = this.paramNames(caller);
        for (const arg of named(node)) {
          const a = arg.kind() === "keyword_argument" ? arg.field("value") : arg;
          if (!a || a.kind() !== "identifier" || params.has(a.text())) continue;
          const name = a.text();
          let target: string | undefined;
          for (let scope: string | undefined = caller; scope && !target; scope = this.scopeParent.get(scope))
            target = this.nested.get(scope)?.get(name);
          const local = this.local.get(name);
          if (
            !target &&
            local &&
            this.nodes.find((n) => n.id === local)?._callable &&
            !this.nodes.find((n) => n.id === local)?._callable_class
          )
            target = local;
          if (target && target !== caller) {
            const key = `${caller}\0${target}`;
            if (this.callPairs.has(key)) continue;
            this.callPairs.add(key);
            this.addEdge(caller, target, "indirect_call", line(a), {
              context: "argument",
              confidence: "INFERRED",
              confidence_score: 0.85,
            });
          }
        }
      }
    }
    for (const c of node.children()) if (c.isNamed()) this.walkCalls(c, caller, cls);
  }

  call(node: SgNode, caller: string, cls: string | undefined): void {
    const t = kindOf(node);
    let fnNode: SgNode | null;
    if (t === "new_expression") fnNode = node.field("constructor");
    else if (t === "jsx_opening_element" || t === "jsx_self_closing_element") fnNode = node.field("name");
    else if (t === "object_creation_expression") fnNode = node.field("type");
    else if (t === "macro_invocation") return;
    else fnNode = node.field(this.cfg.callFunctionField);
    if (!fnNode) return;
    let callee: string | null = null;
    let member = false;
    let selfCall = false;
    let recv: { type: string; exact: boolean } | undefined;
    const fk = kindOf(fnNode);
    if (this.lang === "java" && t === "method_invocation") {
      callee = fnNode.text();
      const obj = node.field("object");
      if (obj) {
        member = true;
        selfCall = obj.kind() === "this";
      }
    } else if (this.lang === "ruby") {
      callee = fnNode.text();
      const recv = node.field("receiver");
      if (recv) {
        member = true;
        selfCall = recv.kind() === "self";
      }
    } else if (this.lang === "bash") {
      callee = fnNode.text();
    } else if (fk === "identifier" || fk === "type_identifier" || fk === "property_identifier") {
      callee = fnNode.text();
    } else if (this.cfg.accessorTypes.has(fk)) {
      if (fk === "scoped_identifier" || fk === "qualified_identifier") {
        callee = fnNode.field("name")?.text() ?? null;
        const path = fnNode.field("path") ?? fnNode.field("scope");
        const q = path?.text().split("::").pop();
        if (q === "Self" && cls) selfCall = true;
        else if (q && /^[A-Z]/.test(q)) {
          // `Type::method()` → method of that type if declared here
          const owner = this.local.get(q);
          const target = owner ? this.methods.get(owner)?.get(callee ?? "") : undefined;
          if (target) return this.callEdge(caller, target, line(node));
          if (callee)
            this.rawCalls.push({
              caller,
              callee,
              member: false,
              file: this.ctx.rel,
              line: line(node),
              lang: this.lang,
              qualifier: q,
            } as RawCall);
          return;
        }
      } else {
        callee = fnNode.field(this.cfg.accessorField)?.text() ?? null;
        const obj = fnNode.field(this.cfg.accessorObjectField);
        member = true;
        if (obj && (obj.kind() === this.cfg.self || obj.text() === this.cfg.self || obj.kind() === "this"))
          selfCall = true;
        else if (this.lang === "python" && !cls && obj?.kind() === "identifier" && this.moduleAlias.has(obj.text())) {
          return this.callEdge(caller, this.moduleAlias.get(obj.text())!, line(node));
        } else if (this.lang === "python" && obj?.kind() === "identifier" && obj.text() === "cls") selfCall = true;
        else if (obj && (JS_LANGS.has(this.lang) || this.lang === "python")) recv = this.receiverType(obj, cls);
        if (this.lang === "go" && obj?.kind() === "identifier" && !selfCall) {
          // `pkg.Func()`: a package-qualified call, resolved cross-file by name.
          member = false;
        }
      }
    } else if (fk === "member_expression" || fk === "nested_identifier" || fk === "jsx_namespace_name") {
      callee = fnNode.field("property")?.text() ?? fnNode.text().split(".").pop()!;
      member = true;
    }
    if (!callee) return;
    callee = callee.replace(/[?!]$/, "");
    const ln = line(node);
    if (selfCall && cls) {
      const target = this.methods.get(cls)?.get(callee);
      if (target) return this.callEdge(caller, target, ln);
      return;
    }
    if (!member) {
      for (let scope: string | undefined = caller; scope; scope = this.scopeParent.get(scope)) {
        const hit = this.nested.get(scope)?.get(callee);
        if (hit) return this.callEdge(caller, hit, ln);
      }
      const target = this.local.get(callee);
      if (target && target !== this.fileNid) return this.callEdge(caller, target, ln);
    }
    this.rawCalls.push({
      caller,
      callee,
      member,
      file: this.ctx.rel,
      line: ln,
      lang: this.lang,
      ...(recv ? { receiver_type: recv.type, receiver_exact: recv.exact } : {}),
    });
  }

  /** TS/JS receiver typing: `x = new Foo()`, `(x: Foo)`, `this.x` typed fields, or `Foo.m()` itself. */
  receiverType(obj: SgNode, cls: string | undefined): { type: string; exact: boolean } | undefined {
    const k = kindOf(obj);
    if (k === "identifier") {
      const name = obj.text();
      let t = this.typeTable.get(name);
      if (this.lang === "python") {
        const scope = obj.ancestors().find((x) => x.kind() === "function_definition");
        t = (scope ? this.pyScopes.get(scope.id())?.get(name) : undefined) ?? this.pyScopes.get(-1)?.get(name);
      }
      if (t) return { type: t, exact: false };
      if (/^[A-Z]/.test(name) && (this.local.has(name) || this.importAlias.has(name)))
        return { type: name, exact: true };
      return undefined;
    }
    if (k === "attribute" && obj.field("object")?.text() === "self" && cls) {
      const cname = this.nodes.find((n) => n.id === cls)?.label;
      const t = this.pyFieldTypes.get(`py:${cname}`)?.get(obj.field("attribute")?.text() ?? "");
      if (t) return { type: t, exact: false };
    }
    if (k === "member_expression" && obj.field("object")?.kind() === "this" && cls) {
      const t = this.fieldTypes.get(cls)?.get(obj.field("property")?.text() ?? "");
      if (t) return { type: t, exact: false };
    }
    return undefined;
  }

  typeTable = new Map<string, string>();

  /** Python receiver bindings: `x = Cls(...)`, `x: Cls` params, `self.x = Cls(...)` fields (per class). */
  buildPyTypeTable(root: SgNode) {
    const ctor = (v: SgNode | null) => {
      if (v?.kind() !== "call") return undefined;
      const f = v.field("function");
      return f?.kind() === "identifier" && /^[A-Z]/.test(f.text()) ? f.text() : undefined;
    };
    for (const a of root.findAll({ rule: { kind: "assignment" } })) {
      const left = a.field("left");
      const ty = ctor(a.field("right")) ?? (a.field("type") ? pyBareType(a.field("type")) : undefined);
      if (!left || !ty) continue;
      if (left.kind() === "identifier") {
        const scope = a.ancestors().find((x) => x.kind() === "function_definition");
        const table = this.scopeTable(scope ? scope.id() : -1);
        if (!table.has(left.text())) table.set(left.text(), ty);
      } else if (left.kind() === "attribute" && left.field("object")?.text() === "self") {
        const cls = a.ancestors().find((x) => x.kind() === "class_definition");
        const cname = cls?.field("name")?.text();
        if (!cname) continue;
        const key = `py:${cname}`;
        let m = this.pyFieldTypes.get(key);
        if (!m) this.pyFieldTypes.set(key, (m = new Map()));
        const f = left.field("attribute")!.text();
        if (!m.has(f)) m.set(f, ty);
      }
    }
  }
  pyFieldTypes = new Map<string, Map<string, string>>();
  pyScopes = new Map<number, Map<string, string>>();
  scopeTable(id: number) {
    let t = this.pyScopes.get(id);
    if (!t) this.pyScopes.set(id, (t = new Map()));
    return t;
  }
  fieldTypes = new Map<string, Map<string, string>>();

  /** File-scoped receiver bindings (first binding wins). */
  buildTypeTable(root: SgNode) {
    const bare = (ann: SgNode | null): string | undefined => {
      if (!ann) return undefined;
      const kids = named(ann);
      if (kids.length === 1 && kids[0]!.kind() === "type_identifier") return kids[0]!.text();
      if (kids.length === 1 && kids[0]!.kind() === "union_type") {
        const ms = named(kids[0]!);
        const ids = ms.filter((m) => m.kind() === "type_identifier");
        if (ids.length === 1 && ms.every((m) => m.kind() === "type_identifier" || /^(undefined|null)$/.test(m.text())))
          return ids[0]!.text();
      }
      return undefined;
    };
    const stack = [root];
    while (stack.length) {
      const n = stack.pop()!;
      const t = kindOf(n);
      if (t === "variable_declarator") {
        const nm = n.field("name");
        const v = n.field("value");
        if (nm?.kind() === "identifier") {
          let ty: string | undefined;
          if (v?.kind() === "new_expression") {
            const c = v.field("constructor");
            if (c && (c.kind() === "identifier" || c.kind() === "type_identifier")) ty = c.text();
          }
          ty ??= bare(n.field("type"));
          if (ty && !this.typeTable.has(nm.text())) this.typeTable.set(nm.text(), ty);
        }
      } else if (t === "required_parameter" || t === "optional_parameter") {
        const pat = n.field("pattern");
        const ty = bare(n.field("type"));
        if (pat?.kind() === "identifier" && ty && !this.typeTable.has(pat.text())) this.typeTable.set(pat.text(), ty);
      }
      for (const c of n.children()) if (c.isNamed()) stack.push(c);
    }
  }

  recordFields(classNode: SgNode, nid: string) {
    const body = classNode.field("body");
    if (!body) return;
    const m = new Map<string, string>();
    for (const mem of body.children()) {
      const k = kindOf(mem);
      if (k === "public_field_definition" || k === "property_signature") {
        const name = mem.field("name")?.text();
        const ann = mem.field("type");
        const id = ann ? named(ann) : [];
        if (name && id.length === 1 && id[0]!.kind() === "type_identifier") m.set(name, id[0]!.text());
        const v = mem.field("value");
        if (name && v?.kind() === "new_expression") {
          const c = v.field("constructor");
          if (c) m.set(name, c.text());
        }
      } else if (k === "method_definition" && mem.field("name")?.text() === "constructor") {
        for (const p of mem.field("parameters")?.children() ?? []) {
          if (!p.children().some((c) => c.kind() === "accessibility_modifier" || c.kind() === "readonly")) continue;
          const pat = p.field("pattern");
          const id = p.field("type") ? named(p.field("type")!) : [];
          if (pat && id.length === 1 && id[0]!.kind() === "type_identifier") m.set(pat.text(), id[0]!.text());
        }
      }
    }
    if (m.size) this.fieldTypes.set(nid, m);
  }

  callEdge(caller: string, target: string, ln: number) {
    const key = `${caller}\0${target}`;
    if (this.callPairs.has(key)) return;
    this.callPairs.add(key);
    this.addEdge(caller, target, "calls", ln, { context: "call" });
  }

  // ── python docstrings ─────────────────────────────────────────────────────
  pythonDocstrings(root: SgNode) {
    const doc = (body: SgNode | null): [string, number] | null => {
      if (!body) return null;
      for (const c of body.children()) {
        if (c.kind() === "comment") continue;
        if (c.kind() === "expression_statement") {
          const s = c.children().find((x) => x.kind() === "string" || x.kind() === "concatenated_string");
          if (s) {
            const text = s
              .text()
              .replace(/^["']+|["']+$/g, "")
              .trim();
            if (text.length > 20) return [text, line(c)];
          }
        }
        break;
      }
      return null;
    };
    const add = (text: string, ln: number, parent: string) => {
      const rid = makeId(this.stem, "rationale", String(ln));
      this.addNode(rid, shortenRationale(text), ln, { file_type: "rationale" });
      this.addEdge(rid, parent, "rationale_for", ln);
    };
    if (!/^(#.*\n)*\s*["']{0,3}\s*(auto-?generated|generated by|do not edit)/i.test(this.ctx.source)) {
      const d = doc(root);
      if (d) add(d[0], d[1], this.fileNid);
    }
    const walk = (n: SgNode, parent: string) => {
      const k = kindOf(n);
      if (k === "class_definition" || k === "function_definition") {
        const name = n.field("name")?.text();
        const body = n.field("body");
        if (!name || !body) return;
        const nid = parent === this.fileNid ? makeId(this.stem, name) : makeId(parent, name);
        if (this.seen.has(nid)) {
          const d = doc(body);
          if (d) add(d[0], d[1], nid);
        }
        if (k === "class_definition") for (const c of body.children()) walk(c, nid);
        return;
      }
      if (k === "decorated_definition") {
        const def = n.field("definition");
        if (def) walk(def, parent);
        return;
      }
      for (const c of n.children()) if (c.isNamed() && k === "module") walk(c, parent);
    };
    walk(root, this.fileNid);
    // `# NOTE:` style rationale comments
    addRationale(this.ctx, this, "python");
  }
}

function cFuncName(decl: SgNode | null): string | null {
  for (let d = decl, i = 0; d && i < 8; i++) {
    const k = kindOf(d);
    if (k === "identifier" || k === "field_identifier") return d.text();
    if (k === "qualified_identifier" || k === "destructor_name" || k === "operator_name")
      return d.text().replace(/\s+/g, "");
    d = d.field("declarator");
  }
  return null;
}

export { normalizeId };

const PY_CONTAINERS = new Set(
  "list dict set tuple frozenset type List Dict Set Tuple FrozenSet Type Optional Union Sequence Iterable Mapping MutableMapping Iterator Callable Awaitable AsyncIterable AsyncIterator Coroutine Generator AsyncGenerator ContextManager AsyncContextManager Annotated ClassVar Final Literal Concatenate ParamSpec TypeVar None Ellipsis Self".split(
    " ",
  ),
);
const PY_NOISE = new Set(
  "str int float bool bytes bytearray complex object True False MagicMock Mock AsyncMock NonCallableMock NonCallableMagicMock PropertyMock patch sentinel".split(
    " ",
  ),
);

/** graphify `_python_collect_type_refs`: type names in an annotation, containers skipped but their args kept. */
function pyTypeRefs(node: SgNode | null, generic: boolean, out: [string, string][]): void {
  if (!node) return;
  const t = kindOf(node);
  const role = generic ? "generic_arg" : "type";
  const ok = (n: string) => n && !PY_CONTAINERS.has(n) && !PY_NOISE.has(n);
  if (t === "type") {
    for (const c of named(node)) pyTypeRefs(c, generic, out);
  } else if (t === "identifier") {
    if (ok(node.text())) out.push([node.text(), role]);
  } else if (t === "attribute") {
    const tail = node.text().split(".").pop()!;
    if (ok(tail)) out.push([tail, role]);
  } else if (t === "generic_type") {
    for (const c of node.children()) {
      if (c.kind() === "identifier" && ok(c.text())) out.push([c.text(), role]);
      else if (c.kind() === "type_parameter") for (const sub of named(c)) pyTypeRefs(sub, true, out);
    }
  } else if (t === "subscript") {
    const v = node.field("value");
    if (v) pyTypeRefs(v, generic, out);
    for (const c of named(node)) if (!v || c.id() !== v.id()) pyTypeRefs(c, true, out);
  } else if (t === "string") {
    // forward reference: "ClassName" is left unresolved, like graphify
  } else for (const c of named(node)) pyTypeRefs(c, generic, out);
}

function pyBareType(t: SgNode | null): string | undefined {
  if (!t) return undefined;
  const kids = named(t);
  const one = kids.length === 1 ? kids[0]! : t;
  return one.kind() === "identifier" && /^[A-Z]/.test(one.text()) && !PY_CONTAINERS.has(one.text())
    ? one.text()
    : undefined;
}
