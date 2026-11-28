import { describe, it, expect } from "bun:test";
import { join } from "node:path";

// claude-mem's one hooks module: auto-clear and the session-start card ship in it.
// bundled the way packages/plugin generates the plugin's hooks/hooks-module.js
const built = await Bun.build({
  entrypoints: [join(import.meta.dir, "..", "..", "src", "mods", "hooks-module.ts")],
  format: "esm",
  target: "node",
});
const bundle = await built.outputs[0]!.text();

describe("hooks module bundle", () => {
  it("watches tool results at session.append, the event that replaced tool.call", () => {
    expect(bundle).toMatch(/\bon\(\s*"session\.append"\s*,\s*\{\s*door:\s*"tool-result"\s*\}/);
    expect(bundle).toContain("$.session.append(");
  });

  it("reads the save's own arguments off the model's response row, also at session.append", () => {
    expect(bundle).toMatch(/\bon\(\s*"session\.append"\s*,\s*\{\s*door:\s*"response"\s*\}/);
  });
});
