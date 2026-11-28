// graph settings (config namespace "graph"): AGENTKIT_GRAPH_*, and graphify's GRAPHIFY_* variables.
import { config } from "@aphrody/core";

export const settings = () =>
  config(
    "graph",
    {
      /** Output directory, absolute or relative to the project root (default graphify-out). */
      out: undefined as string | undefined,
      /** Default graph.json of the query commands and the MCP server. */
      graph: undefined as string | undefined,
      force: false,
      vizNodeLimit: 5000,
      ambiguousScale: undefined as string | undefined,
    },
    {
      out: "GRAPHIFY_OUT",
      graph: "GRAPHIFY_GRAPH",
      force: "GRAPHIFY_FORCE",
      vizNodeLimit: "GRAPHIFY_VIZ_NODE_LIMIT",
      ambiguousScale: "GRAPHIFY_AMBIGUOUS_SCALE",
    },
  );
