---
name: goal
description: Start an autonomous coding loop on a goal. Writes .claude/GOAL.md; the goal hook (Stop + SessionStart) keeps Claude working until .claude/DONE exists.
disable-model-invocation: true
argument-hint: <goal description>
---

Project root: !`echo "${CLAUDE_PROJECT_DIR:-$PWD}"`

1. Write `<project root>/.claude/GOAL.md` containing the goal: $ARGUMENTS — plus concrete acceptance criteria you derive (build passes, tests pass, feature verified by running it).
2. Delete `.claude/DONE` and `.claude/.loop_iter` under the project root if present.
3. Start working immediately. Never ask questions; decide and proceed. Commit after each verified step.
4. Only when every acceptance criterion is verified, write `.claude/DONE` with a summary. There is no "blocked" exit: an obstacle is the next task (research it, build the missing piece, or route around it).
5. The user can pause the loop with `touch .claude/PAUSE`; `CLAUDE_LOOP_MAX=<n>` caps iterations.
