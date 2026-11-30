---
spoor_id: 9f461bce-7f3b-4f37-a084-6526bc6aefc4
adr: 65
title: Re-embed only re-chunks; embed-pending is the only background embedding path
status: accepted
date: 2026-11-30
deciders: [ladislav.soukup@gmail.com]
tags: [embedding, jobs, reembed]
anchors: [packages/server/src/modules/search/jobs.ts, packages/server/src/modules/search/progress.ts, packages/server/src/modules/projects/service.ts, packages/web/src/pages/settings/EmbeddingPanel.tsx, docs/design/embedding-providers.md]
---
# Re-embed only re-chunks; embed-pending is the only background embedding path

## Context
Until 0.9.1 the `reembed` job embedded each item's target chunks itself, 16 items under one 20 s timeout. On failure it
stored them pending, and they then waited behind the same head-of-line block as every other pending chunk
(embedding-providers.md §2). That made two copies of the embedding loop with different, weaker failure handling. The
cut-over also waited for every target chunk to have a vector. With per-chunk parking (ADR-0075), one poison chunk would
then hold a project on its old model for ever. Progress was counted in items, which says little once every item has
pending target chunks. The decision was made by the owner, Ladislav Soukup, on 2026-11-30 (embedding-providers.md
§3.8, §19.2 B2, §19.3 M1).

## Decision
We will make `embed-pending` the only job that calls a provider in the background:

- `rebuildItemChunks` stops calling the provider. It writes the target model's chunks without vectors, due at `now()`
  (behind fresh writes, which are due at `-infinity`), in the same per-item transaction as before. `reembed` then nudges
  `embed-pending`.
- **Cut-over** happens under `FOR UPDATE` when three things hold: no item lacks a target chunk at its revision, every
  target chunk is embedded or parked, and the target model is not backing off (`embedding_model_health`). A parked chunk
  only lacks a vector, and full-text search still finds its item. A target that is backing off keeps its project waiting,
  because its parked chunks may not be the inputs' fault.
- **Progress** is counted in chunks: `target_pending` (target chunks without a vector that are not parked) of
  `target_total`. Both are in `GET /projects/:slug` and `GET /projects/:slug/jobs`, next to `remaining` (items without a
  target chunk), which stays for compatibility. The settings panel's progress bar uses the chunk counts when the server
  sends them. The job's stats report `pending` and `parked`.
- The provider check at the start of each project (`no_provider`) stays.

## Consequences
- A re-embed gets the queue's handling: per-request timeouts, adaptive batches, bisection, blame with proof and backoff.
- A re-embed backlog never delays new memories of the same model.
- A cut-over can happen with parked chunks. Those items lose vector search on the new model until an admin retries the
  chunks, but keep full-text search. The counts in the stats show it.
- The local model also goes through `embed-pending` now. That adds about a minute at most, because the nudge runs the
  job a second later.
- A re-embed takes at least two `reembed` runs and one `embed-pending` run: re-chunk, embed, then cut over.

## Alternatives considered
- **Keep embedding in `reembed` with the new queue rules.** Rejected: it would be two copies of the queue sharing
  `embedding_model_health` and the tuner, with two leases deciding the same chunks' attempts.
- **Require every target chunk to be embedded before cut-over.** Rejected: one parked chunk would block the switch for
  ever.
- **Count progress in items.** Rejected: every item has pending chunks right after re-chunking, so the bar would jump to
  done and then wait.
