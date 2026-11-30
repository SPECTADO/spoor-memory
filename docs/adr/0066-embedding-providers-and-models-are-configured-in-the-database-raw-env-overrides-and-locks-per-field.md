---
spoor_id: a82d728e-6303-43f3-89c4-b55b0d07a633
adr: 66
title: Embedding providers and models are configured in the database by instance admins; raw env overrides and locks per field
status: accepted
date: 2026-11-30
deciders: [ladislav.soukup@gmail.com]
tags: [embedding, configuration, env, upgrade]
anchors: [packages/server/src/modules/search/providers/env.ts, packages/server/src/modules/search/providers/seed.ts, packages/server/src/modules/search/providers/registry.ts, packages/server/src/config.ts, docker-compose.yml, docs/design/embedding-providers.md]
---
# Embedding providers and models are configured in the database by instance admins; raw env overrides and locks per field

## Context
Until 0.9.1 the embedding providers were built once from env: `local` always, `openai`, `voyage` and `ollama` when
their variables were set, and `SPOOR_EMBEDDING_DEFAULT` (default `local`) chose the provider new projects got. 0.10.0
adds providers that admins configure in the web UI (OpenAI-compatible servers, Cloudflare, Gemini, more models per
provider), so the configuration has to live in the database. Every existing install is configured by env, and the
upgrade must change nothing for it: the same model tags (or every project is re-embedded), the same prompts (or recall
changes), the same default. Compose passes every variable explicitly, so "set" cannot be read from the parsed config,
whose zod defaults look like values. Several replicas can run with different env during a rolling deploy. The decision
was made by the owner, Ladislav Soukup, on 2026-11-30 (embedding-providers.md §7, §19.2 M8 to M10, §19.3 B1).

## Decision
We will store providers and models in `embedding_providers` and `embedding_models` and treat env as an overlay:

- For every field, **env (set and non-empty in the raw environment, or its `_FILE`) > database > built-in default**.
  The zod defaults of `SPOOR_OPENAI_EMBED_*` and `SPOOR_OLLAMA_EMBED_*` are the built-in layer: they still give the
  0.9.1 tags and lock nothing.
- A field env sets is **locked**: the API reports `locked_by: <ENV_VAR>` and a write of it is refused (`env_locked`).
  The overlay is applied in memory by the registry's reload; env values are never written to the database.
- A provider env enables (`openai`, `voyage`, `ollama`) is always enabled. Its env model is the provider's default
  model while env names it (model or dims variable set), otherwise while the database names no other default.
- The four 0.9.1 ids (`local`, `openai`, `voyage`, `ollama`) are reserved for the kind of the same name (a CHECK).
- `seedEmbeddingConfig` runs at every startup under the advisory lock `spoor-embedding-config`, in one transaction:
  it inserts the built-in `local` rows when missing, each env provider and each env model when no row has its tag,
  with exactly 0.9.1's tag, prompts, window and request options. For Ollama only the three families 0.9.1 had
  prompts for (embeddinggemma, nomic-embed-text, nomic-embed-text-v2-moe) take catalog values; every other name keeps
  0.9.1's no prompt and 512 tokens, even where the catalog now knows a prompt. It never writes an env provider's
  default model, never changes an existing row, replaces the generation id only when it inserted something, and
  never fails startup (a conflict is a warning and the provider is `env_conflict`; an env model without a row is
  served from memory).
- `SPOOR_EMBEDDING_DEFAULT` has no default. Unset or empty means the admin's choice (`instance_settings.embedding`),
  else `local`. It accepts any provider id; one configured neither by env nor in the database is a startup error. The
  compose file passes `${SPOOR_EMBEDDING_DEFAULT:-}`.

## Consequences
- An env-configured 0.9.1 instance upgrades with zero action: the same tags, prompts and default, no re-embed (an
  integration test pins this for `embeddinggemma` and `embeddinggemma:300m`).
- An operator whose `.env` says `SPOOR_EMBEDDING_DEFAULT=local`, or sets the model variables, keeps those fields locked
  in the UI until the lines are removed; the upgrade notes and the locked-field hint say so.
- An env Ollama model such as bge-m3 or mxbai-embed-large keeps 0.9.1's prompt-less profile. An admin who wants the
  catalog's prompts adds the model again as a variant from the catalog, which re-embeds the projects that move to it.
- Replicas with different env do not fight: the seed only inserts, and each process applies its own overlay.
- Removing an env variable never deletes anything: the row stays, loses its lock, and the stored value applies.

## Alternatives considered
- Keep env as the only source. Rejected: every new provider and model would need a variable and a restart.
- Write env values into the database at startup. Rejected: replicas with different env would overwrite each other,
  and removing a variable would not bring back the stored value.
- Read "set" from the parsed config. Rejected: the zod defaults would lock the Ollama and OpenAI models on every
  install, and compose's `${VAR:-}` makes every variable look present.
- Take the catalog's prompts and windows for every env Ollama model. Rejected: bge-m3, mxbai-embed-large and
  qwen3-embedding would change query prompts and chunk sizes on upgrade, which the design rules out.
- Keep `SPOOR_EMBEDDING_DEFAULT=local` as the compose default. Rejected: it would lock the instance default in the UI
  on every compose install.
