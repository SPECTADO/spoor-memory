# Self-cleanup and background jobs

Status: design, 2026-10-19. Columns are defined in [data-model.md](data-model.md) §3. The defaults
come from `projects.settings.cleanup`: `stale_days` 30, `archive_days` 90, `observation_days` 7.

## 1. Lifecycle state machine

Two separate axes:
- `status` is domain status. Memories: `active` or `superseded`. Decisions: `proposed`, `accepted`,
  `superseded` or `deprecated`.
- `lifecycle` is housekeeping: `active`, `stale` or `archived`.

Only memories become stale automatically. Decisions and docs change lifecycle only by hand, and
otherwise are only superseded (BRIEF.md). Library pages (ADR-0014) are `active` or `archived` and move between the two only by a human with the library right: they are never stale, never expire, are not pinned or verified, and are outside every cleanup predicate (the job predicates are memories-only; a scenario test keeps an old, unused library page active). Their `status` is always `active`. Skills (ADR-0044) follow the same rules in every respect: never stale, expiring, pinned or verified, outside every cleanup predicate and outside the review queue.

```
            job: P_stale                     job: P_archive
  active ──────────────────────▶ stale ──────────────────────▶ archived(reason=stale)
    ▲  ▲                           │                                 │
    │  └ verify/pin/content update ┘                                 │
    │                                                                │
    └──────────── human restore (web) ◀──────────────────────────────┘
  active|stale ── job: P_expired (observations) ──▶ archived(reason=expired)
  active|stale ── human archive (web) ───────────▶ archived(reason=manual)
  any ── human hard-delete (web, PA/IA; SE/IA in shared) ──▶ gone (audit row kept)
```

Exact predicates, evaluated in SQL with `now()` of the job transaction:

| name | predicate |
|---|---|
| `P_stale` | `space='memories' AND lifecycle='active' AND status='active' AND NOT pinned AND type <> 'observation' AND greatest(last_verified_at, updated_at, coalesce(last_used_at,'-infinity')) < now() - make_interval(days => stale_days)` |
| `P_archive` | `space='memories' AND lifecycle='stale' AND NOT pinned AND stale_since < now() - make_interval(days => archive_days) AND coalesce(last_used_at,'-infinity') < now() - make_interval(days => stale_days)` |
| `P_expired` | `space='memories' AND type='observation' AND lifecycle <> 'archived' AND expires_at <= now()` |

Notes on the predicates:
- "Unverified" uses `last_verified_at`. That column is set at creation (creating an item counts as
  verifying it), by `spoor_verify`, and by web verify/restore.
- A content update (a new revision) also counts as verification, through `updated_at`. Only the
  content statement (data-model.md §3) sets `updated_at`; operational updates never do.
- Pinning an item stops both staling and archiving. It does not stop the hard expiry of observations.
  A human pin also counts as verification: `pin` sets `lifecycle='active'`, `stale_since=NULL` and
  `last_verified_at=now()`, so a pinned item is never stuck as stale and out of the pinned digest tier.
- An item agents keep using is not "unused" (BRIEF): `P_archive` skips stale items with
  `last_used_at` inside the last `stale_days`, so they stay in the review queue ("used since stale")
  until a human verifies or archives them.
- Superseded memories are already out of the digest and search, so they are never staled.
- Leaving `stale`:
  - Explicit `spoor_verify` or web Verify sets `lifecycle='active'`, `stale_since=NULL` and
    `last_verified_at=now()`.
  - A content update does the same, inside the content statement itself (data-model.md §3), not in a
    separate statement that could be forgotten.
  - A plain read (`spoor_get`) bumps `last_used_at` but does **not** restore. Use is not proof of
    correctness. The review queue flags "used since stale".
- Restoring from `archived` is a human action. It sets `lifecycle='active'`, clears `archived_*` and
  `stale_since`, and sets `last_verified_at=now()`.
- Settings changes apply at the next job run. Changing `observation_days` affects only new
  observations.

## 2. Observation expiry

- `expires_at = now() + observation_days`, set on create and when `type` changes to `observation`
  (never `created_at + …`, which would make an older memory expire at once).
- The expiry is **hard**: `spoor_verify` does not extend it.
- Changing `type` away from `observation` clears `expires_at`. This is a content revision; the review
  queue calls it "Promote to fact".
- Reads exclude expired observations immediately (`expires_at > now()`) in digest, search and
  dedupe, so nothing waits for the job.
