// Every service agentkit talks to: the variable names it is known by, a signed-in CLI to borrow a token from, how to
// sign in when nothing is found (CLI OAuth, or the page where a key is made), and a cheap call that proves it works.
import { $ } from "bun";
import { join } from "node:path";

export type Identity = { ok: boolean; who?: string; detail?: string };
export type Provider = {
  id: string;
  title: string;
  /** Variable names, preferred first. */
  vars: string[];
  /** A token from a CLI that is already signed in. */
  fromCli?: () => Promise<string | undefined>;
  /** Interactive sign-in: a CLI OAuth flow (returns the token), or a page where the user creates a key. */
  login: { cli: string[]; token: () => Promise<string | undefined> } | { url: string; hint: string };
  verify: (token: string) => Promise<Identity>;
};

const json = async (url: string, headers: Record<string, string>) => {
  const res = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  return {
    status: res.status,
    body: (await res.json().catch(() => ({}))) as any,
  };
};

const gh = async () => (await $`gh auth token`.quiet().nothrow().text()).trim() || undefined;

/** wrangler's OAuth token, refreshed by `wrangler whoami` when it is about to expire. */
async function wrangler(): Promise<string | undefined> {
  const file = Bun.file(join(Bun.env.HOME!, ".config/.wrangler/config/default.toml"));
  if (!(await file.exists())) return;
  let cfg = Bun.TOML.parse(await file.text()) as {
    oauth_token?: string;
    expiration_time?: string;
  };
  if (cfg.expiration_time && Date.parse(cfg.expiration_time) - Date.now() < 10 * 60_000) {
    await $`bunx wrangler@latest whoami`.quiet().nothrow();
    cfg = Bun.TOML.parse(await file.text()) as typeof cfg;
  }
  return cfg.oauth_token;
}

export const PROVIDERS: Provider[] = [
  {
    id: "github",
    title: "GitHub",
    vars: ["GITHUB_TOKEN", "GITHUB_PERSONAL_ACCESS_TOKEN", "GH_TOKEN"],
    fromCli: gh,
    login: {
      cli: ["gh", "auth", "login", "--web", "--git-protocol", "https"],
      token: gh,
    },
    verify: async (t) => {
      const r = await json("https://api.github.com/user", {
        authorization: `Bearer ${t}`,
        "user-agent": "agentkit-auth",
      });
      return r.status === 200 ? { ok: true, who: r.body.login } : { ok: false, detail: `HTTP ${r.status}` };
    },
  },
  {
    id: "cloudflare",
    title: "Cloudflare",
    vars: ["CLOUDFLARE_API_TOKEN", "CF_API_TOKEN"],
    fromCli: wrangler,
    login: { cli: ["bunx", "wrangler@latest", "login"], token: wrangler },
    verify: async (t) => {
      // account tokens verify under their account; user tokens and wrangler OAuth under /user
      const acct = await (await import("./index.ts")).secret("CLOUDFLARE_ACCOUNT_ID");
      for (const url of [
        acct && `https://api.cloudflare.com/client/v4/accounts/${acct}/tokens/verify`,
        "https://api.cloudflare.com/client/v4/user/tokens/verify",
        "https://api.cloudflare.com/client/v4/memberships",
      ].filter(Boolean) as string[]) {
        const r = await json(url, { authorization: `Bearer ${t}` });
        if (r.body.success)
          return {
            ok: true,
            who: r.body.result?.status ?? (Array.isArray(r.body.result) ? r.body.result[0]?.account?.name : "valid"),
            detail: url.split("/v4/")[1],
          };
      }
      return { ok: false, detail: "rejected by Cloudflare" };
    },
  },
  {
    id: "cloudflare-account",
    title: "Cloudflare account ID",
    vars: ["CLOUDFLARE_ACCOUNT_ID"],
    login: {
      url: "https://dash.cloudflare.com/",
      hint: "the 32-hex account ID from the dashboard URL",
    },
    verify: async (t) => ({
      ok: /^[0-9a-f]{32}$/.test(t),
      who: t.slice(0, 6) + "…",
    }),
  },
  {
    id: "figma",
    title: "Figma",
    vars: ["FIGMA_TOKEN", "FIGMA_ACCESS_TOKEN"],
    login: {
      url: "https://www.figma.com/settings",
      hint: "Security → Personal access tokens → Generate new token",
    },
    verify: async (t) => {
      const r = await json("https://api.figma.com/v1/me", {
        "x-figma-token": t,
      });
      return r.status === 200
        ? { ok: true, who: r.body.email ?? r.body.handle }
        : { ok: false, detail: `HTTP ${r.status}` };
    },
  },
  {
    id: "context7",
    title: "Context7",
    vars: ["CONTEXT7_API_KEY"],
    login: {
      url: "https://context7.com/dashboard",
      hint: "API Keys → Create (starts with ctx7sk-)",
    },
    verify: async (t) => {
      const r = await json("https://context7.com/api/v2/libs/search?libraryName=bun&query=bun", {
        authorization: `Bearer ${t}`,
      });
      return r.status === 200
        ? { ok: true, who: "key accepted" }
        : {
            ok: false,
            detail: `HTTP ${r.status} ${r.body.error ?? ""}`.trim(),
          };
    },
  },
];
