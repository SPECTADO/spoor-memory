# Embedding providers, models and the embedding queue (0.10.0)

Status: design, 2026-11-30, revision 2 (after the security, compatibility and operations reviews; §19 lists how each
point was resolved). Agreed with the owner, Ladislav Soukup, on 2026-11-30 (release 0.10.0 requirements). The open
choices for the owner are in §20.

It extends [search-and-digest.md](search-and-digest.md) §2 (providers) and §3 (jobs), [data-model.md](data-model.md),
[api.md](api.md), [web-ui.md](web-ui.md), [auth-and-security.md](auth-and-security.md) and
[cleanup-and-jobs.md](cleanup-and-jobs.md) §4. Where this file and those disagree after 0.10.0 ships, those files are
updated to match this one (§17).

Paths are relative to `packages/server/src` unless they start with `packages/`, `docs/` or `e2e/`.

No new packages. Every provider is called with `fetch`; encryption uses `node:crypto`.

## 1. Goals and non-goals

Goals:

1. **The embedding queue always advances.** A failing chunk, a slow provider or a missing model never blocks the
   chunks behind it. Partial successes are kept. A chunk that keeps failing is parked where an admin can see it, and
   a provider-wide problem is never blamed on chunks.
2. **Embedding is observable.** For each provider and model: health, the last success, the last failure with the real
   (sanitised) error text, pending and parked counts per project and model, the failing chunks, throughput, and a
   `job_runs` row for every run that failed.
3. **Ollama is managed.** Spoor probes it (`/api/version`, `/api/tags`, `/api/ps`), pulls enabled models that are
   missing (at startup, from the periodic probe, when a model is enabled, and on "Pull again"), and shows
   reachability, version, models present, pull progress and loaded models on the Status page.
4. **More providers:** Cloudflare Workers AI (native API), Google Gemini, and a generic OpenAI-compatible provider
   (LM Studio, vLLM, OpenRouter, Mistral and others). `local`, `openai`, `voyage` and `ollama` stay.
5. **Instance admins configure providers in the web UI.** The config is stored in the database. Secrets are encrypted
   with a key from env and bound to the host they are sent to. Existing env vars keep working and lock the fields
   they set.
6. **Each project chooses a provider and model** from the models the admin enabled, or follows the provider's
   default. A catalog of known models gives dims, input limits, prompts and the family for the dedupe and recall
   defaults. Admins can add custom models, and their dims are found by a test embed.
7. **The project lists show each project's model** and its re-embed, pending and parked state (`/projects` cards and
   `/admin/projects`).
8. **Upgrading from 0.9.1 needs no action.** An instance configured by env behaves as before: the same tags, the same
   prompts, the same default. The two exceptions (the compose default of `SPOOR_EMBEDDING_DEFAULT`, auto-pull) are in
   the upgrade notes (§14).

Non-goals (0.10.0):

- No new env vars per new provider. Cloudflare, Gemini and OpenAI-compatible providers are configured in the UI only.
  An OpenAI-compatible provider without a key needs no secrets key. The one new provider env var is
  `SPOOR_OLLAMA_AUTO_PULL`, for an existing provider (§8.2).
- No per-project provider credentials. Credentials are instance-wide.
- No async or batch-queue APIs (Gemini `asyncBatchEmbedContent`, Cloudflare `requests[]`). Only synchronous calls.
- No allow-list for provider URLs. The instance admin is trusted; link-local and metadata addresses are blocked
  (§9.5).
- Prompts and options of an existing model cannot be edited (§6.3). Another prompt means another model.
- No multimodal embeddings, and no client-side Matryoshka truncation for servers that ignore `dimensions`.
- No automatic switch to another provider when one is down. A project's model changes only when an admin changes it.
- No bulk "move these projects to model X" action. The `model_in_use` dialog links to each project's settings.
- No "semantic search is degraded" flag in MCP or CLI search responses. It is a candidate for a later release.
- The queue constants (`PARK_AT`, batch sizes, timeouts) are fixed in code, not tunable by env. The way back from a
  bad release is the `pre-update` backup, as for every release with a migration.

## 2. Root cause of "Ollama embeddings stay pending forever"

Confirmed by reading the code:

- `embedPending` (modules/search/jobs.ts:92-138) starts every run with `lastId = 0`. It reads batches of 64 rows of a tag
  (`PENDING_BATCH_REMOTE`) and **`break`s out of the tag on the first failed batch**. The next run, a minute later,
  reads the same lowest-id 64 rows again. When those 64 rows fail every time, no later chunk of the tag is ever tried:
  a **head-of-line block**.
- The usual trigger is the timeout. `withTimeout(provider.embedPassages(64 texts), EMBED_TIMEOUT_MS = 20 s)`
  (modules/search/service.ts:53) covers the whole batch. `OllamaProvider.embedPassages` sends it as two sequential
  32-input requests (ollama.ts:89-95). Ollama on a CPU cannot embed 64 chunks in 20 s, so the whole batch is
  thrown away, even when the first request had already succeeded. `withTimeout` does not cancel the work either, so
  Ollama keeps computing vectors that nobody reads.
- Other triggers: the model was never pulled (HTTP 404), the URL is wrong from inside the container (connection
  refused), the model's width does not match `SPOOR_OLLAMA_EMBED_DIMS`, an input over the model's window with
  `truncate: false`, or a tag for which this instance has no provider (`skipped_tags`, silently).
- Why nobody saw it:
  - `OllamaProvider.ready()` is a no-op, so the status said `ok`.
  - `remoteError` (providers/util.ts:103-105) drops the response body, so Ollama's own message (for example
    `model "x" not found, try pulling it first`) is lost.
  - A run in which every batch failed returns `{embedded: 0, failed: n}`. `embedPendingHandler`
    (modules/jobs/search-jobs.ts:29) only looks at `embedded` and `remaining` (and `remaining` is never set), so no
    `job_runs` row is written (`recordOnlyWithWork`), and `job_locks.last_status` stays `ok`. The failure is in the
    server log only.
- The re-embed job has the same weakness: `rebuildItemChunks` embeds 16 items' chunks under one 20 s timeout and
  stores them as pending on failure (jobs.ts:196-232). Those chunks then wait behind the same block.
- Pre-existing, related: `ensureHnswIndex` is called only from the re-embed job (jobs.ts:310). A project created
  directly on a non-local tag gets no HNSW index, so its vector search is a sequential scan (§6.3 fixes it).

## 3. The embedding queue (fix design)

### 3.1 Principles

- **One background embedding path.** `embed-pending` is the only job that calls a provider in the background. The
  re-embed job only re-chunks (it writes the target model's chunks with NULL vectors) and nudges `embed-pending`.
  The write path still embeds inline when it can (ADR-0027 unchanged), and stores pending chunks when it cannot.
- **Failures are classified** (§3.3). A provider-level failure (unreachable, auth, model missing, rate limit) backs off
  the model and never counts against a chunk. An input-level failure is narrowed down by bisection.
- **Blame needs proof.** An input-level failure counts against a chunk only when the same tag had a successful request
  in the same run. When none did, one embed of a fixed short probe text (`PROBE_TEXT`, written nowhere) decides: if it
  succeeds, that is the proof and the failed chunks are blamed; if it fails too, the failure is **systemic**: the model
  backs off and no chunk gets an attempt. So a wrong request format, an unsupported field or a slow, cold provider
  never parks the backlog, and a poison chunk that is the only due row of its model (or the head of a size-1 batch)
  is still blamed, moved back and parked instead of backing the model off for ever.
- **Per-chunk state** (attempts, next attempt time, last error) moves a failed chunk behind the others. After 8 blamed
  attempts, or at once for an input over the model's window, it is **parked**: it is not tried again until an admin
  retries it or a request-relevant setting of its provider changes.
- **The timeout is per request** and scaled to the provider and the batch size. It aborts the `fetch`. A timeout is
  never bisected: it halves the batch size for later requests and ends the tag's turn in this run, so a stuck
  provider is not sent more work.
- **Partial successes are kept.** Every successful request is written at once. A request is all or nothing, so a
  failed request loses only its own inputs.
- **Models share the run by time.** The next request goes to the model that has used the least request time in this
  run, so a slow Ollama does not hold back a fast model.
- **Fresh writes go first.** Chunks from the write path and imports are due at `-infinity`. Re-embed chunks are due at
  the time they were written, so a re-embed backlog does not delay new memories of the same model.

### 3.2 Per-chunk state (migration 0014, §5)

`chunks` gets three columns. They only mean something while `embedding IS NULL`:

| column | type | meaning |
|---|---|---|
| `embed_attempts` | `smallint NOT NULL DEFAULT 0` | blamed input-level failures of this chunk so far |
| `embed_next_at` | `timestamptz NOT NULL DEFAULT '-infinity'` | not tried before this time; `'infinity'` = parked |
| `embed_error` | `text NULL` | the sanitised error of the last failure (§3.6), at most 300 characters (capped in code; no CHECK, so the migration does not scan `chunks`) |

- A chunk is **due** when `embedding IS NULL AND embed_next_at <= now()`.
- A chunk is **parked** when `embedding IS NULL AND embed_next_at = 'infinity'`. Parking writes `'infinity'`, so parked
  rows sort to the end of the index and are never read by the due query.
- The item write path deletes and inserts an item's chunks, so new text always starts with a clean state.
- Rows written by the re-embed job get `embed_next_at = now()` (fresh writes keep `-infinity`, §3.1).
- "Retry" sets `embed_attempts = 0, embed_next_at = '-infinity', embed_error = NULL`.

Indexes:

- `chunks_pending_idx` becomes `(model, embed_next_at, id) WHERE embedding IS NULL`, the order in which the job reads.
- New `chunks_pending_project_idx (project_id, model) WHERE embedding IS NULL`, for the per-project counts of the
  project lists (§10.2).

Chunk backoff after blamed failure number `a` (1 to 7): `embed_next_at = now() + min(2^a minutes, 6 h)`, that is 2, 4,
8, 16, 32, 64 and 128 minutes. The 8th blamed failure parks the chunk. A poison chunk is parked **at the earliest**
about 4.5 hours after its first failure. Retried chunks sort after fresh ones, and a run can end before reaching them,
so it can take longer.

### 3.3 Error classes

Every provider throws `ProviderError {kind, status?, message, retryAfterMs?}` (new in providers/errors.ts). The
`message` is sanitised (§3.6). Raw `fetch` errors are never logged or stored; they are turned into a `ProviderError`
first. Classes:

| kind | typical cause | level | what the job does |
|---|---|---|---|
| `unreachable` | DNS, connection refused or reset, TLS (built from `err.code` only, §3.6) | provider-wide | backoff of every model of the provider |
| `auth` | 401, 403; Gemini 400 with reason `API_KEY_INVALID`; Cloudflare error code 10000 | provider-wide | as `unreachable` |
| `secret_unavailable` | the stored secret cannot be decrypted (§9) | provider-wide | as `unreachable`; no request is sent |
| `not_found` | 404: Ollama model not pulled, unknown Cloudflare model | model | model backoff; Ollama: queue a pull when auto-pull applies (§8.2) |
| `rate_limited` | 429 | model | model backoff of at least `Retry-After`; the tuner halves (token-per-minute limits) |
| `dims_mismatch` | every vector has the same wrong width | model | model backoff; the message gives the width received |
| `model_changed` | the Ollama digest differs from the one stored on the model row (§8.3) | model | no request is sent until an admin decides |
| `timeout` | our per-request abort fired; 408, 504 | adaptive | halve the batch size, end the tag's turn; never bisected (§3.4) |
| `too_long` | the provider says the input exceeds the context window (Ollama `input length exceeds`, OpenAI `maximum context length`, Gemini/Cloudflare equivalents) | input | at size 1 and proven: park at once |
| `bad_input` | 400, 413, 422; Cloudflare `success:false` with another code | input | bisect; blame needs proof |
| `server` | 500, 502, 503 | input | as `bad_input` |
| `bad_response` | 200 with wrong count, missing vectors, bad JSON, or a body over its size cap | input | as `bad_input` |

An abort that came from the job's own signal (shutdown, lost lease) is not a `ProviderError`. It becomes `Stop`, is
never recorded as a failure, and never changes the tuner.

**Model backoff** (per tag, stored in `embedding_model_health`): after consecutive provider-level failure `f`,
`backoff_until = now() + max(min(2^(f-1) minutes, 30 min), retryAfterMs)`. A provider-wide failure sets this on every
enabled model of the provider. These clear it:

- a successful request of the tag, from the job **or inline** (a success proves the model works);
- a change to a request-relevant setting of the provider (§6.4), a successful pull, a successful "Test connection";
- "Retry" for that model.

### 3.4 The algorithm

`embedPending(deps, ctx)` in modules/search/jobs.ts, replacing the current loop:

```
PARK_AT = 8
stats = {embedded, requests, failed, parked, timeouts, systemic, remaining,
         by_tag: {}, provider_errors: {}, skipped_tags: [], backoff_tags: []}
registry.refreshIfStale()                          // §6.5: one cheap generation check
tags = SELECT model FROM chunks WHERE embedding IS NULL AND embed_next_at <= now() GROUP BY model ORDER BY model
active = []
for tag in tags:
  p = registry.byTag(tag)
  if !p:                               stats.skipped_tags += tag;  health.noProvider(tag); continue
  if p.state != 'ok':                  stats.skipped_tags += tag;  continue        // pulling, model_changed, ...
  if health.backoffUntil(tag) > now:   stats.backoff_tags += tag;  continue
  active += tag; used[tag] = 0; proven[tag] = false

while active not empty:
  tag = the active tag with the smallest used[tag]           // time-fair (§3.1)
  p = registry.byTag(tag); if !p: drop tag; continue          // the config may have been reloaded
  n = tuner.size(tag)
  t = p.timeoutMs(n), or p.coldTimeoutMs when health.lastOkAt(tag) is unset or older than 10 min
  while n > 1 and now + t > ctx.deadline: n = floor(n / 2); t = p.timeoutMs(n)
  if now + t > ctx.deadline: drop tag; continue                // does not fit in the budget; rows stay due
  rows = SELECT id, text FROM chunks
         WHERE embedding IS NULL AND model = tag AND embed_next_at <= now()
         ORDER BY embed_next_at, id LIMIT n
  if rows empty: drop tag; continue
  outcome = embedBatch(p, tag, rows)                           // below
  used[tag] += outcome.elapsedMs
  if outcome.stopTag: drop tag
stats.remaining = count of due rows of tags that have a usable provider and no backoff
```

`request(p, tag, rows)`: one HTTP request. Before it: `guard(ctx)` (abort, deadline) and `renew(ctx)` (the lease).
The signal is `AbortSignal.any([ctx.signal, AbortSignal.timeout(t)])`. A success writes the vectors
(`UPDATE ... WHERE embedding IS NULL`, clearing `embed_error`), calls `health.success`, `tuner.success`, and sets
`proven[tag] = true`.

`embedBatch(p, tag, rows)`:

```
embedBatch(p, tag, rows):
  try request(p, tag, rows); return ok
  catch Stop: rethrow                                          // shutdown or lost lease; nothing recorded
  catch err:
    switch level(err.kind):
      provider, provider-wide, model:
        health.providerFailure(tag or provider, err); stats.provider_errors[tag] = err.message
        return stopTag
      adaptive (timeout):
        stats.timeouts++; tuner.timeout(tag)                   // halve for later requests
        if rows.length == 1 and proven[tag]: blame(rows[0], err)
        else if rows.length == 1: tuner.boostTimeout(tag)      // slow, not broken: longer timeout next time
        return stopTag                                         // no more requests to this tag in this run
      input (too_long, bad_input, server, bad_response):
        unproven = []                                          // leaf failures waiting for proof
        bisect(p, tag, rows, err, unproven)                    // ended early (timeout, provider error, deadline):
                                                               //   if proven[tag]: blame the unproven; stopTag
        if !proven[tag]: probe(p, tag)                         // embed PROBE_TEXT, write nothing; a success
                                                               //   sets proven[tag]; a provider/model failure or
                                                               //   timeout is handled as above: stopTag
        if proven[tag]: for (row, e) in unproven: blame(row, e)
        else: health.providerFailure(tag, systemic(err)); stats.systemic++; return stopTag
        return ok

bisect(p, tag, rows, err, unproven):
  if rows.length == 1:
    if proven[tag]: blame(rows[0], err) else unproven += (rows[0], err)
    if 3 leaf failures of this tag in a row with no success between: throw Systemic   // stop splitting
    return
  for half in halves(rows):                                    // left, then right
    try request(p, tag, half)
    catch Stop: rethrow
    catch e of level input: bisect(p, tag, half, e, unproven)
    catch e (any other level): handled as in embedBatch; end the bisection

blame(row, err):
  attempts = row.attempts + 1
  next = 'infinity' if err.kind == 'too_long' or attempts >= PARK_AT
         else now() + least(2^attempts minutes, 6 hours)
  UPDATE chunks SET embed_attempts = attempts, embed_next_at = next, embed_error = err.message
  WHERE id = row.id AND embedding IS NULL
  stats.failed++; if next == 'infinity': stats.parked++; log warn once per tag per run
```

`Systemic` thrown by `bisect` is caught in `embedBatch`. After a success of the tag in the run it backs the model off:
no attempts for the leaves that were not proven, `stopTag`; leaves that failed after the success were already blamed.
With nothing proven the probe decides, as in the unproven branch; when the probe works the leaves are blamed and the
tag's turn still ends (`stopTag`), so at most three chunks are charged per run on that evidence.

Bounds and timing:

- A batch of `n` rows makes at most `2n - 1` requests, and stops after 3 failed leaves in a row.
- No request starts unless it can finish before the run's deadline (4 minutes). The lease is 5 minutes and is renewed
  before every request, so a request never outlives the lease and another process never works the same rows.
- The rows not reached stay due.
- The write keeps `WHERE embedding IS NULL`, so a chunk replaced by an item edit meanwhile is simply not updated.

### 3.5 Timeouts and batch sizes

Each provider object gets `batch: {initial, max}`, `timeoutMs(n)`, `coldTimeoutMs` (the first request after an idle
period, when the model may need loading) and `testTimeoutMs` (the test embed of §6.3). Defaults by kind (design
constants in each provider class; a catalog entry may lower `batch.max`):

| kind | initial | max | `timeoutMs(n)` | `coldTimeoutMs` | `testTimeoutMs` |
|---|---|---|---|---|---|
| `local` | 16 | 16 | 20 s (unchanged; the local queue is serial, ADR-0029) | 60 s (ONNX load) | 60 s |
| `ollama` | 8 | 32 | 15 s + 1.5 s × n, at most 180 s | 120 s | 120 s |
| `openai`, `voyage` | 64 | 128 | 30 s + 0.25 s × n, at most 90 s | = `timeoutMs` | 60 s |
| `gemini` | 32 | 100 | 30 s + 0.25 s × n, at most 90 s | = `timeoutMs` | 60 s |
| `cloudflare` | 32 | 100 | 30 s + 0.25 s × n, at most 90 s | = `timeoutMs` | 60 s |
| `openai_compatible` | 16 | 64 | 15 s + 1 s × n, at most 120 s (often a local GPU or CPU server) | 120 s | 120 s |

`embedPassages(texts, {signal})` sends **exactly one request** when `texts.length <= batch.max`. The job never asks for
more than `batch.max`, so one job batch is one HTTP request. Inline callers (the write path, the item preview) may
still pass more; the provider then splits as today and the signal covers all of its requests.

`BatchTuner` (new, modules/search/tuner.ts), in memory per process and per tag:

- `size(tag)` starts at `batch.initial`.
- `timeout(tag)`: `size = max(1, floor(size / 2))`; the success streak goes back to 0. A `rate_limited` failure does
  the same.
- `boostTimeout(tag)`: multiplies the tag's timeouts by 2, up to the kind's cap. A success streak of 3 brings the
  factor back down by half, to at least 1.
- `success(tag, ms, timeoutMs)`: when `ms < 0.4 × timeoutMs`, the streak goes up. After 3 in a row,
  `size = min(batch.max, size × 2)` and the streak goes back to 0.
- The current size is written to `embedding_model_health.batch_size`, for display only. A restart learns it again in
  a few batches.

The **query** timeout stays `EMBED_TIMEOUT_MS = 20 s` (a search must answer). The inline write path keeps its 20 s
budget too, but now passes an abort signal. When the model is in backoff (§3.3), the write path skips the call and
stores pending chunks at once, so writes do not wait 20 s each while a provider is down. The process reads the
backoff from `embedding_model_health`, cached for 10 s.

Inline results update health in memory and are flushed at most every 10 s per tag; a failure is written at once.
An inline success clears the backoff (§3.3). An inline failure updates `last_error` only, never the backoff or a
chunk's attempts. Only the job decides those.

### 3.6 Error text

`ProviderError.message` = `<kind>: <provider text>`.

- For HTTP errors, `<provider text>` comes from the response body only from these JSON fields: `error` (string),
  `error.message`, `message`, `errors[0].message` (Cloudflare), or else the HTTP status line. The body is read with a
  64 KiB cap (§9.5).
- For network errors, the text is built from `err.code` (or `err.cause.code`) only, from a fixed table:
  `ECONNREFUSED` = "connection refused", `ENOTFOUND` = "host not found", `ECONNRESET`, `ETIMEDOUT`,
  `CERT_HAS_EXPIRED`, `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `DEPTH_ZERO_SELF_SIGNED_CERT`, anything else "network
  error". `err.message` and `cause.message` (which carry hosts, ports and IPs) are never used.

The text is cleaned in this order:

1. **Secrets first, on the raw text:** the provider's stored secret and, during "Test connection", the submitted one,
   each in its raw, trimmed and URL-encoded form, become `[redacted]`.
2. Patterns become `[redacted]`: `Bearer\s+\S+`, `sk-[A-Za-z0-9_-]{8,}`, `AIza[0-9A-Za-z_-]{20,}`, `key=[^&\s]+`,
   `token=[^&\s]+`, and any opaque run `[A-Za-z0-9_-]{32,}` that is not preceded by `sha256:` (this covers Cloudflare
   and Mistral keys, which have no prefix).
3. The provider's base URL, and its host, become `<provider id>`. The URL and `scheme://host` are replaced wherever
   they occur; the host (`name:port`) and the bare hostname only as a whole host token (not inside a word or another
   host name), so a short compose service name such as `o` or `embed` does not cut into "model" or "embedding".
4. Control characters are stripped and whitespace collapsed.
5. The result is cut to 300 characters.

Examples: `not_found: model "bge-m3" not found, try pulling it first`, `unreachable: connection refused`,
`timeout: no answer within 27 s for 8 inputs`, `dims_mismatch: the model returned width 1024, the model is set to 768`.

**Who sees it** (ADR-0073): health is stored per tag and shared by every project on that model, and some servers echo
input text in 400 errors. So the message is shown to **instance admins only** (the Embedding and Status pages, the
Failures tab, `job_runs`). Project members get `{kind, at}` and a fixed text per kind, such as "The embedding service
cannot be reached" or "The embedding model is missing on the server" (§10.2). Audit `data` never holds a provider
error.

This changes the rule of `remoteError` (search-and-digest.md §2: "the status, never the body"). The new rule is: "a
short field of a JSON error, cleaned, for instance admins; never a key, a host or arbitrary body bytes".

### 3.7 Run recording

- `embedPendingHandler` calls `markWork()` when `embedded`, `failed`, `systemic`, `remaining` or `provider_errors` is
  non-empty. A run that only skipped tags in backoff writes no row, so a provider that is down shows one row per
  backoff attempt, not one per minute.
- The handler throws `JobError('embedding failed: <first tag>: <first message>', stats)` only when the run embedded
  nothing **and** had a provider-level or systemic failure. The run then gets `status = 'error'`,
  `job_locks.last_status = 'error'` and the message, which the Jobs page already shows.
- A run that only blamed or parked chunks stays `ok` (a poison chunk must not paint the job red for hours). The
  failures are in `stats` and on the Failures tab.
- `stats.by_tag[tag] = {embedded, failed, requests, ms}` feeds the throughput (§12).

### 3.8 Re-embed (ADR-0065)

- `rebuildItemChunks` stops calling the provider. It writes the target model's chunks with NULL vectors and
  `embed_next_at = now()` in the same transaction as today, then `reembed` enqueues `embed-pending`.
- **Cut-over** happens when no item is missing a target chunk, every target chunk is either embedded or parked, and the
  target model is not in backoff. A parked chunk of the active model only lacks a vector; full-text search still finds
  its item. The re-embed stats and the UI report `parked`.
- **Progress** is counted in chunks: `target_pending` (NULL target chunks that are not parked) and `target_total`.
  Items without a target chunk (`remaining`) drop to 0 within a minute or two, so they no longer drive the bar.
  `remaining` stays in the API for compatibility.
- The provider check at the start of each project (`no_provider`) stays. A target model whose provider exists but is in
  backoff keeps its project waiting, and the Status page says why.
- The local model also goes through `embed-pending` now. The cost is a minute's delay at most (the nudge runs the job a
  second later). This removes a second, weaker copy of the embedding loop.

