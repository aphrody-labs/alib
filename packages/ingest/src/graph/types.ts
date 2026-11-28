// graph.json schema (graphify GRAPH_SCHEMA_VERSION 1). Extra keys are allowed on every item.

export type Confidence = "EXTRACTED" | "INFERRED" | "AMBIGUOUS";

export interface GNode {
  id: string;
  label: string;
  file_type: "code" | "document" | "paper" | "image" | "rationale" | "concept" | string;
  source_file: string;
  source_location?: string | null;
  _origin?: "ast" | "semantic" | string;
  _callable?: boolean;
  _callable_class?: boolean;
  metadata?: Record<string, unknown>;
  node_kind?: "page" | "heading" | string;
  frontmatter?: Record<string, unknown>;
  type?: string;
  external?: boolean;
  community?: number | null;
  community_name?: string;
  norm_label?: string;
  [k: string]: unknown;
}

export interface GEdge {
  source: string;
  target: string;
  relation: string;
  confidence: Confidence | string;
  confidence_score?: number;
  source_file: string;
  source_location?: string | null;
  weight: number;
  context?: string;
  _origin?: string;
  type_only?: boolean;
  [k: string]: unknown;
}

export interface Hyperedge {
  id: string;
  label?: string;
  nodes: string[];
  relation?: string;
  confidence?: string;
  confidence_score?: number;
  source_file?: string;
  [k: string]: unknown;
}

export interface GraphJson {
  directed: boolean;
  multigraph: boolean;
  graph: {
    schema_version: number;
    graphify_version?: string;
    [k: string]: unknown;
  };
  nodes: GNode[];
  links: GEdge[];
  hyperedges: Hyperedge[];
  built_at_commit?: string;
}

/** A call site that could not be resolved inside its own file; resolved corpus-wide. */
export interface RawCall {
  caller: string;
  callee: string;
  member: boolean;
  file: string;
  line: number;
  lang: string;
}

/** A type-name use (heritage, annotation) resolved corpus-wide against declarations + imports. */
export interface UseFact {
  source: string;
  name: string;
  relation: string;
  context?: string;
  file: string;
  line: number;
}

export interface Extraction {
  nodes: GNode[];
  edges: GEdge[];
  raw_calls?: RawCall[];
  uses?: UseFact[];
  error?: string;
  skipped?: string;
}

export const GRAPH_SCHEMA_VERSION = 1;
/** Version of upstream graphify whose graph.json this package reproduces. */
export const GRAPHIFY_VERSION = "0.9.120";
export const CONFIDENCE_SCORE: Record<string, number> = {
  EXTRACTED: 1.0,
  INFERRED: 0.55,
  AMBIGUOUS: 0.2,
};
