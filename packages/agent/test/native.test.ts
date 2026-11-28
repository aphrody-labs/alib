import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { argv, candidates, engineCommand, nativeBinary } from "../src/native.ts";

const scratch = mkdtempSync(join(tmpdir(), "agent-native-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const EXE = process.platform === "win32" ? ".exe" : "";

/** A workspace with a Cargo.lock at its root and the package two levels down. */
function workspace(name: string) {
  const root = join(scratch, name);
  const pkg = join(root, "packages", "agent");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(root, "Cargo.lock"), "");
  return { root, pkg };
}

function binary(path: string, body = "#!/bin/sh\n") {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

describe("candidates", () => {
  test("AGENT_BIN, then the staged build, then the workspace target dir (release before debug)", () => {
    const { root, pkg } = workspace("order");
    expect(candidates({ AGENT_BIN: "/opt/agent" }, pkg)).toEqual([
      "/opt/agent",
      join(pkg, "native", `agent-${process.platform}-${process.arch}${EXE}`),
      join(root, "target", "release", `agent${EXE}`),
      join(root, "target", "debug", `agent${EXE}`),
    ]);
  });

  test("CARGO_TARGET_DIR replaces the workspace target dir", () => {
    const { pkg } = workspace("target-dir");
    expect(candidates({ CARGO_TARGET_DIR: "/srv/target" }, pkg).slice(1)).toEqual([
      join("/srv/target", "release", `agent${EXE}`),
      join("/srv/target", "debug", `agent${EXE}`),
    ]);
  });
});

describe("nativeBinary", () => {
  test("skips missing and empty files", () => {
    const { root, pkg } = workspace("skip");
    binary(join(root, "target", "release", `agent${EXE}`), "");
    const debug = binary(join(root, "target", "debug", `agent${EXE}`));
    expect(nativeBinary({ AGENT_BIN: join(scratch, "missing") }, pkg)).toBe(debug);
  });

  test("is undefined outside a workspace with nothing staged", () => {
    const pkg = join(scratch, "bare", "agent");
    mkdirSync(pkg, { recursive: true });
    expect(nativeBinary({}, pkg)).toBeUndefined();
  });
});

describe("argv", () => {
  test("an alias bin puts its engine word before the caller's arguments", () => {
    expect(argv("/bin/agent", "browser", ["open", "https://example.com"])).toEqual([
      "/bin/agent",
      "browser",
      "open",
      "https://example.com",
    ]);
    expect(argv("/bin/agent", undefined, ["--help"])).toEqual(["/bin/agent", "--help"]);
  });

  test.skipIf(process.platform === "win32")(
    "the bin runs the native binary with the word and exits with its status",
    async () => {
      const { pkg } = workspace("launch");
      const fake = binary(
        join(pkg, "native", `agent-${process.platform}-${process.arch}`),
        '#!/bin/sh\necho "$@"\nexit 3\n',
      );
      const bin = join(import.meta.dir, "..", "bin", "agent-desktop.ts");
      const proc = Bun.spawn([process.execPath, bin, "snapshot", "--app", "Files"], {
        env: { ...Bun.env, AGENT_BIN: fake },
        stdout: "pipe",
      });
      expect((await proc.stdout.text()).trim()).toBe("desktop snapshot --app Files");
      expect(await proc.exited).toBe(3);
    },
  );
});

describe("engineCommand", () => {
  test("AGENT_<ENGINE> wins and takes no word", () => {
    const { pkg } = workspace("explicit");
    expect(engineCommand("browser", { AGENT_BROWSER: "/opt/agent-browser" }, pkg)).toEqual(["/opt/agent-browser"]);
  });

  test("the native binary runs with the engine word", () => {
    const { root, pkg } = workspace("native");
    const release = binary(join(root, "target", "release", `agent${EXE}`));
    expect(engineCommand("desktop", {}, pkg)).toEqual([release, "desktop"]);
  });
});

test("one version: package.json is the Cargo workspace version the binary reports", async () => {
  const cargo = Bun.TOML.parse(await Bun.file(join(import.meta.dir, "../../../Cargo.toml")).text()) as {
    workspace: { package: { version: string } };
  };
  const pkg = await Bun.file(join(import.meta.dir, "../package.json")).json();
  expect(pkg.version).toBe(cargo.workspace.package.version);
});
