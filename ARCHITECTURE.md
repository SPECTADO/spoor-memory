# Architecture

Status: implemented, 0.12.1 (2026-12-17). Written as the phase 1 design, then updated for the server (phase 2), the MCP endpoint, device login, install doc, repo mirror, CLI and hooks (phase 3), the web UI (phase 4), release documentation (phase 5), the library space (0.2), the agent request log (0.3), the map and link suggestions (0.4) the near-duplicate rework (0.5), optional Ollama embeddings and resumable imports (0.6), the instance status and usage pages (0.7), backups, restore and Markdown zips (0.8), and MCP SDK 2.x with both protocol eras, the skills space, live agent sessions and the one-click update (0.9), and embedding providers configured in the database, the embedding queue fix, Spoor-managed Ollama and the all-projects live dashboard (0.10), and linked projects with proposals, link suggestions and the AI judge, and the live session timeline (0.11), and the secret guard on writes, the in-transaction same-text check and the recall eval set (0.12), and two-factor login with passkeys (unreleased). The contract is [BRIEF.md](BRIEF.md); the detailed designs are in
[docs/design/](docs/design/); terms are defined in [GLOSSARY.md](GLOSSARY.md). Where this file and a design file
disagree, the design file wins and this file gets fixed. Open questions for the owner: [docs/design/deviations.md](docs/design/deviations.md).

## 1. What it is

Spoor is a self-hosted, team-shared memory for coding agents and humans. Agents read and write it over MCP with very few
tokens; humans browse, edit and administer it in a web UI. One deployment (one app container plus Postgres) serves many isolated
projects and one org-wide **shared** space. Each deployment is single tenant, so a later SaaS is one container per client.

## 2. Components

```
                 Claude Code / other MCP client                       Browser (SPA)
                 ┌───────────────┬───────────────────┐                      │
                 │ hooks         │ MCP client        │                      │ cookie
                 │ (spoor CLI)   │                   │                      │
                 └───────┬───────┴─────────┬─────────┘                      │
          bearer REST    │   bearer MCP    │                                │
          /p/:slug/api/* │   /p/:slug/mcp  │                                │ /api/v1/*
                         ▼                 ▼                                ▼
 ┌────────────────────────────────────────────────────────────────────────────────────┐
 │ app container (Node 26, Hono)                       packages/server/src/           │
 │  app.ts ── guards (modules/auth: cookie | bearer) ── module routes ── JSON 404     │
 │    ├─ mcp ── /p/:slug/mcp: Streamable HTTP, stateless for 2026-07-28 clients and   │
 │    │         token-bound sessions for 2025-era ones, nine tools delegating to the  │
 │    │         items and search services                                             │
 │    ├─ device ── RFC 8628 code/token (public) + lookup/approve/deny (cookie)        │
 │    ├─ install ── public install.md / install.json                                  │
 │    ├─ mirror ── bearer activity (Stop nag), pull, adr/push, docs/push              │
 │    ├─ auth, projects, tokens, audit  users, sessions, two-factor login, invites,   │
 │    │           permission matrix, projects + settings, tokens, audit log           │
 │    ├─ links ── project links: request, approve, revoke, service-token approval     │
 │    │          (0.11, cookie routes; read: slug:handle in spoor_get)                │
 │    ├─ proposals ── writes an agent of a linked project filed here (0.11): MCP      │
 │    │          `project=<slug>` files, a human of this project accepts or rejects    │
 │    ├─ judge ── AI judge (0.11): provider config, sealed key, three fetch clients,  │
 │    │          budget, guarded call, link-judge job; routes `/judge` (IA)           │
  │    ├─ items ── item service, revisions (append-only), edges, wikilinks, resolver,  │
 │    │           repo mirror (push, adr/import), project graph (graph.ts), related   │
 │    ├─ search ── chunker, providers (local ONNX e5-small q8 | OpenAI | Voyage |    │
 │    │            Ollama | OpenAI-compatible | Cloudflare | Gemini, 0.10) behind a   │
 │    │            reloadable registry snapshot (DB rows + env overlay), embedding    │
 │    │            queue (embed-queue.ts), model health, config service + embedding  │
 │    │            admin API, Ollama manager (probe, pulls, digests),                 │
 │    │            hybrid FTS+vector RRF, dedupe, related items (related.ts),         │
 │    │            digest (6 tiers), anchor matcher                                   │
 │    ├─ jobs ── scheduler (in process, DB leases): cleanup, embed-pending, reembed,  │
 │    │          embedding-probe, ollama-pull (0.10), link-scan, link-judge (0.11),   │
 │    │          purge-ephemeral, resource-sample, backup, exports; review queue (+ "Not a duplicate"),│
 │    │          dashboard,                                                           │
 │    │          undrafted, job status                                                │
 │    ├─ requests ── agent request log (MCP tool calls, bearer REST), 14 days        │
 │    ├─ live ── live agent sessions: reporter events in, the Live pages out (0.9;   │
 │    │          all projects at /live, 0.10; 0.11 event ring, read-only match of    │
 │    │          Spoor calls to the request log, `Spoor-Session` inject attribution;  │
 │    │          `…/live/:id/events` reads one session's timeline, 0.11)              │
 │    ├─ transfer ── export / import (zip, lossless or Markdown folder); Markdown zip │
 │    │              (markdownZip) and async export tasks + runner (0.8, ADR-0041)    │
 │    ├─ backup ── bundles (pg_dump + per-project zips) in SPOOR_BACKUP_DIR, schedule  │
 │    │            and tiered retention (job backup), full restore behind a           │
 │    │            maintenance gate, single project from a backup (0.8, ADR-0038-40)  │
 │    ├─ status ── IA status page: version, embedding, record counts, DB size, runtime; │
 │    │            IA usage page: request-log aggregates, host resource samples      │
 │    │            (the resource-sample job's sampler, every 5 min, kept 14 days);   │
 │    │            update check (GET latest-release.json from GitHub, cached 6 h)     │
 │    ├─ update ── one-click update (0.9): refusals, pre-update backup behind the     │
 │    │            maintenance gate, the run in update-state.json; asks the updater   │
 │    └─ healthz, instance, SPA static files (packages/web build); any other unknown  │
 │       API path or method is a JSON 404                                             │
 │  runtime.ts ── binds the ports: EmbeddingRegistry + SearchPort (search module),    │
 │                JobsPort (jobs scheduler), UpdatePort (status module's update       │
 │                check), UpdaterPort (update module's client of the updater);        │
                startup steps 3-8, graceful shutdown                                │
 └───────────────────────────────────────┬────────────────────────────────────────────┘
                                         ▼
             Postgres 17 + pgvector 0.8.7 (+ unaccent)  ──  named volume spoor-pgdata
             app container ──  backup directory (SPOOR_BACKUP_DIR, volume spoor-backups)

 optional, profile "updater" (0.9), same image, `node dist/updater.js`, packages/server/src/updater/:
   app ──UpdaterPort: HTTP + bearer secret, internal network `updater`──▶ updater ──Docker socket──▶ Engine
   updater: preflight, pull <repo>:<x.y.z>, start a one-shot worker from the NEW image; the worker swaps the
   app container, waits for /healthz, rolls back.  State: /state/update-state.json (volume spoor-updater-state)
```

How the server modules depend on each other (arrows = "calls through"; nothing imports another module's
internals, only its `index.ts` or a port):

