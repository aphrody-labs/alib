# graph: Bun port of graphify 0.9.120

`graphify` (PyPI `graphifyy`) turns a repository into a knowledge graph at `graphify-out/graph.json`, with a report, an HTML view, a query CLI and an MCP server. This package provides the same CLI (`graphify`), the same MCP server (`graphify-mcp`) and the same graph.json schema, written in Bun and TypeScript. Parsing uses tree-sitter grammars through `@ast-grep/napi`.

## Inputs

**File discovery** (`detect.ts`) walks the scan root.

- It prunes noise directories: `node_modules`, `dist`, `target`, `.venv`, `graphify-out` and similar.
- It honours `.gitignore`, `.graphifyignore`, the `.gitignore` files of ancestors and `.git/info/exclude`.
- It skips lock files and anything that looks like a secret: `.env*`, keys, `id_rsa`, files named after credentials or tokens.
- Each remaining file is classified as `code`, `document`, `paper`, `image` or `video`.

**Code languages:**

- TypeScript, TSX and JavaScript, using the generic engine plus a receiver-type table.
- Python, also through the engine.
- Rust, with a dedicated port of `extractors/rust.py`.
- Go, Java, C, C++, Ruby and Bash, through generic configs.
- Config JSON: `package.json`, `tsconfig*.json` and any file with dependency or extends keys.
- Package manifests: `Cargo.toml`, `pyproject.toml`, `go.mod` and `apm.yml`.
- Markdown, including frontmatter, headings, links and backtick code mentions.

## Graph construction

1. **Per-file extraction** (`extract/engine.ts`, `rust.ts`, `json.ts`, `markdown.ts`, `manifest.ts`).
   - Emits nodes for files, classes and types, functions, methods (label `.name()`), module constants, enum variants, rationale comments and docstrings.
   - Emits edges: `contains`, `method`, `imports`, `imports_from`, `re_exports`, `calls`, `indirect_call`, `inherits`, `implements`, `references` (with contexts `parameter_type`, `return_type`, `generic_arg`, `field`, `property_read`, `constructor`), `uses`, `case_of`, `declares`, `extends`, `rationale_for`, `depends_on` and `cites`.
   - Node ids follow graphify's `make_id`: casefold, NFKC normalisation, non-word runs collapsed to `_`, and a `stem` equal to the repo-relative path without its extension. Ids that collide are salted with `sha1(name)[:12]`.
2. **Corpus resolution** (`extract/index.ts`). This pass resolves:
   - Cross-file calls. JS/TS needs import evidence for these; other languages accept a unique candidate.
   - Typed member calls, through TS/JS and Python receiver tables.
   - Rust module-scoped and `self.` calls.
   - Heritage (base classes and interfaces).
   - Re-export chains through Python `__init__`.
   - Python `uses` edges, and markdown mentions.
   - Unresolved type stubs are rewired onto the unique definition. Stubs shared by several files get a per-file id, as in graphify.
3. **Build** (`build.ts`, the port of `build_from_json`).
   - Normalises endpoints and mints external stubs (`type: "external"`) for unresolved import targets.
   - Drops cross-language phantom edges.
   - Keeps one edge per node pair. Collision rules follow graphify: a specific relation beats a generic one, the higher confidence wins, an AST edge beats a semantic one, and attributes are merged NetworkX-style.
   - Merges AST/semantic ghost nodes and disambiguates file labels that collide.
4. **Cluster** (`cluster.ts`).
   - Deterministic Louvain (graphify falls back to networkx Louvain when graspologic is absent).
   - Communities larger than 25% are split, and low-cohesion communities are split again.
   - Community ids are ordered by size, then remapped onto the previous run's ids.
   - `AMBIGUOUS` edges are scaled by 0.5 (`GRAPHIFY_AMBIGUOUS_SCALE`).
   - The partition cache is keyed by a topology hash.
5. **Analyse and report** (`analyze.ts`, `report.ts`): god nodes, surprising connections, suggested questions (Brandes betweenness), import cycles, and `GRAPH_REPORT.md` in the same section layout as upstream.

## Outputs (`graphify-out/`)

