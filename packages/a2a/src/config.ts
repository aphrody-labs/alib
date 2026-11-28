// a2a settings (config namespace "a2a"): AGENTKIT_A2A_PORT, AGENTKIT_A2A_URL, AGENTKIT_A2A_DB.
import { join } from "node:path";
import { config, existing, home, stateDir } from "../../core/src/index.ts";

export const settings = () =>
  config("a2a", {
    port: 41241,
    url: undefined as string | undefined,
    // before core, the store lived in ~/.local/state whatever XDG_STATE_HOME said
    db: existing(join(stateDir(), "a2a.db"), join(home(), ".local/state/agentkit/a2a.db")),
  });
