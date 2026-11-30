---
spoor_id: a7c48f80-d40a-4971-adbb-1535695bea2e
adr: 73
title: Provider errors carry a sanitised excerpt of the provider's message, shown in full to instance admins only
status: accepted
date: 2026-11-30
deciders: [ladislav.soukup@gmail.com]
tags: [embedding, security, observability]
anchors: [packages/server/src/modules/search/providers/errors.ts, packages/server/src/modules/search/providers/util.ts, packages/server/src/modules/search/health.ts, docs/design/search-and-digest.md, docs/design/embedding-providers.md]
---
# Provider errors carry a sanitised excerpt of the provider's message, shown in full to instance admins only

## Context
search-and-digest.md §2 said that a provider failure keeps "the status, never the body" (`remoteError`). That kept keys
and echoed input out of logs and `job_runs`, but it also threw away the one fact an operator needed. Ollama answers a
missing model with `model "x" not found, try pulling it first`, and Spoor logged `HTTP 404`. Raw `fetch` errors went
to the log with hosts, ports and IP addresses in their messages. Health is now stored per model tag and is shared by
every project on that tag (ADR-0075), and some servers echo input text in their 400 errors. The decision was made by the
owner, Ladislav Soukup, on 2026-11-30 (embedding-providers.md §3.6, §19.1 M1).

## Decision
We will refine the rule of `remoteError` to this: a short field of a JSON error, cleaned, for instance admins; never a
key, a host or arbitrary body bytes.

- Every provider throws `ProviderError {kind, status?, message, retryAfterMs?}` with `message = <kind>: <text>`. Raw
  `fetch` errors are turned into one before anything logs or stores them.
- For HTTP errors, the text comes only from the JSON fields `error`, `error.message`, `message` or `errors[0].message`.
  The body is read with a 64 KiB cap. When none of those fields is there, the text is the status line.
- For network errors, the text comes from `err.code` (or `err.cause.code`) through a fixed table, such as "connection
  refused" or "host not found". `err.message` is never used.
- The text is cleaned in this order:
  1. The provider's secrets, in raw, trimmed and URL-encoded form, become `[redacted]`.
  2. The base URL and host become `<provider id>`.
  3. These patterns become `[redacted]`: `Bearer …`, `sk-…`, `AIza…`, `key=`, `token=`, and opaque runs of 32 or more
     characters (except `sha256:` digests).
  4. Control characters are stripped.
  5. The text is cut to 300 characters.
- The cleaned message is stored in `embedding_model_health.last_error`, `chunks.embed_error`, the stats of `job_runs`
  and the run error. It is shown to instance admins only. Project members get the kind and a fixed text per kind.
  Audit `data` never holds a provider error.

## Consequences
- An operator sees the provider's own reason, such as `not_found: model "bge-m3" not found, try pulling it first`, and
  can act on it. The kinds map to fixed troubleshooting steps (operations.md, "Embeddings stay pending").
- Keys and hosts do not reach logs, `job_runs` or the database through error text.
- A provider can still put fragments of an input into a short error field, which is why the full message is for
  instance admins only.
- Only the base URL and host are replaced, not every URL. A provider message that names another host keeps that host.
- The redaction patterns may also hide harmless long identifiers in a message. The kind and the rest of the text are
  enough to act on.

## Alternatives considered
- **Keep the status only.** Rejected: operators could not tell a missing model from a bad request, and the reported bug
  stayed invisible.
- **Store the raw body for instance admins.** Rejected: bodies can carry keys, hosts and the full input text, and they
  are not bounded.
- **Show the message to every project member.** Rejected: health is per model tag and shared across projects, and
  echoed input could leak one project's text to another.
