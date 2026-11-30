---
spoor_id: 513230ff-8c3d-487c-b2be-f67754f78e44
adr: 71
title: New providers Cloudflare Workers AI (native), Google Gemini and generic OpenAI-compatible, called with fetch
status: accepted
date: 2026-11-30
deciders: [ladislav.soukup@gmail.com]
tags: [embedding, providers, security]
anchors: [packages/server/src/modules/search/providers/row-provider.ts, packages/server/src/modules/search/providers/openai-compatible.ts, packages/server/src/modules/search/providers/cloudflare.ts, packages/server/src/modules/search/providers/gemini.ts, docs/design/embedding-providers.md, docs/design/search-and-digest.md]
---
# New providers Cloudflare Workers AI (native), Google Gemini and generic OpenAI-compatible, called with fetch

## Context
Spoor 0.9.1 embeds with four fixed providers: the built-in model, OpenAI, Voyage and Ollama. Operators asked for more:
Cloudflare Workers AI (cheap hosted BGE and EmbeddingGemma models), Google Gemini, and the many servers that copy
OpenAI's `/embeddings` API (LM Studio, vLLM, OpenRouter, Mistral). In 0.10.0, providers and models are configured in
the database by instance admins (ADR-0066). So model names and base URLs become admin input that ends up in request
URLs next to an API key. The decision was made by the owner, Ladislav Soukup, on 2026-11-30 (embedding-providers.md
§4.2, §4.3, §9.5, §19.1 M2 and M3).

## Decision
We will add three provider classes that call the vendors' REST APIs with `fetch`, and use no SDKs:

- **`OpenAICompatibleProvider`** for kinds `openai` and `openai_compatible`. It sends `POST {base}/embeddings` with
  `{model, input, encoding_format: 'float'}`, plus `dimensions` when the model row has `send_dimensions`.
  - The base is fixed for `openai` (`https://api.openai.com/v1`), and the key is required.
  - For `openai_compatible` the base is the admin's `base_url` and the key is optional. `encoding_format` can be
    turned off per provider (`send_encoding_format: false`).
  - The class replaces the 0.9.1 `OpenAIProvider`.
- **`CloudflareProvider`** uses the native Workers AI endpoint,
  `POST https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/run/{model}`, with the API token as bearer.
  - The model id is used as it is (`@cf/baai/bge-m3`).
  - The body follows the row's `request_format`: `text`, `input` or `contexts`.
  - The `{success, errors, result}` envelope is checked: `success: false` is an error even with HTTP 200.
  - Both documented `result.data` shapes are read.
- **`GeminiProvider`** uses `POST https://generativelanguage.googleapis.com/v1beta/models/{model}:batchEmbedContents`.
  - The key goes in `x-goog-api-key` and never in the URL.
  - `outputDimensionality` is always sent, together with `taskType` when the row names one, inside each request's
    `embedContentConfig`.
  - Models without task types (gemini-embedding-2) get their prompts from the row's prefixes.
- All three are built from one input: the effective provider config, the model row and the decrypted secret. They
  share the base `RowProvider`, which keeps the secret in a `#private` field.
- Model names are checked per kind. Cloudflare names must match `^@cf/[a-z0-9-]+/[A-Za-z0-9._-]+$` with no `..`
  segment, and Gemini names must match `^[a-z0-9][a-z0-9.-]{0,79}$`. On top of that, `buildPath` refuses any request
  path whose parsed pathname differs from the expected string, so a name can never send the key to another endpoint.
  A config the class cannot use throws `ProviderConfigError` when the object is built.
- Every request first runs `assertOutboundUrl`, with a DNS lookup, against link-local and metadata addresses and
  against a key sent over plain http to a public host. Then it sends with `redirect: 'error'`, the caller's abort
  signal and the response caps. Errors are `ProviderError`s with sanitised text (ADR-0073).

## Consequences
- Three more vendors without new dependencies. The request and answer shapes live in a few small, testable classes,
  and the fake-`fetch` unit tests pin the exact URL, headers and body of each one.
- Every request does one DNS lookup for the destination check, which costs a few milliseconds per batch.
- Parts of the vendors' docs are unclear. bge-m3's parameter list shows `{query, contexts}` but its examples use
  `{text}`. Gemini's own reference now documents `embedContentConfig`, and the discovery document marks the top-level
  `taskType` and `outputDimensionality` fields as deprecated. Spoor follows the examples and the non-deprecated form.
  The manual live check before release (embedding-providers.md §15) must confirm Cloudflare bge-m3 with `text`,
  embeddinggemma-2, and Gemini at 768 with a batch of 100. A wrong body shape cannot park chunks: every request
  fails, nothing is proven, and the failure counts as systemic (ADR-0075).
- `openai_compatible` with a key over plain http to a public host needs `allow_plain_http`. LM Studio on a LAN
  address or a compose service name works without it.

## Alternatives considered
- **Vendor SDKs** (`@google/genai`, `cloudflare`, `openai`): rejected. They are large dependencies for one POST
  each. They hide redirects, timeouts and body sizes, which Spoor must control (§9.5). And their errors carry raw
  bodies, which would have to be cleaned anyway.
- **Cloudflare through its OpenAI-compatible endpoint** (`/ai/v1/embeddings`): rejected for the built-in kind. The
  native route documents `pooling` and the per-model bodies, and it covers every embedding model. An admin who
  prefers the compatible endpoint can still add it as an `openai_compatible` provider.
- **The key in the Gemini URL** (`?key=`): rejected. URLs end up in logs and error texts, and the header keeps the
  key out of both.
- **Percent-encoding the model name in the path:** rejected. Cloudflare's route takes a literal `@` and slashes.
  The per-kind patterns allow no character that needs encoding, and `buildPath`'s pathname check catches the rest.
