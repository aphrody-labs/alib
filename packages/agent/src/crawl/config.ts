// crawl settings (config namespace "crawl"): AGENTKIT_CRAWL_*, and the older CRAWL_DIR, REDIS_URL, CRAWL_CACHE_TTL,
// AGENT_BROWSER variables.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { config, home } from "@aphrody/core";

export const settings = () =>
  config(
    "crawl",
    {
      /** crawl.db (SQLite WAL) and assets/; the build volume when there is one. */
      dir: Bun.env.APHRODY_CRAWL_DIR ?? join(home(), ".cache/crawl"),
      /** HTTP response cache (Redis/Valkey); none when unset. */
      redisUrl: undefined as string | undefined,
      cacheTtl: 86_400,
      agentBrowser: undefined as string | undefined,
      userAgent: "agentkit-crawl/2.0 (+https://github.com/aphrody-dev/agentkit)",
    },
    { dir: "CRAWL_DIR", redisUrl: "REDIS_URL", cacheTtl: "CRAWL_CACHE_TTL", agentBrowser: "AGENT_BROWSER" },
  );
