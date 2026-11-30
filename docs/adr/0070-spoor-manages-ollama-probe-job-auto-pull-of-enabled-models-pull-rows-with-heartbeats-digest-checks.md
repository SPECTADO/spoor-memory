---
spoor_id: bfe0a2a4-596c-4f88-99e5-7d3e61f1925a
adr: 70
title: "Spoor manages Ollama: probe job, auto-pull of enabled models, pull rows with heartbeats, digest checks"
status: accepted
date: 2026-11-30
deciders: [ladislav.soukup@gmail.com]
tags: [embedding, ollama, jobs, operations]
anchors: [packages/server/src/modules/search/ollama-manager.ts, packages/server/src/modules/search/ollama-state.ts, packages/server/src/modules/jobs/definitions.ts, packages/server/src/modules/jobs/cleanup.ts, packages/server/src/runtime.ts, docs/design/embedding-providers.md, docs/operations.md]
---
# Spoor manages Ollama: probe job, auto-pull of enabled models, pull rows with heartbeats, digest checks

## Context
Since ADR-0026 an operator could point Spoor at an Ollama server, but had to pull the model by hand. When the model was
missing, every embedding request answered 404 and chunks stayed pending with no hint on any page. Ollama exposes
`/api/version`, `/api/tags`, `/api/ps`, `/api/show` and a streaming `/api/pull`, so Spoor can see what the server has and
fetch what it lacks. Two more problems need an answer. First, a pull takes minutes, several replicas share one database,
and a process can restart in the middle of a pull. Second, an Ollama name such as `embeddinggemma` (`:latest`) can move
to new weights, for example when the Ollama container is recreated. Old and new vectors would then mix under one tag,
and similarity between them is meaningless. The owner, Ladislav Soukup, decided this on 2026-11-30
(embedding-providers.md §8; §20 Q3: a changed digest stops embedding until an admin decides).

## Decision
We will let Spoor manage every enabled provider of kind `ollama`:

- **Probe.** `GET /api/version`, `/api/tags` and `/api/ps` (5 s each, 1 MiB cap), stored in `embedding_provider_status`.
  It runs in the new job `embedding-probe` (every 5 minutes, lease 1 minute, a run row only when reachability changed or
  a pull was queued), in the background after startup, and on "Check now". Non-Ollama providers are never probed on a
  timer, because a test call can cost money.
- **Pulls as rows.** A pull is a row in `ollama_pulls`. A unique partial index allows one open (`queued` or `running`)
  row per model, so a second request returns the open one. The job `ollama-pull` (every minute, lease 10 minutes renewed
  on progress) runs one pull per provider at a time. It streams the NDJSON progress, sums it per layer, and writes it
  with a heartbeat (`progress_at`) at most every 2 s. A pull fails on an `error` line, an over-long line, 120 s without
  a line, or a stream that ends without `success`. A `running` row with no heartbeat for 2 minutes goes back to `queued`
  at the next run. Process startup never touches pull rows, so a replica that starts during a live pull does not reset
  it.
- **Auto-pull** of enabled models only, never of other names. It triggers on the startup probe, every periodic probe,
  and a `not_found` in `embed-pending`. It is on by default and off for a provider with a bearer key;
  `SPOOR_OLLAMA_AUTO_PULL` sets and locks it. Limits are read from `ollama_pulls.created_at`, so they hold across
  replicas and restarts: at most one automatic pull per model per hour, and none after 3 failed automatic pulls in a
  row. The count of 3 starts again after a manual pull or a change of the provider or model row. A manual "Pull again"
  is always allowed and audited (`embedding.pull`).
- **States derived from rows.** A model that is missing while a pull of it is open is `pulling`. Its chunks wait instead
  of failing. A model whose stored `ollama_digest` differs from the digest the last probe listed is `model_changed`.
  The registry derives both states when it reads its config (`readOllamaStates`). The manager replaces the generation
  id when the rows give a different state from its snapshot's, so every process applies the same state (ADR-0069).
- **Digests.** The first digest Spoor sees for a model row is stored (at its first probe or pull), and `/api/show` then
  checks that the model has the `embedding` capability and the configured width. Every later probe and finished pull
  compares the digest. A `model_changed` tag sends no request and embeds nothing until an admin accepts the new weights.
  Accepting stores the new digest, keeps the old vectors and is audited `embedding.model.accept_digest`. The other way
  out is to add the model again with a new variant and move the projects to it, which re-embeds them.
- **Retention.** `cleanup` deletes finished pull rows older than 30 days.

## Consequences
- An operator sets `SPOOR_OLLAMA_URL` and nothing else: Spoor pulls the model, and the Embedding page shows progress and
  errors instead of a backlog that never moves. A wrong model name fails three times and then stops pulling, with the
  error shown.
- A container rebuild that moves `:latest` stops embedding of that tag. Writes still succeed and search is full-text
  only for the affected projects until an admin decides. This trades availability for correct vectors.
- A pull interrupted by a restart waits up to 2 minutes, then any replica picks it up again. Ollama resumes partial
  downloads.
- Spoor writes to the Ollama server (pulls). An operator who does not want that turns auto-pull off.
- The first probe after the upgrade stores the digests of existing 0.9.1 models without a test, because no earlier
  digest exists to compare with.
- Two job names are added (`embedding-probe`, `ollama-pull`), with their `job_locks` rows.

## Alternatives considered
- **Leave pulling to the operator** (0.9.1): rejected. It is the most common reason for a stuck backlog, and Spoor
  already knows the exact model name.
- **Pull in process memory without rows:** rejected. Progress would not survive a restart, would not show on other
  replicas, and the limits could not hold across processes.
- **Restart a running pull at process startup:** rejected. A replica starting during a pull would reset it. The
  heartbeat and the stale rule handle a dead holder instead.
- **Keep embedding after a digest change and only warn:** rejected by the owner (§20 Q3). Mixed vectors under one tag
  cannot be told apart afterwards.
- **Re-embed automatically on a digest change:** rejected. It silently costs a full re-embed and hides a change the
  admin may want to roll back on the Ollama side.
- **Probe every provider kind on a timer:** rejected. Vendor calls can cost money. Their health comes from real traffic
  and "Test connection".