- The job only moves them to `archived(reason=expired)`. Nothing is deleted.

## 3. `last_used_at`: what counts as use

Use means an agent deliberately reached for the item. Reads that bump `last_used_at` (no revision,
no audit row, written at most once per hour per item):

| read | bumps? |
|---|---|
| `spoor_get` (each returned item) | yes |
| near-duplicate hit on create (the existing item) | yes |
| `to` of `spoor_relate` (add) | yes |
| `spoor_context` digest, any tier | **no** |
| `spoor_search` results | **no** |
| REST `context`, web UI views, exports | no |

The digest must not bump anything. It returns about 25 items at every session start, and if each
return counted as use, every item already in the digest would stay fresh forever, which defeats
cleanup. Search results are candidates, not use; the agent following up with `spoor_get` is the
signal. The write:
```sql
UPDATE items SET last_used_at = now()
WHERE id = ANY($1) AND (last_used_at IS NULL OR last_used_at < now() - interval '1 hour');
```

## 4. Scheduler

The scheduler is in-process and needs no library (docs/research/server-stack.md §10).
- `setInterval(tick, 60_000).unref()` runs with 0–10 s jitter. The first tick comes 30 s after
  startup.
- Startup seeds the lock rows with
  `INSERT INTO job_locks(name) VALUES (…) ON CONFLICT DO NOTHING`.
- Each tick, for each registered job, it tries to take the lease. Due-ness and lock-freeness are
  checked in one atomic statement, so two containers sharing a DB never run a job twice:
```sql
UPDATE job_locks
SET locked_until = now() + $lease, locked_by = $instance, last_run_at = now()
WHERE name = $name AND locked_until < now()
  AND (last_run_at IS NULL OR last_run_at <= now() - $every)
RETURNING name;
```
- If the statement returns a row, this process owns the run. It inserts a `job_runs(status='running')`
  row (`embed-pending` and `reembed`, which run every minute, do so only when there was work or the run
  failed) and runs the handler with an `AbortSignal`.
- **`embed-pending` recording** (0.10, embedding-providers.md §3.7): the run gets a row when it embedded, blamed a
  chunk (`failed`), failed systemically, had a provider-level failure (`provider_errors`) or left due rows
  (`remaining`). A run that only skipped tags whose model backs off writes no row, so a provider that is down
  shows one row per backoff attempt, not one per minute. The run fails (`status = 'error'`,
  `job_locks.last_status = 'error'`, message `embedding failed: <first tag>: <first message>`) only when it
  embedded nothing **and** had a provider-level or systemic failure. A run that only blamed or parked chunks stays
  `ok`, so a poison chunk does not paint the job red for hours; its chunks are counted in the stats. Stats:
  `embedded, requests, failed, parked, timeouts, systemic, remaining, by_tag: {tag: {embedded, failed, requests,
  ms}}, provider_errors: {tag: message}, skipped_tags, backoff_tags`.
- Long handlers renew the lease after each batch:
  `UPDATE job_locks SET locked_until = now() + $lease WHERE name=$name AND locked_by=$instance`.
  If 0 rows come back, the lease was lost and the handler aborts.
- When the handler finishes:
  `UPDATE job_locks SET locked_until='-infinity', last_status=$s, last_error=$e WHERE name=$name AND locked_by=$instance`
  and `job_runs` gets `finished_at`, `status` and `stats`. Errors are logged; `last_error` holds the
  message only, never a secret.
- SIGTERM stops ticking, signals abort, waits up to 25 s for the running handler, then releases the
  lease. A crashed holder's lease simply runs out. A handler stopped by the abort or by a lost lease ends
  its run as `error` with the stats gathered so far. The server's shutdown order (scheduler and HTTP server
  together, then background import work, then the pool) is in deployment.md §4.
- The scheduler is created by the server's composition root (`packages/server/src/runtime.ts`), which also
  binds it as the `JobsPort`; `enqueue(name)` is an early nudge that skips the due check, still under the
  lease. `SPOOR_JOBS=off` disables ticking, nudges and the admin trigger, but the lock rows are still
  seeded. Instance admins can start a job at once with `POST /api/v1/jobs/:name/run` (api.md §10,
  deviations.md G1).

