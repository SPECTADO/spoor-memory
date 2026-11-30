---
spoor_id: b4e25f9a-b093-4b91-8add-542cc28a462b
adr: 64
title: Embedding providers, queue fix and all-projects live dashboard ship together as release 0.10.0
status: superseded
superseded_by: ADR-0074
date: 2026-11-30
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m125]
tags: [embedding, release, ollama]
anchors: [docs/design/embedding-providers.md, packages/server/src/modules/search/jobs.ts]
---
# Embedding providers, queue fix and all-projects live dashboard ship together as release 0.10.0

> Superseded by [ADR-0074](0074-the-embedding-work-and-the-all-projects-live-dashboard-ship-together-as-one-feature-release-0-10-0.md), the accepted record of this decision (owner, 2026-11-30). This draft was never accepted.

## Context
Stuck Ollama embeddings were traced to `embedPending` in `packages/server/src/modules/search/jobs.ts`. A failed batch reset `lastId` and broke out of the loop, so one bad batch blocked the queue. A 20 s timeout over a 64-chunk batch made that failure likely. A no-op `ready()` hid the problem, the error body was dropped, and failed runs were not recorded. The owner decided on 2026-11-30 to ship these fixes with the provider work.

## Decision
We will release embedding providers, the queue fix and the all-projects live dashboard together as one minor release, 0.10.0. Providers are configured in the admin UI and database, with secrets encrypted under `SPOOR_SECRETS_KEY`, and environment variables override and lock fields.

## Consequences
- Projects pick a provider and model from enabled models, and every enabled model is offered to project admins. There is no per-model flag.
- Ollama models are auto-pulled on startup and through a button.
- A changed Ollama model digest stops embedding until an admin decides.
- Trade-off: Cloudflare Workers AI and Gemini are configurable only in the UI, with no environment variables.
- Trade-off: the queue fix cannot ship alone, so users wait for the full 0.10.0 release to get it.

## Alternatives considered
- Release a 0.9.2 patch.
- Ship a separate fix release ahead of 0.10.0.
