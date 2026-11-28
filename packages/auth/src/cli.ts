#!/usr/bin/env bun
// agentkit auth status            every credential: source, verified identity (values never printed)
// agentkit auth login [id…|all]   one pass over what is missing or rejected: CLI OAuth, or open the key page and paste
// agentkit auth set <VAR>         store a value read from stdin (no echo)
import { $ } from "bun";
import { PROVIDERS, status, store } from "./index.ts";

const [cmd = "status", ...args] = Bun.argv.slice(2);

async function readHidden(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  if (process.stdin.isTTY) await $`stty -echo`.nothrow();
  try {
    for await (const line of console) return line.trim();
    return "";
  } finally {
    if (process.stdin.isTTY) await $`stty echo`.nothrow();
    process.stdout.write("\n");
  }
}

const open = (url: string) => $`${Bun.env.WSL_DISTRO_NAME ? "wslview" : "xdg-open"} ${url}`.quiet().nothrow();

switch (cmd) {
  case "status":
    console.log(
      Bun.inspect.table(
        (await status()).map((s) => ({
          provider: s.title,
          ok: s.ok ? "✔" : "✘",
          source: s.source ?? "",
          var: s.name ?? "",
          identity: s.who ?? "",
          detail: s.detail ?? "",
        })),
      ),
    );
    break;
  case "login": {
    const wanted = args.length && args[0] !== "all" ? PROVIDERS.filter((p) => args.includes(p.id)) : PROVIDERS;
    const before = await status();
    for (const p of wanted) {
      if (before.find((s) => s.id === p.id)?.ok) continue;
      console.log(`\n${p.title}:`);
      let token: string | undefined;
      if ("cli" in p.login) {
        await $`${p.login.cli}`.nothrow();
        token = await p.login.token();
      } else {
        console.log(`  ${p.login.hint}\n  ${p.login.url}`);
        await open(p.login.url);
        token = await readHidden(`  paste ${p.vars[0]}: `);
      }
      if (!token) {
        console.log("  skipped");
        continue;
      }
      const id = await p.verify(token);
      if (!id.ok) {
        console.log(`  rejected: ${id.detail}`);
        continue;
      }
      console.log(`  ✔ ${id.who ?? ""} → stored in ${await store(p.vars[0]!, token)} as ${p.vars[0]}`);
    }
    console.log(
      Bun.inspect.table(
        (await status()).map((s) => ({
          provider: s.title,
          ok: s.ok ? "✔" : "✘",
          source: s.source ?? "",
          identity: s.who ?? s.detail ?? "",
        })),
      ),
    );
    break;
  }
  case "set": {
    const name = args[0];
    if (!name) throw new Error("usage: agentkit auth set <VAR> (value on stdin)");
    const value = process.stdin.isTTY ? await readHidden(`${name}: `) : (await Bun.stdin.text()).trim();
    console.log(`${name} → ${await store(name, value)}`);
    break;
  }
  default:
    console.error("usage: agentkit auth status | login [id…|all] | set <VAR>");
    process.exitCode = 2;
}
