# Changelog

All notable changes. Format after Keep a Changelog; versions follow semver.

## [Unreleased]

## [0.13.2] - 2026-12-19

A documentation release for the npm package. The server and the CLI behave as in 0.13.1; no migration and no setting change.

### Upgrade notes

- **CLI.** Install the matching CLI (`npm i -g spoor-memory@0.13.2`); it has no change of behaviour.

### Changed

- **npm page of the CLI.** The README of `spoor-memory` on npmjs.com now starts with what Spoor Memory is (self-hosted,
  web-based shared team memory for AI coding agents), says that the package is only the client and needs a deployed
  Spoor Memory server, links to the repository, and gives a quick install in three steps: deploy the server, install the
  CLI, connect a repository. Its links are absolute, so they work on npm. The package description and keywords say the same.

## [0.13.1] - 2026-12-18

A patch release: no critical or high `pnpm audit` advisory is left, and the reliability findings of the CI-based
SonarQube scan are fixed. No migration and no setting change.

### Upgrade notes

- **CLI.** Install the matching CLI (`npm i -g spoor-memory@0.13.1`); it has no change of its own.

### Security

- **Invisible characters.** The byte order mark and the other zero-width characters in the sources are written as `\u`
  escapes, as the bidirectional controls were in 0.12.1. `pnpm lint` now fails on any raw one in a tracked file.
- **Web UI dependency.** `react-router` 7.18.7 (was 7.18.4) fixes GHSA-2rq8-3rm6-2w8f and GHSA-qhgm-jj2j-75wj, both rated high.
  Both concern server rendering, which Spoor does not use (the web UI is a static single-page app), so the risk was low.
- **Development tools.** `vite` 8.3.8 (was 8.3.4) fixes GHSA-p4f5-76q4-ffq7, critical, for a dev server exposed to the network
  (ours listens on `localhost`). `cross-spawn` is pinned to 7.1.2 by an override (pulled in by the MCP client used in tests):
  GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh and GHSA-w3gc-668g-rf8f, Windows only. Neither reaches the image or the npm package.

### Changed

- **Reliability findings.** The web UI marks the `navigate()` calls it does not wait for, and the CLI mirror and the package
  smoke test sort with an explicit code-unit order, the same order as before. No behaviour change.

## [0.13.0] - 2026-12-18

Two-factor login and passkeys for the web UI. Nothing changes until somebody turns it on. Migration 0025 is one-way.

### Upgrade notes

Full notes: operations.md §7, "Upgrading to 0.13". In short:

- **Migration 0025** adds five tables and the column `sessions.reauth_at`. Rolling back means restoring the backup taken before
  the upgrade.
- **Authenticator apps need `SPOOR_SECRETS_KEY`.** Their secrets are encrypted under it. Keep the key with your backups, and
  press "Re-encrypt" before you remove `SPOOR_SECRETS_KEY_PREVIOUS`, or the apps stop working. Passkeys work without the key.
- **Passkeys need https with a domain name** (or `localhost`) in `SPOOR_PUBLIC_URL`. Changing that host later makes existing
  passkeys unusable.
- **Proxy.** When you rate-limit logins, add `POST /api/v1/auth/passkey/options`.
- **CLI.** Install the matching CLI (`npm i -g spoor-memory@0.13.0`); it has no change of its own.
- **API clients of the cookie API.** `POST /auth/login` answers `{mfa_required: true, …}` without a session for a user with 2FA.
  `POST /invites/accept` now also answers `login_required`. Tokens, MCP and the CLI are unchanged.

### Added

- **Two-factor login.** With an authenticator app (TOTP) or a passkey on the account, a password alone no longer logs in. Ten
  single-use recovery codes cover a lost device. Five tries per login; ten wrong codes in a row lock code entry for that user
  for 15 minutes and longer, and write an audit row.
- **Sign in with a passkey**, without a password, always with biometrics or a PIN.
- **Account page, "Two-factor authentication".** Set up, replace and remove the app (QR code), add and remove up to 20 named
  passkeys, make new recovery codes. Every change asks for the password (and second step) again, ends your other sessions and is
  audited.
- **Instance policy** on Admin, Users: optional, required for instance admins, or required for everyone. A covered user without
  2FA reaches only its setup. Lowering it asks for the admin's password and second step again.
- **Lost device.** Instance admins remove a user's 2FA on Admin, Users; for the last admin there is
  `docker compose exec app node dist/reset-two-factor.js <email>`.

### Changed

- A password reset invite of a user with 2FA sets the password but no longer logs in: the second step is still needed.
- A password change, a reset or disabling a user also ends that user's unfinished logins.
- A full restore keeps everybody's current two-factor settings, as it already does for passwords and revoked tokens.
- "Re-encrypt" on Admin, Embedding also covers authenticator-app secrets.
- Answers of the account, user and invite routes carry `Cache-Control: no-store`.
- CI measures test coverage (unit and integration) and sends it to SonarQube Cloud (`sonar.yml`); the README shows it.

### Fixed

- **Key rotation on installs made by `install.sh`.** Their `docker-compose.yml` did not pass `SPOOR_SECRETS_KEY_PREVIOUS` to the
  app, so the old key was never read. Run `install.sh` again before you rotate the key; the one-click update does not change
  that file.

## [0.12.1] - 2026-12-17

A patch release: good backups are no longer dropped or reported as damaged, and the security and reliability findings of
the SonarQube Cloud analysis are fixed. No migration and no setting change.

### Upgrade notes

- **Upgrade when you use backups.** Versions since 0.8 can drop a good backup or fail its verification at random. After the
  upgrade, run Verify again on a backup that was reported as damaged before you delete it.
- **CLI.** Install the matching CLI (`npm i -g spoor-memory@0.12.1`).

### Security

- **Slow regular expressions.** Patterns whose run time grew much faster than their input (headings, code spans,
  frontmatter, code fences of judge answers, credential masking, `psql` errors, trailing slashes) are linear scans with
  the same results. A crafted long line could keep the server or a hook busy for seconds.
- **`deploy/install.sh`** downloads only over https, also after a redirect (curl), and refuses redirects (GNU wget).
- **Hidden characters.** Raw bidirectional control characters in the sources are written as `\u` escapes, so a review shows
  what the code really contains.
- **Build and release scripts.** The image build installs pnpm without lifecycle scripts; `deploy/latest-release.mjs` always
  writes `deploy/latest-release.json` and no longer takes a path (the unused `--out` option is gone).
- **Test tooling.** The e2e server no longer logs the database name from `DATABASE_URL`.

### Fixed

- **Backups.** A good backup is no longer dropped or reported as damaged now and then, and a restore no longer refused,
  because `pg_restore` finished before its input pipe was closed. Verification now also checks that the whole dump was read.

### Changed

- Sorted lists in archives, hashes and committed files use an explicit code-unit order, the same order as before.
- The README shows the SonarQube Cloud ratings.

## [0.12.0] - 2026-12-11

Write-path guards and a recall eval: a secret guard on writes, a same-text refusal of MCP creates that holds under
parallel writers and embedding outages, a fix of the edge scope trigger, a quick install script, and a frozen eval set
for search. Migrations 0023 and 0024 are one-way.

### Upgrade notes

Full notes: operations.md §7, "Upgrading to 0.12". In short:

- **MCP writes that hold a credential are now refused** (`ERR secret_detected`), in every project, without a setting
  change. Web, push and import writes are saved with a warning. Change it per project with `write_guard.secrets`
  (`off`, `warn`, `block`) on Settings, Secret guard. Items stored before the upgrade are not scanned.
- **Migration 0023** builds the index `items_same_text_idx` in one pass over `items` at startup; **migration 0024**
  replaces the function of the edge scope trigger. Nothing to do by hand.
- **Rolling back to 0.11** means restoring the backup taken before the upgrade.
- **CLI.** Install the matching CLI (`npm i -g spoor-memory@0.12.0`); the next session start in each repository refreshes
  the committed hook files itself.

### Added

- **Recall eval.** `pnpm eval:recall` runs a frozen set of 99 items and 80 graded queries (English, Czech with and
  without diacritics, error codes, paths, negatives) through the real search and prompt-recall services and reports Hit@k,
  MRR, nDCG@10 and the false-positive rate per category; it fails when a headline metric drops against the committed
  baseline. Not part of `pnpm test`; CI runs it on every pull request with the deterministic fake provider (full-text arm,
  fusion and filters only; the real-model baseline stays manual). See search-and-digest.md section 9.
- **Quick install.** `deploy/install.sh` (`curl -fsSL .../deploy/install.sh | sh`) asks a few questions, generates every
  secret and writes a ready-to-run `docker-compose.yml` and `.env`; optional Caddy HTTPS (`--domain`), one-click update
  (`--updater`) and a single-file variant for Portainer (`--single-file`). Re-running it upgrades and keeps `.env`. The
  compose file it uses is the new self-contained `deploy/docker-compose.yml`.
- **Secret guard on writes.** Spoor looks for credentials in an item's title, body and extras when it is written: GitHub,
  AWS, Slack, OpenAI, Anthropic, Stripe live, Google and npm keys, Spoor tokens, PEM private keys, JWTs and URLs with a
  password (full token shapes only; prose that names a prefix and placeholders such as `xxxx` or `EXAMPLE` do not match).
  By default an MCP write is refused with `ERR secret_detected: body looks like it holds a GitHub token`, and a web, push
  or import write is saved with a warning. The new project setting `write_guard.secrets` (`off`, `warn`, `block`; Settings,
  Secret guard) changes it; push and import only ever warn. Each refused or flagged write gets an `item.secret_guard` audit
  row with the labels and fields, never the value. A proposal into a linked project obeys the stricter of the two
  projects' modes (an unset one counts as `block` there). No scan of items stored before. See auth-and-security.md section 19.

### Fixed

