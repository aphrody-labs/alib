// Package manifests (graphify/manifest_ingest.py): one `pkg_<name>` package node per
// apm.yml / pyproject.toml / Cargo.toml / go.mod, plus `depends_on` edges to dependency packages.
import { basename, makeId } from "../ids.ts";
import type { Extraction, GEdge } from "../types.ts";

export const MANIFESTS: Record<string, string> = {
  "apm.yml": "apm",
  "apm.yaml": "apm",
  "pyproject.toml": "python",
  "cargo.toml": "cargo",
  "go.mod": "go",
};

const coerce = (v: unknown): string[] =>
  Array.isArray(v)
    ? v
        .map((x) => (typeof x === "string" ? x : x && typeof x === "object" ? Object.keys(x)[0] : undefined))
        .filter((x): x is string => !!x)
    : v && typeof v === "object"
      ? Object.keys(v)
      : [];

function parse(
  eco: string,
  text: string,
): {
  name?: string;
  version?: string;
  deps: string[];
  skipped?: string;
} | null {
  if (eco === "apm") {
    const d = Bun.YAML.parse(text) as Record<string, unknown>;
    return d && typeof d === "object"
      ? {
          name: d.name as string,
          version: d.version as string,
          deps: coerce(d.dependencies),
        }
      : null;
  }
  if (eco === "python") {
    const d = Bun.TOML.parse(text) as Record<string, any>;
    const proj = d.project ?? {};
    const poetry = d.tool?.poetry ?? {};
    const name = proj.name ?? poetry.name;
    if (!name) return null;
    const deps = (proj.dependencies ?? [])
      .filter((s: unknown) => typeof s === "string")
      .map((s: string) => s.trim().split(/[\s<>=!~;[(]/)[0]!);
    for (const dep of Object.keys(poetry.dependencies ?? {})) if (dep.toLowerCase() !== "python") deps.push(dep);
    return { name, version: proj.version ?? poetry.version, deps };
  }
  if (eco === "cargo") {
    const d = Bun.TOML.parse(text) as Record<string, any>;
    const name = d.package?.name;
    if (typeof name !== "string" || !name)
      return d.workspace ? { deps: [], skipped: "virtual workspace root Cargo.toml" } : null;
    const deps = coerce(d.dependencies);
    for (const cfg of Object.values(d.target ?? {}))
      deps.push(...coerce((cfg as Record<string, unknown>)?.dependencies));
    return {
      name,
      version: typeof d.package.version === "string" ? d.package.version : undefined,
      deps,
    };
  }
  if (eco === "go") {
    let name: string | undefined;
    const deps: string[] = [];
    let block = false;
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim();
      const m = !name && s.match(/^module\s+(\S+)/);
      if (m) {
        name = m[1];
        continue;
      }
      if (/^require\s*\(/.test(s)) block = true;
      else if (block) {
        if (s.startsWith(")")) block = false;
        else {
          const dm = s.match(/^(\S+)\s+v\S+/);
          if (dm) deps.push(dm[1]!);
        }
      } else {
        const dm = s.match(/^require\s+(\S+)\s+v\S+/);
        if (dm) deps.push(dm[1]!);
      }
    }
    return name ? { name, deps } : null;
  }
  return null;
}

export function extractManifest(ctx: { rel: string; source: string }): Extraction {
  const eco = MANIFESTS[basename(ctx.rel).toLowerCase()]!;
  if (ctx.source.length > 2_000_000) return { nodes: [], edges: [], error: "manifest too large to index" };
  let info;
  try {
    info = parse(eco, ctx.source);
  } catch (e) {
    return {
      nodes: [],
      edges: [],
      error: `manifest parse error: ${(e as Error).message}`,
    };
  }
  if (info?.skipped) return { nodes: [], edges: [], skipped: info.skipped };
  if (!info?.name) return { nodes: [], edges: [] };
  const id = makeId("pkg", info.name);
  const edges: GEdge[] = [];
  const seen = new Set<string>();
  for (const dep of info.deps) {
    const t = makeId("pkg", dep);
    if (!dep || t === id || seen.has(t)) continue;
    seen.add(t);
    edges.push({
      source: id,
      target: t,
      relation: "depends_on",
      context: "dependency",
      confidence: "EXTRACTED",
      confidence_score: 1.0,
      source_file: ctx.rel,
      source_location: "L1",
      weight: 1.0,
    });
  }
  return {
    nodes: [
      {
        id,
        label: info.name,
        file_type: "code",
        type: "package",
        ecosystem: eco,
        source_file: ctx.rel,
        source_location: "L1",
        ...(info.version ? { version: info.version } : {}),
      },
    ],
    edges,
  };
}
