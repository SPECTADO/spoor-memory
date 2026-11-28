---
spoor_id: ac64c6e1-1f2a-4622-bd29-e07960270547
adr: 47
title: "MCP endpoint validates Origin only for browser requests: public URL host or loopback, else 403 before auth; Host is checked only alongside an Origin"
status: proposed
date: 2026-11-28
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m76]
tags: [mcp, security, v0-9]
anchors: [packages/server/src/modules/mcp/routes.ts]
---
# MCP endpoint validates Origin only for browser requests: public URL host or loopback, else 403 before auth; Host is checked only alongside an Origin

## Context
The MCP SDK's `createMcpHandler` checks neither the `Origin` nor the `Host` header, and revision 2026-07-28 makes Origin validation a MUST, returning 403. Agents legitimately reach the server under other names, such as a reverse proxy that rewrites Host or container DNS, and there is no configured hostname allowlist. Bearer auth on every request is the real gate, and this endpoint has no ambient credentials.

## Decision
We validate the `Origin` header in `originRejection` (packages/server/src/modules/mcp/routes.ts) using the SDK's `validateOriginHeader` and `validateHostHeader`. Requests without `Origin` pass. Requests with `Origin` must match the configured public URL host or a loopback name (`localhost`, `127.0.0.1`, `[::1]`), and the `Host` must match one of those names too. Matching is by hostname only, ignoring port. Failures return 403 with a JSON-RPC error body before the bearer token is checked.

## Consequences
- Browser-originated requests are restricted to the public host and loopback, which blocks cross-origin browser access to the endpoint.
- Local MCP inspectors keep working because loopback names are allowed.
- Trade-off: `Host` is not checked on requests without `Origin`, so non-browser clients can reach the server under any hostname. Bearer auth is the only gate for those requests.
- Trade-off: port is ignored in matching, so a different service on the same hostname but another port would pass.
- Tightening `Host` checks for all requests would need a new configuration option for allowed hostnames.

## Alternatives considered
- Strict `Host` allowlist for all requests: rejected because it would break proxied and in-network deployments without a new configuration option.
- Public origin only, with no loopback allowance: rejected because it would block local browser-based inspectors without any security gain.
