#!/usr/bin/env bun
// graphify CLI (Bun port). Same command names, flags and outputs as graphify 0.9.120 for the
// code-graph path: update, extract, cluster-only, label, query, path, explain, affected,
// god-nodes, section, stats, watch, export html.
import { existsSync, readFileSync, watch as fsWatch } from "node:fs";
import { join, resolve } from "node:path";
import { graphFromJson } from "./build.ts";
import { toHtml } from "./html.ts";
import { settings } from "./config.ts";
import { clusterOnly, outDirFor, update } from "./pipeline.ts";
import * as q from "./query.ts";
import { GRAPHIFY_VERSION, type GraphJson } from "./types.ts";
import { writeAtomic } from "./export.ts";
import { semanticExtract } from "./llm.ts";

const USAGE = `Usage: graphify <command>

Commands:
  update <path>           re-extract code files and update the graph (no LLM needed)
    --force                 overwrite graph.json even if the rebuild has fewer nodes (also: GRAPHIFY_FORCE=1)
    --no-cluster            skip clustering, write raw extraction only
  extract <path>          full extraction (AST; plus semantic LLM pass for docs when a backend key is set)
    --backend B             claude|openai|gemini|deepseek|kimi|ollama (default: whichever API key is set)
    --model M               override backend default model
    --code-only             index code only, skip doc files
    --no-gitignore          ignore .gitignore and .git/info/exclude
    --no-cluster            skip clustering
    --max-workers N         AST extraction worker count (default: cpu count)
  watch <path>            watch a folder and rebuild the graph on code changes
  cluster-only <path>     rerun clustering on an existing graph.json and regenerate report
    --no-viz                skip graph.html generation
    --graph <path>          path to graph.json (default <path>/graphify-out/graph.json)
  label <path>            (re)name communities after their hub nodes, regenerate report
  query "<question>"      BFS traversal of graph.json for a question
    --dfs                   use depth-first instead of breadth-first
    --context C             explicit edge-context filter (repeatable)
    --seed X                start at node X (id, label or file path; repeatable)
    --budget N              cap output at N tokens (default 2000)
    --depth N               traversal depth 1-6 (default 2)
    --graph <path>          path to graph.json (default graphify-out/graph.json)
  path "A" "B"            shortest path between two nodes in graph.json
    --undirected            ignore edge direction
    --graph <path>
  explain "X"             plain-language explanation of a node and its neighbors
    --all                   list every connection (default: the 20 most connected)
    --graph <path>
  section "X"             print the text of a Markdown section
    --max-chars N           cap on printed characters (default 8000)
  affected "X"            reverse traversal to find nodes impacted by X
    --relation R            edge relation to traverse in reverse (repeatable)
    --depth N               reverse traversal depth (default 2)
  god-nodes               list the most connected nodes
    --top N                 how many to show (default 10)
    --json                  emit JSON instead of text
  stats                   node/edge/community counts and confidence breakdown
  export html             emit interactive graph.html [--graph PATH] [--node-limit N]
  --version               print version
  query, path and explain exit 0 with an answer, 3 when a name is ambiguous, 4 when no node matches
`;

type Flags = { pos: string[]; opts: Map<string, string[]> };
const BOOL = new Set([
  "--force",
  "--no-cluster",
  "--no-viz",
  "--dfs",
  "--undirected",
  "--directed",
  "--all",
  "--json",
  "--code-only",
  "--no-gitignore",
  "--no-label",
  "--missing-only",
]);

function parse(argv: string[]): Flags {
  const pos: string[] = [];
  const opts = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const key = eq > 0 ? a.slice(0, eq) : a;
      const val = eq > 0 ? a.slice(eq + 1) : BOOL.has(a) ? "1" : (argv[++i] ?? "");
      if (!opts.has(key)) opts.set(key, []);
      opts.get(key)!.push(val);
    } else pos.push(a);
  }
  return { pos, opts };
}
const opt = (f: Flags, k: string) => f.opts.get(k)?.at(-1);
const has = (f: Flags, k: string) => f.opts.has(k);