| job | every | lease | handler |
|---|---|---|---|
| `cleanup` | 1 h | 10 min | for each project (including shared): one transaction applying `P_expired`, `P_stale`, `P_archive` in that order, each with its audit rows (§5); a project whose transaction fails is rolled back and skipped, the others are still cleaned, and the run ends as `error`; a per-project `job_runs` row is written only for projects where something changed or failed. Then finished `ollama_pulls` rows older than 30 days are deleted (stat `pulls_deleted`, ADR-0070). Then pending proposals (0.11, project-links.md §8) older than 30 days become `expired` with a `proposal.expire` audit row each (stat `proposals_expired`). Then the chunk consistency sweep (search-and-digest.md §3), which checks the abort signal and the budget and renews the lease between items like every batch job. A failure stores only a safe message in `job_runs.error` (a database error is `database error <SQLSTATE>`, never the query or its parameters); the detail goes to the server log |
| `embed-pending` | 1 min | 5 min, renewed before every request | the embedding queue (ADR-0075): fill due chunks (`embedding IS NULL AND embed_next_at <= now()`) of every tag with a usable provider, one request per batch with its own timeout, sizes tuned per model, tags served by least request time, failing batches bisected, chunks blamed only with proof and parked after 8 blamed failures, models backed off on provider-level or systemic failures; until nothing is due or 4 min (search-and-digest.md §3, embedding-providers.md §3) |
| `reembed` | 1 min | 5 min, renewed per 16-item batch | per project with `embedding_target`: create index → re-chunk into pending target chunks and nudge `embed-pending` (no provider call, ADR-0065) → cut over once every target chunk is embedded or parked and the target model is not backing off → drop old chunks/index (search-and-digest.md §3) |
| `purge-ephemeral` | 1 h | 5 min | delete sessions past either expiry; device codes 1 day past `expires_at` (the instance-wide cap also evicts oldest pending codes on insert, auth-and-security.md §6); invites used, revoked or expired for > 30 days; `job_runs` > 30 days; `request_log` > 14 days (ADR-0018); `resource_samples` > 14 days (ADR-0033); expired `auth_challenges`, TOTP setups nobody confirmed (the pending secret, and the row when nothing else is in it) and `second_factor_locks` not touched for 30 days (two-factor.md section 2; stat keys `auth_challenges`, `totp_setups`, `totp_replacements`, `second_factor_locks`); `live_sessions` no project keeps any more (ended sessions beyond the newest `max(1, 5 − live)` finished ones, lost ones beyond them after 24 hours, and every row of a project with `live.enabled` off; data-model.md §4; stat key `live_sessions`) |
| `resource-sample` | 5 min | 2 min | write one `resource_samples` row for `/admin/usage` (ADR-0033): process CPU since the previous sample, load average, RSS, heap, event-loop delay (p99), database size and connections, app pool use, open MCP sessions, pending embeddings. The status module's `ResourceSampler` does the work; app.ts registers the job once the status module exists, because the MCP session count comes through `StatusSources`. It writes a `job_runs` row only when it fails, so the 5-minute cadence does not fill the recent runs; `job_locks` still shows its last run. With several containers, the one holding the lease samples, and its hostname is stored |
| `backup` | 15 min | 10 min, renewed while working | **new** in 0.8 (ADR-0040). Decides whether a scheduled backup is due: `instance_settings` `backup` enabled, the backup directory usable, now past today's `time_utc` slot and no auto backup since the due slot (cadence = the smallest tier interval; `48h` = every other epoch day). Then writes and verifies the bundle (ADR-0038) and prunes by the tiers (manual backups never prune); a failed run never prunes, and after a failure the job waits 1 hour before the next attempt. `.tmp/` leftovers older than 24 h are swept before each backup. Quiet while another heavy operation runs. Registered by app.ts with the backup module's handler; a `job_runs` row only when a backup was made or the run failed. One heavy backup operation at a time across containers (advisory lock) |
| `exports` | 1 min | 2 min | **new** in 0.8 (ADR-0041). Starts queued `export_tasks` left after a restart, fails running tasks whose heartbeat is older than 5 min, deletes ready files after 24 h (status `expired`), drops failed and expired rows after 30 days, deletes orphan task files (`<id>.zip`, `<id>.zip.partial` without a queued, running or ready row, older than 10 min) and `safety-*.zip` archives older than 14 days. Only its own replica's exports directory is swept. Registered by app.ts with the transfer module's handler; a `job_runs` row only when it did something or failed |
| `embedding-probe` | 5 min | 1 min | **new** in 0.10 (ADR-0070, embedding-providers.md §8.1). Probes every enabled Ollama provider (`GET /api/version`, `/api/tags`, `/api/ps`, 5 s each, 1 MiB cap) into `embedding_provider_status`; checks the digest of each stored model row (a first sighting stores it and runs the `/api/show` capability and width check, a different one sets `model_changed` and stops embedding of the tag until an admin accepts the new weights or moves the projects to a new variant); queues an auto pull (reason `probe`) of every enabled model the probe lists as missing, under the auto-pull limits. A `job_runs` row only when a provider's reachability changed or it queued a pull. Non-Ollama providers are never probed. The same probe runs in the background after startup (reason `startup`) and on "Check now" |
| `ollama-pull` | 1 min | 10 min, renewed on every progress write | **new** in 0.10 (ADR-0070, embedding-providers.md §8.2). First sets `running` pulls without a heartbeat (`progress_at`) for 2 minutes back to `queued` (process startup never touches pull rows, so a replica starting during a live pull does not reset it). Then per Ollama provider, one at a time, takes the oldest queued `ollama_pulls` row and streams `POST /api/pull`: per-layer progress summed into `total` and `completed`, written with the heartbeat at most every 2 s; it fails on an `error` line, a non-200 answer, a line over 8 KiB, 120 s without a line, or a stream that ends without `success`. A success runs a probe (digest check), resets the model's parked and attempted chunks and its backoff, runs the skipped test embed of a model stored as `pulling`, and nudges `embed-pending`. A shutdown leaves the row `running` until it goes stale. A `job_runs` row only when it pulled, failed or requeued |
| `link-scan` | 15 min | 10 min, renewed per page of 50 items; budget 8 min | **new** in 0.11 (project-links.md §10). For every `active` link whose two projects use the same embedding model tag (and whose consumer has `links.scan.enabled`, default on), probes the items of BOTH projects changed since the link's cursor (`link_scan_cursors`, project = consumer, peer = provider; the scan stays a minute behind the clock) with the related-items nearest-neighbour code scoped to the other project, and inserts pairs at or above the consumer's related floor (`relatedMinCos`) and below its duplicate threshold as open `link_suggestions`, `ON CONFLICT DO NOTHING`, the consumer's item always the source (the direction of the link). Never library pages, skills, `_shared`, archived, expired, superseded or deprecated items, a pair that already has an edge, or a link whose projects use different models (stat `models_differ`; the Links panel says so). An item without a vector yet holds its side back for an hour, then it is skipped (stat `pending`). The cursor moves to the lesser of the two sides' progress. No provider call, no item text leaves the server. Checks the abort signal and the budget per item. A `job_runs` row only when it probed an item or filed a suggestion; stats `links`, `probed`, `suggested`, `models_differ`, `disabled`, `pending`; a per-project row for the consumer when it filed something |
| `link-judge` | 15 min | 10 min, renewed per call; budget 8 min | **new** in 0.11 (project-links.md §11). Optional: does nothing (and records no run) unless an instance admin enabled a judge provider with a readable key. Picks OPEN `link_suggestions` with `judge IS NULL` whose link is still `active`, whose BOTH projects have `links.scan.judge` on (consent of both projects' admins; `JudgeService.judge` re-reads it at use) and whose items are still live memories, decisions or docs without an edge between them, highest cosine first, at or above the judge's `min_cos`, at most `top_k_per_item` per source item and per provider item (already judged rows count against both). Per pair it sends ONLY the two items' type, title and body, each cut to `max_input_chars`, as a JSON data block under a system prompt that calls it untrusted data; no tools, no other item, no project name. The daily cap (`max_calls_per_day`, counted in `judge_usage` before every call) is a hard stop and the run records `budget_exhausted`. A valid reply is stored in `link_suggestions.judge` `{verdict, kind, reason, provider_model, at}` (reason plain text, control characters stripped, at most 200). An invalid reply stores no verdict, only the marker `{status:'invalid', at}`, and counts as a call, so a pair is never judged twice. A provider error stops the run, leaves the pair for later, keeps the sanitised excerpt in `judge_providers.last_error` (admins only) and the next runs wait out a 30 minute backoff. A stop of the job itself (shutdown, lost lease) during a call is no provider error: no last error, no backoff. It never creates an edge and writes a `job_runs` row only when it made a call. |
| `mcp-session-sweep` | 5 min | none (in-memory, per process) | close MCP sessions idle > 30 min |

## 5. Idempotency

- Every transition is a predicate-guarded `UPDATE`. Re-running a job, or running it after a crash,
  only touches rows that still match.
- The state change and its audit rows are written in one statement, so they cannot diverge:
```sql
WITH s AS (
  UPDATE items SET lifecycle = 'stale', stale_since = now()
  WHERE project_id = $1 AND <P_stale with $stale_days>
  RETURNING id, number)
INSERT INTO audit_log (project_id, actor_label, via, action, item_id, item_handle, summary)
SELECT $1, 'system', 'system', 'item.stale', id, 'm' || number,
       'unverified and unused for ' || $2 || ' days'
FROM s;
```
  The handle snapshot is relative to the row's project, so it is plain in the shared project too (api.md
  §0.6, §10). `item.archive` (`P_archive`, reason `stale`) and `item.expire` (`P_expired`, reason `expired`)
  follow the same shape.
