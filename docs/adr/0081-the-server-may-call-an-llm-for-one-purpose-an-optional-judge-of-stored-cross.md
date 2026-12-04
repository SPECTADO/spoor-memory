---
spoor_id: 3d08245a-d6dc-4ff1-a9f4-fddb8617b80a
adr: 81
title: "The server may call an LLM for one purpose: an optional judge of stored cross-project link suggestions; suggestions are stored and every edge needs a human"
status: proposed
date: 2026-12-05
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m150]
tags: [v0-11, linked-projects, llm]
anchors: [packages/server/src/modules/judge/service.ts, packages/server/src/modules/judge/job.ts, docs/design/project-links.md]
---
# The server may call an LLM for one purpose: an optional judge of stored cross-project link suggestions; suggestions are stored and every edge needs a human

## Context
The owner asked for an optional scheduled LLM run that finds relations between items in different projects. ADR-0008 stated that the server never calls an LLM, and ADR-0022 stated that link suggestions are computed on demand and not stored. No client can see both projects, so the judgement step cannot run client-side.

## Decision
We will store cross-project link candidates from an embedding scan and let an optional server-side judge, configured by an instance admin, assess them. Text is sent to the judge only when the admins of both projects have switched it on and the link is active. Every edge requires a human accept, and suggestions and judge text are shown only to humans who can read both projects, never to agents.

## Consequences
- Trade-off: the server calls an LLM for the judge only, which supersedes ADR-0008 for that purpose.
- Trade-off: stored cross-project suggestions amend ADR-0022. The table is excluded from backups and exports, so dismissed pairs may resurface after a restore.
- Trade-off: a settings save racing a destination change can keep consent given under the old destination, because consent is not stored with its destination.
- A daily call cap, per-item caps on both sides, and a rule that no pair is judged twice bound the cost. Changing a link's kind or host switches the judge off for every project.

## Alternatives considered
- An LLM that searches the corpus itself (costly, and sends everything out).
- Edges created automatically.
- Judge kinds inside the embedding registry.
- A client-side judge (no client sees both projects).
