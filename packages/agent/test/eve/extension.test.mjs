import { readdirSync } from "node:fs";
import { expect, jest, test } from "bun:test";

// Since eve 0.25, extension config is bound in a scope-keyed registry instead of
// on the handle itself. The eve runtime sets this ambient scope global while it
// loads an extension's modules so `defineExtension` can capture it; emulate that
// here before importing the extension sources so the mount factory calls below
// (`extension({ ... })`) bind config that the tools then read.
globalThis[Symbol.for("eve.ext-config-scope")] = "@aphrody/agent.test";

const EVE = new URL("../../eve/", import.meta.url);
const { default: extension } = await import(new URL("extension.ts", EVE).href);
/** The tools as eve's build exports them: one per eve/tools/<name>.ts, under its name. */
const tools = Object.fromEntries(
  await Promise.all(
    readdirSync(new URL("tools", EVE))
      .map((f) => f.replace(/\.ts$/, ""))
      .map(async (name) => [name, (await import(new URL(`tools/${name}.ts`, EVE).href)).default]),
  ),
);
const { AGENT_VERSION } = await import("../../src/sandbox/index.ts");
const { default: catalog } = await import("../../mcp-tools.json", { with: { type: "json" } });

/** A `mcp call` result line carrying a CLI response whose `data` is `data`. */
const OK = (data, version = AGENT_VERSION) =>
  JSON.stringify({
    _meta: { agentBrowserVersion: version },
    content: [{ type: "text", text: "ok" }],
    isError: false,
    structuredContent: {
      exitCode: 0,
      response: { success: true, data, error: null },
    },
  });

const FAILED = (text) =>
  JSON.stringify({
    _meta: { agentBrowserVersion: AGENT_VERSION },
    content: [{ type: "text", text }],
    isError: true,
    structuredContent: { exitCode: 1, response: null },
  });

function fakeSandbox({ respond } = {}) {
  const commands = [];
  return {
    commands,
    async run({ command }) {
      commands.push(command);
      if (command.endsWith(" --version 2>/dev/null")) {
        return {
          exitCode: 0,
          stdout: `agent-browser ${AGENT_VERSION}\n`,
          stderr: "",
        };
      }
      const result = respond?.(command);
      return { exitCode: 0, stdout: OK({}), stderr: "", ...result };
    },
  };
}

function fakeCtx(sandbox) {
  return { getSandbox: async () => sandbox };
}

function resetConfig(overrides = {}) {
  extension(overrides);
}

/** Splits `[ENV=...] agent-browser mcp call <tool> '<json>'` into its tool and arguments. */
function parseCall(command) {
  const match = /mcp call (\S+) '(.*)'$/.exec(command);
  expect(match).toBeTruthy();
  return {
    tool: match[1],
    args: JSON.parse(match[2].replaceAll("'\\''", "'")),
  };
}

test("ships one tool file per catalog tool it exposes", () => {
  const files = readdirSync(new URL("../../eve/tools", import.meta.url)).map((file) => file.replace(/\.ts$/, ""));
  const names = new Set(catalog.tools.map((tool) => tool.name.replace(/^agent_browser_/, "")));
  expect(Object.keys(tools).sort()).toEqual(files.sort());
  for (const name of files) expect(names.has(name)).toBeTruthy();
  for (const name of ["open", "snapshot", "click", "fill", "screenshot", "drag", "upload", "find"]) {
    expect(name in tools).toBeTruthy();
  }
});

test("close cannot reach other sessions", async () => {
  expect(!("all" in tools.close.inputSchema.properties)).toBeTruthy();
  resetConfig();
  const sandbox = fakeSandbox();
  await tools.close.execute({ all: true }, fakeCtx(sandbox));
  expect(parseCall(sandbox.commands.at(-1)).args.all).toBe(undefined);
});

test("instructions name only tools the extension ships", async () => {
  const { readFileSync } = await import("node:fs");
  const text = readFileSync(new URL("../../eve/instructions.md", import.meta.url), "utf8");
  for (const [, name] of text.matchAll(/`([a-z_]+)`/g)) {
    if (name === "networkidle" || name === "eve__search" || name.endsWith("_")) continue;
    expect(name in tools).toBeTruthy();
  }
});

test("lists core-profile tools and defers the rest", () => {
  for (const tool of catalog.tools) {
    const name = tool.name.replace(/^agent_browser_/, "");
    if (!(name in tools)) continue;
    expect(tools[name].deferred === true).toBe(!tool.profiles.includes("core"));
  }
});

