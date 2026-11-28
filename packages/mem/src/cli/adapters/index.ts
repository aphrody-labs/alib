import type { PlatformAdapter } from "../types.js";
import { claudeCodeAdapter } from "./claude-code.js";
import { rawAdapter } from "./raw.js";

/** agentkit runs claude-mem's hooks for Claude Code only; any other platform name reads the raw payload. */
export function getPlatformAdapter(platform: string): PlatformAdapter {
  return platform === "claude" || platform === "claude-code" ? claudeCodeAdapter : rawAdapter;
}

export { claudeCodeAdapter, rawAdapter };
