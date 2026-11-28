import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "auth-"));
process.env.AGENTKIT_ENV_FILE = join(dir, ".env");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const { dotenv, parseDotenv } = await import("../src/stores.ts");
const { PROVIDERS, secret } = await import("../src/index.ts");

test("dotenv: parse quotes, comments, export", () => {
  expect(parseDotenv(`# c\nA=1\nexport B="two words"\nC='x#y'\nD=v # trailing\n  E = spaced \nbad line`)).toEqual({
    A: "1",
    B: "two words",
    C: "x#y",
    D: "v",
    E: "spaced",
  });
});

test("dotenv store: set replaces, mode 600, read back", async () => {
  await dotenv.set!("AGENTKIT_TEST_KEY", "first");
  await dotenv.set!("OTHER", "o");
  await dotenv.set!("AGENTKIT_TEST_KEY", 'se"cond');
  expect(await dotenv.get("AGENTKIT_TEST_KEY")).toBe('se"cond');
  expect(await dotenv.get("OTHER")).toBe("o");
  expect(statSync(process.env.AGENTKIT_ENV_FILE!).mode & 0o777).toBe(0o600);
  expect((await Bun.file(process.env.AGENTKIT_ENV_FILE!).text()).match(/AGENTKIT_TEST_KEY/g)).toHaveLength(1);
});

test("secret: env first, then the dotenv file; first matching name wins", async () => {
  process.env.AGENTKIT_TEST_ENV = "from-env";
  expect(await secret("AGENTKIT_TEST_ENV", "AGENTKIT_TEST_KEY")).toBe("from-env");
  expect(await secret("AGENTKIT_MISSING_1", "AGENTKIT_TEST_KEY")).toBe('se"cond');
  expect(await secret("AGENTKIT_MISSING_2")).toBeUndefined();
});

test("providers: unique ids, every one has vars, login and verify", () => {
  expect(new Set(PROVIDERS.map((p) => p.id)).size).toBe(PROVIDERS.length);
  for (const p of PROVIDERS) expect(p.vars.length && p.login && typeof p.verify).toBeTruthy();
});
