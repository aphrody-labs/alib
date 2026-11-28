// GitHub GraphQL client: rate-limit waits, exponential backoff, smaller pages after server-side timeouts.
import { $ } from "bun";
import { logger } from "@aphrody/core";

export const log = logger("bun:news", { time: true }).info;

let token: Promise<string> | undefined;
const auth = () =>
  (token ??= Bun.env.GITHUB_TOKEN
    ? Promise.resolve(Bun.env.GITHUB_TOKEN)
    : $`gh auth token`
        .quiet()
        .text()
        .then((t) => t.trim()));

const TRANSIENT = /timeout|something went wrong|RESOURCE_LIMITS/i;

export async function gql<T = any>(query: string, variables: Record<string, unknown>, attempt = 0): Promise<T> {
  const retry = async (why: string): Promise<T> => {
    if (attempt >= 8) throw new Error(why);
    const ms = Math.min(2 ** attempt * 1000, 120_000) + Math.random() * 1000;
    const n =
      typeof variables.n === "number" && variables.n > 10 ? Math.max(10, Math.floor(variables.n / 2)) : variables.n;
    log(`retry ${attempt + 1} in ${Math.round(ms)}ms: ${why}`);
    await Bun.sleep(ms);
    return gql(query, { ...variables, n }, attempt + 1);
  };
  let res: Response;
  try {
    res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      signal: AbortSignal.timeout(60_000),
      headers: {
        authorization: `bearer ${await auth()}`,
        "content-type": "application/json",
        "user-agent": "bun-news",
      },
      body: JSON.stringify({ query, variables }),
    });
  } catch (e) {
    return retry((e as Error).message);
  }
  const reset = Number(res.headers.get("x-ratelimit-reset") ?? 0) * 1000;
  const left = Number(res.headers.get("x-ratelimit-remaining") ?? 1);
  if (res.status === 403 || res.status === 429 || left === 0) {
    const wait = Math.max(Number(res.headers.get("retry-after") ?? 0) * 1000, reset - Date.now(), 60_000);
    log(`rate limited, sleeping ${Math.round(wait / 1000)}s`);
    await Bun.sleep(wait + 1000);
    return gql(query, variables, attempt);
  }
  if (res.status >= 500) return retry(`HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as {
    data: T;
    errors?: { message: string }[];
  } | null;
  if (!body) return retry(`HTTP ${res.status} empty body`);
  if (body.errors?.length) {
    if (body.errors.some((e) => TRANSIENT.test(e.message))) return retry(body.errors[0]!.message);
    throw new Error(JSON.stringify(body.errors));
  }
  if (left < 100) {
    log(`rate budget low (${left}), pausing until reset`);
    await Bun.sleep(Math.max(reset - Date.now(), 0) + 1000);
  }
  return body.data;
}
