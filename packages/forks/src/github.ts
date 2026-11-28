// GitHub client for the fork job: REST + GraphQL over fetch, with primary (x-ratelimit-*) and secondary
// (retry-after / "secondary rate limit") backoff shared by every worker, and 1 s pacing between mutations.
export type Res<T = any> = { status: number; data: T; headers: Headers };
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export const API = "https://api.github.com";

/** Milliseconds to wait before retrying `status`, or undefined when the response is final. */
export function backoff(
  status: number,
  headers: Headers,
  body: string,
  attempt: number,
  now = Date.now(),
): number | undefined {
  const after = headers.get("retry-after");
  if ((status === 403 || status === 429) && after) return Number(after) * 1000;
  if ((status === 403 || status === 429) && headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(headers.get("x-ratelimit-reset")) * 1000;
    return Math.max(reset - now, 0) + 1000;
  }
  if ((status === 403 || status === 429) && /secondary rate limit|abuse/i.test(body)) return 60_000 * 2 ** attempt;
  if (status === 429 || status === 502 || status === 503 || status === 504) return 2_000 * 2 ** attempt;
  return undefined;
}

type Opts = { fetch?: Fetch; retries?: number; mutationGapMs?: number; log?: (m: string) => void };

export class GitHub {
  private pausedUntil = 0;
  private nextMutation = 0;
  calls = 0;
  private token: string;
  private opts: Opts;
  constructor(token: string, opts: Opts = {}) {
    this.token = token;
    this.opts = opts;
  }

  async request<T = any>(method: string, path: string, body?: unknown, paced = method !== "GET"): Promise<Res<T>> {
    const retries = this.opts.retries ?? 6;
    const doFetch = this.opts.fetch ?? fetch;
    for (let attempt = 0; ; attempt++) {
      const wait = this.pausedUntil - Date.now();
      if (wait > 0) await Bun.sleep(wait);
      if (paced) {
        const gap = this.opts.mutationGapMs ?? 1000;
        const at = Math.max(Date.now(), this.nextMutation);
        this.nextMutation = at + gap;
        if (at > Date.now()) await Bun.sleep(at - Date.now());
      }
      this.calls++;
      const res = await doFetch(path.startsWith("http") ? path : API + path, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "agentkit-forks",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data: any = text;
      try {
        data = text ? JSON.parse(text) : undefined;
      } catch {}
      // GraphQL reports its own limit inside a 200.
      const gqlLimited = res.status === 200 && data?.errors?.some((e: any) => e.type === "RATE_LIMITED");
      const delay = gqlLimited
        ? backoff(403, res.headers, "secondary rate limit", attempt)
        : backoff(res.status, res.headers, text, attempt);
      if (delay !== undefined && attempt < retries) {
        this.pausedUntil = Math.max(this.pausedUntil, Date.now() + delay);
        this.opts.log?.(`rate limited (${res.status}) on ${method} ${path}: waiting ${Math.round(delay / 1000)}s`);
        continue;
      }
      return { status: res.status, data, headers: res.headers };
    }
  }

  get<T = any>(path: string) {
    return this.request<T>("GET", path);
  }

  async graphql<T = any>(query: string, variables: Record<string, unknown>): Promise<T> {
    const r = await this.request("POST", "/graphql", { query, variables }, false);
    if (r.status !== 200 || r.data?.errors?.length)
      throw new Error(`graphql ${r.status}: ${JSON.stringify(r.data?.errors ?? r.data)}`);
    return r.data.data;
  }
}

/** Map with at most `n` promises in flight; results keep input order. */
export async function pool<T, R>(items: T[], n: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}
