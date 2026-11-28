#!/usr/bin/env bun
// gitingest-compatible CLI (gitingest 0.3.1 `__main__.py`).

import { parseArgs } from "node:util";
import { run } from "../../core/src/index.ts";
import { MAX_FILE_SIZE } from "./digest.ts";
import { formatDigest, ingest } from "./index.ts";

const USAGE = "Usage: gitingest [OPTIONS] [SOURCE]";
const HELP = `${USAGE}

  Analyze a directory or repository and create a text dump of its contents.

Options:
  -s, --max-size INTEGER         Maximum file size to process in bytes
                                 [default: ${MAX_FILE_SIZE}]
  -e, --exclude-pattern TEXT     Shell-style patterns to exclude.
  -i, --include-pattern TEXT     Shell-style patterns to include.
  -b, --branch TEXT              Branch to clone and ingest
  --include-gitignored           Include files matched by .gitignore and
                                 .gitingestignore
  --include-submodules           Include repository's submodules in the
                                 analysis
  -t, --token TEXT               GitHub personal access token (PAT) for
                                 accessing private repositories. If omitted,
                                 the CLI will look for the GITHUB_TOKEN
                                 environment variable, then \`gh auth token\`.
  -o, --output TEXT              Output file path (default: digest.txt in
                                 current directory). Use '-' for stdout.
  --help                         Show this message and exit.
`;

const err = (s: string) => process.stderr.write(s + "\n");

function usageError(msg: string): number {
  err(`${USAGE}\nTry 'gitingest --help' for help.\n\nError: ${msg}`);
  return 2;
}

export async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        "max-size": { type: "string", short: "s" },
        "exclude-pattern": { type: "string", short: "e", multiple: true },
        "include-pattern": { type: "string", short: "i", multiple: true },
        branch: { type: "string", short: "b" },
        "include-gitignored": { type: "boolean" },
        "include-submodules": { type: "boolean" },
        token: { type: "string", short: "t" },
        output: { type: "string", short: "o" },
        help: { type: "boolean" },
      },
    });
  } catch (e) {
    return usageError((e as Error).message);
  }
  const { values: v, positionals } = parsed;
  if (v.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (positionals.length > 1) return usageError(`Got unexpected extra argument (${positionals[1]})`);

  let maxSize = MAX_FILE_SIZE;
  if (v["max-size"] !== undefined) {
    if (!/^\s*[+-]?\d+\s*$/.test(v["max-size"]))
      return usageError(`Invalid value for '--max-size' / '-s': '${v["max-size"]}' is not a valid integer.`);
    maxSize = Number(v["max-size"]);
  }

  const output = v.output ?? "digest.txt";
  err(
    output === "-"
      ? "Analyzing source, preparing output for stdout..."
      : `Analyzing source, output will be written to '${output}'...`,
  );

  let summary: string;
  try {
    const digest = await ingest(positionals[0] ?? ".", {
      maxFileSize: maxSize,
      includePatterns: v["include-pattern"],
      excludePatterns: v["exclude-pattern"],
      branch: v.branch,
      includeGitignored: v["include-gitignored"],
      includeSubmodules: v["include-submodules"],
      token: v.token,
    });
    summary = digest.summary;
    const data = formatDigest(digest);
    if (output === "-") await Bun.write(Bun.stdout, data);
    else await Bun.write(output, data);
  } catch (e) {
    err(`Error: ${(e as Error).message}`);
    err("Aborted!");
    return 1;
  }

  if (output === "-") {
    err(`\n--- Summary ---\n${summary}\n--- End Summary ---\nAnalysis complete! Output sent to stdout.`);
  } else {
    process.stdout.write(`Analysis complete! Output written to: ${output}\n\nSummary:\n${summary}\n`);
  }
  return 0;
}

if (import.meta.main) await run(main);