test("takes descriptions and schemas from the catalog, minus app-owned arguments", () => {
  const source = catalog.tools.find((tool) => tool.name === "agent_browser_click");
  expect(tools.click.description).toBe(source.description);
  const properties = Object.keys(tools.click.inputSchema.properties);
  expect(properties.includes("selector")).toBeTruthy();
  for (const hidden of ["session", "allowedDomains", "caCert", "namespace", "restore", "extraArgs"]) {
    expect(!properties.includes(hidden)).toBeTruthy();
  }
});

test("runs one mcp call per tool call with the default session", async () => {
  resetConfig();
  const sandbox = fakeSandbox({
    respond: () => ({
      stdout: OK({ title: "Example", url: "https://example.com/" }),
    }),
  });
  const result = await tools.open.execute({ url: "https://example.com" }, fakeCtx(sandbox));
  expect(result).toEqual({ title: "Example", url: "https://example.com/" });
  const command = sandbox.commands.at(-1);
  expect(command.startsWith("agent-browser mcp call agent_browser_open ")).toBeTruthy();
  expect(parseCall(command).args).toEqual({
    url: "https://example.com",
    session: "eve-default",
  });
});

test("auto-installs when the binary is missing", async () => {
  resetConfig({ installSystemDependencies: false });
  const sandbox = versionSandbox([undefined, AGENT_VERSION]);
  await tools.close.execute({}, fakeCtx(sandbox));
  expect(sandbox.commands.some((command) => command.includes("npm install -g @aphrody/agent@"))).toBeTruthy();
  resetConfig();
});

test("reinstalls when the sandbox has another agent-browser minor", async () => {
  resetConfig({ installSystemDependencies: false });
  const sandbox = versionSandbox(["0.1.0", AGENT_VERSION]);
  await tools.close.execute({}, fakeCtx(sandbox));
  expect(sandbox.commands.some((command) => command.includes("npm install -g @aphrody/agent@"))).toBeTruthy();
  resetConfig();
});

function versionSandbox(versions) {
  const commands = [];
  return {
    commands,
    async run({ command }) {
      commands.push(command);
      if (command.endsWith(" --version 2>/dev/null")) {
        const version = versions.shift();
        return version === undefined
          ? { exitCode: 127, stdout: "", stderr: "" }
          : { exitCode: 0, stdout: `agent-browser ${version}\n`, stderr: "" };
      }
      return { exitCode: 0, stdout: OK({}), stderr: "" };
    },
  };
}

test("fails with a config error when the install still has another minor", async () => {
  resetConfig({ installSystemDependencies: false });
  const sandbox = versionSandbox(["0.1.0", "0.1.0"]);
  await expect(Promise.try(() => tools.close.execute({}, fakeCtx(sandbox)))).rejects.toThrow(
    /agent-browser 0\.1\.0 in the sandbox does not match/,
  );
  expect(!sandbox.commands.some((command) => command.includes(" mcp call "))).toBeTruthy();
  resetConfig();
});

test("does not reinstall a custom installSpec on a version mismatch", async () => {
  resetConfig({
    installSpec: "agent-browser@0.1.0",
    installSystemDependencies: false,
  });
  const sandbox = versionSandbox(["0.1.0"]);
  await expect(Promise.try(() => tools.close.execute({}, fakeCtx(sandbox)))).rejects.toThrow(
    /agent-browser 0\.1\.0 in the sandbox does not match/,
  );
  expect(!sandbox.commands.some((command) => command.includes("npm install -g"))).toBeTruthy();
  resetConfig();
});

test("skips the install probe when autoInstall is false", async () => {
  resetConfig({ autoInstall: false });
  const sandbox = fakeSandbox();
  await tools.close.execute({}, fakeCtx(sandbox));
  expect(!sandbox.commands.some((command) => command.endsWith(" --version 2>/dev/null"))).toBeTruthy();
  resetConfig();
});

