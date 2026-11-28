// Builds the sample tree the golden digests in fixtures/ were produced from (with gitingest 0.3.1).
import { mkdir, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";

export const FILES: Record<string, string | Uint8Array> = {
  "README.md": "# Title\nhello\r\nworld\n",
  "src/index.ts": "export const a = 1;\n",
  "src/lib/b.js": "x",
  "src/empty.txt": "",
  "src/bin.dat": new Uint8Array([0, 1, 0xff, 0xfe]),
  ".hidden/h.txt": "secret\n",
  "node_modules/x/i.js": "m",
  "build/o.js": "b",
  ".gitignore": "*.log\nsub/ignored.txt\n/docs/private.md\n",
  "a.log": "l",
  "sub/ignored.txt": "i",
  "sub/kept.txt": "k",
  "sub/.gitignore": "*.tmp2\n",
  "sub/x.tmp2": "t",
  "docs/private.md": "p",
  "docs/guide.md": "Docs ü\n",
  "Zeta.txt": "Z",
  "alpha.txt": "a",
  ".dotfile": ".",
  "nb.ipynb": JSON.stringify({
    cells: [
      { cell_type: "markdown", source: ["# NB"] },
      {
        cell_type: "code",
        source: ["print(1)"],
        outputs: [{ output_type: "stream", text: ["1\n"] }],
      },
    ],
  }),
  "big.txt": "é".repeat(600),
};

/** Writes the tree into `<parent>/repo` and returns that path. */
export async function makeFixture(parent: string): Promise<string> {
  const root = join(parent, "repo");
  for (const [p, data] of Object.entries(FILES)) {
    await mkdir(dirname(join(root, p)), { recursive: true });
    await Bun.write(join(root, p), data);
  }
  await mkdir(join(root, "empty"), { recursive: true });
  await symlink("src/index.ts", join(root, "link.ts"));
  return root;
}
