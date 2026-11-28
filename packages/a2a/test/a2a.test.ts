import { afterAll, expect, test } from "bun:test";
import { Agent } from "../src/client.ts";
import { serve } from "../src/server.ts";
import { STATES, state } from "../src/types.ts";

const { server, store } = await serve({
  port: 0,
  db: ":memory:",
  agents: [
    { name: "builder", description: "Builds things" },
    { name: "reviewer", description: "Reviews diffs" },
  ],
});
afterAll(() => server.stop(true));
const url = `http://127.0.0.1:${server.port}`;
const builder = new Agent("builder", url);

test("cards: directory and per agent, with the worker extension", async () => {
  const dir = (await (await fetch(`${url}/.well-known/agent-card.json`)).json()) as any;
  expect(dir.agents.map((a: any) => a.name)).toEqual(["builder", "reviewer"]);
  const c = (await (await fetch(`${url}/agents/reviewer/.well-known/agent-card.json`)).json()) as any;
  expect(c).toMatchObject({
    name: "reviewer",
    capabilities: { streaming: true },
    supportedInterfaces: [{ protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  });
  expect(c.supportedInterfaces[0].url).toBe(`${url}/agents/reviewer`);
  expect(c.capabilities.extensions[0].uri).toContain("agentkit/a2a/worker");
});

test("task lifecycle: send → claim → working → artifact → input-required → reply → completed", async () => {
  const t = await builder.send("implement bun fmt", {
    metadata: { workstream: "bun-boa" },
  });
  expect(t.status.state).toBe("TASK_STATE_SUBMITTED");
  expect(t.metadata).toMatchObject({ agent: "builder", workstream: "bun-boa" });

  const claimed = await builder.claim("worker-1");
  expect(claimed).toMatchObject({
    id: t.id,
    status: { state: "TASK_STATE_WORKING" },
    metadata: { claimedBy: "worker-1" },
  });
  expect(await builder.claim("worker-2")).toBeNull();

  await builder.artifact(t.id, {
    artifactId: "diff",
    name: "diff",
    parts: [{ text: "a" }],
  });
  await builder.artifact(t.id, { artifactId: "diff", parts: [{ text: "b" }] }, true);
  await builder.update(t.id, "input-required", "which formatter config?");
  expect((await builder.get(t.id)).status.state).toBe("TASK_STATE_INPUT_REQUIRED");

  await builder.send("use bunfig.toml", { taskId: t.id });
  const again = await builder.claim("worker-1");
  expect(again?.id).toBe(t.id);
  const done = await builder.update(t.id, "TASK_STATE_COMPLETED", "done: abc123");
  expect(done.status.state).toBe("TASK_STATE_COMPLETED");
  expect(done.artifacts).toEqual([{ artifactId: "diff", name: "diff", parts: [{ text: "a" }, { text: "b" }] }]);
  expect(done.history.map((m) => m.role)).toEqual(["ROLE_USER", "ROLE_AGENT", "ROLE_USER", "ROLE_AGENT"]);

  await expect(builder.update(t.id, "working")).rejects.toMatchObject({
    code: -32002,
  });
  await expect(builder.cancel(t.id)).rejects.toMatchObject({ code: -32002 });
});

test("SubscribeToTask: replays history then streams live events until terminal", async () => {
  const t = await builder.send("stream me");
  await builder.claim("w");
  const seen: string[] = [];
  const done = (async () => {
    for await (const { event } of builder.subscribe(t.id)) seen.push(Object.keys(event)[0]!);
  })();
  await Bun.sleep(30);
  await builder.artifact(t.id, { parts: [{ text: "x" }] });
  await builder.update(t.id, "completed");
  await done;
  expect(seen).toEqual(["task", "statusUpdate", "artifactUpdate", "statusUpdate"]);
  const final = await builder.wait(t.id);
  expect(final.status.state).toBe("TASK_STATE_COMPLETED");
});

test("v0.3 method names and states are accepted; errors are JSON-RPC errors", async () => {
  const r = (await (
    await fetch(`${url}/agents/reviewer`, {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "message/send",
        params: { message: { role: "user", parts: [{ text: "review" }] } },
      }),
    })
  ).json()) as any;
  expect(r.result.task.metadata.agent).toBe("reviewer");
  const got = (await (
    await fetch(`${url}/agents/reviewer`, {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 8,
        method: "tasks/get",
        params: { id: r.result.task.id },
      }),
    })
  ).json()) as any;
  expect(got.result.id).toBe(r.result.task.id);
  expect(state("input-required")).toBe("TASK_STATE_INPUT_REQUIRED");
  expect(STATES).toContain(state("working"));
  await expect(new Agent("reviewer", url).get("nope")).rejects.toMatchObject({
    code: -32001,
  });
  await expect(new Agent("ghost", url).list()).rejects.toMatchObject({
    code: -32001,
  });
  await expect(builder.rpc("Nope")).rejects.toMatchObject({ code: -32601 });
});

