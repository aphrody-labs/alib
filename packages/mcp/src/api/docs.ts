// Up-to-date library documentation from Context7 (replaces the context7 MCP plugin): resolve a library, then query it.
import { secret } from "../env.ts";

const API = "https://context7.com/api/v2";
const headers = async () => {
  const key = await secret("CONTEXT7_API_KEY");
  return {
    "user-agent": "agentkit-mcp",
    ...(key && { authorization: `Bearer ${key}` }),
  };
};

export type Library = {
  id: string;
  title: string;
  description?: string;
  totalSnippets?: number;
  trustScore?: number;
  versions?: string[];
};

/** Find Context7 library IDs (like "/oven-sh/bun") for a library or framework name. */
export async function resolve(name: string, query = name): Promise<Library[]> {
  const res = await fetch(
    `${API}/libs/search?libraryName=${encodeURIComponent(name)}&query=${encodeURIComponent(query)}`,
    { headers: await headers() },
  );
  if (!res.ok) throw new Error(`context7 search: HTTP ${res.status} ${await res.text()}`);
  const j = (await res.json()) as { results?: Library[] };
  return (j.results ?? []).slice(0, 10);
}

/** Documentation snippets of a library (ID from resolve) that answer a question, as Markdown. */
export async function query(libraryId: string, question: string, tokens = 5000): Promise<string> {
  const res = await fetch(
    `${API}/context?libraryId=${encodeURIComponent(libraryId)}&query=${encodeURIComponent(question)}&tokens=${tokens}`,
    { headers: await headers() },
  );
  if (!res.ok) throw new Error(`context7 docs: HTTP ${res.status} ${await res.text()}`);
  return res.text();
}
