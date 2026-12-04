---
spoor_id: 7749da28-3efc-47c1-9f18-cd46986c83f4
adr: 80
title: Writes into a linked project are proposals accepted by a human editor of that project; the agent is told to pass the proposal link to the user
status: proposed
date: 2026-12-05
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m149]
tags: [v0-11, linked-projects, proposals]
anchors: [packages/server/src/modules/proposals/service.ts, docs/design/project-links.md]
---
# Writes into a linked project are proposals accepted by a human editor of that project; the agent is told to pass the proposal link to the user

## Context
The owner wanted writes into linked projects to happen only after confirmation. A `confirm=true` flag was rejected because an agent can set it and tool permissions auto-approve it. Direct writes marked as external were rejected too, since a compromised agent could then write across projects (ADR-0005).

## Decision
We use write mode "propose" on a project link. The remember and decide tools, called with `project=<slug>` and an editor token, file a proposal in the linked project instead of writing to it. Nothing is stored there until an editor of that project accepts the proposal in the web review queue. Acceptance replays the payload as that editor, marks the item human-reviewed, and records the proposer.

## Consequences
- Trade-off: writes into a linked project wait for a human, and the MCP reply says the item is not stored yet. It includes the absolute proposal URL, and the agent is told to pass that URL to the user.
- References in the payload resolve to UUIDs when the proposal is filed and must lie in the linked project. `supersedes` is refused.
- Pending proposals are capped at 50 per link. They expire after 30 days, on revoke, when write mode is set to none, or when the consumer project is deleted.
- Filing takes the link's row lock first, so it serialises with revoke. A duplicate found at accept time returns an error and leaves the proposal pending.
- Trade-off: there is no MCP write rate limit, so the caps above are the only bounds on proposal volume.

## Alternatives considered
- A `confirm=true` flag on writes. Rejected because an agent can set it and tool permissions auto-approve it.
- Direct writes into linked projects, marked as external. Rejected because a compromised agent could write across projects (ADR-0005).
- No cross-project writes in 0.11. Not chosen.
