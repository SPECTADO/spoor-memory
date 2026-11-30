---
spoor_id: 8c19dcd6-4726-4e94-9ae5-34b36f55e7e3
adr: 63
title: SessionStart asks for `spoor init` when committed settings are from an older init; the hook never runs init itself
status: proposed
date: 2026-11-30
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m120]
tags: [cli, hooks, upgrade]
anchors: [packages/cli/src/cmd/session.ts, docs/design/cli-and-hooks.md]
---
# SessionStart asks for `spoor init` when committed settings are from an older init; the hook never runs init itself

## Context
With the CLI and server on the same release, repos whose committed `.claude/settings.json` and `.mcp.json` came from an older `spoor init` never received newer hooks, and nothing warned about it. One repo was still pinned to `npx spoor-memory@0.7.1` and lacked the 0.9 report hooks. Committed files are shared across teammates' checkouts, and Claude Code reads hooks only at session start.

## Decision
We will have the SessionStart hook, once the digest loads and the CLI version equals the server release version, render the settings and MCP blocks as `spoor init` would and compare them in memory with the committed files, ignoring key order. If they differ, the hook prints one line asking the user to run `spoor init`, and it does so every session until the files match. Missing or invalid files are skipped.

## Consequences
- Stale committed settings become visible at every session start without rewriting any files.
- Trade-off: the hook must reproduce init's rendering logic, so it can drift from `spoor init` if either changes.
- Trade-off: the reminder repeats each session until the user runs init, which may be noisy for teams that defer upgrades.
- It follows the same "ask the user" pattern as the AGENTS.md and CLI-version lines (ADR-0015, ADR-0016).

## Alternatives considered
- Store a "last init version" marker. This misses hand edits and needs new persistent state.
- Run `spoor init` automatically from the hook. This rewrites committed files on every teammate's checkout without their consent, and because hooks are read only at session start, it would not help the current session anyway.
