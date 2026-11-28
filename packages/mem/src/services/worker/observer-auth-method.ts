// SPDX-License-Identifier: Apache-2.0

/**
 * The health endpoint's authMethod: the credential of the provider memory runs
 * on, so an OpenRouter install is not reported as "Claude Code OAuth token".
 */

import { getAuthMethodDescription } from "../../shared/EnvManager.js";
import { resolveOpenAICompatPreset } from "../../shared/openai-compat-presets.js";
import { USER_SETTINGS_PATH } from "../../shared/paths.js";
import { SettingsDefaultsManager, type SettingsDefaults } from "../../shared/SettingsDefaultsManager.js";

export function describeObserverAuthMethod(provider: string, settings?: SettingsDefaults): string {
  switch (provider) {
    case "openrouter":
      return "OpenRouter API key";
    case "openai-compatible": {
      const resolved = settings ?? SettingsDefaultsManager.loadFromFile(USER_SETTINGS_PATH);
      const preset = resolveOpenAICompatPreset(resolved.CLAUDE_MEM_OPENAI_COMPAT_PRESET);
      return preset.id === "custom" ? "OpenAI-compatible API key" : `${preset.label} API key`;
    }
    default:
      return getAuthMethodDescription();
  }
}
