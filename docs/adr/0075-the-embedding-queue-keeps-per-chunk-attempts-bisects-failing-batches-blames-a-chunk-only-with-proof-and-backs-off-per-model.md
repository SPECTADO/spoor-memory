---
spoor_id: 5dcfc88c-6600-4db5-af00-4f53b4884e85
adr: 75
title: The embedding queue keeps per-chunk attempts, bisects failing batches, blames a chunk only with proof, and backs off per model
status: accepted
date: 2026-11-30
deciders: [ladislav.soukup@gmail.com]
tags: [embedding, jobs, ollama, reliability]
anchors: [packages/server/src/modules/search/embed-queue.ts, packages/server/src/modules/search/jobs.ts, packages/server/src/modules/search/tuner.ts, packages/server/src/modules/search/health.ts, packages/server/src/modules/jobs/search-jobs.ts, docs/design/embedding-providers.md]
---
# The embedding queue keeps per-chunk attempts, bisects failing batches, blames a chunk only with proof, and backs off per model

## Context
Users reported that Ollama embeddings stay pending forever. The cause was a head-of-line block in `embedPending`
(embedding-providers.md §2). Each run started at the lowest chunk id, read 64 chunks of a tag, and gave up on the
tag at the first failed batch. One 20 s timeout covered the whole batch, which Ollama sent as two 32-input requests,
and a CPU Ollama cannot embed 64 chunks in 20 s. So the same 64 chunks failed every minute and no later chunk of the tag
was ever tried. The failure was also invisible. `ready()` was a no-op, the error body was dropped, and a run that
embedded nothing wrote no `job_runs` row.

The design numbers this decision ADR-0064, but that number already belongs to the release-scope decision
(`0064-embedding-providers-queue-fix-and-all-projects-live-dashboard-ship-together-as.md`), so it is recorded here. The
decision was made by the owner, Ladislav Soukup, on 2026-11-30 (embedding-providers.md §3, §19.2 B3, M1 to M4).

## Decision
We will run `embed-pending` as an embedding queue (`modules/search/embed-queue.ts`) with these rules:

- **Per-chunk state.** `chunks` has `embed_attempts`, `embed_next_at` and `embed_error` (migration 0014). A chunk is due
  when `embedding IS NULL AND embed_next_at <= now()`. Rows are read in `embed_next_at, id` order. Fresh writes are due at
  `-infinity` and re-embed rows at `now()`.
- **One request per batch, with its own timeout.** Each request has a per-request timeout scaled to the provider and the
  batch size, and the timeout aborts the `fetch`. The first request after 10 idle minutes gets the provider's longer
  cold timeout.
- **The batch size adapts.** A per-process tuner starts at the provider's `batch.initial`. It halves the size on a
  timeout or a rate limit and doubles it after 3 fast successes, never past `batch.max`.
- **Deadline and lease.** No request starts unless it can finish before the run's 4-minute deadline. The lease is
  renewed before every request.
- **Partial successes are kept.** Every successful request is written at once.
- **Failures are classified** (`ProviderError` kinds, ADR-0073):
  - **Provider-level failures** (`unreachable`, `auth`) back off every model of the provider.
  - **Model-level failures** (`not_found`, `rate_limited`, `dims_mismatch`) back off the model.
  - The backoff is `max(min(2^(f-1) min, 30 min), Retry-After)`, stored in `embedding_model_health`. Neither level counts
    against a chunk.
  - **Timeouts** are never bisected. A timeout ends the tag's turn in the run.
  - **Input-level failures** are bisected.
- **Blame needs proof.** A failing chunk is charged an attempt only when the same tag had a successful request in the
  same run. When none did, one embed of a fixed probe text (written nowhere) decides: a success is the proof, a
  failure makes it systemic: the model backs off and no chunk is charged. Three failed leaves in a row with no
  success between also stop the bisection (systemic after a success; with nothing proven the probe decides). Leaves
  that failed before a later success are charged even when the bisection then ends on a timeout, a provider error or
  the deadline.
- **Backoff and parking.** A charged chunk waits `min(2^attempts min, 6 h)`. The 8th charge parks it
  (`embed_next_at = 'infinity'`). An input over the model's window (`too_long`) is parked at once.
- **Time-fair turns.** The next request goes to the tag that used the least request time in the run.
- **Job signal.** An abort from the job's own signal (shutdown, lost lease) records nothing.
- **Run recording.** A run gets a `job_runs` row when it embedded, charged a chunk, failed systemically, had a
  provider-level failure or left due rows. It fails only when it embedded nothing and had a provider-level or systemic
  failure.
- **The write path.** It skips a model that is backing off and stores the chunks pending at once.

## Consequences
- A failing, slow or cold provider never blocks the chunks behind it, and partial progress is kept.
- A wrong request format, an unsupported option or a provider that is down never parks the backlog. It shows up as a
  model backoff with the provider's own error text, and as a failed run on the Jobs page.
- One extra mitigation beyond the design: a lone chunk that times out with nothing proven in the run is moved behind
  the others (`embed_next_at = now()`) without a charge. A single slow input at the head of the queue would otherwise
  hold the tag forever. Its next timeout, after another chunk of the tag has succeeded in the same run, is charged.
- A poison chunk is parked about 4.5 hours after its first failure at the earliest, also when it is the only due row
  of its model (the probe gives the proof). It stays findable by words.
- An unproven input failure costs one extra small request (the probe). Without it a lone poison chunk, or one at the
  head of a size-1 batch, backed its model off on every retry and was never charged.
- The queue constants (`PARK_AT = 8`, the backoff curves, batch sizes and timeouts) are fixed in code, not tunable by env.
- The tuner is in memory per process. A restart learns the batch size again within a few batches.
- `embed-pending` now runs a health write per request and a lease renewal per request. Both are single-row writes.

## Alternatives considered
- **Keep the batch loop and only raise the timeout.** Rejected: any batch that always fails blocks the tag again, and a
  slow model still loses whole batches.
- **Count every failure against its chunks.** Rejected: a provider outage or a bad option would park the whole backlog
  within hours.
- **Bisect timeouts like other failures.** Rejected: it multiplies requests to a provider that is already too slow, and
  aborted requests often keep running on the server.
- **Parallel per-provider workers.** Rejected for 0.10.0: they need concurrent leases and database connections, and
  time-fair turns remove most of the starvation.
