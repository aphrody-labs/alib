// The agent package and version: this package.json's, kept equal to the Cargo workspace version that the binary
// reports as `_meta.agentBrowserVersion` and that generated mcp-tools.json (test/native.test.ts checks they agree).
import pkg from "../../package.json" with { type: "json" };

export const AGENT_PACKAGE: string = pkg.name;
export const AGENT_VERSION: string = pkg.version;
