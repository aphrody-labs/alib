// Tree-sitter grammars through @ast-grep/napi (TS/TSX/JS built in, the rest as prebuilt dynamic languages)
// and the per-language node-type tables the generic engine walks (graphify `LanguageConfig`).
import { Lang, parse, registerDynamicLanguage, type SgRoot } from "@ast-grep/napi";
import { extname } from "../ids.ts";

export type LangKey =
  "typescript" | "tsx" | "javascript" | "python" | "rust" | "go" | "java" | "c" | "cpp" | "ruby" | "bash";

export interface LangConfig {
  key: LangKey;
  classTypes: Set<string>;
  functionTypes: Set<string>;
  importTypes: Set<string>;
  callTypes: Set<string>;
  /** Field on a call node naming the callee. */
  callFunctionField: string;
  /** Member/attribute node kinds and the field holding the member name / receiver. */
  accessorTypes: Set<string>;
  accessorField: string;
  accessorObjectField: string;
  /** Nested scopes whose calls belong to themselves, not the enclosing function. */
  boundaryTypes: Set<string>;
  /** Closure kinds whose calls are attributed to the enclosing function (JS arrow callbacks). */
  descendTypes: Set<string>;
  /** Bodies of class-like nodes. */
  bodyTypes: Set<string>;
  self?: string;
}

const S = (...xs: string[]) => new Set(xs);

const JS_COMMON = {
  importTypes: S("import_statement", "export_statement"),
  callFunctionField: "function",
  accessorTypes: S("member_expression"),
  accessorField: "property",
  accessorObjectField: "object",
  boundaryTypes: S(
    "function_declaration",
    "generator_function_declaration",
    "method_definition",
    "class_declaration",
    "abstract_class_declaration",
  ),
  descendTypes: S("arrow_function", "function_expression", "function", "generator_function"),
  bodyTypes: S("class_body", "interface_body", "object_type", "enum_body"),
  self: "this",
};

const TS_CLASSES = S(
  "class_declaration",
  "abstract_class_declaration",
  "interface_declaration",
  "enum_declaration",
  "type_alias_declaration",
);
const TS_FUNCTIONS = S(
  "function_declaration",
  "generator_function_declaration",
  "method_definition",
  "method_signature",
  "abstract_method_signature",
);

export const CONFIGS: Record<LangKey, LangConfig> = {
  typescript: {
    key: "typescript",
    classTypes: TS_CLASSES,
    functionTypes: TS_FUNCTIONS,
    callTypes: S("call_expression", "new_expression"),
    ...JS_COMMON,
  },
  tsx: {
    key: "tsx",
    classTypes: TS_CLASSES,
    functionTypes: TS_FUNCTIONS,
    callTypes: S("call_expression", "new_expression", "jsx_opening_element", "jsx_self_closing_element"),
    ...JS_COMMON,
  },
  javascript: {
    key: "javascript",
    classTypes: S("class_declaration"),
    functionTypes: S("function_declaration", "generator_function_declaration", "method_definition"),
    callTypes: S("call_expression", "new_expression", "jsx_opening_element", "jsx_self_closing_element"),
    ...JS_COMMON,
  },
  python: {
    key: "python",
    classTypes: S("class_definition"),
    functionTypes: S("function_definition"),
    importTypes: S("import_statement", "import_from_statement"),
    callTypes: S("call"),
    callFunctionField: "function",
    accessorTypes: S("attribute"),
    accessorField: "attribute",
    accessorObjectField: "object",
    boundaryTypes: S("function_definition", "class_definition"),
    descendTypes: S("lambda"),
    bodyTypes: S("block"),
    self: "self",
  },
  rust: {
    key: "rust",
    classTypes: S("struct_item", "enum_item", "trait_item", "union_item", "type_item"),
    functionTypes: S("function_item", "function_signature_item"),
    importTypes: S("use_declaration", "mod_item", "extern_crate_declaration"),
    callTypes: S("call_expression", "macro_invocation"),
    callFunctionField: "function",
    accessorTypes: S("field_expression", "scoped_identifier"),
    accessorField: "field",
    accessorObjectField: "value",
    boundaryTypes: S("function_item", "impl_item", "trait_item"),
    descendTypes: S("closure_expression"),
    bodyTypes: S("declaration_list", "field_declaration_list", "enum_variant_list"),
    self: "self",
  },
  go: {
    key: "go",
    classTypes: S("type_spec"),
    functionTypes: S("function_declaration", "method_declaration"),
    importTypes: S("import_declaration"),
    callTypes: S("call_expression"),
    callFunctionField: "function",
    accessorTypes: S("selector_expression"),
    accessorField: "field",
    accessorObjectField: "operand",
    boundaryTypes: S("function_declaration", "method_declaration"),
    descendTypes: S("func_literal"),
    bodyTypes: S("field_declaration_list", "method_spec_list"),
  },
  java: {
    key: "java",
    classTypes: S(
      "class_declaration",
      "interface_declaration",
      "enum_declaration",
      "record_declaration",
      "annotation_type_declaration",
    ),
    functionTypes: S("method_declaration", "constructor_declaration"),
    importTypes: S("import_declaration"),
    callTypes: S("method_invocation", "object_creation_expression"),
    callFunctionField: "name",
    accessorTypes: S("field_access"),
    accessorField: "field",
    accessorObjectField: "object",
    boundaryTypes: S("method_declaration", "constructor_declaration", "class_declaration"),
    descendTypes: S("lambda_expression"),
    bodyTypes: S("class_body", "interface_body", "enum_body"),
    self: "this",
  },
  c: {
    key: "c",
    classTypes: S("struct_specifier", "union_specifier", "enum_specifier"),
    functionTypes: S("function_definition"),
    importTypes: S("preproc_include"),
    callTypes: S("call_expression"),
    callFunctionField: "function",
    accessorTypes: S("field_expression"),
    accessorField: "field",
    accessorObjectField: "argument",
    boundaryTypes: S("function_definition"),
    descendTypes: S(),
    bodyTypes: S("field_declaration_list"),
  },
  cpp: {
    key: "cpp",
    classTypes: S("class_specifier", "struct_specifier", "union_specifier", "enum_specifier"),
    functionTypes: S("function_definition"),
    importTypes: S("preproc_include"),
    callTypes: S("call_expression"),
    callFunctionField: "function",
    accessorTypes: S("field_expression", "qualified_identifier"),
    accessorField: "field",
    accessorObjectField: "argument",
    boundaryTypes: S("function_definition", "class_specifier"),
    descendTypes: S("lambda_expression"),
    bodyTypes: S("field_declaration_list"),
    self: "this",
  },
  ruby: {
    key: "ruby",
    classTypes: S("class", "module"),
    functionTypes: S("method", "singleton_method"),
    importTypes: S(),
    callTypes: S("call"),
    callFunctionField: "method",
    accessorTypes: S(),
    accessorField: "method",
    accessorObjectField: "receiver",
    boundaryTypes: S("method", "singleton_method", "class", "module"),
    descendTypes: S("block", "do_block"),
    bodyTypes: S("body_statement"),
    self: "self",
  },
  bash: {
    key: "bash",
    classTypes: S(),
    functionTypes: S("function_definition"),
    importTypes: S(),
    callTypes: S("command"),
    callFunctionField: "name",
    accessorTypes: S(),
    accessorField: "",
    accessorObjectField: "",
    boundaryTypes: S("function_definition"),
    descendTypes: S(),
    bodyTypes: S(),
  },
};