test("RegisterAgent adds a workstream agent at runtime; ListTasks filters by context and state", async () => {
  await new Agent("bun-boa", url).register("Bun without JSC: fmt, lint, run", ["Bash"]);
  const c = (await (await fetch(`${url}/agents/bun-boa/.well-known/agent-card.json`)).json()) as any;
  expect(c.name).toBe("bun-boa");
  const ws = new Agent("bun-boa", url);
  const a = await ws.send("fmt", { contextId: "ctx-1" });
  await ws.send("lint", { contextId: "ctx-1" });
  await ws.send("other", { contextId: "ctx-2" });
  expect((await ws.list({ contextId: "ctx-1" })).length).toBe(2);
  await ws.cancel(a.id);
  expect((await ws.list({ status: "TASK_STATE_CANCELED" })).map((t) => t.id)).toEqual([a.id]);
  expect(store.list({ agent: "bun-boa" }).length).toBe(3);
});

test("streams end at interrupted states; wait() returns on auth-required; v0.3 callers get final", async () => {
  const t = await builder.send("needs a token");
  await builder.claim("w");
  const waiting = builder.wait(t.id, 5000);
  await Bun.sleep(50);
  await builder.update(t.id, "auth-required", "log in");
  expect((await waiting).status.state).toBe("TASK_STATE_AUTH_REQUIRED");

  // Replay through an earlier interrupted state does not end the stream; the current one does.
  const seen: string[] = [];
  for await (const { event } of builder.subscribe(t.id))
    if ("statusUpdate" in event) seen.push(event.statusUpdate.status.state);
  expect(seen.at(-1)).toBe("TASK_STATE_AUTH_REQUIRED");

  const res = await fetch(`${url}/agents/builder`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tasks/resubscribe",
      params: { id: t.id },
    }),
  });
  const frames = (await res.text())
    .split("\n\n")
    .filter(Boolean)
    .map((f) => JSON.parse(/^data: (.*)$/m.exec(f)![1]!).result);
  const finals = frames.filter((r) => r.statusUpdate).map((r) => r.statusUpdate.final);
  expect(finals.at(-1)).toBe(true);
  expect(finals.slice(0, -1).every((f) => f === false)).toBe(true);
});

test("textOf names files by filename, url, then media type", async () => {
  const { textOf } = await import("../src/types.ts");
  expect(
    textOf([{ raw: "AA==", mediaType: "image/png" }, { raw: "AA==", filename: "a.png" }, { url: "https://x/y" }]),
  ).toBe("[file image/png]\n[file a.png]\n[file https://x/y]");
});

test("team: squad-style routing sends work to the agent that owns it", async () => {
  const { route, templates } = await import("../src/cards.ts");
  const specs = await templates();
  expect(specs.find((a) => a.name === "reviewer")).toMatchObject({
    role: "Reviewer",
    owns: expect.arrayContaining(["diff"]),
  });
  expect(route(specs, "review this diff")?.name).toBe("reviewer");
  expect(route(specs, "implement the bug fix and commit")?.name).toBe("builder");
  expect(route(specs, "zzz")).toBeUndefined();
  const t = await new Agent("team", url).send("Reviews diffs please");
  expect(t.metadata.agent).toBe("reviewer");
});