test("passes access config as arguments and server settings as environment", async () => {
  resetConfig({
    allowedDomains: ["example.com", "*.example.com"],
    caCert: "/etc/ssl/certs/proxy-ca.pem",
    contentBoundaries: true,
    maxOutputChars: 5000,
    proxy: "http://proxy.example.com:8080",
    useSystemCa: true,
  });
  const sandbox = fakeSandbox();
  await tools.close.execute({}, fakeCtx(sandbox));
  const command = sandbox.commands.at(-1);
  expect(command.startsWith("AGENT_BROWSER_PROXY=http://proxy.example.com:8080 ")).toBeTruthy();
  expect(command.includes("AGENT_BROWSER_CONTENT_BOUNDARIES=1 ")).toBeTruthy();
  expect(command.includes("AGENT_BROWSER_MAX_OUTPUT=5000 ")).toBeTruthy();
  expect(parseCall(command).args).toEqual({
    session: "eve-default",
    allowedDomains: ["example.com", "*.example.com"],
    caCert: "/etc/ssl/certs/proxy-ca.pem",
    useSystemCa: true,
  });
  resetConfig();
});

test("model input cannot override app-owned arguments", async () => {
  resetConfig({ session: "shared" });
  const sandbox = fakeSandbox();
  await tools.close.execute({ session: "other", allowedDomains: [] }, fakeCtx(sandbox));
  const { args } = parseCall(sandbox.commands.at(-1));
  expect(args.session).toBe("shared");
  expect(args.allowedDomains).toBe(undefined);
  resetConfig();
});

test("can explicitly clear retained CA trust", async () => {
  resetConfig({ clearCaCert: true });
  const sandbox = fakeSandbox();
  await tools.close.execute({}, fakeCtx(sandbox));
  expect(parseCall(sandbox.commands.at(-1)).args.clearCaCert).toBe(true);
  resetConfig();
});

test("rejects config CA selection with a simultaneous clear", async () => {
  resetConfig({ caCert: "/etc/ssl/certs/proxy-ca.pem", clearCaCert: true });
  await expect(tools.close.execute({}, fakeCtx(fakeSandbox()))).rejects.toThrow(/Cannot use caCert with clearCaCert/);
  resetConfig();
});

test("quotes arguments for the shell", async () => {
  resetConfig();
  const sandbox = fakeSandbox();
  await tools.fill.execute({ selector: "#q", text: "it's $HOME" }, fakeCtx(sandbox));
  expect(parseCall(sandbox.commands.at(-1)).args.text).toBe("it's $HOME");
});

test("surfaces tool errors from the CLI", async () => {
  resetConfig();
  const sandbox = fakeSandbox({
    respond: () => ({ exitCode: 1, stdout: FAILED("Element not found") }),
  });
  await expect(Promise.try(() => tools.click.execute({ selector: "#nope" }, fakeCtx(sandbox)))).rejects.toThrow(
    /agent_browser_click failed: Element not found/,
  );
});

test("surfaces invalid calls from the CLI", async () => {
  resetConfig();
  const sandbox = fakeSandbox({
    respond: () => ({
      exitCode: 2,
      stdout: JSON.stringify({ error: { code: -32602, message: "bad" } }),
    }),
  });
  await expect(Promise.try(() => tools.close.execute({}, fakeCtx(sandbox)))).rejects.toThrow(/failed: bad/);
});

test("fails loudly when the sandbox runs another agent-browser minor", async () => {
  resetConfig();
  const sandbox = fakeSandbox({ respond: () => ({ stdout: OK({}, "9.9.0") }) });
  await expect(Promise.try(() => tools.close.execute({}, fakeCtx(sandbox)))).rejects.toThrow(
    /agent-browser 9\.9\.0 in the sandbox does not match @aphrody\/agent/,
  );
});

test("shows the install hint when another minor rejects the call", async () => {
  resetConfig();
  const sandbox = fakeSandbox({
    respond: () => ({
      exitCode: 2,
      stdout: JSON.stringify({
        _meta: { agentBrowserVersion: "9.9.0" },
        error: { code: -32602, message: "Unknown tool: agent_browser_close" },
      }),
    }),
  });
  await expect(Promise.try(() => tools.close.execute({}, fakeCtx(sandbox)))).rejects.toThrow(
    /agent-browser 9\.9\.0 in the sandbox does not match[\s\S]*Install @aphrody\/agent@/,
  );
});

test("explains when the sandbox CLI predates mcp call", async () => {
  resetConfig();
  const sandbox = fakeSandbox({
    respond: () => ({
      exitCode: 1,
      stdout: "",
      stderr: "Unknown mcp option: call",
    }),
  });
  await expect(Promise.try(() => tools.close.execute({}, fakeCtx(sandbox)))).rejects.toThrow(
    /does not support `mcp call`[\s\S]*Unknown mcp option: call/,
  );
});