```
 items ──SearchPort──▶ search (prepare/index chunks, dedupe, related candidates)     items ──JobsPort──▶ jobs (nudge embed-pending)
 transfer ──SearchPort──▶ search (NULL-embedding chunks in the import tx) projects ──JobsPort──▶ jobs (nudge reembed)
 jobs ──SearchJobs + BatchContext (ports.ts)──▶ search (embed-pending, reembed, consistency sweep)
 search, projects, transfer ──EmbeddingRegistry──▶ the registry snapshot built by search (DynamicEmbeddingRegistry: embedding_providers / embedding_models rows plus the env overlay, reloaded when instance_settings.embedding_generation changes, ADR-0066, ADR-0069)
 search (embedding config service, Ollama manager) ──lib/secrets.ts──▶ provider keys sealed with AES-256-GCM under SPOOR_SECRETS_KEY (ADR-0067)
 transfer ──▶ items (field cleaners, snapshot, ItemSummary)    review, search ──▶ items summaryJson (one ItemSummary)
 mcp ──▶ items (ItemService, incl. graph walk and related items; activeSkills for the skills extension) + search (SearchService, ContextService)    mirror ──▶ items (PushService)
 device ──▶ tokens (mintToken)    install ──▶ projects (default digest budget)
 backup ──▶ transfer (buildExport, parseArchive, importArchive, takeTransferLock, ExportTaskService source loader)
 backup ──pg client tools (pg_dump, pg_restore, psql: PG* env + pipes only)──▶ Postgres;  backup ──▶ runtime (startupStepsAfterRestore via RestoreHost)
 status ──StatusSources (callbacks wired in app.ts)──▶ mcp (open 2025-era session count), jobs (scheduler on/off)
 app.ts registers status's resource-sample job on the jobs scheduler (resourceSampleJob)
 update ──UpdaterPort──▶ the updater service (never imported: another process);  update ──▶ backup (heavy lock, runBackup 'pre-update', MaintenanceGate, BackgroundHost, assertNoOtherInstances; quiet.ts)
 update ──UpdatePort──▶ the update check (which release is newest);  src/updater imports no server module (only version.ts and @spoor/shared)
 status, search (bearer context), tokens (whoami) ──UpdatePort──▶ the update check (cached; the only outbound call the server makes on its own)
 every module ──▶ @spoor/shared (anchors, wikilinks, frontmatter split/serialize, known keys, ITEM_LIMITS)
 judge ──▶ auth (judge.manage), search/providers (assertOutboundUrl, sanitised errors, postJson), lib/secrets    search config-service ──▶ judge (rekey of the judge key), auth (rekey of TOTP secrets)
 auth ──▶ lib/secrets (TOTP secrets sealed under SPOOR_SECRETS_KEY)    runtime ──▶ backup (applyCarriedTwoFactor, right after the migrations)
 links ──▶ projects (loadProjectAccess, requireRegularProject)    links ──▶ auth (can/assertCan: link.request, link.approve)
 proposals ──▶ items (ItemService.create with the deciding human as caller)    proposals ──▶ auth (item.propose, proposal.decide)    links, jobs/cleanup ──▶ proposals (expire)    mcp ──▶ proposals (file)
 every module ──▶ auth guards, projects access
```

| component | responsibility | design |
|---|---|---|
| REST API | everything the SPA, CLI and hooks need | [api.md](docs/design/api.md) |
| MCP server | the nine agent tools, both protocol eras (stateless 2026-07-28, sessions for 2025-era clients), the client name on every write, role-aware tool list; the project's active skills through the MCP skills extension (`skills/list`, `skills/get`, `skill://<name>/SKILL.md`) | [mcp.md](docs/design/mcp.md) |
| Auth | scrypt passwords, DB sessions, two-factor login (authenticator app, passkeys, recovery codes) with an instance policy, per-user and service tokens, device login, origin check, shared-space rules | [auth-and-security.md](docs/design/auth-and-security.md), [two-factor.md](docs/design/two-factor.md) |
| Data model | 38 tables, handles, frontmatter, ADR numbering, export format | [data-model.md](docs/design/data-model.md) |
| Search and digest | chunking, providers, RRF, dedupe, related items, token estimator, `spoor_context`, anchors | [search-and-digest.md](docs/design/search-and-digest.md) |
| Export and import | zip export, lossless and Markdown-folder import, zip hardening | [data-model.md](docs/design/data-model.md) §8, [api.md](docs/design/api.md) §9 |
| Backups and restore | bundle layout, schedule and retention, full restore, one project from a backup, Markdown zips | [api.md](docs/design/api.md) §13, [cleanup-and-jobs.md](docs/design/cleanup-and-jobs.md) §4, ADR-0038 to ADR-0041 |
| Cleanup and jobs | lifecycle (stale, archived), observation expiry, review queue, scheduler | [cleanup-and-jobs.md](docs/design/cleanup-and-jobs.md) |
| CLI and hooks | `spoor` commands, the hooks (digest, push, nag, prompt recall, live-session reporter), ADR drafting, install doc | [cli-and-hooks.md](docs/design/cli-and-hooks.md) |
| Web UI | pages, editor, diff, review queue, admin, map of the links | [web-ui.md](docs/design/web-ui.md) |
| Deployment | Dockerfile, compose, env vars, CI, backup | [deployment.md](docs/design/deployment.md); operator guide [docs/operations.md](docs/operations.md) |
| One-click update | the `updater` service (the only holder of the Docker socket), its worker, the server's run with backup and gate, the schema-newer guard | [deployment.md](docs/design/deployment.md) §3.1 and §4, [api.md](docs/design/api.md) §10.4, [auth-and-security.md](docs/design/auth-and-security.md) §15; operator guide [docs/operations.md](docs/operations.md) §7 |
| Guides | what users and agents see | [user-guide.md](docs/user-guide.md), [agent-guide.md](docs/agent-guide.md) |

Boundaries worth remembering:
- **Postgres is the only state of the knowledge.** The app is stateless except for the embedding model baked into its image and in-memory MCP sessions (lost on restart, clients re-initialise). Since 0.8 there is one more thing on disk, the **backup directory** (`SPOOR_BACKUP_DIR`: `backups/<id>/` bundles, `exports/` Markdown zips and safety archives, `restore-state.json`). It is derived and operational state, not a second source of truth: a bundle is a copy of the database, the directory is the catalog (no table, so a database restore cannot rewind the list), and without it the app runs as before with backups reported `unavailable` (ADR-0038, which reconciles this with ADR-0002 and ADR-0020).
- **The app never holds the Docker socket.** One-click update (0.9) needs it, so it lives in a separate, optional process: the `updater` compose service, same image, entry `dist/updater.js`, which imports nothing of the server and is reachable only from `app` over an internal network with a shared secret. Its inputs are a version and a UUID; what it pulls and which container it replaces are fixed by its own configuration. The server module `update` is only its client. The updater's state (`/state/update-state.json`) and the server's (`update-state.json` in the backup directory) are two files on purpose: each side writes its own, and the outcome survives the restart of both.
- **Three auth surfaces, never mixed**: cookies on `/api/v1`, bearer tokens on `/p/:slug/mcp` and `/p/:slug/api`, public device and install endpoints. Two-factor login and its policy belong to the cookie surface only; tokens are not affected.
- **No server-side LLM calls, except the optional AI judge (0.11).** ADR drafting runs on the developer's machine through the user's own `claude` login; link suggestions are nearest neighbours over the stored embeddings, computed per request and never stored (ADR-0022). The judge (off until an instance admin configures a provider and a project switches it on; ADR-0077 (0.11 scope)) rates stored link-scan pairs of two linked projects, sends only the two items' text, within a daily call cap, and its verdict is a hint a person confirms; it never creates an edge.
- **Spoor never writes to the repo from the server.** The CLI pushes repo files to Spoor; nothing is pulled back.
- **The shared space is a special project row** (`kind='shared'`, slug `_shared`), so every code path is reused; its write rules (humans only, `IA` or `shared_editor`) are enforced server-side.
- **One composition root.** `src/runtime.ts` is the only place that binds real implementations to the ports of `src/ports.ts`; `src/index.ts` only reads env, opens the pool and the HTTP server, and calls it. Open drift from the design is listed in [deviations.md](docs/design/deviations.md) §G and §H.

## 3. Key flows

Flows 3.1, 3.2 (over MCP), 3.4 and 3.5 are walked end to end, with the built CLI against the real server, by
`packages/server/test/e2e/harness.e2e.test.ts` (BRIEF.md DoD 2 and 3); flows 3.3, 3.6 and 3.9 from the browser by `packages/web/e2e/fullstack.spec.ts` (DoD 4), flow 3.4a by `packages/web/e2e/two-factor.spec.ts`, and flow 3.10 by `packages/web/e2e/graph.spec.ts`. Evidence per Definition-of-done item: [docs/design/dod-status.md](docs/design/dod-status.md).