- **The same-text refusal of MCP creates holds under parallel writers and embedding outages**
  (search-and-digest.md §5 step 4). Two agents saving the same title and body at once got two items, and while the
  embedding provider was down an exact copy was saved with `note: duplicate check skipped`. The same text is now checked
  in SQL inside the create's transaction, after the project row lock, with no vector. Web creates, `allow_duplicate`,
  decisions and the near-duplicate rules are unchanged. Migration 0023 adds the index `items_same_text_idx` (built on
  upgrade; one pass over `items`).
- **Overwriting a project from a backup no longer depends on the order its items are deleted in.** The restore deleted
  the project's items in one statement and left their edges to cascade. When a target's `SET NULL` ran before its
  source's cascade, the edge scope trigger refused the delete and the restore failed with an internal error. The new
  index changed the row order and exposed it. Two items that point at each other failed in either order. Migration
  0024 fixes the trigger itself: an update of an edge whose source goes in the same delete passes, and the cascade
  removes the edge right after. Any delete of many items now works in any row order. Deleting a whole project was not
  affected (its edges cascade from the project row first).

## [0.11.1] - 2026-12-05

A CLI release: `spoor init` runs by itself after an update. The server, the web UI and the database are as in 0.11.0 (no
migration); they carry the same version number because the CLI is matched against the server's.

### Upgrade notes

- Update the server to 0.11.1 and install the matching CLI (`npm i -g spoor-memory@0.11.1`). **You no longer run
  `spoor init` in every repository:** the next session start in each one does it and names the changed files. Commit them.
- A session start now may change committed files (`.claude/settings.json`, `.mcp.json`, `.gitignore`, `AGENTS.md`,
  `CLAUDE.md`). Every checkout and worktree gets the same change until one of them commits it. To keep the old behaviour,
  where the session only asks for `spoor init`, set `SPOOR_AUTO_INIT=0` in the environment (for a whole team: in the `env`
  block of the committed `.claude/settings.json`). It never runs when `CI` is set.

### Added

- **Automatic `spoor init`** (cli-and-hooks.md §5.1 step 9c). When the CLI and the server run the same release and the
  SessionStart hook finds the committed integration files out of date (hooks or the pinned `npx` fallback of an older
  init, no current `AGENTS.md` block, no `CLAUDE.md` import), it writes what `spoor init` would, without a request of
  its own, and prints `Spoor: spoor init ran by itself for spoor <version> and updated <files>. Tell the user to commit the
  change; hooks that are new take effect in the next session.` It takes init's defaults and asks nothing. The one question
  init has, what to do with memory files from before Spoor, still reaches you through the agent, and the hook never
  syncs or deletes those files. When it cannot run (another CLI version than the server, `CI`, `SPOOR_AUTO_INIT=0`, a
  JSON file that does not parse) the session asks for `spoor init` as before.

### Changed

- The CLI version line of the session start ends with "the next session then runs spoor init by itself" instead of
  "then spoor init".
- The session in which the hook installed the 0.11 timeline hooks keeps its card without a timeline (Claude Code had
  already read the older hooks); the timeline starts with the next session.
- This replaces the rule of ADR-0063 that the hook never runs init; its detection of an older init is unchanged.

## [0.11.0] - 2026-12-05

One feature release (ADR-0077 (0.11 scope)): linked projects, with read access, search and digest across them,
cross-project relations, proposals, suggested links from a scan, and an optional AI judge; and the live session
timeline with sub-agent models and Spoor call statistics. Migrations 0016 to 0022 are one-way.

### Upgrade notes

Full notes: operations.md §7, "Upgrading to 0.11". In short:

- **Reserved slugs.** `shared`, `s` and `adr` are handle prefixes of linked projects and can no longer be project slugs.
  Migration 0017 stops, naming the projects, if one holds such a slug; rename it in SQL, re-point its tokens and repo
  configs, and start again.
- **Nothing links by itself.** After the upgrade no project has a link, every new setting defaults to the old behaviour, and
  the `link-scan` and `link-judge` jobs do nothing until there is an active link or a judge provider.
- **New project settings:** `links.scan.enabled` (default on) and `links.scan.judge` (default off).
- **New instance setting `judge`** (`max_calls_per_day` 200, `max_input_chars` 1500, `top_k_per_item` 3, `min_cos` 0.7),
  on Admin, AI judge. **The judge is off until an instance admin configures a provider and a project switches it on.** Then
  item text of that project goes to the provider you chose, which may be a hosted service. Storing its key needs
  `SPOOR_SECRETS_KEY`; Re-encrypt (key rotation) covers it.
- **Rolling back to 0.10** means restoring the backup taken before the upgrade; a 0.10 image refuses to write to a 0.11
  database. `link_suggestions` and the scan cursors are derived data and are not in backups or exports.
- **CLI and hooks.** Install the matching CLI (`npm i -g spoor-memory@0.11.0`) and run `spoor init` again in every
  repository. It refreshes the pinned hook fallback and installs the hooks the live timeline needs (`SubagentStart`,
  `PostToolUseFailure` and a `PostToolUse` group limited to the Agent tool and Spoor MCP tools). Until then a session
  keeps its card as in 0.10 and its page says the timeline needs `spoor init`.
- **Live history.** Migration 0016 adds `live_events`. It follows the rules of live sessions: pruned with the session,
  deleted when `live.enabled` is switched off, not in backups or exports.

### Added

- **Linked projects** (project-links.md). An admin of a consumer project requests a one-way link, an admin of the provider
  approves, either side (and an instance admin) revokes. At most five active links per consumer; `_shared` is never a side;
  not transitive. Audited in both projects. Web: Settings, Links, and a read-only Linked projects list on the dashboard.
- **Read access through a link.** `<slug>:<handle>` ids in `spoor_get`, `spoor_search` (own embedding model per project,
  relevance floor, at most a third of the hits from other projects, `project` to narrow it) and the web search page. A user
  token reads a provider only while its user is a member of it; a service token only when the provider's admin approved it on
  the link. A provider on another embedding provider is searched only after the consumer's admin acknowledged that provider.
- **Digest** gains a Linked projects section and human-reviewed foreign hits above a floor; agent-written foreign items and
  library pages or skills of providers never reach it.