function graphPath(f: Flags): string {
  return resolve(opt(f, "--graph") ?? settings().graph ?? join(outDirFor(process.cwd()), "graph.json"));
}

function load(f: Flags): q.Loaded {
  try {
    return q.loadGraph(graphPath(f));
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    process.exit(1);
  }
}

/** Exit code from an answer text: 3 ambiguous, 4 no match. */
const codeFor = (text: string) =>
  text.startsWith("Ambiguous:")
    ? 3
    : /^No (node matching|exact match|matching nodes|unique node match)/.test(text)
      ? 4
      : 0;

function rootFor(f: Flags): string {
  const p = f.pos[0];
  if (p) return p;
  const marker = join(outDirFor(process.cwd()), ".graphify_root");
  return existsSync(marker) ? readFileSync(marker, "utf8").replace(/^﻿/, "").trim() || "." : ".";
}

async function runUpdate(f: Flags, full = false) {
  const root = rootFor(f);
  const t0 = performance.now();
  const force = has(f, "--force") || settings().force;
  console.log(`${full ? "Extracting" : "Updating code graph in"} ${root}${full ? "" : " (no LLM needed)"}...`);
  const r = await update(root, {
    force,
    noCluster: has(f, "--no-cluster"),
    noViz: has(f, "--no-viz"),
    gitignore: !has(f, "--no-gitignore"),
    codeOnly: has(f, "--code-only"),
    workers: opt(f, "--max-workers") ? Number(opt(f, "--max-workers")) : undefined,
  });
  const s = r.stats;
  console.log(
    `  AST cache: ${s.cached}/${s.files} files served from cache (${s.files ? Math.round((s.cached / s.files) * 100) : 0}%); ${s.extracted} to extract`,
  );
  for (const x of s.failed) console.error(`  warning: skipped ${x.file} (${x.error})`);
  if (s.empty.length)
    console.log(
      `  warning: ${s.empty.length} code file(s) yielded no symbols — a data file, or source this extractor models no symbols for: ${s.empty.slice(0, 5).join(", ")}${s.empty.length > 5 ? ", …" : ""}`,
    );
  if (!r.written) {
    console.error("graph.json left unchanged (see warnings above).");
    process.exit(1);
  }
  console.log(`[graphify watch] Rebuilt: ${r.nodes} nodes, ${r.edges} edges, ${r.communities} communities`);
  console.log(
    `[graphify watch] graph.json, graph.html and GRAPH_REPORT.md updated in ${outDirFor(resolve(root)).replace(`${resolve(root)}/`, "")}`,
  );
  if (full) {
    const sem = await semanticExtract(resolve(root), {
      backend: opt(f, "--backend"),
      model: opt(f, "--model"),
      codeOnly: has(f, "--code-only"),
      log: (m) => console.log(m),
    });
    if (sem.ran) {
      console.log(
        `  semantic: ${sem.nodes} nodes, ${sem.edges} edges from ${sem.files} file(s) via ${sem.backend} (${sem.input_tokens} in / ${sem.output_tokens} out tokens)`,
      );
    } else if (sem.reason) console.log(`  semantic pass skipped: ${sem.reason}`);
  }
  console.log(`  done in ${Math.round(performance.now() - t0)}ms`);
}

