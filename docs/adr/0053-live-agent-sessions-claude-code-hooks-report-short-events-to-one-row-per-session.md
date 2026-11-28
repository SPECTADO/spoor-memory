---
spoor_id: 5345177b-a2c2-4996-b483-1d36a3f0ca53
adr: 53
title: "Live agent sessions: Claude Code hooks report short events to one row per session; liveness by idle timeout; five sessions kept per project"
status: proposed
date: 2026-11-28
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m93]
tags: [live-sessions, hooks]
anchors: [packages/server/src/modules/live/, packages/cli/src/cmd/live.ts, packages/shared/src/live.ts, packages/shared/src/install.ts]
---
# Live agent sessions: Claude Code hooks report short events to one row per session; liveness by idle timeout; five sessions kept per project

## Context
The owner asked for a per-project live view of agent sessions: how many are running, what each is doing, the model and reasoning effort, calls into project memory, and skills used. The view also keeps the last five sessions. Reporting must never block the agent, and only minimal data may leave the machine: no full prompts, command lines, file contents, or tool output.

## Decision
We use Claude Code hooks run by the CLI to post short events to `POST /p/:slug/api/live`. The server keeps one row per project, owner, and session id in `live_sessions`, and each event is an atomic upsert. Liveness comes from events: an explicit session end, `quiet` after 3 minutes idle, and `lost` after 30 minutes.

## Consequences
- Trade-off: each prompt and tool call starts one `sh` and one `node` process, including inside subagents.
- Trade-off: each repository needs `init` with the new CLI. Until then, its sessions show "activity not reported".
- Counters survive a server restart because state is stored in the database. A lost session keeps its counters for 24 hours in case it returns.
- Clients without hooks get a card computed at read time from the request log, and nothing is stored for them.
- Trade-off: if a later Claude Code release drops one of the rendered hook events, the settings merge leaves the old group behind, so this needs a follow-up.

## Alternatives considered
- Reporting from the MCP endpoint only: it has no session id, model, or tool activity.
- Server-sent events or a client-side retry queue: delivery is at most once, so a lost event undercounts.
- Evicting the owner's oldest session when the cap of 20 is reached: this would zero a live session's counters, so the new session is ignored instead.
- Sending tool events from the existing PostToolUse hook: this double-reports and shows only Write and Edit.