- **Cross-project relations.** A consumer's items may point at a provider's with `refines`, `supports` or `depends_on`
  (`relations` of the write tools, `spoor_relate`, the item page, the map's ghost nodes). The edge is the consumer's data;
  it reads `(no access)` to anyone who cannot read the provider, and the provider's admins can remove it. `conflicts_with` never crosses.
- **Proposals.** With write mode `propose` on a link, `spoor_remember` and `spoor_decide` take `project=<slug>` and file a
  proposal (`billing#P7`) that a human editor of the provider accepts or rejects in its review queue; nothing is stored until
  then. At most 50 pending per link, 64 KB each, expired after 30 days or when the link ends.
- **Link suggestions.** The `link-scan` job (every 15 minutes) compares embeddings of the two projects of an active link on the
  same model and files pairs between the related floor and the duplicate threshold under Review, Suggested links (other
  projects); an editor of the source project links or dismisses them. No item text leaves the server.
- **The optional AI judge** (project-links.md §11). One provider (OpenAI-compatible, Anthropic or Ollama; free-text model; key
  sealed like an embedding key) on Admin, AI judge, a daily call cap, and the `link-judge` job that adds a validated
  related or unrelated verdict, a proposed kind and a one-line reason to suggestions of projects that both switched it on.
  It never creates an edge and agents never see it. Every HTTP request that carries item text counts as a call, an invalid
  reply included. The Anthropic client asks for `max_tokens` 4096 (current models think adaptively) and treats a `max_tokens`
  or `refusal` stop as an invalid reply; the OpenAI-compatible client falls back to JSON mode only when the server's 400 is
  about `response_format` / `json_schema`.
- `spoor status --remote` lists what the token can read through links.
- **Live session timeline** (web-ui.md §8, api.md §7.4). Each live session has a page with one lane per agent, the calls
  of each agent, connectors from an Agent call to the sub-agent it started, turn boundaries without prompt text, and
  coarse lanes for workflow and background tasks, which Claude Code reports only at turn end. A spawn is connected only
  when the match is exact or unique; otherwise the lane says "origin unknown". The history is a ring of 2000 events per
  session that drops the oldest tool events first.
- **Sub-agents show their model while they run**, on the cards and in the timeline, with its source: the agent's meta
  file at start, the Agent tool's result, the requested alias, or inherited from the agent that started it.
- **Spoor calls in the timeline and statistics.** A track of Spoor calls per agent, and per session: counts per
  operation, errors, search hit rate, handles fetched after a search, writes, injected tokens split into digest, recall
  and tool results, and call durations. The hook reports operation, outcome, duration and size only; hits and handles
  come from a read-only match against the request log, and no session identity is written into that log.
- **Spoor usage over 14 days** on the project's request log page: per operation, outcome, surface and day, and the share
  of searches with a hit.

### Changed

- **The image runs on Node 26 LTS** (`node:26.13-bookworm-slim`, 26.13.1). Node 22 is in maintenance only and reaches
  end of life in April 2027. CI, release jobs and development follow `.nvmrc` (26). The `spoor` CLI still runs on
  Node 22 or later. No upgrade steps.

## [0.10.1] - 2026-12-01

No upgrade steps: a web UI change only.

### Added

- **Live now on the project list** (web-ui.md §8). `/projects` shows the running agent sessions of all your projects
  above the project cards, grouped by project with the same cards as `/live`; each project name leads to its own
  Live page, and "Open live view" to `/live`. The section appears only while a session runs, refreshes every five
  seconds with the Live button's count, and makes no extra request.

## [0.10.0] - 2026-11-30

One feature release (ADR-0074): embedding providers configured by instance admins in the database, the fix for
embeddings that stayed pending forever, Spoor-managed Ollama, and the all-projects live dashboard. Migrations 0014 and
0015 are one-way.

### Upgrade notes

Full notes: operations.md §7, "Upgrading to 0.10". In short:

- **Nothing is required.** Back up first, as always (the one-click update makes a `pre-update` backup itself). At
  startup migration 0014 adds the chunk queue columns and indexes; its index build holds chunk writes for about a
  second per million chunks. Migration 0015 creates the provider tables with the built-in `local` rows. Then Spoor
  inserts your env-configured `openai`, `voyage` and `ollama` providers and models with the same tags and prompts as
  0.9.1, so no project re-embeds and nothing changes for search.
- **Ollama auto-pull is the one new outbound effect.** When the configured Ollama model is not on the Ollama server
  (for example `embeddinggemma`, about 620 MB), Spoor pulls it in the background after startup. Turn this off with
  `SPOOR_OLLAMA_AUTO_PULL=false` or on Admin, Embedding.
- **Chunks blocked under 0.9.1 start moving** on the first `embed-pending` run. With Ollama they now go 8 at a time
  with a 27 s timeout (120 s for the first request after idle).
- **Compose.** The repository's `docker-compose.yml` now passes `SPOOR_EMBEDDING_DEFAULT: ${SPOOR_EMBEDDING_DEFAULT:-}`
  (was `:-local`), `SPOOR_OLLAMA_AUTO_PULL` and the `SPOOR_SECRETS_KEY*` variables. An explicit
  `SPOOR_EMBEDDING_DEFAULT=local` in `.env` keeps the instance default locked in the admin UI until you remove the
  line. With your own compose file, add `SPOOR_SECRETS_KEY` (or `SPOOR_SECRETS_KEY_FILE`) to the app service before
  you store provider keys in the database. Otherwise the key never reaches the container.
- **`SPOOR_SECRETS_KEY`** (new, optional) is needed only to store provider API keys in the database
  (`openssl rand -base64 32`). Keep it with your off-site copy of the env for as long as you keep backups made with it.
  Without it, the keys in those backups cannot be read (operations.md §3, "Secrets key").
- **Rolling back to 0.9.1** means restoring the backup taken before the upgrade. A 0.9.1 image refuses to write to a
  0.10 database (schema-newer guard). Archives exported from 0.10.0 with a pinned model are refused by a 0.9.1
  importer.
- **CLI.** Install the matching CLI (`npm i -g spoor-memory@0.10.0`), then run `spoor init` again and commit the
  updated `.claude/settings.json`: the `npx` fallback in the SessionStart hook pins the release, so the next session
  start in a repo set up with an older `spoor init` asks for it otherwise.

### Added

- **Embedding providers and models in the admin UI** (`/admin/embedding`, ADR-0066, embedding-providers.md §10 and
  §11.1). Instance admins add, test, enable and disable providers and models, set each provider's default model and the
  instance default.
  - Tabs: Providers, Failures (chunks that keep failing, with Retry), Pulls.
  - "Test connection" lists the models an Ollama or OpenAI-compatible server offers. Adding a model runs a test embed
    that fixes its width.
  - Env variables that are set and non-empty override and lock their fields; the page shows them as locked.
  - New admin API under `/api/v1/embedding/*` (config, providers, models, enabled models, failures, retry, probe,
    pulls, accept digest, secrets rekey), audited, `Cache-Control: no-store`. Test, probe and pull are limited per
    process (429 `rate_limited`).
  - `/admin/jobs` gains "Run now" for `embedding-probe` and `ollama-pull`.
- **New providers** (ADR-0071), configured in the admin UI only (no env variables in this release):
  - Cloudflare Workers AI (native `/ai/run/{model}`);
  - Google Gemini (`batchEmbedContents`);
  - any OpenAI-compatible `/embeddings` server, with an optional key (LM Studio, vLLM, LocalAI, llama.cpp, gateways).
  - All are called with `fetch`, without SDKs. Every request checks its destination (link-local and metadata
    addresses are refused, plain http with a key is refused unless allowed), redirects are refused and response sizes
    are capped (auth-and-security.md §17).
- **Provider API keys encrypted at rest** (ADR-0067). Keys are sealed with AES-256-GCM under `SPOOR_SECRETS_KEY` and
  bound to the provider and the host they are sent to, so a changed URL needs the key again. The API never returns
  them. Rotation: set the old key as `SPOOR_SECRETS_KEY_PREVIOUS`, then press "Re-encrypt". A key that cannot be read
  makes that provider unavailable and never stops startup. New variables: `SPOOR_SECRETS_KEY`,
  `SPOOR_SECRETS_KEY_PREVIOUS` and their `_FILE` forms.
- **Spoor manages Ollama** (ADR-0070, operations.md "Spoor manages the Ollama server"):
  - the `embedding-probe` job (every 5 minutes, and "Check now") reads the version and the present and loaded models;
  - the `ollama-pull` job pulls missing enabled models with progress, capped and stopped after 3 failures in a row
    (`SPOOR_OLLAMA_AUTO_PULL`);
  - digest checks: when a model's weights change on the Ollama server, Spoor stops embedding that tag until an admin
    accepts the new weights or moves the projects to a new variant.
- **Projects pick a model** (ADR-0068). A project follows its provider's default model, or pins any enabled model
  (`settings.embedding.model`). Every enabled model of an enabled provider is offered to project admins.
  - The settings panel shows the provider label, where text is sent, the queue state (pending, on hold, last error)
    and "Save model".
  - A model's tag, prompts and options never change.
  - Disabling or deleting a model that a project uses is refused (409 `model_in_use`).
- **A model catalog** in `@spoor/shared` (ADR-0072) with widths, windows, prompts and options per known model. The
  measured dedupe and recall defaults apply only to the measured model and width; other models get the general
  defaults and are marked uncalibrated.
- **Observability** (embedding-providers.md §12):
  - **Status page:** one row per model with state and health, warnings (default unusable, projects on a disabled
    model), an Ollama card with pull progress, and a Parked column in the chunk counts.
  - **Project lists:** the `/projects` cards show the embedding model and a state badge; `/admin/projects` gains Model
    and Embeddings columns and a `?model=` filter.
  - **API:** `GET /projects` items gain `embedding` (with `pinned`), and `GET /projects/:slug` gains pending, parked,
    the last error and the label.
  - **Errors:** provider error texts are cleaned and shown in full to instance admins only (ADR-0073).
- **Live sessions, all projects** (`/live`, api.md §7.4, web-ui.md §8):
  - one page with the running agent sessions of every project you can see, grouped by project, each linking to the
    project's own Live page;
  - an instance admin sees every project;
  - it refreshes every five seconds and is linked from the sidebar outside a project ("Live sessions");
  - `/projects` has a Live button with the number of active sessions;
  - new endpoint `GET /api/v1/live` (`?all=1` also lists projects with nothing running), `Cache-Control: no-store`.
    It reads all projects with a fixed number of queries.
- **Backups (0.10):** `backup.json` gains `secrets_key_id`, the id of the secrets key in use, which is not secret.
  Restore prepare warns (`secrets_key`) when the backup's provider keys were sealed under the previous key ("press
  Re-encrypt after the restore") or under another key ("enter them again, or set `SPOOR_SECRETS_KEY_PREVIOUS`").

### Fixed

- **Embeddings that stayed pending forever, typically with Ollama** (ADR-0075, embedding-providers.md §2 and §3).
  `embed-pending` read the same lowest-id 64 chunks of a model every minute and gave up on the model at the first
  failed batch, under one 20 s timeout for the whole batch; a CPU Ollama could never finish it, so no later chunk was
  ever embedded, and the status still said `ok`. The job is now an embedding queue: one request per batch with its own
  timeout that aborts the request (longer for the first request after an idle period), batch sizes that halve on a
  timeout and grow after fast answers, every successful request kept, failing batches split to find the chunk at fault,
  a chunk charged only when the same model embedded something else in that run (or, when nothing else was due, a
  short probe text works, so a lone failing chunk is still charged instead of backing its model off), a chunk that keeps failing parked
  after 8 charged failures (at once when it is longer than the model's window), and a provider that is down or refuses
  the request format backed off (1 minute doubling to 30) without charging any chunk. Models share the run by time, so
  a slow Ollama no longer holds back another model, and fresh writes go before a re-embed backlog. A write no longer
  waits 20 s on a model that is backing off.
- **Embedding failures are visible.** A run that embedded nothing because the provider failed is now an `error` on
  the Jobs page with the provider's own reason (`embedding failed: ollama:embeddinggemma/768: not_found: model
  "embeddinggemma" not found, try pulling it first`), and per-model health (last success, last error, backoff, batch
  size, latency) is kept in the new table `embedding_model_health`. Provider error texts are cleaned of keys, hosts
  and opaque tokens and shown in full to instance admins only (ADR-0073); a network failure is described by its code
  only. Troubleshooting: operations.md §8, "Embeddings stay pending".
- **A project created directly on a model no other project used got no vector index** (its vector search was a
  sequential scan until its first re-embed); project create now creates it.

### Changed

- **Re-embed only re-chunks** (ADR-0065). The `reembed` job writes the new model's chunks without vectors and leaves
  embedding to `embed-pending`; it cuts over once every new chunk is embedded or parked and the model is not backing
  off. Progress is counted in chunks: `GET /projects/:slug` and `GET /projects/:slug/jobs` gain `target_pending` and
  `target_total`, and the settings panel's progress bar uses them.
- Providers send one request per job batch: Ollama up to 32 inputs, OpenAI and Voyage up to 128 (0.9: two Ollama
  requests of 32 and OpenAI and Voyage requests of 64 per batch).
- **Embedding providers and models live in the database; env is an overlay** (ADR-0066, ADR-0069). At startup Spoor
  inserts the `openai`, `voyage` and `ollama` providers and their env models into the new tables with the same tags
  and prompts as 0.9.1, so an env-configured instance upgrades without re-embedding. A variable that is set and
  non-empty wins over the stored value and locks that field in the admin UI; the built-in defaults lock nothing. Each
  process picks up a configuration change made by another within 15 seconds.
- **`SPOOR_EMBEDDING_DEFAULT` has no default any more.** Unset or empty means the admin UI decides, else `local`; it
  now accepts any provider id, and an id that is configured nowhere stops startup. `docker-compose.yml` passes
  `${SPOOR_EMBEDDING_DEFAULT:-}` (was `:-local`); an explicit `SPOOR_EMBEDDING_DEFAULT=local` in `.env` keeps the
  instance default locked in the UI until you remove the line. New variable `SPOOR_OLLAMA_AUTO_PULL` (`true` or
  `false`, passed by compose). `/api/v1/instance` reports `default_provider` from the registry.
- **`/api/v1/instance`** lists only the built-in `local` provider and the env-configured providers. Use
  `GET /api/v1/embedding/models/enabled` for every model a project can pick.
- **`GET /api/v1/status` `embedding`:** `providers` is now one entry per configured provider (`id`, `kind`, `enabled`,
  `state`, `status`). The per-model entries moved to `embedding.models`, which keeps 0.9.1's fields.
- **Settings and archives.** `settings.embedding` gains an optional `model` (stored only when a project pins one). A
  project restore or import whose model is not available here falls back to a model with the same `remote` value,
  else `local`, never silently to a remote model. The result's warnings name the fallback.
- **Full restore:** the data of `embedding_model_health`, `embedding_provider_status` and `ollama_pulls` is left out of
  the dump, as these tables are ephemeral. After a restore the embedding config is seeded from env again, every process
  reloads it, and pending and parked chunks are tried again.
- New error codes: `not_implemented` (501), `rate_limited` (429) for the embedding limiter, 400 `blocked_destination`
  and `plain_http_secret`, 409 `env_locked`, `model_in_use`, `default_model`, `reserved_id`, `secrets_key_missing`,
  `secret_rebind_required`, `tag_has_data` and `builtin`, and 422 `test_failed`.

## [0.9.1] - 2026-11-30

Upgrade notes: install the matching CLI (`npm i -g spoor-memory@0.9.1`) and the next session start in a repo set up
with an older `spoor init` will ask for `spoor init` again; commit the updated `.claude/settings.json`.

### Added

- **Older-init notice** (cli-and-hooks.md §5.1 step 9). When the CLI and the server run the same release but the
  committed `.claude/settings.json` or `.mcp.json` is from an older `spoor init` (hooks added in a later release are
  missing, or the `npx` fallback pins an older version), the SessionStart digest asks the agent to have the user run
  `spoor init`. Before this, a repo set up with an older CLI never learned of new hooks such as the 0.9 live-session
  reporter. The hook only reads the files; it never runs `init` itself.

## [0.9.0] - 2026-11-29

Upgrade notes: operations.md §7, "Upgrading to 0.9".

### Added

- **One-click update** (optional, off by default; operations.md §7, deployment.md §3.1, auth-and-security.md §15). An
  instance admin installs a newer release from Admin, Status: "Update to x.y.z", a confirmation, and Spoor downloads
  the release, goes into maintenance, takes a full backup (new kind `pre-update`, kept at least 14 days; the update is
  cancelled when the backup fails), replaces its own container, waits until the new version is healthy and reports the
  target version, and starts the previous container again when it is not (a crash loop, an exit, or no health within 10
  minutes, stretched to 60 while a migration runs). The outcome survives the restart and stays on the Status page, with
  the backup name and the reason of a failure. The Docker socket is never mounted into the app. A new optional compose
  service `updater` (profile `updater`, the same image started as `node dist/updater.js`) holds it: no published port, an
  internal network shared only with the app, a shared secret, and two inputs (a version and a run id). It can only pull
  a newer release of its configured repository (`ghcr.io/spectado/spoor-memory`) and replace the one `app` container of
  its own compose project; the swap runs in a short-lived worker container started from the new image. To enable it
  set `SPOOR_IMAGE=ghcr.io/spectado/spoor-memory:latest`, `COMPOSE_PROFILES=updater` and `SPOOR_UPDATER_SECRET` (at
  least 32 characters). It works only with the `:latest` tag: a pinned version, a digest or a local build is refused, and
  the page says why. No password is asked again, because the action can only install the newest official release.
  Needs Docker Engine 25 or newer; Podman and rootless Docker are not supported. It does not edit `docker-compose.yml`
  or `.env`, never downgrades, and leaves the previous image on disk (`docker image prune`); the image of a release that
  failed or was not applied is removed. Reloading the page during the update brings the progress dialog back. After a
  rollback the updater's log holds the last lines of the container that did not start. New: `POST
  /api/v1/status/update/start`, `GET /api/v1/status/update/run` (answers during the update's maintenance), `updater`
  and `run` in `GET /api/v1/status/update`; error codes `not_configured` (404), `stale_version`, `update_running`,
  `updater_refused` (409), `updater_unreachable` (502); audit actions `instance.update_start`, `instance.update`,
  `instance.update_failed`, `instance.update_warning`; environment variables `SPOOR_UPDATER_SECRET` and `SPOOR_UPDATER_URL` (app),
  `SPOOR_UPDATER_SERVICE` and `SPOOR_UPDATER_IMAGE_REPO` (updater); the volume `spoor-updater-state`. Manual recovery
  for an update that stopped half-way is in operations.md §7.
- **Schema-newer guard.** A server whose image does not know a migration the database already has (an update rolled
  back after its migration, or an older image started by hand) no longer runs silently on the newer schema. It writes
  nothing, runs no jobs and does not exit; `/healthz` answers 503 with `"checks":{"schema":"newer"}`, API paths answer
  503 `schema_newer`, and every other path a plain page with the two ways out: start the newer image again, or load the
  backup made before the update into an emptied database (operations.md §7). Applies to rollbacks onto 0.9.0 or later.
- **Live agent sessions.** Each project gets a Live view of the agent sessions running on it right now: who runs the
  session, client, model and reasoning effort, what it does at this moment (the tool in use with a short target, or
  waiting for input), its subagents, and counters for turns, calls into Spoor memory and skills used, split into skills
  from Spoor and other skills. The server keeps every running session and, of the finished ones, as many as fit into five
  per project (always at least one); state survives a restart. In the web UI: a "Live" entry after Dashboard (the page
  shows the running sessions and the last finished one, and refreshes every 5 seconds), an "Agents live now" tile on the
  dashboard, and a "Live sessions" switch in the project settings. New: `spoor hook report` and five hook entries in
  `.claude/settings.json` (UserPromptSubmit, PreToolUse, SubagentStop, Notification, SessionEnd; run `spoor init` once
  per repo),
  `POST /p/:slug/api/live` (bearer, any role, 204), `GET /api/v1/projects/:slug/live` (every member; permission
  `live.read`), `live_sessions` and `live_working` in the dashboard JSON (left out while reporting is off), the project setting `live.enabled` (default on;
  off deletes what was stored), the `Spoor-Live` header of the digest, error codes `live_disabled` (403) and
  `rate_limited` (429), a `live` line in `spoor status`, and migration 0013 (`live_sessions`). The reporter never blocks
  the agent: it prints nothing, always exits 0, gives the server one second and pauses itself after a failure. Only short
  excerpts are sent (160 characters of a prompt, tool names with a short target, skill names, model, effort, title), with
  what has the shape of a secret masked (tokens, API keys, long base64 strings, the password in a URL; not a guarantee
  for short or wordlike secrets); never full prompts, command lines, file contents or tool output. A session that
  stands at a permission dialog or at the idle prompt shows as waiting for input. Clients without hooks show up with
  what their MCP calls tell. Live sessions are not in the request log, the audit log, exports or backups
  (cli-and-hooks.md §5.5, api.md §7.4, data-model.md §4).
- **Skills** (ADR-0044): a fifth space `skills` beside memories, decisions, docs and library, with handle `K<n>` (`S:K<n>`
  in the shared space) from the same per-project counter. A skill is one document in the [Agent Skills](https://agentskills.io)
  format: frontmatter `name` (1 to 64 characters of a-z, 0-9 and single inner hyphens, unique among the project's skills
  that are not archived) and `description` (1 to 1,024 characters), and the `SKILL.md` body; no bundled files. Only people
  write skills, in the web UI, with the right that already covers the library (project admins, instance admins, members
  with the library editor flag; in the shared space instance admins and shared editors). There is no new membership flag,
  and MCP, the CLI and every token are refused (`read_only_space`), with the database guards `SPL01` and `SPL02` extended.
  Like a library page a skill is never stale, pinned, verified, mirrored or expiring and is not in the review queue.
  Counts, dashboard, search, the map, wikilinks, export, Markdown zip, import and backups cover the new space.
- **Required and optional shared skills.** A skill in the shared space has `required` (default off). A required skill is
  active in every project; an optional one only in the projects that switched it on. The opt-in is the new project
  setting `skills.optional` (a list of shared skill names, default empty), changed by a project admin. Renaming a shared
  skill renames it in every project's setting in the same transaction; archiving or deleting it leaves the stored name
  inert. A project's own skills are always active there, `required` is refused on them, and a project skill hides a shared
  skill of the same name. New endpoint `GET /api/v1/projects/:slug/skills` (the skills a project sees and what makes each
  active); the opt-in goes through `PATCH /api/v1/projects/:slug`.
- **Skills over MCP** (mcp.md §9): the endpoint implements the official extension `io.modelcontextprotocol/skills`
  (`skills/list`, `skills/get`, `resources/read` of `skill://<name>/SKILL.md`, with a sha256 digest and size per skill)
  from the database, scoped to the token's project and read on every request. Every role reads skills, viewers included;
  there is no write method and no new tool. `resources/list` shows the same skills to clients without the extension. A
  read of a skill file is recorded in the request log (with the skill's canonical URI, never the caller's text).
- **Skills in the digest** (search-and-digest.md §7), for every client without the extension: a `## Skills` section after
  the Library lists handle, name and description of the active skills (`K2 [skill] release-notes: …`) within at most 15 %
  of the budget (required shared skills first, then the project's own, then optional shared ones; when the full lines
  do not all fit, every skill is named before any is described), and `spoor_get K<n>` returns the body, marked as human-approved instructions to follow. A project without
  skills gets the digest it got before. A shared skill that is not active in a project is left out of the extension, the
  digest and default search, and stays readable by handle, marked as reference only.
- **Web UI** (web-ui.md §2): "Skills" in the project navigation and under Shared knowledge; Name and Description fields in
  the editor, with the "Required in every project" switch for shared skills; a "Shared skills" block on a project's Skills
  page where required skills show as always on and a project admin switches optional ones on or off; a fifth dashboard
  card; skills as triangles on the map.
- **MCP revision 2026-07-28** (ADR-0043, mcp.md §1 and §3): `/p/:slug/mcp` serves the current, stateless revision (no
  `initialize`, no `Mcp-Session-Id`, `server/discover` with the server instructions), with the client name for the audit
  trail taken from each request's `_meta` (`ua:<User-Agent>` when a client sends none).

### Changed

- **`docker-compose.yml`**: the `app` service joins a second, internal network `updater` and passes
  `SPOOR_UPDATER_SECRET` through (empty = off), and the file gains the `updater` service, which does not start without
  its profile. Nothing to do when you use the repository's file; `docker compose` commands work as before without the
  profile and without the secret. The upgrade to 0.9 recreates `app` anyway.
- **Image tag advice**: pin a version tag in production, or use `:latest` if you enable one-click update (README,
  operations.md §2, deployment.md §7).
- **Maintenance (503 `maintenance`)** now also covers a running one-click update, with its own message ("An update is
  running"); during an update (not a restore) the web app's files, `GET /api/v1/me` and the update's run still answer; the backup list's `running.operation` can be `update`, and backup ids can end in `-pre-update`.
- **MCP SDK 2.x.** `@modelcontextprotocol/sdk` 1.32.1 is replaced by `@modelcontextprotocol/server` 2.4.0
  (`@modelcontextprotocol/client` 2.4.0 for tests and scripts), both pinned. 2025-era clients keep working on the same
  URL with `initialize` and a session, exactly as before; tools, the role-aware tool list, the request log and the
  `tools/list` budget (4,000 estimated tokens, now measuring 3,835) are unchanged. Differences a client can see: a call
  of a tool that is not in the caller's list (a viewer calling a write tool) is the JSON-RPC error `-32602` instead of an
  error result; each `tools/list` entry has no `execution.taskSupport` and uses JSON Schema 2020-12; a POST that is not
  `application/json` gets 415 before the body is read; `resources/list` answers (with the project's skills) instead of 404.
  No `listChanged` capability is advertised any more and a 2026-07-28 `subscriptions/listen` is refused (404 `-32601`):
  Spoor sends no notifications, so no long-lived stream is held.
- **Possible duplicates never list library pages or skills.** A library page or skill saved next to a similar one still
  shows the `near_duplicate` warning, but no pair is recorded for the review queue, and a library pair recorded by an
  older version is no longer listed or counted.
- **Request log `data`**: any string in it is cut to 500 characters.
- **Origin and Host validation on the MCP endpoint.** A request that carries an `Origin` header (a browser) must come from
  the host of `SPOOR_PUBLIC_URL` or a loopback address and have addressed such a host, otherwise 403 before the token is
  read. Requests without `Origin`, which is every agent and CLI, are not affected. No new configuration.
- **Server instructions and tool descriptions** name skills: library pages (`L`) and skills (`K`) are human-approved and to
  be followed, everything else stays data, and no Spoor content is a licence to run commands unconfirmed. The read-only
  hint now reads "shared items, library pages and skills are edited by humans in the web UI". install.md's day-to-day
  list has a line about library pages and skills. The `AGENTS.md` block, the hooks and `.mcp.json` are unchanged, and
  nothing writes skill files into repositories.
- **"MCP sessions"** on the Status and Usage pages counts sessions of 2025-era clients only and is labelled so.
- **Migrations 0011 and 0012.** 0011 adds the `skills` space, its shape check and the unique skill-name index; 0012 extends
  the edge and revision guards to skills and renames existing slugs shaped `k<n>` (now a handle form) to `x-k<n>`. A body
  that links `[[k<n>]]` must be re-saved as `[[x-k<n>]]`; the app log names the counts (`migration notice: skills_guards`).
- **Export archives** stay `spoor-export/1` but may now contain `skills/<slug>.md`. A server older than 0.9 rejects an
  archive that has them; archives without skills, and archives from older versions, import as before.
- **Wikilinks by slug** now prefer a library page, then a skill, then the source's own space, then docs, decisions and
  memories (a skill was not a possible target before). A `conflicts_with` link between a library page and a skill, or
  between two library pages, is now offered in the web UI, matching the server rule.
- Bearer refusal text for a library write is now "Library pages and skills are read-only for tokens."

## [0.8.0] - 2026-11-26

### Added

- **Backups from the web UI** (instance admins, `/admin/backups`, api.md §13.1, ADR-0038, ADR-0040): "Back up now" and an
  optional schedule (off until enabled; time of day in UTC and one to three retention tiers of `24h`, `48h` or `7d`, the
  form prefilled with 3 daily and 2 weekly) write a bundle to `SPOOR_BACKUP_DIR/backups/<id>/`: `database.dump` (`pg_dump -Fc`,
  run by the app with the image's `postgresql-client-17`), one export zip per project and `backup.json`. A bundle is verified
  (sha256, `pg_restore` reads the dump) before it is renamed into place; scheduled runs then prune by the tiers and never
  delete manual or pinned backups, the newest verified one or a `pre-restore` younger than 14 days. Backups can be pinned,
  verified again and deleted; the raw dump has no download route. The Status page warns when backups are on and the last good
  one is older than twice the cadence. Audit: `backup.create`, `backup.prune`, `backup.delete`, `backup.pin`, `backup.settings`.
  Docs: operations.md §5, §6, §7 (upgrade note: migration 0010 and the new `spoor-backups` volume; copying bundles off the
  host is the operator's job).
- **Admin UI** (web-ui.md §8): Backups page (status card, schedule form with a "keeps up to N backups" preview, backup table,
  stepped restore dialog, "Projects in this backup" dialog), the "Prepare Markdown zip" section on project Settings, the
  "Restored copy, delete when done" banner, a backups warning on the Status page, and `backup` and `exports` on the Jobs page.

- Foundation for backups (BRIEF.md amendment of 2026-11-26, ADR-0038 to ADR-0041): migration 0010
  (`instance_settings`, `export_tasks`, `projects.restored_from`), env `SPOOR_BACKUP_DIR` and `SPOOR_PG_BIN_DIR`, the
  `postgresql-client-17` tools in the image and the `spoor-backups` volume in compose, the jobs `backup` and `exports`,
  error codes `maintenance`, `backup_too_new`, `other_instances`, `backups_unavailable` and `confirmation_failed`, and
  the API contract of api.md §13. Every app connection now sets `application_name = 'spoor:<host>:<pid>:<random>'`,
  and the runtime pool keeps one connection open so a full restore elsewhere sees this instance.
- **Markdown zip** of a project (api.md §13.4, ADR-0041): `POST /api/v1/projects/:slug/exports` queues an async
  export task; the file `spoor-<slug>-markdown-<YYYYMMDD>.zip` holds a `README.md` index and one Markdown file per item,
  and re-imports as a folder of Markdown files (the importer now skips a root `README.md`). Tasks are listed, fetched,
  downloaded and deleted through `/api/v1/projects/:slug/exports` and `/api/v1/exports/:id[/download]`; the `exports`
  job cleans up after them.
- **One project from a backup** (api.md §13.3, instance admins): `POST /api/v1/backups/:id/projects/:projectId/restore`
  restores a project's archive as a new copy (new ids, `<slug>-r<YYYYMMDD>`, marked by `projects.restored_from`, the
  restoring admin its only member) or, with the admin's password and the typed slug, over the live project with the
  original ids (a safety archive of the project as it was is kept 14 days; members, tokens, settings and audit stay).
  `POST /api/v1/backups/:id/projects/:projectId/exports` makes a Markdown zip of the archive in the backup.
- **Full restore from the web UI** (api.md §13.2, ADR-0039, instance admins): `POST /api/v1/backups/:id/restore/prepare`
  checks the dump and returns the phrase and a 5-minute token; `POST /api/v1/backups/:id/restore` (phrase + password)
  makes a pre-restore backup, puts the instance behind a maintenance gate (503 `maintenance` everywhere but `/healthz`
  and `GET /api/v1/backups/restore-status`), replaces the database in one transaction (a failure leaves it as it was),
  migrates an older dump forward and ends every session. Refused while other Spoor instances use the database
  (409 `other_instances`) and for a backup newer than the server (409 `backup_too_new`). Credentials are not rewound:
  revoked or deleted tokens stay revoked, disabled or deleted users stay or come back disabled, newer passwords and
  used or revoked invites are kept (prepare warning `security`); the live backup schedule survives a crash after the
  commit; a failure after the commit tells the admin to restart Spoor.

## [0.7.5] - 2026-11-16

### Added

- **Memory files from before Spoor.** When a repo that already has `MEMORY.md`, `.memory/`, `memory-bank/`,
  `.claude/memory/` or `.cursor/memory/` files gets Spoor, `spoor init` (and `spoor login`) now asks what to do with them:
  **sync** keeps them and syncs them with Spoor both ways (as docs: file edits are pushed, edits made in Spoor come back
  into the file at session start), **delete** imports them into Spoor and deletes them only after the server took them.
  The answer is committed in `spoor.config.json` (`local_memory.mode`); `--local-memory sync|delete` answers without a
  prompt, and until someone answers the session-start digest reminds the agent to ask (once a day). New command
  `spoor memory sync [--take-server | --take-local]`; new bearer endpoint `GET /p/:slug/api/pull?source_path=…`
  (ADR-0036). A CLI older than this release reports `local_memory` (and `recall`) in `spoor.config.json` as an unknown key: update the
  CLI on every machine before choosing.
- **Prompt recall (opt-in).** `spoor init --recall on` installs a fourth Claude Code hook, UserPromptSubmit: for every
  prompt of four words or more the server returns the few memory items that clearly match it, and they are added to the
  context, without the items the session already saw from the digest or an earlier prompt. An item is shown only above a
  similarity floor per embedding model (0.86 for `local` e5-small, 0.45 for `ollama` embeddinggemma, measured on the
  benchmark corpus so that 25 unrelated prompts got nothing; a model without a measured floor shows nothing unless
  `recall.min_cos` is set). Off by default; `--recall off` removes the hook. It fails silently and never trips the
  circuit breaker. New bearer endpoint `GET /p/:slug/api/recall`; settings `recall.{enabled, max_items, min_chars,
  min_cos}` in `spoor.config.json` (ADR-0037).
- `spoor status` and `spoor --help` show the installed CLI version; `spoor status --remote` says when it differs from the
  server's.

### Changed

- **The CLI only works in projects set up for Spoor.** `spoor init` writes `spoor.config.json` (server and project) as
  the committed marker; a repo set up by an older CLI still counts through its `.mcp.json`. In any other directory the
  hooks exit silently without creating `.spoor/`, and every command except `spoor login` and `spoor init` refuses
  (ADR-0036). Run `spoor init` once in existing repos and commit the new `spoor.config.json`.

### Fixed

- **The home directory was taken for a project.** With no `.git` or `.claude` nearer, the CLI walked up to `~/.claude`
  (Claude Code's global configuration) and treated the home directory as the repo root: `spoor login` there wrote the hooks
  into the user-level `~/.claude/settings.json` (so they ran in every project and left `.spoor/` directories behind) and
  put `AGENTS.md`, `CLAUDE.md` and `.mcp.json` into `~`. The walk now stops below the home directory, and `login` and
  `init` refuse to run in it. If this happened to you, remove the Spoor entries from `~/.claude/settings.json`,
  `~/.claude/settings.local.json` and `~/.mcp.json`, the Spoor block from `~/AGENTS.md`, the import from `~/CLAUDE.md`,
  and `~/.spoor/`.
- **Web UI: Markdown tables with columns one or two characters wide.** Next to a long cell, short columns were squeezed
  until every letter wrapped. Cells now break only overlong words and keep a minimum width; a table that is too wide
  scrolls sideways.

## [0.7.1] - 2026-11-12

0.7.0 was tagged but never published (its release run failed in the web e2e tests), so this is the first 0.7 release on npm
and GHCR; it includes everything listed under 0.7.0.

### Added

- **Project dashboard: Status and Latest activity.** A new Status box shows every member two 14-day bar charts (agent reads
  and writes, item changes per day) and a few numbers: agent requests today and in 7 days, active agents and people in
  14 days, items changed in 7 days, active and stale items, the review-queue total and the last cleanup run. "Agent activity"
  is now "Latest activity": everyone still sees the last read and write, and project admins and instance admins also see the
  newest 8 agent requests with the outcome. Editors and viewers never get request rows; the server leaves them out. The
  dashboard refreshes every minute while the tab is visible, catches up when you come back, and shows when it last updated.
  The shared knowledge shows only the item-change parts. `GET …/dashboard` has two new optional fields, `stats` and
  `activity`.
- **Usage page for instance admins** (`/admin/usage`, linked from Status and the admin navigation). It shows agent traffic
  of the last 14 UTC days from the request log: reads, writes, searches, people and tokens per day, totals, and tables by
  project, operation (with failures and avg / p95 time) and client. It also shows items and revisions written per day. It
  counts MCP and CLI calls only, not web UI use, and says so. A "Host resources" card charts process CPU, load average,
  memory, heap, event-loop delay, database size and connections, app pool use, open MCP sessions and pending embeddings over
  24 hours or 14 days, with the current, lowest and highest value. A new `resource-sample` job takes a sample every
  5 minutes (only with `SPOOR_JOBS=on`; it is listed on the Jobs page), and `purge-ephemeral` deletes samples after 14 days.
  The charts are small inline SVG with text alternatives and follow dark mode. New endpoint
  `GET /api/v1/status/usage?range=24h|14d` (IA). Migration 0009 adds the `resource_samples` table and indexes on
  `items.created_at` and `item_revisions.created_at`.

- **Possible duplicates in the review queue.** When a memory or doc is saved although a similar item with the same values
  exists (the MCP `note: similar to` case, or a web save after the "similar item exists" warning), the pair is listed in a new
  review tab, "Possible duplicates". Each card shows both items with handle, title, type and age, and the similarity. Editors
  can keep one and supersede the other ("Keep new", "Keep existing"; memories only) or mark the pair "Not a duplicate", which
  stores who and when. A pair also leaves the tab when either item is archived, superseded or deleted. The pairs count in the
  review counts, the project list's review total and the dashboard. New endpoint
  `POST /api/v1/projects/:slug/review/duplicates/:pair_id/dismiss`; migration 0008 adds the `duplicate_pairs` table.
- **Near-copies can be refused** (`dedupe.refuse_threshold`, project settings, Duplicates). An MCP create whose closest item
  scores at or above it, in the same space and type and with no differing values, is not saved. The reply is a non-error
  `DUPLICATE` that says `Not saved; it is a near-copy of m42 (cos=0.93).` and gives three ways on: update m42,
  `spoor_supersede` it, or repeat with `allow_duplicate=true`. It is audited and logged like the same-text refusal. The
  setting is 0.80 to 1.0 or empty (off), and cannot be lower than a duplicate threshold you set. Web creates still only warn,
  and decisions are not checked.
- **Update notice.** The server checks every 6 hours whether a newer Spoor release exists, by reading
  `deploy/latest-release.json` from GitHub. Instance admins then see "Update available: X.Y.Z" in the sidebar footer and on
  `/admin/status`, linked to the release notes. The session digest prints one line a day, `Spoor X.Y.Z is available; this
  server runs A.B.C. Ask your instance admin to update.`, and `spoor whoami` shows it too. The call sends no version or
  instance data, fails silently and never slows a request. It is the only outbound call the server makes on its own; set
  `SPOOR_UPDATE_CHECK=off` to stop it, or `SPOOR_UPDATE_URL` to read a mirror. New endpoint `GET /api/v1/status/update` (IA),
  a new `update` field on `GET /api/v1/status`, and a `Spoor-Latest-Version` header on the CLI's context and whoami
  responses. The release workflow writes the file once the npm package and the image are both published.
- **Version links.** The version text in the sidebar footer and on the login, invite and device pages links to its release
  on GitHub (the repository while the version is unknown).

### Changed

- **Projects that embed with embeddinggemma refuse near-copies at 0.90 by default.** On the built-in e5 model the refusal stays
  off, because there different facts score as high as reworded duplicates. A value a project saved is kept; set the field
  empty to turn it off.

### Fixed

- **An item has one successor.** Two supersedes of one item at the same time (two agents, or `spoor_supersede` and
  `spoor_decide` with `supersedes`) both succeeded and left two current versions. Now the second one fails with
  409 `revision_conflict`. The error names the existing successor and its revision. In MCP it reads `m42 was already
  superseded by m60 r1: read it and update or supersede m60 instead.`, and nothing of the losing write is saved. This also
  applies to a supersede that is not concurrent. Repeating the same supersede is still fine. Push and ADR import save the
  file without the edge and warn with `supersede_conflict`. Migration 0007 adds a unique index as a backstop. Before that it
  repairs existing data: the earliest successor stays, and later ones are turned into `refines` links. Plain edits with a
  base revision were already safe; a test now covers them.
  An item that was set back to active after its successor was itself superseded can be superseded again: the old link
  to the earlier successor becomes a `refines` link.
- **Shared-space import no longer links project `supersedes` edges into `_shared`.** Re-importing the shared space
  resolved every dangling `shared:` link of the projects, also the `supersedes` and `drafted_from` ones a project import
  had kept dangling on purpose. That could mark a shared item superseded from a project, and with the new one-successor
  index it could fail the whole import with 422. Those two kinds now stay dangling.
- **Review queue counts**: the section counts (for example "Stale 1") are refreshed whenever a section list loads, so they no longer show 0 next to rows that a cleanup run added a moment earlier.

## [0.7.0] - 2026-11-10

### Added

- **Instance status page** (`/admin/status`, instance admins): the deployment's version, uptime, Node and platform; the
  embedding provider and model in use, chunks per model and pending embeddings; record counts (projects, users, items by
  space and lifecycle, revisions, links, tokens, sessions, log rows); PostgreSQL version, database size, connections, app pool
  and per-table sizes; process memory, load and open MCP sessions. Backed by the new `GET /api/v1/status`.

## [0.6.1] - 2026-11-10

### Fixed

- **The server no longer stalls while the built-in model embeds** (ADR-0029). Inference ran on the main thread, and
  onnxruntime's `run` is synchronous, so every batch of 8 chunks froze all requests for its length. During an import this made
  ordinary requests take seconds and new Postgres connections time out, which surfaced as 500 `internal` on pushes and web
  pages and as a failing `/healthz`. The model now runs in a worker thread; vectors are unchanged.
- A request that fails because no database connection could be had is answered `503 busy` with `Retry-After: 5` instead of
  `500 internal`; the CLI retries it.

### Changed

- **Dedupe defaults follow the project's embedding model** (ADR-0028). A project whose active model is `embeddinggemma`
  (Ollama) now defaults to `dedupe.threshold` 0.75 and `dedupe.related_min_cos` 0.50; every other model keeps 0.87 and 0.70.
  With the old shared defaults the "similar to" note rarely appeared on embeddinggemma: on our 40 calibration pairs it
  fired for 12 reworded duplicates at 0.87 and fires for 35 at 0.75, with 1 of 40 different facts flagged. Values a project saved are kept as they are.
- **Bulk embedding with the built-in model is faster.** A batch of 8 chunks is padded to its longest chunk; the chunks of
  one call are now grouped by token count first. On this repository's ADRs and design docs, 16 chunks per call as the
  `embed-pending` job sends them: 7 % faster for long chunks alone, 9 % for short memories alone, 20 % for a mix of both
  (M3 Max, 2 threads). A call of 8 chunks or fewer, which is most single writes, is unchanged.
- The allowed ranges are wider so they fit both cosine scales: `dedupe.threshold` 0.60 to 0.99 (was 0.80 to 0.99),
  `dedupe.related_min_cos` 0.40 to 0.90 (was 0.50 to 0.90).

## [0.6.0] - 2026-11-10

### Added

- `SPOOR_PUSH_CONCURRENCY` (server, default 3, 1 to 64): pushes and imports in flight per project. `--all` for `spoor adr import`
  and `spoor docs import`. `SPOOR_IMPORT_TIMEOUT_MS` (CLI): a fixed per-request timeout for imports.
- **Optional Ollama embeddings** (ADR-0026). Setting `SPOOR_OLLAMA_URL` enables an `ollama` provider that embeds with a
  model on your own Ollama server, `embeddinggemma` (768 dims) by default; `SPOOR_OLLAMA_EMBED_MODEL` and
  `SPOOR_OLLAMA_EMBED_DIMS` change it. On our benchmark it finds reworded and Czech questions clearly better than the
  built-in model (paraphrase MRR 0.78 against 0.48). The built-in model stays the default; a project switches under
  Settings, Embedding and should then lower `dedupe.related_min_cos`, because the cosine scale differs
  (docs/operations.md section 7).

### Changed

- **Imports are resumable and gentle on the server** (ADR-0027). `spoor adr import` sends 10 files / 128 KiB per request in two
  passes (content, then the links between ADRs); `spoor docs import` sends one file per request. Progress is kept in
  `.spoor/import-queue.json` under `.spoor/import.lock`, so running the command again resumes, skips files already imported
  and unchanged, and says how many files remain (`--all` sends everything). Timeouts, 5xx, 429 and `503 busy` are retried with
  backoff and jitter, honouring `Retry-After`, and requests are paced while the server is under pressure. While an import
  runs, the hooks queue their files instead of pushing.
- **Imported items are embedded later.** Imports send `Spoor-Defer-Embedding: 1` (so does any `adr/import` of more than 10
  files, from an older CLI): items are stored and findable by keyword at once, and the `embed-pending` job adds the embeddings.
  That job now takes 16 chunks per batch with the local model (64 with remote providers).
- Repo pushes and imports are limited per project (`SPOOR_PUSH_CONCURRENCY`); a request over the limit gets `503 busy` with
  `Retry-After: 5`. 503 and not 429, because CLI 0.5.1 and older stop on 5xx.
- The sidebar's version line turns into a warning with a "Reload to update" button when the web and server versions differ.
  The server's version is checked again every 5 minutes, so a tab left open through an upgrade notices it.

### Fixed

- **`spoor adr import` / `spoor docs import` no longer overload the server into a 500.** Embedding up to 100 files inside one
  request, requests that kept running after the CLI had timed out, deadlocks and pool waits between overlapping pushes, and a
  batch that failed as a whole are fixed on the server side; the CLI side is in the Changed entries.
- One bad file no longer fails an `adr/import` batch: an unexpected error is that file's `internal` result (or an `edges_failed`
  warning), and deadlocks (`40P01`, `40001`) in push transactions are retried. A push no longer takes a second database
  connection while it holds a transaction.
- `docs import` used the 6 s timeout of a hook push per file; it now scales with the file size. A 429 there waits and retries
  instead of counting as a file error.
- The "It will retry on the next session" message is no longer printed for an import; it says how many files remain and to run
  the command again.
- A reference to the number of an ADR that did not reach the server (its file failed) no longer links whatever other ADR holds
  that number: the server answers `unresolved_*` inside one request, and the CLI holds back the links of such a file until
  the missing ADR is imported. A file refused for its content no longer keeps an import "unfinished" forever.
- A proxy's 502, 504 or 524 waits like a timeout before a batch is sent again, and the import lock is refreshed every minute,
  so a slow request no longer lets a hook or a second import take over.
- A renumber answer lost to a timeout is repaired: sending the file again answers `renumbered` instead of `number_mismatch`, and
  the CLI renames the file.
- A server that cannot read its own version (`0.0.0`) is no longer shown in the sidebar as a real version.
- The web UI no longer fails to load when it is built without the version constant; it shows `Web` without a number.

## [0.5.1] - 2026-10-22

### Added

- The web sidebar ends with the versions, `Web 0.5.1 · Server 0.5.1`: the web build's own version (from its `package.json`,
  set at build time) and the server's (`GET /api/v1/instance`), so a stale browser bundle or a half-finished upgrade shows.

## [0.5.0] - 2026-10-22

### Changed

- **Near-duplicates no longer lose facts** (ADR-0025). The MCP write tools refuse a create (`DUPLICATE`, nothing saved) only
  when an item with the same title and body exists (case and whitespace ignored). A create that is merely similar is saved,
  and the reply adds `note: similar to m53 r1 cos=0.94 [fact] "…" · same claim → spoor_supersede old="m53" new_id="m65" · …`;
  that item is left out of the `related:` line. Before, every create at or above the threshold was refused, so an agent that
  ignored the reply lost the fact (a benchmark refused 3 of 10 genuinely different facts).
- **Different values are never duplicates**: when two similar texts each state a number, identifier, code span or quoted
  string the other lacks (`60` vs `600` requests/min), the web shows no near-duplicate warning, and MCP names the item only
  as `… but the values differ (60 vs 600) · replaces it → spoor_supersede …`.
- **Default `dedupe.threshold` is 0.87** (was 0.92), calibrated on the benchmark pairs with the shipped e5 q8 model:
  reworded duplicates score 0.878 to 0.957, so 0.92 caught 1 of 10. Projects that set a threshold keep it.
- `spoor_remember` and `spoor_decide` tool descriptions say when `DUPLICATE` happens; the request log records `similar` and
  `similar_values_differ` for creates saved next to a similar item.

## [0.4.0] - 2026-10-21

### Added

- **Map page** (ADR-0021): `/projects/:slug/graph` and `/shared/graph`, nav entry "Map" after Library, for every role. Items are
  nodes (shape by space, size by number of links), the seven link kinds are styled edges, a `[[ref]]` to nothing is a hollow node,
  and items outside the filters or in another space appear as dashed ghosts. Filters for spaces, link kinds, lifecycle, superseded
  and "Unlinked only", a text highlight, a legend, focus mode (`?focus=<handle>&depth=1|2`, "Open in map" on the item page), a list
  view, keyboard pan and zoom, and a side card with links, suggested links, "Add relation", "Open item" and "Focus here". All state
  is in the URL. At most 1,500 items, with a notice when the map is cut short. New web dependency `d3-force` 3.0.0 (exact pin),
  loaded only by the map chunk.
- **Graph endpoint** `GET /api/v1/projects/:slug/graph` with `spaces`, `kinds`, `lifecycle`, `include_superseded`, `unlinked`,
  `focus` and `depth`; returns nodes with degrees and a ghost flag, edges (`id, kind, src, dst, dst_ref, editable`) and `meta`
  (`truncated`, `node_cap`, `total_nodes`, `unlinked_count`, `dangling_count`). Same visibility as the per-item edges endpoint.
- **Related items endpoint** `GET /api/v1/projects/:slug/items/:ref/related?limit=1..20` (ADR-0022): unlinked items ranked by the
  best-chunk embedding cosine under the project's active model, over the project's four spaces plus `_shared` on the same model;
  the item itself, linked, archived, superseded, deprecated and expired items are excluded inside the nearest-neighbour search.
  Computed on demand, nothing stored, no LLM; `note: embedding pending…` while the item has no vector.
- **Suggested links** in the item page's Links panel and the map's side card: up to 5 related items with their similarity, a kind
  choice and one-click **Link** for people who can add relations.
- **Dashboard link health**: `links: { unlinked_items, dangling_refs }` in the dashboard response and one line such as
  `12 items without links · 3 dangling references` that opens the map (with "Unlinked only") or the whole map; hidden when both
  are 0.
- **Project setting** `dedupe.related_min_cos` (ADR-0023): the minimum similarity of a suggestion, 0.50 to 0.90, default 0.70,
  "Related items minimum similarity" in the Duplicates section. It is always read at least 0.01 below the duplicate threshold.
- **MCP**: `spoor_decide` and `spoor_doc_write` take `relations` like `spoor_remember` (at most 10); create replies echo
  `note: linked <kind>→<handle>`; after a create or a content-changing update the three write tools add a `related:` line of up
  to 3 similar unlinked items with a ready `spoor_relate` hint; `spoor_get` adds a `see also:` line (up to 3) and a `depth` input
  (0 to 2) that appends a `graph:` block of the neighbourhood, capped at about 400 tokens with `+N more edges`.
- A **Links** section in the agent guide: direction, when to use each kind, and how to act on the hints.
- Migration `0006_edges_project_idx`: an index on `edges(project_id)`.

### Changed

- `spoor_get`'s `links:` line prints a short title after each linked handle (`refines→m12 "Tokens are hashed"`), and `links:`,
  `see also:`, `related:` and `graph:` mark agent-written, unreviewed items with `~` after the handle, as the digest and
  `spoor_search` do.
- Every `relations` argument describes the four kinds: `refines = narrows or details, supports = evidence for, depends_on =
  requires, conflicts_with = contradicts (symmetric)`.
- The server instructions' recording sentence ends "link them to related items (relations, or spoor_relate)".
- The `tools/list` regression ceiling is 4,000 estimated tokens (was 3,500; ADR-0024). A writer's list is now 3,932 (was 3,440);
  the instructions are 317, or 402 with exclusive memory (were 291 and 376).
- Adding or removing a link in the web UI also refreshes the map, the suggestions and the dashboard.
- **Image tags** (ADR-0019, supersedes ADR-0017): `latest` is again the highest release, pushed only by a `v*` release that is
  the highest `vX.Y.Z` tag. The newest green commit on `main` is now `develop` (plus `sha-<short>`). Version tags are unchanged.

## [0.3.0] - 2026-10-21

### Added

- **Agent request log** (ADR-0018): every MCP tool call and every spoor CLI call is recorded with person, token, agent, read or
  write, tool or route, space, memory type, handles, query (200 characters), outcome and duration. Kept 14 days (`purge-ephemeral`).
  Project admins and instance admins read it on the new **Request log** page (`GET /api/v1/projects/:slug/requests`); other
  members get 403. New migration `0005_request_log`.
- Dashboard **Agent activity**: the last agent read and the last write, for every member (`last_requests` in the dashboard
  response).
- Dashboard **Connect** box for every member: the CLI install and `spoor login` commands with this server's URL and version, the
  install guide, token creation, and how to add a teammate or a project. It replaces the admin-only install hint.

## [0.2.0] - 2026-10-20

### Added

- **`latest` image from `main`** (ADR-0017): each push to `main` that passes CI publishes `ghcr.io/spectado/spoor-memory:latest`
  and `:sha-<short>`, once its server version's CLI is on npm. Releases still publish `x.y.z` and `x.y`, and move `latest` only
  when the tag is still `main`'s head.

- **Spoor is the agents' only memory** (ADR-0015): new project setting `memory.exclusive` (default on, editable in the web UI Settings
  page). When on, the MCP server instructions carry a rule that Spoor replaces every other memory store (Claude Code auto-memory,
  other memory MCP servers, memory notes in files) unless the user asks.
- `spoor init` writes a managed Spoor block to `AGENTS.md`, adds an `@AGENTS.md` import to `CLAUDE.md`, and, when exclusive, sets
  `autoMemoryEnabled: false` in an untracked `.claude/settings.local.json` (so `spoor login` turns Claude Code auto-memory off for that user).
- The SessionStart hook asks the user to run `spoor init` when `AGENTS.md` lacks the current block or `CLAUDE.md` does not import it,
  and repeats the rule until then. `install.json` gains `memory_exclusive`; the bearer `GET /p/:slug/api/context` sends
  `Spoor-Memory-Mode: exclusive|shared`.
- **Library space**: a fourth space in every project (and in `_shared`) for guides agents must follow, such as a graphics guide
  or coding conventions. Pages are written only by humans in the web UI, are `active` or `archived` (never stale, expiring,
  pinned or verified) and are read-only for MCP, CLI and tokens (`read_only_space`). Handle `L<n>` (`S:L<n>` for a shared page);
  slugs shaped `l<n>` are reserved. Recorded in [ADR-0014](docs/adr/0014-library-space.md).
- **`library_editor` member flag**: project admins grant the right to edit the library to any non-admin member, a viewer
  included. Admins always hold it. New permission action `library.write`; `ProjectJson.can_edit_library`; `counts.library` on the
  dashboard and project list.
- **Digest Library tier**: tier 0 lists every active library page (`L3 [lib] <title>`, with the matched anchor for own-project
  pages), at most 15 % of the budget; an overflow rolls up into one line. Projects without library pages get the same digest as
  before.
- Library pages link out to any item as a human choice at save time; `conflicts_with` with non-library items is refused, and
  capture or takeover of a library link by a later item is blocked (DB backstop `SPL01`; `SPL02` refuses library revisions via
  `mcp` or `cli`).
- Export and import carry `library/<slug>.md`; import normalises library rows and drops the refused edge kinds.
- **CLI version check**: the bearer `GET /p/:slug/api/context` sends `Spoor-Server-Version`, and when the installed CLI differs,
  the SessionStart digest asks the user to run `npm i -g spoor-memory@<server version>`, then `spoor init`.

### Changed

- `spoor_search` searches the library by default, and `space=library` is accepted; `spoor_get` takes `L<n>`.
- The member PUT body is `{ role?, library_editor? }` (at least one); POST accepts `library_editor`.
- Demoting an admin clears library editing unless the request sets `library_editor`.
- The review queue and cleanup never list library pages.
- The digest reserve now spans three tiers: library, pinned and decisions leave at least 35 % for anchored and relevant items
  (library at most 15 %, pinned 30 %, decisions 25 %).
- A slug read that matches both an own item and a `_shared` library page answers `ambiguous_id`.

### Upgrade notes

- Servers on 0.1.0 reject archives that contain library pages (`invalid_archive`); the export format stays `spoor-export/1`.
- Migration 0004 renames existing slugs shaped `l<n>` to `x-l<n>`. Body links written `[[l<n>]]` must be re-saved as
  `[[x-l<n>]]`; the migration reports their count in a NOTICE, which the server now writes to its startup log
  (`migration notice: library_guards: …`). See [docs/operations.md](docs/operations.md).

## [0.1.0] - 2026-10-20

First release. Scope is BRIEF.md (MVP) with its 2026-10-19 amendments; evidence per Definition-of-done item is in
[docs/design/dod-status.md](docs/design/dod-status.md).

### Added

- **Memory model**: three spaces per project (memories, decisions as numbered ADRs, docs), Markdown with YAML frontmatter,
  append-only revisions, `[[wikilinks]]`, typed edges, supersede chains, backlinks, observations with a hard expiry.
- **Shared space**: an org-wide space readable by every project token and written only by humans (instance admins and shared
  editors).
- **Search**: Postgres full text plus pgvector cosine fused by reciprocal rank fusion, chunking (about 400 tokens), a near-duplicate
  check on write (per-project threshold, default 0.92), local multilingual-e5-small (q8, in the image) with optional OpenAI and
  Voyage providers, and a re-embed job with atomic cut-over when the model changes.
- **MCP endpoint** `/p/<slug>/mcp` (Streamable HTTP, bearer tokens) with nine tools: `spoor_context`, `spoor_search`, `spoor_get`,
  `spoor_remember`, `spoor_decide`, `spoor_doc_write`, `spoor_supersede`, `spoor_relate`, `spoor_verify`; a budgeted five-tier digest
  (default 1,500 tokens); optimistic concurrency on every update; role-aware tool lists.
- **Auth**: local email and password, cookie sessions, invite links and reset invites (no email), instance admin, project roles
  admin, editor, viewer, `shared_editor`; per-user and service tokens (hashed, shown once); RFC 8628 style device login with
  90-day device tokens; `SPOOR_TRUST_PROXY` for the approval page's requester address.
- **`spoor` CLI** (`spoor-memory` package): `login`, `init`, `whoami`, `status`, `context`, `adr import|push|draft`, `docs import|push`,
  and three Claude Code hooks (SessionStart digest, PostToolUse push, Stop nag), client-side ADR drafting, repo mirror (push only).
- **Self-cleanup**: stale after 30 days unverified and unused, archived 90 days later (if not used meanwhile), observations expire,
  only humans hard-delete; a scheduler with database leases (cleanup, embed-pending, reembed, purge-ephemeral).
- **Web UI**: project list, dashboard with digest preview, space lists with filters, search, rendered Markdown, CodeMirror editor with
  live preview and a conflict dialog, revision history with diff, review queue (bulk actions), audit log, tokens, members, invites,
  settings, jobs, device approval page; English, responsive, light and dark.
- **Export and import** of a project or the shared space as a zip (manifest, Markdown files, revisions, audit log), lossless, with
  zip hardening; a folder of Markdown files can be imported too.
- **Deployment**: one multi-arch image plus `pgvector/pgvector:0.8.7-pg17`, `docker-compose.yml`, optional `caddy` profile for
  automatic HTTPS, configuration by environment (with `_FILE` variants for secrets), health endpoint `/healthz`.
- **Tests and CI**: Vitest unit and integration tests against a real pgvector Postgres, an end-to-end walk of the CLI against the
  real server, Playwright browser tests; GitHub Actions `ci.yml` runs lint, typecheck, unit, server integration, server e2e,
  Playwright e2e, the CLI package smoke test and the multi-arch image build.
- **Release** (ADR 0013): the `spoor-memory` npm package is one esbuild bundle (`@spoor/shared` compiled in, version from
  `package.json`, only `dist/`, README and LICENSE shipped); `release.yml` on `v*` tags checks that tag, server and CLI versions
  match, runs the whole CI, publishes the npm package with provenance and then pushes the multi-arch image to GHCR.
- **Documentation**: README, operations, user and agent guides, ARCHITECTURE, GLOSSARY, thirteen ADRs and the design set under
  `docs/design/`.

### Fixed
- Export size cap lowered from 500 MB to 200 MB and derived from the import cumulative cap, so every export can be re-imported (deviations G12).

- The CLI in a package directory below the git top level (its own `.claude/`) now reports changed files and session anchors
  relative to its root and writes root-prefixed `.gitignore` lines at the top level (deviations.md H11).
- Phase 5 review ([docs/design/review-log-phase5.md](docs/design/review-log-phase5.md)): the CLI no longer trusts server answers
  with file paths, ids or renumbers (import, push, renumber, write-back), renders the `spoor init` blocks itself instead of
  copying install.json, prints and opens only its own `/device` URL and strips terminal control characters; the default
  `SPOOR_IMAGE` is the valid local tag `spoor-memory:local` (Docker refused the old placeholder); a CI job runs the compose
  stack; bold-bullet ADR headers (`- **Status:** …`, `- **Date:** …`) are read on import and push; the token estimator is
  calibrated to Claude's tokenizer (Latin 1/2.2), so a 1,500-token digest really is about 1,500 tokens; the CLI's own
  automatic pushes no longer suppress the Stop nag, read-only logins get no nag; `spoor_remember` defaults `type` to `fact`;
  the review queue lists undrafted decisions; the import panel accepts a Markdown-folder zip into a project with items.

### Known limitations

- The npm package `spoor-memory` is not published before the first `v*` tag: a source-built server (version `0.0.0`) tells users
  to install the CLI from the checkout, and its SessionStart hook has no `npx` fallback (docs/operations.md §10).
- Voyage embeddings are verified against a fake only (G15). The Cursor, Codex and Gemini CLI snippets in the install doc are checked
  against the vendors' docs but not run against those clients; Claude Code was verified with a real `claude -p` run
  ([docs/design/harness-verification.md](docs/design/harness-verification.md)).
- Out of scope by design: SSO, email, graph visualisation (added in 0.4.0), server-side LLM calls, rate limiting, agent writes to the shared space,
  pulling ADRs or docs back into the repository.
