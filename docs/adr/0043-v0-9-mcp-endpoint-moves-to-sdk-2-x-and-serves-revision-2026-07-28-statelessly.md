---
spoor_id: 9886e712-cb2d-4ff2-b889-fc724322abcd
adr: 43
title: "v0.9: MCP endpoint moves to SDK 2.x and serves revision 2026-07-28 statelessly, keeping 2025-era clients on the same endpoint"
status: proposed
date: 2026-11-28
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m70]
tags: [mcp, v0-9]
anchors: [packages/server/src/modules/mcp/routes.ts, packages/server/src/modules/mcp/server.ts]
---
# v0.9: MCP endpoint moves to SDK 2.x and serves revision 2026-07-28 statelessly, keeping 2025-era clients on the same endpoint

## Context
Claude Code shows MCP skills only on a 2026-07-28 connection, so the endpoint has to serve that revision. The current SDK, `@modelcontextprotocol/sdk` 1.32.1, serves only older clients, and v1 gets fixes only until about January 2027. Existing clients use `initialize` with `Mcp-Session-Id` on `/p/:slug/mcp` and must keep working. The owner chose to ship this in one release (0.9) together with the skills space.

## Decision
We will replace `@modelcontextprotocol/sdk` 1.32.1 with `@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.4.x, pinned exactly. We will serve revision 2026-07-28 through the SDK's stateless handler, and keep 2025-era clients working on the same endpoint.

## Consequences
- MCP skills become available to Claude Code on the 2026-07-28 connection.
- The project moves off SDK v1 before its fix window closes.
- Trade-off: the endpoint must support two protocol lanes, and both need to be maintained and tested.
- Trade-off: on modern connections, `clientInfo` for write provenance comes from per-request `_meta`, so provenance handling changes.
- Trade-off: Host/Origin validation and bearer auth stay in front of the handler, because `createMcpHandler` checks neither.

## Alternatives considered
- SDK upgrade only: rejected, because it still serves only older clients.
- Modern-only endpoint: rejected, because it breaks every current client.
- Stateless legacy lane labelled by User-Agent: fallback if keeping the existing sessionful lane (`SessionStore`) behind `isLegacyRequest` is not workable.

<!-- Anchors: packages/server/src/modules/mcp/routes.ts, packages/server/src/modules/mcp/server.ts -->
