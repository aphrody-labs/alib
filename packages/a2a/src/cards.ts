// Agent cards derived from agentkit's subagent templates (packages/plugin/static/agents/*.md frontmatter), plus any
// extra agents registered at runtime (workflow workstreams). Nothing is described twice.
import { Glob } from "bun";
import { join } from "node:path";
import { PROTOCOL_VERSION, WORKER_EXTENSION, type AgentCard } from "./types.ts";

// Team model after github/squad: each agent has a role and the work it owns (squad's charter "What I Own" + routing
// table, here frontmatter `role:` and `owns:`). Work sent to the `team` address is routed to the owner.
export type AgentSpec = {
  name: string;
  description: string;
  tools?: string[];
  role?: string;
  owns?: string[];
};
export const TEAM = "team";

const TEMPLATES = join(import.meta.dir, "../../plugin/static/agents");

export async function templates(dir = TEMPLATES): Promise<AgentSpec[]> {
  const out: AgentSpec[] = [];
  for await (const f of new Glob("*.md").scan(dir)) {
    const src = await Bun.file(join(dir, f)).text();
    const end = src.indexOf("\n---", 4);
    if (!src.startsWith("---\n") || end < 0) continue;
    const meta = Bun.YAML.parse(src.slice(4, end)) as {
      name?: string;
      description?: string;
      tools?: string;
      role?: string;
      owns?: string | string[];
    };
    const list = (v?: string | string[]) => (typeof v === "string" ? v.split(/,\s*/) : v);
    if (meta.name && meta.description)
      out.push({
        name: meta.name,
        description: meta.description,
        tools: list(meta.tools),
        role: meta.role,
        owns: list(meta.owns),
      });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

const words = (t: string) => new Set(t.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);

/** The agent that owns a piece of work (squad routing): an `owns` term in the text scores 3, a description word 1; ties go to the first. */
export function route(specs: Iterable<AgentSpec>, text: string): AgentSpec | undefined {
  const w = words(text);
  const lower = text.toLowerCase();
  let best: AgentSpec | undefined,
    top = 0;
  for (const a of specs) {
    const score =
      (a.owns ?? []).filter((o) => lower.includes(o.toLowerCase())).length * 3 +
      [...words(a.description)].filter((x) => w.has(x)).length;
    if (score > top) [best, top] = [a, score];
  }
  return best;
}

export function card(spec: AgentSpec, base: string): AgentCard {
  return {
    name: spec.name,
    description: spec.description,
    version: "1.0.0",
    supportedInterfaces: [
      {
        url: `${base}/agents/${spec.name}`,
        protocolBinding: "JSONRPC",
        protocolVersion: PROTOCOL_VERSION,
      },
    ],
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extensions: [
        {
          uri: WORKER_EXTENSION,
          description: "Workers pull and progress tasks: agentkit/Claim, agentkit/UpdateStatus, agentkit/AddArtifact",
          required: false,
        },
      ],
    },
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["text/plain", "text/markdown", "application/json"],
    skills: [
      {
        id: spec.name,
        name: spec.role ?? spec.name,
        description: spec.description,
        tags: ["agentkit", ...(spec.owns ?? []), ...(spec.tools ?? []).slice(0, 8)],
      },
    ],
    provider: { organization: "Aphrody", url: "https://aphrody.com" },
  };
}
