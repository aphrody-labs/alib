// Where credentials are read from and written to. Reads walk every store; writes go to the first writable one:
// the Windows user environment under WSL (shared with Windows tools, reaches WSL through WSLENV), else the OS
// keychain (Bun.secrets), else ~/.config/agentkit/.env (mode 600).
import { $ } from "bun";
import { chmod, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { configDir, existing, home } from "../../core/src/index.ts";

export type Store = {
  name: string;
  get(key: string): Promise<string | undefined>;
  set?(key: string, value: string): Promise<void>;
};

// before core, the file lived in ~/.config whatever XDG_CONFIG_HOME said
export const DOTENV =
  Bun.env.AGENTKIT_ENV_FILE ?? existing(join(configDir(), ".env"), join(home(), ".config/agentkit/.env"));
const SERVICE = "agentkit";
const KEY = /^[A-Z][A-Z0-9_]*$/;

export const env: Store = {
  name: "env",
  get: async (k) => Bun.env[k] || undefined,
};

/** KEY=value lines; quotes stripped, # comments ignored. */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith("#")) continue;
    let v = m[2]!;
    if (/^".*"$/.test(v)) {
      // double quotes carry escapes (\" \n \\), which is how `set` writes values
      try {
        v = JSON.parse(v);
      } catch {
        v = v.slice(1, -1);
      }
    } else if (/^'.*'$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    out[m[1]!] = v;
  }
  return out;
}

export const dotenv: Store = {
  name: "dotenv",
  async get(k) {
    const f = Bun.file(DOTENV);
    return (await f.exists()) ? parseDotenv(await f.text())[k] || undefined : undefined;
  },
  async set(k, v) {
    const f = Bun.file(DOTENV);
    const lines = (await f.exists())
      ? (await f.text()).split("\n").filter((l) => !new RegExp(`^\\s*(export\\s+)?${k}\\s*=`).test(l) && l !== "")
      : [];
    await mkdir(dirname(DOTENV), { recursive: true });
    await Bun.write(DOTENV, `${[...lines, `${k}=${JSON.stringify(v)}`].join("\n")}\n`);
    await chmod(DOTENV, 0o600);
  },
};

const WSL = !!Bun.env.WSL_DISTRO_NAME;

export const windows: Store = {
  name: "windows",
  async get(k) {
    if (!WSL || !KEY.test(k)) return;
    const ps = `$u=[Environment]::GetEnvironmentVariable("${k}","User"); if ($u) { $u } else { [Environment]::GetEnvironmentVariable("${k}","Machine") }`;
    return (await $`powershell.exe -NoProfile -Command ${ps}`.quiet().nothrow().text()).trim() || undefined;
  },
  async set(k, v) {
    if (!WSL || !KEY.test(k)) throw new Error("windows store: not under WSL");
    // the value travels on stdin, never on a command line; WSLENV gains the name so new WSL shells see it
    const ps = `$v=[Console]::In.ReadLine(); [Environment]::SetEnvironmentVariable("${k}", $v, "User"); $w=[Environment]::GetEnvironmentVariable("WSLENV","User"); if (($w -split ":") -notcontains "${k}/u") { [Environment]::SetEnvironmentVariable("WSLENV", (@($w -split ":" | ? { $_ }) + "${k}/u") -join ":", "User") }`;
    const r = await $`powershell.exe -NoProfile -Command ${ps} < ${new Response(`${v}\n`)}`.quiet().nothrow();
    if (r.exitCode) throw new Error(`windows store: ${r.stderr.toString().trim()}`);
  },
};

let keychainOk: boolean | undefined;
export const keychain: Store = {
  name: "keychain",
  async get(k) {
    if (keychainOk === false) return;
    try {
      const v = await Bun.secrets.get({ service: SERVICE, name: k });
      keychainOk = true;
      return v ?? undefined;
    } catch {
      keychainOk = false;
    }
  },
  async set(k, v) {
    await Bun.secrets.set({ service: SERVICE, name: k, value: v });
  },
};

export const STORES: Store[] = [env, dotenv, windows, keychain];

/** The store `login` writes to on this machine. */
export async function writable(): Promise<Store> {
  if (WSL) return windows;
  try {
    await Bun.secrets.get({ service: SERVICE, name: "__probe__" });
    return keychain;
  } catch {
    return dotenv;
  }
}