### 3.9 Other fixes in the same slice

- `prepareForTag` uses `dimsOfTag(tag)` when no provider exists (the `?? 1` fallback goes). Migration 0014 repairs
  pending rows whose `dims` disagree with their tag (§5).
- The `dims = provider.dims` filter in the pending query goes, because the tag encodes the dims.
- `ctx.projectIds` hints stay ignored. Every tag is served in turn anyway.

## 4. Provider abstraction

### 4.1 Interface (ports.ts)

`EmbeddingProvider` is now one **enabled model on one configured provider**. The name stays, to keep the churn small;
the doc comment says what it is.

```ts
export type ProviderKind = 'local' | 'openai' | 'voyage' | 'ollama' | 'cloudflare' | 'gemini' | 'openai_compatible'

export interface EmbedOptions { signal?: AbortSignal }

export interface EmbeddingProvider {
  /** The provider id (`local`, `ollama`, `lmstudio`): the tag prefix and `settings.embedding.provider`. */
  readonly name: string
  readonly kind: ProviderKind
  /** Chunk text leaves the process (every kind but `local`). */
  readonly remote: boolean
  /** Self-hosted (`ollama`, `openai_compatible` on a private or loopback host) or vendor; for UI warnings. */
  readonly hostClass: 'builtin' | 'self_hosted' | 'vendor'
  readonly model: string
  readonly variant: string
  readonly dims: number
  /** `${name}:${model}${variant ? '@' + variant : ''}/${dims}`; stored in `chunks.model`. Read model and variant
   *  from the row, never by parsing the tag. */
  readonly tag: string
  readonly maxInputTokens: number
  readonly batch: { initial: number; max: number }
  readonly coldTimeoutMs: number
  readonly testTimeoutMs: number
  timeoutMs(inputs: number): number
  ready(): Promise<void>
  countTokens(text: string): number
  embedQuery(text: string, opts?: EmbedOptions): Promise<Float32Array>
  embedPassages(texts: string[], opts?: EmbedOptions): Promise<Float32Array[]>
}

export interface EmbeddingRegistry {
  /** A random id, replaced on every config change; compared with `!==` (§6.5). */
  readonly generation: string
  /** The instance default model (new projects, `_shared`). May be unusable (pending), never silently replaced. */
  readonly defaultProvider: EmbeddingProvider
  /** The provider's default model (`settings.embedding.provider` without `model`). */
  byName(providerId: string): EmbeddingProvider | undefined
  byTag(tag: string): EmbeddingProvider | undefined
  /** Every enabled model, usable or not (state on each). */
  list(): EmbeddingProvider[]
  /** The model a project's stored settings name (§10.3); undefined when it is not enabled. */
  forSettings(stored: unknown): EmbeddingProvider | undefined
}
```

`ready()` stays a readiness gate for the default model only when it is `local` (loading the ONNX model). Every
remote `ready()` checks only that the provider has the secret it needs (no network call). A remote provider that is
down must not make `/healthz` fail. Its health is shown on the Status page instead.

Each provider object keeps its decrypted secret in a `#private` field, so `JSON.stringify` and pino never serialise
it.

### 4.2 Classes

`modules/search/providers/`:

| file | class | notes |
|---|---|---|
| `local.ts` | `LocalE5Provider` | unchanged, plus `batch` and the timeouts |
| `openai-compatible.ts` | `OpenAICompatibleProvider` | `POST {base}/embeddings`; used by kinds `openai` (fixed base URL) and `openai_compatible`. Replaces `OpenAIProvider` in remote.ts |
| `remote.ts` | `VoyageProvider` | unchanged request; error classes |
| `ollama.ts` | `OllamaProvider` | prompts from the model row; optional `dimensions`; optional bearer key |
| `cloudflare.ts` | `CloudflareProvider` | new (§4.3) |
| `gemini.ts` | `GeminiProvider` | new (§4.3) |
| `errors.ts` | `ProviderError`, `classifyHttp`, `classifyNetwork`, `sanitizeProviderText` | shared by all |
| `http.ts` | `readCapped(res, limit)`, `assertOutboundUrl(url)`, `buildPath(prefix, segments)` | size caps and URL checks (§9.5) |
| `registry.ts` | `DynamicEmbeddingRegistry`, `buildProvider(row, provider, secret)` | §6 |

A provider object is built from three inputs: the effective provider config (env over DB, §7), the model row, and the
decrypted secret. It holds no reference to the database.

Prompts move from the code table in ollama.ts to the model row (`query_prefix`, `passage_prefix`), filled from the
catalog (§6). The `PROFILES` table becomes catalog entries. **Catalog lookup for kind `ollama` matches on
`ollamaModelFamily(model)`** exactly as `PROFILES` does today, so `embeddinggemma:300m`, `embeddinggemma:latest` and
`hf.co/org/EmbeddingGemma:300m` all get the embeddinggemma prompts and `maxInputTokens`. A custom Ollama model with no
family match gets no prompt and 512 tokens, as today. `ollamaModelFamily` moves to `@spoor/shared` with the catalog.

### 4.3 Request and response mapping per provider

All requests: `content-type: application/json`, `redirect: 'error'`, the job's signal, the URL checks and response
caps of §9.5. Every vector is checked for count and width, then L2-normalised. Input order is kept (sorted by `index`
where the API returns one). Success bodies are read with the cap `inputs × dims × 24 B + 64 KiB`.

**local**: unchanged (search-and-digest.md §2).

