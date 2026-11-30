---
spoor_id: 1d555734-e194-4436-9e32-94d4356547f4
adr: 72
title: A model catalog in @spoor/shared; measured dedupe and recall defaults apply only to the measured configuration
status: accepted
date: 2026-11-30
deciders: [ladislav.soukup@gmail.com]
tags: [embedding, search, dedupe, recall]
anchors: [packages/shared/src/embedding-catalog.ts, packages/shared/src/settings.ts, packages/server/src/db/migrations/0015_embedding_providers.sql, docs/design/embedding-providers.md, docs/design/data-model.md]
---
# A model catalog in @spoor/shared; measured dedupe and recall defaults apply only to the measured configuration

## Context
In 0.10.0 instance admins add embedding models in the UI from several providers (ADR-0066). Each model needs a width,
an input window, the prompts it was trained with, and request options, and the server and the web must agree on them.
In 0.9.1 the Ollama prompts sat in a code table in `ollama.ts`, and the dedupe and recall defaults of ADR-0028 and
ADR-0037 were keyed by `<provider>:<family>` derived from the tag's name. With admin-chosen provider ids, other widths
(Matryoshka sizes) and the same family served without its prompts (an LM Studio embeddinggemma, Cloudflare's
embeddinggemma-2), that name match would hand measured thresholds to models whose cosine scale nobody measured; for
embeddinggemma that is a near-copy refusal at 0.90. The owner decided on 2026-11-30 (embedding-providers.md §6.1,
§6.2, §19.2 B1 and M14).

## Decision
We will keep a static model catalog in `packages/shared/src/embedding-catalog.ts` (`EMBEDDING_CATALOG`), and key
measured defaults by the full configuration:

- Each entry gives kind, model, optional variant, default dims and the other accepted widths, the input window, the
  query and passage prompts, request options, a `family`, a multilingual flag, a label and, for Ollama, the download
  size. `catalogFor(kind, model)` finds an entry; for Ollama it matches an exact name first, else
  `ollamaModelFamily(model)`, so every 0.9.1 spelling (`embeddinggemma:300m`, `hf.co/org/EmbeddingGemma:300m`) gets
  exactly 0.9.1's prompts and window. `openai_compatible` has no entries.
- A model row stores `family` (from the catalog, or derived from the name for `ollama` and `local`; NULL for other
  custom models), and its prompts and options, which never change (ADR-0068).
- Measured dedupe and recall values are keyed `<kind>:<family>@<dims>` and apply only when the row's kind, family and
  width equal the measured configuration and its prompts are the measured ones (`defaultsKey(tag, row)`). Today that
  is `local:multilingual-e5-small@384` and `ollama:embeddinggemma@768`; the values do not change.
- A tag with no model row (old data, a restored project) falls back to 0.9.1's name-based key, for the `ollama` and
  `local` providers only, by name whatever the width, as in 0.9.1.
- Every other model gets the general defaults and is marked "uncalibrated" in the UI.
- One model-tag pattern, `EMBEDDING_TAG_RE`, lives in `@spoor/shared`; zod, the server's `assertSafeTag` and, as text,
  the CHECK of `embedding_models.tag` use it, and tests compare them.

## Consequences
- The server and the web show the same labels, widths and prompts; adding a known model is a catalog entry and a
  release.
- No upgraded project changes vectors or recall: env Ollama models resolve to the same prompts and windows as in 0.9.1
  (a parity test), and the other catalog Ollama entries add no passage prompt, so stored passage vectors stay valid.
- Models that nobody measured, which in 0.10.0 includes every vendor model, use e5-small's thresholds. On
  OpenAI-style cosine scales 0.87 effectively turns dedupe off; admins tune it per project. This was already true in
  0.9.1 for OpenAI and Voyage; more models now reach it.
- `embeddinggemma` at 512 dims, or served without its prompts, loses the embeddinggemma thresholds it would have got by
  name. That is intended: its scale was not measured.
- `embeddingModelKey` stays exported for one release as a deprecated alias.
- Catalog values that the provider's docs do not state are checked by the test embed when a model is enabled; a wrong
  catalog width shows as `dims_mismatch`, never as mixed vectors.

## Alternatives considered
- Keep the name-based `<provider>:<family>` key. Rejected: admin-chosen ids, other widths and missing prompts would
  inherit thresholds measured on another cosine scale.
- Let admins enter thresholds per model. Rejected for 0.10.0: thresholds are already per project in Settings, Dedupe;
  a second layer adds UI and data without measurements to fill it.
- Fetch the catalog from the providers' APIs. Rejected: most do not list prompts, windows or Matryoshka sizes, and a
  static list keeps the server and the web in agreement offline.
- Store the catalog in the database. Rejected: it is code-owned data that changes with releases; model rows already
  copy what they need, so a changed catalog never changes an existing model.