test("throws a helpful error when no sandbox is available", async () => {
  resetConfig();
  await expect(Promise.try(() => tools.close.execute({}, { getSandbox: async () => null }))).rejects.toThrow(
    /require an eve sandbox/,
  );
});

test("snapshot retries once on a transient CDP error", async () => {
  resetConfig();
  let calls = 0;
  const sandbox = fakeSandbox({
    respond: () => {
      calls += 1;
      return calls === 1
        ? {
            exitCode: 1,
            stdout: FAILED("CDP error: No node with given id found"),
          }
        : { stdout: OK({ snapshot: "- button [ref=e1]" }) };
    },
  });
  const output = await tools.snapshot.execute({}, fakeCtx(sandbox));
  expect(output.snapshot).toBe("- button [ref=e1]");
  expect(calls).toBe(2);
});

test("snapshot does not retry non-CDP errors", async () => {
  resetConfig();
  let calls = 0;
  const sandbox = fakeSandbox({
    respond: () => {
      calls += 1;
      return { exitCode: 1, stdout: FAILED("Browser not launched") };
    },
  });
  await expect(Promise.try(() => tools.snapshot.execute({}, fakeCtx(sandbox)))).rejects.toThrow(/Browser not launched/);
  expect(calls).toBe(1);
});

test("screenshot inlines the image and hides it from the model", async () => {
  resetConfig();
  const sandbox = fakeSandbox({
    respond: () => ({ stdout: OK({ path: "/workspace/shot.png" }) }),
  });
  sandbox.readBinaryFile = async ({ path }) => {
    expect(path).toBe("/workspace/shot.png");
    return new Uint8Array([137, 80, 78, 71]);
  };
  const output = await tools.screenshot.execute({}, fakeCtx(sandbox));
  expect(output.path).toBe("/workspace/shot.png");
  expect(output.imageDataUrl.startsWith("data:image/png;base64,")).toBeTruthy();
  const modelOutput = await tools.screenshot.toModelOutput(output);
  expect(modelOutput.type).toBe("json");
  expect(modelOutput.value.imageDataUrl).toBe(undefined);
  // The image is already shown to the user, so the model gets neither the
  // base64 nor the sandbox path it might otherwise echo into its reply.
  expect(modelOutput.value.path).toBe(undefined);
  expect(modelOutput.value.screenshot).toMatch(/displayed to the user/);
});

test("screenshot still works when the sandbox cannot read files back", async () => {
  resetConfig();
  const sandbox = fakeSandbox({
    respond: () => ({ stdout: OK({ path: "/workspace/shot.png" }) }),
  });
  const output = await tools.screenshot.execute({}, fakeCtx(sandbox));
  expect(output.path).toBe("/workspace/shot.png");
  expect(output.imageDataUrl).toBe(undefined);
  // Without an inline image the user has no other way to locate the file,
  // so the model keeps the path.
  const modelOutput = await tools.screenshot.toModelOutput(output);
  expect(modelOutput.value.path).toBe("/workspace/shot.png");
});

test("screenshot skips inlining when disabled in config", async () => {
  resetConfig({ inlineScreenshots: false });
  const sandbox = fakeSandbox({
    respond: () => ({ stdout: OK({ path: "/workspace/shot.png" }) }),
  });
  sandbox.readBinaryFile = async () => new Uint8Array([1]);
  const output = await tools.screenshot.execute({}, fakeCtx(sandbox));
  expect(output.imageDataUrl).toBe(undefined);
  resetConfig();
});

/** Runs a tool against a sandbox that never answers, with fake timers past the 180 s deadline. */
async function hangs(config, error) {
  jest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    resetConfig(config);
    const sandbox = { run: () => new Promise(() => {}) };
    const rejection = expect(tools.close.execute({}, fakeCtx(sandbox))).rejects.toThrow(error);
    // Let the async chain reach sandbox.run and arm the deadline timer.
    await new Promise((resolve) => setImmediate(resolve));
    jest.advanceTimersByTime(180_001);
    await rejection;
  } finally {
    jest.useRealTimers();
  }
}

test("errors instead of hanging when the sandbox stops responding", () =>
  hangs({ autoInstall: false }, /did not respond within 180s/));

test("errors instead of hanging when the install probe stops responding", () =>
  hangs({}, /The browser install probe did not respond within 180s/));

test("mount factory validates config", () => {
  expect(() => extension({ maxOutputChars: -1 })).toThrow();
  resetConfig();
});