const EXT_LANG: Record<string, LangKey> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".ets": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".java": "java",
  ".c": "c",
  ".h": "cpp",
  ".hpp": "cpp",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cxx": "cpp",
  ".cu": "cpp",
  ".cuh": "cpp",
  ".rb": "ruby",
  ".rake": "ruby",
  ".sh": "bash",
  ".bash": "bash",
};

export function langFor(rel: string, head?: string): LangKey | null {
  const ext = extname(rel).toLowerCase();
  if (ext === ".h") return /^\s*(class|namespace|template)\b|::|\bpublic:/m.test(head ?? "") ? "cpp" : "c";
  const hit = EXT_LANG[ext];
  if (hit) return hit;
  if (!ext && head?.startsWith("#!")) {
    if (/\b(bash|sh|zsh)\b/.test(head.split("\n")[0]!)) return "bash";
    if (/\bpython/.test(head.split("\n")[0]!)) return "python";
    if (/\b(node|bun|deno)\b/.test(head.split("\n")[0]!)) return "javascript";
  }
  return null;
}

// The dynamic-language registry of @ast-grep/napi is process-global (shared by every Worker) and
// re-registering while another thread parses races; register once on the main thread, before
// workers start, and never from a worker.
let registered = false;
export function register() {
  if (registered) return;
  registered = true;
  if (!(globalThis as { Bun?: unknown }).Bun || !isMainThreadSafe()) return;
  const req = (m: string) => require(m);
  registerDynamicLanguage({
    python: req("@ast-grep/lang-python"),
    rust: req("@ast-grep/lang-rust"),
    go: req("@ast-grep/lang-go"),
    java: req("@ast-grep/lang-java"),
    c: req("@ast-grep/lang-c"),
    cpp: req("@ast-grep/lang-cpp"),
    ruby: req("@ast-grep/lang-ruby"),
    bash: req("@ast-grep/lang-bash"),
  } as never);
}

export function parseSource(lang: LangKey, source: string): SgRoot {
  if (lang === "typescript") return parse(Lang.TypeScript, source);
  if (lang === "tsx") return parse(Lang.Tsx, source);
  if (lang === "javascript") return parse(Lang.JavaScript, source);
  register();
  return parse(lang as never, source);
}

function isMainThreadSafe(): boolean {
  return require("node:worker_threads").isMainThread as boolean;
}