- **`graph.json`**: NetworkX node-link data.
  - Top-level keys: `{directed, multigraph, graph:{schema_version:1, graphify_version}, nodes, links, hyperedges, built_at_commit?}`.
  - Nodes carry `id`, `label`, `file_type`, `source_file`, `source_location`, `_origin`, `community`, `community_name` and `norm_label`, plus optional `_callable`, `_callable_class`, `metadata.type_path`, `node_kind`, `frontmatter`, `type`, `external`, `ecosystem` and `version`.
  - Links carry `source`, `target`, `relation`, `confidence` and `confidence_score`, plus optional `context`, `source_file`, `source_location`, `weight`, `_origin` and `type_only`.
  - Key order is the same as upstream: `id`/`label` (or `source`/`target`/`relation`) first, the rest sorted.
  - Items are sorted by their sorted-key JSON. Output is compact and ASCII-escaped, and floats are written as `1.0`.
- **Sidecars:** `GRAPH_REPORT.md`, `graph.html` (a self-contained canvas view), `.graphify_labels.json`, `.graphify_labels.pending.json`, `.graphify_labels.json.sig`, `.graphify_partition_cache.json`, `.graphify_analysis.json`, `.graphify_root`, `.graphify_build_state.json` and `manifest.json` (per-file `mtime`, `seen`, `ast_hash` (MD5) and `semantic_hash`).
- **`cache/graph.sqlite`** (bun:sqlite) holds per-file AST results, keyed by `Bun.hash` of (content, path, extractor epoch). For JS/TS the key also includes a corpus and `package.json`/`tsconfig` signature, because their import resolution depends on other files. It also holds semantic results, keyed by prompt, model, path and content.

## Incremental behaviour

Each `update` re-detects files and serves unchanged files from the SQLite cache. Workers parallelise only the cache misses. Corpus resolution and clustering always run over the whole graph: they are cheap, and running them fully avoids graphify's partial-merge edge cases. Semantic (LLM) nodes from an earlier `extract` are preserved across AST-only updates, and an update that would drop them is refused unless `--force` is given.

## LLM (optional, `graphify extract`)

Runs only when a backend is configured.

- **Backends and their keys:**
  - `claude`: `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL`, default model `claude-sonnet-4-6`.
  - `openai`: `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`.
  - `gemini`: `GEMINI_API_KEY` or `GOOGLE_API_KEY`.
  - `deepseek`: `DEEPSEEK_API_KEY`.
  - `kimi`: `MOONSHOT_API_KEY`.
  - `ollama`: `OLLAMA_BASE_URL` or `OLLAMA_HOST`.
- **Selection:** `GRAPHIFY_BACKEND` picks a backend explicitly or disables the pass. Otherwise graphify's auto-detection order applies.
- **Requests:** graphify's verbatim extraction system prompt, with each file wrapped in `<untrusted_source path sha256>` and defanged. Chunks are about 60k tokens, packed by directory, with 4 requests in parallel.
- **Merge:** results are stamped `_origin: "semantic"` and merged.
- Community naming without an LLM uses hub labels, the same as `graphify update`.

## CLI

All of these are drop-in for the code-graph path:

- `update`, `extract`, `watch`, `cluster-only`, `label`
- `query`, with `--dfs`, `--context`, `--seed`, `--budget` and `--depth`
- `path`, with `--undirected`
- `explain`, with `--all`
- `section`, `affected`, `god-nodes` (with `--json`), `stats`
- `export html`

Exit codes: `query`, `path` and `explain` exit 0 with an answer, 3 when the name is ambiguous, and 4 when nothing matches.

## MCP

`src/mcp/tools.ts` exports `tools: {name, description, inputSchema, run}[]`, plus `callTool`, `resources` and `readResource`. Tool names, descriptions and input schemas are graphify's:

- `query_graph`, `affected`, `get_node`, `get_section`, `get_neighbors`, `get_community`
- `god_nodes`, `graph_stats`, `shortest_path`
- `list_prs` and `get_pr_impact`, which use `gh`

Every tool also accepts `project_path`. Graphs are reloaded per call when their mtime or size changes.

`graphify-mcp [graph.json]` is a stdio JSON-RPC server. It handles `initialize`, `tools/list`, `tools/call`, `resources/list`, `resources/read`, `prompts/list` and `ping`.

## Not ported

- **Languages:** C#, Kotlin, Scala, Swift, PHP, Lua, Dart, Elixir, Zig, SQL, Terraform, Pascal, Fortran, Verilog and the other long-tail languages, plus XAML, Vue, Svelte and Astro.
- **Inputs:** PDF, Office and image ingestion, Google Workspace, and URL `add`.
- **Exports:** Obsidian, wiki, GraphML, Neo4j, FalkorDB and callflow.
- **Commands:** `install` and the agent-platform installers, git hooks, `merge-graphs`, `global`, `reflect`, `save-result`, `benchmark` and `triage_prs`.
- **MCP transport:** HTTP. Only stdio is served.
