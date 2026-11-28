// The one Claude Code plugin + marketplace generator: plugin.json and marketplace.json documents, and primitives
// (packages/apm discover()) rendered into a plugin tree. packages/plugin/src/gen.ts builds agentkit's own plugin with it;
// `agentkit apm pack` and the marketplace authoring commands build users' plugins and catalogs with it.
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { files, frontmatter, withFrontmatter, type Primitive } from "../../apm/src/primitives.ts";

export type Owner = { name: string; email?: string; url?: string };

export type PluginManifest = {
  name: string;
  version?: string;
  description?: string;
  author?: Owner | { name?: string };
  homepage?: string;
  repository?: string;
  license?: string;
  keywords?: string[];
  [k: string]: unknown;
};

export type CatalogPlugin = {
  name: string;
  source: unknown;
  description?: string;
  version?: string;
  [k: string]: unknown;
};
export type CatalogDoc = {
  name: string;
  owner: Owner;
  metadata?: Record<string, unknown>;
  plugins: CatalogPlugin[];
  [k: string]: unknown;
};

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
/** Drop undefined, empty strings and empty lists, keeping key order. */
const compact = <T extends Record<string, unknown>>(o: T) =>
  Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== undefined && v !== "" && !(Array.isArray(v) && !v.length)),
  ) as T;

/** `.claude-plugin/plugin.json`. */
export function pluginManifest(p: PluginManifest): string {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(p.name)) throw new Error(`plugin name ${p.name}: expected [A-Za-z0-9._-]`);
  const { name, version, description, author, ...rest } = p;
  return json(compact({ name, version, description, author, ...rest }));
}

/** `.claude-plugin/marketplace.json`. */
export function marketplaceJson(c: CatalogDoc): string {
  if (!c.owner?.name) throw new Error("marketplace owner.name is required");
  const seen = new Set<string>();
  for (const p of c.plugins) {
    if (seen.has(p.name)) throw new Error(`marketplace ${c.name}: plugin ${p.name} listed twice`);
    seen.add(p.name);
  }
  const { name, owner, metadata, plugins, ...rest } = c;
  return json(
    compact({
      name,
      owner: compact(owner),
      metadata: metadata && Object.keys(metadata).length ? metadata : undefined,
      ...rest,
      plugins: plugins.map((p) => compact(p)),
    }),
  );
}

/** Write a catalog to `root/<path>` (Claude Code's `.claude-plugin/marketplace.json` by default); false when unchanged. */
export async function writeMarketplace(
  root: string,
  c: CatalogDoc,
  path = ".claude-plugin/marketplace.json",
): Promise<boolean> {
  const file = join(root, path);
  const text = marketplaceJson(c);
  const f = Bun.file(file);
  if ((await f.exists()) && (await f.text()) === text) return false;
  await mkdir(dirname(file), { recursive: true });
  await Bun.write(file, text);
  return true;
}

export type Rendered = [path: string, data: string | Uint8Array][];

/**
 * The plugin files one primitive becomes: a skill directory, an agent (`agents/<n>.md`, name and description in its
 * frontmatter), a command (prompts and commands → `commands/<n>.md`). Hooks are merged by `pluginTree`; instructions,
 * context and chat modes have no place in a Claude plugin (undefined).
 */
export async function renderPrimitive(p: Primitive): Promise<Rendered | undefined> {
  switch (p.kind) {
    case "skill":
      return Promise.all(
        (await files(p)).map(
          async (rel) => [`skills/${p.name}/${rel}`, await Bun.file(join(p.path, rel)).bytes()] as const,
        ),
      ) as Promise<Rendered>;
    case "agent": {
      const { meta, body } = frontmatter(await Bun.file(p.path).text());
      const description = String(meta.description ?? p.name)
        .replaceAll(/\s+/g, " ")
        .trim();
      return [[`agents/${p.name}.md`, withFrontmatter({ ...meta, name: p.name, description }, body)]];
    }
    case "prompt":
    case "command":
      return [[`commands/${p.name}.md`, await Bun.file(p.path).bytes()]];
    default:
      return undefined;
  }
}

/** Primitives → a Claude plugin tree (path → bytes). First primitive to claim a path wins; the rest are reported. */
export async function pluginTree(prims: Primitive[], o: { mcpServers?: Record<string, unknown> } = {}) {
  const tree = new Map<string, string | Uint8Array>();
  const skipped: { name: string; kind: string; why: string }[] = [];
  const hooks: Record<string, unknown[]> = {};
  for (const p of prims) {
    if (p.kind === "hook") {
      const j = Bun.JSONC.parse(await Bun.file(p.path).text()) as Record<string, unknown>;
      const table = (j && "hooks" in j ? j.hooks : j) as Record<string, unknown>;
      for (const [event, groups] of Object.entries(table ?? {}))
        if (Array.isArray(groups)) (hooks[event] ??= []).push(...groups);
      continue;
    }
    const out = await renderPrimitive(p);
    if (!out) {
      skipped.push({ name: p.name, kind: p.kind, why: "Claude plugins have no place for it" });
      continue;
    }
    if (out.some(([rel]) => tree.has(rel))) {
      skipped.push({ name: p.name, kind: p.kind, why: "another primitive already claims its path" });
      continue;
    }
    for (const [rel, data] of out) tree.set(rel, data);
  }
  if (Object.keys(hooks).length) tree.set("hooks/hooks.json", json({ hooks }));
  if (o.mcpServers && Object.keys(o.mcpServers).length) tree.set(".mcp.json", json({ mcpServers: o.mcpServers }));
  return { tree, skipped };
}

/** Write a tree under `root`. */
export async function writeTree(root: string, tree: Map<string, string | Uint8Array>) {
  for (const [rel, data] of tree) {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await Bun.write(join(root, rel), data);
  }
}
