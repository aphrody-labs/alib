// Rust extractor (graphify/extractors/rust.py): items, impl methods, enum variants (case_of),
// field / parameter / return / generic type references, trait implements/inherits, macros,
// `use` imports, in-file calls and scoped / self raw calls for corpus resolution.
import type { SgNode } from "@ast-grep/napi";
import { DeclIds, basename, fileStem, makeId } from "../ids.ts";
import type { Extraction, GEdge, GNode, RawCall } from "../types.ts";
import { parseSource } from "./langs.ts";
import type { FileCtx } from "./engine.ts";

const BUILTIN_TYPES = new Set(
  "String str Option Result Vec VecDeque Box Rc Arc Weak RefCell Cell Cow Pin HashMap HashSet BTreeMap BTreeSet BinaryHeap Path PathBuf OsStr OsString CStr CString Duration Instant SystemTime Ordering Range RangeInclusive RangeFrom RangeTo RangeFull PhantomData ManuallyDrop NonZeroU8 NonZeroU16 NonZeroU32 NonZeroU64 NonZeroUsize Some None Ok Err Self Default Clone Copy Debug Display Error From Into TryFrom TryInto AsRef AsMut Iterator IntoIterator Extend PartialEq Eq PartialOrd Ord Hash Send Sync Sized Drop Deref DerefMut Future Fn FnMut FnOnce".split(
    " ",
  ),
);
const LANGUAGE_GLOBALS = new Set(
  "String Number Boolean Object Array Symbol BigInt Date RegExp Error Promise Map Set JSON Math console str int float bool list dict set tuple bytes len range print open type super sorted min max sum map filter zip any all abs iter next hash id repr Int Double Float Bool Data UUID View Color Font".split(
    " ",
  ),
);
const TRAIT_METHOD_BLOCKLIST = new Set(
  "new default parse from_str now clone into from to_string to_owned len is_empty iter next build start run init app get set push pop insert remove contains collect map filter unwrap expect ok err some none send recv lock read write".split(
    " ",
  ),
);
const PRIMITIVES = new Set("bool char str f32 f64 i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize".split(" "));
const EXPRESSION_MACROS = new Set(
  "assert assert_eq assert_ne debug_assert debug_assert_eq debug_assert_ne dbg eprint eprintln format format_args panic print println todo unimplemented unreachable vec write writeln debug error info trace warn".split(
    " ",
  ),
);
const TYPE_ITEMS = new Set(["struct_item", "enum_item", "trait_item", "union_item", "type_item"]);

const k = (n: SgNode) => n.kind() as string;
const line = (n: SgNode) => n.range().start.line + 1;
const named = (n: SgNode) => n.children().filter((c) => c.isNamed());
const sha6 = (s: string) => new Bun.CryptoHasher("sha1").update(s).digest("hex").slice(0, 6);

function typeRefs(node: SgNode | null, generic: boolean, out: [string, string][], local: Set<string>) {
  if (!node) return;
  const t = k(node);
  const keep = (x: string) => !!x && (!BUILTIN_TYPES.has(x) || local.has(x));
  const role = generic ? "generic_arg" : "type";
  if (t === "primitive_type") return;
  if (t === "type_identifier") {
    if (keep(node.text())) out.push([node.text(), role]);
    return;
  }
  if (t === "scoped_type_identifier") {
    const x = node.text().split("::").pop()!;
    if (keep(x)) out.push([x, role]);
    return;
  }
  if (t === "generic_type") {
    const nn =
      node.field("type") ??
      node.children().find((c) => k(c) === "type_identifier" || k(c) === "scoped_type_identifier") ??
      null;
    if (nn) {
      const x = nn.text().split("::").pop()!;
      if (keep(x)) out.push([x, role]);
    }
    for (const c of node.children())
      if (k(c) === "type_arguments") for (const a of named(c)) typeRefs(a, true, out, local);
    return;
  }
  for (const c of named(node)) typeRefs(c, generic, out, local);
}

