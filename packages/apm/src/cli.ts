// `agentkit apm`: list a package's primitives, or pack them into a Claude plugin tree.
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pluginTree } from "../../plugin/src/marketplace.ts";
import { commandTable } from "./docs.ts";
import { discover } from "./primitives.ts";

export async function main(args: string[]): Promise<number> {
  const [cmd, dir = ".", out] = args;
  switch (cmd) {
    case "list": {
      const prims = await discover(resolve(dir));
      console.log(JSON.stringify(prims.map((p) => ({ kind: p.kind, name: p.name })), null, 2));
      return 0;
    }
    case "pack": {
      if (!out) {
        console.error("usage: apm pack <dir> <out>");
        return 2;
      }
      const { tree, skipped } = await pluginTree(await discover(resolve(dir)));
      for (const [rel, data] of tree) {
        const dest = join(resolve(out), rel);
        await mkdir(dirname(dest), { recursive: true });
        await Bun.write(dest, data);
      }
      console.log(JSON.stringify({ ok: true, files: tree.size, skipped }));
      return 0;
    }
    default:
      console.log(commandTable.map((c) => `apm ${c.usage}  ${c.summary}`).join("\n"));
      return cmd ? 2 : 0;
  }
}
