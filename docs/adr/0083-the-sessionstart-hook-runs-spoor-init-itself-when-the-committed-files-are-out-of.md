---
spoor_id: 7c624887-bb51-4e26-8da0-253e76d1d025
adr: 83
title: The SessionStart hook runs `spoor init` itself when the committed files are out of date (0.11.1); it asks only where it cannot
status: proposed
date: 2026-12-05
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m157]
tags: [cli, hooks, upgrade]
anchors: [packages/cli/src/cmd/setup.ts, packages/cli/src/cmd/session.ts, docs/design/cli-and-hooks.md]
---
# The SessionStart hook runs `spoor init` itself when the committed files are out of date (0.11.1); it asks only where it cannot

## Context
After each CLI update, every repository needed a manual init run to pick up new hooks, the pinned npx fallback, and the AGENTS.md block. The hook only printed a line asking for init, every session, and people did not run it. ADR-0063 kept the hook from running init. This decision reverses that part and keeps the detection.

## Decision
We will have the SessionStart hook write what `init` would write when the digest loads, the CLI version equals the server release, and an existing check finds a file out of date. It uses the same planner as the command (`planInit` in `packages/cli/src/cmd/setup.ts`) and the version and memory mode from the digest, so it makes no extra request. If it cannot run or changes nothing, the existing lines asking for init remain as the fallback.

## Consequences
- Trade-off: committed files change in a checkout without the user running a command, in every teammate's checkout and worktree until someone commits them. The output is deterministic, so the changes are identical.
- The hook asks nothing and is skipped in CI and when `SPOOR_AUTO_INIT=0` is set. Teammates on older CLIs would otherwise see an error from a new config key.
- Requiring an exact CLI and server release match stops teammates on different CLI versions from rewriting the files back and forth.
- Trade-off: new hooks take effect only in the next session, because Claude Code reads the hook block at session start.

## Alternatives considered
- Running init from every human command. Rejected because nobody runs those commands routinely.
- A postinstall script in the npm package. Rejected because there is no project directory there, and install scripts are off by policy.
- A "last init version" marker. Rejected for the same reasons as ADR-0063.
