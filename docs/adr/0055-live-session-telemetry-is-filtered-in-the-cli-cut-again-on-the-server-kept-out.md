---
spoor_id: 26ce25f9-0a85-4875-8632-6e112826268c
adr: 55
title: Live-session telemetry is filtered in the CLI, cut again on the server, kept out of logs, exports and backups, and has one project switch
status: proposed
date: 2026-11-28
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m96]
tags: [live-sessions, security]
anchors: [packages/cli/src/cmd/live.ts, packages/shared/src/api/live.ts, docs/design/auth-and-security.md]
---
# Live-session telemetry is filtered in the CLI, cut again on the server, kept out of logs, exports and backups, and has one project switch

## Context
The live-session page shows what each agent session is doing: its model and effort, its memory-tool calls, and its skills. Telemetry can carry tokens, file paths, and prompt text, so it must not be stored in raw form. The server cannot filter this data in time, because the text has already left the developer's machine by the time it arrives.

## Decision
We will mask and shorten telemetry in the CLI before sending it, using shape-based rules for tokens, paths, commands, and prompts. The server will validate the same limits with a strict schema, strip control characters, and cut again. Live sessions will be governed by one project setting, `live.enabled`, which defaults to on.

## Consequences
- Easier: live sessions stay out of the request log, audit log, project exports, and backups, and there is no history to manage.
- Easier: a single switch turns the feature off, deletes stored rows, and pauses connected CLIs.
- Trade-off: masking works by shape, so a short or wordlike secret typed at the start of a prompt is not recognised.
- Trade-off: any valid project token may report, including read-only tokens, so reporting is bounded only by rate limits of 600 events per minute per token and 20 live sessions per owner and project.
- Follow-up: a lost session is deleted 24 hours after its last event, whatever its rank.

## Alternatives considered
- Filtering on the server only: rejected, because the text would already have left the machine.
- Default off: rejected, because the page would stay empty until every project admin acted.
- A per-user server switch: rejected, because an existing environment-variable switch already silences one developer.
