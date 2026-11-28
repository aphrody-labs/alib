#!/usr/bin/env bun
// agentkit a2a: the A2A server, a client for its agents (team routes to the agent that owns the work), and the
// agentkit/* worker extension.
import { parseArgs } from "node:util";
import { dispatch, logger, run, type Commands } from "../../core/src/index.ts";
import { agent, DEFAULT_URL } from "./client.ts";
import { serve } from "./server.ts";
import { textOf } from "./types.ts";

const log = logger("a2a");

export const commands: Commands = {
  serve: {
    summary: "[--port N]: run the A2A server (agents = the plugin's subagents + registered ones)",
    async run(argv) {
      const { values } = parseArgs({ args: argv, options: { port: { type: "string" } } });
      const { server, agents } = await serve({ port: values.port ? Number(values.port) : undefined });
      log.info(`agentkit A2A on ${server.url} — agents: ${[...agents.keys()].join(", ")}`);
    },
  },
  send: {
    summary: "<agent|team> <text…>: create a task",
    async run([name, ...text]) {
      console.log((await agent(name!).send(text.join(" "))).id);
    },
  },
  tasks: {
    summary: "[agent]: list an agent's tasks (default builder)",
    async run([name]) {
      for (const t of await agent(name ?? "builder").list())
        console.log(
          `${t.id}  ${t.status.state.replace("TASK_STATE_", "").padEnd(14)} ${t.metadata.agent}  ${textOf(t.history[0]?.parts).slice(0, 80)}`,
        );
    },
  },
  get: {
    summary: "<agent> <taskId>: one task as JSON",
    async run([name, id]) {
      console.log(JSON.stringify(await agent(name!).get(id!), null, 2));
    },
  },
  watch: {
    summary: "<agent> <taskId>: stream a task's events",
    async run([name, id]) {
      for await (const { seq, event } of agent(name!).subscribe(id!)) console.log(seq, JSON.stringify(event));
    },
  },
  register: {
    summary: "<agent> <description…>: add a worker agent",
    async run([name, ...description]) {
      await agent(name!).register(description.join(" ") || name!);
      console.log(name);
    },
  },
  claim: {
    summary: "<agent> [worker]: take the oldest submitted task",
    async run([name, worker]) {
      const t = await agent(name!).claim(worker ?? `pid-${process.pid}`);
      console.log(t ? t.id : "");
    },
  },
  update: {
    summary: "<agent> <id> <state> [text…]: move a task to a new state",
    async run([name, id, state, ...text]) {
      console.log((await agent(name!).update(id!, state!, text.join(" ") || undefined)).status.state);
    },
  },
  artifact: {
    summary: "<agent> <id> <artifactId> [text… | stdin]: attach an artifact",
    async run([name, id, artifactId, ...body]) {
      const t = await agent(name!).artifact(id!, {
        artifactId: artifactId!,
        name: artifactId!,
        parts: [{ text: body.join(" ") || (await Bun.stdin.text()) }],
      });
      console.log(t.artifacts.length);
    },
  },
  board: {
    summary: "every agent's open and recent tasks",
    async run() {
      const card = (await (await fetch(`${DEFAULT_URL}/.well-known/agent-card.json`)).json()) as {
        agents: { name: string }[];
      };
      for (const a of card.agents)
        for (const t of await agent(a.name).list({ pageSize: 20 }))
          console.log(
            `${a.name.padEnd(12)} ${t.status.state.replace("TASK_STATE_", "").padEnd(14)} ${textOf(
              t.status.message?.parts ?? t.history[0]?.parts,
            )
              .replaceAll("\n", " ")
              .slice(0, 100)}`,
          );
    },
  },
};

export const main = (argv: string[]) => dispatch("agentkit a2a", commands, argv);

if (import.meta.main) await run(main);
