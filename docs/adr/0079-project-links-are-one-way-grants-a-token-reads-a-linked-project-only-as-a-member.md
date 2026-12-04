---
spoor_id: 2c7d1cc9-4b05-4524-85e9-e334a33338b1
adr: 79
title: Project links are one-way grants; a token reads a linked project only as a member of it or as an approved service token; resolution may leave the caller's project
status: proposed
date: 2026-12-05
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m148]
tags: [v0-11, linked-projects, security]
anchors: [docs/design/project-links.md, packages/server/src/modules/links/service.ts, packages/server/src/modules/auth/bearer.ts]
---
# Project links are one-way grants; a token reads a linked project only as a member of it or as an approved service token; resolution may leave the caller's project

## Context
Agents in project A need memories, decisions and docs from related projects. The earlier rules kept resolution inside the caller's project plus `_shared` (ADR-0005) and scoped each token to a single project (ADR-0006). A link must let a consumer reach a linked project without widening what any single key can reach.

## Decision
We will treat a project link as a one-way grant: the admin of project A requests it and the admin of project B approves it. A user token of A reads B only while that user is a member of B, checked on every request. A service token of A reads B only if B's admin approved it on the link. This supersedes the read rule of ADR-0005 and the per-project token scope of ADR-0006 for linked projects only.

## Consequences
- Access to a linked project follows the membership of the person using the token, so removing someone from B cuts their reach into B at once.
- Links are not transitive and are capped at five per project, which keeps the read surface small.
- Trade-off: search across linked scopes needs a per-scope relevance floor, a cap of `floor(limit/3)` foreign hits, and an acknowledgement bound to the provider acknowledged, before queries reach a different remote embedding provider.
- Trade-off: an instance admin's token reads every linked provider without membership, and web searches write no provider-side log row.
- Follow-up: the provider's request log records only operation, handles, outcome and the consumer slug.

## Alternatives considered
- A link as a grant to every key of A, rejected because a leaked key of A would reach B and A's admin could later add anyone.
- Multi-project tokens.
- Transitive links.
- Storing edges on the target side.
