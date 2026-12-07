---
spoor_id: 30778f1d-f2cb-453b-974c-397f9daa639d
adr: 82
title: Live sessions keep a bounded event history (live_events) for a timeline; sub-agent models come from the agent meta file and the Agent tool result
status: proposed
date: 2026-12-05
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m151]
tags: [v0-11, live]
anchors: [packages/server/src/modules/live/service.ts, packages/cli/src/cmd/live.ts, docs/research/claude-code-harness.md]
---
# Live sessions keep a bounded event history (live_events) for a timeline; sub-agent models come from the agent meta file and the Agent tool result

## Context
The owner wanted running sub-agents shown with their models, a timeline that branches into sub-agents, and a timeline with statistics of memory-tool calls. ADR-0053 kept one row per session with no history, and ADR-0054 had no session detail page. The design was checked against real hook inputs from Claude Code 2.1.336, though a real memory-tool call pair was not captured.

## Decision
We will store live events in a `live_events` table owned by the session row, as a ring of 2000 events in which the oldest tool events are dropped first. When only protected events remain, a new event is refused and counted. Turn markers carry no prompt text.

## Consequences
- The timeline and sub-agent view are built from one table that is pruned with its session, deleted when live is disabled, and excluded from backups and exports.
- Trade-off: history is capped at 2000 events, so older tool events are lost and refused events are only counted.
- Each sub-agent's model is labelled with its source. Spawn links are exact where ids allow, unique within a turn otherwise, and "origin unknown" in the rest.
- Trade-off: older hook installs send v1 events, so the page asks for the init command to be rerun.
- Follow-up: resumed sub-agents and a real memory-tool call pair are untested.

## Alternatives considered
- Unbounded history with its own retention
- PostToolUse on every tool
- Stored prompt excerpts per turn
- A chart library
- Server-sent events (SSE)
