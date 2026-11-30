---
spoor_id: 08e2c7e6-71eb-4d24-a4e4-1c003d36259e
adr: 69
title: The provider registry is a reloadable snapshot with a random generation id
status: accepted
date: 2026-11-30
deciders: [ladislav.soukup@gmail.com]
tags: [embedding, registry, concurrency, replicas]
anchors: [packages/server/src/modules/search/providers/registry.ts, packages/server/src/runtime.ts, packages/server/src/modules/search/jobs.ts, docs/design/embedding-providers.md, docs/design/search-and-digest.md]
---
# The provider registry is a reloadable snapshot with a random generation id

## Context
In 0.9.1 the embedding registry was built once from env and never changed. With providers and models configured in
the database (ADR-0066), an admin change must reach every app process without a restart. Requests, the
`embed-pending` queue and re-embeds hold provider objects while they run; the local ONNX model and the batch tuner keep
state per object or tag that must not be thrown away by an unrelated change. Several replicas share one database, a
full restore can put back older configuration rows, and the database can be briefly unreachable. The decision was made
by the owner, Ladislav Soukup, on 2026-11-30 (embedding-providers.md §6.5, §19.2 M5).

## Decision
We will hold the configuration in one immutable snapshot per process and replace it as a whole:

- `DynamicEmbeddingRegistry` serves a `Snapshot` (models by tag, each provider's default model, the instance default,
  the unusable models with their reason, operator warnings). `reload()` reads the tables and `instance_settings` in
  one repeatable-read transaction, applies the env overlay, opens stored secrets and builds provider objects, then
  swaps the snapshot in one assignment. Reloads run one at a time; requests that arrive meanwhile share one more.
- **Objects are reused** when the hash of their inputs (effective provider config, the model row's identity fields,
  the secret's source and `secret_enc`, never the plaintext) is unchanged.
- **In-flight work keeps its object.** A request already sent finishes with the old config; `embed-pending` looks the
  provider up again before every batch.
- **Generation id:** every write to the config tables or `instance_settings.embedding` replaces
  `instance_settings.embedding_generation` with a fresh random uuid in the same transaction (one `UPDATE`, no
  read-modify-write), and the writer reloads after the commit. Every process reads the id every 15 s on an unref'd
  timer and at the start of each `embed-pending` and `reembed` run, and reloads when it differs from its snapshot's,
  compared with `!==`, so a restored older id reloads too. A full restore writes a fresh id. A failed reload keeps the
  old snapshot and tries again at the next check.
- **Validation miss:** a project write naming a model the snapshot does not know reloads synchronously before it
  answers 400.
- **Unusable models stay listed.** A model that cannot embed now (`secret_unavailable`, `env_conflict`, `pulling`,
  `model_changed`, or a kind not wired yet) is an `UnusableModel` with a `state`: projects can stay on it, its chunks
  wait as pending, `embed-pending` skips it, and its `ready()` resolves, so an unusable default never blocks
  readiness and is never silently replaced by `local`. A row with an unsafe tag is skipped and listed as
  `invalid_tag`; it never stops a reload.
- **Startup order:** migrations, the seed and the first reload, then `_shared`, the bootstrap admin, the readiness
  gate (the default's `ready()`), `syncEmbeddingTargets`, the scheduler, the 15 s check, and background work such as
  the Ollama probe. Before the first reload the registry serves a snapshot built from env alone.

## Consequences
- An admin change takes effect at once in the writing process and within 15 s (or at the next job run) in the others.
- A counter would need a read-modify-write and could repeat after a restore; a random id compared for inequality
  cannot.
- Tests that need no database keep the env-only registry (`createEmbeddingRegistry`), which is the same snapshot
  frozen.
- Code that caches a provider object across batches must look it up again; the queue already does.

## Alternatives considered
- Rebuild providers on every lookup. Rejected: it reloads the ONNX model, loses the tuner state and costs a query per
  request.
- LISTEN/NOTIFY to push changes. Rejected: it needs a dedicated connection per process, notifications are lost across
  reconnects, and a restore sends none; the 15 s poll of one primary-key row is cheap and always converges.
- A monotonic counter as generation. Rejected: a restore can put back a value a process has already seen, and the
  increment is a read-modify-write.
- Mutate the registry in place. Rejected: a reader could see half a change, such as a new default whose model is not
  yet built.
