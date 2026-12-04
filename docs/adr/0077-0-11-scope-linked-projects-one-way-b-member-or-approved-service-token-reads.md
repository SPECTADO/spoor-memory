---
spoor_id: 6c34f0e1-6076-4a32-b9c6-046de308ed75
adr: 77
title: "0.11 scope: linked projects (one-way, B-member or approved service token reads), proposals for writes, link scan + LLM judge, live event timeline"
status: proposed
date: 2026-12-04
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m145]
tags: [v0-11, linked-projects, live]
anchors: [BRIEF.md]
---
# 0.11 scope: linked projects (one-way, B-member or approved service token reads), proposals for writes, link scan + LLM judge, live event timeline

## Context
Projects need to share knowledge without widening access. A design workflow with two adversarial reviews rejected a link that grants every key of project A, because a leaked A key would then reach B, and A's admin could add people to A later. Writes into B must also go through human review, so direct writes (ADR-0005) were rejected. The full 0.11 scope is in BRIEF.md.

## Decision
We will model a link as a one-way grant: the admin of A requests it and the admin of B approves it. Links are not transitive, and revoking a link sets its status. A user token of A reads B only while that user is a member of B, and a service token reads B only if B's admin approved it on the link. Writes into B become proposals that a human editor of B accepts in the web review queue.

## Consequences
- Trade-off: a user who leaves B loses read access through A, and each service token needs its own approval on each link.
- Agent writes wait for human review. The MCP reply returns the proposal URL and tells the agent to alert the user.
- The LLM linker (on-demand suggestions, a link-scan job, and an optional judge) supports Ollama, Anthropic, and OpenAI-compatible providers. Text leaves the project only when admins of both projects switch the judge on. This supersedes ADR-0008 for the judge only.
- Digests always list linked projects, but include foreign items only after human review.

## Alternatives considered
- A link as a grant for every key of A: a leaked A key reaches B, and A's admin can add anyone later.
- A confirm flag on writes: the agent can set the flag itself.
- Direct writes into B: rejected under ADR-0005.
