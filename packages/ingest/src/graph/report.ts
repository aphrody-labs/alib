// GRAPH_REPORT.md (graphify/report.py `generate`).
import { basename, resolve } from "node:path";
import { findImportCycles, isConceptNode, isFileNode, type GodNode, type Question, type Surprise } from "./analyze.ts";
import type { Communities } from "./cluster.ts";
import { Graph } from "./graph.ts";
import { extname } from "./ids.ts";

export interface ReportInput {
  G: Graph;
  communities: Communities;
  cohesion: Map<number, number>;
  labels: Map<number, string>;
  gods: GodNode[];
  surprises: Surprise[];
  detection: {
    total_files: number;
    total_words: number;
    warning?: string | null;
    unclassified?: string[];
  };
  tokenCost?: { input?: number; output?: number };
  root: string;
  questions?: Question[];
  builtAtCommit?: string | null;
  minCommunitySize?: number;
}

const fmtInt = (n: number) => n.toLocaleString("en-US");

export function generateReport(r: ReportInput): string {
  const { G, communities, labels } = r;
  const min = r.minCommunitySize ?? 3;
  const today = new Date().toISOString().slice(0, 10);
  const edges = [...G.edges()];
  const confs = edges.map(([, , d]) => String(d.confidence ?? "EXTRACTED"));
  const total = confs.length || 1;
  const pct = (c: string) => Math.round((confs.filter((x) => x === c).length / total) * 100);
  const ext = pct("EXTRACTED");
  const inf = pct("INFERRED");
  const amb = pct("AMBIGUOUS");
  const infEdges = edges.filter(([, , d]) => d.confidence === "INFERRED");
  const infAvg = infEdges.length
    ? Math.round((infEdges.reduce((a, [, , d]) => a + Number(d.confidence_score ?? 0.5), 0) / infEdges.length) * 100) /
      100
    : null;
  let rootName = basename(r.root.replace(/\\/g, "/"));
  if (!rootName || rootName === "." || rootName === "..") rootName = basename(resolve(r.root));
  const lines = [`# Graph Report - ${rootName}  (${today})`, "", "## Corpus Check"];
  if (r.detection.warning) lines.push(`- ${r.detection.warning}`);
  else {
    lines.push(
      `- ${r.detection.total_files} files · ~${fmtInt(r.detection.total_words)} words`,
      "- Verdict: corpus is large enough that graph structure adds value.",
    );
    const un = r.detection.unclassified ?? [];
    if (un.length) {
      const counts = new Map<string, number>();
      for (const p of un) {
        const e = extname(p) || "(none)";
        counts.set(e, (counts.get(e) ?? 0) + 1);
      }
      const top = [...counts]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([e, n]) => `${e} ${n}`)
        .join(", ");
      lines.push(`- Unclassified: ${un.length} file(s) not represented in the graph (top: ${top})`);
    }
  }
  const real = (n: string) => !isFileNode(G, n) && !isConceptNode(G, n) && G.nodes.get(n)?.file_type !== "rationale";
  const realCount = (ns: string[]) => ns.filter(real).length;
  const nonEmpty = [...communities].filter(([, ns]) => ns.some(real));
  const thin = [...communities.values()].filter((ns) => realCount(ns) < min).length;
  const shown = [...communities.values()].filter((ns) => realCount(ns) >= min).length;
  lines.push(
    "",
    "## Summary",
    `- ${G.nodeCount} nodes · ${edges.length} edges · ${communities.size} communities` +
      (thin ? ` (${shown} shown, ${thin} thin omitted)` : ""),
    `- Extraction: ${ext}% EXTRACTED · ${inf}% INFERRED · ${amb}% AMBIGUOUS` +
      (infAvg !== null ? ` · INFERRED: ${infEdges.length} edges (avg confidence: ${infAvg})` : ""),
    `- Token cost: ${fmtInt(r.tokenCost?.input ?? 0)} input · ${fmtInt(r.tokenCost?.output ?? 0)} output`,
  );
  if (r.builtAtCommit)
    lines.push(
      "",
      "## Graph Freshness",
      `- Built from commit: \`${r.builtAtCommit.slice(0, 8)}\``,
      "- Run `git rev-parse HEAD` and compare to check if the graph is stale.",
      "- Run `graphify update .` after code changes (no API cost).",
    );
  if (nonEmpty.length) {
    lines.push("", "## Community Hubs (Navigation)");
    for (const [cid] of nonEmpty) lines.push(`- ${labels.get(cid) ?? `Community ${cid}`}`);
  }
  lines.push("", "## God Nodes (most connected - your core abstractions)");
  r.gods.forEach((n, i) => lines.push(`${i + 1}. \`${n.label}\` - ${n.degree} edges`));
  lines.push("", "## Surprising Connections (you probably didn't know these)");
  if (r.surprises.length)
    for (const s of r.surprises) {
      const tag = s.confidence;
      lines.push(
        `- \`${s.source}\` --${s.relation || "related_to"}--> \`${s.target}\`  [${tag}]${s.relation === "semantically_similar_to" ? " [semantically similar]" : ""}`,
        `  ${s.source_files[0]} → ${s.source_files[1]}` + (s.note ? `  _${s.note}_` : ""),
      );
    }
  else lines.push("- None detected - all connections are within the same source files.");
  const hasCode =
    [...G.nodes.values()].some((a) => a.file_type === "code") ||
    edges.some(([, , d]) => d.relation === "imports" || d.relation === "imports_from");
  if (hasCode) {
    const cycles = findImportCycles(G);
    lines.push("", "## Import Cycles");
    if (cycles.length)
      for (const c of cycles) lines.push(`- ${c.length}-file cycle: \`${[...c.cycle, c.cycle[0]].join(" -> ")}\``);
    else lines.push("- None detected.");
  }
  const hyper =
    (G.meta.hyperedges as
      | {
          id: string;
          label?: string;
          nodes: string[];
          confidence?: string;
          confidence_score?: number;
        }[]
      | undefined) ?? [];
  if (hyper.length) {
    lines.push("", "## Hyperedges (group relationships)");
    for (const h of hyper) {
      const conf = h.confidence ?? "INFERRED";
      lines.push(
        `- **${h.label ?? h.id ?? ""}** — ${h.nodes.join(", ")} [${h.confidence_score !== undefined ? `${conf} ${h.confidence_score.toFixed(2)}` : conf}]`,
      );
    }
  }
  lines.push("", `## Communities (${communities.size} total, ${thin} thin omitted)`);
  for (const [cid, ns] of communities) {
    const rn = ns.filter(real);
    if (!rn.length || rn.length < min) continue;
    const display = rn.slice(0, 8).map((n) => String(G.nodes.get(n)?.label ?? n));
    lines.push(
      "",
      `### Community ${cid} - "${labels.get(cid) ?? `Community ${cid}`}"`,
      `Cohesion: ${(r.cohesion.get(cid) ?? 0).toFixed(2)}`,
      `Nodes (${rn.length}): ${display.join(", ")}${rn.length > 8 ? ` (+${rn.length - 8} more)` : ""}`,
    );
  }
  const ambiguous = edges.filter(([, , d]) => d.confidence === "AMBIGUOUS");
  if (ambiguous.length) {
    lines.push("", "## Ambiguous Edges - Review These");
    for (const [u, v, d] of ambiguous)
      lines.push(
        `- \`${G.nodes.get(u)?.label ?? u}\` → \`${G.nodes.get(v)?.label ?? v}\`  [AMBIGUOUS]`,
        `  ${d.source_file ?? ""} · relation: ${d.relation ?? "unknown"}`,
      );
  }
  const containsOnly = (n: string) => {
    const a = G.nodes.get(n)!;
    const ast = a._origin !== undefined ? a._origin === "ast" : /^L\d/.test(String(a.source_location ?? ""));
    if (!ast || G.degree(n) !== 1) return false;
    const nb = G.neighbors(n)[0]!;
    return (G.edge(n, nb) ?? G.edge(nb, n))?.relation === "contains";
  };
  const isolated = [...G.nodes.keys()].filter((n) => G.degree(n) <= 1 && real(n) && !containsOnly(n));
  const thinComms = [...communities.values()].filter((ns) => realCount(ns) < min);
  if (isolated.length + thinComms.length > 0 || amb > 20) {
    lines.push("", "## Knowledge Gaps");
    if (isolated.length) {
      const labs = isolated.slice(0, 5).map((n) => `\`${G.nodes.get(n)?.label ?? n}\``);
      const rawIso = [...G.nodes.keys()].filter((n) => G.degree(n) <= 1).length;
      const sem = [...G.nodes.values()].some((a) => ["document", "paper", "image"].includes(String(a.file_type)));
      lines.push(
        `- **${isolated.length} isolated node(s):** ${labs.join(", ")}${isolated.length > 5 ? ` (+${isolated.length - 5} more)` : ""}`,
        `  These have ≤1 connection - ${sem ? "possible missing edges or undocumented components" : "possible missing edges"}. (Counts symbols only; ${rawIso} node(s) total have ≤1 connection when file, concept and rationale nodes are included.)`,
      );
    }
    if (thinComms.length)
      lines.push(
        `- **${thinComms.length} thin communities (<${min} nodes) omitted from report** — run \`graphify query\` to explore isolated nodes.`,
      );
    if (amb > 20)
      lines.push(`- **High ambiguity: ${amb}% of edges are AMBIGUOUS.** Review the Ambiguous Edges section above.`);
  }
  const qs = r.questions ?? [];
  if (qs.length) {
    lines.push("", "## Suggested Questions");
    if (qs.length === 1 && qs[0]!.type === "no_signal") lines.push(`_${qs[0]!.why}_`);
    else {
      lines.push("_Questions this graph is uniquely positioned to answer:_", "");
      for (const q of qs.filter((q) => !q.low_confidence))
        if (q.question) lines.push(`- **${q.question}**`, `  _${q.why}_`);
      const low = qs.filter((q) => q.low_confidence);
      if (low.length) {
        lines.push(
          "",
          "### Low-confidence Hints",
          "_AMBIGUOUS edges — the extractor was unsure. Verify before acting on these._",
          "",
        );
        for (const q of low) if (q.question) lines.push(`- **${q.question}**`, `  _${q.why}_`);
      }
    }
  }
  return lines.join("\n");
}