- `embed-pending` writes vectors, attempts and parking with `AND embedding IS NULL`, so a chunk replaced by an
  item edit meanwhile is simply not updated. `reembed` finds work by the
  `(model, item_revision)` comparison, and its cut-over re-checks under a row lock. Index DDL uses
  `IF [NOT] EXISTS`.
- `purge-ephemeral` deletes only rows past fixed cutoffs, and only from tables that are not
  append-only. `live_sessions` is the one table with a rule instead of a cutoff (the rows a project still shows stay);
  the same statement also runs for one project after the first event of a new session.

## 6. Review queue

Page `/projects/:slug/review`. The dashboard shows a count for each section. Library pages are excluded everywhere in the queue: from the stale and archived sections, from the counts and from the project list's review total. Every action is audited
(`via='web'`). Shown to project members; actions need editor or above (hard delete: PA or IA; in
shared: SE or IA).

| section | rows (sorted) | columns | actions |
|---|---|---|---|
| Stale memories | `lifecycle='stale'`, by `stale_since` asc | handle, type, title, stale since, last verified, last used (badge "used since stale" when `last_used_at > stale_since`), days to auto-archive | **Verify** (→ active), **Edit** (save = revision → active), **Supersede** (new item; old → superseded), **Archive now** (reason manual), **Delete** (PA/IA, confirm with the handle) |
| Recently archived | `lifecycle='archived' AND archived_at > now() - 30 d`, by `archived_at` desc | handle, title, reason (`stale` / `expired` / `manual`), archived at | **Restore** (→ active, `last_verified_at=now()`); for an expired observation, restore also requires **Promote to fact** in the same action, because its expiry is past. **Delete** |
| Observations expiring | `type='observation' AND lifecycle='active' AND expires_at < now() + 48 h` | handle, title, expires in | **Promote to fact** (type change, revision, clears expiry), **Archive now**, or no action (expires on schedule) |
| Conflicts | `conflicts_with` edges of this project where both ends are `lifecycle <> 'archived'` and `status` active or accepted; in `_shared`, only edges whose two ends are both shared | both handles and titles | **Supersede one** (pick the winner; only when both ends are in this project), **Remove relation**, **Verify both** |
| Possible duplicates | `duplicate_pairs` of this project with `dismissed_at IS NULL` whose two items are not archived and `status` active or accepted (an archived, superseded or deleted item takes its pair out), by the time the pair was found, desc. Never a pair of library pages or skills: none is recorded for them since 0.9 (their author gets the `near_duplicate` warning only) and an older one is left out. A pair is recorded when a create (MCP or web) in a space agents write is saved although an item at or above `dedupe.threshold` with the same values exists ([search-and-digest.md](search-and-digest.md) §5) | both sides (new, existing) with handle, title, type and age; the cosine; when it was found | **Keep new** / **Keep existing** (supersede the other one; memories only), **Not a duplicate** (dismiss: `dismissed_at`, `dismissed_by`, audit `review.duplicate_dismissed`; the pair stays dismissed and is not recorded again) |
| Push conflicts | mirrored items with `push_conflict_at` set (a repo push was refused because the item was edited in Spoor), by `push_conflict_at` desc | handle, title, source path, edited by / via, refused at | none in the UI: the row says to run `spoor adr push --force <file>` (or `docs push`) from a terminal, or to bring the file in line and push; the next accepted push clears it |

Bulk selection works for Verify and Archive now. Nothing in the queue deletes anything automatically.
