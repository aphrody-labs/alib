// Figma REST API with FIGMA_TOKEN (personal access token): files, nodes, rendered images, comments, variables, components.
import { required } from "../env.ts";

const API = "https://api.figma.com/v1";

/** GET any Figma REST endpoint (path like `/files/${key}/nodes?ids=1:2`); returns the parsed JSON. */
export async function get<T = any>(path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    headers: {
      "x-figma-token": await required("FIGMA_TOKEN", "FIGMA_ACCESS_TOKEN"),
    },
  });
  if (!res.ok) throw new Error(`figma ${path}: HTTP ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

/** The file key and node id in a Figma URL (figma.com/design/<key>/…?node-id=1-2). */
export function parseUrl(url: string): { key: string; nodeId?: string } {
  const u = new URL(url);
  const key = u.pathname.split("/").filter(Boolean)[1];
  if (!key) throw new Error(`not a Figma file URL: ${url}`);
  const node = u.searchParams.get("node-id")?.replace("-", ":");
  return { key, ...(node && { nodeId: node }) };
}

/** A file's document tree, to `depth` levels (pages = 1, top frames = 2). */
export function file(key: string, depth = 2) {
  return get(`/files/${key}?depth=${depth}`);
}

/** Specific nodes with their full subtrees (layout, styles, text). */
export function nodes(key: string, ids: string[]) {
  return get(`/files/${key}/nodes?ids=${encodeURIComponent(ids.join(","))}`);
}

/** Rendered images of nodes; returns node id → temporary image URL. */
export async function images(
  key: string,
  ids: string[],
  format: "png" | "jpg" | "svg" | "pdf" = "png",
  scale = 2,
): Promise<Record<string, string>> {
  return (
    await get<{ images: Record<string, string> }>(
      `/images/${key}?ids=${encodeURIComponent(ids.join(","))}&format=${format}&scale=${scale}`,
    )
  ).images;
}

/** Local variables and collections (design tokens) of a file. */
export function variables(key: string) {
  return get(`/files/${key}/variables/local`);
}

/** Published components and styles of a file. */
export async function library(key: string) {
  const [components, styles] = await Promise.all([get(`/files/${key}/components`), get(`/files/${key}/styles`)]);
  return { components, styles };
}

/** Comments on a file. */
export function comments(key: string) {
  return get(`/files/${key}/comments`);
}
