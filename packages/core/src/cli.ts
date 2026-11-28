// The one CLI dispatcher: `<prog> [flags] <command> [args…]` → the command's `run(args)`, help derived from the
// commands, exit code from what `run` returns (a number, or 0).
export type Command = {
  summary: string | (() => string);
  run: (argv: string[]) => unknown;
  /** The command prints its own help for `--help` (else `help <command>` prints the summary). */
  help?: boolean;
};
export type Commands = Record<string, Command>;
export type DispatchOptions = {
  /** Runs with the whole argv when no command is named (e.g. `crawl [flags] <seed…>`). */
  fallback?: Command & { usage: string };
  write?: (s: string) => void;
};

const HELP = new Set(["help", "--help", "-h"]);
const text = (s: Command["summary"]) => (typeof s === "function" ? s() : s);
const code = (r: unknown) => (typeof r === "number" ? r : 0);

export function usage(prog: string, commands: Commands, o: DispatchOptions = {}): string {
  const names = Object.keys(commands);
  const w = Math.max(...names.map((n) => n.length), o.fallback ? o.fallback.usage.length : 0);
  return [
    `usage: ${prog} <command> [args…]`,
    "",
    ...(o.fallback ? [`  ${o.fallback.usage.padEnd(w)}  ${text(o.fallback.summary)}`] : []),
    ...names.map((n) => `  ${n.padEnd(w)}  ${text(commands[n]!.summary)}`),
    "",
    `${prog} help <command> shows a command's help.`,
  ].join("\n");
}

export async function dispatch(
  prog: string,
  commands: Commands,
  argv: string[],
  o: DispatchOptions = {},
): Promise<number> {
  const write = o.write ?? ((s: string) => process.stdout.write(`${s}\n`));
  const has = (name: string | undefined) => name !== undefined && Object.hasOwn(commands, name);
  const [cmd, ...rest] = argv;
  if (cmd === "help" && has(rest[0])) {
    const c = commands[rest[0]!]!;
    if (c.help) return code(await c.run(["--help"]));
    write(`${prog} ${rest[0]} ${text(c.summary)}`);
    return 0;
  }
  if (cmd === undefined || HELP.has(cmd)) {
    if (cmd === undefined && o.fallback) return code(await o.fallback.run([]));
    write(usage(prog, commands, o));
    return cmd === undefined ? 2 : 0;
  }
  if (has(cmd)) return code(await commands[cmd]!.run(rest));
  // flags before the command (`crawl --limit 5 stats`): the first word naming a command picks it
  const i = cmd.startsWith("-") ? argv.findIndex(has) : -1;
  if (i > 0) return code(await commands[argv[i]!]!.run([...argv.slice(0, i), ...argv.slice(i + 1)]));
  if (o.fallback) return code(await o.fallback.run(argv));
  process.stderr.write(`${prog}: unknown command '${cmd}'\n${usage(prog, commands, o)}\n`);
  return 2;
}

/** Entry point of a CLI module: `if (import.meta.main) await run(main)`. Sets the exit code, never exits early. */
export async function run(main: (argv: string[]) => unknown, argv = Bun.argv.slice(2)) {
  try {
    const r = await main(argv);
    if (typeof r === "number") process.exitCode = r;
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  }
}
