// HTTP response cache in Redis/Valkey (`Bun.redis`): a re-crawl or a second worker never refetches a fresh page.
// Without REDIS_URL, or when Redis is unreachable, every lookup misses and the crawl goes to the network.
import { RedisClient } from "bun";
import { settings } from "./config.ts";

export type Cached = {
  status: number;
  url: string;
  type: string;
  etag: string | null;
  lastModified: string | null;
  body: string;
};

export interface Cache {
  get(url: string): Promise<Cached | undefined>;
  set(url: string, value: Cached): Promise<void>;
  close(): void;
}

const MAX_BODY = 4 << 20;

export function cache(url = settings().redisUrl, ttlSeconds = settings().cacheTtl): Cache {
  if (!url) return { get: async () => undefined, set: async () => {}, close() {} };
  const redis = new RedisClient(url, {
    connectionTimeout: 2000,
    autoReconnect: true,
    maxRetries: 3,
  });
  let down = false;
  const key = (u: string) => `crawl:v1:${Bun.hash.xxHash3(u).toString(36)}`;
  return {
    async get(u) {
      if (down) return;
      try {
        const raw = await redis.get(key(u));
        if (!raw) return;
        const v = JSON.parse(raw) as Cached;
        return {
          ...v,
          body: new TextDecoder().decode(Bun.zstdDecompressSync(Buffer.from(v.body, "base64"))),
        };
      } catch {
        down = true;
      }
    },
    async set(u, value) {
      if (down || value.body.length > MAX_BODY) return;
      try {
        const k = key(u);
        const body = Buffer.from(Bun.zstdCompressSync(value.body, { level: 6 })).toString("base64");
        await redis.set(k, JSON.stringify({ ...value, body }));
        await redis.expire(k, ttlSeconds);
      } catch {
        down = true;
      }
    },
    close: () => redis.close(),
  };
}
