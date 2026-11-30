---
spoor_id: 0a170bb2-37f0-4c41-a6af-9f46209a5dde
adr: 68
title: Projects follow a provider default or pin an enabled model; a model's identity is immutable and a used model cannot be disabled
status: accepted
date: 2026-11-30
deciders: [ladislav.soukup@gmail.com]
tags: [embedding, projects, settings, concurrency]
anchors: [packages/server/src/modules/search/config-service.ts, packages/server/src/modules/search/assignable.ts, packages/server/src/modules/projects/service.ts, packages/server/src/modules/search/jobs.ts, packages/server/src/modules/transfer/import.ts, packages/shared/src/settings.ts, docs/design/embedding-providers.md, docs/design/data-model.md]
---
# Projects follow a provider default or pin an enabled model; a model's identity is immutable and a used model cannot be disabled

## Context
From 0.10.0 instance admins configure providers and their models in the database (ADR-0066). In 0.9.1 a project
named only a provider (`settings.embedding.provider`), and the provider had one model, chosen by env; changing
`SPOOR_OLLAMA_EMBED_MODEL` re-targeted every project on Ollama. Now a provider can serve several models, and a project
admin may want a specific one (owner decision §20 Q4: every enabled model can be picked by any project admin, no
per-model "offered to projects" flag). Vectors are only comparable when they were made by the same model with the same
prompts and options, and the tag is the only thing chunks and projects record. Several app processes share one
database, so a model can be disabled in one process while another assigns it. The decision was made by the owner,
Ladislav Soukup, on 2026-11-30 (embedding-providers.md §6.3, §10.3, §19.2 M6, M7 and M13).

## Decision
We will keep the provider as the default choice and pin a model only when someone chooses one, freeze a model's
identity, and check every reference in the database:

- **Provider default or pinned model.** `settings.embedding.model` is optional and stored only when an admin picks a
  model; absent, the project follows its provider's default model, as every 0.9.1 project does.
  `registry.forSettings` resolves both. A patch with `model` alone fills `provider` from the model; both with different
  providers is 400; `model: null` unpins; another provider without a model unpins too. A new project without
  `settings.embedding` gets the instance default's provider unpinned, pinned only when the instance default is not
  that provider's default (so the settings resolve to the same tag); `_shared` the same way. A changed provider
  default re-targets its followers (`syncEmbeddingTargets`), never pinned projects.
- **Identity is immutable.** `tag`, `model`, `variant`, `dims`, `family`, prefixes and `options` never change after the
  row is created; only `label` and `enabled` do. Other prompts or options mean another model, added with another
  variant (a new tag). A tag that still has chunks cannot be created again (409 `tag_has_data`).
- **A new model is proven first.** Creating a model runs a test embed of a fixed text through the new provider object
  within its `testTimeoutMs`; the answer's width becomes `dims` when none is given, and must match when one is. The
  tag's HNSW index is created on success.
- **Assignable** means an enabled model on an enabled provider. States that only delay embedding (pulling, an
  unreadable key, an error, a changed digest) stay assignable.
- **In use cannot be disabled or deleted.** A project's active model, its target or its pinned model (409
  `model_in_use` with the projects), a provider default or the instance default (409 `default_model`), a model or
  provider env names (409 `env_locked`), the built-in `local` rows (409 `builtin`).
- **The database decides races.** Disabling or deleting takes `FOR UPDATE` on the model (and provider) rows and checks
  the references after it holds them; a project write takes `FOR SHARE` on the model row and its provider row in its
  own transaction instead of trusting the registry snapshot. A model the snapshot does not know is looked up again
  after a synchronous reload before the write answers 400.
- **Archives.** A transfer import keeps an assignable model, else falls back to the provider default, then the
  instance default; a project restore falls back to a model with the archive's `remote` value, else `local`, never
  silently to a remote one. Each fallback is an import note. Export writes `model` only for a pinned project.

## Consequences
- A 0.9.1 project resolves exactly as before, and changing the env model or a provider default still re-targets the
  projects that follow it.
- An admin can offer several models per provider without breaking the projects that never chose one.
- A disable and a project write that race end with exactly one of them succeeding, across processes.
- To change a model's prompts an admin adds a variant, and projects that move to it re-embed; there is no "edit
  prompts" button.
- A 0.9.1 importer refuses an archive whose settings carry `embedding.model` (`invalid_archive`), and a 0.9.1 server
  reading a pinned project falls back to defaults (it is read-only on a 0.10.0 schema anyway, ADR-0061).

## Alternatives considered
- Always store the resolved model on the project. Rejected: changing the env model or a provider default would no
  longer re-target projects, which 0.9.1 users rely on.
- Editable prompts and options on a model row. Rejected: vectors made with different prompts would mix under one tag.
- Trust the registry snapshot for project writes. Rejected: another process may have disabled the model up to 15 s
  earlier; the row lock is cheap and exact.
- A per-model "offered to projects" flag. Rejected by the owner (§20 Q4): every enabled model is assignable.
