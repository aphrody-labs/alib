---
name: migrate
description: Migrate the current Node.js project to Bun canary and verify the build and tests pass.
argument-hint: "[path]"
disable-model-invocation: true
---

Delegate to the `bun:migrator` agent (Agent tool, subagent_type `bun:migrator`) for the project at `${ARGUMENTS:-.}`. Pass along any repo-specific constraints visible in CLAUDE.md. When it returns, relay its change table and verification results verbatim, then run `bun test` once more yourself to confirm.
