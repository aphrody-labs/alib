// gitingest in Bun (packages/ingest): a repo URL (GitHub /tree/ and /blob/ too) or local path → prompt-ready digest.
import { type Digest, type IngestOptions, formatDigest, ingest as run } from "@aphrody/ingest";

export type { Digest, IngestOptions };

/** Digest a repo URL or local path: { summary (with token estimate), tree, content }; opts.includePatterns like "docs/*.md". */
export async function ingest(source: string, opts: IngestOptions = {}): Promise<Digest> {
  return run(source, opts);
}

/** The text `gitingest -o -` prints for a source: directory tree, then every file's contents. */
export async function digest(source: string, opts: IngestOptions = {}): Promise<string> {
  return formatDigest(await run(source, opts));
}
