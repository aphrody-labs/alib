// Cloudflare API with the account token (env, or the Windows user environment under WSL).
import { required, secret } from "../env.ts";

const cloudflareToken = () => required("CLOUDFLARE_API_TOKEN");
/** The account: CLOUDFLARE_ACCOUNT_ID (env or Windows environment), else the only account the token sees. */
export async function account(): Promise<string> {
  return (await secret("CLOUDFLARE_ACCOUNT_ID")) ?? (await request<{ id: string }[]>("GET", "/accounts"))[0]!.id;
}

/** Call the Cloudflare v4 API (path like `/accounts/${await account()}/workers/scripts`); returns `result`, throws on errors. */
export async function request<T = any>(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: {
      authorization: `Bearer ${await cloudflareToken()}`,
      ...(body !== undefined && { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = (await res.json()) as {
    success: boolean;
    errors: { message: string }[];
    result: T;
  };
  if (!j.success) throw new Error(`${method} ${path}: ${j.errors.map((e) => e.message).join("; ")}`);
  return j.result;
}

/** GraphQL Analytics API. */
export async function graphql<T = any>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: {
      authorization: `Bearer ${await cloudflareToken()}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });
  const j = (await res.json()) as { data: T; errors?: { message: string }[] };
  if (j.errors?.length) throw new Error(j.errors.map((e) => e.message).join("; "));
  return j.data;
}
