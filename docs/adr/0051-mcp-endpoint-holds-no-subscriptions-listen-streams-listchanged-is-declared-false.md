---
spoor_id: 2e016c69-5639-4bdd-ac46-029e4f2be6f1
adr: 51
title: "MCP endpoint holds no subscriptions/listen streams: listChanged is declared false and the route refuses listen with 404 -32601"
status: proposed
date: 2026-11-28
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m83]
tags: [mcp, security, v0-9]
anchors: [packages/server/src/modules/mcp/routes.ts, packages/server/src/modules/mcp/server.ts, packages/server/src/modules/mcp/skills.ts, packages/server/src/modules/requests/log.ts]
---
# MCP endpoint holds no subscriptions/listen streams: listChanged is declared false and the route refuses listen with 404 -32601

## Context
The MCP SDK's `createMcpHandler` serves `subscriptions/listen` SSE streams itself. It caps them at 1024 per handler, and one handler serves the whole instance. The bearer token is checked only when a stream opens, so one read-only token could take every slot, and streams stayed open after their token was revoked. The server never publishes a change notice, so these streams would never carry an event.

## Decision
We will declare `tools.listChanged` and `resources.listChanged` as `false` in `packages/server/src/modules/mcp/server.ts`. We will also answer a modern `subscriptions/listen` request with JSON-RPC error -32601 (HTTP 404) in `packages/server/src/modules/mcp/routes.ts`, before the request reaches the SDK. Skill freshness stays on the 60 s cache hint.

## Consequences
- Trade-off: clients get no push notifications for tool or resource changes and must poll or rely on the cache hint.
- Trade-off: skill freshness is bounded by the 60 s cache hint rather than by change notices.
- Revoked tokens can no longer hold open streams, and one token can no longer exhaust the 1024-stream cap.
- Related hardening from the same review: the request log records a skill read under the canonical `skill://<name>/SKILL.md` of the parsed name only, and malformed URIs are not logged. `boundedData` cuts any string in `data` to 500 characters.

## Alternatives considered
- A per-token stream count with a deliberate `maxSubscriptions` limit. Rejected, because it still keeps sockets and timers open for streams that never carry an event.
