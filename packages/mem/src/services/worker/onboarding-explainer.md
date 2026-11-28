# How claude-mem works

## What it does

While you work, an observer (a second agent) watches what your agent reads, edits and runs, and writes short notes about what mattered. Those notes are called observations. When a session ends, the observer writes a summary. When the next session starts, your agent gets a compact index of the observations that matter for this project and fetches full details only when it needs them.

So the next session starts where the last one left off: no re-explaining the codebase, no re-discovering decisions.

## When it kicks in

Memory injection starts on your second session in a project.

The first session seeds memory as you work. To front-load a whole repo in one pass instead, run `/learn-codebase` (~5 minutes on a typical repo, optional).

## Where data lives

Your memory lives in ~/.claude-mem on this machine: the SQLite database, vector index, logs and settings.

What leaves the machine:

- What the observer reads goes to the model you chose to run it: your Claude plan unless you picked another provider (OpenRouter or an OpenAI-compatible endpoint).
- agentkit's claude-mem has no installer, cloud sync or telemetry.
