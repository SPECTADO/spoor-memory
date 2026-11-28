---
spoor_id: 9930ca51-0901-44a3-8afc-a5f1ff1f01d5
adr: 56
title: 'Live sessions after review: Notification reports "waiting", ends pass a short pause, last finished session is kept at any age'
status: proposed
date: 2026-11-28
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m97]
tags: [live-sessions]
anchors: [packages/cli/src/cmd/live.ts, packages/server/src/modules/live/service.ts, packages/server/src/modules/live/prune.ts, packages/shared/src/install.ts]
---
# Live sessions after review: Notification reports "waiting", ends pass a short pause, last finished session is kept at any age

## Context
The 0.9 review of live sessions found gaps in how session state was reported and kept. Permission dialogs, MCP elicitations, and idle prompts did not surface as waiting. Turn and session end events could be cut short. A teammate without the CLI on PATH could leave ghost rows. Settings switches could race with event writes, and finished sessions could be pruned at any age. Adding a reporter process per tool call was too costly for the waiting state.

## Decision
We will add a fifth reporter hook, Notification, that sends a `waiting` event and sets the main state to idle. We will send `turn_end`, `agent_stop`, and `session_end` through the 15 s pause, and never shorten a pause. We use `FOR SHARE` on the project row in the event statement, so no row is written after `live.enabled` is switched off.

## Consequences
- The SessionStart npx fallback (`npm_command=exec`) sends no `session_start`, so a teammate without the CLI on PATH leaves no ghost row.
- Prune also deletes rows of projects with the setting off and re-checks liveness on the row it deletes.
- The newest `max(1, 5 - live)` finished rows are kept at any age, including lost ones. A lost row outside that rank is removed 24 h after its last event.
- Live sessions are ordered by `started_at` descending (MCP cards by id), so polling cards do not reorder.
- Trade-off: after a permission is granted, the session shows idle until its next reported event. An interrupted turn shows working until the idle prompt.
- Trade-off: dashboard JSON omits `live_sessions` and `live_working` while `live.enabled` is off.
- Secret masking now also covers URL credentials and base64-like runs of 40+ characters. It remains a shape match and is documented as not a guarantee.

## Alternatives considered
- A PostToolUse reporter for the waiting state. Rejected because it adds one process per tool call.
- An npx fallback on Stop and SessionEnd. Rejected because it adds npx startup cost at every turn end.