async function main(argv: string[]) {
  const [cmd, ...rest] = argv;
  const f = parse(rest);
  switch (cmd) {
    case undefined:
    case "-h":
    case "--help":
    case "help":
      process.stdout.write(USAGE);
      return;
    case "--version":
    case "-V":
    case "version":
      console.log(`graphify ${GRAPHIFY_VERSION} (bun port)`);
      return;
    case "update":
      return runUpdate(f);
    case "extract":
      return runUpdate(f, true);
    case "watch": {
      const root = rootFor(f);
      await runUpdate({ pos: [root], opts: new Map() });
      let timer: Timer | undefined;
      let running = false;
      console.log(`[graphify watch] watching ${resolve(root)} (Ctrl-C to stop)`);
      fsWatch(resolve(root), { recursive: true }, (_e, file) => {
        if (!file || /(^|\/)(graphify-out|node_modules|\.git)(\/|$)/.test(String(file))) return;
        clearTimeout(timer);
        timer = setTimeout(async () => {
          if (running) return;
          running = true;
          await runUpdate({ pos: [root], opts: new Map() }).finally(() => (running = false));
        }, 400);
      });
      await new Promise(() => {});
      return;
    }
    case "cluster-only":
    case "label": {
      const root = rootFor(f);
      const r = clusterOnly(root, {
        graph: opt(f, "--graph"),
        noViz: has(f, "--no-viz"),
      });
      if (!r.ok) process.exit(1);
      console.log(`Re-clustered: ${r.communities.size} communities; GRAPH_REPORT.md and graph.json updated.`);
      return;
    }
    case "query": {
      const question = f.pos.join(" ");
      const g = load(f);
      const text = q.queryGraph(g, question, {
        mode: has(f, "--dfs") ? "dfs" : "bfs",
        depth: Number(opt(f, "--depth") ?? 2),
        budget: Number(opt(f, "--budget") ?? 2000),
        contextFilter: f.opts.get("--context"),
        seeds: f.opts.get("--seed"),
      });
      console.log(text);
      process.exit(codeFor(text));
    }
    case "path": {
      if (f.pos.length < 2) {
        console.error('usage: graphify path "A" "B"');
        process.exit(2);
      }
      const text = q.shortestPath(
        load(f),
        f.pos[0]!,
        f.pos[1]!,
        Number(opt(f, "--max-hops") ?? 8),
        has(f, "--undirected"),
      );
      console.log(text);
      process.exit(codeFor(text));
    }
    case "explain": {
      const text = q.explain(load(f), f.pos.join(" "), has(f, "--all"));
      console.log(text);
      process.exit(codeFor(text));
    }
    case "section": {
      const text = q.getSection(load(f), f.pos.join(" "), Number(opt(f, "--max-chars") ?? 8000));
      console.log(text);
      process.exit(codeFor(text));
    }
    case "affected": {
      const g = load(f);
      const rels = f.opts.get("--relation");
      const text = q.affected(
        g,
        f.pos.join(" "),
        Number(opt(f, "--depth") ?? 2),
        rels?.length ? rels : q.DEFAULT_AFFECTED_RELATIONS,
        q.graphRoot(g.path),
      );
      console.log(text);
      process.exit(codeFor(text));
    }
    case "god-nodes": {
      const g = load(f);
      const top = Number(opt(f, "--top") ?? 10);
      if (has(f, "--json")) {
        const { godNodes } = await import("./analyze.ts");
        console.log(JSON.stringify(godNodes(q.toGraph(g), top), null, 2));
      } else console.log(q.godNodesText(g, top));
      return;
    }
    case "stats":
      process.stdout.write(q.graphStats(load(f)));
      return;
    case "export": {
      const kind = f.pos[0];
      const gp = graphPath(f);
      const data = JSON.parse(readFileSync(gp, "utf8")) as GraphJson;
      if (kind === "html") {
        const G = graphFromJson(data);
        const comms = new Map<number, string[]>();
        const labels = new Map<number, string>();
        for (const n of data.nodes)
          if (typeof n.community === "number") {
            if (!comms.has(n.community)) comms.set(n.community, []);
            comms.get(n.community)!.push(n.id);
            if (n.community_name) labels.set(n.community, n.community_name);
          }
        const out = opt(f, "--output") ?? join(gp, "..", "graph.html");
        writeAtomic(out, toHtml(G, comms, labels, Number(opt(f, "--node-limit") ?? 5000)));
        console.log(`wrote ${out}`);
        return;
      }
      console.error(`graphify export: '${kind}' is not supported by the Bun port (supported: html)`);
      process.exit(2);
    }
    default:
      console.error(`graphify: unknown command '${cmd}'\n`);
      process.stderr.write(USAGE);
      process.exit(2);
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2));
  // Exit explicitly: tearing down thousands of native ast-grep nodes at shutdown is wasted work.
  process.exit(0);
}
export { main };