export function lastSegment(text: string): string {
  text = text.trim().replace(/^(?:&\s*(?:'\w+\s+)?(?:mut\s+)?|dyn\s+)/, "");
  let depth = 0;
  let kept = "";
  for (const ch of text) {
    if (ch === "<") depth++;
    else if (ch === ">") depth = Math.max(depth - 1, 0);
    else if (depth === 0) kept += ch;
  }
  const segs = kept
    .split("::")
    .map((s) => s.trim())
    .filter(Boolean);
  return segs.at(-1) ?? "";
}

function useModule(arg: string): string {
  const clean = arg.split("{")[0]!.replace(/:+$/, "").replace(/\*$/, "").replace(/:+$/, "");
  return clean.split("::").at(-1)!.trim();
}

function useBindings(node: SgNode, prefix = "", selfPath = ""): [string, number][] {
  const t = k(node);
  const ln = line(node);
  if (t === "use_list") return named(node).flatMap((c) => useBindings(c, prefix, selfPath));
  if (t === "scoped_use_list") {
    const path = node.field("path");
    const group = node.field("list");
    if (!group) return [];
    const full = node.text();
    const lead = prefix + full.slice(0, group.range().start.index - node.range().start.index);
    const owner = path ? prefix + path.text() : "";
    return useBindings(group, lead, owner);
  }
  let alias = "";
  let n: SgNode | null = node;
  if (t === "use_as_clause") {
    n = node.field("path");
    alias = n ? node.text().slice(n.range().end.index - node.range().start.index) : "";
  }
  if (n && k(n) === "self" && selfPath) return [[selfPath + alias, ln]];
  if (n && ["use_wildcard", "identifier", "scoped_identifier", "crate", "self", "super"].includes(k(n)))
    return [[prefix + n.text() + alias, ln]];
  return [];
}

/** Identifier calls written inside a macro's token tree (`println!("{}", f(x))`). */
function macroArgCalls(tree: SgNode): [string, number][] {
  const found: [string, number][] = [];
  const stack = [tree];
  while (stack.length) {
    const t = stack.pop()!;
    const ch = t.children();
    ch.forEach((c, i) => {
      if (k(c) === "token_tree") return void stack.push(c);
      if (k(c) !== "identifier" || i + 1 >= ch.length) return;
      const nxt = ch[i + 1]!;
      if (k(nxt) !== "token_tree" || nxt.children()[0]?.kind() !== "(") return;
      if (i > 0 && [".", "::", "fn", "$", "#"].includes(k(ch[i - 1]!))) return;
      found.push([c.text(), line(c)]);
    });
  }
  return found.sort((a, b) => a[1] - b[1]);
}

const isTraitRef = (node: SgNode, idx: number, role: string) => {
  const n = k(node) === "higher_ranked_trait_bound" ? (node.field("type") ?? node) : node;
  return idx === 0 && role === "type" && k(n) !== "function_type";
};

export function extractRust(ctx: FileCtx): Extraction {
  let root: SgNode;
  try {
    root = parseSource("rust", ctx.source).root();
  } catch (e) {
    return { nodes: [], edges: [], error: String(e) };
  }
  const stem = fileStem(ctx.rel);
  const nodes: GNode[] = [];
  const edges: GEdge[] = [];
  const seen = new Set<string>();
  const byId = new Map<string, GNode>();
  const bodies: [string, SgNode, string | null][] = [];
  const rawCalls: RawCall[] = [];
  const useRoots = new Map<string, Set<string>>();
  const macros = new Map<string, string>();
  const inlineMods = new Set<string>();
  const implMethods = new Map<string, Set<string>>();
  const fileNid = makeId(stem);
  const addNode = (id: string, label: string, ln: number, extra?: Partial<GNode>) => {
    if (seen.has(id)) return;
    seen.add(id);
    const n: GNode = {
      id,
      label,
      file_type: "code",
      source_file: ctx.rel,
      source_location: `L${ln}`,
      ...extra,
    };
    byId.set(id, n);
    nodes.push(n);
  };
  const addEdge = (s: string, t: string, relation: string, ln: number, extra?: Partial<GEdge>) =>
    edges.push({
      source: s,
      target: t,
      relation,
      confidence: "EXTRACTED",
      source_file: ctx.rel,
      source_location: `L${ln}`,
      weight: 1.0,
      ...extra,
    });
  addNode(fileNid, basename(ctx.rel), 1);
  const decl = new DeclIds([fileNid]);

  // pre-scan: declared items (to salt colliding ids) and impl member names
  const items = new Map<string, Set<string>>(); // nid → "T:name" | "F:name"
  const declaredTypes = new Map<string, Set<string>>();
  const implMemberNames = new Map<string, Set<string>>();
  const implBare = new Map<number, string>();
  const scan = (n: SgNode) => {
    const t = k(n);
    if (TYPE_ITEMS.has(t) || ["function_item", "function_signature_item", "static_item", "const_item"].includes(t)) {
      const name = n.field("name")?.text();
      if (!name || ((t === "static_item" || t === "const_item") && name === "_")) return;
      const nid = makeId(stem, name);
      const isType = TYPE_ITEMS.has(t);
      if (!items.has(nid)) items.set(nid, new Set());
      items.get(nid)!.add(`${isType ? "T" : "F"}:${name}`);
      if (isType) {
        if (!declaredTypes.has(nid)) declaredTypes.set(nid, new Set());
        declaredTypes.get(nid)!.add(name);
      }
      return;
    }
    if (t === "impl_item") {
      const ty = n.field("type");
      if (ty) {
        const tn = ty.text().trim();
        const refs: [string, string][] = [];
        typeRefs(ty, false, refs, new Set());
        const bare = refs.find((r) => r[1] === "type")?.[0] ?? tn;
        const pre = makeId(stem, tn);
        if (!items.has(pre)) items.set(pre, new Set());
        items.get(pre)!.add(`T:${bare}`);
        implBare.set(n.range().start.index, bare);
        for (const c of n.field("body")?.children() ?? []) {
          if (!["function_item", "function_signature_item", "static_item", "const_item"].includes(k(c))) continue;
          const mn = c.field("name")?.text();
          if (!mn || mn === "_") continue;
          const key = makeId(pre, mn);
          if (!implMemberNames.has(key)) implMemberNames.set(key, new Set());
          implMemberNames.get(key)!.add(mn);
        }
      }
      return;
    }
    if (t === "use_declaration") return;
    for (const c of n.children()) scan(c);
  };
  scan(root);
  for (const m of root.findAll({
    rule: {
      kind: "mod_item",
      has: { field: "body", kind: "declaration_list" },
    },
  })) {
    const nm = m.field("name")?.text();
    if (nm) inlineMods.add(nm);
  }
  const localTypes = new Set<string>();
  for (const [nid, names] of declaredTypes)
    for (const name of names)
      if ([...items.get(nid)!].every((x) => !x.endsWith(`:${name}`) || x.startsWith("T:"))) localTypes.add(name);

  const fileItemNid = (plain: string, name: string) => {
    let nid = plain;
    const names = new Set([...(items.get(plain) ?? [])].map((x) => x.slice(2)));
    const dt = declaredTypes.get(plain);
    if (names.size >= 2 && names.has(name) && !(dt && dt.size === 1 && dt.has(name))) nid = makeId(plain, sha6(name));
    return decl.resolve(nid, name, "type", seen);
  };
  const implMemberNid = (parent: string, pre: string | null, name: string) => {
    let nid = makeId(parent, name);
    if (!pre) return nid;
    const names = implMemberNames.get(makeId(pre, name));
    if (names && names.size >= 2 && names.has(name)) nid = makeId(nid, sha6(name));
    return nid;
  };
  const ensureNamed = (name: string): string => {
    let nid = fileItemNid(makeId(stem, name), name);
    if (seen.has(nid) || localTypes.has(name)) return nid;
    nid = makeId(name);
    if (!seen.has(nid)) {
      seen.add(nid);
      const n: GNode = {
        id: nid,
        label: name,
        file_type: "code",
        source_file: "",
        source_location: "",
        origin_file: ctx.rel,
      };
      byId.set(nid, n);
      nodes.push(n);
    }
    return nid;
  };
  const refEdges = (src: string, typeNode: SgNode | null, ln: number, base: string) => {
    const refs: [string, string][] = [];
    typeRefs(typeNode, false, refs, localTypes);
    for (const [name, role] of refs) {
      const tgt = ensureNamed(name);
      if (tgt !== src)
        addEdge(src, tgt, "references", ln, {
          context: role === "generic_arg" ? "generic_arg" : base,
        });
    }
  };
  const paramReturnRefs = (fn: SgNode, nid: string, ln: number) => {
    for (const p of fn.field("parameters")?.children() ?? [])
      if (k(p) === "parameter") refEdges(nid, p.field("type"), ln, "parameter_type");
    const rt = fn.field("return_type");
    if (rt) refEdges(nid, rt, ln, "return_type");
  };

  const walk = (
    node: SgNode,
    implNid: string | null = null,
    implType: string | null = null,
    implPre: string | null = null,
  ): void => {
    const t = k(node);
    if (t === "function_item" || t === "function_signature_item") {
      const name = node.field("name")?.text();
      if (!name) return;
      const ln = line(node);
      let nid: string;
      if (implNid) {
        nid = implMemberNid(implNid, implPre, name);
        addNode(nid, `.${name}()`, ln, { _callable: true });
        addEdge(implNid, nid, "method", ln);
        if (implType && t === "function_item") {
          const key = `${lastSegment(implType)}\0${name}`;
          if (!implMethods.has(key)) implMethods.set(key, new Set());
          implMethods.get(key)!.add(nid);
        }
      } else {
        nid = fileItemNid(makeId(stem, name), name);
        addNode(nid, `${name}()`, ln, { _callable: true });
        addEdge(fileNid, nid, "contains", ln);
      }
      paramReturnRefs(node, nid, ln);
      const body = node.field("body");
      if (body && t === "function_item") bodies.push([nid, body, implType]);
      return;
    }
    if (t === "macro_definition") {
      const name = node.field("name")?.text();
      if (name) {
        const nid = makeId(stem, "macro", name);
        addNode(nid, `${name}!`, line(node));
        addEdge(fileNid, nid, "contains", line(node));
        if (!macros.has(name)) macros.set(name, nid);
      }
      return;
    }
    if (t === "type_item" && node.parent()?.parent()?.kind() === "impl_item") return;
    if (TYPE_ITEMS.has(t)) {
      const name = node.field("name")?.text();
      if (!name) return;
      const ln = line(node);
      const nid = fileItemNid(makeId(stem, name), name);
      addNode(nid, name, ln, { _callable: true, _callable_class: true });
      addEdge(fileNid, nid, "contains", ln);
      if (t === "trait_item")
        for (const c of node.children()) {
          if (k(c) !== "trait_bounds") continue;
          for (const sub of named(c)) {
            const refs: [string, string][] = [];
            typeRefs(sub, false, refs, localTypes);
            refs.forEach(([rn, role], idx) => {
              const tgt = ensureNamed(rn);
              if (tgt === nid) return;
              if (isTraitRef(sub, idx, role)) addEdge(nid, tgt, "inherits", ln);
              else addEdge(nid, tgt, "references", ln, { context: "generic_arg" });
            });
          }
        }
      if (t === "struct_item" || t === "union_item") {
        for (const c of node.children()) {
          if (k(c) === "field_declaration_list")
            for (const f of c.children())
              if (k(f) === "field_declaration") refEdges(nid, f.field("type"), line(f), "field");
          if (k(c) === "ordered_field_declaration_list")
            for (const tc of named(c)) if (/type/.test(k(tc))) refEdges(nid, tc, line(c), "field");
        }
      }
      if (t === "enum_item")
        for (const c of node.children()) {
          if (k(c) !== "enum_variant_list") continue;
          for (const v of c.children()) {
            if (k(v) !== "enum_variant") continue;
            const vl = line(v);
            const vn = v
              .children()
              .find((x) => k(x) === "identifier")
              ?.text();
            if (vn) {
              const vid = makeId(nid, vn);
              addNode(vid, vn, vl);
              addEdge(nid, vid, "case_of", vl);
            }
            for (const vc of v.children()) {
              if (k(vc) === "ordered_field_declaration_list")
                for (const tc of named(vc)) if (/type/.test(k(tc))) refEdges(nid, tc, vl, "field");
              if (k(vc) === "field_declaration_list")
                for (const f of vc.children())
                  if (k(f) === "field_declaration") refEdges(nid, f.field("type"), line(f), "field");
            }
          }
        }
      if (t === "trait_item") for (const ch of node.field("body")?.children() ?? []) walk(ch, nid);
      return;
    }
    if (t === "static_item" || t === "const_item") {
      const name = node.field("name")?.text();
      if (!name || name === "_") return;
      const ln = line(node);
      let nid: string;
      if (implNid) {
        nid = implMemberNid(implNid, implPre, name);
        addNode(nid, `.${name}`, ln);
        addEdge(implNid, nid, "contains", ln);
      } else {
        nid = fileItemNid(makeId(stem, name), name);
        addNode(nid, name, ln);
        addEdge(fileNid, nid, "contains", ln);
      }
      refEdges(nid, node.field("type"), ln, "field");
      return;
    }
    if (t === "impl_item") {
      const ty = node.field("type");
      const trait = node.field("trait");
      let implNid2: string | null = null;
      let bare: string | null = null;
      let pre: string | null = null;
      const ln = line(node);
      if (ty) {
        const tn = ty.text().trim();
        pre = makeId(stem, tn);
        implNid2 = fileItemNid(pre, implBare.get(node.range().start.index) ?? tn);
        addNode(implNid2, tn, ln, { _callable: true, _callable_class: true });
        bare = tn.split("<")[0]!.trim();
      }
      if (trait && implNid2) {
        const refs: [string, string][] = [];
        typeRefs(trait, false, refs, localTypes);
        refs.forEach(([rn, role], idx) => {
          const tgt = ensureNamed(rn);
          if (tgt === implNid2) return;
          if (isTraitRef(trait, idx, role)) addEdge(implNid2!, tgt, "implements", ln);
          else
            addEdge(implNid2!, tgt, "references", ln, {
              context: "generic_arg",
            });
        });
      }
      for (const ch of node.field("body")?.children() ?? []) walk(ch, implNid2, bare, pre);
      return;
    }
    if (t === "use_declaration") {
      const arg = node.field("argument");
      if (!arg) return;
      const scopeMods = new Set(
        (node.parent()?.children() ?? []).filter((s) => k(s) === "mod_item").map((s) => s.field("name")?.text() ?? ""),
      );
      const nameUse = (written: string, path: string) => {
        const first = path
          .replace(/^[: ]+/, "")
          .split("::")[0]!
          .trim();
        const bound = written.split(" as ").at(-1)!.trim();
        const ident = first.match(/^[A-Za-z_][A-Za-z0-9_]*/);
        const add = (r: string) => {
          if (!useRoots.has(bound)) useRoots.set(bound, new Set());
          useRoots.get(bound)!.add(r);
        };
        if (
          ["crate", "self", "super"].includes(first) ||
          (ident && scopeMods.has(ident[0]) && !path.trimStart().startsWith("::"))
        )
          add("crate");
        else add(first);
      };
      const mod = useModule(arg.text());
      const grouped = k(arg) === "use_list" || k(arg) === "scoped_use_list";
      if (mod) {
        addEdge(fileNid, makeId(mod), "imports_from", line(node), {
          context: "import",
          ...(grouped ? { _rust_use_group: true } : {}),
        });
        nameUse(mod, arg.text());
      }
      if (grouped)
        for (const [binding, bl] of useBindings(arg)) {
          const bn = useModule(binding);
          if (!bn) continue;
          addEdge(fileNid, makeId(bn), "imports_from", bl, {
            context: "import",
            _rust_use_binding: true,
          });
          nameUse(bn, binding);
        }
      return;
    }
    for (const c of node.children()) walk(c);
  };
  walk(root);

  const labelTo = new Map<string, string>();
  const methodLabelTo = new Map<string, string>();
  for (const n of nodes) {
    const norm = n.label
      .replace(/^\(+|\)+$/g, "")
      .replace(/\(\)$/, "")
      .replace(/^\.+/, "");
    if (n.label.startsWith(".")) {
      if (n.label.endsWith(")")) methodLabelTo.set(norm, n.id);
    } else labelTo.set(n.label.replace(/\(\)$/, ""), n.id);
  }
  const typeNids = new Set(nodes.filter((n) => !n.label.endsWith(")")).map((n) => n.id));
  const pairs = new Set<string>();
  const macroArgEdges: GEdge[] = [];
  const emitCall = (caller: string, tgt: string, ln: number) => {
    const key = `${caller}\0${tgt}`;
    if (pairs.has(key)) return;
    pairs.add(key);
    const ctor = typeNids.has(tgt);
    addEdge(caller, tgt, ctor ? "references" : "calls", ln, {
      context: ctor ? "constructor" : "call",
    });
  };
  const walkCalls = (node: SgNode, caller: string, selfType: string | null): void => {
    const t = k(node);
    if (t === "function_item") return;
    if (t === "macro_invocation") {
      const m = node.field("macro");
      if (m && k(m) === "identifier") {
        const tgt = macros.get(m.text());
        if (tgt && tgt !== caller && !pairs.has(`${caller}\0${tgt}`)) {
          pairs.add(`${caller}\0${tgt}`);
          addEdge(caller, tgt, "calls", line(node), { context: "call" });
        }
      }
      const args = node.children().find((c) => k(c) === "token_tree");
      const invoked = m && k(m) === "scoped_identifier" ? m.field("name") : m;
      if (args && invoked && EXPRESSION_MACROS.has(invoked.text()))
        for (const [callee, ln] of macroArgCalls(args)) {
          if (
            /^[A-Z]/.test(callee) ||
            LANGUAGE_GLOBALS.has(callee) ||
            BUILTIN_TYPES.has(callee) ||
            TRAIT_METHOD_BLOCKLIST.has(callee.toLowerCase())
          )
            continue;
          const tgt = labelTo.get(callee);
          if (tgt && typeNids.has(tgt)) continue;
          if (tgt) {
            if (tgt !== caller)
              macroArgEdges.push({
                source: caller,
                target: tgt,
                relation: "calls",
                context: "macro_argument_call",
                confidence: "INFERRED",
                confidence_score: 0.85,
                source_file: ctx.rel,
                source_location: `L${ln}`,
                weight: 1.0,
              });
            continue;
          }
          rawCalls.push({
            caller,
            callee,
            member: false,
            file: ctx.rel,
            line: ln,
            lang: "rust",
          });
        }
    }
    if (t === "call_expression") {
      const f = node.field("function");
      let callee: string | null = null;
      let member = false;
      let scoped = false;
      let selfCall = false;
      let qualType: string | null | undefined;
      if (f) {
        const fk = k(f);
        if (fk === "identifier") callee = f.text();
        else if (fk === "field_expression") {
          member = true;
          callee = f.field("field")?.text() ?? null;
          if (f.field("value")?.kind() === "self") selfCall = true;
        } else if (fk === "scoped_identifier") {
          scoped = true;
          callee = f.field("name")?.text() ?? null;
          const path = f.field("path");
          if (path) {
            const last = lastSegment(path.text());
            qualType = /^[A-Z]/.test(last) || PRIMITIVES.has(last) ? last : null;
          } else qualType = null;
          if (qualType === "Self") qualType = selfType ?? "";
        }
      }
      if (callee && !LANGUAGE_GLOBALS.has(callee) && (!BUILTIN_TYPES.has(callee) || localTypes.has(callee))) {
        let tgt: string | undefined;
        if ((qualType !== undefined && qualType !== null) || (selfCall && selfType)) {
          const owner = lastSegment(qualType || selfType || "");
          const owned = implMethods.get(`${owner}\0${callee}`);
          tgt = owned && owned.size === 1 ? [...owned][0] : undefined;
          if (!tgt && qualType !== undefined && qualType !== null) {
            const nm = labelTo.get(callee);
            tgt = nm && typeNids.has(nm) ? nm : undefined;
          }
        } else if (member) tgt = methodLabelTo.get(callee);
        else if (scoped) {
          const qual = f!.field("path")?.text() ?? "";
          const head = qual.split("::").at(-1)!.trim();
          tgt = qual === "self" || inlineMods.has(head) ? labelTo.get(callee) : undefined;
        } else tgt = labelTo.get(callee);
        const ln = line(node);
        if (tgt && tgt !== caller) emitCall(caller, tgt, ln);
        else if (!tgt && scoped) {
          let qualifier = f!.field("path")?.text() ?? "";
          const firstSeg = qualifier.split("::")[0]!.split("<")[0]!.trim();
          const roots = useRoots.get(firstSeg) ?? new Set(["crate"]);
          if (![...roots].every((r) => r === "crate" || r === "super" || r === "self")) qualifier = "";
          if (qualifier && !(qualType !== undefined && qualType !== null))
            rawCalls.push({
              caller,
              callee,
              member: false,
              file: ctx.rel,
              line: ln,
              lang: "rust",
              scoped: true,
              scope_qualifier: qualifier,
            } as RawCall);
        } else if (
          !tgt &&
          !TRAIT_METHOD_BLOCKLIST.has(callee.toLowerCase()) &&
          !(qualType !== undefined && qualType !== null)
        ) {
          rawCalls.push({
            caller,
            callee,
            member,
            file: ctx.rel,
            line: ln,
            lang: "rust",
            ...(selfCall && selfType ? { rust_self_type: selfType } : {}),
          } as RawCall);
        }
      }
    }
    for (const c of node.children()) walkCalls(c, caller, selfType);
  };
  for (const [nid, body, implType] of bodies) walkCalls(body, nid, implType);
  for (const e of macroArgEdges) {
    const key = `${e.source}\0${e.target}`;
    if (!pairs.has(key)) {
      pairs.add(key);
      edges.push(e);
    }
  }
  const clean = edges.filter(
    (e) => seen.has(e.source) && (seen.has(e.target) || e.relation === "imports" || e.relation === "imports_from"),
  );
  return { nodes, edges: clean, raw_calls: rawCalls };
}