### 3.1 Agent session start
1. Claude Code starts a session and runs the SessionStart hook command `spoor init` wrote (`command -v spoor … && exec spoor hook session-start`, falling back to a pinned `npx spoor-memory@<server version>`) with `{session_id, source}` on stdin. `resume` and `fork` print nothing.
2. For `source` = `startup`, `clear` or `compact` the CLI writes `.spoor/session/<id>.json` (kept on `compact`), and collects anchors from git
   (uncommitted, untracked and recently committed files, at most 80). Everything runs under one 7 s deadline and a 5-minute circuit breaker after a network failure.
   The hook does this only in a project set up for Spoor (its root holds `spoor.config.json`); anywhere else, and in the home directory, it exits at once and writes nothing (ADR-0036).
3. It calls `GET /p/<slug>/api/context?file=…` with the token from `SPOOR_TOKEN` (set by `.claude/settings.local.json`), then, in the time left, replays queued pushes and sweeps the mirrored files for edits the Write/Edit hook missed. Local memory files the team chose to keep in sync (`local_memory.mode: sync`) also take a newer text from Spoor first (`GET …/api/pull`).
4. The server authenticates the token (hash lookup, revocation, membership), builds the digest in six tiers (library, pinned, accepted decisions of the last 30 days, anchored,
   relevant to the query, recently verified), with the project's active skills in a section of their own after the library, inside the token budget, and reads nothing that bumps `last_used_at`.
5. The CLI prints any open push conflicts or orphaned mirror files, then the digest, to stdout; Claude Code adds it to the context. The digest names itself as `spoor_context` output, so the agent does not fetch it again.
   On any failure it prints one line ("server unreachable") and exits 0.
6. The MCP client connects to `/p/<slug>/mcp` with the URL and `Authorization: Bearer ${SPOOR_TOKEN}` header of the committed `.mcp.json`. A 2026-07-28 client sends each request on its own, with its client name (`name/version`) in the request's `_meta`; for a 2025-era client `initialize` creates a session bound to that token (idle 30 min, at most 20 per token) and is where the client name is captured. Either way the agent can now call `spoor_search`, `spoor_get`, and, with an editor or admin token, the write tools.