**ollama** (docs: <https://docs.ollama.com/api/embed>, <https://docs.ollama.com/api/errors>):

- `POST {base_url}/api/embed`
- Body: `{model, input: string[], truncate: false, keep_alive?: config.keep_alive}`, plus `dimensions: <dims>` only when
  the model row has `options.send_dimensions` (catalog entries of Matryoshka models, such as embeddinggemma at 512).
  `truncate` defaults to `true` in Ollama, so Spoor keeps sending `false`. An overlong input must fail (`too_long`),
  not lose its tail, and the chunker's limits keep that rare.
- Header `authorization: Bearer <secret>` only when a key is configured (Ollama behind an authenticating proxy, or
  ollama.com).
- `keep_alive` `-1` and `0` are sent as JSON numbers: Ollama reads a string as a Go duration, which needs a unit, so
  the string `"-1"` would be refused. Durations such as `30m` are sent as strings. (S3b)
- The provider object is built from the provider config, the model row (`ModelRowInput` in
  `providers/model-input.ts`, Drizzle's field names, so a selected row passes as it is) and the secret. The 0.9.1
  env shape (`{baseUrl, model, dims}`) still works until S4a switches the registry: it takes the row from
  `catalogModelRow(kind, model, dims)` and skips the per-request destination check. (S3b)
- Response 200: `{model, embeddings: number[][], total_duration, load_duration, prompt_eval_count}`. Spoor uses
  `embeddings`, and logs `load_duration` at debug level (a cold load explains a slow first batch).
- Errors: JSON `{"error": "..."}` with 400, 404 (model missing), 429, 500, 502.

**openai** and **openai_compatible** (OpenAI docs: <https://platform.openai.com/docs/api-reference/embeddings>):

- `POST {base_url}/embeddings`. The `openai` base URL is fixed at `https://api.openai.com/v1`. For
  `openai_compatible` the admin enters it: `http://lmstudio:1234/v1`, `https://openrouter.ai/api/v1`,
  `https://api.mistral.ai/v1`, a vLLM server's `/v1`.
- Header `authorization: Bearer <key>`. The key is optional for `openai_compatible`.
- Body: `{model, input: string[], encoding_format: 'float'}`, plus `dimensions` when `options.send_dimensions` (default
  on for OpenAI `text-embedding-3*`, off for custom models).
- Response: `{data: [{index, embedding: number[]}], usage?}` (the existing `parseVectors`).
- Provider option `send_encoding_format` (default true): some servers refuse unknown fields. "Test connection" tries
  again once without it after a 400 and tells the admin to turn it off. (A wrong setting can no longer park chunks:
  every request fails, nothing is proven, so the failure is systemic, §3.4.)
- Errors: `{error: {message, type, code}}`.

**voyage**: unchanged request (`input_type: query | document`, `output_dimension`). Only its errors become
`ProviderError`. Catalog entries for Voyage are checked against <https://docs.voyageai.com/reference/embeddings-api>
when the slice is built.

**cloudflare** (Workers AI native REST; docs: <https://developers.cloudflare.com/workers-ai/models/bge-m3/>,
<https://developers.cloudflare.com/workers-ai/models/bge-base-en-v1.5/>,
<https://developers.cloudflare.com/workers-ai/models/embeddinggemma-2/>,
<https://developers.cloudflare.com/workers-ai/models/qwen3-embedding-0.6b/>):

- `POST https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/run/{model}`. `model` is the full id, such as
  `@cf/baai/bge-m3`. It must match `^@cf/[a-z0-9-]+/[A-Za-z0-9._-]+$` with no `..` segment (zod and a DB CHECK, §5).
  The pattern allows no character that needs encoding, so the path is built from the segments as they are, and
  `buildPath` checks that the resulting `URL.pathname` equals the expected string. A model name can therefore never
  send the token to another Cloudflare endpoint.
- Header `authorization: Bearer <api token>`. The token needs the Workers AI permission.
- `account_id` must match `^[0-9a-f]{32}$`.
- The body depends on the model (`options.request_format` on the model row):
  - `text` (BGE family, `qwen3-embedding-0.6b`, `plamo-embedding-1b`): `{text: string[]}`, plus `pooling: 'cls'` when
    the model row has `options.pooling = 'cls'` (BGE v1.5 only). Cloudflare says cls and mean vectors are not
    compatible, so the pooling is the tag's **variant** (`@cls`). bge-m3's schema documents `{query, contexts:
    [{text}]}`, but its examples use `{text: [...]}`, so Spoor sends `text`. The first live test of the slice must
    confirm this; if it fails, bge-m3 gets `request_format: 'contexts'`. A wrong format no longer parks chunks
    (§3.4).
  - `input` (`@cf/google/embeddinggemma-2`): `{input: string[]}`, plus `dimensions` (128, 256, 512 or 768) when
    `options.send_dimensions`, with the embeddinggemma prompts inside the text (Cloudflare's own example prefixes
    `task: search result | query: ` and `title: ... | text: `).
- The response envelope is `{success: boolean, errors: [{code, message}], messages, result}`. The parser accepts
  `result.data: number[][]` (with `result.shape: [n, dims]`) and `result.data: [{embedding: number[]}]` (OpenAI-like,
  with `usage`), the two shapes the docs show. (Checked on 2026-11-30: the embeddinggemma-2 page documents
  `{input, dimensions, encoding_format}` and the OpenAI-like `data`; the bge-m3 page lists `{query?, contexts}` as
  parameters but uses `{text: [...]}` in every example; the qwen3 page also lists `queries`, `instruction` and
  `documents`. Spoor sends `text` with the row's query prefix.) `success: false` is an error even with HTTP 200 (code 10000 is `auth`,
  a context-length message is `too_long`, anything else `bad_input`).
- `truncate_inputs` is not sent (default false: an overlong input fails, as with Ollama).
- `@cf/google/embeddinggemma-300m` is deprecated by Cloudflare on 2026-11-20 and is **not in the catalog**;
  `@cf/google/embeddinggemma-2` (768 dims, 8,192-token window) takes its place. An admin can still add it as a custom
  model.

**gemini** (Generative Language API; docs: <https://ai.google.dev/gemini-api/docs/embeddings>, which redirects to
<https://aistudio.google.com/docs/embeddings>, and <https://aistudio.google.com/api-reference/embeddings>):

- `POST https://generativelanguage.googleapis.com/v1beta/models/{model}:batchEmbedContents`. `model` must match
  `^[a-z0-9][a-z0-9.-]{0,79}$` (zod and a DB CHECK), and `buildPath` checks the pathname as for Cloudflare.
- Header `x-goog-api-key: <key>`. The key is never put in the URL.
- Body:

  ```json
  {"requests": [{"model": "models/gemini-embedding-001",
                 "content": {"parts": [{"text": "..."}]},
                 "taskType": "RETRIEVAL_DOCUMENT",
                 "outputDimensionality": 768}]}
  ```

  As built (S3a): `taskType` and `outputDimensionality` go in each request's `embedContentConfig` object. The API's
  discovery document (revision 20261130) marks the same fields at the top level of `EmbedContentRequest` as
  deprecated. If a server ignored the object, the answer would be 3072 wide, and the test embed would report it as
  `dims_mismatch`.

  `gemini-embedding-001` uses `taskType` `RETRIEVAL_QUERY` for queries and `RETRIEVAL_DOCUMENT` for passages.
  `gemini-embedding-2` does not support a task type: the task goes into the text, with the embeddinggemma-style
  prompts the docs give (`task: search result | query: `, `title: none | text: `). `outputDimensionality` is always
  sent, because the default is 3072, which is more than the 2000 Spoor's vector columns allow (ADR-0003).
- Response: `{embeddings: [{values: number[]}]}`, in request order. Vectors of `gemini-embedding-001` below 3072 are
  not normalised by Google; Spoor normalises every vector anyway.
- Batch limit: the docs give none. Spoor uses `batch.max = 100` until the slice's live test confirms or corrects it.
- Errors: `{error: {code, message, status, details}}`. 400 with `details[].reason = API_KEY_INVALID` is `auth`, and
  429 `RESOURCE_EXHAUSTED` is `rate_limited`.

### 4.4 Token counting

Only the local model has a tokenizer. The remote rule stays: `ceil(chars / 3)` for windows of at least 2048 tokens,
and the conservative `fallbackCount` below that, so a chunk always fits (search-and-digest.md §2). The chunk sizes
(`MAX = 400`) do not depend on the provider.

## 5. Data model (migrations 0014 and 0015)

Two migrations, so that the queue fix can ship without the provider tables (§18, §20 Q1). Both are hand-edited after
`pnpm db:generate`, so `meta/_journal.json` and the snapshots get their entries; migrate.ts and the schema-newer guard
(ADR-0061) read the journal, and a missing entry means the SQL never runs.

`0014_embedding_queue.sql`:

```sql
-- 1. per-chunk embedding state (ADR-0075); constant defaults, no CHECK: no table rewrite or scan
ALTER TABLE chunks
  ADD COLUMN embed_attempts smallint NOT NULL DEFAULT 0,
  ADD COLUMN embed_next_at  timestamptz NOT NULL DEFAULT '-infinity',
  ADD COLUMN embed_error    text;
DROP INDEX chunks_pending_idx;
CREATE INDEX chunks_pending_idx ON chunks (model, embed_next_at, id) WHERE embedding IS NULL;
CREATE INDEX chunks_pending_project_idx ON chunks (project_id, model) WHERE embedding IS NULL;

-- 2. repair pending rows stored with the `dims = 1` fallback (§3.9)
UPDATE chunks SET dims = substring(model FROM '/(\d{1,4})$')::smallint
WHERE embedding IS NULL AND model ~ '/\d{1,4}$'
  AND dims <> substring(model FROM '/(\d{1,4})$')::smallint
  AND substring(model FROM '/(\d{1,4})$')::int BETWEEN 1 AND 2000;

-- 3. health per model tag (written by the job and by inline calls; ephemeral, excluded from dumps, §13)
CREATE TABLE embedding_model_health (
  tag                  text PRIMARY KEY,
  last_ok_at           timestamptz,
  last_error_at        timestamptz,
  last_error_kind      text,
  last_error_level     text CHECK (last_error_level IS NULL OR last_error_level IN ('provider','model','systemic','chunk')),
  last_error           text CHECK (last_error IS NULL OR length(last_error) <= 300),
  consecutive_failures integer NOT NULL DEFAULT 0,
  backoff_until        timestamptz,
  batch_size           smallint,
  last_latency_ms      integer,
  updated_at           timestamptz NOT NULL DEFAULT now()
);
```

`0015_embedding_providers.sql`:

```sql
-- 1. configured providers (ADR-0066); the four built-in ids are reserved for their own kind
CREATE TABLE embedding_providers (
  id                text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9-]{0,31}$'),
  kind              text NOT NULL CHECK (kind IN ('local','openai','voyage','ollama','cloudflare','gemini','openai_compatible')),
  label             text NOT NULL DEFAULT '' CHECK (length(label) <= 80),
  enabled           boolean NOT NULL DEFAULT true,
  config            jsonb NOT NULL DEFAULT '{}'::jsonb,   -- non-secret fields only (§7.1)
  secret_enc        text CHECK (secret_enc IS NULL OR secret_enc ~ '^v1\.[A-Za-z0-9_-]{11}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$'),
  secret_updated_at timestamptz,
  default_model_id  uuid,                                 -- FK below
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  config_changed_at timestamptz NOT NULL DEFAULT now(), -- the last request-relevant change (§6.4); auto-pull's stop (§8.2)
  updated_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT embedding_providers_reserved_ids
    CHECK (id NOT IN ('local','openai','voyage','ollama') OR kind = id),
  CONSTRAINT embedding_providers_id_kind_uq UNIQUE (id, kind)
);

-- 2. models enabled on a provider; tag, prompts and options never change (ADR-0068)
CREATE TABLE embedding_models (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id      text NOT NULL,
  kind             text NOT NULL,                         -- denormalised for the per-kind model CHECK
  tag              text NOT NULL UNIQUE CHECK (tag ~ '<TAG_RE from @spoor/shared>' AND length(tag) <= 200),
  model            text NOT NULL CHECK (length(model) BETWEEN 1 AND 160 AND (position('@' IN model) = 0 OR kind = 'cloudflare')),
  variant          text NOT NULL DEFAULT '' CHECK (variant ~ '^([a-z0-9._-]{1,32})?$'),
  dims             smallint NOT NULL CHECK (dims BETWEEN 1 AND 2000),
  family           text,                                  -- dedupe and recall defaults (§6.2); NULL = uncalibrated
  catalog_key      text,                                  -- NULL = custom model
  label            text NOT NULL DEFAULT '' CHECK (length(label) <= 80),
  max_input_tokens integer NOT NULL CHECK (max_input_tokens BETWEEN 64 AND 131072),
  query_prefix     text NOT NULL DEFAULT '' CHECK (length(query_prefix) <= 200),
  passage_prefix   text NOT NULL DEFAULT '' CHECK (length(passage_prefix) <= 200),
  options          jsonb NOT NULL DEFAULT '{}'::jsonb,    -- send_dimensions, pooling, request_format, task types
  ollama_digest    text CHECK (ollama_digest IS NULL OR ollama_digest ~ '^(sha256:)?[0-9a-f]{12,64}$'),
  origin           text NOT NULL DEFAULT 'admin' CHECK (origin IN ('builtin','env','admin')),
  enabled          boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (provider_id, kind) REFERENCES embedding_providers (id, kind) ON DELETE RESTRICT,
  CONSTRAINT embedding_models_cloudflare_model
    CHECK (kind <> 'cloudflare' OR (model ~ '^@cf/[a-z0-9-]+/[A-Za-z0-9._-]+$' AND model !~ '(^|/)\.\.(/|$)')),
  CONSTRAINT embedding_models_gemini_model
    CHECK (kind <> 'gemini' OR model ~ '^[a-z0-9][a-z0-9.-]{0,79}$')
);
CREATE INDEX embedding_models_provider_idx ON embedding_models (provider_id);
ALTER TABLE embedding_providers ADD CONSTRAINT embedding_providers_default_model_fk
  FOREIGN KEY (default_model_id) REFERENCES embedding_models(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED;

-- 3. the last probe of a provider (Ollama: version, tags, ps; others: last "Test connection"); ephemeral
CREATE TABLE embedding_provider_status (
  provider_id text PRIMARY KEY REFERENCES embedding_providers(id) ON DELETE CASCADE,
  checked_at  timestamptz NOT NULL,
  reachable   boolean NOT NULL,
  version     text CHECK (version IS NULL OR length(version) <= 40),
  models      jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{name, size, digest, family, quantization}], at most 500
  loaded      jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{name, size_vram, expires_at, context_length}]
  error       text CHECK (error IS NULL OR length(error) <= 300)
);

-- 4. Ollama pulls (ADR-0070)
CREATE TABLE ollama_pulls (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id  text NOT NULL REFERENCES embedding_providers(id) ON DELETE CASCADE,
  model        text NOT NULL,
  reason       text NOT NULL CHECK (reason IN ('startup','probe','enable','manual','not_found')),
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
  status_text  text CHECK (status_text IS NULL OR length(status_text) <= 120),
  total        bigint,                               -- summed over layers (§8.2)
  completed    bigint,
  error        text CHECK (error IS NULL OR length(error) <= 300),
  holder       text,                                 -- process id of the runner (job_locks holder format)
  progress_at  timestamptz,                          -- heartbeat; stale after 2 minutes
  requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz,
  finished_at  timestamptz
);
CREATE UNIQUE INDEX ollama_pulls_open_idx ON ollama_pulls (provider_id, model) WHERE status IN ('queued','running');
CREATE INDEX ollama_pulls_created_idx ON ollama_pulls (created_at DESC);

-- 5. the built-in provider and model (always present, never disabled)
INSERT INTO embedding_providers (id, kind, label) VALUES ('local', 'local', 'Built-in');
INSERT INTO embedding_models (provider_id, kind, tag, model, variant, dims, family, catalog_key, label,
                              max_input_tokens, query_prefix, passage_prefix, origin)
VALUES ('local', 'local', 'local:Xenova/multilingual-e5-small@q8/384', 'Xenova/multilingual-e5-small', 'q8', 384,
        'multilingual-e5-small', 'local/multilingual-e5-small', 'multilingual-e5-small', 512, 'query: ', 'passage: ',
        'builtin');
UPDATE embedding_providers SET default_model_id = (SELECT id FROM embedding_models WHERE provider_id = 'local')
WHERE id = 'local';
```

Notes:

- Adding columns with constant defaults and no CHECK does not rewrite or scan `chunks` (PostgreSQL 11 and later).
- The two new partial indexes cover only pending rows. `CREATE INDEX` (not concurrently, inside the migration) holds a
  SHARE lock on `chunks` while it scans the table, which blocks chunk writes (item writes) for that time: about a
  second per million chunks on typical hardware. operations.md's 0.10.0 upgrade notes say so.
- One `TAG_RE` is exported from `@spoor/shared` (as `EMBEDDING_TAG_RE`, because frontmatter already exports a
  `TAG_RE` for item tags) and used by zod, by `assertSafeTag` and, as text, by the DB CHECK (a test compares them).
- The model CHECK allows `@` only for kind `cloudflare`, whose own CHECK allows it only in the leading `@cf/`
  (`@cf/baai/bge-m3`), so the tag's `@variant` stays the last `@`. Tags are inlined into SQL through `tagLiteral` and are now admin input (§10, auth-and-security.md
  §10).
- `instance_settings` (no schema change):
  - key `embedding`: `{default_model: tag | null}`;
  - key `embedding_generation`: `{id: uuid}`, replaced with a fresh random id by one atomic `UPDATE` in the same
    transaction as any change to the config tables or to `embedding` (§6.5).
- No FK from `projects.embedding_model` or `chunks.model` to `embedding_models.tag`. A tag may exist in data without
  a configured model: an old model after a cut-over, a restored dump, or a project restore. That stays FTS-only, as
  today.
- Drizzle: the tables and columns go into db/schema.ts with the same names.
- Env rows are seeded at startup (§7.3), not in SQL, because SQL cannot read env. A migration test asserts that the
  seeded local tag equals `LOCAL_TAG`.

## 6. Model catalog, model rows and the registry

### 6.1 Catalog (`packages/shared/src/embedding-catalog.ts`)

A static list in `@spoor/shared`, so the server and the web agree on labels. Each entry:

```ts
interface CatalogModel {
  key: string               // 'ollama/embeddinggemma'
  kind: ProviderKind
  model: string             // as sent to the API
  variant?: string          // 'cls' for Cloudflare BGE v1.5
  dims: number              // Spoor's default (at most 2000)
  dims_options?: number[]   // Matryoshka sizes the API accepts (needs options.send_dimensions)
  max_input_tokens: number
  query_prefix: string
  passage_prefix: string
  options?: Record<string, unknown>   // send_dimensions, pooling, request_format, task types
  family: string            // stored on the model row (§6.2)
  multilingual: boolean
  label: string
  download_mb?: number      // Ollama: approximate size, shown before a pull
  deprecated?: boolean
  notes?: string
}
```

`catalogFor(kind, model)` finds an entry. For kind `ollama` it compares `ollamaModelFamily(model)` with the entry's
model (§4.2); for every other kind the model must be equal.

Entries for 0.10.0. The dims and limits marked † are not stated in the provider's docs page. They are checked by the
test embed when the model is enabled (§6.3), and the catalog is corrected in the slice if needed.

| key | model | dims | window | prompts (query / passage) | family |
|---|---|---|---|---|---|
| local/multilingual-e5-small | Xenova/multilingual-e5-small@q8 | 384 | 512 | `query: ` / `passage: ` | multilingual-e5-small |
| openai/text-embedding-3-small | text-embedding-3-small | 1536 (512, 1024) | 8191 | none | text-embedding-3-small |
| openai/text-embedding-3-large | text-embedding-3-large | 1536 (1024) | 8191 | none | text-embedding-3-large |
| voyage/voyage-3.5 | voyage-3.5 | 1024 (256, 512) | 32000 | `input_type` | voyage-3.5 |
| voyage/voyage-3.5-lite | voyage-3.5-lite | 1024 (256, 512) | 32000 | `input_type` | voyage-3.5-lite |
| ollama/embeddinggemma | embeddinggemma | 768 (512, 256, 128) | 2048 | `task: search result \| query: ` / `title: none \| text: ` | embeddinggemma |
| ollama/nomic-embed-text | nomic-embed-text | 768 | 2048 | `search_query: ` / `search_document: ` | nomic-embed-text |
| ollama/nomic-embed-text-v2-moe | nomic-embed-text-v2-moe | 768 | 512 | as above | nomic-embed-text-v2-moe |
| ollama/bge-m3 | bge-m3 | 1024 | 8192 | none | bge-m3 |
| ollama/mxbai-embed-large | mxbai-embed-large | 1024 | 512 | `Represent this sentence for searching relevant passages: ` / none | mxbai-embed-large |
| ollama/qwen3-embedding-0.6b | qwen3-embedding:0.6b | 1024 † | 8192 † | `Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ` / none | qwen3-embedding-0.6b |
| cloudflare/bge-m3 | @cf/baai/bge-m3 | 1024 † | 8192 (the model takes 60,000; chunks are at most 400 tokens) | none | bge-m3 |
| cloudflare/bge-small-en-v1.5 | @cf/baai/bge-small-en-v1.5@cls | 384 | 512 | `Represent this sentence for searching relevant passages: ` / none | bge-small-en-v1.5-cls |
| cloudflare/bge-base-en-v1.5 | @cf/baai/bge-base-en-v1.5@cls | 768 | 512 | as above | bge-base-en-v1.5-cls |
| cloudflare/bge-large-en-v1.5 | @cf/baai/bge-large-en-v1.5@cls | 1024 | 512 | as above | bge-large-en-v1.5-cls |
| cloudflare/embeddinggemma-2 | @cf/google/embeddinggemma-2 (`input`) | 768 (512, 256, 128) | 8192 | embeddinggemma prompts | embeddinggemma-2 |
| cloudflare/qwen3-embedding-0.6b | @cf/qwen/qwen3-embedding-0.6b | 1024 † | 8192 | qwen3 instruction / none | qwen3-embedding-0.6b |
| gemini/gemini-embedding-001 | gemini-embedding-001 | 768 (1536) | 2048 | task types `RETRIEVAL_QUERY` / `RETRIEVAL_DOCUMENT` | gemini-embedding-001 |
| gemini/gemini-embedding-2 | gemini-embedding-2 | 768 (1536) | 8192 | embeddinggemma-style prompts in the text | gemini-embedding-2 |

Ollama entries carry `download_mb` (embeddinggemma about 620, nomic-embed-text about 270, bge-m3 about 1,200,
mxbai-embed-large about 670, qwen3-embedding:0.6b about 640; checked against `ollama.com/library` in the slice).

`openai_compatible` has no catalog entries. Its models are always custom.

### 6.2 Dedupe and recall defaults (refines ADR-0028 and ADR-0037)

Today the tables in packages/shared/src/settings.ts are keyed by `<provider>:<family>` (`ollama:embeddinggemma`,
`local:multilingual-e5-small`), and the provider prefix limits measured values to the provider they were measured on.
From 0.10.0:

- The model row stores `family` (from the catalog, or from the name-based derivation for kinds `ollama` and `local`;
  NULL for other custom models).
- **Measured values** (today: `local` e5-small and `ollama` embeddinggemma at 768 with its prompts) are keyed
  `<kind>:<family>@<dims>` and apply only when the row's kind, family and dims equal the measured configuration and its
  prefixes equal the catalog's. So `ollama:embeddinggemma/512`, an LM Studio embeddinggemma without prompts, and
  Cloudflare's `embeddinggemma-2` do not get embeddinggemma's `refuse_threshold` 0.9.
- **Fallback for tags without a row** (old data, a project restore): the 0.9.1 name-based derivation, for kinds
  `ollama` and `local` only, as today. `ollama:hf.co/org/EmbeddingGemma:300m/768` still gives the embeddinggemma values.
- Everything else gets the **general defaults** (e5-small's measured values, as in 0.9.1). The UI says
  "uncalibrated: the dedupe and recall thresholds use the general defaults, which may hide duplicates and recall
  results on this model; tune them in Settings, Dedupe". For OpenAI-style cosine scales, 0.87 effectively turns dedupe
  off. This is current behaviour, but more models now reach it.
- `defaultsKey(tag, row?)` is the new function. `embeddingModelKey` stays exported for one release as a deprecated
  alias. Measured values do not change.
- As built: every runtime reader passes the row. The registry's `modelRow(tag)` (the snapshot's rows, env models and
  the built-in one included) feeds the project's dedupe settings (`resolveSettings(stored, tag, registry)` in the
  project and item services) and the recall floor (`SearchService.modelRow`), so the runtime and the admin page's
  "calibrated" flag agree. Registries without rows (env-only, tests) fall back to the tag.

### 6.3 Model rows

- **Identity is immutable.** `tag`, `model`, `variant`, `dims`, `family`, prefixes and `options` never change after the
  row is created. Different prompts give different vectors, so another prompt means another model: the admin adds one
  with another variant (`@v2`), which gives a new tag and, for projects that switch to it, a re-embed. Only `label`
  and `enabled` can be edited.
- **A tag cannot be created again while it has data.** Creating a model whose tag already has rows in `chunks` (left
  over from a deleted model, pending rows, restored data) is 409 `tag_has_data`. The admin picks another variant. So
  vectors made with other prompts or options never mix under one tag.
- **Adding a model** (`POST /api/v1/embedding/models`):
  - From the catalog: the admin picks an entry and optionally one of `dims_options`.
  - Custom: the admin gives the model name (TAG_RE characters, no `@`, at most 160, and the kind's pattern for
    Cloudflare and Gemini, §4.3), an optional variant (`^[a-z0-9._-]{1,32}$`), optional dims, max input tokens
    (default 512, or the catalog family's for Ollama), prefixes and the kind's options.
  - The server then runs a **test embed** of the fixed text `Spoor embedding test.` through the new provider object:
    - It must answer within `testTimeoutMs` (120 s for Ollama and OpenAI-compatible, which covers a cold model load).
      The UI shows "Loading the model can take a minute" while it waits, and the result shows the latency and, for
      Ollama, `load_duration`.
    - With no dims given, the width of the answer becomes `dims` (autodetect). With dims given, the width must match
      (422 `test_failed`, `dims_mismatch`).
    - The width must be from 1 to 2000. Wider models need `dims` with `send_dimensions`, or another model.
    - The test embed is rate-limited like "Test connection" (§9.5) and audited (§10.2).
  - For `ollama`, a model that `/api/tags` does not list is stored with `enabled = true` and a pull is queued; the test
    embed runs when the pull is done (§8). Until then the model is `pulling`.
  - The tag is `<provider id>:<model>[@<variant>]/<dims>`. A tag that already exists is 409 `already_exists`.
  - On success the HNSW index of the tag is created (`ensureHnswIndex(tag, dims)`), so a project on it never runs
    vector search without one. Project create and the project model change call it too (cheap when it exists).
- **Assignable models.** A project (or the instance default) may use any enabled model on an enabled provider. States
  that only delay embedding (`pulling`, `secret_unavailable`, `error`, `model_changed`) stay assignable: the chunks
  wait as pending and the UI says why. Only disabled or deleted models and models of a disabled provider are not.
- **Disabling or deleting a model in use** is refused with 409 `model_in_use` and `details.projects: [{slug, name,
  role: 'active' | 'target' | 'pinned'}]` plus `details.refs` for the other references. "In use" means any of:
  - a project's `embedding_model` or `embedding_target`;
  - a project's `settings.embedding.model` (pinned);
  - the provider's default model (409 `default_model`; choose another default first);
  - the instance default model, or the default of the provider `SPOOR_EMBEDDING_DEFAULT` names (409 `default_model`);
  - `_shared` (it is a project and is covered by the first two).
- **Races with other processes:** disable and delete take `SELECT … FOR UPDATE` on the model row and check the
  references above in the same transaction. A project write (create, PATCH of the model or provider) takes
  `SELECT enabled … FOR SHARE` on the model row in its own transaction, instead of trusting the snapshot. So a model
  cannot be disabled while another process assigns it.
- A model with no references is disabled or deleted at once. Its leftover chunks are deleted by the re-embed job's
  leftover sweep (it already handles chunks of a model the project no longer uses). Its pending chunks are skipped as
  `no_provider` until then.
- Models that the raw env names now (§7.2) cannot be disabled or deleted (409 `env_locked`).
- **As built (S4b):** the rules live in `modules/search/config-service.ts` (`EmbeddingConfigService`), which also
  writes the audit rows inside its transactions; the routes only map HTTP onto it. A custom model needs `dims` when
  the width is sent to the API (Voyage, Gemini, `options.send_dimensions`), since then it cannot be detected; dims are
  detected by asking for 2000 and reading the width a `dims_mismatch` answer reports. An Ollama model the server has
  not pulled (`not_found` at the test embed) is stored without the test only when its width is known (given or from
  the catalog), and `onModelNeedsPull` hands it to the Ollama manager; otherwise it is 422 `test_failed`. "Test
  connection" lists models for `ollama` (`/api/tags`) and `openai_compatible` (`/models`) only, embeds with the
  given model or the provider's default, and when an OpenAI-compatible server refuses `encoding_format` and the retry
  without it succeeds, it answers `ok: false` with "turn off Send encoding_format", because the saved config still
  sends it. A test of the saved config is written to `embedding_provider_status`.

### 6.4 What a config change does

| change | effect |
|---|---|
| a request-relevant provider field (`base_url`, `account_id`, `keep_alive`, `send_encoding_format`, `allow_plain_http`) or the secret | registry reload; for every model of the provider: backoff cleared, and its parked and backing-off chunks reset (`embed_attempts = 0, embed_next_at = '-infinity'`), because a config fix is the usual reason chunks failed; `embed-pending` nudged; `config_changed_at` set (auto-pull's failure count starts again, §8.2) |
| provider `label`, `auto_pull` | reload only |
| provider disabled or enabled | reload (disable only when no model of it is in use) |
| model enabled | reload; `ensureHnswIndex`; for Ollama, an `enable` pull when the provider's last probe does not list the model (or there is no probe yet), which makes it `pulling` and the PATCH answers `state: "pulling"`; when it is listed, the `/api/show` check (§8.1) |
| model disabled | reload (only allowed when unused) |
| provider default model changed | reload; `syncEmbeddingTargets()` sets a target on projects that follow the provider default (no pinned model); the response lists them, and the UI confirms first (`dry_run`) |
| instance default changed | reload; only new projects and a `_shared` that is created later are affected |

### 6.5 The dynamic registry (ADR-0069)

`DynamicEmbeddingRegistry` (registry.ts) holds one immutable `Snapshot`:

```ts
interface Snapshot {
  generation: string                           // the `embedding_generation` id it was built from
  byTag: Map<string, EmbeddingProvider>        // enabled models, each with a state
  defaultByProvider: Map<string, EmbeddingProvider>
  defaultModel: EmbeddingProvider
  unusable: Map<string, { kind: 'secret_unavailable' | 'disabled_provider' | 'pulling' | 'model_changed' | 'invalid_tag' | 'env_conflict'; message: string }>
}
```

- `reload(db)` reads the two tables, `instance_settings.embedding` and the raw env overlay (§7), decrypts secrets, and
  builds provider objects.
  - **An object whose inputs did not change is reused.** The inputs are hashed (provider config, model row,
    `secret_enc`, never the plaintext). This keeps the local ONNX singleton and the tuner state.
  - A row whose tag fails `assertSafeTag` (written by manual SQL or a restore) is skipped and listed as
    `invalid_tag`; it never stops the reload.
  - Then `#snap` is replaced in one assignment.
- **In-flight work keeps the object it started with.** A request already sent finishes or fails with the old config.
  A `ProviderError` from an old object after a reload (such as a 401 from the old key) is recorded against the tag as
  usual, and the next request uses the new object. `embedPending` looks the provider up again before every batch
  (§3.4), and `reembed` once per project. A query in flight is not retried.
- **Across processes:** every write to the config tables, and to `instance_settings.embedding`, replaces
  `embedding_generation.id` with a new random uuid in the same transaction (one `UPDATE`, no read-modify-write). The
  writing process reloads at once, after commit. Every process also reads the id every 15 s (one primary-key read on
  an unref'd timer) and at the start of each `embed-pending` and `reembed` run, and reloads when it differs from its
  snapshot's (`!==`, so a restored older value still triggers a reload). A reload that fails (the DB is briefly
  unreachable) keeps the old snapshot and tries again at the next check.
- **A validation miss refreshes first.** When a project write names a model the snapshot does not know or thinks is
  disabled, the server reloads synchronously and validates again before it answers 400. (The `FOR SHARE` check of
  §6.3 is the authority.)
- **The instance default** resolves in this order: the default model of the provider named by
  `SPOOR_EMBEDDING_DEFAULT` (raw env, set and non-empty), else `instance_settings.embedding.default_model`, else
  `local`. When the resolved model is not usable right now (pulling, secret unavailable, backing off), it **stays the
  default**: new projects get its tag and their chunks wait as pending (FTS works meanwhile), and the Status page warns
  (`default_unusable`). Spoor never silently pins new projects or `_shared` to `local`. Only a default that no longer
  exists or is disabled falls back to `local`, with the same warning; the in-use rules of §6.3 make that rare.
- **Startup order** (runtime.ts `startup`): migrations, then **`seedEmbeddingConfig`** (§7.3) and
  **`registry.reload()`**, then the `_shared` row and job locks (step 5, which needs the default), the bootstrap admin,
  the readiness gate (`ready()` of the default, step 7), `syncEmbeddingTargets`, and the scheduler. The Ollama startup
  probe and its pulls (§8) run **in the background** after the scheduler starts, so a slow or absent Ollama does not
  delay readiness. `createEmbeddingRegistry(config)` stays for tests, and builds a snapshot from env alone.

## 7. Configuration sources and precedence (ADR-0066)

### 7.1 Fields per kind

| kind | config (jsonb, non-secret) | secret |
|---|---|---|
| `local` | none (threads from `SPOOR_EMBED_THREADS`) | none |
| `openai` | none | API key (required) |
| `voyage` | none | API key (required) |
| `ollama` | `base_url` (required), `keep_alive` (e.g. `-1`, `30m`; default unset), `auto_pull` (default true; default false when a bearer key is set), `allow_plain_http` | optional bearer key |
| `cloudflare` | `account_id` (required) | API token (required) |
| `gemini` | none | API key (required) |
| `openai_compatible` | `base_url` (required), `send_encoding_format` (default true), `allow_plain_http` | optional API key |

- `base_url` must be `http:` or `https:`, without credentials, query or fragment, and at most 300 characters. Trailing
  slashes are stripped. It is checked by `assertOutboundUrl` (§9.5) when saved and before each request.
- Secrets are trimmed when written. They must be printable ASCII without spaces or control characters (0x21 to 0x7E)
  and at most 4 KiB, or the request is 400 `invalid_input`.

### 7.2 Precedence

For every field: **env (set and non-empty) > database > built-in default**.

- "Env set" is read from the **raw environment** (`process.env`, or the `_FILE` content), never from the parsed
  config. `SPOOR_OPENAI_EMBED_MODEL`, `SPOOR_OPENAI_EMBED_DIMS`, `SPOOR_OLLAMA_EMBED_MODEL` and
  `SPOOR_OLLAMA_EMBED_DIMS` have zod defaults in config.ts; those defaults are the built-in layer (they still give the
  0.9.1 tags) and lock nothing.
- A field set by env is **locked**. The API returns it with `locked_by: '<ENV_VAR>'`, the UI shows it read-only with
  "Set by `SPOOR_OLLAMA_URL`. Remove the variable to edit it here", and a PATCH of it is 409 `env_locked`.
- Env values are applied as an **in-memory overlay** in `reload()`. They are never written to the database (the seed
  inserts only the rows that must exist, §7.3).
- A secret from env is shown only as "set by `SPOOR_OPENAI_API_KEY`". When a stored secret exists too, the UI says
  "The stored key is ignored while `SPOOR_OPENAI_API_KEY` is set", so removing the variable does not silently bring
  back a stale key.

Env mapping (all existing variables, unchanged in meaning, plus one):

| env | provider id / field |
|---|---|
| `SPOOR_OPENAI_API_KEY` | `openai` exists and is enabled; secret locked |
| `SPOOR_OPENAI_EMBED_MODEL`, `SPOOR_OPENAI_EMBED_DIMS` | the `openai` env model (only while the key is set) |
| `SPOOR_VOYAGE_API_KEY`, `…_EMBED_MODEL`, `…_EMBED_DIMS` | `voyage` and its env model |
| `SPOOR_OLLAMA_URL` | `ollama` exists and is enabled; `base_url` locked |
| `SPOOR_OLLAMA_EMBED_MODEL`, `…_EMBED_DIMS` | the `ollama` env model (the zod defaults apply when `SPOOR_OLLAMA_URL` is set) |
| `SPOOR_OLLAMA_AUTO_PULL` (new; `true` or `false`) | `ollama` `auto_pull`; locked |
| `SPOOR_EMBEDDING_DEFAULT` | the instance default: the named provider's default model; locked |
| `SPOOR_EMBED_THREADS`, `SPOOR_MODEL_DIR` | `local` (unchanged) |

- A provider that env enables cannot be disabled or deleted in the UI (409 `env_locked`). The admin can add more
  models to it.
- **The env model is the provider's default model** while env names it (overlay; the stored `default_model_id` is
  kept and comes back when the variable is removed). It cannot be disabled.
- `SPOOR_EMBEDDING_DEFAULT` now has **no default value** in config.ts. Unset or empty means "the database decides"
  (and then `local`). Its accepted values widen from the four names to any provider id (`^[a-z][a-z0-9-]{0,31}$`).
  - The existing cross-field checks for `openai`, `voyage` and `ollama` stay.
  - Another id that is **not configured at all** at startup is a startup error naming the variable, as a missing key
    is today. A configured but currently unusable provider is not an error (§6.5).
  - The provider it names cannot be disabled or deleted, and its default model cannot be disabled (409
    `env_locked`).
- **docker-compose.yml changes** to `SPOOR_EMBEDDING_DEFAULT: ${SPOOR_EMBEDDING_DEFAULT:-}`. Today it always passes
  `local`, which would lock the instance default in the UI on every compose install. The same change goes into the
  compose copy in deployment.md, and the env tables in README.md, operations.md and deployment.md say "default: unset
  (the admin UI decides, else `local`)". An operator whose `.env` says `SPOOR_EMBEDDING_DEFAULT=local` keeps the field
  locked until the line is removed; the locked-field hint and the upgrade notes say so.
- Compose also gains `SPOOR_SECRETS_KEY`, `SPOOR_SECRETS_KEY_FILE`, `SPOOR_SECRETS_KEY_PREVIOUS`,
  `SPOOR_SECRETS_KEY_PREVIOUS_FILE` and `SPOOR_OLLAMA_AUTO_PULL` (each `${VAR:-}`), because compose passes env vars
  one by one and has no `env_file` for the app service. deployment.md documents a secrets-file mount for the `_FILE`
  variant.

### 7.3 Seeding env rows (`seedEmbeddingConfig`, every startup)

Under the bootstrap advisory lock, in one transaction:

1. For each env-enabled provider: `INSERT INTO embedding_providers (id, kind) … ON CONFLICT DO NOTHING`. The reserved
   ids (§5) make a row of another kind under `openai`, `voyage` or `ollama` impossible, also after a restore. The API
   refuses those ids for other kinds.
2. For each env model: insert its row when it does not exist (`origin = 'env'`; prompts, `max_input_tokens`, options
   and `family` from `catalogFor(kind, model)`, which for Ollama matches by `ollamaModelFamily` exactly as `PROFILES`
   did, else none and 512 tokens; **as built (S4a):** for Ollama only the three families `PROFILES` knew
   (embeddinggemma, nomic-embed-text, nomic-embed-text-v2-moe) take catalog values, every other name keeps 0.9.1's no
   prompt and 512 tokens although the catalog now has entries for bge-m3, mxbai-embed-large and qwen3-embedding;
   OpenAI and Voyage keep their 0.9.1 windows and `dimensions` rules, `envModelProfile` in providers/env.ts). The tag
   is exactly what 0.9.1 computes (`ollama:embeddinggemma/768`,
   `openai:text-embedding-3-small/1536`, `voyage:<model>/<dims>`), so no project is re-embedded by the upgrade, and the
   prompts are the same as in 0.9.1, so recall does not change.
3. It does not write `default_model_id`, does not demote or change existing rows, and does not depend on which
   replica runs it, so replicas with different env during a rolling deploy do not fight. The env default is applied
   by the overlay (§7.2).
4. Replace the generation id when anything was inserted.

When a step cannot be done (for example a row with the env model's tag exists on another provider after a restore),
the seed logs a warning, the registry marks the env provider `env_conflict` (unusable, shown on the Status page), and
startup goes on. The seed never fails startup.

An env model the env no longer names (the operator changed `SPOOR_OLLAMA_EMBED_MODEL`) keeps its row and stays
enabled, but loses its lock. Projects that follow the provider default get the new env model as target through
`syncEmbeddingTargets`, as in 0.9.1, and keep searching with the old model until the cut-over (in 0.9.1 they were
FTS-only during that time). The admin may disable it once no project uses it.

## 8. Ollama manager (ADR-0070)

Module `modules/search/ollama-manager.ts`. It works for every provider of kind `ollama`.

### 8.1 Probe

`probe(provider)` makes three GET requests with a 5 s timeout each and a 1 MiB body cap (docs:
<https://docs.ollama.com/api-reference/get-version>, <https://docs.ollama.com/api/tags>, <https://docs.ollama.com/api/ps>):

- `GET /api/version`: `{version}`.
- `GET /api/tags`: `{models: [{name, model, modified_at, size, digest, details: {format, family, families,
  parameter_size, quantization_level}}]}`. At most 500 entries are kept.
- `GET /api/ps`: `{models: [{name, model, size, size_vram, digest, expires_at, context_length, details}]}`.

The result is upserted into `embedding_provider_status`. `reachable` is false when `/api/version` fails; then `error`
holds the sanitised reason. A model counts as **present** when a tags entry's `name` equals the model, or equals it
with `:latest` added when the model has no `:tag`.

After a pull, and when a model is enabled, the manager also calls `POST /api/show {model}`. It checks that
`capabilities` includes `embedding` and that `model_info["<arch>.embedding_length"]` equals the model's dims, unless
`send_dimensions` is set. A mismatch is a `dims_mismatch` health error on the model, and the model page shows both
widths.

Probes run:

- in the new job `embedding-probe` (every 5 minutes, lease 1 minute, `recordOnlyWithWork`; it marks work only when a
  provider's reachability changed or it queued a pull);
- on "Check now" (`POST …/providers/:id/probe`, rate-limited, §9.5);
- in the background after startup (§6.5).

No GET route probes or pulls; status reads only stored rows.

Non-Ollama providers are never probed on a timer, because a test call can cost money. Their health comes from real
traffic and from "Test connection".

### 8.2 Pulls

- **Queueing** inserts a row in `ollama_pulls` (`status = queued`). The unique open index makes a second request for
  the same model a no-op that returns the open row. Only models configured on the provider (enabled model rows) can be
  pulled; any other name is 400. Reasons:
  - `startup` and `probe`: for each enabled model of a provider with `auto_pull`, when a probe lists it as missing
    (the startup probe, and every periodic probe, so an Ollama that comes up after Spoor is handled);
  - `enable`: when a model is added or enabled;
  - `manual`: the "Pull again" button, which works even when the model is present. When it is present, the confirm
    dialog warns that a new pull can change the weights behind the same name (§8.3) and shows `download_mb`;
  - `not_found`: when `embed-pending` gets a 404 from Ollama and auto-pull applies.
- **Auto-pull limits** (for `startup`, `probe`, `not_found`; read from `ollama_pulls.created_at`, not from process
  memory, so they hold across replicas and restarts):
  - at most one auto pull per model per hour;
  - after 3 failed auto pulls of a model in a row, auto-pull stops for that model until a manual "Pull again" or a
    request-relevant config change. The UI shows "Auto-pull stopped after 3 failures: <last error>". As built, the
    count starts at the latest of: a `manual` or `enable` pull, the provider's `config_changed_at` (set only by a
    request-relevant change, §6.4; a label or default edit does not reset it), and the model row's `created_at`.
- **`auto_pull`**: default on (also for upgraded instances), because it pulls exactly the model the operator
  configured, which README step 3 already told them to pull. Default off when a bearer key is set (ollama.com or an
  authenticating proxy). `SPOOR_OLLAMA_AUTO_PULL` sets and locks it.
- **The job `ollama-pull`** (every minute, lease 10 minutes renewed on progress, `recordOnlyWithWork`) takes the oldest
  queued row per provider, one pull per provider at a time, sets `running`, `holder` and `progress_at`, and calls
  `POST /api/pull {model, stream: true}` (<https://docs.ollama.com/api/pull>). It reads the NDJSON stream line by line
  (each line at most 8 KiB, or the pull fails): `{status, digest?, total?, completed?}`.
  - Progress is **per layer** in Ollama's stream. The job keeps a map by `digest` and stores the sums as `total` and
    `completed`, so the bar does not reset for each layer. `status_text` holds the last `status` ("pulling
    manifest", "verifying sha256 digest"), cut to 120 characters, control characters stripped.
  - It writes progress and `progress_at` at most every 2 s, and renews the lease each time.
  - The pull succeeds when a line has `status: "success"`. Then: `done`, a probe, the `/api/show` checks, the digest
    check (§8.3), the model's backoff is cleared and its chunks reset, `embed-pending` is nudged, and the test embed of
    a model waiting for its pull runs.
  - It fails on a line with `error`, a non-200 status, or a stream that ends without `success`. Then: `failed` with
    the sanitised message, and a health error on the model (`not_found: pull failed: …`).
  - With no progress line for 120 s, the request is aborted and the pull fails (`timeout`). A shutdown aborts it
    through the job signal, and the row stays `running` until it goes stale.
- **Stale rows, not restarts:** a `running` row whose `progress_at` is older than 2 minutes is set back to `queued` by
  the next `ollama-pull` run (whoever holds the lease). Process startup does not touch pull rows, so a replica starting
  during a live pull does not reset it. Ollama resumes partial downloads.
- **Retention:** finished rows older than 30 days are deleted by `cleanup`.
- The web polls `GET /embedding/pulls?open=true` every 2 s while a pull is open (§11).

### 8.3 Model digests

Ollama names such as `embeddinggemma` (`:latest`) can move to new weights, and recreating the Ollama container can
fetch a new digest. Old and new vectors would then mix under one tag.

- The model row stores `ollama_digest` (from `/api/tags`) at the first successful test embed or pull.
  Implemented (S5) as "the first probe or pull that lists the model": a row without a digest adopts the listed one,
  which also covers models upgraded from 0.9.1. That first sighting is when `/api/show` checks the model (§8.1).
- The states are derived from rows, not held in memory: `pulling` = the last reachable probe does not list the model
  and a pull of it is open; `model_changed` = the listed digest differs from `ollama_digest`
  (`modules/search/ollama-state.ts`, applied by the registry's `readConfigRows`). `model_changed` uses the last listed
  digest whatever the current reachability (an unreachable probe or "Test connection" keeps the last list), so the
  stop holds while Ollama restarts and is lifted only by "Accept new weights". The manager replaces the generation
  id when the rows change a tag's state, so every process applies it (§6.5).
- Every probe and every finished pull compares it. A different digest sets the model's state to `model_changed`
  (health kind `model_changed`), stops embedding of that tag (no request is sent, §3.4), and shows a Status warning:
  "The weights of <model> changed on <provider>. Re-embed under a new variant, or accept the new weights."
- The admin then chooses (§20 Q3): **Accept new weights** (stores the new digest and resumes; vectors made with the
  old weights stay, and the action is audited as `embedding.model.accept_digest`), or adds the model again with a new
  variant and moves the projects to it, which re-embeds them.

## 9. Secrets at rest (ADR-0067)

### 9.1 Key

- `SPOOR_SECRETS_KEY` (also `SPOOR_SECRETS_KEY_FILE`): a random key that decodes as base64, base64url or hex to at
  least 32 bytes. Generate it with `openssl rand -base64 32`. Any other value (a passphrase, a short string) is refused
  at startup, because HKDF does not stretch passwords.
- `SPOOR_SECRETS_KEY_PREVIOUS` (also `_FILE`), optional, same format, for rotation and for restoring older backups.
- Config errors: both a variable and its `_FILE` set; `_PREVIOUS` set without the current key; `_PREVIOUS` equal to
  the current key.
- All four names join `SECRET_VARS` in config.ts.
- At startup the server logs one info line: secrets key set (yes or no), its key id, previous key present (yes or no).
- The key is never logged, returned or written to the database or backups.

### 9.2 Scheme

- Key derivation from the decoded key bytes `IKM`: `K = HKDF-SHA256(IKM, salt = "spoor-secrets", info = "v1 aes-256-gcm",
  32 bytes)`.
- Key id: `kid = base64url(HKDF-SHA256(IKM, salt = "spoor-secrets", info = "v1 kid", 8 bytes))` (11 characters). It
  names the key without revealing it, and is not secret.
- Encryption: AES-256-GCM, a random 12-byte IV per encryption (fine at this volume), a 16-byte tag.
- **AAD binds the ciphertext to its use:** `v1.<kid>|spoor:embedding_providers:<provider id>:<kind>:<origin>:secret`,
  where `<origin>` is the normalised origin (`scheme://host:port`) of the provider's effective `base_url`, or the fixed
  API origin for `openai`, `voyage`, `gemini` and `cloudflare`. A ciphertext copied to another provider row, or used
  with another URL, does not decrypt.
- Stored format: `v1.<kid>.<base64url(iv)>.<base64url(ciphertext || tag)>` in `embedding_providers.secret_enc`.
- Module `lib/secrets.ts`: `seal(binding, plaintext)`, `open(binding, sealed) -> string | SecretUnavailable`,
  `keyId()`, `previousKeyId()`. `open` checks the version and kid format before it decrypts, and tries the current key,
  then the previous one. It uses `node:crypto` only.

### 9.3 States and rotation

| situation | behaviour |
|---|---|
| no key set | the UI's secret fields are disabled with "Set `SPOOR_SECRETS_KEY` to store keys in the database". Providers without a secret (Ollama, a keyless OpenAI-compatible server) and env secrets work. Setting a secret is 409 `secrets_key_missing`; clearing one (`secret: null`) is allowed |
| key set, the row's kid matches the current key | normal |
| the row's kid matches the previous key | decrypted with the previous key, works normally; the Embedding page shows "N keys are encrypted with the previous secrets key" and a "Re-encrypt" button |
| unknown kid, or a GCM failure (wrong key, restore onto another instance, key removed, the env `base_url` changed) | the provider's models are `secret_unavailable`: built but not called, embeddings stay pending, and the Status and Providers pages say "re-enter the key". The ciphertext is kept, so restoring the right key or URL heals it. Startup never fails because of it, and a warning is logged once per provider at startup |

**Re-encryption is an explicit step**, not a startup side effect, because replicas that still run with only the old
key would fail at once. `POST /embedding/secrets/rekey` (IA, "Re-encrypt" on the Embedding page) re-encrypts every
row on the previous kid:

- under the bootstrap advisory lock;
- with a compare-and-swap `UPDATE … SET secret_enc = <new> WHERE id = $1 AND secret_enc = <old>`;
- with the generation replaced in the same transaction;
- audited as `embedding.secrets_rekeyed` (`data.count`; `data.judge` and `data.totp` when there were any).

The same step re-encrypts the AI judge's key (0.11) and the users' TOTP secrets ([two-factor.md](two-factor.md) section 8).
The number on the page, `on_previous_key`, counts the TOTP secrets too, but not the judge's key.

Rotation, in operations.md:

1. Set `SPOOR_SECRETS_KEY_PREVIOUS` to the old key and `SPOOR_SECRETS_KEY` to a new one on every replica, and restart
   them.
2. When every replica runs with the new key, press "Re-encrypt" (or call the route).
3. **Keep the old key as long as you keep backups made with it.** Only one previous key is read at a time; to restore
   a backup made two rotations ago, set that backup's key as `SPOOR_SECRETS_KEY_PREVIOUS` for the restore, then press
   "Re-encrypt".

### 9.4 API rules

- Secret fields are **write-only**. A response carries `secret: {set: boolean, locked_by: string | null,
  updated_at: string | null, readable: boolean, overridden_by_env: boolean}` and never the value, a hash or a hint.
- `PATCH` accepts `secret: "<new>"` (set or replace) and `secret: null` (clear). Leaving it out changes nothing.
- **The secret is bound to where it is sent.** A PATCH that changes the scheme, host or port of `base_url` (or the
  `account_id` of Cloudflare) of a provider with a stored secret must carry a new `secret` or `secret: null`.
  Otherwise it is 409 `secret_rebind_required`. "Test connection" with an unsaved `config.base_url` or `account_id`
  never uses the stored secret: it needs a submitted `secret` or an explicit `secret: null` (test without a key),
  else 409 `secret_rebind_required`. The AAD (§9.2) enforces the same rule at the data layer.
- When an env variable changes the effective `base_url` (`SPOOR_OLLAMA_URL`) under a stored secret, the secret no
  longer decrypts and the provider is `secret_unavailable` until the admin re-enters it. operations.md says so.
- Request logging, error responses and audit `data` never contain the secret. The audit row records
  `secret: 'set' | 'cleared' | 'unchanged'`.
- pino's redact paths gain `*.secret`, `*.api_key`, `*.apiKey`, `*.secret_enc` and `*.config.secret`.

### 9.5 Outbound requests (auth-and-security.md, new section)

- Only instance admins set provider URLs. Requests use `redirect: 'error'`, `http:` or `https:` only, the timeouts
  of §3.5, and full TLS verification (it is never turned off; internal CAs go in `NODE_EXTRA_CA_CERTS`, documented in
  deployment.md).
- **Blocked destinations.** `assertOutboundUrl` refuses link-local and metadata addresses, both on the literal URL
  when it is saved and on the `dns.lookup` result before each request: 169.254.0.0/16, fe80::/10, `fd00:ec2::254`,
  100.100.100.200, and the names `metadata.google.internal` and `metadata`. No real provider runs there. Private
  RFC 1918 ranges, loopback and single-label hosts stay allowed, because Ollama and LM Studio usually run there. DNS
  rebinding between the check and the connection is a remaining risk, limited to instance admins.
- **Plain http with a key.** Sending a secret over `http:` to a host that is not loopback, RFC 1918 or single-label is
  refused unless the provider has `allow_plain_http: true`, which the UI sets only after a confirm dialog ("The key
  is sent unencrypted over the network").
- **Response caps** (`readCapped`): error and probe bodies 64 KiB; `GET {base}/models` and `/api/tags` 1 MiB and at
  most 500 ids; embedding responses `inputs × dims × 24 B + 64 KiB`; NDJSON pull lines 8 KiB each. A larger body is
  `bad_response`.
- **What an instance admin can learn about internal hosts.** "Test connection" and the probe return only the
  sanitised fields of §3.6, never whole bodies. They do still tell an instance admin whether a host answers and how
  fast, up to 300 characters of an `error` or `message` field of any JSON service, and the id list of a `/models` or
  `/api/tags` endpoint. That is accepted for instance admins, who already control the server's configuration.
- **Rate limits** (429 `busy`): "Test connection", the test embed of `POST /embedding/models`, "Check now" and "Pull
  again" share one limiter: one at a time and 10 a minute per admin, and 30 a minute for the instance.
  auth-and-security.md §11 lists these as an exception to "rate limiting is out of scope".

## 10. API (all under `/api/v1`)

IA = instance admin. Every write is audited at instance level (`project_id` NULL) with `via = 'web'`. Every response
of these routes has `Cache-Control: no-store`. The zod schemas and types live in `packages/shared/src/api/embedding.ts`.

**Permissions** (modules/auth/permissions.ts, auth-and-security.md §7):

- New action `embedding.manage`: instance admins only. It covers config, providers, models, test, probe, pulls,
  failures, retry, rekey and both defaults.
- New action `embedding.models.read`: any signed-in user (`GET /embedding/models/enabled`).
- Both are added to `permissions.test.ts` for every caller type.
- These routes are cookie-only (the global `rejectAuthorizationHeader` already keeps bearer tokens off `/api/v1`),
  have no MCP tool, and are not under `/p/:slug/api`. Error text, health and failures are never exposed over MCP.
- All mutating routes are POST, PATCH, PUT or DELETE with JSON bodies behind the global `originCheck`. No GET has a
  side effect: status polling never triggers a probe or a pull.

### 10.1 Shapes

```ts
ProviderJson = {
  id, kind, label, enabled, enabled_locked_by: string | null, remote: boolean, host_class: 'builtin' | 'self_hosted' | 'vendor',
  config: { [field]: { value: string | boolean | null, locked_by: string | null } },
  secret: { required, set, readable, overridden_by_env: boolean, locked_by: string | null, updated_at: string | null } | null,
  default_model: string | null,                 // tag
  state: 'ok' | 'secret_unavailable' | 'disabled' | 'env_conflict',
  status: { checked_at, reachable, version, error } | null,   // embedding_provider_status
  ollama?: { models: [{name, size, present_for: string[]}], loaded: [{name, size_vram, expires_at}],
             auto_pull_stopped: string[], pulls: PullJson[] }
}
ModelJson = {
  id, provider, tag, model, variant, dims, family: string | null, calibrated: boolean, label,
  catalog_key: string | null, max_input_tokens, query_prefix, passage_prefix, options, origin, enabled,
  locked_by: string | null,
  state: 'ok' | 'pulling' | 'secret_unavailable' | 'provider_disabled' | 'model_changed' | 'error',
  projects: { active: number, target: number, pinned: number, shared: boolean },  // counts without _shared
  health: HealthJson | null
}
HealthJson = {
  last_ok_at, last_error_at, last_error_kind, last_error_level, last_error, consecutive_failures, backoff_until,
  batch_size, last_latency_ms, pending: number, due: number, parked: number, embedded_last_hour_by_job: number
}
PullJson = { id, provider, model, reason, status, status_text, total, completed, error, created_at, started_at, finished_at }
ProjectEmbeddingErrorJson = { kind, at }        // non-admin view (§3.6)
```

### 10.2 Routes

| method | path | request | response |
|---|---|---|---|
| GET | `/embedding/config` | | 200 `{secrets: {key_set, key_id, previous_key_set, on_previous_key: number, unreadable: number}, default: {model, locked_by}, jobs_enabled: boolean, providers: ProviderJson[], models: ModelJson[], catalog: CatalogModel[]}` |
| POST | `/embedding/providers` | `{id, kind, label?, enabled?, config, secret?}` (`local` cannot be created; the reserved ids only for their kind) | 201 `ProviderJson`. 409 `already_exists`, `reserved_id`, `secrets_key_missing`; 400 `invalid_input`, `blocked_destination`, `plain_http_secret`. Audit `embedding.provider.create` (non-secret fields) |
| PATCH | `/embedding/providers/:id` | `{label?, enabled?, config?, secret?: string \| null}` | 200 `ProviderJson`. 409 `env_locked`, `model_in_use`, `secrets_key_missing`, `secret_rebind_required`. Audit `embedding.provider.update` (`data.fields`, old and new `base_url` and `account_id`, `data.secret`) |
| DELETE | `/embedding/providers/:id` | | 204. 409 `env_locked`, `builtin` (`local`), `model_in_use`. Deletes its unused models. Audit `embedding.provider.delete` |
| POST | `/embedding/providers/:id/test` | `{config?, secret?: string \| null, model?: string}`: unsaved values allowed (§9.4) | 200 `{ok, latency_ms, load_duration_ms, dims: number \| null, models: string[] \| null, error: {kind, message} \| null}`. 409 `secret_rebind_required`; 429 `busy`. Audit `embedding.provider.test` (host only) when it uses the stored secret or an unsaved URL |
| POST | `/embedding/providers/:id/probe` | kind `ollama` | 200 `ProviderJson` with fresh `status` and `ollama`. 429 `busy` |
| POST | `/embedding/providers/:id/pulls` | kind `ollama`; `{model}`, a configured model | 202 `PullJson` (the open one when a pull of it runs already). 400 for a model that is not configured; 429 `busy`. Audit `embedding.pull` |
| GET | `/embedding/pulls` | `?provider=&status=&open=true` | 200 `{items: PullJson[]}`, the newest 50 (the light endpoint polled during a pull) |
| POST | `/embedding/models` | `{provider, catalog_key?, model?, variant?, dims?, label?, max_input_tokens?, query_prefix?, passage_prefix?, options?}` | 201 `ModelJson` (after the test embed, or `state: 'pulling'`). 422 `test_failed` with `details: {kind, message, dims?}`; 409 `already_exists`, `tag_has_data`; 429 `busy`. Audit `embedding.model.create` |
| PATCH | `/embedding/models/:id` | `{label?, enabled?}` | 200 `ModelJson`. 409 `model_in_use`, `default_model`, `env_locked`. Audit `embedding.model.update` |
| POST | `/embedding/models/:id/accept-digest` | | 200 `ModelJson` (§8.3). Audit `embedding.model.accept_digest` (old and new digest) |
| DELETE | `/embedding/models/:id` | | 204. 409 as PATCH. Audit `embedding.model.delete` |
| PUT | `/embedding/providers/:id/default-model` | `{model: tag, dry_run?: boolean}` | 200 `{provider: ProviderJson, retargeted: [{slug, name}]}`. With `dry_run`, nothing is written. 409 `env_locked`. Audit `embedding.provider.default_model` (old and new tag) |
| PUT | `/embedding/default` | `{model: tag}` | 200 `{model}`. 409 `env_locked` (`SPOOR_EMBEDDING_DEFAULT`); 400 for a model that is not assignable. Audit `embedding.default` (old and new tag) |
| GET | `/embedding/failures` | `?model=&project=&parked=true\|false&cursor&limit` | 200 `{items: [{chunk_id, project: {slug, name}, item: {handle, title}, ordinal, attempts, parked, next_at, error, chars}], next_cursor}`, most attempts first |
| POST | `/embedding/retry` | `{model?, project?, chunk_ids?: string[]}` (at least one) | 200 `{reset: number}`. Resets attempts, `next_at` and the model's backoff, then nudges `embed-pending`. Audit `embedding.retry` |
| POST | `/embedding/secrets/rekey` | | 200 `{rekeyed: number}`. 409 `secrets_key_missing`. Audit `embedding.secrets_rekeyed` |
| GET | `/embedding/models/enabled` | (`embedding.models.read`) | 200 `{default: tag, models: [{tag, provider, provider_label, kind, host_class, label, dims, remote, multilingual, deprecated, state, is_provider_default}]}`: assignable models only, with no URLs, config or health. The project settings picker uses it |

All routes except the last need `embedding.manage`. `writeAudit` caps only `summary`; the `data` of these rows holds
only ids, tags, field names, hosts and counts.

**As built (S6):** the shared limiter answers 429 `rate_limited` with `Retry-After` (`busy` is a 503 in
`ERROR_STATUS`). Without the database registry the admin routes answer 501 `not_implemented`, and probe, pulls and
accept-digest do until the Ollama manager is bound (`embedding.setOllama`); the manager writes the `embedding.pull`
and `embedding.model.accept_digest` audit rows. A reserved id is 409 `reserved_id` (the create schema's refine is
mapped). `chunk_ids` of `POST /embedding/retry` are the decimal bigint ids the failures list gives (not uuids).
`GET /projects` gives `remaining: null` (chunks only), and `POST`/`PATCH /projects/:slug` answer with the same
embedding fields as `GET`.

Changed routes:

- `GET /projects`: each item gains `embedding: {model, label, provider_label, target, target_label, remaining: number |
  null, target_pending, target_total, pending, parked, error: boolean, pinned: boolean}` (`pinned` added in S8 for the
  admin projects list's "pinned" mark, §11.5). `pending` counts the project's due and backing
  off NULL chunks of its active and target models, `parked` the parked ones, and `error` is true when the active or
  target model's health has `consecutive_failures > 0` or the model is not usable. Two grouped queries for all
  projects on `chunks_pending_project_idx`, plus the target queries only for projects with a target.
- `GET /projects/:slug`: `embedding` gains `label`, `pinned: boolean`, `pending`, `parked`, `target_pending`,
  `target_total`, `provider_state` (the model's `state`) and `last_error`. For instance admins `last_error` is
  `{kind, message, at}`; for everyone else it is `{kind, at}` and the web shows a fixed text per kind (§3.6).
- `PATCH /projects/:slug` and `POST /projects`: `settings.embedding.model` (§10.3).
- `GET /projects/:slug/jobs`: `providers_enabled` stays, and lists the assignable tags; the re-embed block gains
  `target_pending`, `target_total` and `parked` (the parked chunks of the active and target models, as in
  `GET /projects/:slug`; the settings panel reads it while a re-embed runs).
- `GET /status`: the `embedding` block gains `models: [{tag, label, provider, kind, state, health: HealthJson}]`,
  `providers: [{id, kind, enabled, state, status}]` (replacing the old `[{name, tag, dims, remote}]`, which becomes
  `models`), `default_unusable: boolean`, `projects_on_disabled_model`, and `ollama: [{provider, reachable, version,
  models: [{name, enabled, present}], loaded, pulls}]`. `pull_active: true` tells the web to poll the pulls endpoint.
- `GET /instance` (public, unauthenticated): `providers` lists only the built-in and env-configured providers, one
  entry per provider default model, in the 0.9.1 shape, so admin-chosen ids, labels and models (`corp-vllm-gpu`) are
  never shown to anonymous callers. `default_provider` is the provider of the resolved instance default. The web
  stops using it for the picker.

### 10.3 Project settings (shared `settings.ts`)

`embedding` gets an optional `model` (a tag, TAG_RE, at most 200 characters):

```ts
embedding: { provider: string (1..32), model?: string }
```

- **No model means "follow the provider default".** `registry.forSettings` resolves `model` when it is set (it must
  be an assignable model of `provider`), otherwise the provider's default model. 0.9.1 settings (provider only)
  resolve as before, so changing `SPOOR_OLLAMA_EMBED_MODEL` or the provider default still re-targets those projects,
  as in 0.9.1.
- **A model is pinned only when someone chooses one.** The picker's first option per provider is "Provider default
  (currently <label>)", which stores `{provider}` only. Choosing a specific model stores `{provider, model}`.
- `PATCH { settings: { embedding: { model: '<tag>' } } }` fills `provider` from the model row. Sending both with
  different providers is 400. `model: null` unpins. A model that is not assignable is 400 `invalid_input` at
  `settings.embedding.model` (after the refresh of §6.5 and the `FOR SHARE` check of §6.3). A changed resolved tag
  sets `embedding_target` as today.
- `POST /projects` without `embedding` stores the instance default's provider only (unpinned), unless the request
  names a model. **As built (S4b):** when the instance default is not its provider's default model (an
  `instance_settings.embedding.default_model` of a provider whose default is another model), the provider alone would
  resolve to another tag, so the project (and `_shared`) is stored pinned to the instance default. A PATCH that names
  another provider without a model also unpins (the pin belonged to the old provider).
- `syncEmbeddingTargets` resolves with `forSettings`. A project whose model is no longer enabled keeps its active
  model and gets a warning in the log and on the Status page (`projects_on_disabled_model`), as now for a provider
  that is not enabled.
- **Transfer import** (`transfer/import.ts`) accepts the `model` key. When the tag is not assignable here, the project
  falls back to the provider default, else to the instance default, with an import warning. **Export** writes
  `model` only when it is pinned. A 0.9.1 importer refuses an archive whose settings carry `model`
  (`invalidArchive`); the CHANGELOG says so.
- **Downgrade note:** 0.9.1's strict settings schema rejects `embedding.model`, so a 0.9.1 server would fall back to
  defaults for every settings key of a pinned project when reading. It is in read-only mode on a 0.10.0 schema anyway
  (ADR-0061).

## 11. Web UI

Every string that comes from a provider (Ollama `status_text`, model names, `/api/show` fields, error text) is rendered
as React text or a `title` attribute only, never `dangerouslySetInnerHTML` or markdown, with control characters
stripped and the length capped.

### 11.1 New page `/admin/embedding` ("Embedding")

IA only. AdminNav gets an entry between Status and Jobs. The page has three tabs, chosen with `?tab=`, using a new
`ui/Tabs` component (extracted from the link tabs in SettingsPageImpl, which then uses it too).

**Providers** (default tab):

- A banner when `SPOOR_SECRETS_KEY` is not set ("API keys can only come from env until `SPOOR_SECRETS_KEY` is set"),
  a warning when secrets cannot be read, and "N keys use the previous secrets key" with "Re-encrypt".
- A banner when jobs are off (`SPOOR_JOBS=off`): "Background jobs are off: embeddings, probes and pulls do not run."
- "Instance default model": a select of assignable models. When env sets it, it is shown read-only with "Set by
  `SPOOR_EMBEDDING_DEFAULT`. Remove the variable to choose here". Choosing a remote model opens a confirm dialog:
  "New projects and `_shared` will send their text to <provider label> (<host class>)".
- One card per provider:
  - header: label, id, kind, badges (`remote`, `self-hosted` or `vendor`, `env`, `disabled`), health dot;
  - config form: env-locked fields read-only with the variable name;
  - secret: "Set" / "Not set" / "Set by `SPOOR_…`" / "Unreadable: enter it again" / "Ignored while `SPOOR_…` is
    set", with "Replace" and "Clear" (a password input that is never prefilled);
  - changing `base_url` asks for the key again when one is stored (§9.4), and opens a confirm dialog listing the
    projects on this provider and the new host: "Their text will be sent to <host>";
  - buttons: "Test connection" (shows latency, width, the error kind and message), Save, Disable, Delete (with a
    confirm dialog that lists blockers from 409 details).
  - A models table with the columns label (tag as tooltip), state, used by (active, target and pinned counts, linked
    to the admin projects list filtered by model; `_shared`, which that list does not show, is named next to the
    link instead of counted), pending, parked and an enabled switch. A row expander shows the
    rest: dims, window, source (catalog, custom, env, built-in), calibrated or not, last success, last error (kind and
    message), due, batch size, latency, embedded in the last hour by the background job, and for Ollama present /
    missing, the digest, a progress bar while a pull runs (`completed / total`, `status_text`) and "Pull again".
  - "Add model": a dialog with "From catalog" (entries of this kind that are not deprecated; dims options; Ollama
    download size) and "Custom" (name, optional variant, optional dims with "detect", window, prefixes, the kind's
    options). On submit, the dialog shows "Loading the model can take a minute", then the test embed result, or
    `pulling` for Ollama.
  - "Default model" select. On change, a `dry_run` first, then a confirm dialog: "N projects will re-embed: …".
- "Add provider": a dialog with kind, id (suggested from the kind; required and unique for `openai_compatible`, such
  as `lmstudio`), label, config, secret, and Test before Save. Plain `http:` with a key to a public host asks for
  confirmation (§9.5).

**Failures**: the `GET /embedding/failures` table with model and project filters, the parked toggle, and the error
text; "Retry selected", "Retry all of this model". An empty state says "Nothing is failing".

**Pulls**: the recent `ollama_pulls` rows with their provider; open pulls the list does not have yet are added from
the open-pulls poll, and the list is fetched again when a pull ends.

Hooks: `useEmbeddingConfig` (no polling), `useOpenPulls` (polls `GET /embedding/pulls?open=true` every 2 s while any
pull is open), mutations that invalidate `qk.embeddingConfig`, `qk.adminStatus`, `qk.projects` and
`qk.instanceModels`. New keys go in `api/keys.ts`.

### 11.2 `/admin/status`

The "Embedding" card shows the default model and a row per enabled model: state dot, label, pending / due / parked,
last error kind with the message on hover, and the backoff time when one is set. It links to `/admin/embedding`.
There is a warning line when `default_unusable` or `projects_on_disabled_model` is set, when any model is in backoff
or `model_changed`, and when an env provider is `env_conflict`.

A new **"Ollama"** card per Ollama provider shows reachable (with the error when not), version, checked at, and
"Check now". It lists the models (enabled ones marked present or missing; extra ones in grey), the loaded models (name,
VRAM, unloads at), and pull progress bars. The page itself polls `/status` every 15 s as now; only the pull bars poll
the pulls endpoint every 2 s while `pull_active`.

The "Chunks per embedding model" table gains a `parked` column.

### 11.3 Project settings, General tab (`EmbeddingPanel.tsx`)

- "Search uses: <label> (<provider label>, <dims> dims)", plus "provider default" or "pinned".
- The picker is a select grouped by provider (`<optgroup>`), filled from `GET /embedding/models/enabled`. Each group
  starts with "Provider default (currently <label>)"; then each model with label and dims, plus "remote",
  "self-hosted" or "vendor", and "multilingual" badges.
- The remote warning names the provider label and its host class: "Item text and search queries of this project will
  be sent to <provider label> (a vendor service)" or "(a self-hosted server)". The old "Keys stay in the server
  environment" becomes "Keys stay on the server."
- Saving sends `settings.embedding` with or without `model` (§10.3).
- While a re-embed runs: the progress bar driven by `target_pending / target_total` chunks, plus "N chunks failed
  repeatedly and are on hold" when the target has parked chunks.
- When `embedding.pending > 0` and no target: "N chunks waiting for embeddings". When `last_error` is set: an Alert
  with the fixed text for the kind (the full message for instance admins), and "An instance admin can see details
  under Admin, Embedding". When `parked > 0`: "N chunks failed repeatedly and are on hold".
- New tests: `EmbeddingPanel.test.tsx` (none exist today).

### 11.4 Project list `/projects` (`ProjectsPage.tsx`, `ProjectCard`)

Below the counts, one line: a small icon, the model label and a provider badge
(`embeddinggemma · ollama · 768`), plus at most one state badge in this order:

1. `re-embedding · N left` (accent), when a target is set; N is `target_pending` chunks;
2. `failing` (danger), when `error`;
3. `N parked` (warning);
4. `N pending` (muted), when `pending > 0`.

The full tag is in a `title` tooltip.

### 11.5 `/admin/projects` (`ProjectsAdminPage.tsx`)

Two new columns: **Model** (label, tag as tooltip, "pinned" when pinned) and **Embeddings** (the same badge as §11.4,
or "ok"). There is a filter `?model=<tag>`, linked from the models table (§11.1).

## 12. Observability: what is recorded and where it shows

| what | where it is recorded | where it shows |
|---|---|---|
| per-model health: last success, last failure (kind, level, text), consecutive failures, backoff, batch size, latency | `embedding_model_health` | Status card, Embedding page, project settings (kind only for non-admins) |
| per-chunk failures | `chunks.embed_attempts`, `embed_next_at`, `embed_error` | Failures tab, counts everywhere |
| pending, due and parked per model and project | queries on `chunks_pending_idx` and `chunks_pending_project_idx` | Status, Embedding page, project list, admin projects, project settings |
| throughput | `job_runs.stats.by_tag[tag].embedded` of `embed-pending`, summed over the last hour | Embedding page ("embedded in the last hour by the background job"; inline embeds are not counted), Jobs page (stats) |
| failed runs | `job_runs` with `status = 'error'`, `job_locks.last_status/last_error` (§3.7) | Jobs page (already) |
| provider reachability and Ollama state | `embedding_provider_status` | Status Ollama card, Embedding page |
| pulls | `ollama_pulls` | Status Ollama card, Embedding page |
| pending trend | `resource_samples.embeddings_pending` (unchanged) | Usage page |
| config changes | `audit_log` (`embedding.*`) | Admin audit page |
| logs | pino warn `embed-pending provider failure` `{tag, kind, level, message}` once per backoff; warn `embed-pending chunks parked` `{tag, count}` once per tag per run; warn at startup per `secret_unavailable` or `env_conflict` provider and for `default_unusable`; `embed-pending chunk failed` at debug | server log |

**Troubleshooting flow** (operations.md, "Embeddings stay pending"): a Status warning, then Admin, Embedding, the
model's last error and the Failures tab, then the action for its kind:

| kind | what to do |
|---|---|
| `unreachable` | check the URL from inside the container (`http://ollama:11434`, not `localhost`); "Check now" |
| `not_found` | pull the model (automatic with auto-pull; "Pull again"); for Cloudflare, check the model id |
| `auth` | replace the key; check the token's permission (Cloudflare: Workers AI) |
| `secret_unavailable` | set the right `SPOOR_SECRETS_KEY` (or `_PREVIOUS`), or enter the key again |
| `dims_mismatch` | add the model again with the width it returns, or with `send_dimensions` |
| `rate_limited` | wait; lower usage, or raise the provider's limit |
| `timeout` | nothing at first (the batch size adapts); for CPU Ollama, set `keep_alive` so the model stays loaded |
| `model_changed` | accept the new weights or re-embed under a new variant (§8.3) |
| systemic `bad_input` | the request format does not suit the server (for example `send_encoding_format`); fix the provider option |
| parked chunks | read the chunk error; `too_long` means the input exceeds the model's window: choose a model with a larger window |

## 13. Backup and restore

- A **full restore** (ADR-0039) restores the provider and model tables and the chunk columns with the dump. Provider
  config belongs with the projects and chunk tags of the same moment, so it is **not** written back the way the live
  `backup` settings are (ADR-0040).
- The data of `embedding_model_health`, `embedding_provider_status` and `ollama_pulls` is left out of the dump
  (`DUMP_EXCLUDED_TABLE_DATA` in backup/bundle.ts). They are ephemeral and hold internal error text and host data.
- After the restore, the startup steps run again. They also:
  - run `seedEmbeddingConfig` and `registry.reload()`;
  - write a fresh `embedding_generation` id (never the dump's), so every process reloads;
  - reset pending and parked chunks (`embed_attempts = 0, embed_next_at = '-infinity', embed_error = NULL`), because
    the environment may differ from the backup's.
- **Secrets:** a dump restored on the same instance (same `SPOOR_SECRETS_KEY`) works unchanged. `backup.json` gains
  `secrets_key_id` (the kid at backup time, or null; the kid is not secret). Restore prepare compares it with the live
  kids and warns:
  - when it equals the previous kid: "Provider keys in this backup use the previous secrets key; press Re-encrypt
    after the restore";
  - when it equals neither: "Provider API keys in this backup were encrypted with another key; enter them again after
    the restore, or set `SPOOR_SECRETS_KEY_PREVIOUS` to that key";
  - when the instance has no `SPOOR_SECRETS_KEY` (config refuses `SPOOR_SECRETS_KEY_PREVIOUS` alone): "... set
    `SPOOR_SECRETS_KEY` to the key used at backup time, or enter the keys again after the restore".
  The providers are `secret_unavailable` (§9.3) until then. operations.md tells operators to keep the secrets key with
  their off-site copy of the env, for as long as they keep the backups.
  As built (S9): one warning code `secrets_key` carries either message; `secretsKeyWarning` and the chunk reset
  `resetChunkQueue` are in backup/restore.ts (the reset runs after the startup steps, so a dump older than 0014 is
  migrated first); the key ids come from `BackupService.secrets`, built from the same config as the runtime's box.
- A 0.9.1 dump restored on 0.10.0 is migrated forward, and the seed step fills the tables from env.
- **Project archives and project restore** (ADR-0041): chunks are written pending, and the project keeps the archive's
  `settings.embedding`. When that model is not assignable here, the restored project falls back, in this order, to an
  assignable model with the same `remote` value as the archive's, else `local`, and never silently to a remote model.
  The restore result's warnings name the fallback.
- Exports and imports (`transfer`): §10.3.

## 14. Upgrade from 0.9.1

With zero action from the operator:

1. Migration 0014 adds the chunk columns and indexes, and repairs `dims` of pending rows. The index build holds chunk
   writes for about a second per million chunks (§5).
2. Migration 0015 creates the provider tables and the `local` rows.
3. The seed step creates `openai`, `voyage` and `ollama` rows and their env models from the same env vars, with the
   same tags and the same prompts. `SPOOR_EMBEDDING_DEFAULT`, when set, keeps choosing the same default; unset, the
   default is `local` as before.
4. Projects keep `settings.embedding.provider` without `model`. That resolves to the provider's default model, the
   env model, so `syncEmbeddingTargets` sets no new target.
5. Pending chunks of a blocked tag start at `embed_attempts = 0` and begin to advance on the first `embed-pending` run.
   With Ollama they now go 8 at a time with a 27 s timeout (120 s for the first request after idle).
6. When the Ollama env model is not pulled and auto-pull applies (default on), a background probe queues a pull. That
   is the only new outbound effect. The upgrade notes say so, give the download size, and say how to turn it off
   (`SPOOR_OLLAMA_AUTO_PULL=false`, or the Providers page).
7. No `SPOOR_SECRETS_KEY` is needed until an admin wants to store a key in the database.

Upgrade notes also say:

- compose installs get `SPOOR_EMBEDDING_DEFAULT: ${SPOOR_EMBEDDING_DEFAULT:-}`; an explicit `SPOOR_EMBEDDING_DEFAULT=local`
  in `.env` keeps the instance default locked in the UI until it is removed;
- `SPOOR_SECRETS_KEY` must be added to a custom compose file's app service to reach the container;
- 0.10.0 is a feature release with one-way migrations (§20 Q1).

Downgrade to 0.9.1 after 0014 has run: the schema-newer guard (ADR-0061) refuses writes. The way back is the
`pre-update` backup, as for every release with a migration. Archives exported from 0.10.0 with a pinned model are
refused by a 0.9.1 importer (§10.3).

## 15. Test plan

Pure unit tests (vitest, no DB; time through an injectable clock, also for `AbortSignal.timeout`):

- `errors.test.ts`: `classifyHttp` per status and provider (Gemini `API_KEY_INVALID`, Cloudflare `success:false`
  codes, `too_long` messages, 429 `Retry-After` in seconds and as a date); `classifyNetwork` uses only `err.code`;
  `sanitizeProviderText` redacts the raw, trimmed and URL-encoded secret before normalising, a secret with a stray
  `\n`, Bearer, `sk-`, `AIza`, `key=`, opaque 32+ runs (but not `sha256:<hex>`), the base URL and host; strips control
  characters and caps at 300.
- `tuner.test.ts`: halving to 1, doubling after 3 fast successes, never above `max`; `boostTimeout` and its decay.
- `embed-batch.test.ts`: bisection, blame and classification with a scripted fake provider and a fake store:
  - a poison chunk among 63 good ones is isolated, the 63 are written, and the poison gets attempt 1;
  - a 400 for every input parks nothing and records one systemic failure (blame needs proof);
  - 3 failed leaves in a row with no success stop the bisection;
  - `too_long` at size 1 after a success parks at once;
  - a timeout is never bisected: it halves the size and ends the tag; a size-1 timeout with no success in the run
    counts no attempt and boosts the timeout;
  - a fake provider that stays busy after an abort gets no further requests in that run;
  - an abort from the job signal is `Stop`: no attempt, no tuner change, nothing recorded.
- `search-jobs.test.ts`: the handler marks work on `failed`, `systemic` and `provider_errors`; throws `JobError` only
  for provider-level or systemic failures with nothing embedded; stays `ok` for chunk-only failures.
- `secrets.test.ts`: seal/open round trip; a wrong AAD (other provider id, kind or origin) fails; a wrong key is
  `secret_unavailable`; the kid is derived by HKDF and stable; the previous key opens; a tampered tag or header fails;
  `open` refuses a malformed header before decrypting.
- Provider tests with a fake `fetch` (one file per new provider): exact URL, headers and body per §4.3 (Cloudflare
  `text` and `input` formats, `pooling`, `dimensions`; Gemini `taskType` versus prompts and `outputDimensionality`;
  OpenAI-compatible with and without key and `dimensions`; Ollama `dimensions`, `keep_alive`, bearer); both Cloudflare
  response shapes; width, count and order checks; size caps; the signal is passed on; `buildPath` refuses
  `@cf/../../user/tokens/verify` and `x/../../files`; the secret never appears in `JSON.stringify(provider)`.
- `http.test.ts`: `assertOutboundUrl` blocks link-local, metadata names and IPs (literal and after lookup), allows
  RFC 1918, loopback and single-label hosts; plain http with a key to a public host is refused without
  `allow_plain_http`.
- `registry.test.ts`: raw-env precedence and locks (zod defaults lock nothing); objects reused when inputs are equal
  (hash over `secret_enc`); `forSettings` with and without `model`; an unusable default stays the default; a row with
  an unsafe tag is skipped; `SPOOR_EMBEDDING_DEFAULT` unset versus set.
- Shared: `embedding-catalog.test.ts` (every tag passes TAG_RE, dims 1 to 2000, keys unique, families as expected;
  **prompt parity**: `catalogFor('ollama', m)` gives exactly the 0.9.1 `PROFILES` prompts and `maxInputTokens` for
  every family, and for the `:tag` and `hf.co/...` spellings); `settings.test.ts` (`defaultsKey` for
  `ollama:embeddinggemma/768` (measured), `ollama:embeddinggemma/512` and an `openai_compatible` embeddinggemma (not
  measured), legacy tags without a row; `settings.embedding.model` validation); the TAG_RE text equals the DB CHECK.
- `config.test.ts`: `SPOOR_SECRETS_KEY` format (base64, base64url, hex of 32+ bytes; a passphrase is refused), the
  `_FILE` variants, the three `_PREVIOUS` errors, `SPOOR_EMBEDDING_DEFAULT` with no default and with a custom id,
  `SPOOR_OLLAMA_AUTO_PULL`.
- `permissions.test.ts`: `embedding.manage` and `embedding.models.read` for every caller type.

Integration tests (real Postgres, the existing harness, `test/ports.ts` fakes; time controlled by writing
`embed_next_at` and `backoff_until` directly):

- Migrations: 0014 and 0015 apply on a 0013 database with data; the dims repair works; the `local` rows exist and the
  seeded tag equals `LOCAL_TAG`; the journal entries exist.
- Queue (`embed-pending.integration.test.ts`):
  - head-of-line regression: the oldest batch always times out, later chunks of another tag still embed, and the
    timed-out rows keep `embed_attempts = 0`;
  - poison chunk parked after 8 blamed failures; parked rows (`'infinity'`) are not read by the due query (checked
    with `EXPLAIN` row estimates on 10,000 parked rows);
  - time fairness: a slow tag (fake latency) and a fast tag both progress, and the fast tag gets most requests;
  - re-embed rows (`now()`) come after fresh write rows (`-infinity`);
  - deadline: no request starts that cannot finish before it; the lease is renewed during a long bisection;
  - a registry reload during a run uses the new provider object from the next batch.
- Re-embed: target chunks pending, then cut-over after embed-pending; **cut-over while some target chunks are parked**
  completes and reports `parked`; no cut-over while the target is in backoff.
- Upgrade: an env-only 0.9.1 setup with Ollama projects (models `embeddinggemma`, `embeddinggemma:300m`) starts, seeds
  rows with the same tags and prompts, and sets no target.
- `embedding.integration.test.ts`: every route of §10.2 with permissions (IA only; a project admin gets 403;
  bearer tokens refused; a cross-origin POST refused), audit rows without secrets, `env_locked`, `reserved_id`,
  `model_in_use` with the widened references, `tag_has_data`, `secrets_key_missing` (and `secret: null` allowed
  without a key), `secret_rebind_required` on a `base_url` change and on a test with an unsaved URL, a write-only
  secret that is never in any response, the test embed with dims autodetect, `dry_run` retarget lists, retry
  resetting attempts, rekey with compare-and-swap.
- Projects: the `GET /projects` embedding fields; a non-admin gets `last_error` without `message`; a PATCH with
  `settings.embedding.model` pins and sets the target; `model: null` unpins; a disabled model is 400; `POST /projects`
  stores the provider only; transfer import with an unknown `embedding.model` falls back with a warning.
- Two processes (two registries on one database):
  - a config change in one is picked up by the other within one generation check;
  - after a restore puts back an older generation value, the other process still reloads;
  - a concurrent disable in one and a project PATCH to that model in the other: exactly one succeeds;
  - both run the seed at once: no duplicate rows, no error.
- Ollama manager against a fake Ollama HTTP server (node `http` in the test): the probe parses version, tags and ps;
  a pull streams per-layer progress into summed `total` and `completed`, then `success` clears the backoff; a stream
  `error` fails the pull; a stalled stream fails after the idle timeout (shortened in tests); a 404 during embed
  queues a `not_found` pull once per hour (read from the table); 3 failed auto pulls stop auto-pull; a second process
  starting during a live pull does not requeue it, and a stale `running` row is requeued; a digest change found by the
  probe sets `model_changed` and stops embedding; a periodic probe queues a pull when Ollama comes up late.
- Restore: a full restore of a dump with encrypted secrets on an instance with another key gives
  `secret_unavailable` and a prepare warning; the ephemeral tables are not in the dump; chunk attempts are reset; a
  fresh generation id is written.

Web unit tests (vitest + Testing Library, `mockApi`):

- `EmbeddingAdminPage.test.tsx`: env-locked fields read-only; the secret field never prefilled; a `base_url` change
  asks for the key and shows the projects and host; Test connection results; Add model from catalog and custom; the
  in-use 409 dialog listing projects; pull progress and "Pull again" with its warning; provider strings rendered as
  text.
- `StatusPage.test.tsx`: the model health rows, the Ollama card, the warning lines.
- `EmbeddingPanel.test.tsx`: the grouped picker with "Provider default", sending `model` only when chosen, chunk-based
  progress, pending, parked and error alerts (kind text for non-admins).
- `ProjectsPage.test.tsx` and a new `ProjectsAdminPage.test.tsx`: the model label and badge precedence.

e2e (Playwright): `e2e/support/embed-stub.mjs` (an OpenAI-compatible stub with deterministic vectors) lands with the
API slice; `fullstack.spec.ts` is extended in the web slices: open Admin, Embedding; add an OpenAI-compatible provider
pointing at the stub; add a custom model (dims detected); switch a project to it; see "re-embedding" on the project
list and then the new model label. `e2e/support/server.mjs` runs the database-backed `DynamicEmbeddingRegistry` (as
`src/index.ts`) with a bag-of-words fake built for the `local` model, so these steps hit the real admin routes.

Manual check before release, with real accounts (recorded in the PR, not in CI): Ollama on CPU with the old blocked
backlog and a cold model; Cloudflare bge-m3 (to confirm the `text` body) and embeddinggemma-2; Gemini
gemini-embedding-001 at 768 and gemini-embedding-2, with a batch of 100; LM Studio or vLLM; OpenRouter.

## 16. ADRs to write (from ADR-0074; "Decided by the owner, Ladislav Soukup, on 2026-11-30")

| ADR | title | decision in one line |
|---|---|---|
| 0075 | The embedding queue keeps per-chunk attempts, bisects failing batches, blames a chunk only with proof, and backs off per model | Chunks get attempts, next time and last error; input failures are bisected and count against a chunk only after a success of the same tag in the run, else they are systemic; parked chunks sit at `'infinity'`; timeouts halve and are never bisected; models share the run by time |
| 0065 | Re-embed only re-chunks; embed-pending is the only background embedding path | The re-embed job writes pending target chunks behind fresh writes and nudges embed-pending; cut-over ignores parked chunks; progress counts chunks |
| 0066 | Embedding providers and models are configured in the database by instance admins; raw env overrides and locks per field | Tables `embedding_providers` and `embedding_models`; env (set and non-empty in the raw environment) beats DB beats defaults per field, applied as an in-memory overlay; the four built-in ids are reserved; `SPOOR_EMBEDDING_DEFAULT` has no default |
| 0067 | Provider secrets are encrypted at rest with AES-256-GCM under `SPOOR_SECRETS_KEY` and bound to their destination | HKDF from a random 32-byte key; AAD binds provider id, kind and URL origin; a URL change needs the secret again; key id per ciphertext; the previous key is read, re-encryption is an explicit step; without a key no secret is stored; an unreadable secret makes the provider unavailable, never fails startup |
| 0068 | Projects follow a provider default or pin an enabled model; a model's identity is immutable and a used model cannot be disabled | `settings.embedding.model` only when chosen; tag, prompts and options never change; a tag with data cannot be created again; disabling or deleting a model in use is refused, checked in the database transaction |
| 0069 | The provider registry is a reloadable snapshot with a random generation id | Immutable snapshots swapped atomically; in-flight work keeps its object; every process compares `instance_settings.embedding_generation` every 15 s and at each job run |
| 0070 | Spoor manages Ollama: probe job, auto-pull of enabled models, pull rows with heartbeats, digest checks | `embedding-probe` every 5 minutes; `ollama-pull` streams `/api/pull` into `ollama_pulls`; auto-pull on by default, capped, `SPOOR_OLLAMA_AUTO_PULL`; a changed digest stops embedding until an admin decides |
| 0071 | New providers Cloudflare Workers AI (native), Google Gemini and generic OpenAI-compatible, called with fetch | Native Cloudflare `/ai/run/{model}`, Gemini `batchEmbedContents` with `x-goog-api-key`, OpenAI-compatible `/embeddings` with optional key; model names checked per kind; no SDKs; link-local blocked, response sizes capped |
| 0072 | A model catalog in @spoor/shared; measured dedupe and recall defaults apply only to the measured configuration | Catalog entries give dims, window, prompts, options and family; measured values are keyed kind, family and dims; others get the general defaults and are marked uncalibrated |
| 0073 | Provider errors carry a sanitised excerpt of the provider's message, shown in full to instance admins only | Refines the "status only" rule of `remoteError` (search-and-digest.md §2): a short JSON error field or a fixed network text, secrets redacted before normalising, capped at 300; project members see the kind only |
| 0074 | The embedding work and the all-projects live dashboard ship together as one feature release, 0.10.0 | One minor release with migrations 0014 and 0015; no separate fix release |

The queue decision was planned here as 0064, but that number already held the Spoor-drafted release-scope decision
(superseded by ADR-0074), so it is recorded as ADR-0075. `docs/adr/README.md`'s index stops at ADR-0041. The work adds
entries for 0042 to 0075 (one line each, as the index has), so the index is complete again.

## 17. Docs to update in the same work

- `docs/design/search-and-digest.md` §2 (providers, registry, interface, the `remoteError` rule) and §3
  (embed-pending, re-embed): rewritten to point here for detail.
- `docs/design/data-model.md`: the new tables, the chunk columns and indexes, `instance_settings.embedding` and
  `embedding_generation`, `settings.embedding.model`.
- `docs/design/api.md`: §4.1 projects (list and get fields, settings), a new section "Embedding (IA)" with §10, §10.4
  status, the `/instance` change.
- `docs/design/web-ui.md`: route table (`/admin/embedding`), §8 admin pages, the project cards and admin projects
  columns, the settings panel, polling, the `ui/Tabs` component.
- `docs/design/cleanup-and-jobs.md` §4: the jobs `embedding-probe` and `ollama-pull`, embed-pending recording,
  pull retention in cleanup.
- `docs/design/auth-and-security.md`:
  - §7: the matrix rows `embedding.manage` and `embedding.models.read`;
  - §10: tags are admin input, validated by zod, a DB CHECK and `assertSafeTag`, with one TAG_RE from shared (no
    longer "from server config");
  - §11: the rate-limit exception (§9.5);
  - §12: keys are never written to the DB **except encrypted** (ADR-0067); project settings store the provider and,
    when pinned, the model tag; the `SPOOR_SECRETS_KEY*` rows;
  - §15: the updater worker reads the container's `Config.Env`, which now includes `SPOOR_SECRETS_KEY`;
  - new sections: secrets at rest, outbound requests (§9.5), error text and who sees it, the new audit actions.
- `docker-compose.yml`: `SPOOR_EMBEDDING_DEFAULT: ${SPOOR_EMBEDDING_DEFAULT:-}`, the `SPOOR_SECRETS_KEY*` variables
  and `SPOOR_OLLAMA_AUTO_PULL`.
- `docs/design/deployment.md`: §5 (env) `SPOOR_SECRETS_KEY`, `_PREVIOUS`, `_FILE`, the key format,
  `SPOOR_EMBEDDING_DEFAULT` semantics, `SPOOR_OLLAMA_AUTO_PULL`, `NODE_EXTRA_CA_CERTS`; the compose copy; a secrets
  file mount.
- `docs/operations.md`: the Ollama section (auto-pull and how to turn it off, probe, the Status card, digests),
  "Embeddings stay pending: troubleshooting" (§12), secrets key setup, rotation, keeping old keys with old backups,
  restore on another instance, the 0.10.0 upgrade notes (§14).
- `README.md`: the env table, "Optional: better search with Ollama" step 3 (no manual pull needed; the auto-pull
  switch; the compose override's `ollama` service may start after Spoor), a new "Other embedding providers" section.
- `.env.example`: `SPOOR_SECRETS_KEY`, `SPOOR_OLLAMA_AUTO_PULL`.
- `docs/user-guide.md`: the project embedding panel (provider default versus pinned) and the project list badges.
- `ARCHITECTURE.md` and `GLOSSARY.md`: the registry snapshot, provider vs model, "parked chunk", "systemic failure".
- `CHANGELOG.md` `[0.10.0]`: Added (providers, admin page, Ollama manager, observability), Fixed (the head-of-line
  block, the missing HNSW index for projects created on a non-local model), Changed (re-embed path, error text,
  `SPOOR_EMBEDDING_DEFAULT` without default, compose), Upgrade notes.
- `docs/design/deviations.md`: entry G15 (Voyage tested only against a fake) extended to Cloudflare and Gemini.
- `docs/adr/README.md`: the index (§16).

## 18. Implementation plan (vertical slices)

Each slice ends with lint, typecheck, its tests green, and its docs updated. Slices in the same wave can run in
parallel; their file lists do not overlap. One slice owns each existing file in a wave.

**Release cut point:** S0a and S1 together fix the reported bug, need only migration 0014, and can ship alone as a
fix release (§20 Q1).

**Wave 0**

**S0a. Queue foundation.** depends_on: none.
- Scope: migration 0014 (with the Drizzle journal and snapshot); the chunk columns in db/schema.ts;
  `providers/errors.ts` (`ProviderError`, `classifyHttp`, `classifyNetwork`, `sanitizeProviderText`);
  `providers/http.ts` (`readCapped`, `assertOutboundUrl`, `buildPath`); the new provider fields in ports.ts (`kind`,
  `remote`, `hostClass`, `batch`, the timeouts, `opts`), implemented by the existing providers with their constants.
- Files: db/migrations/0014_embedding_queue.sql, db/migrations/meta/*, db/schema.ts, ports.ts, providers/errors.ts,
  providers/http.ts, providers/{local.ts, ollama.ts, remote.ts} (fields only), test/ports.ts fakes.
- Tests: migration integration (0013 to 0014 with data, dims repair), errors and http unit tests.
- Docs: data-model.md (chunk columns).

**Wave 1**

**S1. Queue fix (the bug).** depends_on: S0a.
- Scope: §3 completely. The `embedPending` rewrite (time-fair scheduling, `embedBatch`, bisection with proof, chunk
  state, deadline and lease rules, `Stop`); `tuner.ts`; the `embedding_model_health` store (`modules/search/health.ts`,
  a 10 s cache for inline readers, buffered inline writes); `ProviderError` thrown by the 4 existing providers with
  sanitised text, response caps and the abort signal; one request per job batch; the inline write path skipping models
  in backoff; the `rebuildItemChunks` change and the cut-over and progress rules (§3.8) with `target_pending` and
  `target_total` in `GET /projects/:slug` and `/jobs`; the EmbeddingPanel progress bar on chunks; handler recording
  (§3.7); `prepareForTag` dims; `ensureHnswIndex` on project create and model change. S1 owns every change to the
  existing provider files in this wave.
- Files: modules/search/{jobs.ts, service.ts, tuner.ts, health.ts}, modules/jobs/search-jobs.ts,
  providers/{ollama.ts, remote.ts, local.ts, util.ts}, modules/projects/service.ts (progress fields and the index),
  packages/shared/src/api/projects.ts (progress fields), packages/web/src/pages/settings/EmbeddingPanel.tsx (progress
  only).
- Tests: the unit and integration queue tests of §15, re-embed integration (cut-over with parked chunks), handler
  tests.
- Docs: search-and-digest.md §3, cleanup-and-jobs.md §4, operations.md troubleshooting (the kinds S1 produces),
  ADR-0075, ADR-0065, ADR-0073, CHANGELOG (Fixed).

**S0b. Provider foundation.** depends_on: S0a. Parallel with S1.
- Scope: migration 0015; the Drizzle schema of the new tables; `packages/shared/src/embedding-catalog.ts` with
  `catalogFor` and `ollamaModelFamily`; the zod and types of `packages/shared/src/api/embedding.ts` (§10.1) and of
  `settings.embedding.model`; TAG_RE exported from shared; `defaultsKey` (§6.2); the `EmbeddingRegistry` interface
  change (`generation: string`, `forSettings`) with the old registry implementing it.
- Files: db/migrations/0015_embedding_providers.sql, db/migrations/meta/*, db/schema.ts, packages/shared/src/{
  embedding-catalog.ts, api/embedding.ts, settings.ts, index.ts}, providers/registry.ts (interface only),
  providers/util.ts is not touched (S1 owns it).
- Tests: migration integration (0014 to 0015, `LOCAL_TAG`, TAG_RE equals the CHECK), catalog unit (prompt parity),
  settings unit (`defaultsKey`).
- Docs: data-model.md (tables), ADR-0072.
- Note: S0b runs after S0a's schema.ts change is merged, then in parallel with S1 (S1 does not touch schema.ts).

**S2. Secrets.** depends_on: none. Parallel with S1 and S0b.
- Scope: §9.1 to §9.3: `lib/secrets.ts` (seal, open with current and previous key, kid, binding); config.ts (the
  four variables, the key format, the config errors, `SECRET_VARS`, the startup log line); the pino redact paths; the
  rekey function (the route comes in S6).
- Files: lib/secrets.ts, config.ts, lib/logger.ts, .env.example, docker-compose.yml (the `SPOOR_SECRETS_KEY*` lines).
- Tests: secrets.test.ts, config.test.ts.
- Docs: deployment.md §5 and the compose copy, auth-and-security.md (secrets at rest, §12, §15), operations.md (key
  setup, rotation, old keys and backups), ADR-0067.

**Wave 2** (after S1 and S0b)

**S3a. New provider classes.** depends_on: S0a, S0b. Parallel.
- Scope: §4.3 for the new files only: `OpenAICompatibleProvider` (for kinds `openai` and `openai_compatible`),
  `CloudflareProvider`, `GeminiProvider`, built from a model-row input object, with the per-kind model checks,
  `buildPath`, caps, `#private` secrets. No registry wiring yet.
- Files: providers/{openai-compatible.ts, cloudflare.ts, gemini.ts}.
- Tests: the fake-fetch provider tests of §15 for these classes.
- Docs: search-and-digest.md §2 provider list, ADR-0071.

**S3b. Existing provider extras.** depends_on: S1, S0b. Parallel.
- Scope: Ollama `dimensions`, `keep_alive`, bearer key, prompts from the model row via `catalogFor`; Voyage built from
  a model-row input object; `OpenAIProvider` removed from remote.ts in favour of S3a's class (the import switch is in
  S4a).
- Files: providers/{ollama.ts, remote.ts}.
- Tests: Ollama and Voyage fake-fetch tests; prompt parity through the provider.
- Docs: none beyond S3a.

**S4a. Registry snapshot, seed, startup (no behaviour change).** depends_on: S0b, S2. Parallel with S3a and S3b.
- Scope: `DynamicEmbeddingRegistry` with `reload`, the raw-env overlay and locks, object reuse, the generation id
  watcher, the validation-miss refresh, `invalid_tag` and `env_conflict`; `seedEmbeddingConfig` under the advisory
  lock; the new startup order in runtime.ts (background Ollama probe hook as a no-op until S5);
  `SPOOR_EMBEDDING_DEFAULT` without default and the compose change; `buildProvider` for the existing kinds.
- Files: providers/registry.ts, runtime.ts, config.ts (`SPOOR_EMBEDDING_DEFAULT`, `SPOOR_OLLAMA_AUTO_PULL`),
  docker-compose.yml (`SPOOR_EMBEDDING_DEFAULT`, `SPOOR_OLLAMA_AUTO_PULL`), modules/search/index.ts.
- Tests: registry.test.ts; the upgrade integration test (same tags, same prompts, no target); the two-process reload
  and restore-generation tests; the concurrent seed test.
- Docs: search-and-digest.md §2 registry, README and operations.md env tables, ADR-0066, ADR-0069.
- Note: S2 and S4a both touch config.ts; S4a starts after S2 is merged.

**Wave 3**

**S4b. Config service and project model choice.** depends_on: S3a, S3b, S4a.
- Scope: §6.3, §6.4, §7.3 remainder and §10.3: `buildProvider` for every kind; the config service (create, patch and
  delete of providers and models with the in-use, `FOR UPDATE`/`FOR SHARE`, reserved-id, env-lock, rebind and
  `tag_has_data` rules, the test embed with `testTimeoutMs`, the default-model `dry_run`, rekey), with no HTTP routes
  yet; project create, patch and `syncEmbeddingTargets` with `settings.embedding.model` (provider default versus
  pinned); `ensureSharedProject` with the default model; the project-restore fallback and the transfer import and
  export rules.
- Files: providers/registry.ts, modules/search/config-service.ts (new), modules/projects/service.ts,
  modules/search/jobs.ts (`syncEmbeddingTargets` only), modules/backup/project-restore.ts, modules/transfer/{import.ts,
  export.ts}.
- Tests: the config service integration tests, the concurrent disable and PATCH test, project PATCH with `model`,
  transfer import fallback.
- Docs: data-model.md settings, ADR-0068.

**Wave 4** (after S4b)

**S5. Ollama manager.** depends_on: S4b. Parallel.
- Scope: §8: the probe, `/api/show` checks, digests and `model_changed`, the jobs `embedding-probe` and `ollama-pull`
  (JOB_NAMES, definitions), the background startup probe and pulls, periodic-probe pulls, auto-pull limits, stale-row
  requeue, the `not_found` pull trigger in embed-pending (a hook S1 leaves as a no-op callback), pull retention in
  cleanup.
- Files: modules/search/ollama-manager.ts, modules/jobs/definitions.ts, ports.ts (JOB_NAMES), modules/jobs/cleanup.ts,
  runtime.ts (replacing the no-op hook).
- Tests: the fake Ollama server integration tests of §15.
- Docs: operations.md Ollama section, README Ollama section, cleanup-and-jobs.md §4, ADR-0070.

**S6. HTTP API, permissions and observability queries.** depends_on: S4b. Parallel with S5 (the pull, probe and
accept-digest routes call the manager through an interface and answer 501 until S5 is merged).
- Scope: every route of §10.2 with `embedding.manage` and `embedding.models.read`, audit, rate limits and `no-store`;
  the health, pending, parked and throughput queries (`modules/search/observability.ts`); the `GET /projects` and
  `GET /projects/:slug` fields with the admin-only error message; the `/status` embedding block; the reduced
  `/instance` list; `e2e/support/embed-stub.mjs`.
- Files: modules/search/{embedding-routes.ts, observability.ts}, modules/auth/permissions.ts,
  modules/projects/routes.ts, modules/status/service.ts, app.ts, packages/shared/src/api/projects.ts,
  packages/web/e2e/support/embed-stub.mjs.
- Tests: embedding.integration.test.ts, permissions.test.ts, projects.integration.test.ts (list fields), status tests.
- Docs: api.md (new section, §4.1, §10.4), auth-and-security.md (§7, §10, §11, audit actions, outbound requests).

**S6w. Web API client layer.** depends_on: S0b (types); finished against S6's routes. Parallel with S5 and S6.
- Scope: types, endpoints, query keys, hooks (`useEmbeddingConfig`, `useOpenPulls`, `useEnabledModels`, the
  mutations) and `mockApi` fixtures for every route of §10.2 and the changed project and status fields; the `ui/Tabs`
  component and its use in SettingsPageImpl.
- Files: packages/web/src/api/{endpoints.ts, types.ts, keys.ts, hooks.ts}, packages/web/src/test/mockApi fixtures,
  packages/web/src/ui/Tabs.tsx, pages/settings/SettingsPageImpl.tsx.
- Tests: hook tests with `mockApi`; Tabs test.
- Docs: web-ui.md (Tabs).

**Wave 5** (after S6 and S6w; S5 for the Ollama parts)

**S7. Web: the admin Embedding page.** depends_on: S6, S6w (S5 for the pull UI). Parallel.
- Scope: §11.1: page, tabs, dialogs (add provider, add model, rebind, egress confirms, in-use), the models table with
  row expander, AdminNav and router entry; the e2e steps for the admin page.
- Files: packages/web/src/pages/admin/{EmbeddingAdminPage.tsx, embedding/*.tsx, index.tsx}, router.tsx,
  components/Nav.tsx, packages/web/e2e/fullstack.spec.ts (admin steps).
- Tests: EmbeddingAdminPage.test.tsx, e2e.
- Docs: web-ui.md (route table, §8).

**S8. Web: Status page, project settings, project lists.** depends_on: S6, S6w (S5 for the Ollama card). Parallel.
- Scope: §11.2 to §11.5: the Status cards, the EmbeddingPanel picker and alerts, the project card line and the admin
  projects columns, a shared `EmbeddingBadge` component; the e2e steps for the project list.
- Files: pages/admin/StatusPage.tsx, pages/settings/EmbeddingPanel.tsx, pages/ProjectsPage.tsx,
  pages/admin/ProjectsAdminPage.tsx, components/EmbeddingBadge.tsx. (S7 owns fullstack.spec.ts; S8 adds its steps
  in a second spec file, `embedding-projects.spec.ts`.)
- Tests: StatusPage, EmbeddingPanel, ProjectsPage and ProjectsAdminPage tests, e2e.
- Docs: web-ui.md, user-guide.md.

**Wave 6**

**S9. Backup and restore, release.** depends_on: S1 to S8.
- Scope: §13: `DUMP_EXCLUDED_TABLE_DATA`, `backup.json` `secrets_key_id`, the restore-prepare warnings, the
  post-restore steps (seed, fresh generation id, chunk resets); the version bump in the 5 package.json files; the
  CHANGELOG; ARCHITECTURE, GLOSSARY and the ADR index; the final pass over §17; the manual provider checks of §15;
  ADR-0074.
- Files: modules/backup/{bundle.ts, restore.ts, restore-routes.ts}, package.json files, CHANGELOG.md,
  ARCHITECTURE.md, GLOSSARY.md, docs/adr/README.md, docs/operations.md (upgrade notes).
- Tests: restore integration (secrets, exclusions, resets, generation).
- Docs: operations.md backup section and 0.10.0 upgrade notes, deviations.md.

## 19. Review resolutions

Three reviews (security, compatibility, operations) were made of revision 1. Every blocker and major point was
accepted unless the table says otherwise; minor points are summarised after the tables.

### 19.1 Security

| point | resolution |
|---|---|
| B1 secrets sent to a changed URL | Accepted. A `base_url` or `account_id` change, or a test with an unsaved URL, needs the secret again or `secret: null` (409 `secret_rebind_required`); the AAD binds id, kind and origin; PATCH audits old and new values (§9.2, §9.4, §10.2). The optional password re-auth is not added: the rebind rule already makes a stolen session unable to redirect a stored key |
| M1 error text exposure | Accepted. Full text for instance admins only, `{kind, at}` for members; network texts from `err.code`; secrets redacted before normalising, also the submitted one; secret format checked on write; opaque 32+ runs redacted (§3.6, §7.1, §10.2) |
| M2 model names as URL paths | Accepted. Per-kind patterns in zod and DB CHECKs, `buildPath` pathname check (§4.3, §5). Segments are not percent-encoded, because the patterns allow no character that needs it and Cloudflare's route uses a literal `@` |
| M3 SSRF | Accepted: honest statement (a), link-local and metadata block on save and after lookup (b), response caps (c), pulls only for configured models (d), plain http with a key refused without `allow_plain_http`, TLS never off, `NODE_EXTRA_CA_CERTS` (e) (§8.2, §9.5). The env opt-out for link-local is not added until someone needs it |
| M4 permissions | Accepted: `embedding.manage`, `embedding.models.read`, tests, cookie-only, never over MCP (§10) |
| M5 key strength | Accepted: base64, base64url or hex of at least 32 bytes; the config errors; four `SECRET_VARS` (§9.1) |
| M6 rotation edge cases | Accepted, merged with compat M16: re-encryption is an explicit, locked, compare-and-swap step; restore warns about old kids; old keys are kept as long as their backups; `secret: null` works without a key (§9.3, §13) |

Minor: m1 (redact paths, `#private`, no raw fetch errors, hash over `secret_enc`), m2 (audit test, model create, old
and new tags, no provider error in `data`), m3 (egress confirms, project-restore fallback by `remote`, host class in
warnings, query text mentioned; the per-model "offered to projects" flag is §20 Q4), m4 (`/instance` lists only
built-in and env providers), m5 (one TAG_RE, `invalid_tag` skip, no `@` in model names, variant CHECK, model and
variant read from the row), m6 (ephemeral tables excluded from dumps, fresh generation after restore), m7 (kid by
HKDF, header in the AAD, `open` checks format), m8 (provider strings as text), m9 (shared limiter with an instance
cap), m10 (no GET side effects, cross-origin test) and the §17 additions: all accepted.

### 19.2 Compatibility

| point | resolution |
|---|---|
| B1 prompts change for env Ollama names | Accepted. `catalogFor` matches Ollama by `ollamaModelFamily`, including `maxInputTokens`; parity test for every family and spelling (§4.2, §7.3, §15) |
| B2 parked chunks block cut-over | Accepted. Cut-over ignores parked chunks while the target is not in backoff; `parked` reported (§3.8) |
| B3 setup errors blamed on chunks | Accepted as "blame needs proof": systemic failures back off the model; `bad_input` escalates; size-1 timeouts without a success are provider-level and boost the timeout (§3.1, §3.4). Resetting parked chunks after a server upgrade is not added: retry by model is one click, and a config change already resets them |
| M1 request past deadline and lease | Accepted: renew before each request, start only when it fits, `AbortSignal.any`, `Stop` (§3.4) |
| M2 bisecting timeouts | Accepted, merged with ops M2: timeouts are never bisected; the tag's turn ends; cold timeout (§3.4, §3.5) |
| M3 parked rows slow the due query | Accepted: parking writes `'infinity'`; due is `embed_next_at <= now()` (§3.2) |
| M4 fairness by batch | Accepted in part: time-fair scheduling and re-embed rows behind fresh ones (§3.1, §3.4). Parallel per-provider workers are rejected for 0.10.0: they need concurrent leases and DB connections, and time fairness removes most of the starvation |
| M5 generation counter | Accepted: a random uuid in its own key, one atomic `UPDATE`, compared with `!==`; validation miss refreshes (§5, §6.5) |
| M6 in-use races | Accepted: `FOR UPDATE` and `FOR SHARE` in the database; "in use" widened (§6.3) |
| M7 pinning breaks env switching | Accepted: "Provider default" option; pinned only when chosen; `POST /projects` stores the provider only (§10.3, §11.3) |
| M8 env set vs parsed config | Accepted: raw env, overlay in `reload()`, the seed inserts rows only, advisory lock (§7.2, §7.3) |
| M9 seed conflicts stop startup | Accepted: reserved ids, `env_conflict` warning, never a startup error (§5, §7.3) |
| M10 `SPOOR_EMBEDDING_DEFAULT` contradictions | Accepted, merged with ops M6: startup error only for an id not configured at all; an unusable default stays the default; never a silent `local` pin; the env provider cannot be disabled (§6.5, §7.2) |
| M11 pull rows and replicas | Accepted, merged with ops M5: `holder`, `progress_at`, stale requeue by the job; hourly limit from `created_at` (§8.2) |
| M12 digest changes | Accepted, merged with ops M3: `ollama_digest`, `model_changed`, admin decision (§8.3; the exact behaviour is §20 Q3) |
| M13 tag re-created with another identity | Accepted: 409 `tag_has_data` (§6.3) |
| M14 defaults match too widely | Accepted: `family` on the row, measured values keyed by kind, family and dims with equal prompts; name fallback for `ollama` and `local` only; "uncalibrated" in the UI (§6.2). This also answers revision 1's open question 3 |
| M15 transfer import and export | Accepted (§10.3) |
| M16 key rotation with replicas | Accepted (see security M6) |

Minor 1 to 13: accepted (no CHECK on `embed_error`, lock duration in the notes, `LOCAL_TAG` test; ephemeral tables out
of the dump; chunk-based progress; `JobError` only for provider or systemic failures; 429 halves, `too_long` parks at
once; resets only on request-relevant fields; inline success clears backoff and provider-wide kinds back off every
model; `chunks_pending_project_idx`; background startup probe; HNSW index on project create and model enable,
confirmed as a pre-existing gap; env-overridden secret shown; downgrade note; parking time worded as a lower bound).
Minor 14 (client-side Matryoshka truncation) is rejected for 0.10.0 and listed as a non-goal: such a server gives
`dims_mismatch` at the test embed, and the admin chooses the native width.

### 19.3 Operations, UX and scope

| point | resolution |
|---|---|
| B1 compose always sets `SPOOR_EMBEDDING_DEFAULT` | Accepted: `${SPOOR_EMBEDDING_DEFAULT:-}`, docs, upgrade note, locked-field hint (§7.2, §14, §17) |
| B2 `SPOOR_SECRETS_KEY` not passed by compose | Accepted: compose and deployment.md in S2; secrets-file mount; startup log line (§7.2, §9.1) |
| B3 scope versus a patch release | Accepted in part: migrations split into 0014 (queue) and 0015 (providers); S0a + S1 is a shippable cut (§5, §18). The version number is the owner's decision (§20 Q1), recorded in ADR-0074 |
| M1 re-embed progress | Accepted: `target_pending` and `target_total`, EmbeddingPanel changed in S1 (§3.8, §18) |
| M2 timeout storms | Accepted (see compat M2) |
| M3 "Pull again" mixes vectors | Accepted (see compat M12) |
| M4 auto-pull gaps | Accepted: periodic-probe pulls (a), stop after 3 failures (b), `download_mb` (c), `SPOOR_OLLAMA_AUTO_PULL` (d), off by default with a bearer key (e). Default stays on. This answers revision 1's open question 2 (§8.2) |
| M5 pull reset by another process | Accepted (see compat M11) |
| M6 `pulling` makes the default unusable | Accepted: delaying states stay assignable (§6.3, §6.5) |
| M7 cold test embed | Accepted: `testTimeoutMs` 120 s, spinner text, `load_duration` (§3.5, §6.3) |
| M8 wave conflicts | Accepted: S1 owns existing provider files; S3 split into S3a (new files) and S3b (after S1); S6w owns the web client layer; S4 split into S4a and S4b (§18) |
| M9 queue tests need the DB | Accepted: bisection, tuner and classification are pure-unit with a fake store; the queue cases are integration tests with direct time control and an injectable clock (§15) |
| M10 2 s status polling | Accepted: a light `GET /embedding/pulls?open=true`; `/status` stays at 15 s (§8.2, §11) |

Minor m1 to m11: accepted (per-layer progress summed; operator log lines and the jobs-off banner; buffered inline
health writes; throughput labelled "by the background job"; "Keys stay on the server."; `ui/Tabs` and a narrower
models table; m7 bulk move stated as a non-goal; Drizzle journal; catalog corrections for bge-m3's window,
embeddinggemma-2's dimensions and its response shape; ADR-0073 names the rule it refines and the ADR index is
completed; e2e stub in S6 and specs in S7 and S8). Missing items: the troubleshooting flow is added (§12); an
FTS-only flag for MCP and CLI is deferred (non-goal, §1); queue constants are fixed in code and the rollback is the
`pre-update` backup (§1).

Revision 1's open questions 4 (drop deprecated embeddinggemma-300m: done, §4.3) and 5 (live checks: kept as a release
gate in §15, not an owner decision) are closed.

## 20. Owner decisions (2026-11-30)

Answered by the owner, Ladislav Soukup, on 2026-11-30:

1. **Release scope:** everything ships together as **0.10.0** (a minor release, not 0.9.2), including the
   all-projects live dashboard (§21). No separate fix release. ADR-0074 records this.
2. **Env vars for Cloudflare and Gemini:** none in this release; they are configured in the admin UI only.
3. **A changed Ollama digest:** (a) stop embedding that tag until an admin accepts the new weights or moves the
   projects to a new variant (§8.3 as designed).
4. **Models offered to project admins:** (a) every enabled model can be picked by any project admin; no per-model
   "offered to projects" flag. The settings panel shows the provider label and host class in the egress warning.

## 21. All-projects live dashboard (slice S10)

Requested by the owner on 2026-11-30, independent of the embedding work.

- **API:** `GET /api/v1/live` (session auth, `Cache-Control: no-store`) returns
  `{projects: [{slug, name, live: <the same body as GET /projects/:slug/live>}]}` for every project where the caller
  holds `live.read`; an instance admin gets every project, including `_shared` when it has sessions. Projects with no
  active session are left out unless `?all=1`. One query per call over the live tables, not one request per project;
  the response shape for each project reuses the shared live schema.
- **Web:** a new top-level route `/live` ("Live sessions, all projects"), linked from `/projects` (a "Live" button
  with the count of active sessions) and from the project switcher's "All projects" context. Sessions are grouped by
  project, each group headed by the project name with a link to `/projects/:slug/live`; it polls like `LivePage` and
  reuses its session components (extracted into `components/live/*` where needed). Empty state: "No live sessions in
  your projects."
- **Files:** modules/live/{routes.ts, service.ts}, app.ts (mount), packages/shared/src/live.ts (list type),
  packages/web/src/pages/LiveAllPage.tsx, router.tsx, pages/ProjectsPage.tsx (the button only, coordinated with S8),
  web api layer (one endpoint and hook).
- **Tests:** live integration test (membership filtering, IA sees all, no-store), web page test with mockApi.
- **Docs:** api.md (live section), web-ui.md (route table), user-guide.md, CHANGELOG.
- **Wave:** can run in wave 1 in parallel with S1 (no shared files); the ProjectsPage button lands with S8 or after it.
