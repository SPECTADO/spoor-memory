---
spoor_id: 015924de-bca8-4c66-a0fa-160dabbabf5d
adr: 54
title: Live page shows every running session plus the last finished one, by 5-second polling; every project member may view it
status: proposed
date: 2026-11-28
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m95]
tags: [live-sessions, web]
anchors: [packages/web/src/pages/LivePage.tsx, packages/server/src/modules/live/service.ts, docs/design/web-ui.md]
---
# Live page shows every running session plus the last finished one, by 5-second polling; every project member may view it

## Context
The owner asked for a per-project live view that shows which agents are working and keeps the last five sessions in view. Teammates should be able to see who is working on what, so reading is open to every project member, not only admins. The MCP endpoint and the server hold no open streams, and a 5-second poll of one small query is enough for this view.

## Decision
We will show all live sessions under "Running now" and the newest finished session under "Last finished", with older finished sessions behind "Show N earlier sessions" (`packages/web/src/pages/LivePage.tsx`). The page polls `GET /api/v1/projects/:slug/live` every 5 seconds, pauses in hidden tabs, and any member with `live.read` can view it. The server computes the server-side logic in `packages/server/src/modules/live/service.ts`.

## Consequences
- Teammates can see who is working on what without asking, and the dashboard gains an "Agents live now" tile that refreshes once a minute.
- Trade-off: teammates can see the first 160 characters of each other's prompts. A project that does not want this can set `live.enabled` off.
- Trade-off: the server returns `max(1, 5 - live)` finished sessions, so the total shown can exceed five while many sessions are running.
- Trade-off: the page polls continuously while open, which adds steady read load on the server.

## Alternatives considered
- Server-sent events or WebSocket push: rejected, because the MCP endpoint and server hold no streams and a 5-second poll is sufficient.
- A session detail page or session history: rejected as a non-goal.
- Admin-only reading: rejected, because the purpose is for teammates to see who works on what.