### 3.2 Agent remember (`spoor_remember`)
1. The agent calls the tool with `title`, `type`, optional body, anchors, tags. The request carries the bearer token and, from a 2025-era client, the MCP session id (a 2026-07-28 request carries its client name instead).
2. The server checks the token and the effective role (editor or admin); viewers never see the write tools.
3. It chunks the item and embeds chunk 0 (and the rest) before opening a transaction (20 s timeout; on failure the chunks are stored without vectors).
4. Near-duplicate check (ADR-0025): the nearest chunk-0 vectors within the space, ignoring expired observations, observations when the new item is not one, and the item being superseded. An item with the same title and body returns as a
   non-error `DUPLICATE` result and bumps its `last_used_at`; nothing is saved. Otherwise the closest item with cosine >= threshold (default 0.87, or the active embedding model's own default: 0.75 for embeddinggemma, ADR-0028) is reported after the save as a `note: similar to …` line; one whose values (numbers, identifiers) differ on both sides is a different claim (`search/values.ts`).
5. Otherwise, in one transaction: insert the item (observations get `expires_at`), revision 1, chunks, wikilink edges, typed relations, audit row (`via=mcp`, client name, token owner).
6. The result is one short line, `OK created m58 r1 [fact]`, then one `note: linked …` per relation written and, after the commit, at most one `related:` line with up to three similar unlinked items and a ready `spoor_relate` hint (best effort: a failed lookup only drops the line). Updates carry the `revision` they read; a mismatch is `revision_conflict`, never last-write-wins. An update that also adds `relations` writes the edges in the same transaction (deviations.md H3). A supersede locks the old item first, and an item has at most one superseder (unique index, migration 0007): a second supersede, concurrent or not, is `revision_conflict` naming the successor.

### 3.3 Human edit (web UI)
1. The user opens an item (`/projects/:slug/i/:ref`), clicks Edit; the editor loads the item at revision N.
2. They change fields and body (CodeMirror with live preview) and save: `PATCH …/items/:ref` with `revision: N`.
3. The server runs the single-statement optimistic update plus revision snapshot, rewrites chunks and wikilink edges, audits it (`via=web`). A stale item becomes active again.
4. On `revision_conflict` the UI shows who changed it and offers compare, keep editing, save over their revision (explicit, still optimistic) or discard.
5. If the item mirrors a repo file, the save succeeds with a `mirrored_item` warning: the edit stays in Spoor and the next repo push is refused (`pushed_over_spoor_edit`) until a human forces it.

### 3.4 Device login
1. `spoor login --server … --project acme` first refuses if `.claude/settings.local.json` is tracked by git, then calls `POST /p/acme/device/code`; the server stores a hashed device code and an 8-letter user code (10 minutes; at most 10,000 live codes instance-wide, oldest pending evicted).
2. The CLI prints the URL and, separately, the code (and opens the browser). There is no pre-filled link, so a code cannot be phished with one click.
3. The user opens `/device`, logs in if needed, types the code, sees project, requester IP, age, their role and the self-reported client name, and presses Approve read-only, Approve or Deny (members of the project only).
4. Meanwhile the CLI polls `POST /p/acme/device/token` every 5 s (`slow_down` adds 5 s).
5. On approval the server consumes the code in one transaction, re-checks that the approver still has access, and mints a per-user project token (`spr_…`, stored as SHA-256, expires after 90 days; Approve read-only caps it at viewer, a plain Approve lets it follow the approver's live role); the plaintext is in this single response.
6. The CLI proves it with `whoami` (which also returns the expiry), writes `env.SPOOR_URL/PROJECT/TOKEN` into `.claude/settings.local.json` (mode 0600), adds that file and `.spoor/` to the repo `.gitignore`, and runs `spoor init`, which merges `.mcp.json`
   and the hooks into `.claude/settings.json`. It renders those blocks itself with `@spoor/shared` install.ts (the functions the server renders `install.json` and install.md with) from its own `SPOOR_URL`, the slug and the server version, so a compromised server cannot choose what lands in committed files. Nothing secret is committed; `.mcp.json` carries the literal server URL and references only `${SPOOR_TOKEN}`.

### 3.4a Web login with two-factor authentication
1. `POST /auth/login` checks the password. Without 2FA the session starts at once. With it the server stores an `auth_challenges` row and sets a 5-minute challenge cookie that opens nothing but the second step; the answer lists the methods that work.
2. The SPA sends a TOTP code, a recovery code or a passkey answer. The server counts the attempt in a transaction of its own first (5 per login; 10 wrong codes in a row lock the user's code entry), then checks it, and spends the code, deletes the challenge and creates the session in one transaction under the lock of the user row.
3. "Sign in with a passkey" needs no password: a public call hands out a WebAuthn challenge that names no account, and the signed answer, always with user verification, is the whole login.
4. `sessionAuth` reads the instance policy and "2FA is on" together with the session. `twoFactorGuard`, the last of `cookieApiGuards`, then refuses every cookie route but the setup to a covered user without 2FA, and the SPA shows only `/two-factor`.
5. Changing 2FA needs a re-authentication of the session (password and second factor, 10 minutes), ends the user's other sessions and is audited.

### 3.5 ADR push and draft
**Import and push (repo to Spoor):**
1. `spoor adr import` sends every `docs/adr/*.md` to `POST /p/<slug>/api/adr/import` in requests of at most 10 files / 128 KiB, in two passes (content first, then the links between ADRs), through a resumable local queue (`.spoor/import-queue.json`, `.spoor/import.lock`, backoff that honours `Retry-After`); the server keeps existing numbers, renumbers collisions, continues numbering from the highest, stores imported items at once and embeds them later (`embed-pending`), and answers `503 busy` above `SPOOR_PUSH_CONCURRENCY` pushes per project (ADR-0027).
2. The CLI writes each assigned `spoor_id` back into the file's frontmatter (first key, body untouched), renames files the server renumbered, records bases in `.spoor/state.json`.
3. Later, the agent edits an ADR file; the PostToolUse hook (`Write|Edit`) runs `spoor hook post-tool-use`, which pushes only paths under `docs/adr/` and the configured doc list, silently. Edits made any other way are found by a
   local hash sweep at the next SessionStart and pushed then.
4. The server fast-forwards when nobody edited the item in Spoor since the last push; otherwise it answers `pushed_over_spoor_edit`, records `push_conflict_at`, and the CLI keeps the conflict in `.spoor/state.json`; it is shown at
   every session start, in `spoor status` and in the review queue until a human runs `--force` (TTY-confirmed) or aligns the file.

**Draft from memory:**
5. The agent records a decision with `spoor_decide`, which stores a decision memory only.
6. At the next Stop hook (every turn end), the CLI first decides whether to nag (below), then spawns a detached `spoor adr draft` (one at a time, `.spoor/draft.lock`) and returns at once. The drafting run calls
   `GET …/decisions/undrafted` (the owner's undrafted decisions of the last 14 days, oldest first; served by the jobs module next to the review lists) for decision memories without an ADR.
7. For each (at most 2 per run, 120 s deadline) it records the memory in `.spoor/state.json` first, runs the drafting command (default `claude -p --model haiku --safe-mode --no-session-persistence --tools ""`, with
   `SPOOR_DRAFTING=1`), validates the Markdown, falls back to a mechanical draft if needed, and picks the next number from max(local files, server next).
8. It writes `docs/adr/NNNN-slug.md` with CLI-built frontmatter (`status: proposed`, date, `drafted_from: [m59]`, the memory's title), pushes it, writes the `spoor_id` back and records the memory as drafted.
   The server adds a `drafted_from` edge and refuses a second ADR for the same memory (`already_drafted`). A `proposed` ADR stays out of the digest and the memory keeps
   representing it; when a human accepts the ADR (edits `status:` in the file, which is pushed), the memory leaves the digest and the ADR takes its place in the decision tier.

**The one nag:** if files other than the mirrored ADR/doc files changed in this session, nothing was written to Spoor by this token (MCP writes or CLI pushes, `GET …/activity`) and no `.nagged` marker exists, the Stop hook prints one
`{"decision":"block","reason":"…"}` and writes the marker first; the next Stop proceeds normally.

### 3.6 Cleanup
1. The scheduler starts with the server (first tick 30 s after ready, then every 60 s plus 0–10 s jitter); each job takes a database lease with one conditional `UPDATE`, so two containers never run the same job twice.
   A write that wants a job soon (`embed-pending` after a failed embedding, `reembed` after a provider change) nudges it through `JobsPort.enqueue`; an instance admin can also start one (`POST /api/v1/jobs/:name/run`).
2. Hourly `cleanup`, per project (including shared), in one transaction: observations past `expires_at` → archived (`expired`); unverified and unused memories older than `stale_days` (30) → stale;
   stale for `archive_days` (90) and not used within `stale_days` → archived (`stale`). Pinned items never go stale (pinning verifies). Each transition and its audit row are one statement.
   A project whose transaction fails is rolled back and skipped; the others are still cleaned and the run ends as `error`. The same job then runs the search module's chunk consistency sweep (§3.7 step 4).
3. Reads already hide expired observations at once; the job only records the state.
4. Humans handle the review queue: verify, edit, supersede, archive, restore (an expired observation must be promoted to a fact first), delete (project admin only), and possible duplicates (pairs `duplicate_pairs` recorded when a create is saved next to a similar item: keep one, or "Not a duplicate"). Decisions and docs never expire.
5. `purge-ephemeral` removes expired sessions, old device codes, spent invites, old job rows, request-log rows and host resource samples older than 14 days. Nothing else is ever deleted automatically.
6. Every 5 minutes `resource-sample` writes one `resource_samples` row (CPU, load, memory, event-loop delay, database size and connections, pool use, MCP sessions, pending embeddings) for `/admin/usage` (ADR-0033).

### 3.7 Embedding queue and re-embed (0.10: ADR-0075, ADR-0065)
0. `embed-pending` is the only background embedding path. It reads pending chunks per model in `(embed_next_at, id)` order, sends one request per batch with its own timeout, halves the batch on a timeout and grows it after fast answers, splits a failing batch to find the chunk at fault, charges a chunk only when the same model embedded something else in the run or a probe text works (else the failure is systemic and the model backs off), and parks a chunk after 8 charged failures (`embed_next_at = 'infinity'`). Per-model health lives in `embedding_model_health` (embedding-providers.md §3).
1. Trigger: a project admin changes `embedding.provider` or pins a model (`embedding.model`), a provider's default model changes, or at startup the resolved tag differs from a project's `embedding_model`. The project gets `embedding_target = newTag`.
2. The `reembed` job (every minute, lease renewed per batch) creates the target's partial HNSW index if missing, then re-chunks items into pending chunks tagged with the new model, behind fresh writes, and nudges `embed-pending`, which embeds them.
   New writes meanwhile build chunks for both the active and the target model, reading the model set under `FOR SHARE` on the project row (NULL-embedding chunks for any model they could not embed), so the job converges and the
   cut-over cannot strand an item.
3. Search keeps using the active model throughout and ignores vectors of any other model. Exception: after a **default-model upgrade** the image no longer carries the old weights, so affected projects search full-text only
   (`vector search unavailable (re-embedding)`) until the cut-over (ADR 0003).
4. When no item lacks target chunks and every target chunk is embedded or parked (and the model is not backing off), one transaction under a row lock re-checks and sets `embedding_model = target, embedding_target = NULL`: search switches atomically. An hourly
   sweep re-chunks any item that has no active-model chunk at its current revision.
5. Old-model chunks are deleted in batches; if no project uses the old tag, its index is dropped. Progress shows in `GET /api/v1/projects/:slug/jobs` (the settings page). Every step can be re-run after a crash.

### 3.8 Startup and shutdown
1. `src/index.ts` reads env (exit 1 on any error), builds the runtime (`src/runtime.ts`: provider registry, scheduler, search module, ports) and the app, and listens at once; every route but `/healthz` answers 503 `starting`.
2. `startup()` runs deployment.md §4 steps 3 to 8: `SELECT 1` (`db: ok`), extensions and migrations (`migrations: ok`), the two-factor state an unfinished restore left behind, 0.10: the embedding config (env providers and models seeded under the `spoor-embedding-config` lock, then the registry snapshot loaded; the Ollama probe runs in the background after ready), the `_shared` row on the default provider and the `job_locks` seed, the bootstrap admin, the
   default provider's `ready()` (`embedding: ok`, or `failed` and a retry), the embedding-target sync (projects on another tag get `embedding_target` and `reembed` is nudged), then the scheduler starts and the
   server turns ready. At the next start `restore-state.json` and the `instance.restore` nonce row decide whether an interrupted full restore finished, and `update.service.resolveAtBoot()` closes a one-click update a previous process left open (§3.9c). Before the migrations the schema-newer guard runs: a database migrated by a newer Spoor makes startup stop without writing anything, and the process stays up answering only `/healthz` (503, `checks.schema: "newer"`), 503 `schema_newer` on API paths and a static help page (deployment.md §4). A failed step is retried every 2 s, at most 30 times; a missing extension or bootstrap env exits at once.
3. On SIGTERM the MCP sessions are closed (and their sweep stopped), then the HTTP server closes and the scheduler stops together (running jobs are aborted and get up to 25 s, unfinished ones release their lease; a running Markdown-zip task goes back to the queue), the pool ends; a hard exit
   follows after 35 s (compose allows 40 s).

### 3.9 Export and import
1. `GET /api/v1/projects/:slug/export` builds the zip in one `REPEATABLE READ` transaction on the request thread: `manifest.json`, one Markdown file per item, `revisions/<id>.jsonl`, `audit.jsonl`; labels only, never user ids.
2. `POST /api/v1/projects/import` (instance admin, new project) or `POST …/:slug/import` (project admin, empty project) reads the multipart upload under a 50 MB cap, inflates each entry under its declared size with
   path, entry and total caps, verifies every file's hash, and writes everything in one transaction (ids, numbers, revisions, edges and counters kept, or remapped; history marked `via='import'`).
3. The same transaction writes every imported item's chunk rows with NULL embeddings (through `SearchPort`), so full-text search finds them at once; after the commit `embed-pending` is nudged and fills the
   embeddings. A folder import also claims the target project's existing wikilinks to the new items.

### 3.9a Markdown zip (0.8, ADR-0041)
1. `POST /api/v1/projects/:slug/exports` (project admin or instance admin) inserts an `export_tasks` row (`queued`, at most 3 open per user) and answers 202. From a backup, an instance admin does the same with `POST /api/v1/backups/:id/projects/:projectId/exports`.
2. The in-process runner (one task at a time per process) claims the row with `FOR UPDATE SKIP LOCKED`, reads the project (live: `buildExport` without history, holding the one-at-a-time transfer flag only while it reads; backup: `projects/<slug>.zip`, sha256 checked), and `markdownZip` writes the flat zip (root `README.md` index, `memories/`, `decisions/`, `docs/`, `library/`) to `<SPOOR_BACKUP_DIR>/exports/<id>.zip` through a `.partial` file and a rename.
3. The SPA polls the task every 5 s and shows a plain download link when it is `ready`. The `exports` job (every minute) restarts leftovers after a restart, fails tasks whose heartbeat stopped, deletes files after 24 h and old safety archives. The zip re-imports as a folder of Markdown files (the importer skips the root `README.md`).

### 3.9b Backup and full restore (0.8, ADR-0038, ADR-0039, ADR-0040)
1. The `backup` job (every 15 min) or "Back up now" takes the one heavy-operation lock (in-process flag plus a Postgres advisory lock), checks free space, and writes `<dir>/.tmp/<id>/`: `database.dump` (`pg_dump -Fc`, run with the runtime role; pipes and `PG*` env only), one export zip per project, `backup.json` with sha256 of every file. It verifies (`pg_restore` reads the whole dump, hashes are re-checked), fsyncs and renames the directory into `backups/`. Scheduled runs then prune by the tiers (the pure function in `retention.ts`); a failed run never prunes. Scheduled backups are off until an instance admin enables them.
2. A full restore: `restore/prepare` (checks, warnings, phrase, 5-minute token), then `restore` with token, password and phrase. The app makes a `pre-restore` backup, writes `restore-state.json`, turns the maintenance gate on (503 `maintenance` for everything but `/healthz` and `restore-status`), stops the scheduler, export runner and MCP sessions, waits up to 30 s for requests, and feeds `psql` one transaction (prelude that drops what the runtime role owns, the `pg_restore` script, an epilogue that ends sessions and writes the `instance.restore` row with the nonce, then COMMIT). The epilogue also stores the live two-factor state (factors, policy) in a helper table, because an older dump does not have those tables yet. It then reruns the startup steps (migrations forward, then that state is applied, so a restore never brings back a removed passkey; 0.10: the embedding config seeded from env, a fresh `embedding_generation` id and a registry reload), resets pending and parked chunks so they are tried again, writes the live backup settings back and opens the gate. The ephemeral embedding tables (`embedding_model_health`, `embedding_provider_status`, `ollama_pulls`) are left out of the dump; `backup.json` carries `secrets_key_id`, and prepare warns when the backup's provider keys were sealed under another key. The nonce row is the commit proof that `done` versus `interrupted` is decided on at the next start.
3. One project from a backup reads only `projects/<slug>.zip` (never the dump) and uses the import code: as a new copy (`restored_from` marks it) or over the live project in one transaction after a safety archive.

### 3.9c One-click update (0.9)
1. `/admin/status` shows "Update to x.y.z" when `GET /api/v1/status/update` says `updater.can_update` (the update check knows a newer release, and the updater's preflight passes: one container of the service, image `<repo>:latest` pulled from the configured repository, version label older than the target, no leftover `_spoor_prev`).
2. `POST /api/v1/status/update/start` (`modules/update/service.ts`): refusals, the heavy-operation lock (`update`), `update-state.json` in the backup directory, audit `instance.update_start`, 202. In the background: the updater pulls the image; then the scheduler and export runner stop, MCP sessions close and the maintenance gate goes on (reason `update`; `GET /status/update/run`, `GET /me` and the web app's files stay reachable, so a page reload gets the progress dialog back); a `pre-update` backup of the quiet database (a failure cancels the update); `apply`; polling until the process is stopped. Any end while the process lives is an abort: gate off, background work back, lock released, `instance.update_failed`.
3. The updater (`src/updater/server.ts`) launches a worker container from the new image (`worker.ts`). It builds the new container's create request from the old one's inspect output minus the old image's defaults (`recreate.ts`), points `<repo>:latest` at the new image, stops and renames the old container to `<name>_spoor_prev`, creates and starts the new one, and waits until Docker reports it healthy and `/healthz` answers `ok` with the target version (10 minutes, stretched to 60 while `/healthz` says `starting`). Success refreshes the updater container the same way (the old updater keeps running until the new one answers), deletes the old app container and writes `succeeded` last, with its warnings; a crash loop, an exit, a wrong version or the deadline rolls back to the old container. The state file is written before every step, is read tolerantly (the updater and the worker are different versions), and a dead worker is resumed: at most twice once it ran, and the updater looks again every 15 seconds while a run is open without one.
4. The next server start resolves the open run: the new version records `succeeded` (audit `instance.update`) and fetches the updater's warnings when the updater is done; the old version after a rollback records the updater's code. If the new version migrated before it failed, the old one lands in the schema-newer mode of §3.8 and the page explains the two ways out.

### 3.10 Map and link suggestions (ADR-0021, ADR-0022)
1. The SPA's Map page (`/projects/:slug/graph`, `pages/graph/`, its own lazy chunk) calls `GET …/graph` with only the non-default filters. `modules/items/graph.ts` selects the visible edges in SQL (the per-item edges rules; the filter predicate as a SQL expression), walks the neighbourhood breadth-first when `focus` is set, then counts degrees, applies `unlinked` and the 1,500-node cap and orders the result in process.
2. The browser lays the nodes out with `d3-force` in `lib/graphLayout.ts` (pure functions, unit-tested) and draws SVG; pan and zoom change only the view box.
3. Selecting a node opens a side card; its "Suggested links", like the item page's, come from `GET …/items/:ref/related`: `ItemService.related` resolves the item and calls `SearchPort.relatedCandidates` (`modules/search/related.ts`), a per-probe-chunk kNN over eligible chunks of the active model with the project's floor. "Link" is the ordinary `POST …/edges`, after which the edges, map, suggestions and dashboard queries refresh.
4. Agents get the same data as text: `related:` after a write, `see also:` and, with `depth`, a `graph:` block in `spoor_get` ([mcp.md](docs/design/mcp.md) §4, §5).

### 3.10a Embedding providers (0.10, embedding-providers.md)
1. Instance admins configure providers (`local`, `openai`, `voyage`, `ollama`, `openai_compatible`, `cloudflare`, `gemini`) and their models on `/admin/embedding` (`/api/v1/embedding/*`). The config service validates, tests (a test embed fixes the width), seals keys under `SPOOR_SECRETS_KEY` bound to the provider and the URL origin, writes the rows and the audit in one transaction under the `spoor-embedding-config` advisory lock, and replaces `instance_settings.embedding_generation`.
2. Every process compares the generation id every 15 s and at each job run and swaps in a new immutable registry snapshot; in-flight work keeps the object it started with. Env variables that are set and non-empty override and lock their fields (an in-memory overlay); at every start `seedEmbeddingConfig` inserts the env providers and models with 0.9.1's tags and prompts.
3. A project follows its provider's default model or pins an enabled model (`settings.embedding.model`); every enabled model of an enabled provider is offered to project admins. A model's tag, prompts and options never change, and a model in use cannot be disabled or deleted (checked under `FOR SHARE` in the write transaction, ADR-0068).
4. The Ollama manager probes each enabled Ollama provider (`embedding-probe`, every 5 min), auto-pulls missing enabled models (`ollama-pull`, rows in `ollama_pulls` with heartbeats), and stops embedding a tag whose digest changed until an admin accepts the new weights (ADR-0070).
5. Provider errors keep a sanitised excerpt of the provider's message (keys, hosts and opaque tokens removed, at most 300 characters), shown in full to instance admins only (ADR-0073).

### 3.11 Live agent sessions (0.9)
1. `spoor init` writes five hook entries that run `spoor hook report` (UserPromptSubmit, PreToolUse, SubagentStop, Notification, SessionEnd; async except the last). For each firing the CLI builds one short event in `cmd/live.ts` (tool name with a short target, a 160-character prompt excerpt, skill uses, model, effort; secrets masked) and posts it to `POST /p/:slug/api/live`. The SessionStart and Stop hooks send `session_start` and `turn_end` themselves. Since 0.11 (wire `v:2`) `spoor init` also renders SubagentStart and a matcher-limited PostToolUse/PostToolUseFailure group (`Agent` and Spoor MCP tools); the reporter reads the server version from `.spoor/session/server-version.json` (written by SessionStart) to choose `v:1` or `v:2`, and falls back to `v:1` for the session on a 400. The reporter prints nothing, gives the server one second, and after a failure only writes `.spoor/live-pause-until` (a short pause holds back prompts and tool calls, not the end of a turn, a subagent or the session).
2. `modules/live` applies each event to `live_sessions` in one statement (`INSERT … ON CONFLICT DO UPDATE`, which also reads `live.enabled` under a share lock on the project row): state, tool and prompt follow the event clock, counters always add, a row belongs to its owner (`u:<user>` or `t:<service token>`), and subagent events touch only their own entry, which keeps a marker after the subagent's stop. The only state in memory is per process and lost on a restart (it is not shared between replicas): the event budget per token, and the pending digest injects (`pendingInjects` in `LiveService`: the numbers, never text, of a digest or recall fetched before its session's first event created the row, kept 60 s, at most 4 per session and 500 sessions, attributed when the row is inserted).
2a. 0.11: in the same transaction each event is also appended to `live_events` (a ring of 2000 rows per session counted by `live_sessions.events_n`; the oldest tool events go first, agent, Spoor, turn and session events never; `stats` counts Spoor calls, errors, writes and dropped events; a prompt is a turn marker without text). A subagent is linked to the `Agent` call that spawned it only when the call's result names it or one spawn and one start of that type are left in the turn, whichever event arrives last; otherwise its origin stays unknown. Sub-agent models: the entry keeps the best source (`transcript` > `resolved` = `meta` > `requested` > `inherited`). A SubagentStart reads the small `subagents/agent-<id>.meta.json` next to the transcript (model, spawner id, spawn call id; never the description or prompt) and so shows the model and an exact link while the agent runs; the PreToolUse of an `Agent` call carries the requested alias, which the server gives to the child once the spawn is linked; a linked child that no source named gets the spawning agent's model (for the main agent the session's) as `inherited`, shown with an approximate mark. `stats.dropped` counts tool events the ring dropped and `stats.refused` the protected events it had to refuse. The rows go with their session (prune, `live.enabled` off) and are in no backup, export or request log; `GET …/live/:sessionId/events` reads them for the session page.
3. `GET /api/v1/projects/:slug/live` (every member) returns the running sessions (in an order that holds while they run) and the newest finished ones, with the status computed at read time (working, quiet, idle, ended, lost), plus one derived card per MCP client without hooks, read from the request log. The web page `/projects/:slug/live` polls it every 5 s and shows the running sessions plus the last finished one; the dashboard JSON carries the two counts while reporting is on. Retention runs after each new session and in `purge-ephemeral`; the table is in no export or backup.
4. 0.10: `GET /api/v1/live` reads the running sessions of every project the caller may read with a fixed number of queries (`LiveService.readMany`); the page `/live` shows them grouped by project, and `/projects` has a Live button with the active-session count.
## 4. Package layout (pnpm monorepo)

```
spoor-memory/
  packages/
    shared/    types, zod schemas (settings, project/auth API, CLI config), slugify, token estimator, error codes, the anchor normaliser/validator/matcher (anchors.ts), frontmatter split/serialize (markdown.ts), the known-key table and ITEM_LIMITS (frontmatter.ts), the wikilink grammar and resolution order (wikilinks.ts), ItemSummary and the graph and related-item shapes (api/items.ts), the settings schema with `relatedMinCos` (settings.ts), the repo integration blocks of install.json and `spoor init` (install.ts), the review and undrafted-decision shapes (api/review.ts); the item request schemas still live in the server (deviations.md G5)
    server/    Hono app, Drizzle schema + migrations (src/db/migrations, copied to drizzle/ by `pnpm build` for the image), modules auth (incl. two-factor.ts, totp.ts, passkeys.ts, factors.ts, challenges.ts), projects, tokens, audit, requests, items (incl. graph.ts, the project graph, and skills.ts, the skill keys and the active-skills rule), search (incl. related.ts, related items), jobs, transfer (incl. markdown.ts and the export task runner tasks.ts), backup (pgtools, bundle, catalog, retention, restore, project-restore, maintenance), device, install, mirror, mcp (incl. skills.ts, the MCP skills extension), scripts/fetch-model.mjs
      src/{config.ts, index.ts, app.ts, runtime.ts, ports.ts, db/, lib/, modules/<name>/{service,routes,index}.ts}   test/ (integration harness, e2e/ walk of DoD 2 and 3)
    web/       React SPA (src/{api,ui,components,pages,lib}; conventions in packages/web/README.md; the map in pages/graph/ with its layout in lib/graphLayout.ts; the 0.11 session timeline in pages/LiveSessionPage.tsx, the hand-written SVG swimlane ui/Timeline.tsx with its geometry in ui/timelineLayout.ts, and the events-to-lanes and statistics logic in lib/liveTimeline.ts), builds to dist/ served by the server
    cli/       npm package `spoor-memory`, bin `spoor`: src/{bin,cli,commands,ctx,config,http,state,mirror,writeback,settings-files,git}.ts, cmd/{setup,info,mirror,draft,session}.ts; published as one esbuild bundle dist/bin.js with `shared` compiled in (scripts/build.mjs, ADR 0013; layout in packages/cli/README.md)
  docs/        operations.md, user-guide.md, agent-guide.md; research/, design/ (incl. deviations.md, dod-status.md, harness-verification.md), adr/
  Dockerfile  docker-compose.yml  deploy/{Caddyfile,initdb/}  .env.example  .github/workflows/{ci.yml (lint, unit, integration, e2e-server, e2e-web, image build), release.yml (v* tags: version check, CI, npm publish with provenance, GHCR image; ADR 0013), sonar.yml (tests with coverage, SonarQube Cloud scan)}
  BRIEF.md  ARCHITECTURE.md  GLOSSARY.md  README.md  CHANGELOG.md  LICENSE
```
Dependencies point one way: `web`, `server` and `cli` depend on `shared`; `server` never imports `web` or `cli`; the CLI talks to the server only over HTTP.
Inside the server, domain modules (`src/modules/auth`, `projects`, `tokens`, `audit`, `requests`, `live`, `items`, `search`, `jobs`, `transfer`, `backup`, `update`, `device`, `install`, `mirror`, `mcp`) code against the interfaces in `src/ports.ts`
(`EmbeddingProvider`, `SearchPort`, `JobsPort`, `SearchJobs` with its `BatchContext`) and the helpers in `src/lib/` (errors, transactions, `AuthContext`, audit), never against
each other's internals; the convention and the test harness are described in [packages/server/README.md](packages/server/README.md) and
[ADR-0011](docs/adr/0011-server-modules-and-ports.md).
Who may do what is one pure function, `can(principal, action, target)` in `modules/auth/permissions.ts` (the matrix of
[auth-and-security.md](docs/design/auth-and-security.md) §7, tested row by row); visibility of a project (404 for non-members) is
`loadProjectAccess` in `modules/projects`, and every item id, handle or slug goes through the one project-scoped resolver in
`modules/items/resolve.ts`.
Workspace names: `@spoor/shared`, `@spoor/server`, `@spoor/web`, and `spoor-memory` for the CLI.

## 5. Where decisions live

Design files (the *what*): [docs/design/](docs/design/). Research the choices rest on: [docs/research/](docs/research/). Open deviations and interpretations: [deviations.md](docs/design/deviations.md).

### 5.1 ADRs (`docs/adr/`, MADR style, with date and deciders; index in [docs/adr/README.md](docs/adr/README.md))

| # | file | title | records | source |
|---|---|---|---|---|
| 1 | [`0001-stack.md`](docs/adr/0001-stack.md) | Stack: Hono, Drizzle, React/Vite, MCP SDK, pnpm monorepo, Node 22, pinned versions | stack and pins | research/server-stack, web-stack |
| 2 | [`0002-postgres-pgvector.md`](docs/adr/0002-postgres-pgvector.md) | Postgres with pgvector as the only store | one database for items, full text, vectors, jobs, sessions; pinned image (D3); append-only revisions with purge bypass (I6, I7); untyped vector with per-model HNSW (D1) | data-model |
| 3 | [`0003-local-multilingual-embeddings.md`](docs/adr/0003-local-multilingual-embeddings.md) | Local multilingual embeddings with a re-embed job | e5-small q8 baked in the image (D4), pluggable providers, model tags, atomic re-embed (`FOR SHARE`/`FOR UPDATE` protocol), FTS-only search during a default-model upgrade (I36), hybrid RRF search, dedupe threshold (D6) | search-and-digest |
| 4 | [`0004-memory-model-three-spaces.md`](docs/adr/0004-memory-model-three-spaces.md) | Memory model: memories, decisions and docs | three spaces, handles (I2), typed edges, wikilinks, supersede chain, lifecycle, observations, digest tiers | data-model, cleanup |
| 5 | [`0005-shared-space-human-only-writes.md`](docs/adr/0005-shared-space-human-only-writes.md) | Shared space is a special project, written only by humans | `kind='shared'` row (I1), read by every token, `IA` or `shared_editor` write, server-side `read_only_space` | auth |
| 6 | [`0006-tokens-and-device-login.md`](docs/adr/0006-tokens-and-device-login.md) | Per-user tokens and device login, no secrets in git | `spr_`/`sprs_` hashed tokens, RFC 8628 adaptation without a pre-filled link and with 90-day device tokens (I33), scrypt, cookie sessions and origin check, reset invites, settings.local.json, the tracked-file guard and `.gitignore` (D5), token origin binding, MCP static bearer (D8), session-managed MCP, two database roles, memory content as untrusted data | auth, mcp |
| 7 | [`0007-cleanup-policy.md`](docs/adr/0007-cleanup-policy.md) | Cleanup policy: stale, archive, expire, human delete | exact predicates, `last_used` rules (I9), in-process scheduler with DB leases, nothing auto-deleted | cleanup |
| 8 | [`0008-client-side-adr-drafting.md`](docs/adr/0008-client-side-adr-drafting.md) | ADR drafting happens client-side | no server LLM calls, configurable command, `--safe-mode` and recursion guard (D2), detached run after Stop, drafts as `proposed` (I34), one ADR per memory (`already_drafted`), validation and fallback, number selection | cli-and-hooks |
| 9 | [`0009-repo-mirror-push-only.md`](docs/adr/0009-repo-mirror-push-only.md) | Repo mirror is push-only | import once, push on change, `spoor_id` write-back, fast-forward rule and `pushed_over_spoor_edit` (I3), MCP edits of mirrored items rejected (I4), docs identity by path (I27) | data-model, cli-and-hooks |
| 10 | [`0010-hooks-integration.md`](docs/adr/0010-hooks-integration.md) | Claude Code integration through hooks and a committed `.mcp.json` | SessionStart digest with git anchors and mirror sweep, PostToolUse push, Stop (single nag, detached drafting, per-turn semantics I26), circuit breaker, `spoor init` from `install.json` (I35), `alwaysLoad` with the measured tool-list size, install.md with curl first (D7) | cli-and-hooks |
| 11 | [`0011-server-modules-and-ports.md`](docs/adr/0011-server-modules-and-ports.md) | Server code is organised as modules behind ports | module convention, `ports.ts`, one composition root (`runtime.ts`) | server README |
| 12 | [`0012-authority-and-write-ordering.md`](docs/adr/0012-authority-and-write-ordering.md) | Delegated authority is re-checked at use; item writes lock the project row first | invites and other delegated authority end with their source, one lock order for item writes | phase 2 review |
| 13 | [`0013-cli-packaging-and-release.md`](docs/adr/0013-cli-packaging-and-release.md) | The CLI is published as one esbuild bundle; a v* tag releases the npm package and the image together | esbuild bundle of `@spoor/shared`, one version for image and package (I30), `release.yml` | deployment, cli-and-hooks |
| 14 | [`0014-library-space.md`](docs/adr/0014-library-space.md) | Library space: per-project pages written only by humans | fourth space `library` with handle `L<n>`, `library_editor` member flag, one human-only rule shared with `_shared` (`humanOnlyZone`), digest tier 0 (≤ 15 %), link rule (outgoing links are human choices; no capture or takeover; no `conflicts_with` with non-library items), `SPL01`/`SPL02` backstops, the stated web-session boundary | auth, data-model, search-and-digest |
| 15 | [`0015-exclusive-memory.md`](docs/adr/0015-exclusive-memory.md) | Spoor is the agents' only memory by default (accepted) | project setting `memory.exclusive` (default true), the memory rule in the MCP instructions, the `AGENTS.md` block and the SessionStart check | mcp, cli-and-hooks, data-model |
| 16 | [`0016-keep-the-global-cli-install-…md`](docs/adr/0016-keep-the-global-cli-install-the-sessionstart-digest-warns-when-the-cli-version.md) | Keep the global CLI install; the SessionStart digest warns when the CLI version differs from the server's (accepted) | `Spoor-Server-Version` header, version warning in the digest | cli-and-hooks, api |
| 17 | [`0017-latest-image-follows-main.md`](docs/adr/0017-latest-image-follows-main.md) | The `latest` image follows `main`; version tags stay on `v*` releases (superseded by ADR-0019) | image tags | deployment |
| 18 | [`0018-agent-request-log.md`](docs/adr/0018-agent-request-log.md) | An agent request log, kept 14 days, readable by admins (accepted) | `request_log` table (migration 0005), the Request log page, the dashboard's Latest activity (rows for admins only) and Status counts | api, data-model, web-ui |
| 19 | [`0019-develop-image-follows-main.md`](docs/adr/0019-develop-image-follows-main.md) | `develop` follows `main`, `latest` follows the highest release (accepted) | image tags | deployment |
| 20 | [`0020-no-file-attachment-storage-…md`](docs/adr/0020-no-file-attachment-storage-in-near-versions-json-goes-in-doc-bodies-files-stay.md) | No file or attachment storage in near versions: JSON goes in doc bodies, files stay in the repo with anchors (accepted) | scope | BRIEF |
| 21 | [`0021-graph-view-…md`](docs/adr/0021-graph-view-one-project-wide-graph-endpoint-rendered-as-d3-force-svg-with-focus.md) | Graph view: one project-wide graph endpoint rendered as d3-force SVG with focus mode, read-only canvas plus side card (proposed) | `GET …/graph`, ghosts, the 1,500-node cap, `edges_project_idx`, `d3-force` 3.0.0, the Map page, dashboard link health | api, web-ui, data-model |
| 22 | [`0022-link-suggestions-…md`](docs/adr/0022-link-suggestions-are-computed-on-demand-from-existing-embeddings-nothing-stored.md) | Link suggestions are computed on demand from existing embeddings; nothing stored, no server-side LLM (proposed) | `GET …/items/:ref/related`, the kNN approximation, MCP `related:` / `see also:` / `graph:`, Suggested links in the web UI | api, search-and-digest, mcp, web-ui |
| 23 | [`0023-related-item-floor-…md`](docs/adr/0023-related-item-floor-lives-at-settings-dedupe-related-min-cos-0-50-0-90-default-0.md) | Related-item floor lives at `dedupe.related_min_cos` (0.50 to 0.90, default 0.70), clamped on read below the duplicate threshold (proposed) | `relatedMinCos` | data-model |
| 24 | [`0024-mcp-tools-list-budget-…md`](docs/adr/0024-mcp-tools-list-budget-raised-to-4-000-estimated-tokens-for-relations-on-all.md) | MCP tools/list budget raised to 4,000 estimated tokens for relations on all write tools and `spoor_get` depth (accepted) | the `tools.test.ts` ceiling, measured 3,932 | mcp |
| 25 | [`0025-near-duplicates-are-saved-…md`](docs/adr/0025-near-duplicates-are-saved-with-a-note-only-the-same-text-is-refused.md) | Near-duplicates are saved with a note; only the same text is refused, differing values never count, default threshold 0.87 (proposed) | `sameText`, `search/values.ts`, `note: similar to`, `dedupe.threshold` default | search-and-digest, mcp |
| 27 | [`0027-imports-are-a-resumable-client-queue-…md`](docs/adr/0027-imports-are-a-resumable-client-queue-the-server-defers-embeddings-for-imports-and-limits-concurrent-pushes.md) | Imports are a resumable client queue; the server defers embeddings for imports and limits concurrent pushes (proposed) | `import-queue.ts`, `backoff.ts`, `items/admission.ts`, `Spoor-Defer-Embedding`, `SPOOR_PUSH_CONCURRENCY` | cli-and-hooks, api, data-model, search-and-digest |
| 36 | [`0036-the-cli-works-only-in-projects-set-up-for-spoor-…md`](docs/adr/0036-the-cli-works-only-in-projects-set-up-for-spoor-local-memory-files-are-synced-or-deleted.md) | The CLI works only in projects set up for Spoor; local memory files are synced both ways or imported and deleted | project root never the home directory, `spoor.config.json` marker, hooks silent elsewhere, `local_memory.mode`, `GET …/api/pull` | cli-and-hooks §2, §4.11 |
| 37 | [`0037-prompt-recall-…md`](docs/adr/0037-prompt-recall-an-opt-in-userpromptsubmit-hook-shows-items-above-a-per-model-cosine-floor.md) | Prompt recall: an opt-in UserPromptSubmit hook shows the items above a per-model cosine floor | `GET …/api/recall`, `recallMinCos`, session `.shown` list, never trips the breaker | cli-and-hooks §5.4, api §7.2 |
| 38 | [`0038-v0-8-backups-hybrid-bundle-…md`](docs/adr/0038-v0-8-backups-hybrid-bundle-pg-dump-per-project-export-zips-full-and-per-project.md) | v0.8 backups: hybrid bundle, pg client in the image, the backup directory as state outside Postgres (proposed) | bundle layout, `backup.json`, `modules/backup/pgtools.ts` (PG* env and pipes only), `SPOOR_BACKUP_DIR`, `SPOOR_PG_BIN_DIR`, the `spoor-backups` volume | api §13, deployment |
| 39 | [`0039-full-restore-…md`](docs/adr/0039-full-restore-runs-in-process-as-one-psql-transaction-behind-a-maintenance-gate.md) | A full restore runs in the app process as one psql transaction behind a maintenance gate (proposed) | prepare / confirm, `application_name` `spoor:<host>:<pid>`, 503 `maintenance`, `restore-state.json`, the nonce audit row | api §13 |
| 40 | [`0040-instance-settings-…md`](docs/adr/0040-instance-settings-table-and-tiered-backup-retention.md) | `instance_settings` table; tiered backup retention, off by default (proposed) | `BackupSettings`, job `backup`, pruning rules | api §13, cleanup-and-jobs §4, data-model |
| 41 | [`0041-markdown-zips-…md`](docs/adr/0041-markdown-zips-are-async-export-tasks.md) | Markdown zips are async export tasks (proposed) | `export_tasks`, job `exports`, the flat re-importable zip | api §13, cleanup-and-jobs §4, data-model |
| 43 | [`0043-v0-9-mcp-endpoint-…md`](docs/adr/0043-v0-9-mcp-endpoint-moves-to-sdk-2-x-and-serves-revision-2026-07-28-statelessly.md) | v0.9: the MCP endpoint moves to SDK 2.x and serves revision 2026-07-28 statelessly, keeping 2025-era clients on the same endpoint (proposed) | `@modelcontextprotocol/server` 2.4.0, the two lanes behind `isLegacyRequest`, client name from `_meta`, the Origin check in front | mcp, research/mcp-sdk |
| 44 | [`0044-skills-are-a-fifth-space-…md`](docs/adr/0044-skills-are-a-fifth-space-skills-handle-k-written-only-by-humans-with-the-library.md) | Skills are a fifth space `skills` (handle `K<n>`), written only by humans with the library right, per project and org-wide through `_shared` (proposed) | `name`, `description` and `required` as validated extras, migrations 0011 and 0012, `skills.optional`; the required/optional rule, the MCP skills extension and the digest's Skills section are recorded in Spoor (m73, m72, m81), ADR pending | data-model, mcp, search-and-digest |
| 64 to 75 | [`0064` to `0075`](docs/adr/README.md) | 0.10.0: release scope (0074; the draft 0064 is superseded by it), re-embed only re-chunks (0065), providers and models in the database with an env overlay (0066), secrets at rest (0067), project model choice and immutable models (0068), the registry snapshot (0069), Spoor-managed Ollama (0070), Cloudflare, Gemini and OpenAI-compatible providers (0071), the model catalog and measured defaults (0072), provider error text (0073), the embedding queue (0075) | `modules/search/` (registry, providers, embed-queue, config service, Ollama manager), `lib/secrets.ts`, migrations 0014 and 0015 | embedding-providers, search-and-digest, data-model, api, auth-and-security |

[deviations.md](docs/design/deviations.md) §D lists nine slightly different topics (for example "session-managed MCP transport" and "in-process scheduler" as their own ADRs); the list above
folds those into ADRs 6 and 7. Every ADR records the owner's decision (Ladislav Soukup) and the date of the decision, per house rule. ADRs 0001 to 0020 and 0024 are decided (0017 is superseded by 0019);
the proposed ones (0021 to 0023 and later, drafted from decision memories by `spoor adr draft`) wait for the owner to accept them.

## 6. Cross-cutting rules

- **Append-only history.** `item_revisions` and `audit_log` reject UPDATE and DELETE except inside the human hard-delete and project-delete transactions.
- **Optimistic concurrency everywhere.** Content writes carry the revision they read; conflicts are errors the caller resolves.
- **Token economy.** Handles instead of uuids, one text block per MCP result, a digest that provably fits its budget, no JSON in agent output.
- **Never block the agent.** Hooks always exit 0, have short deadlines and a circuit breaker; server-down is a one-line notice; drafting runs in the background.
- **No secrets in git or logs.** Tokens, invite tokens, device codes and session ids are stored hashed; recovery codes and challenge cookies too; embedding-provider API keys are stored only encrypted (AES-256-GCM under `SPOOR_SECRETS_KEY`, bound to the provider and the destination origin, ADR-0067) and never returned by the API; TOTP secrets are sealed the same way, bound to the user, and shown once at setup; `.claude/settings.local.json` and `.spoor/` are gitignored by the CLI, which refuses to write a token into a tracked file
  and sends a token only to the origin stored with it; pino redacts credentials.
- **Project-scoped resolution.** Every id, handle, `spoor_id` and ref is resolved inside the caller's project (plus `_shared` for reads and link targets); a trigger stops edges from leaving `_shared`. A cross-project relation (0.11) is the consumer's own edge and needs an active link; the trigger of migration 0018 lets only `refines`, `supports` and `depends_on` cross, and the graph, the item's edges list and exports show or carry it only as the viewer's access allows (project-links.md §6).
- **Human-only spaces.** `_shared`, `library` and `skills` follow one rule (`humanOnlyZone`, applied by `assertWritable(caller, space)`): only a logged-in web session of a user who holds the right writes them (shared: instance admin or `shared_editor`; library and skills: instance admin, project admin or `library_editor`); every MCP, CLI, token and bearer path answers `read_only_space`. The boundary is stated, not absolute: a browser-automation agent driving a logged-in session passes as the human ([ADR-0005](docs/adr/0005-shared-space-human-only-writes.md), [ADR-0014](docs/adr/0014-library-space.md), ADR-0044).
- **Memory is untrusted data.** Digest and `spoor_get` output say so in a fixed line, agent-written items are marked `~`, titles are single-line without control or bidi characters, imported history is marked, never attributed. Library pages and a project's active skills are human-approved guidance agents are told to follow, but never a source of commands to run unconfirmed.
- **The Docker socket stays out of the app.** Only the optional `updater` service mounts it; nothing in `packages/server/src` outside `src/updater/` talks to Docker, and `src/updater/` imports no server module ([auth-and-security.md](docs/design/auth-and-security.md) §15).
- **Dependency safety.** Every package or image is pinned and published at least three days before it was chosen ([deployment.md](docs/design/deployment.md) §9 and the research files).
