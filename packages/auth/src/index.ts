// One resolution path for every credential agentkit uses. `secret` walks env → ~/.config/agentkit/.env → Windows
// environment → OS keychain, then a signed-in CLI (gh, wrangler); `status` verifies; `login` fills the gaps in one pass.
import { PROVIDERS, type Identity, type Provider } from "./providers.ts";
import { STORES, writable, type Store } from "./stores.ts";

export { PROVIDERS, STORES };
export type { Identity, Provider, Store };

type Found = { value: string; source: string; name: string };
const cache = new Map<string, Promise<Found | undefined>>();

async function lookup(names: string[], cli?: () => Promise<string | undefined>): Promise<Found | undefined> {
  for (const store of STORES)
    for (const name of names) {
      const value = await store.get(name).catch(() => undefined);
      if (value) return { value, source: store.name, name };
    }
  const value = await cli?.().catch(() => undefined);
  if (value) return { value, source: "cli", name: names[0]! };
}

/** The first of `names` that is set anywhere agentkit looks; undefined if none is. The value is cached in Bun.env. */
export async function secret(...names: string[]): Promise<string | undefined> {
  const provider = PROVIDERS.find((p) => p.vars.some((v) => names.includes(v)));
  const key = names.join("|");
  let p = cache.get(key);
  if (!p) cache.set(key, (p = lookup(names, provider?.fromCli)));
  const found = await p;
  if (found) Bun.env[found.name] ??= found.value;
  return found?.value;
}

/** Like `secret`, but throws naming the variables (and `agentkit auth login`) when none is set. */
export async function required(...names: string[]): Promise<string> {
  const v = await secret(...names);
  if (!v) throw new Error(`${names.join(" or ")} is not set: run \`agentkit auth login\``);
  return v;
}

export type Status = {
  id: string;
  title: string;
  source?: string;
  name?: string;
} & Identity;

/** Every provider: where its credential comes from and whether the service accepts it (never the value). */
export async function status(): Promise<Status[]> {
  return Promise.all(
    PROVIDERS.map(async (p) => {
      const found = await lookup(p.vars, p.fromCli);
      if (!found) return { id: p.id, title: p.title, ok: false, detail: "not set" };
      const id = await p.verify(found.value).catch((e) => ({ ok: false, detail: (e as Error).message }) as Identity);
      return {
        id: p.id,
        title: p.title,
        source: found.source,
        name: found.name,
        ...id,
      };
    }),
  );
}

/** Store a credential where this machine keeps them (Windows environment under WSL, else keychain, else .env). */
export async function store(name: string, value: string): Promise<string> {
  const s = await writable();
  await s.set!(name, value);
  Bun.env[name] = value;
  cache.clear();
  return s.name;
}
