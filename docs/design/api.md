# REST API

Status: design, 2026-10-19. Authority: [auth-and-security.md](auth-and-security.md) (surfaces, roles, CSRF),
[data-model.md](data-model.md) (shapes), [mcp.md](mcp.md) (error codes, write semantics),
[search-and-digest.md](search-and-digest.md) (search, digest), [cleanup-and-jobs.md](cleanup-and-jobs.md)
(review queue). This file adds no behaviour of its own except where marked **new** (listed in
[deviations.md](deviations.md) I23 to I28 and §F; review outcomes in [review-log.md](review-log.md)).

Implementation: Hono routes in `packages/server/src/modules/<name>/routes.ts`, request and response schemas as zod in
`packages/shared/src/api/` (the SPA and the CLI import the same schemas).

## 0. Conventions

### 0.1 Surfaces

| prefix | auth | consumer |
|---|---|---|
| `/api/v1/*` | session cookie; origin check on unsafe methods; a request with an `Authorization` header gets 400 `invalid_input` | SPA |
| `/p/:slug/api/*` | bearer token only; cookies ignored | `spoor` CLI and hooks |
| `/p/:slug/device/*` | public | `spoor login` |
| `/p/:slug/mcp` | bearer token | agents ([mcp.md](mcp.md)) |
| `/p/:slug/install.md`, `/p/:slug/install.json`, `/healthz` | public | humans, `spoor init`, probes |

No CORS headers anywhere. JSON bodies need `Content-Type: application/json` (exception: import upload is
`multipart/form-data`). JSON bodies are capped at 1 MB (413 `payload_too_large`), uploads at 50 MB.
Unknown fields in a request body are rejected (`invalid_input`).
The `Content-Type: application/json` rule of [auth-and-security.md](auth-and-security.md) §4 applies to unsafe requests that carry a
body; bodyless unsafe requests (logout, the item actions of §5.3, `DELETE`) are protected by the origin check alone (I28).

### 0.2 Roles in this file

`public` · `any` (logged-in user) · `V` / `E` / `PA` (project viewer / editor / project admin, an instance admin
counts as `PA` everywhere) · `IA` instance admin · `SE` the `shared_editor` right ·
`UT` user token, `ST` service token (effective role from [mcp.md](mcp.md) §2).
"Member" means any project role. Space writes on the shared project (`_shared`) need `IA` or `SE`
instead of `E`/`PA`; reads need `any`.

### 0.3 Addressing

- Projects are addressed by slug. **The shared space is the project with slug `_shared`**, so every
  `/api/v1/projects/:slug/...` route below also serves it (with the permission swap above). It is not
  in `GET /api/v1/projects`; the SPA links it separately.
- `:ref` (item) accepts a handle (`m42`, `d7`, `ADR-0007`), an item uuid or a slug
  ([data-model.md](data-model.md) §0). The `S:` prefix is not needed here (the project in the path
  already says which space), but is accepted in `to` fields that may point across projects.
  Ambiguous slug: 409 `ambiguous_id` with `details.handles`. Resolution is scoped to the path's project
  (plus `_shared` in `to` fields only); a uuid of another project is 404 `not_found`.
- `:space` is `memories | decisions | docs`.

### 0.4 Errors

One flat shape for every non-2xx JSON response, the same one the auth doc already uses
(`{"error":"invalid_token","hint":"…"}`) and RFC 8628 requires for the device token endpoint:

```json
{ "error": "revision_conflict",
  "message": "Item m42 is at revision 7, request was based on 5.",
  "hint": "Re-read the item and re-apply your change.",
  "details": { "current_revision": 7 },
  "request_id": "01J…" }
```
`error` (stable code, machine) and `request_id` always; `message` (English, human), `hint` and `details` when
useful. No tokens, SQL, stack traces or other users' emails. Validation failures: 400 `invalid_input` with
`details.issues = [{ "path": "tags.0", "message": "…" }]`.

| status | codes |
|---|---|
| 400 | `invalid_input`, `invalid_grant`, `authorization_pending`, `slow_down`, `access_denied`, `expired_token` (device), `unsupported_grant_type`, `blocked_destination` (0.10: an embedding provider URL to a link-local or metadata address, §14), `plain_http_secret` (0.10: a provider key over plain http to a public host without `allow_plain_http`, §14), `secret_detected` (0.11.2: an item write that looks like it holds a credential, auth-and-security.md §19), `challenge_expired` (2FA: the state between two steps is missing, expired or used up, §1.1) |
| 401 | `unauthenticated` (cookie routes), `invalid_credentials`, `invalid_token` (bearer routes), `invalid_second_factor`, `invalid_passkey` (§1.1) |
| 403 | `forbidden`, `forbidden_role`, `forbidden_origin`, `read_only_space`, `token_project_mismatch`, `confirmation_failed` (0.8: a restore confirmation with a wrong password, phrase or typed slug, or a used-up prepare token, §13), `live_disabled` (0.9: a live event for a project whose `live.enabled` is off, §7.4), `two_factor_setup_required` (the 2FA policy covers the user, who has none), `reauth_required` (a change of 2FA without a recent re-authentication; §1.1) |
| 404 | `not_found`, `user_not_found`, `not_configured` (0.9: one-click update without an updater, §10.4) |
| 409 | `revision_conflict`, `revision_required` (a 400), `slug_taken`, `ambiguous_id`, `pushed_over_spoor_edit`, `already_drafted`, `source_path_taken`, `last_admin`, `promote_required`, `edge_not_editable`, `project_not_empty`, `id_collision`, `already_exists`, `mirrored_item` (MCP only), `backup_too_new`, `other_instances`, `backups_unavailable` (0.8, §13), `stale_version`, `update_running`, `updater_refused` (0.9: one-click update, §10.4), `env_locked`, `model_in_use`, `default_model`, `reserved_id`, `secrets_key_missing`, `secret_rebind_required`, `tag_has_data`, `builtin` (0.10: embedding configuration, §14), `link_limit`, `link_state` (0.11: project links, §4.5), `last_factor`, `two_factor_off`, `totp_unavailable`, `passkeys_unavailable`, `passkey_limit` (2FA, §1.1) |
| 413 | `payload_too_large`, `zip_limits`, `too_large` (an item body over 200,000 characters after normalisation, `details.limit`; REST and MCP) |
| 422 | `invalid_archive`, `test_failed` (0.10: the test embed of a new embedding model, `details: {kind, message, dims?}`, §14) |
| 429 | `rate_limited` (0.9: more than 600 live events from one token within a minute, §7.4; 0.10: the embedding test, probe and pull limiter, with `Retry-After`, §14), `second_factor_locked` (too many wrong codes of this user, with `Retry-After` and `details.retry_after_s`, §1.1) |
| 503 | `busy` (no database connection could be had: the request did nothing and carries `Retry-After: 5`; password hash queue; an import or export already running; the push limit: too many of `push`, `adr/push`, `docs/push` and `adr/import` are in flight, with `Retry-After: 5`, §7.2), `too_many_pending` (device codes), `starting` (before the server is ready), `maintenance` (0.8: a full restore is running; every route except `/healthz` and `GET /api/v1/backups/restore-status`, with `Retry-After: 5`, §13. 0.9: also while a one-click update runs, then with `GET /api/v1/status/update/run` let through instead, §10.4), `schema_newer` (0.9: the database was migrated by a newer Spoor than this image; every `/api/*` and `/p/*` route, §11.2) |
| 500 | `internal` |
| 501 | `not_implemented` (0.10: the embedding admin routes on a server without the database registry, and the Ollama probe, pull and accept-digest routes without the Ollama manager, §14) |
| 502 | `updater_unreachable` (0.9: the updater service did not answer, §10.4) |

MCP codes (`wrong_space`, `mirrored_item`, `not_found`, …) keep their meaning on REST; `wrong_space` is 400,
`mirrored_item` is not raised on REST (web edits of mirrored items are allowed and return a warning, §5.2).
`revision_required` is a 400.

Library pages (ADR-0014) use existing codes only: `read_only_space` (403) for any bearer write touching a library page and for a
web user with `item.write` but not `library.write`; `forbidden` (403) for a web user with neither right, for a viewer holding
only the library flag acting on a non-library item, and for a library editor who is not PA or IA hard-deleting; `wrong_space`
(400) for an authorised human who pins, verifies or supersedes a library page, restores it with `promote_to_fact`, or draws a
refused edge (`conflicts_with` with a non-library item, `supersedes` or `drafted_from` into a library page); `invalid_input` for
`pinned: true` on a library page. A slug read naming both an own item and a `_shared` library page is 409 `ambiguous_id`. The DB
backstops map `SPL01` to `wrong_space` and `SPL02` to `read_only_space`.

Skills (ADR-0044, 0.9) are the fifth space, `:space = skills`, handle `K<n>`. Every library rule above applies to a skill with the
same codes and the same right (`library.write`; `can_edit_library` in the project JSON gates both), and library and skills count as
one side of the edge rule. A skill's `name`, `description` and, in `_shared`, `required` travel in `extra` on create and PATCH
([data-model.md](data-model.md) §5; a PATCH `extra` replaces the whole set). Their own errors: 400 `invalid_input` with issue path
`extra.name`, `extra.description` or `extra.required` (a missing or malformed key; `required: true` on a project's own skill),
and 409 `already_exists` with `details.name`, `handle` and `revision` when another skill of the project that is not archived
carries the name (on create, rename and restore). Renaming a live `_shared` skill rewrites the name in every project's
`skills.optional` in the same transaction.

### 0.5 Pagination and lists

Cursor pagination on every unbounded list: `?limit=` (default 50, max 200) and `?cursor=` (opaque). Response:
```json
{ "items": [ … ], "next_cursor": "eyJ…" | null }
```
Bounded lists (projects visible to the user, project members, tokens of one project, review counts, search)
return `{ "items": [ … ] }` or their own shape and say so. Sort orders are stable and tie-break on id, so
cursors never skip or repeat. Timestamps are ISO 8601 UTC strings. A cursor that decodes but whose parts do not
have the expected types (timestamp, uuid, integer) is 400 `invalid_input`, never a database error
(`decodeTypedCursor` in `lib/pagination.ts`, used by every list).

### 0.6 Shared JSON shapes

`ItemSummary` (lists, search, review):
```json
{ "id": "uuid", "handle": "m42", "project": "acme", "space": "memories", "number": 42, "adr_number": null,
  "slug": "session-store", "title": "…", "type": "fact", "status": "active", "lifecycle": "active",
  "confidence": "medium", "tags": ["auth"], "anchors": ["src/auth/"], "pinned": false, "revision": 3,
  "provenance": "agent", "decided_on": null, "source_path": null, "push_conflict_at": null,
  "last_verified_at": "…", "last_used_at": null,
  "expires_at": null, "stale_since": null, "archived_at": null, "archive_reason": null,
  "created_at": "…", "updated_at": "…", "updated_by": "ann@example.com", "client_name": "claude-code/2.1.303" }
```
`updated_by` (and `Item.created_by.label`) are the stored labels (`updated_by_label`), so they survive user
deletion and import; imported rows read `imported: ann@example.com`.
`handle` of a shared item has the `S:` prefix when it is seen from a regular project (search with shared
results, an edge or conflict end); responses about `_shared` itself (its lists, review queue, item pages) use
plain handles, so a handle always resolves in the project of the URL. `type` and `confidence` are `null` outside memories,
`adr_number` and `decided_on` only on decisions.

`Item` = `ItemSummary` + `body`, `extra` (the unknown-frontmatter object), `created_by`
(`{id|null, label}`), `superseded_by` (handle or null).

`Actor` in history and audit: `{ "user_id": "uuid|null", "label": "ann@example.com | service:ci | system", "via": "web|mcp|cli|import|system", "client_name": "…|null" }`.

## 1. Auth

| method | path | auth | request | response |
|---|---|---|---|---|
| POST | `/api/v1/auth/login` | public (origin-checked) | `{email, password}` | 200 `{user}` and `Set-Cookie`. For a user with 2FA: 200 `{mfa_required: true, methods, expires_at}` with the challenge cookie and **no** session; the second step follows (§1.1). 401 `invalid_credentials` (unknown email, wrong password and disabled user look the same), 503 `busy` |
| POST | `/api/v1/auth/logout` | any | none | 204, session row deleted, cookie cleared |
| GET | `/api/v1/me` | any | | 200 `{user:{id,email,name,is_admin,shared_editor}, memberships:[{project:{id,slug,name}, role}], two_factor:{enabled, setup_required}}`. `setup_required`: the 2FA policy covers the user, who has none, so only the setup routes answer (§1.1). 401 `unauthenticated` is how the SPA detects a missing session |
| PATCH | `/api/v1/me` | any | `{name}` | 200 `{user}` |
| POST | `/api/v1/me/password` | any | `{current_password, new_password}` | 204. Deletes every other session of the user, and their open logins; the count of wrong second-factor codes and its lock stay. 401 `invalid_credentials` |
| GET | `/api/v1/instance` | public | | 200 `{version, public_url, providers:[{name,tag,dims,remote}], default_provider, passkeys}` for the login page footer. `passkeys`: passkeys work under this `SPOOR_PUBLIC_URL`, so the login page may offer them. 0.10: `providers` lists only the built-in and env-configured providers, one entry per provider default model, so the ids, labels and models an admin adds (§14) are never shown to anonymous callers; `default_provider` is the provider of the resolved instance default. The project settings picker uses `GET /api/v1/embedding/models/enabled` instead |

Password rules: 12–256 characters after NFKC, no composition rules.
Unauthenticated calls to any other `/api/v1` route return 401 `unauthenticated`; routes the user may not use
return 403 `forbidden` (never 404, except for projects the user cannot see, which return 404 `not_found`, so a
non-member learns nothing about the project; the slug itself is not secret, [auth-and-security.md](auth-and-security.md) §1).
Responses under `/auth`, `/me`, `/users`, `/invites` and `/two-factor` carry `Cache-Control: no-store`, errors included.

### 1.1 Two-factor login and passkeys

Design: [two-factor.md](two-factor.md); schemas and types: `packages/shared/src/api/two-factor.ts` (names in brackets). A second
step and every passkey answer belong to the challenge cookie (`__Host-spoor_challenge`, over plain http `spoor_challenge`,
5 minutes) that the call before it set. Routes marked "re-auth" need a re-authentication of this session in the last
10 minutes, else 403 `reauth_required`. Paths are under `/api/v1`. `POST` routes with request "none" refuse a body that says
anything.

| method | path | auth | request | response |
|---|---|---|---|---|
| POST | `/auth/login/totp` | challenge cookie | `{code}`, 6 digits, spaces allowed | 200 `{user}` and the session cookie. 400 `challenge_expired` (5 minutes, 5 attempts, a changed password or a disabled user), 401 `invalid_second_factor` (wrong, or used before), 429 `second_factor_locked`, 409 `totp_unavailable` |
| POST | `/auth/login/recovery` | challenge cookie | `{code}`; dashes, spaces and case do not matter | 200 `{user, recovery_codes_left}` and the session cookie. Errors as above, without `totp_unavailable` |
| POST | `/auth/login/passkey/options` | challenge cookie | none | 200 `{options}` for the browser. 400 `challenge_expired`, 409 `passkeys_unavailable` (also: the user has no passkey for this host) |
| POST | `/auth/login/passkey` | challenge cookie | `{response}`, at most one answer per options call | 200 `{user}` and the session cookie. 400 `challenge_expired`, 401 `invalid_second_factor` |
| POST | `/auth/passkey/options` | public (origin-checked) | none | 200 `{options}` and the challenge cookie; names no account. 409 `passkeys_unavailable` |
| POST | `/auth/passkey` | challenge cookie | `{response}` | Login without a password: 200 `{user}` and the session cookie. 400 `challenge_expired`, 401 `invalid_passkey` without a reason. Both public passkey routes cap the body at 64 KB |
| GET | `/me/two-factor` | any | | 200 `{enabled, required, reauth_until, totp:{available, state: off\|on\|unreadable, confirmed_at}, passkeys:{available, items:[{id, name, created_at, last_used_at, backed_up, usable}]}, recovery_codes:{left, total}}` (`TwoFactorStatusJson`) |
| POST | `/me/two-factor/reauth/passkey/options` | any | none | 200 `{options}` and the challenge cookie. 409 `passkeys_unavailable` |
| POST | `/me/two-factor/reauth` | any | `{password, second_factor?}`; `second_factor` is `{method: totp\|recovery_code, code}` or `{method: passkey, response}` | 200 `{reauth_until}`. 400 `invalid_input` on `second_factor` when it is missing with 2FA on or sent with 2FA off, 400 `challenge_expired`, 401 `invalid_credentials` (the password, checked first), 401 `invalid_second_factor`, 409 `totp_unavailable`, 429 `second_factor_locked` |
| POST | `/me/two-factor/totp/setup` | re-auth | none | 200 `{secret, otpauth_uri, expires_at}`: a pending secret for 10 minutes, shown only here. An app already set up keeps working. 409 `secrets_key_missing` |
| POST | `/me/two-factor/totp/confirm` | re-auth | `{code}` | 200 `{two_factor, recovery_codes}`; `recovery_codes` holds the 10 new codes when this is the first factor, else null. 401 `invalid_second_factor`, 400 `challenge_expired` (no setup, or too old) |
| DELETE | `/me/two-factor/totp` | re-auth | | 200 `{two_factor}`. 409 `last_factor`, 404 `not_found` |
| POST | `/me/two-factor/passkeys/options` | re-auth | none | 200 `{options}` and the challenge cookie. 409 `passkeys_unavailable`, `passkey_limit` (20) |
| POST | `/me/two-factor/passkeys` | re-auth | `{name, response}` | 201 `{two_factor, recovery_codes, passkey}`. 400 `challenge_expired`, 400 `invalid_input` on `response` (not verified), 409 `already_exists`, `passkey_limit` |
| DELETE | `/me/two-factor/passkeys/:id` | re-auth | | 200 `{two_factor}`. 409 `last_factor`, 404 `not_found` |
| POST | `/me/two-factor/recovery-codes` | re-auth | none | 200 `{two_factor, recovery_codes}`; the old codes stop working. 409 `two_factor_off` |
| GET | `/two-factor/policy` | IA | | 200 `{policy}`: `off`, `admins` or `all` |
| PUT | `/two-factor/policy` | IA | `{policy}` | 200 `{policy}`. 409 `two_factor_off`: anything but `off` needs 2FA on the admin's own account. 403 `reauth_required`: a lower policy (`all` → `admins` → `off`) needs a re-authentication of this session in the last 10 minutes (§1.1) |
| DELETE | `/users/:id/two-factor` | IA, re-auth | | 200 the user as in §2.2. Removes every factor, the recovery codes, open logins and all sessions of that user; tokens stay. Nothing happens when 2FA was off. 403 `forbidden` for the own account, 404 `not_found` |

Every change of the own 2FA deletes the user's other sessions. While the policy covers a user without 2FA, every cookie route
answers 403 `two_factor_setup_required` except `GET /me`, `POST /auth/logout`, `/me/two-factor` and below, `/auth/login` and
`/auth/passkey` and below, `/invites/preview`, `/invites/accept` and `GET /instance`. Bearer routes and MCP are not affected.

## 2. Invites and users

### 2.1 Invites

| method | path | auth / role | request | response |
|---|---|---|---|---|
| POST | `/api/v1/invites/preview` | public (origin-checked) | `{token}` | 200 `{email|null, is_admin, shared_editor, reset:boolean, grants:[{project:{slug,name}, role}], expires_at}`. 404 `not_found` for unknown, used, revoked or expired. The token is in the body, never in the URL |
| POST | `/api/v1/invites/accept` | public (origin-checked) | `{token, name, email?, password}` | 201 `{user, login_required}` and `Set-Cookie` (logs the user in). `login_required: true` means no session was created: a reset of a user with 2FA, or of a disabled one; log in next. `email` is required unless the invite is locked to one; a locked invite ignores a different one with 400. A **reset** invite (`reset_user_id` set) sets the new password of exactly that user, deletes all their sessions, open logins and a lock of their second-factor codes and, if `reset_revoke_tokens`, revokes their tokens; `name`/`email` are ignored. Any other invite whose email (locked or supplied) belongs to an existing user: 409 `already_exists`, nothing written, invite still unused. 404 `not_found` when the single-use gate fails, including an invite its creator no longer backs (deleted, disabled, demoted, or no longer admin of a granted project; [auth-and-security.md](auth-and-security.md) §5); `preview` answers the same 404 |
| GET | `/api/v1/invites` | IA (all); creator (own); PA (invites with **non-empty** grants, all on projects they administer, and not `is_admin`, `shared_editor` or reset) | `?status=open|used|expired|revoked&cursor&limit` | 200 list of `{id, email, is_admin, shared_editor, reset:boolean, reset_user_id, grants:[{project:{slug,name}, role}], status:"open"|"used"|"expired"|"revoked", created_by:uuid|null, created_at, expires_at, used_at, used_by:uuid|null, revoked_at}`, newest first (cursor on `created_at, id`); grants on deleted projects are left out |
| POST | `/api/v1/invites` | IA; PA with a **non-empty** `grants` list, all on own projects | `{email?, grants:[{project:"slug", role}], is_admin?, shared_editor?, reset_user_id?, reset_revoke_tokens?, expires_in_hours?}` | 201 `{invite (as in GET), token:"spi_…", link:"<PUBLIC_URL>/invite#spi_…"}`. Grants must name existing regular projects, each at most once (400 `invalid_input`). The token appears **only here**. `expires_in_hours` 1–720, default 168. `is_admin`, `shared_editor`, `reset_user_id` need IA (403 `forbidden` otherwise); a PA request with `grants:[]` is 400 `invalid_input`. `reset_user_id` locks the invite to that user's email, requires `grants:[]` and no instance flags; `reset_revoke_tokens` defaults to true |
| DELETE | `/api/v1/invites/:id` | creator, IA, or PA under the same rule as GET | | 204 (sets `revoked_at`); revoking twice is a no-op 204 |

### 2.2 Users (IA)

| method | path | request | response |
|---|---|---|---|
| GET | `/api/v1/users` | `?q=` (email or name prefix), cursor, limit | list of `{id, email, name, is_admin, shared_editor, disabled_at, created_at, memberships:[{project, role}], two_factor}`; `two_factor` says whether 2FA is on, never which factors |
| GET | `/api/v1/users/:id` | | one user as above |
| PATCH | `/api/v1/users/:id` | `{name?, is_admin?, shared_editor?, disabled?: boolean}` | 200 user. Disabling deletes the user's sessions and open logins. 409 `last_admin` when it would remove the last instance admin |
| DELETE | `/api/v1/users/:id` | `?confirm=<email>` | 204. Tokens and sessions cascade; authored items keep their history through `actor_label`. 409 `last_admin` as above |

Users are created only through invites. `DELETE /api/v1/users/:id/two-factor` is in §1.1.

## 3. Device flow

CLI side, public, slug-scoped (details and rules in [auth-and-security.md](auth-and-security.md) §6):

| method | path | request | response |
|---|---|---|---|
| POST | `/p/:slug/device/code` | `{client_name}` (≤ 64 chars; longer is truncated, control characters stripped) | 200 `{device_code, user_code, verification_uri, expires_in:600, interval:5}` (no `verification_uri_complete`, by design). 404 unknown slug (and for `_shared`); 503 `too_many_pending` only when the instance-wide cap is reached and nothing pending can be evicted |
| POST | `/p/:slug/device/token` | `{grant_type:"urn:ietf:params:oauth:grant-type:device_code", device_code}` | 200 `{access_token:"spr_…", token_type:"Bearer", project, role, token_name}` once. Otherwise 400 with `error` = `authorization_pending` · `slow_down` (only while pending; `details.interval` = the new interval) · `access_denied` (also when the approver lost access to the project before the poll) · `expired_token` · `invalid_grant` (unknown, consumed, or a code of another project) · `unsupported_grant_type`. `Cache-Control: no-store`; unknown slug 404 |

The public endpoints take JSON bodies of at most 16 KB. `requester_ip` is the TCP peer address, or with `SPOOR_TRUST_PROXY` and a trusted peer the right-most `X-Forwarded-For` hop that is not a trusted proxy (deployment.md §5; default off, then behind a reverse proxy it is the proxy's address, deviations.md P3-1).

Browser side (cookie, origin-checked):

| method | path | role | request | response |
|---|---|---|---|---|
| GET | `/api/v1/device/lookup?code=WDJB-MJHT` | member of the code's project, IA | | 200 `{project:{slug,name}, client_name, requester_ip, requested_at, age_s, your_role}`. 404 `not_found` for a wrong or expired code **and** for a code of a project the user is not a member of; after 5 misses in 10 minutes per user, 403 `forbidden` with `hint` for 10 minutes |
| POST | `/api/v1/device/approve` | member of the code's project, IA | `{code, read_only?: boolean}` | 200 `{status:"approved", role_cap}`. `read_only` caps the minted token at `viewer` (`role_cap:"viewer"`); without it `role_cap` is `null` and the token inherits the approver's live role. The minted token has `origin:"device"` and expires after 90 days. 404 as for lookup (also for a code decided meanwhile). Audited as `device.approve` |
| POST | `/api/v1/device/deny` | member of the code's project, IA | `{code}` | 200 `{status:"denied"}`; 404 as for lookup. Audited as `device.deny` |

Only pending, unexpired codes can be looked up, approved or denied. Every 404 of these three routes (bad format, unknown, expired, decided, or not a member) counts as a miss for the lock, and the lock covers all three; the fifth miss already answers 403.

## 4. Projects, memberships, tokens

### 4.1 Projects

| method | path | role | request | response |
|---|---|---|---|---|
| GET | `/api/v1/projects` | any | | 200 `{items:[{slug,name,description,role,counts:{memories,decisions,docs,library,skills}, review_total, embedding}]}`. Members only; IA sees all. Not paginated. `embedding` (0.10, `ProjectListEmbeddingJson`): `{model, label, provider_label, target, target_label, remaining: null, target_pending, target_total, pending, parked, error, pinned}`; `pinned` is true when the settings name a model (`settings.embedding.model`), for the admin projects list; `pending` counts the chunks of the active and target models without a vector that are not parked (due or backing off), `parked` the parked ones, `target_pending` of `target_total` the target's chunks (re-embed progress); `error` is true when the active or target model failed last (`consecutive_failures > 0`) or cannot embed right now (its state is not `ok`, or this instance does not configure it). Two grouped chunk queries for all projects plus one for the projects with a target. `counts` are items that are not archived; `review_total` is the sum of the review sections of [cleanup-and-jobs.md](cleanup-and-jobs.md) §6 (stale, archived in the last 30 days, observations expiring within 48 h, open conflicts, open possible duplicates, push conflicts); library pages are never counted in it |
| POST | `/api/v1/projects` | IA | `{slug, name, description?, settings?}` | 201 project. 409 `slug_taken`. Slug rules in [data-model.md](data-model.md) §6. `settings` is a partial object as in PATCH; without `embedding.provider` the instance default provider is stored. Audited as the instance-level `project.create`. The creator gets no membership (an IA is project admin everywhere) |
| GET | `/api/v1/projects/:slug` | member; any for `_shared` | | 200 `{id, slug, name, description, kind, settings, role, can_edit_library, embedding:{model, target, remaining, target_pending, target_total, label, pinned, pending, parked, provider_state, last_error}, created_at}`. 0.10: `label` is the active model's label, `pinned` whether the settings name a model (`settings.embedding.model`) rather than follow the provider default, `pending` and `parked` as in the list, `provider_state` the active model's state (`ok`, `pulling`, `secret_unavailable`, `provider_disabled`, `model_changed`, `error`), `last_error` the newest error of the active or target model that is newer than its last success, or null: `{kind, message, at}` for an IA, `{kind, at}` for everyone else (the web shows a fixed text per kind). `POST` and `PATCH` answer the same shape. `can_edit_library` is the server's answer to `can('library.write')` (IA, PA, a member with the flag; on `_shared` IA and SE); the SPA gates every library control on it and never recomputes it. `settings` has every default filled in. `role` is the effective role (`admin` for IA); on `_shared` it is `admin` for IA, `editor` for SE and `viewer` for everyone else, for the SPA's role gates. `remaining` is the count of items without target chunks while a re-embed runs; since 0.10 the progress is counted in chunks: `target_pending` (target chunks without a vector that are not parked) of `target_total` (all target chunks), both 0 without a target (embedding-providers.md §3.8) |
| PATCH | `/api/v1/projects/:slug` | PA, IA (`_shared`: IA) | `{name?, description?, settings?}` | 200 project. `settings` is a partial object deep-merged and validated ([data-model.md](data-model.md) §2.1); issues are reported under `settings.…`. Changing `embedding.provider` sets `embedding_target` (response `embedding.target`) and nudges the `reembed` job; choosing the active model's provider again clears it; a provider not enabled on the instance is 400. `dedupe.related_min_cos` (0.40–0.90) is accepted even at or above `dedupe.threshold`; reads clamp it below the threshold (§5.7). `dedupe.refuse_threshold` is 0.80–1.0 or `null` (off); when the stored settings hold both it and `dedupe.threshold`, it must not be lower (400 `invalid_input`, issue `settings.dedupe.refuse_threshold`); reads raise it to the threshold. The slug is immutable (sending it is 400). Audited as `project.update` (`data.fields`) and `project.settings` (`data.changed`, the patch) |
| GET | `/api/v1/projects/:slug/skills` | member; any for `_shared` | | 200 `SkillsResponse` (`@spoor/shared`): `{skills:[{item:ItemSummary, name, description, origin:"project"\|"shared", required, enabled, active, hidden_by}], optional:[name], can_configure}`. Every live skill the project can see: its own first, then those of `_shared`, each by name. `required` and `enabled` (the name is in `settings.skills.optional`) apply to shared skills; `active` is what the project's agents are given (own skills always; a shared one when required or enabled and not hidden); `hidden_by` is the handle of the own skill of the same name that replaces a shared one. `optional` is the stored list, inert names included. `can_configure` is the caller's right to change it (PA, IA; false on `_shared`). On `_shared`: its own skills with their `required` flag. The opt-in itself is `PATCH /api/v1/projects/:slug` with `settings.skills.optional` (the whole list, stored sorted without repeats; 400 `invalid_input` on `_shared`) |
| DELETE | `/api/v1/projects/:slug` | IA | `?confirm=<slug>` | 204. The shared project cannot be deleted (403 `forbidden`). One purge transaction: everything of the project cascades and its audit rows are removed with it; an instance-level `project.delete` row remains ([data-model.md](data-model.md) §4) |
| GET | `/api/v1/projects/:slug/dashboard` | member; any for `_shared` | | 200 `{counts:{memories:{active,stale,archived},decisions:{…},docs:{…},library:{…},skills:{…}}, review:{stale,archived,expiring,conflicts,duplicates,push_conflicts}, recent:[{item:ItemSummary, change, actor:Actor, at}], last_requests:{read, write}, links, stats?, activity?}` (`DashboardResponse` in `@spoor/shared`). `counts`: items per lifecycle, archived included (`library` is only ever active or archived). `review`: the same numbers as `GET …/review` (all six sections, cleanup-and-jobs.md §6; a client reads a section an older server does not send as 0). `recent`: the last 15 content or lifecycle changes of items that still exist, newest first, read from the audit log; `change` is `create`, `update`, `supersede` (this item became superseded), `push`, `stale`, `archive`, `expire` or `restore` (verify and pin are not listed); `item` is the item as it is now. `last_requests`: the newest agent read and write of the request log (§10.3), each `{at, surface, operation, actor:{label, client_name}}` or null; any member sees them (ADR-0018). `links:{unlinked_items, dangling_refs}` (link health, ADR-0021): `unlinked_items` = items of the project that are `active` or `stale`, not `superseded` or `deprecated`, with no edge of any kind in either direction (a dangling outgoing wikilink counts as a link); `dangling_refs` = distinct `dst_ref` of dangling wikilinks written in such items. On `_shared`, incoming edges from every project count, whatever the viewer's memberships (deviations.md M3); for a regular project the numbers equal the default map's `meta.unlinked_count` and `meta.dangling_count` (§5.6). `stats` (every member, counts only; `DashboardStatsJson`): `window:{days:14, from, to}` (UTC days, `to` = today), `per_day:[{day, reads, writes, changes}]` (14 rows, oldest first; `reads`/`writes` = agent requests of the request log, `changes` = audit rows with the `recent` actions, items deleted since included), `requests:{today, last_7_days, agents_14_days}` (today = the current UTC day, 7 days = the last 7 UTC days with today, agents = distinct token and client pairs; `null` on `_shared`, which has no request log), `people_14_days` (distinct people or service tokens with a request or a non-system item change in the window), `items_changed_7_days` (distinct items with a `recent` change), `last_cleanup_at` (the instance's `cleanup` job, null if never). Two queries per call (per day and totals) on `request_log_project_idx` and `audit_project_idx`. `activity` (`DashboardRequestJson[]`): the newest 8 rows of the request log, `{id, at, kind, surface, operation, actor:{label, client_name, token_name}, outcome}`, no query, handles or token ids; only for viewers who may read the request log (project admins and IA, ADR-0018): the field is left out for editors and viewers and on `_shared`. `live_sessions` and `live_working` (0.9): how many agent sessions are live on the project right now and how many of them work, the numbers of `GET …/live` (§7.4); both are left out on `_shared` and while `live.enabled` is off (nothing is reported then, and a 0 would read as "no agent runs"). All four fields are optional: a client treats a missing one as not available, as older servers do not send them |
| GET | `/api/v1/projects/:slug/live` | member (never `_shared`: 403) | | 200 `LiveResponse`, `Cache-Control: no-store` (§7.4) |
| GET | `/api/v1/projects/:slug/live/:sessionId/events` | member (`live.read`; never `_shared`: 403) | `after?` (event id) | 200 `LiveEventsResponse`, `Cache-Control: no-store` (0.11, §7.4): the session in full and up to 500 of its events. 404 for a non-member, an id that is no session of this project (also an `mcp:` card id or a malformed one); 400 `invalid_input` for a malformed `after` |
| GET | `/api/v1/live` | logged in | `all=1` | 200 `LiveAllResponse` `{projects:[{slug, name, live: LiveResponse}]}` (0.10), `Cache-Control: no-store`: every project where the caller holds `live.read`, by slug; projects without a live session left out unless `all=1` (§7.4) |
| GET | `/api/v1/projects/:slug/context` | member; any for `_shared` | same query as §7.1 | the digest, so admins can preview what agents get (cookie twin of the bearer endpoint) |

### 4.2 Memberships

| method | path | role | request | response |
|---|---|---|---|---|
| GET | `/api/v1/projects/:slug/members` | PA, IA | | 200 `{items:[{user:{id,email,name}, role, library_editor, created_at}]}`; `library_editor` is the stored value (false for admins) |
| POST | `/api/v1/projects/:slug/members` | PA, IA | `{email, role, library_editor?}` | 201 member (`library_editor` defaults to false and is stored false for role admin). 404 `user_not_found` with `hint: "create an invite instead"`. 409 `already_exists`. Reveals whether an email has an account, to project admins only. Audited as `member.set` (`data.previous: null`) |
| PUT | `/api/v1/projects/:slug/members/:userId` | PA, IA | `{role?, library_editor?}` (at least one; `memberRoleRequest` is an alias of `memberUpdateRequest`) | 200 member. 409 `last_admin` when demoting the last project admin (this binds IA too). The stored flag is false whenever the role is admin: promoting clears it, demoting an admin sets it to the body's `library_editor` (default false), a viewer/editor change keeps it. Audited as `member.set` with `data.previous`, `data.library_editor` and `data.previous_library_editor`; the summary says "(implied by role change)" when the flag changed without being asked |
| DELETE | `/api/v1/projects/:slug/members/:userId` | PA, IA; a member may remove self | | 204. The user's tokens for the project are revoked in the same transaction (re-adding the user does not revive them), and a removed project admin's open invites into the project are revoked. 409 `last_admin`. Audited as `member.remove` (`data.tokens_revoked`, `data.invites_revoked`) |

The shared project has no members: these routes return 404 for `_shared`, which also has no `library_editor` flag (its library is written by IA and SE).

### 4.3 Tokens

| method | path | role | request | response |
|---|---|---|---|---|
| GET | `/api/v1/projects/:slug/tokens` | member (own user tokens); PA, IA (all) | `?include=revoked` | 200 `{items:[{id, kind, origin:"web"|"device", name, prefix, role, user:{id,label}|null, created_at, last_used_at, expires_at, revoked_at}]}` |
| POST | `/api/v1/projects/:slug/tokens` | member for `kind:"user"` (always the caller's own); PA, IA for `kind:"service"` | `{kind, name, role?, expires_at?}` | 201 `{token:{…as above}, secret:"spr_…"}`; the secret appears **only here**. User tokens: `role` optional cap (`viewer` for read-only). Service tokens: `role` required (`editor|viewer`, never admin). `expires_at` (ISO 8601 with offset) must lie in the future (400). Audited as `token.create` |
| DELETE | `/api/v1/projects/:slug/tokens/:id` | owner, PA, IA | | 204. Revokes (`revoked_at`); the row stays for the audit trail. Effective at the next request. Revoking twice is a no-op 204. A member gets 404 for a token that is not theirs (as in the list). Audited as `token.revoke` |

Tokens never target `_shared` (404).

### 4.5 Project links (**new**, 0.11)

Design: [project-links.md](project-links.md). Cookie only; a token gets 403 on every route. All routes need an admin of the project in the URL (PA or IA) and are 404 on `_shared`. `:slug` is the consumer for `POST /links`, the provider for approve, reject, PATCH and the token routes, and either side for `DELETE`. A link id that does not belong to the project in the URL is 404.

| method | path | role | request | response |
|---|---|---|---|---|
| GET | `/api/v1/projects/:slug/links` | PA, IA | | 200 `{outgoing: LinkJson[], incoming: LinkJson[]}` newest first, non-revoked rows first, at most 20 revoked rows per list. An outgoing `pending` or `revoked` row to a provider the viewer is not a member of is left out (an instance admin sees all); an `active` row is always listed |
| POST | `/api/v1/projects/:slug/links` | PA, IA of the consumer | `{provider: slug, embedding_egress_ack?: false}` | 201 `{link}` when the requester is a member of the provider (or IA); 202 `{link: null}` otherwise, the **same answer** for an unknown slug, a pending, an active and a fresh request (no existence oracle, project-links.md §3). 400 for the own slug, `_shared` or an invalid or reserved slug; 404 for IA and an unknown slug; 409 `already_exists` (a member of the provider only); 409 `link_limit` (5 active links). Audited as `link.request` in the consumer for every accepted request, and in the provider when a row was created |
| POST | `/api/v1/projects/:slug/links/:id/approve` | PA, IA of the provider | | 200 `LinkJson` (`status: active`). 409 `link_state` unless pending; 409 `link_limit` when the consumer already has 5 active links (checked under the consumer's project row lock). Audited `link.approve` in both projects |
| POST | `/api/v1/projects/:slug/links/:id/reject` | PA, IA of the provider | | 200 `LinkJson` (`status: revoked`). 409 `link_state` unless pending. Audited `link.reject` in both |
| PATCH | `/api/v1/projects/:slug/links/:id` | PA, IA of the provider | `{write_mode: "none"\|"propose"}` | 200 `LinkJson`. 409 `link_state` on a revoked link. Audited `link.write_mode` in both |
| DELETE | `/api/v1/projects/:slug/links/:id` | PA, IA of either side (`link.request` for the consumer, `link.approve` for the provider) | | 204. A status change to `revoked` (also withdraws a pending request); the row stays. 404 for a revoked link. Audited `link.revoke` in both |
| GET | `/api/v1/projects/:slug/links/:id/tokens` | PA, IA of the provider | | 200 `{approved: LinkTokenJson[], available: LinkTokenJson[]}`: the consumer's service tokens (not revoked, not expired) approved for this link and the rest. 409 `link_state` unless the link is active |
| PUT | `/api/v1/projects/:slug/links/:id/tokens/:tokenId` | PA, IA of the provider | | 200 as the list. 404 unless the token is a live service token of the consumer. Audited `link.token_approve` in both |
| DELETE | `/api/v1/projects/:slug/links/:id/tokens/:tokenId` | PA, IA of the provider | | 204; 404 when not approved. Audited `link.token_remove` in both |

| GET | `/api/v1/projects/:slug/linked` | any member (0.11) | | 200 `{linked: [{slug, name, write_mode, readable}]}`: the project's `active` outgoing links by slug; `readable` is true when the viewer is a member of the provider (IA counts as one). `_shared`: `[]`. Used by the dashboard list, the relation picker and the search filter (project-links.md section 9) |

`LinkJson` `{id, consumer:{slug,name}, provider:{slug,name}, status: pending|active|revoked, write_mode: none|propose, embedding_egress_ack, models_differ? (the two projects use different embedding models: the link scan skips the link), requested_by, approved_by (names), created_at, approved_at, revoked_at}`; `LinkTokenJson` `{id, name, prefix, role}`. An active link grants read access over MCP `spoor_get` only (project-links.md section 5a).

### 4.6 Link suggestions (**new**, 0.11)

Design: [project-links.md](project-links.md) section 10. Cookie only; agents have no route to them. `:slug` is either project of the pair; it needs `project.read` there and is 404 on `_shared` for accept and dismiss (an empty list for `GET`). A pair is **visible only to a user who can read both projects** (members of both; an instance admin sees all). Anyone else gets an empty list, and 404 for an id they cannot see, so a suggestion never reveals a title of a project the viewer does not read.

| method | path | role | request | response |
|---|---|---|---|---|
| GET | `/api/v1/projects/:slug/link-suggestions` | any member, who also reads the other side | `?state=open\|accepted\|dismissed` (default `open`) | 200 `{suggestions: LinkSuggestionJson[]}`, best cosine first (pairs the judge found unrelated last), at most 200; `judge: {verdict, kind, reason, provider_model, at}\|null` per row (§11a of project-links.md; the invalid-reply marker reads as `null`). Rows where this project is either side, in the direction of a link that is still `active` (an `open` row also needs both items still live and not joined by an edge) |
| POST | `/api/v1/projects/:slug/link-suggestions/:id/accept` | E in the **source** project (the consumer), whichever side `:slug` is | `{kind: "refines"\|"supports"\|"depends_on"}` | 200 `{suggestion, edge_id}`. Creates the edge through the normal relate path as the caller (item write in the source, read of the target through the active link, all re-checked now: 403 without the item right, 409 `link_state` when the link is no longer active or the suggestion is already decided, 404 for a pair the caller cannot read, 400 for `conflicts_with` or any other kind). Audited `edge.add` in the source project with `data.suggestion_id` and `data.source: "scan"`; nothing is written in the provider |
| POST | `/api/v1/projects/:slug/link-suggestions/:id/dismiss` | E | | 200 `{suggestion}` (`state: dismissed`). The pair is never suggested again, also after the link was revoked and requested anew |

`LinkSuggestionJson` `{id, state, cos (3 decimals), created_at, decided_at, src: ItemSummary, dst: ItemSummary, src_project, dst_project, can_accept}`. `src` is the consumer's item (the edge starts there), `dst` the provider's; a handle of another project than `:slug` carries its `<slug>:` prefix. `can_accept` is true for an open pair when the viewer is an editor of the source project.

### 4.7 AI judge (**new**, 0.11)

Design: [project-links.md](project-links.md) section 11, [auth-and-security.md](auth-and-security.md) §18. Cookie only, no MCP tool, not under `/p/:slug/api`; every response is `Cache-Control: no-store`. All routes need `judge.manage` (IA) except `GET /judge/status`. The key is write-only: no response carries it or its ciphertext.

| method | path | role | request | response |
|---|---|---|---|---|
| GET | `/api/v1/judge` | IA | | 200 `JudgeConfigResponse` `{provider: JudgeProviderJson\|null, settings: {max_calls_per_day, max_input_chars, top_k_per_item, min_cos}, secrets_key_set, usage: {today: {day, calls, input_tokens, output_tokens}, remaining_today, days: [that shape, last 14 UTC days with any use, newest first], projects_today: [{slug, calls, input_tokens, output_tokens}, at most 50]}}` |
| PUT | `/api/v1/judge/provider` | IA | `{kind: openai_compatible\|anthropic\|ollama, base_url?, model, secret?: string\|null, enabled}` | 200 `{provider}`. `base_url` is required for `openai_compatible` and `ollama` and refused for `anthropic`; `model` is free text (1 to 200). `secret` absent keeps the stored key, `null` removes it, a string (8 to 4096) replaces it. 400 `invalid_input` (also: enabling `anthropic` without a key), 400 `blocked_destination`, 400 `plain_http_secret`, 409 `secrets_key_missing`, 409 `secret_rebind_required` (the kind or URL changed under a stored key). Saving clears `last_error`. Audit `judge.provider` |
| PUT | `/api/v1/judge/settings` | IA | the whole settings object; missing fields take the defaults (`max_calls_per_day` 0 to 100000, default 200; `max_input_chars` 200 to 20000, 1500; `top_k_per_item` 1 to 10, 3; `min_cos` 0.40 to 0.99, 0.70) | 200 `{settings}`. Audit `judge.settings` |
| POST | `/api/v1/judge/test` | IA | optional `{kind?, base_url?, model?, secret?}`; absent fields come from the saved provider; nothing is stored | 200 `{ok: true, verdict: {verdict, kind, reason}, duration_ms}` or `{ok: false, error: {kind, message}, duration_ms}` (the message is the sanitised excerpt, at most 300 characters; a provider failure is a result, not an HTTP error). Sends a fixed harmless sample pair, not instance data; not counted against the daily budget. 400 when nothing is saved and nothing sent; 409 `secret_rebind_required` when the URL differs from the saved one and no key is sent; 429 `rate_limited` (one at a time, 10 a minute per admin, shared rules with the embedding tests) |
| GET | `/api/v1/judge/status` | any signed-in user | | 200 `{available, destination: {kind, host, local}\|null}`: `available` is true when a provider is saved, enabled and its key readable where one is needed; `destination.host` is `host[:port]` only, `local` is true for loopback, RFC 1918 and single-label hosts. What a project admin's switch `links.scan.judge` needs to say where item text would go |

`JudgeProviderJson` `{kind, base_url, model, enabled, secret_set, secret_readable, secret_updated_at, last_error, last_error_at, last_ok_at, updated_at, destination}`. `links.scan.judge` is an ordinary project setting (`PATCH /projects/:slug`, `settings.manage`).

### 8b. Proposals from linked projects (**new**, 0.11)

Design: [project-links.md](project-links.md) section 8. Cookie only. `:slug` is the target project (the provider). `GET` needs any membership (`project.read`), a non-member gets 404 as for any project; accept and reject need `proposal.decide` (E, PA, IA; a viewer gets 403, a token 401/403), re-checked on each call. `:n` is the project's proposal number (`P7` is `7`); anything else is 404.

| method | path | role | request | response |
|---|---|---|---|---|
| GET | `/api/v1/projects/:slug/proposals` | any member | `?status=pending\|accepted\|rejected\|expired` | 200 `{items: ProposalJson[], pending: n}`, newest first, at most 200 |
| GET | `/api/v1/projects/:slug/proposals/:n` | any member | | 200 `ProposalJson`; 404 |
| POST | `/api/v1/projects/:slug/proposals/:n/accept` | E, PA, IA | `{allow_duplicate?: false}` | 200 `{proposal, item: {handle, title}}`. 409 `proposal_state` (not pending), 409 `proposal_duplicate` (`details {handle, title, match}`, the proposal stays pending). Audited `item.create` and `proposal.accept` |
| POST | `/api/v1/projects/:slug/proposals/:n/reject` | E, PA, IA | | 200 `ProposalJson`. 409 `proposal_state`. Audited `proposal.reject` |

`ProposalJson` `{id, number, project, status, op: remember|decide, consumer, token_name, relations: [{kind, to, handle|null, title|null}], payload: {title, type?, body?, confidence?, anchors?, tags?, relations?: [{kind, to: uuid}]}, item (handle once accepted), decided_by (name), decided_at, created_at, expires_at}`. Filing is MCP only (`spoor_remember` / `spoor_decide` with `project`, mcp.md). New error codes: `link_not_writable` (403), `proposal_limit`, `proposal_state`, `proposal_duplicate` (409).

## 5. Spaces: items, revisions, edges

All under `/api/v1/projects/:slug`. Reads need `V` (or `any` for `_shared`), writes `E` (shared: `IA`/`SE`).

### 5.1 Lists and create

| method | path | notes |
|---|---|---|
| GET | `/spaces/:space/items` | `:space` is `memories`, `decisions`, `docs`, `library` or `skills`. Filters: `type=fact,procedure`, `status=`, `lifecycle=active,stale` (default `active,stale`; `all`), `tag=` (repeat for AND), `pinned=true`, `anchor=<path>` (items whose anchors match that file, same matcher as the digest), `q_title=` (case-insensitive substring, for pickers), `sort=updated|created|verified|number` with `dir=asc|desc` (default `updated desc`). Returns `{items:ItemSummary[], next_cursor}` |
| POST | `/spaces/:space/items` | create. Body below. 201 `{item, warnings}` |

Create body (all spaces): `title`, `body?` (≤ 200,000 chars), `tags?`, `anchors?`, `pinned?`, `slug?`, `extra?`,
`relations?` (`[{kind,to}]`, typed kinds only, `to` may be `S:` handle), `supersedes?` (ref).
- memories: `type` required, `confidence?` (default `medium`), `allow_duplicate?`. The near-duplicate warning
  never matches the item named in `supersedes`.
- decisions: `status?` (default `proposed`), `adr_number?` (must be free, else 409 `already_exists` with `details.handle`), `decided_on?`. `supersedes` sets the other ADR to `superseded`.
- `supersedes` on any space: if another item already supersedes the target, 409 `revision_conflict` (below, §5.3) and
  nothing is created.
- docs: nothing extra.
- library: nothing extra, but only for callers who hold `library.write` (IA, PA, a member with the flag; `_shared`: IA, SE): others get 403 `read_only_space`, or `forbidden` without `item.write`. `pinned: true` is 400 `invalid_input`; `supersedes` is 400 `wrong_space`. The handle is `L<n>`; the lifecycle is `active` or `archived`, never `stale`.

`warnings` entries: `{code:"near_duplicate", handle, cos, title}` when the near-duplicate check finds a similar item whose
values agree (the web path never blocks, [search-and-digest.md](search-and-digest.md) §5; the pair is listed in the review queue's "Possible duplicates", §8), `{code:"embedding_pending"}`,
`{code:"secret_detected", findings:[{field, labels}], message}` when the text looks like it holds a credential and the
project's `write_guard.secrets` lets the write through with a warning (auth-and-security.md §19; also on `PATCH`, push and
supersede). Under `block` the write is 400 `secret_detected` instead, with the same `details.findings`. Neither carries the value.
409 `slug_taken` carries `details.handle`.

### 5.2 One item

| method | path | request | response |
|---|---|---|---|
| GET | `/items/:ref` | | 200 `Item`. Does not bump `last_used_at` |
| PATCH | `/items/:ref` | `{revision, title?, body?, type?, confidence?, status?, tags?, anchors?, extra?}` | 200 `{item, warnings}`. `revision` is required (400 `revision_required`). 409 `revision_conflict` with `details:{current_revision, current: Item}` and nothing written. Runs the complete content statement of [data-model.md](data-model.md) §3: a stale item returns to `active`, a type change to `observation` sets `expires_at = now() + observation_days`, `provenance` becomes `human`. `warnings` may hold `{code:"mirrored_item", source_path}`: the web edit is saved, and the next repo push will answer `pushed_over_spoor_edit` ([data-model.md](data-model.md) §7) |
| DELETE | `/items/:ref?confirm=<handle>` | | 204. Hard delete, `PA`/`IA` (shared: `IA`/`SE`). `confirm` must equal the handle (400 otherwise). Runs in the purge transaction; the audit row remains |

Library pages follow the same PATCH rules; `pinned` and a status other than `active` are 400 `invalid_input`.

Immutable: `slug`, `space`, `number`, `adr_number` (400 `invalid_input` if sent).

### 5.3 Operational actions (no revision, idempotent, audited with `via='web'`)

`POST /items/:ref/{pin|unpin|verify|archive|restore}`, role `E` (shared: `IA`/`SE`), optional body `{note?}`.
Response 200 `{item}`.

- `verify`: sets `last_verified_at = now()`, stale → active, `provenance='human'`. Archived items return 400 `invalid_input` with `hint: "restore first"`.
- `archive`: `archive_reason='manual'`.
- `restore`: archived → active, clears `archived_*`, `last_verified_at = now()`. For an archived observation whose
  `expires_at` has passed the body must carry `{"promote_to_fact": true, "revision": n}`; otherwise 409
  `promote_required` (400 `revision_required` without `revision`). Promotion is a content revision through the
  §3 statement (`type='fact'`, `expires_at` cleared), checked against `revision`.
- `pin`/`unpin` and `verify` on a library page are 400 `wrong_space` ("Library pages are always in the digest; they are not pinned or verified."); `archive` and `restore` need `library.write` there, and `restore` with `promote_to_fact` is 400 `wrong_space`.
- `pin`/`unpin` apply to every other space. A human pin counts as verification: `pin` also sets `lifecycle='active'`,
  `stale_since=NULL`, `last_verified_at=now()` and `provenance='human'` (a pinned archived item stays archived;
  restore it first).

`POST /items/:ref/supersede`, role `E`, **memories only** (`wrong_space` 400 otherwise, library pages in either position included; decisions use `supersedes`
on the new ADR, docs are edited):
`{new?: {title, body?, type?, confidence?, anchors?, tags?}, new_id?: ref, revision?, reason?}`, exactly one of
`new` / `new_id`. `new_id` must resolve inside the path's project: a shared ref (`S:…`) is 403 `read_only_space`.
On `_shared` itself (IA/SE) both ends are shared. 200 `{new: Item, old: Item}`. Same transaction as
`spoor_supersede` ([mcp.md](mcp.md) §5). An item has at most one superseder ([data-model.md](data-model.md) §3): if
another item already supersedes the old one, 409 `revision_conflict` with the message `m5 was already superseded by
m12 r3: read it and update or supersede m12 instead.` and `details:{current_revision, superseded_by:{handle, revision},
current: Item}`. Nothing is written, so a `new` item is not created either. This applies with or without `revision`, so
of two concurrent supersedes of one item exactly one succeeds. Sending the same `new_id` again is a no-op (200).

### 5.4 Revisions

| method | path | response |
|---|---|---|
| GET | `/items/:ref/revisions` | `{items:[{revision, title, status, change, actor:Actor, created_at}], next_cursor}`, newest first, no bodies |
| GET | `/items/:ref/revisions/:n` | `{revision, title, body, status, frontmatter, change, actor:Actor, created_at}`, the full snapshot |

Diffs are computed in the browser from two snapshots (web-ui.md). There is no revert endpoint: reverting loads an
old snapshot into the editor and saves it as a new revision with `PATCH`.

### 5.5 Edges and links

| method | path | role | notes |
|---|---|---|---|
| GET | `/items/:ref/edges` | V | `{outgoing:[Edge], incoming:[Edge]}`. `Edge = {id, kind, editable:boolean, other:ItemSummary|null, dst_ref?, no_access?:true, foreign?:true}`. Dangling wikilinks have `other:null` and `dst_ref`. A relation of this item into a linked project (0.11) shows its target as `<slug>:<handle>` while the caller reads that project (a member of it, through an active link), else `other:null, no_access:true` (no slug, title or ref); a backlink from another project has `foreign:true` and is listed to callers who can read that project; a caller who may remove incoming foreign edges (an admin of this project) who cannot read it gets the opaque form `{id, kind, editable, other:null, foreign:true, no_access:true}` so the veto is usable. On a shared item **both** lists (including symmetric `conflicts_with`, which is queried both ways) contain only edges whose other end is in `_shared` or in a project the caller is a member of (IA: all); on a project item all edges of that project plus its links to shared items |
| POST | `/items/:ref/edges` | E | `{kind: refines|supports|depends_on|conflicts_with, to: ref|"S:handle"}` → 201 `{edge}`; idempotent (200 when it exists). `to` in `_shared` only from a project item, never the reverse (403 `read_only_space`); `to` may be `<slug>:<handle>` of a linked project the user is a member of (not `conflicts_with`: 400 `wrong_space`; nothing is written to that project). An edge whose source is a library page needs `library.write` (else `read_only_space`) and may point at any item except `conflicts_with` to a non-library item; a project item may point at a library page with `refines`, `supports` or `depends_on`, but `conflicts_with` to one is 400 `wrong_space`. Removing an edge whose source is a library page needs `library.write` |
| DELETE | `/edges/:id` | E | 204. An admin of the edge's target project also removes an incoming foreign edge (audited in both projects; others 404). Only the four typed kinds; `supersedes`, `drafted_from` and `wikilink` edges return 409 `edge_not_editable` |
| GET | `/resolve?ref=<text>&from=<space>` | V | resolves wikilink text exactly as stored edges do (`from` is the space of the page the link sits in, default `docs`; for a library source it only sets the rank, it never refuses): canonicalised ([data-model.md](data-model.md) §0: `ADR-0007` → `adr-7`, handles, slug; `shared:` prefix) and the same precedence → 200 `{item:ItemSummary}` or 404. Backs the SPA's `/projects/:slug/w/:ref` route |

### 5.6 Project graph (ADR-0021)

`GET /api/v1/projects/:slug/graph`, role `V` (`any` for `_shared`; the SPA's `/shared/graph` calls it with slug `_shared`).
Cookie only; MCP `spoor_get` with `depth` uses the same focus walk ([mcp.md](mcp.md) §5). Items are nodes, rows of `edges`
are edges. Implementation: `modules/items/graph.ts`; query schema `graphQuery` in `modules/items/schemas.ts`; types in
`@spoor/shared` (`GraphQuery`, `GraphResponse`, `GRAPH_NODE_CAP`).

| param | form | default | notes |
|---|---|---|---|
| `spaces` | csv of `memories,decisions,docs,library,skills` | all five | |
| `kinds` | csv of the seven edge kinds (`refines,supports,depends_on,conflicts_with,supersedes,drafted_from,wikilink`) | all seven | only these kinds count anywhere below (walk, degree, unlinked, dangling) |
| `lifecycle` | csv of `active,stale,archived` | `active,stale` | |
| `include_superseded` | `true` \| `false` | `false` | `false` hides status `superseded` and `deprecated` |
| `unlinked` | `true` \| `false` | `false` | whole project only: just the core items without links (below) |
| `focus` | item ref (handle, `S:` handle, slug, uuid), ≤ 200 chars | none | neighbourhood mode, resolved like `:ref` of `GET …/items/:ref` |
| `depth` | `1` \| `2` | `2` | hops from `focus`; only together with `focus` |

Unknown params, an empty or unknown csv value, any other boolean spelling, `depth` without `focus` and `unlinked=true`
together with `focus` are 400 `invalid_input`. An unknown project or a non-member is
404 `not_found`, a `focus` that does not resolve 404 `not_found`, an ambiguous one 409 `ambiguous_id`.

Response 200 (`GraphResponse`):
```json
{ "nodes": [
    { "id": "6c1e…", "handle": "m12", "project": "acme", "space": "memories", "title": "Tokens are hashed with argon2id",
      "type": "fact", "status": "active", "lifecycle": "active", "confidence": "high", "pinned": true,
      "provenance": "agent", "tags": ["auth"], "updated_at": "…", "last_verified_at": "…",
      "degree_in": 1, "degree_out": 2, "ghost": false },
    { "id": "f00d…", "handle": "S:L3", "project": "_shared", "space": "library", "title": "Security baseline", "…": "…",
      "degree_in": 1, "degree_out": 0, "ghost": true } ],
  "edges": [
    { "id": "e2…", "kind": "wikilink", "src": "6c1e…", "dst": "f00d…", "editable": false },
    { "id": "e3…", "kind": "wikilink", "src": "6c1e…", "dst": null, "dst_ref": "auth-flow", "editable": false } ],
  "meta": { "truncated": false, "node_cap": 1500, "total_nodes": 2, "unlinked_count": 0, "dangling_count": 1 } }
```
- A node is a subset of `ItemSummary` (`id, handle, project, space, title, type, status, lifecycle, confidence, pinned,
  provenance, tags, updated_at, last_verified_at`) plus `degree_in`, `degree_out` and `ghost`. Handles are relative to the
  viewed project as in §0.6: a shared item seen from a project is `S:…` with `project: "_shared"`, a project item seen from
  `_shared` keeps its plain handle and its own project slug. The handle carries no `~`; `provenance` says it.
- An edge is `{id, kind, src, dst, dst_ref?, editable}`: `src` and `dst` are node ids; `dst` is `null` for a dangling
  wikilink, which then carries `dst_ref` (and only then). `editable` is true for the four typed kinds. Dangling targets are
  not nodes; the SPA draws one hollow node per distinct `dst_ref`.

Semantics:
1. **Filter** F(item): the item is in the viewed project, its space is in `spaces`, its lifecycle in `lifecycle`, and
   `include_superseded` is true or its status is neither `superseded` nor `deprecated`.
2. **Visible edges** (the rules of `GET …/items/:ref/edges`, §5.5), of the selected `kinds` only. A regular project sees the
   edges stored in it (its items' outgoing links into the project, into `_shared`, or dangling) and the edges stored in
   `_shared` (between two shared items). `_shared` sees its own edges and the edges from project items into `_shared`, the
   latter only from the viewer's member projects (an instance admin sees all).
3. **Whole project** (no `focus`): core nodes are the items with F. Kept edges are visible edges with at least one core end (a
   dangling one: a core source). **Ghost** nodes are the non-core other ends: items of another project (a shared item seen from a
   project, a project item seen from `_shared`) or items of the project outside the filters. `_shared`'s own edges have no
   core end in a project view, so they never appear there.
4. **Focus** (`focus`, `depth`): a breadth-first walk over visible edges in both directions, up to `depth` hops. A reached
   item with F is core and is expanded further; any other reached item is a ghost and is not walked through. The focus item
   is always core, even when it fails F. Kept edges are the visible edges between two walked nodes with at least one core
   end, plus dangling wikilinks with a core source. With a shared focus item opened from a project (`focus=S:m12`), its edges
   to other shared items are kept and those items appear at hop 1 as ghosts with `S:` handles.
5. Edges between two ghosts are never returned, in either mode.
6. **Degree**: `degree_in` / `degree_out` count kept edges, before the cap; a dangling wikilink counts in its source's
   `degree_out`.
7. **`unlinked=true`** (whole project only): `nodes` holds only the core nodes whose degree is 0 under the active filters,
   `edges` is `[]` and there are no ghosts. Degree is counted over all kept edges before the cap, so an unlinked item is
   never cut in favour of a linked one, and a dangling wikilink makes its source linked. `meta.total_nodes`,
   `meta.unlinked_count` and `meta.dangling_count` still describe the full filtered graph (the same values as without
   `unlinked`); `meta.truncated` refers to the unlinked list.
8. **Cap**: `GRAPH_NODE_CAP` = 1,500 nodes. Above it the nodes are ranked: the focus item first, core before ghost, pinned
   first, higher degree (`degree_in + degree_out`) first, newer `updated_at` first, then `id` ascending; the first 1,500 are
   kept. Then edges with an end outside the kept nodes are dropped, and so are ghosts left without an edge.
   `meta.truncated` is true.
9. **`meta`**: `truncated`; `node_cap` (1500); `total_nodes` = core plus ghost nodes before the cap; `unlinked_count` = core
   nodes with degree 0, before the cap; `dangling_count` = distinct `dst_ref` among the kept dangling wikilinks, before the cap.
   On `_shared` both counts depend on the viewer's memberships (step 2); the dashboard's do not (§4.1).
10. **Order**: core nodes first, then ghosts; within each by space (memories, decisions, docs, library, skills), then number, then
    id. Edges by `created_at`, then `id`.

The whole-project query reads every visible edge of the project; `edges_project_idx` on `edges(project_id)` (migration
`0006_edges_project_idx`) serves it. Id lists (walk frontier, ghost ids) go to Postgres as one `uuid[]` parameter, so a
large walk stays within the bind-parameter limit.

### 5.7 Related items (ADR-0022)

`GET /api/v1/projects/:slug/items/:ref/related?limit=`, role `V` (`any` for `_shared`). Unlinked items similar to `:ref`,
for the "Suggested links" of the item page and the map's side card; MCP shows the same list as `related:` after a write and
`see also:` in `spoor_get` ([mcp.md](mcp.md) §5). Query schema `relatedQuery`: `limit` an integer 1–20, default 5
(`RELATED_LIMIT`); `0`, `21`, a non-number or any other param is 400 `invalid_input`. Unknown ref (or a non-member) 404
`not_found`, ambiguous ref 409 `ambiguous_id`.

Response 200 (`RelatedResponse`), not paginated:
```json
{ "items": [
    { "item": { "handle": "m30", "project": "acme", "title": "Refresh tokens rotate", "…": "full ItemSummary" }, "cos": 0.812 },
    { "item": { "handle": "S:d2", "project": "_shared", "title": "Auth overview", "…": "…" }, "cos": 0.744 } ] }
```
- `cos` is the best-chunk cosine, rounded to 3 decimals. Order: `cos` desc, then `updated_at` desc, then `id`; at most `limit`.
- **Candidates**: all five spaces of the item's project; plus `_shared` items when the item is in a regular project and
  `_shared`'s active embedding model tag equals the project's. For an item in `_shared` (also when opened from a project as
  `S:…`), only `_shared` items. Shared candidates seen from a project carry `S:` handles.
- **Linked projects (0.11)**: for an item of a regular project's memories, decisions or docs, the memories, decisions and
  docs of every provider the caller reads through an active link (a cookie caller: a member of the provider too; a user token
  the same; a service token only an approved one) are candidates when the provider's active embedding model tag equals the
  project's. They carry the `<slug>:` prefix, never come from library pages or skills, and must reach the **foreign floor** of
  search (the model's recall floor, 0.80 where none is measured; never below the project floor), so the `cos` of a foreign
  item is never below it. A provider on another model, a revoked link and a provider the caller does not read are left
  out. The stored suggestions of the `link-scan` job are a separate list, §4.6.
- **Excluded**: the item itself; every item joined to it by an edge of any kind in either direction (resolved edges); lifecycle
  `archived`; status `superseded` or `deprecated`; expired items (`expires_at <= now()`). Stale items are allowed. The
  exclusions run inside the nearest-neighbour scan, so excluded items never take its slots.
- **Floor**: `cos >= relatedMinCos(settings)` of the item's project, which is `min(dedupe.related_min_cos, dedupe.threshold −
  0.01)` (default 0.70, threshold 0.87; 0.50 and 0.75 when the project's active model is embeddinggemma, ADR-0028). A stored `related_min_cos` at or above the threshold is clamped on read (threshold
  0.80 and 0.90 give 0.79), so a suggestion never falls in the duplicate band. No upper bound: a near-duplicate saved with
  `allow_duplicate` shows up at about 1.00.
- **Scoring** is approximate by design: up to 32 probe chunks, the K nearest eligible chunks per probe chunk with
  K = max(100, `limit` × 20). The exact rule and what it can miss: [search-and-digest.md](search-and-digest.md) §5a.
- **Pending**: when the item has no embedded chunk under its project's active model (or the model's width is unknown), the
  answer is `{"items": [], "note": "embedding pending: related items appear once the item is embedded"}`
  (`RELATED_PENDING_NOTE`). An empty list without `note` means nothing reached the floor.
- Nothing is stored, no embedding provider and no LLM is called (only the stored chunk vectors are read), and `last_used_at`
  is not bumped.

## 6. Search

| method | path | role |
|---|---|---|
| GET | `/api/v1/projects/:slug/search?q=…` | V, or `any` for `_shared` |

Query: `q` (1–500 chars, required), `space=` (`memories|decisions|docs|library|skills`), `type=`, `tag=` (repeat, max 5), `limit` (1–50, default 20),
`include_shared` (default true; ignored on `_shared`), `include_inactive` (default false), `project` (0.11: `own` = this project and shared only; a linked slug the viewer is a member of = only that provider, uncapped; any other value is 404 `not_found`). Without `project` the providers the viewer is a member of are searched too under the floor, the cap `floor(limit / 3)` and the egress rule (project-links.md section 5b); their hits come with a `<slug>:` handle and `project` set to the provider. Without `space`, all five spaces are searched; a `_shared` skill that is not active in the project is left out unless `include_inactive` is set (search-and-digest.md §4).
Response, not paginated:
```json
{ "items": [ { "item": ItemSummary, "score": 0.0328, "snippet": "…sliding on last_seen_at…" } ],
  "notes": ["vector search unavailable"] }
```
Semantics are exactly [search-and-digest.md](search-and-digest.md) §4: hybrid RRF, stale items included (the item's
`lifecycle` says so), archived/superseded/deprecated only with `include_inactive`. No `last_used_at` bump. The
bearer twin is the MCP `spoor_search` tool; the CLI has no search command.

## 7. Digest (REST for hooks)

### 7.1 `GET /p/:slug/api/context`

Auth: bearer, any role. Cookie twin: §4.1.

Query: `budget` (200–8000, default project setting), `query` (≤ 500), `file` (repeat, ≤ 200 paths of ≤ 256 chars;
keep the URL under 8 KB), `include_shared` (default true), `format=text|json` (default `text`).

- `text`: `200 text/plain; charset=utf-8`, the digest of [search-and-digest.md](search-and-digest.md) §7, byte for byte
  what `spoor_context` returns.
- `json`: `{ "text": "…", "budget": 1500, "est_tokens": 1432, "items": ["ADR-0012","m42"], "dropped": 18 }`.

Response header `Spoor-Memory-Mode: exclusive|shared` (the project's `memory.exclusive`, ADR-0015), in both formats; the SessionStart hook
checks the repo's `AGENTS.md` block against it ([cli-and-hooks.md](cli-and-hooks.md) §5.1). The cookie twin (§4.1) shares the response code
and sends the header too. The bearer route also sends `Spoor-Server-Version: <server version>`; the hook compares it with the
CLI's own version ([cli-and-hooks.md](cli-and-hooks.md) §5.1 step 9). When the server's update check is on and knows a newer stable
release, the bearer route (not the cookie twin) adds `Spoor-Latest-Version: <x.y.z>`, and so does `GET /p/:slug/api/whoami`.
Both routes send `Spoor-Live: on|off` (the project's `live.enabled`, 0.9): the CLI's live-session reporter pauses for an hour
on `off` and ends a pause on `on` ([cli-and-hooks.md](cli-and-hooks.md) §5.5).

With active project links (bearer only) the digest gains a `## Linked projects` section and may carry `<slug>:` lines under `## Relevant`; the provider logs the read in its own request log. See [project-links.md](project-links.md) section 5c.

Never bumps `last_used_at`. The hook asks for `budget=1500` unless the CLI config says otherwise.

`Spoor-Session: <session id>` (0.11, bearer `GET /context` and `GET /recall` only): the hook's own REST calls name the live
session they belong to. The server reads it only after the answer is 200, and only when the value matches
`[A-Za-z0-9_.:-]{1,128}` and a live session row with that id exists for the same owner (user, or service token) and
project, is not ended, and the project keeps live sessions. Then it appends an `inject` event (`via` `digest` or
`recall`, the item count, `chars / 4` tokens) and adds the tokens to `stats.tokens_injected.<digest|recall>`. In every
other case the header is ignored without an error; it grants nothing, names no project, is never part of the request-log
row, and a failure of the attribution never changes the answer. An empty recall adds nothing. On a brand-new session the digest
usually arrives before the `session_start` that creates the row: when the header names a session that does not exist
for that owner and project (and the project keeps live sessions), the server keeps the numbers (`via`, items, tokens;
no text) in memory for 60 s, at most 4 per session and 500 sessions, and appends them as `inject` events in the same
transaction that creates the row. They are bound to project, owner and session id like a direct attribution, are lost on
a restart (best effort), and an ended session takes and keeps nothing.

### 7.2 Other bearer endpoints for the CLI

| method | path | role | request | response |
|---|---|---|---|---|
| GET | `/p/:slug/api/whoami` | UT, ST (any) | | 200 `{project:{slug,name,next_adr_number}, token:{id,name,kind,prefix,role,expires_at}, user:{label}, server:{version}, linked?:[{slug,write_mode}]}`. `linked` (0.11) lists the providers this token reads right now with the link's write mode (`none` for a token below editor, which cannot file proposals) and is absent when there are none; `role` is the effective role; `expires_at` is ISO 8601 or null (no expiry), shown by `spoor login` and `spoor status`. Used by `spoor login` to validate a pasted token and by `adr draft` for the next ADR number |
| POST | `/p/:slug/api/push` | UT ≥ E, ST[editor] | `{space:"decisions"|"docs", source_path, content, base_revision?, force?}`. Optional header `Spoor-Defer-Embedding: 1` | see §7.3. 503 `busy` when the push limit is reached (below) |
| POST | `/p/:slug/api/adr/import` | UT ≥ E, ST[editor] | `{files:[{source_path, content}], reserve_above?: int}` (≤ 100 files, whole body ≤ 1 MB; the CLI batches and sends the same `reserve_above` = highest local ADR number with every batch) | 200 `{results:[PushResult|{source_path, error, message}]}`; a bad file does not fail the batch. Matching (`spoor_id`, then `source_path`, then number), numbering, renumbering and in-batch ref resolution as in [data-model.md](data-model.md) §7. Limits: 1 to 100 files, `content` ≤ 400,000 characters, `source_path` 1 to 256 characters, body ≤ 1 MiB; one violating file is a 400 for the whole request (the CLI checks locally). Optional headers `Spoor-Defer-Embedding: 1` and `Spoor-Import-Edges: defer` (below). An unexpected error on one file is that file's result `{source_path, error:"internal", message:"Internal error."}` (nothing is wrong with the file: send it again); after 3 such errors in one request the remaining files are not attempted and answer `internal` / `not processed`. In pass 2 of the same request, a ref to the number of a file whose pass 1 failed answers `unresolved_*` (never the stored item with that number). Requests of more than 10 files are embedded later as if `Spoor-Defer-Embedding: 1` was sent. 503 `busy` as for the other push routes |
| GET | `/p/:slug/api/decisions/undrafted` | UT, ST (any) | `?since=<ISO>&mine=true` | 200 `{items:[{handle, spoor_id, title, body, tags, anchors, confidence, created_at}]}`. Decision memories (`type='decision'`, active) with no `drafted_from` edge from a non-superseded ADR, created at or after `since` (default and floor: now minus 14 days), oldest first, at most 200; `mine=true` (default) limits them to the token's owner (service token: items whose `item.create` audit row carries that token's id) |
| GET | `/p/:slug/api/pull` | UT, ST (any) | `?source_path=<repo-relative path>` | **new** (ADR-0036). 200 `{source_path, spoor_id, space, revision, status, body}`: the item of this project that mirrors that repo file (`items.source_path`), with its current revision and Markdown body (no frontmatter). The read half of the CLI's two-way sync of local memory files: the CLI replaces the file's body when `revision` is newer than its push base (cli-and-hooks.md §4.11). 404 `not_found` (`No item mirrors <path>.`) when no item mirrors the path; 400 `invalid_input` for a path that is absolute, has `..` or names a directory. `Cache-Control: no-store`. Bearer-only; only mirrored items can be read this way |
| GET | `/p/:slug/api/recall` | UT, ST (any) | `?query=<text, 1 to 500 chars>&limit=<1..5, default 3>&min_cos=<0..1>&exclude=<handles, comma-separated>&include_shared=` | **new** (ADR-0037). 200 `text/plain`: prompt recall for the CLI's UserPromptSubmit hook. Hybrid search over digest-eligible items of the project and `_shared`, then only hits whose best chunk cosine to the query reaches the floor of the scope's embedding model (`recallMinCos` in `@spoor/shared`: 0.86 e5-small, 0.45 embeddinggemma, none for other models; `min_cos` overrides it) are kept, best cosine first, minus `exclude` (a trailing `~` is ignored), at most `limit` and about 400 tokens. The body is one header line and one digest line per item, or empty when nothing passed (a hit found by full text alone never passes). `Cache-Control: no-store`. Logged in the request log with the query and the handles; never bumps `last_used_at` |
| GET | `/p/:slug/api/activity` | UT, ST (any) | `?since=<ISO>` | **new** (I23). 200 `{writes: 3}`: audit rows with this token's id, `via IN ('mcp','cli')` and a content or edge write action (`item.create`, `item.update`, `item.supersede`, `edge.add`, `item.verify`, `item.push`) at or after `since` (default: now minus 6 hours), except `via='cli'` rows whose client name ends in ` (auto)`: the CLI marks the pushes it makes on its own (drafting, queue replay, mirror sweep) with the User-Agent `spoor-cli/<v> (auto)`, so they never count as the agent's own recording (review-log-phase5 A3). The Stop hook uses it for "made no Spoor writes". Bearer-only, counts only |
| POST | `/p/:slug/api/adr/push`, `/p/:slug/api/docs/push` | UT ≥ E, ST[editor] | `{source_path, content, base_revision?, force?}` | **new** (deviations.md P3-6): `POST push` with `space` = `decisions` / `docs` taken from the path; same response and errors (§7.3). Header `Spoor-Defer-Embedding: 1` as for `push` |

**Request headers of the push routes.** The request schemas are strict (an unknown body field is 400
`invalid_input` on every server version), so the two flags are headers: an older server ignores them and no fallback
request is needed. Names are case-insensitive; a flag is on only for the exact value.

- `Spoor-Defer-Embedding: 1` on `push`, `adr/push`, `docs/push`, `adr/import`: the server does not call the embedding model
  in this request (also not for the re-index of an item that a `supersedes` reference marks superseded). Chunks are
  stored with `embedding NULL`, the `embed-pending` job is nudged, and a result that wrote chunks (`created`, `updated`)
  carries the warning `embedding_pending`. The items are searchable by keyword at once and by meaning once the job has run
  ([search-and-digest.md](search-and-digest.md) §3). `adr/import` with more than 10 files behaves as if the header was set.
- `Spoor-Import-Edges: defer` on `adr/import` only: run pass 1 (content) for every file and skip pass 2 (relations,
  `supersedes`, "Superseded by" sections, `drafted_from`). A successful result of a file that has edge work carries the
  warning `edges_deferred` (for a `created` file `drafted_from` is not counted: its edges are written in pass 1, because the
  `already_drafted` check needs them). The client sends such files again without the header.

**Push limit.** `push`, `adr/push`, `docs/push` and `adr/import` share one limiter per server process: at most
`SPOOR_PUSH_CONCURRENCY` (default 3) requests in flight per project, and at most `max(SPOOR_PUSH_CONCURRENCY,
SPOOR_DB_POOL_MAX - 2)` over all projects. The check runs after authentication and the role check (401 and 403 win) and
before body validation, so a refused request answers `busy` even when its body is invalid. An excess request is
answered at once with `503`, `Retry-After: 5` and `{"error":"busy", …}`. It is 503 and not 429 because CLI ≤ 0.5.1 stops on
5xx but carries on at once after a 4xx. A request stays in flight until its handler returns, also when the client has gone away.

Writes through these endpoints always carry `via='cli'` and `client_name` from the `User-Agent`
(`spoor-cli/0.1.0`, sanitised like the MCP client name). Shared targets are impossible: every lookup is scoped to
the token's project ([data-model.md](data-model.md) §0), so a `spoor_id` of a shared or other project's item is
ignored for matching (warning `foreign_spoor_id`) and never updated.

### 7.3 Push

```json
POST /p/acme/api/push
{ "space": "decisions", "source_path": "docs/adr/0007-use-postgres.md",
  "content": "---\nadr: 7\n…\n---\n# …", "base_revision": 3, "force": false }
```
Response 200:
```json
{ "status": "updated", "handle": "ADR-0007", "spoor_id": "uuid", "space": "decisions", "revision": 4,
  "number": 12, "adr_number": 7, "renumbered": null, "warnings": [] }
```
- `status`: `created | updated | unchanged` (identical content is a no-op and returns the current revision).
- `renumbered`: `{from:7, to:15}` when the number was taken by another item; the CLI renames the file and sets `adr:`.
- `warnings`: `{code:"number_mismatch", file:7, item:8}`, `{code:"unresolved_supersedes", ref:"ADR-0003"}`,
  `{code:"supersede_conflict", ref:"ADR-0003", superseded_by:"ADR-0005"}` (the file's `supersedes`, or its `Superseded by`
  line, names an item that another item already supersedes; the file is saved without that edge),
  `{code:"ambiguous_ref", ref, candidates}`, `{code:"foreign_spoor_id"}`, `{code:"status_kept_superseded"}`,
  `{code:"source_path_updated", from}`, `{code:"embedding_pending"}` (the embedding is deferred: the request header, an
  `adr/import` of more than 10 files, or a failed embed; the `embed-pending` job fills it).
- `adr/import` only: `{code:"edges_deferred"}` (pass 2 was skipped on request; send the file again without
  `Spoor-Import-Edges`) and `{code:"edges_failed", error, message}` (pass 2 failed for this file; `error` is the API code, or
  `internal` for an unexpected error, with `message` `Internal error.` or `not processed` when the 3-error limit was reached; the
  file needs one more request). Clients ignore warning codes they do not know.
- Sending content again that equals the stored item is `unchanged` with the same `spoor_id`, `handle` and `revision`
  and creates no revision, but the edge work of an `adr/import` file still runs (edge inserts are idempotent, a supersede of
  an item this file already supersedes is a no-op). That is how deferred edges are applied.
- **Lost renumber answer.** A file without `spoor_id` that matches by `source_path` an ADR whose `renumbered_from` equals the
  file's number (file name, `adr:` or H1) and whose `adr_number` differs gets `renumbered: {from, to}` again, with status
  `unchanged` or `updated`, instead of `number_mismatch`. A client that lost the answer of the creating request (timeout,
  killed process) then renames the file when it sends it again.
- Matching, fast-forward rules, what a push applies, `supersedes` and `drafted_from` frontmatter: [data-model.md](data-model.md) §7.
- `409 pushed_over_spoor_edit` with `details:{current_revision, edited_by, via}`; nothing written except `push_conflict_at`
  (shown in the review queue). `force:true` writes anyway and records `change='push'` with `data.forced=true` in the audit row.
  The server cannot tell an agent from a human, so the CLI only sends `force` after an interactive TTY confirmation, and no
  agent-facing text names the command.
- `409 already_drafted` with `details:{handle, adr}`: the push would create a second ADR drafted from the same memory; nothing written.
- `409 source_path_taken`: a rename would move the item onto a path another item holds.
- `source_path` must be repo-relative: an absolute path (leading `/` or `\`), a drive letter, a leading `~`, a `..` segment or NUL is 400 `invalid_input`
  (in `adr/import` a per-file `invalid_input`); a leading `./` is dropped.
- Content is parsed server-side with the shared frontmatter schema; frontmatter errors are 400 `invalid_input` with `details.issues`.
  The body of the request is the **file as text**, so the server (not the client) decides titles, slugs and extras.

### 7.4 Live agent sessions (**new**, 0.9)

What agent sessions report about themselves right now, for the project's Live page. Telemetry, not content: it is
not in the request log, the audit log, exports or backups ([data-model.md](data-model.md) §4).

**`POST /p/:slug/api/live`**: one event of the CLI reporter ([cli-and-hooks.md](cli-and-hooks.md) §5.5). Auth: bearer,
any valid project token, any role (a read-only token reports too). Answer: `204` with no body.

```
{ v:1, session_id, event, ts,             // ts: ms since the epoch at the start of the hook
  client, detail:boolean,                 // detail: sent by the full hook block
  model?, effort?, title?, agent?:{id, type?},
  prompt?, tool?:{name, target?},
  skills?:[{name, by:"model"|"user"}], continued?:boolean }
```
`event` is `session_start`, `prompt`, `tool`, `turn_end`, `waiting`, `agent_stop` or `session_end`. Unknown keys are rejected
(`liveEventSchema` in `@spoor/shared`).

**Wire `v:2` (0.11).** The same endpoint also takes `v:2`, which is `v:1` plus the optional fields below; `v:1` is
unchanged and stays accepted. A malformed `v:2` event is 400 `invalid_input`.
```
{ v:2, ...the v:1 fields,                 // event may also be agent_start or tool_end
  tool_use_id?, prompt_id?,               // 64 characters each
  agent?:{id, type?, model?, model_source?:"requested"|"resolved"|"transcript"|"inherited"|"meta",
          parent_id?},                    // parent_id: agent_start only, the spawner's id from the meta file
  requested_model?,                       // tool (PreToolUse) of an Agent call: tool_input.model, the alias asked for
  spawned_agent_id?,                      // tool_end of an Agent call: the subagent it started
  duration_ms?, outcome?:"ok"|"error"|"interrupted",   // duration at most 1 day (86 400 000 ms)
  background?:true,                       // tool_end of an Agent call that launched a background agent: no duration is sent
  spoor?:{op, outcome, duration_ms?, size?},           // op matches [a-z][a-z0-9_]{0,31}; size in tokens, at most 1e7
  background_tasks?:[{type, status, name?}] }          // at most 8; type and status 24 characters, name 64
```
- `agent_start` is SubagentStart, `tool_end` is PostToolUse or PostToolUseFailure of an `Agent` or Spoor tool.
- `background: true` marks the `tool_end` of a background launch (`async_launched`): the hook's `duration_ms` is the launch,
  so it is left out, the server stores `data.background = true` and a client draws no duration bar from the event; the
  run is the spawned agent's own events (`agent_start`, its tools, `agent_stop`). A CLI sends `v:2` only to a server it
  saw at 0.11 or later and answers a 400 with `v:1` (cli-and-hooks.md §5.5).
- Never on the wire: a Spoor call's hits, handles or query, a command, a task description, a subagent's task text or a
  tool result. A subagent's parent is derived by the server from the spawn call; the optional `agent.parent_id` and the
  `tool_use_id` of an `agent_start` come from the sub-agent's meta file and only make the link exact at start. `requested_model` is
  the alias of an `Agent` call, kept on the call's row (`data.requested_model`) and given to the child once the spawn is linked
  (`requested`). A linked child no source named gets the spawner's model, for the main agent the session's, as `inherited`.
- `prompt` stays the excerpt for the session card only; the event history keeps a turn marker without text.
- The history of a session is a ring of `LIVE_EVENTS_MAX` (2000) events, the oldest tool events dropped first
  ([data-model.md](data-model.md) §4 `live_events`). Both versions append to it, in the transaction of the session
  statement; an event the session statement refuses (403 `live_disabled`, a new session over the owner's 20) adds
  nothing. `v:1` events are stored with what they have (no ids, durations or models).
- For an `Agent` call's `tool_end`, `agent` names the spawned subagent (`agent.id` = `spawned_agent_id`) and its
  `model`; the spawning agent is the one of the call's `tool` event (same `tool_use_id`). A `tool_end` that carries
  `spoor` is stored as a `spoor` event (operation, outcome, duration, size).
- Nothing about an event is written to the request log or the audit log. There is no read API for the history yet.
- **Spoor calls and the request log (read-only).** A `spoor` event is matched, in the same transaction, to the
  `request_log` row of the same token and operation (`spoor_<op>`, surface `mcp`) within 5 s of its `ts` that no other
  live event has claimed. The match is unique from both sides: only when exactly one such row exists, and no other
  unmatched `spoor` event of that token and operation (any session of the project) lies within 5 s of that row, the event stores `matched_request_id` and copies
  `hits` (the row's handle count), `handles` (at most 10) and the row's `outcome` into its `data`; `stats.hits` counts
  the handles of matched `search` calls and `stats.handles_used` those of matched `get` calls. None or several
  candidates leave the event unenriched, never guessed. The hook's event can arrive before the call's log row is
  written, so the match is retried: on the end of a turn (`turn_end`) and by `LiveService.enrichSession`, which
  `GET /projects/:slug/live/:sessionId/events` (below) calls on every read (so the late match runs there and at
  `turn_end`, not on the polled `GET /live`). Both paths lock the session row first and then the project's advisory
  lock, so a report and a read of one session cannot deadlock; each attempt covers the newest 10 unmatched `spoor` events younger than 30 s. `request_log`
  is only read: no UPDATE, no column, no session identity in it.
- **Statement budget per event.** An ordinary event is the session upsert (1), the history insert with the counter
  update (1) and, for ring overflow, a delete (1), plus the `settle` reads and writes only for `agent_start`,
  `Agent` spawn and result events (a read of the session row, at most one update of it, the spawn reads and one
  update per link). A `spoor` event and a `turn_end` add the match: 1 select of the unmatched events (the end when
  there are none), then for each (at most 10) 1 candidate select and, on a match, 1 update, under a per-project
  advisory lock. An `inject` is 1 select and the append (2). The 600 events per minute per token limit and the cap of
  20 live sessions per owner and project bound the rest; `live_events_project_idx` serves the `live.enabled` delete and
  `live_events_matched_idx` (unique, partial) the claim check.
- The 4 KB body limit and every v:1 limit apply to `v:2` too.

- Limits: body at most 4 KB (413 `payload_too_large`); `session_id` matches `[A-Za-z0-9_.:-]{1,128}`; `model` 80
  characters, `effort` 16, `title` 80, `prompt` 160, `tool.name` 80, `tool.target` 120, a skill name 120, `agent.id` and
  `agent.type` 64, `client` 40; at most 5 skills. Anything else is 400 `invalid_input`. The server strips control
  characters, replaces half a surrogate pair with U+FFFD and cuts every line again before storing it.
- Owner: a row belongs to `u:<user id>`, or `t:<token id>` for a service token, and is unique on project, owner and
  `session_id`. A token therefore cannot touch the session of another owner, whatever `session_id` it sends.
- Order: `ts` is capped at the server's clock. State, current tool and prompt change only when `ts` is not older than
  what the row already shows; counters always apply.
- Main state: `prompt` and a main-session `tool` mean working; `turn_end` and `waiting` (the session stands at a
  permission dialog or the idle prompt) mean waiting for input, and `waiting` is not counted as a turn. An event with
  `agent` changes only that subagent's entry (`type`, tool, target, time) and the counters. The entry follows the event
  clock as well: a `tool` event older than the entry changes nothing but the counters, and `agent_stop` replaces the
  entry with a marker of the stop, so a late `tool` event of a stopped subagent does not bring it back (only one with a
  later `ts` does, and a stop older than the entry is ignored). At most 16 entries, markers included, are kept, the
  oldest dropped.
- Counters: `spoor_calls` counts `tool` events whose name starts with `mcp__spoor__`; `turns` counts `turn_end` without
  `continued`; a skill is counted as from Spoor when its name matches `^(spoor:|mcp__spoor__)`, else as other. The same
  skill name again within 5 s is one use. The first ten distinct skill names are remembered.
- End: `session_end` sets the session ended. Only a `session_start` or `prompt` with a later `ts` reopens it, keeping
  its counters and start time; any other event on an ended row adds to the counters only. `session_end` and `agent_stop`
  never create a row.
- 403 `live_disabled` when the project's `live.enabled` is off: nothing is written. The statement that writes the row
  reads the setting itself, under a share lock on the project row, so an event in flight while an admin switches the
  setting off is either written before the rows are deleted or refused.
- 429 `rate_limited` above 600 events per minute and token (counted in memory, per server process).
- An owner has at most 20 live sessions per project. A new session beyond that is ignored and still answered 204, so
  nobody else is affected.
- A server older than 0.9 answers 404 `not_found`, as for any unknown bearer path.

**`GET /api/v1/projects/:slug/live`**: cookie, every member of the project (`live.read`); 403 on `_shared`.
`Cache-Control: no-store`. `LiveResponse` in `@spoor/shared`:

```
{ enabled, now, timeout_s, live_count, working_count,
  sessions: [{ id, kind:"hooks"|"mcp", status, user:{id,name}|null, token_name,
    client, model, effort, title, prompt, detail,
    tool:{name,target}|null, agents:[{id,type,tool,target,at,model,model_source}],
    turns, spoor_calls, skills_spoor, skills_other, skill_names,
    spoor_line:{search,get,writes,tokens}|null,
    started_at, last_seen_at, ended_at }] }
```

| `status` | condition |
|---|---|
| `ended` | the session reported its end |
| `lost` | not ended, no event for `timeout_s` (1800 s): the client was killed without an end event |
| `working` | the main session works or a subagent reported within 180 s, and the last event is at most 180 s old |
| `quiet` | the main session works, but nothing was reported for 180 s |
| `idle` | otherwise: waiting for input |

- `sessions`: every live session (working, quiet, idle), then the newest `max(1, 5 − live)` finished ones (ended or
  lost), newest first. Live sessions come in an order that holds while they run, so the cards of a polling page stay in
  place: `hooks` sessions by `started_at`, newest first, then `mcp` cards by `id`; neither the status nor the last
  event decides. `live_count` and `working_count` count the live ones; `live` here includes the `mcp` cards. A lost
  session beyond the finished ones that are kept is gone 24 hours after its last event (data-model.md §4).
- `now` is the server clock the times are measured against. `enabled: false` (the setting is off) answers no sessions.
- `detail: false` on a `hooks` session: its repo's hook block predates the reporter, so only start and turn end are known.
- `kind: "mcp"`: a client without hooks. The card is derived at read time from the request log (`surface = 'mcp'`, the
  last 1800 s), one per token and client name: `spoor_calls` is the number of calls, `skills_spoor` the skill reads
  (`resources/read`, or `spoor_get` of a `K` handle), `tool.name` the last operation; model, effort and prompt are null.
  It is `working` while the last call is at most 180 s old, else `idle`, and is never stored or shown as ended. A token
  that reported through hooks in that time has no such card: its calls are counted by its hook sessions, client-side,
  because an MCP request carries no session id.

- 0.11, what a card gets and what it does not (the list answers are polled every 5 s, so they must not grow with the
  history): `agents[]` still lists only running subagents (not stopped, reported within 180 s) and gains `model` (the
  best source's model, null = "model not reported") and `model_source` (`requested`, `resolved`, `meta`, `transcript` or
  `inherited`; null with the model); `spoor_line` is `{search, get, writes, tokens}` from the session's counters
  (calls of `spoor_search` and `spoor_get`, successful writes, tokens injected by tool results, digest and recall;
  `tokens` is characters / 4) and null while all four are 0 and on `mcp` cards. Stopped subagents, `parent`, the full
  counters, lanes and events are only in the detail answer below.

**`GET /api/v1/projects/:slug/live/:sessionId/events?after=<id>`** (0.11): cookie, `live.read` (every member, as for the
cards); 403 on `_shared`; `Cache-Control: no-store`. `:sessionId` is the `id` of a `hooks` session of the list. 404
`not_found` when it is no live session of this project: another project's session id (also when the caller is a member
of both), an unknown one, a malformed one, or an `mcp:` card id (those have no history). `after` is an event id (digits
only, below 2^53; 400 `invalid_input` otherwise); without it the page starts at the oldest stored event. `LiveEventsResponse`
in `@spoor/shared`:

```
{ enabled, now, timeline, next_after, truncated,
  session: { ...the card's fields except agents and spoor_line,
    agents: [{ id, type, model, model_source, parent, linked, started_at, stopped_at, at, tool, target, running }],
    stats: { ops:{<op>:n}, errors, writes, tokens_injected:{tool,digest,recall}, hits, handles_used, dropped, refused, events },
    lanes: [{ kind:"workflow"|"background", type, name, status, first_at, last_at }] } | null,
  events: [{ id, ts, kind, agent_id, parent_agent_id, tool_use_id, name, target, model, model_source,
    duration_ms, outcome, data }] }
```

- `events`: at most 500 (`LIVE_EVENTS_PAGE`) with an id above `after`, **ordered by id**, the arrival order. An event
  can arrive after a later one (hooks run asynchronously), so ids do not follow time: **a client sorts what it holds
  by `ts`, then `id`**, and a late event inside the window it already drew is placed locally; it does not refetch. A
  client polls with `after = next_after` every 5 s. `next_after` is the last returned id, or the `after` given when
  the page is empty (null if there was none). `truncated: true`: more events wait beyond this page, ask again at once.
  The ring (data-model.md §4) deletes old tool rows, never rows with an id above the cursor, so an `after` never skips
  a stored event.
- `kind` is one of `session_start`, `prompt` (a turn marker, no text), `tool`, `tool_end`, `agent_start`, `agent_stop`,
  `waiting`, `turn_end`, `spoor`, `inject`, `session_end`. `agent_id` null is the main agent. `parent_agent_id` is set
  only on an `agent_start` whose spawn is known (`data.link` `exact` or `unique`). `data` holds what the kind adds:
  `size`, `spawned_agent_id`, `background_tasks`, and for a Spoor call matched to its request-log row `hits`, `handles`
  (at most 10) and `outcome`; for `inject` `via`, `items`, `tokens`. Never a prompt, a result, or a query.
- `session.agents`: every subagent entry the session keeps (at most 16, stopped ones included), by start. `parent` is
  the spawning agent (null = the main agent) and only meaningful when `linked` is `exact` (the `Agent` call's result
  named the agent) or `unique` (one candidate); `linked: null` is "origin unknown" and `parent` is null too.
  `started_at` is null for an agent known only through its tool calls; `stopped_at` is null while it runs.
  `running` is false for a stopped agent, one silent for 180 s, and for every agent of an ended or lost session.
- `session.stats`: the stored counters with every key present (0 when missing) and `events`, the rows stored now.
  `hits` and `handles_used` are the handles of Spoor calls matched to the request log, so a call that could not be
  matched uniquely is in `ops` but not in them. `errors` counts failed Spoor calls only (a failed `Agent` call is not
  one); the counters are summed as bigint.
- `session.lanes`: coarse lanes for work no hook reports exactly, read from the `background_tasks` lists of the
  session's `turn_end` and `agent_stop` events: one per task `type` and `name` (`kind: "workflow"` for type
  `workflow`, else `background`), with the first and last time a list named it and the status in the last list. No model
  and no exact start or end.
- `timeline`: false when no stored event carries a 0.11 field (a `tool_use_id`, a `prompt_id`, or the kinds
  `agent_start`, `tool_end`, `spoor`): the session was reported on wire `v:1` (or predates the history). Then
  `events` is empty and the UI says "timeline needs `spoor init` (0.11)"; the session is still well-formed. The CLI
  sends `v:2` only when the checkout's `.claude/settings.json` holds the 0.11 reporter entries (`SubagentStart` and the
  `PostToolUse` group, cli-and-hooks.md §5.5), so a CLI upgraded before `spoor init` reruns still reports `v:1` and
  this flag stays false. A new 0.11 session reads as false until its first prompt or tool call.
- `enabled: false` (the setting is off): `session` null, no events, `timeline` false; no session row is read then.
- Before it reads, the call retries the read-only request-log match of the session's recent unmatched Spoor calls
  (`LiveService.enrichSession`, §4.1), bounded as there; a failure of that step does not fail the read.

**`GET /api/v1/live`** (0.10, design embedding-providers.md §21): cookie, any logged-in user; `Cache-Control: no-store`.
The live sessions of every project where the caller holds `live.read`: the projects they are a member of, every project
for an instance admin; never `_shared` (no `live.read` there, and no token reports to it). `LiveAllResponse` in
`@spoor/shared`:

```
{ projects: [{ slug, name, live: LiveResponse }] }
```

- `projects` is ordered by slug; each `live` is exactly what `GET /projects/:slug/live` answers for that project
  (a project with `live.enabled` off has `enabled: false` and no sessions).
- A project without a live session (`live_count` 0: nothing running, MCP cards included) is left out unless `?all=1`,
  which lists every readable project. A user without such a project gets `{projects: []}`.
- The number of queries does not grow with the projects: the live rows, the MCP cards and the finished rows of all of
  them are read with one query each.

## 8. Review queue

Role: read `V` (or `any` for `_shared`); actions `E` (hard delete `PA`; shared `IA`/`SE`). Library pages are never listed in any section or count; bulk archive of an authorised library ref is allowed only for holders of `item.write` and `library.write` (a viewer with the flag is `forbidden`). Semantics:
[cleanup-and-jobs.md](cleanup-and-jobs.md) §6.

| method | path | response |
|---|---|---|
| GET | `/api/v1/projects/:slug/review` | `{counts:{stale, archived, expiring, conflicts, duplicates, push_conflicts}}` |
| GET | `/api/v1/projects/:slug/review/:section` | `section` = `stale | archived | expiring | conflicts | duplicates | push_conflicts`; `{items:[…], next_cursor}`. Row = `ItemSummary` plus: stale → `days_to_archive`, `used_since_stale`; archived → `archive_reason` (already on the summary), only the last 30 days; expiring → `expires_in_s`; conflicts → `{edge_id, a:ItemSummary, b:ItemSummary}` instead (on `_shared` only edges whose two ends are shared); duplicates → `{pair_id, cos, created_at, new:ItemSummary, existing:ItemSummary}` instead (`DuplicateReviewRow`), open pairs newest first; push_conflicts → mirrored items with `push_conflict_at` set, plus `edited_by` of the Spoor edit |
| GET | `/api/v1/projects/:slug/decisions/undrafted` | `?since=<ISO>&mine=true|false` (default `false`: every member's). The cookie twin of the bearer list (§7.2) for the review queue's "Undrafted decisions" tab: 200 `{items:[{handle, spoor_id, title, body, tags, anchors, confidence, created_at}]}`, decision memories created in the last 14 days (the floor of `since`) that no non-superseded ADR was drafted from, oldest first, at most 200. Read-only for every member (`V`). Types: `UndraftedDecisionsResponse` in `@spoor/shared` (review-log-phase5 gap a) |
| POST | `/api/v1/projects/:slug/review/duplicates/:pair_id/dismiss` | **new** (0.7). "Not a duplicate": `E`. 200 `{pair_id, dismissed_at, dismissed_by}` (`DuplicateDismissResponse`); stores `dismissed_at`, `dismissed_by` and the label, audit `review.duplicate_dismissed` on the new item. A pair already dismissed is returned unchanged (no second audit row). 404 `not_found` for a pair of another project or no such pair. "Keep new" / "Keep existing" use `POST …/items/:ref/supersede` with `new_id` (§5) |
| POST | `/api/v1/projects/:slug/review/bulk` | `{action:"verify"|"archive", refs:[…≤100]}` → 200 `{done:[handle], skipped:[{handle, reason}]}`. One transaction and one audit row per item, in request order; a skipped ref is never an error. `reason`: `not_found`, `ambiguous_id`, `read_only_space` (a shared ref from a project), `archived` (verify: restore first), `already_archived` (archive), `wrong_space` (verify of a library page; an authorised library ref is skipped, never an error). `handle` is the ref as sent when it did not resolve. Schemas: `reviewBulkRequest`, `ReviewBulkResponse` in `@spoor/shared` |

Individual actions reuse §5: **Verify** `POST …/verify`, **Edit** `PATCH`, **Supersede** `POST …/supersede`,
**Archive now** `POST …/archive`, **Restore** `POST …/restore` (with `promote_to_fact` when required),
**Promote to fact** `PATCH {type:"fact", revision}`, **Delete** `DELETE`, **Remove relation** `DELETE /edges/:id`,
**Verify both** two `verify` calls through `bulk`. "Supersede one" on a conflict is `supersede` on the loser with
`new_id` = the winner, offered only when both ends are in the same project (a project item that conflicts with a shared
item can only be superseded by another project item, or the relation removed). A push conflict is resolved by a human
running `spoor adr push --force <file>` (or `docs push`) or by bringing the repo file in line with Spoor and pushing.

## 9. Export and import

| method | path | role | notes |
|---|---|---|---|
| GET | `/api/v1/projects/:slug/export` | PA, IA (shared: IA) | `200 application/zip` (library pages go to `library/<slug>.md`; the format stays `spoor-export/1`), `Content-Disposition: attachment; filename="spoor-<slug>-<YYYYMMDD>.zip"`. Layout and manifest: [data-model.md](data-model.md) §8. `?history=0` leaves out `revisions/` and `audit.jsonl` and sets `manifest.history=false` (smaller, history not kept; import synthesises one revision per item). Built on the request thread inside one REPEATABLE READ transaction, with caps: more than 200 MB uncompressed (the same as the import cumulative cap, so every export re-imports), or an entry over 5 MB, or more than 20,000 entries → 413 `payload_too_large` with `hint` to use `history=0`; one import or export at a time per instance (503 `busy`) |
| POST | `/api/v1/projects/import` | IA | `multipart/form-data`: `file` (zip), `slug`, `name`, `remap_ids` (`true|false`). Creates a new project from the archive |
| POST | `/api/v1/projects/:slug/import` | PA, IA (shared: IA) | multipart: `file`, `remap_ids`. The target must be empty (409 `project_not_empty`), except for manifest-less archives, which may target a non-empty project. An archive that contains library pages also needs `library.write`; the rows are normalised and refused edge kinds are dropped and listed ([data-model.md](data-model.md) §8) |

Import response 200:
```json
{ "project": { "slug": "acme" },
  "counts": { "items": 57, "revisions": 133, "edges": 41, "audit": 220 },
  "remapped": false,
  "appended_revisions": ["m12"],
  "dangling_edges": [ { "from": "m3", "dst_ref": "shared:style-guide" } ],
  "notes": ["Repo files carrying the old spoor_id no longer match."] }
```
Errors: 413 `payload_too_large` (50 MB) and `zip_limits`, 422 `invalid_archive` (bad name, bad UTF-8, bad
manifest, CRC-32 or size mismatch; `details.issues`), 409 `id_collision` (without `remap_ids`; no ids and no
count in the body, since they would tell whether chosen uuids exist in projects the importer cannot see), 503 `busy`. One
transaction: all or nothing. Hardening rules: [auth-and-security.md](auth-and-security.md) §9. Imported history is
marked, never attributed to live users ([data-model.md](data-model.md) §8 step 3). The import is audited as
`project.import` with the real importer.

## 10. Audit log and jobs

| method | path | role | notes |
|---|---|---|---|
| GET | `/api/v1/projects/:slug/audit` | V (members), IA; for `_shared`: any | filters `action=` (repeat; a value ending in `.` is a prefix, e.g. `item.`), `item=<ref>`, `actor=<label substring, case-insensitive>`, `via=`, `since=` (inclusive), `until=` (exclusive); cursor on `id desc`. Row `{id, at, actor:Actor, action, item_handle, item_id, summary, data}`; items deleted since keep their handle. `item` resolves inside this project only; a handle that no longer resolves matches the rows' handle snapshot (snapshots are relative to the row's project: plain `m1` in `_shared`, like its item pages); any other unresolved ref returns an empty list |
| GET | `/api/v1/audit` | IA | instance-level rows (`project_id IS NULL`: users, invites, projects), same filters except `item` (400) |
| GET | `/api/v1/projects/:slug/jobs` | PA, IA | `{embedding:{model, target, remaining, target_pending, target_total, parked, providers_enabled}, runs:[{name, started_at, finished_at, status, stats, error}] }` (last 20 runs for the project: `reembed`, `cleanup`). 0.10: `parked` counts the parked chunks of the active and target models (as `GET /projects/:slug`; the settings panel polls this route during a re-embed); `providers_enabled` lists the assignable model tags (an enabled model on an enabled provider), no longer provider names |
| GET | `/api/v1/jobs` | IA | `{scheduler:{enabled}, jobs:[{name, every_s, last_run_at, last_status, last_error, locked_until, locked_by, running_here}], recent:[job_runs, last 50]}`; `locked_until` is null while the lease is free |
| POST | `/api/v1/jobs/:name/run` | IA | **new** (deviations.md G1). Starts any registered job (`cleanup`, `embed-pending`, `reembed`, `purge-ephemeral`, `resource-sample`, from 0.8 `backup` and `exports`, from 0.10 `embedding-probe` and `ollama-pull`, and from 0.11 `link-scan` and `link-judge`) now: takes the lease at once, skipping the due check but never running a job twice. 202 `{name, started:true}`, or 200 `{name, started:false, reason: disabled\|running\|stopped}`; unknown name 404. Audited at instance level as `job.run` |

Audit `data` never contains secrets or bodies.

### 10.4 Instance status (**new**, 0.7)

| method | path | role | notes |
|---|---|---|---|
| GET | `/api/v1/status` | IA | `Cache-Control: no-store`. Read-only, secret-free snapshot for the `/admin/status` page: `{instance:{version, public_url, started_at, uptime_s, node, platform, hostname, jobs_enabled}, embedding:{default:{name, model, variant, dims, tag, max_input_tokens}, models:[{tag, label, provider, kind, model, dims, remote, state, health:HealthJson\|null}], providers:[{id, kind, enabled, state, status:{checked_at, reachable, version, error}\|null}], default_unusable, projects_on_disabled_model:[{slug, name, model}], ollama:[{provider, reachable, version, checked_at, error, models:[{name, enabled, present}], loaded:[{name, size_vram, expires_at}], pulls:[PullJson]}], pull_active, local_threads, chunks:[{model, dims, chunks, pending, parked}], projects_by_model:[{model, projects, reembedding}]}, records:{projects, users, users_active, memberships, tokens_active, web_sessions, items:{<space>:{<lifecycle>:n}}, items_total, revisions, edges, chunks, chunks_pending, audit_rows, request_log_rows, job_runs}, database:{version, name, size_bytes, connections, extensions:[{name, version}], tables:[{name, bytes, rows_estimate}], pool:{max, total, idle, waiting}}, runtime:{rss_bytes, heap_used_bytes, heap_total_bytes, external_bytes, load_avg, cpus, system_memory_bytes, system_free_bytes, mcp_sessions}, update:{latest, available, url}\|null, backups:{enabled, available, reason, last_good_at, next_due_at, overdue}\|null}`. `backups` (0.8) is the backup module's line; `overdue` (scheduled backups on and the newest verified backup, or before the first one the last settings change, older than twice the cadence) is the page's warning. `update` is the update check's cached answer (operations.md "Update check"): the newest stable release, whether it is newer than this server, and its release notes on GitHub; null while `SPOOR_UPDATE_CHECK=off`, before the first answer or after failures. Counts are exact except `tables[].rows_estimate` (`pg_class.reltuples`); `projects` excludes `_shared`; `connections` counts `pg_stat_activity` rows of this database. Embedding (0.10, [embedding-providers.md](embedding-providers.md) §10.2 and §11.2): `models` are the enabled models of enabled providers (0.9.1's `providers` list, now per model, with `state` and `health` as in §14); `providers` the configured providers with their state (`ok`, `disabled`, `env_conflict`, `secret_unavailable`) and last probe or saved-config test; `default_unusable` whether the instance default cannot embed right now; `projects_on_disabled_model` the projects whose settings name a model or provider this instance does not enable (they keep their active model, FTS only for new chunks); `ollama` one entry per Ollama provider (configured models marked present or not, the server's other models with `enabled: false`, the loaded models, the open pulls); `pull_active` tells the page to poll `GET /api/v1/embedding/pulls?open=true` every 2 s while it is true; `chunks[].parked` counts parked chunks |
| GET | `/api/v1/status/usage?range=24h\|14d` | IA | **new** (0.7, ADR-0033). `Cache-Control: no-store`. The `/admin/usage` page, refetched every 60 s. `range` (default `24h`) picks the resource chart window; any other value or unknown parameter is 400 `invalid_input`. `{generated_at, window:{days, from, to}, totals:{requests, reads, writes, searches, errors, people, tokens, clients, projects, revisions, items_created}, per_day:[{day, reads, writes, searches, people, tokens, revisions, items_created}], by_project:[{slug, name, reads, writes, last_at}], by_operation:[{operation, surface, kind, requests, errors, avg_ms, p95_ms}], by_client:[{client, requests, people}], by_surface:[{surface, reads, writes}], resources:{range, bucket_s, interval_s, from, to, samples, last_sample_at, host, pool_max, cpus, points:[{at, <metric>…}], metrics:{<metric>:{current, min, max}}}}`. Traffic comes from `request_log` (agent MCP and CLI calls only, not web UI use) over the last 14 UTC days, today included; `per_day` has all 14 days, zeros included. `searches` counts `spoor_search`; `people` counts distinct `actor_user_id`, or `actor_label` for service tokens; `errors` counts outcomes other than `ok`; `client` is the client name without its version (`claude-code`), null when none was sent. `revisions` and `items_created` count `item_revisions` and `items` rows of every surface, web included. `by_project` lists at most 100 projects, `by_operation` 50, `by_client` 30, busiest first. Metrics: `cpu_percent` (process, percent of one core), `load_avg_1`, `rss_bytes`, `heap_used_bytes`, `event_loop_delay_ms` (p99), `db_size_bytes`, `db_connections`, `pool_total`, `pool_waiting`, `mcp_sessions`, `embeddings_pending`. `points` are gap-free buckets (96 × 15 min for `24h`, 168 × 2 h for `14d`); a point is the average (CPU, load) or the maximum (the rest) of its samples, null when it has none. `current` is the newest sample in the window; `min` and `max` are over the raw samples; all null without samples (`SPOOR_JOBS=off`, or a fresh instance) |
| GET | `/api/v1/status/update` | IA | **new** (0.7; `updater` and `run` since 0.9). `Cache-Control: no-store`. `{update:{latest, available, url}\|null, updater, run}` (`UpdateStatusResponse`). `update` is the same value as `update` above, from the cached update check; the web shell's "Update available" notice polls the route hourly. `updater`: `{configured, reachable, can_update, reason, updater_version}`: whether the one-click update to `update.latest` could start now. Without `SPOOR_UPDATER_SECRET` it is `{configured:false, …}` and no call is made; otherwise the server asks the updater's status and preflight (5 s timeout each) and caches the answer 60 s per `latest`. `reason` is null or one of the updater's refusals (`docker_unreachable`, `docker_too_old`, `self_not_found`, `not_found`, `multiple_instances`, `leftover_previous`, `repo_not_allowed`, `tag_not_latest`, `version_unknown`, `not_newer`, `anonymous_volume`, `no_shared_network`), `updater_unreachable`, `updater_outdated` (a protocol this server does not speak), `backups_unavailable` or `update_running`. `run`: the last update run or null, as below |
| POST | `/api/v1/status/update/start` | IA | **new** (0.9, one-click update; [deployment.md](deployment.md) §3.1). Body `{version}` (`updateStartRequest`: `x.y.z`, the release the admin saw). No password re-entry: the updater itself only installs a newer official release. Refusals, in this order: 404 `not_configured`; 409 `stale_version` (not the newest release the server knows, or nothing newer); 409 `update_running`; 409 `backups_unavailable`; 409 `other_instances`; 409 `update_running` or 503 `busy` (another heavy operation holds the lock, §13); 502 `updater_unreachable`; 409 `updater_refused` with `details.reason` (a refusal above, or `updater_outdated`). Otherwise 202 `{run}` (`UpdateStartedResponse`) and the run goes on in the background: `pulling` (the updater pulls the image; the app works as usual), `draining` (scheduler and export task runner stopped, MCP sessions closed, the maintenance gate on, up to 30 s for requests in flight), `backing_up` (a `pre-update` backup, §13; when it fails the run ends `backup_failed` and nothing was changed), `applying` (the updater replaces the container; the server keeps polling it until the process is stopped; from `apply` on only an outcome the updater reports, or 5 minutes without the swap starting, ends the run, so an updater that answers with an error or restarts does not lift maintenance while its worker stops the container). A run that ends while this process lives is aborted: gate off, background work started again, lock released, `state:"failed"`. Audited at instance level: `instance.update_start` (the admin), then `instance.update` or `instance.update_failed` (system actor; `data` has `id, from, to, by, backup_id` and `error_code` or `warnings`), and `instance.update_warning` when the updater finished a successful update with warnings |
| GET | `/api/v1/status/update/run` | IA | **new** (0.9). `{run}` (`UpdateRunResponse`), `Cache-Control: no-store`. Answers while the maintenance gate of an **update** is on (not during a full restore), like `/healthz`, `GET /api/v1/me` and the web app's files (§13); it keeps the session and instance-admin guards, since the database stays up. `run` is null or `{id, from, to, by, state: running\|succeeded\|failed, phase: pulling\|draining\|backing_up\|applying, updater_phase, deadline_at, backup_id, started_at, finished_at, error_code, error, warnings}` (`UpdateRunJson`). `phase` is the last phase the server reached; `updater_phase` the updater's own as last read (`launching`, `stopping`, `starting`, `waiting`, `succeeded`, `rolled_back`, `failed`, `stuck`; null before `applying`); `state` is the outcome (a succeeded run may still show `updater_phase:"waiting"`, because the new server records success at its own start). `deadline_at`: when the updater gives up on the new container and rolls back. `backup_id`: the `pre-update` backup once written. `error_code` is a fixed code: `backup_failed`, `pull_failed`, `image_mismatch`, `pull_timeout`, `superseded`, `updater_unreachable`, `apply_timeout`, `deadline_passed`, `not_restarted`, `interrupted`, `unknown` (the updater did not answer after the restart), `internal`, a refusal reason, or the updater's `target_changed`, `worker_failed`, `swap_failed`, `crash_loop`, `exited`, `wrong_version`, `container_gone`, `health_timeout`, `state_lost`, `rollback_failed`, `resume_exhausted`; `error` is the server's own one-line text for it, never the updater's or Docker's. `warnings`: `updater_not_refreshed`, `tag_not_restored`, `previous_not_removed`. The run lives in `update-state.json` in `SPOOR_BACKUP_DIR` and survives the restart: the next start resolves an open one (this server runs `to` → `succeeded`; otherwise the updater's outcome; while the updater is still working on it the run stays `running`; `unknown` when the updater does not answer for 2 minutes). A finished run is checked against the updater (at most every 5 s, for 70 minutes) until the updater has an outcome for it: the new version fetches the updater's `warnings`, which come with the updater's own `succeeded` (audit `instance.update_warning` when there are any); a server of another version that finds `succeeded` records a rollback that came later; and a server that runs `to` but finds `failed` (an abort after `apply`, which cannot know whether the worker went on) records the success when the updater confirms it. `apply_timeout` therefore does not claim that nothing was changed. In the schema-newer mode (§11.2) this route answers 503 `schema_newer` like every API route and the file stays `running` |

### 10.3 Agent request log (ADR-0018)

| method | path | role | notes |
|---|---|---|---|
| GET | `/api/v1/projects/:slug/requests` | PA, IA; `_shared`: 403 | one row per MCP tool call and per bearer REST call except `GET /whoami`, last 14 days. Filters `kind=read\|write`, `surface=mcp\|cli`, `operation=` (exact), `actor=` (substring of the actor label, token name or client name, case-insensitive), `since=` (inclusive), `until=` (exclusive); cursor on `id desc`. Row `{id, at, kind, surface, operation, actor:{user_id, label, token:{id, name, prefix}, client_name}, space, memory_type, handles, query, outcome, duration_ms, data}` (`RequestRowJson`); `outcome` is `ok` or the error code (`not_found`, `forbidden_role`, `duplicate`, `http_<status>`, ...) |
| GET | `/api/v1/projects/:slug/requests/stats` | PA, IA; `_shared`: 403 | **new** (0.11). The request log aggregated for the statistics block of the request-log page. `Cache-Control: no-store`; no parameters (an unknown one is 400 `invalid_input`). `{window:{days:14, from, to}, totals:{requests, reads, writes, errors}, by_operation:[{operation, surface, kind, requests, errors}], by_outcome:[{outcome, requests}], by_surface:[{surface, requests, errors}], series:[operation…], per_day:[{day, requests, errors, operations:{<operation>:n}, groups:{search,get,context,other}, outcomes:{<outcome>:n}}], searches:{total, with_hits, hit_rate}}` (`RequestStatsJson`). Same permission as the list above (`requests.read`). Over the project's rows of the last 14 UTC days, today included; `per_day` has all 14 days, zeros included, with only the non-zero operations and outcomes. `by_operation` lists at most 50 rows (operation and surface, busiest first), `by_outcome` at most 30; `errors` counts outcomes other than `ok`. `series` is the 8 busiest operations (summed over surfaces) and `other` when more exist; `per_day[].operations` uses those names, the rest folded into `other`; `per_day[].groups` is `{search, get, context, other}` (context = digest and recall operations) counted over every operation of the day, before that fold, and is what the day chart draws. `searches` counts successful `spoor_search` rows (the only search operation of the log: the hooks use `GET /context` and `GET /recall`, and the web search writes no row); `with_hits` those whose row holds at least one handle (the log records the handles a search returned), `hit_rate` = `with_hits / total`, null without searches. No session identity: the log has none, so per-session numbers live in §7.4. Four to six grouped queries on the new index `request_log_project_at_idx (project_id, at)` (migration 0016) |

The dashboard (§4.1) reads the same table: every member gets `last_requests` and the per-day counts in `stats`; only PA and IA get `activity`, the newest 8 rows without query, handles or token ids.

## 11. `install.md` and health

### 11.1 `GET /p/:slug/install.md`

Public, no cookie, no token. `200 text/markdown; charset=utf-8`, `Cache-Control: no-cache`. Rendered from a template
with exactly these substitutions, all escaped: server URL (`SPOOR_PUBLIC_URL`), project slug, CLI version
(the server's own version), the current default digest budget, the memory mode (`memory.exclusive`, ADR-0015). No project name. It contains the placeholder `spr_…`
only as the string `<paste token>`: no secret, no per-user data. Unknown slug and `_shared`: `404 text/plain`. Outline:
[cli-and-hooks.md](cli-and-hooks.md) §9.

### 11.1a `GET /p/:slug/install.json` (**new**)

Public, secret-free, same substitutions as install.md. `200 application/json`:
`{ "version": "0.1.0", "server": "https://spoor.example.com", "project": "acme", "memory_exclusive": true,
   "mcp_json": { "mcpServers": { "spoor": { … } } }, "settings_json": { "permissions": { … }, "hooks": { … } },
   "gitignore": [".claude/settings.local.json", ".spoor/"] }`
— exactly the blocks of [cli-and-hooks.md](cli-and-hooks.md) §7.1, §7.2 and §7.4 with the literal server URL, slug and
version rendered in. `memory_exclusive` (boolean) only picks the variant of the `AGENTS.md` block, whose text `spoor init` renders itself. `spoor init` (run by `spoor login`) merges them into the repo deterministically, so no agent has
to reproduce JSON from a summarised web page.

### 11.2 `GET /healthz`

Public. One endpoint for probes:
```json
{ "status": "ok", "version": "0.1.0", "checks": { "db": "ok", "migrations": "ok", "embedding": "ok" } }
```
- `200` when the database answers, migrations are applied and the default embedding provider has loaded
  (`provider.ready()`). Otherwise `503` with `status:"starting"` (or `"unhealthy"` when `db` fails after startup)
  and the failing check as `"loading" | "failed"`. The body never carries error text.
- **Schema-newer mode** (0.9): when the database holds a migration this image does not know, the answer is `503`
  `{"status":"unhealthy","version":"…","checks":{"db":…,"migrations":…,"embedding":…,"schema":"newer"}}` for as long as
  the process lives. It is never `starting`, which the updater reads as a migration still running. The server then
  wrote nothing at startup; `/api/*` and `/p/*` answer 503 `schema_newer`, every other path a static HTML page (503)
  with the two ways out ([deployment.md](deployment.md) §4, [operations.md](../operations.md) §7). `checks.schema` is
  absent otherwise.
- The one-click updater polls this endpoint on the new container: `ok` with the target `version` (plus Docker's own
  health) ends its wait, `starting` extends its deadline ([deployment.md](deployment.md) §3.1).
- After the first success only the database is re-checked (`SELECT 1`, result cached 5 s). Concurrent probes
  share one ping, which counts as failed after 2 s, so a blackholed database or an exhausted pool reports
  `unhealthy` instead of hanging every probe (the pool's connect timeout is 5 s).
- A remote provider that is down does not make the instance unhealthy; search degrades to full text
  ([search-and-digest.md](search-and-digest.md) §4).
- While `starting`, every other route except `/healthz` answers 503 `starting` (JSON on API routes) with `Retry-After: 5`.

## 12. Route inventory (for the router test)

Every route below is built (the 501 stubs of deviations.md G16 are gone). Any path or method not listed here is a
JSON 404 `not_found`.

```
GET  /healthz                                     GET  /p/:slug/{install.md,install.json}
POST /p/:slug/device/code                         POST /p/:slug/device/token
GET  /p/:slug/api/{whoami,context,recall,decisions/undrafted,activity,pull}
POST /p/:slug/api/{push,adr/import,adr/push,docs/push,live}  ALL  /p/:slug/mcp
POST /api/v1/auth/{login,logout}                  GET|PATCH /api/v1/me      POST /api/v1/me/password
GET  /api/v1/instance                             GET  /api/v1/{jobs,audit,status}  POST /api/v1/jobs/:name/run
GET  /api/v1/status/{usage,update,update/run}     POST /api/v1/status/update/start
POST /api/v1/invites/{preview,accept}             GET|POST /api/v1/invites  DELETE /api/v1/invites/:id
GET  /api/v1/users  GET|PATCH|DELETE /api/v1/users/:id
GET  /api/v1/device/lookup                        POST /api/v1/device/{approve,deny}
GET|POST /api/v1/projects                         POST /api/v1/projects/import
GET|PATCH|DELETE /api/v1/projects/:slug           GET  …/:slug/{dashboard,context,audit,requests,requests/stats,jobs,export,resolve,search,graph,skills,live,live/:sessionId/events}
POST …/:slug/import                               GET|POST …/:slug/members  PUT|DELETE …/members/:userId
GET|POST …/:slug/tokens  DELETE …/tokens/:id
GET|POST …/:slug/links  PATCH|DELETE …/links/:id  POST …/links/:id/{approve,reject}  GET …/links/:id/tokens  PUT|DELETE …/links/:id/tokens/:tokenId   (0.11, §4.5)
GET|POST …/:slug/spaces/:space/items              GET|PATCH|DELETE …/:slug/items/:ref
POST …/items/:ref/{pin,unpin,verify,archive,restore,supersede}
GET  …/items/:ref/{revisions,revisions/:n,edges,related}  POST …/items/:ref/edges   DELETE …/:slug/edges/:id
GET  …/:slug/review  GET …/review/:section        POST …/review/bulk   POST …/review/duplicates/:id/dismiss   GET …/:slug/decisions/undrafted
```

Two-factor login and passkeys (§1.1):
```
POST /api/v1/auth/login/{totp,recovery,passkey,passkey/options}  POST /api/v1/auth/passkey{,/options}
GET  /api/v1/me/two-factor                        POST /api/v1/me/two-factor/reauth{,/passkey/options}
POST /api/v1/me/two-factor/totp/{setup,confirm}   DELETE /api/v1/me/two-factor/totp
POST /api/v1/me/two-factor/passkeys{,/options}    DELETE /api/v1/me/two-factor/passkeys/:id
POST /api/v1/me/two-factor/recovery-codes         DELETE /api/v1/users/:id/two-factor
GET|PUT /api/v1/two-factor/policy
```

0.8 (§13; built by the 0.8 backup slices. Built so far: `GET|POST /backups`, `PUT /backups/settings`, `PATCH|DELETE /backups/:id`,
`POST /backups/:id/verify`, `GET /backups/:id/projects`, `POST /backups/:id/projects/:projectId/{restore,exports}`,
`GET|POST /projects/:slug/exports`, `GET|DELETE /exports/:id`,
`GET /exports/:id/download`, `POST /backups/:id/{restore/prepare,restore}`, `GET /backups/restore-status`: all of
them):
```
GET|POST /api/v1/backups                          PUT  /api/v1/backups/settings   GET /api/v1/backups/restore-status
PATCH|DELETE /api/v1/backups/:id                  POST /api/v1/backups/:id/{verify,restore/prepare,restore}
GET  /api/v1/backups/:id/projects                 POST /api/v1/backups/:id/projects/:projectId/{restore,exports}
GET|POST /api/v1/projects/:slug/exports           GET|DELETE /api/v1/exports/:id   GET /api/v1/exports/:id/download
```

0.10 (§14):
```
GET  /api/v1/embedding/{config,pulls,failures,models/enabled}   PUT /api/v1/embedding/default
GET  /api/v1/judge{,/status}   PUT /api/v1/judge/{provider,settings}   POST /api/v1/judge/test   (0.11, §4.7)
POST /api/v1/embedding/{providers,models,retry,secrets/rekey}   GET /api/v1/live
PATCH|DELETE /api/v1/embedding/providers/:id      POST /api/v1/embedding/providers/:id/{test,probe,pulls}
PUT  /api/v1/embedding/providers/:id/default-model
PATCH|DELETE /api/v1/embedding/models/:id         POST /api/v1/embedding/models/:id/accept-digest
```

## 13. Backups, restore and export tasks (**new**, 0.8)

Design: BRIEF.md amendment "v0.8 Backups", ADR-0038 (bundle), ADR-0039 (full restore), ADR-0040 (settings and
retention), ADR-0041 (export tasks). Request schemas and response types: `packages/shared/src/api/backups.ts` (names
in brackets below). Every `/api/v1/backups*` route is **IA, cookie only** (`backups.manage`); a bearer token never
reaches them (§0.1), and MCP has no backup tools. `:id` must match `^\d{8}T\d{6}Z-(auto|manual|pre-restore|pre-update)$`
(`isBackupId`); anything else, and an id without a valid `backup.json`, is 404 `not_found`. `:projectId` is the
project's uuid inside the backup. Responses carry `Cache-Control: no-store`.

While a full restore runs (maintenance gate), every route except `GET /healthz` and
`GET /api/v1/backups/restore-status` answers 503 `maintenance` with `Retry-After: 5` (JSON on API routes, text
elsewhere). A one-click update (0.9, §10.4) uses the same gate with its own text ("An update is running") and lets
three things through instead, since it leaves the database alone: `GET /api/v1/status/update/run` (to its guards),
`GET /api/v1/me` (to its guard) and every GET outside `/api/` and `/p/`, which is the web app. A page load in the middle
of an update therefore gets the app and its progress dialog, not the word "maintenance". One heavy operation (backup, verify, full restore,
update) runs at a time across containers; a second one gets
503 `busy`. An update holds the lock from its start until the process is replaced, and makes a backup of kind
`pre-update` (kept like `pre-restore`: at least 14 days). Without `SPOOR_BACKUP_DIR`, or without usable pg client tools, every route that needs them answers 409
`backups_unavailable` with `details.reason` (`no_backup_dir | dir_not_writable | pg_tools_missing |
pg_version_mismatch`); `GET /api/v1/backups` and `PUT …/settings` still work.

### 13.1 Backups

| method | path | role | request | response |
|---|---|---|---|---|
| GET | `/api/v1/backups` | IA | | 200 `{status, settings, items}` (`BackupListResponse`). `status`: `{available, reason?, reason_message?, dir, free_bytes, pg_dump_version, server_version, last_good_at, next_due_at, overdue, running:{operation: backup\|restore\|verify\|update, backup_id, kind, started_at}\|null}`. `settings`: the stored `BackupSettings` with defaults filled in. `items`, newest first: `{id, kind, created_at, size_bytes, pinned, verified_at, spoor_version, migration:{count, last_tag}, pg_server_version, projects, projects_skipped, restorable, protected}` (`BackupItemJson`); `restorable` is false when the backup has more migrations than this server; `protected` is true when pruning keeps it whatever the tiers say (manual, pinned, a pre-restore or pre-update younger than 14 days, the newest verified). Directories without a valid `backup.json` (and `.tmp/`) are never listed. Works when backups are unavailable (`status.available: false`) |
| PUT | `/api/v1/backups/settings` | IA | `BackupSettings`: `{enabled?, time_utc?, tiers?, project_archives?}`; missing fields take the defaults (`false`, `"03:00"`, `[{every:"24h",keep:3},{every:"7d",keep:2}]`, `true`). `time_utc` `HH:MM` UTC; `tiers` 1 to 3, `every` one of `24h\|48h\|7d`, each at most once, `keep` 1 to 90 | 200 `{settings, next_due_at}` (`BackupSettingsResponse`). Stored as `instance_settings` key `backup`; audited `backup.settings` (instance-level, `data` = the new value). Allowed while backups are unavailable. 400 `invalid_input` |
| POST | `/api/v1/backups` | IA | none (bodyless; origin check only, §0.1) | 202 `{backup:{id, kind:"manual", started_at}}` (`BackupStartedResponse`). Runs in the background; the list shows it once its `backup.json` is in place (`status.running` meanwhile). Audited `backup.create` (instance-level, `data.kind`, `data.id`). 409 `backups_unavailable`, 503 `busy` |
| PATCH | `/api/v1/backups/:id` | IA | `{pinned: boolean}` | 200 `BackupItemJson`. Rewrites `backup.json` atomically. Audited `backup.pin` (`data.pinned`). 404 |
| DELETE | `/api/v1/backups/:id` | IA | none | 204. Removes the bundle directory (pinned and manual ones too: a human asked). Audited `backup.delete`. 404; 503 `busy` while that bundle is being written, verified or restored |
| POST | `/api/v1/backups/:id/verify` | IA | none | 200 `{ok, problems, item}` (`BackupVerifyResponse`): sha256 of every file and `pg_restore` reading the dump; on success `verified_at` is updated, a failed verify clears it (the bundle then no longer counts as the newest good one) in `backup.json`. `problems` lists one line per failed check (`database.dump: sha256 mismatch`); a changed dump is always reported by size or sha256, also when `pg_restore` cannot decode it (that error is then an extra line, `database.dump: pg_restore cannot read it (…)`); a failed verify is still 200. 404, 409 `backups_unavailable`, 503 `busy` |

There is **no download route for `database.dump`** (it holds password and token hashes); operators copy bundles from
the volume (operations.md). Scheduled backups and pruning are the `backup` job (cleanup-and-jobs.md §4); they are
audited `backup.create` and `backup.prune` with the system actor.

### 13.2 Full restore (ADR-0039)

| method | path | role | request | response |
|---|---|---|---|---|
| POST | `/api/v1/backups/:id/restore/prepare` | IA | none | 200 `{token, expires_at, phrase, backup, summary, warnings}` (`RestorePrepareResponse`). Checks the size and sha256 of `database.dump` against `backup.json` while `pg_restore` reads all of it (a dump it cannot decode is refused here, not half-way through the restore). `token` is valid 5 minutes, in memory, bound to this session and this backup. `phrase` is the text to type, `RESTORE <YYYY-MM-DD> <HH:MM>` of the backup's UTC start (`restorePhrase`). `summary`: `{created_at, spoor_version, migration:{backup, current, to_apply}, projects, items, pre_restore_backup:true}`. `warnings`: `[{code, message}]`, codes `data_loss`, `logout`, `older_schema`, `other_version`, `not_verified`, `projects_skipped`, `tokens`, `security`, and (0.10) `secrets_key` when `backup.json` `secrets_key_id` is neither the live `SPOOR_SECRETS_KEY`'s id (it equals the previous key's: re-encrypt after the restore; else: enter the provider keys again or set `SPOOR_SECRETS_KEY_PREVIOUS`; embedding-providers.md §13). Errors: 404; 409 `backup_too_new` (more migrations than this server knows; `details.backup`, `details.current`); 409 `other_instances` (another `spoor:*` `application_name` in `pg_stat_activity`; every process names its connections `spoor:<host>:<pid>:<random>` and its pool keeps one connection open, so an idle instance stays visible; `details.count`); 409 `backups_unavailable`; 422 `invalid_archive` (sha256 mismatch or a dump pg_restore cannot read; `details.problems`); 503 `busy` |
| POST | `/api/v1/backups/:id/restore` | IA | `{token, password, phrase}` (`restoreConfirmRequest`) | 202 `{restore}` (`RestoreStartedResponse`, the status below with `state:"running"`). The password is the acting admin's own; `phrase` must equal the prepared one exactly. A wrong password, a wrong phrase, or a token that is unknown, expired, of another session or of another backup is 403 `confirmation_failed`. The token is used up by any attempt, also one refused later with 404, 409 or 503 `busy`: prepare again. Re-checks 409 `other_instances` and `backup_too_new`; 503 `busy` (the heavy lock is taken here, with `operation: restore`, and held to the end). Then in the background: pre-restore backup (`kind: pre-restore`; the restore aborts if it fails), `restore-state.json` in `SPOOR_BACKUP_DIR`, maintenance gate, scheduler and export task runner stopped, MCP sessions closed, up to 30 s for requests in flight, `other_instances` checked once more, the live credentials and the live `instance_settings` `backup` value captured (the settings also into `restore-state.json`), the restore transaction, startup steps again (migrations forward for an older dump), the live `backup` settings written back, gate off. **Credentials are not rewound** (the transaction's epilogue, migration 0001 columns only): a restored token that is revoked live keeps that revocation; a restored user disabled live stays disabled; a password changed since the backup keeps its live hash; a restored invite revoked, used or deleted live is revoked. For a backup of this same instance (the restored database holds the live `_shared` project id) also: tokens deleted since the backup (directly, or with their user or project) come back revoked, users deleted since come back disabled. **2FA is not rewound either**: users known live keep exactly their live factors and recovery codes (also "none"), and for a backup of this instance the live 2FA policy stays; a step right after the migrations applies it, also after a crash (two-factor.md section 8). A backup of another instance (a move to a new server) is restored as it is. Roles, memberships and settings other than `backup` are rewound with the data. Audited `instance.restore` inside the restored database (the commit proof, `data.nonce`, `data.backup_id`, `data.pre_restore_backup_id`). Every session ends. Writes made between the end of the pre-restore backup and the gate are in neither. Outcomes in `restore-state.json` / the status: `done`; `failed` with the database as it was (pre-restore backup failed, the transaction rolled back: `error` says which); `failed` after the commit when a startup step failed (the gate stays on, `error` says "Restart Spoor"; the next start resolves it to `done`, and writes the live `backup` settings back first when the failed process had not: `settings_written_back` in `restore-state.json`; if that write fails the state stays `failed` with an error naming the settings) |
| GET | `/api/v1/backups/restore-status` | IA; during maintenance also without a session | | 200 `RestoreStatusJson` `{state: idle\|running\|done\|interrupted\|failed, phase: pre_restore_backup\|maintenance\|draining\|restoring\|startup\|done\|null, backup_id, pre_restore_backup_id, started_at, finished_at, error, maintenance}`. Answers during maintenance, before the `/api/v1` guards and without a session lookup (the database is being replaced): every caller then gets the redacted answer, `backup_id`, `pre_restore_backup_id` and `error` null. With the gate off it is an ordinary IA route (401, 403). After a restart, `restore-state.json` and the nonce's audit row decide `done` or `interrupted`. The SPA polls it every 2 s during a restore, tolerates 503 and network errors, and sends the admin to the login page when it reports `done` with `maintenance: false` (or 401). A `failed` answer with `maintenance: true` (the error is redacted then) means the failure came after the commit: the SPA says to restart Spoor instead of promising a rollback |

### 13.3 Projects from a backup

| method | path | role | request | response |
|---|---|---|---|---|
| GET | `/api/v1/backups/:id/projects` | IA | | 200 `{backup_id, created_at, projects}` (`BackupProjectsResponse`); `projects[]`: `{id, slug, name, kind, items, history, restorable, skipped_reason, live:{slug, name}\|null, can_overwrite, suggested_slug, suggested_name}` (`BackupProjectJson`). `restorable` false = no per-project archive ("not restorable per project; use full restore"). `live` is the live project with the same id; `can_overwrite` = `live` is set and the project is not `_shared`. Read from `backup.json` only. 404 |
| POST | `/api/v1/backups/:id/projects/:projectId/restore` | IA | `{mode?: "new"\|"overwrite", slug?, name?, password?, confirm?}` (`projectRestoreRequest`; `mode` defaults to `new`; `overwrite` requires `password` and `confirm` and forbids `slug` and `name`) | 200 `{mode, project:{id, slug, name}, counts:{items, revisions, edges, audit}, safety_archive, restored_from, notes}` (`ProjectRestoreResponse`). Reads `projects/<slug>.zip` (sha256 checked first; never the dump) through the import code. **`new`**: a new project with new ids, slug `slug` or `<slug>-r<YYYYMMDD>` (`restoredCopySlug`), name `name` or `<name> (restored <YYYY-MM-DD>)` (`restoredCopyName`), `projects.restored_from = {backup_id, source_slug, restored_at}`, the restoring admin its only member. **`overwrite`**: `password` is the acting admin's, `confirm` the live slug typed; the live project must exist with the same id. A safety archive of the current project goes to `<SPOOR_BACKUP_DIR>/exports/safety-<slug>-<ts>.zip` (kept 14 days), then one transaction locks the project row and its items, checks that nothing was written since the safety archive was read (else 503 `busy` and nothing changes: the write would be in neither archive), deletes the project's items and imports the archive with the original ids; the project row, memberships, tokens, settings and the project's audit rows stay. Audited `project.restore` (`data.mode`, `data.backup_id`). Both modes run under the heavy backup lock and the transfer flag. A failed overwrite rolls the whole transaction back (the project is as it was) and deletes the safety archive; the archive's own audit rows are not copied in again and no `project.import` row is written. A `_shared` archive restored as a copy becomes an ordinary project (slug `shared-r<YYYYMMDD>`); its `[[shared:…]]` wikilinks keep pointing at the live shared space (a note gives their count). Chunk rows are written with the import and `embed-pending` is nudged after the commit. Errors: 400 `invalid_input`; 403 `confirmation_failed` (overwrite: wrong password or typed slug); 403 `forbidden` (overwrite of `_shared`); 404 (unknown project, no live project with that id for `overwrite`, or no per-project archive: `details.skipped_reason`); 409 `slug_taken` (`new`); 413 `zip_limits`; 422 `invalid_archive` (sha256 mismatch, unreadable archive); 503 `busy` (another import, export or heavy backup operation) |
| POST | `/api/v1/backups/:id/projects/:projectId/exports` | IA | `{format?: "markdown"}` (`exportTaskCreateRequest`) | 202 `{task}` (`ExportTaskResponse`, `source:"backup"`): a Markdown zip of that project's archive in the backup (§13.4). 404 as above (no archive: `details.skipped_reason`); 503 `too_many_pending` |

### 13.4 Export tasks (ADR-0041)

A Markdown zip is built in the background: `spoor-<slug>-markdown-<YYYYMMDD>.zip`, flat and re-importable as a
manifest-less archive (root `README.md` index, `memories/<slug>.md`, `decisions/<NNNN>-<slug>.md`, `docs/<slug>.md`,
`library/<slug>.md`, each with the export frontmatter; the importer skips the root `README.md`). A user has at most 3
open (queued or running) tasks; one more is 503 `too_many_pending`. Ready files are deleted after 24 hours (status
`expired`); failed and expired rows are dropped after 30 days. `file_name` is set when the task is created (the
date is the request's; a backup source may use the backup's date).

A task runs in the server process that claims it (one at a time per process). The live source is the export without
history, taken under the one-at-a-time import/export rule only while it reads; another import or export makes it
wait and retry (about 30 s), after which the task fails with a message. A task whose project was deleted fails
(`error: "The project was deleted."`). `error` is a one-line message meant for people; unexpected errors are logged
and shown as a generic message. A restart puts a running task back in the queue on graceful shutdown; after a crash
the `exports` job fails it once its heartbeat is 5 minutes old (and a new task of the same user does too, so the job
being off never blocks the cap); every start also picks up queued tasks. The runner checks before it reads anything
that the requester may still export the project (live: `project.transfer`; backup: instance admin), else the task
fails with "You no longer have access to this project"; `GET /exports/:id` and the download check the same for anyone
but an instance admin (404). The file lives in `<SPOOR_BACKUP_DIR>/exports/` (without `SPOOR_BACKUP_DIR`:
`os.tmpdir()/spoor-exports-<hash of the database's host, port and name>`, single replica only, refused unless owned
by the server's user with mode 0700); files are written and served without following symlinks. A download that lands
on a replica without the file is 404.

`ExportTaskJson`: `{id, format:"markdown", status: queued|running|ready|failed|expired, source: live|backup,
project:{id, slug, name}|null, backup_id, source_project:{id, slug}|null, requested_by:{id, label}, file_name,
size_bytes, sha256, error, created_at, finished_at, expires_at, download_url}`; `download_url` is
`/api/v1/exports/<id>/download` when `ready`, else null.

| method | path | role | request | response |
|---|---|---|---|---|
| POST | `/api/v1/projects/:slug/exports` | PA, IA (`_shared`: IA) — `project.transfer` | `{format?: "markdown"}` | 202 `{task}` (`source:"live"`). 503 `too_many_pending` |
| GET | `/api/v1/projects/:slug/exports` | PA, IA (`_shared`: IA) | | 200 `{items}` (`ExportTaskListResponse`): the project's live tasks of the last 7 days, newest first (bounded, at most 50); the caller's own, every requester's for IA. The SPA polls every 5 s while one is queued or running |
| GET | `/api/v1/exports/:id` | the requester, IA | | 200 `{task}`. Anyone else, and an id that is not a uuid: 404 |
| DELETE | `/api/v1/exports/:id` | the requester, IA | none | 204: the row and its file are deleted; a running task is cancelled (the runner stops and removes its partial file). Anyone else: 404 |
| GET | `/api/v1/exports/:id/download` | the requester, IA | | 200 `application/zip`, `Content-Disposition: attachment; filename="<file_name>"`, a plain cookie GET (`<a download>`). 404 for anyone else and for a task that is not `ready` |

### 13.5 Project JSON

`GET /api/v1/projects/:slug` (§4.1) gains `restored_from: {backup_id, source_slug, restored_at} | null`; the SPA shows
"Restored copy, delete when done" on such projects.

## 14. Embedding providers and models (**new**, 0.10)

Design: [embedding-providers.md](embedding-providers.md) §10 (shapes and routes), §9 (secrets), §12
(observability); ADR-0066 to ADR-0069. Request schemas and response types: `packages/shared/src/api/embedding.ts`
(names in brackets below). Server: `modules/search/embedding-routes.ts` over the config service
(`config-service.ts`) and the observability queries (`observability.ts`).

- **Who.** Every route needs `embedding.manage` (IA), except `GET /embedding/models/enabled`
  (`embedding.models.read`, any logged-in user). Cookie only: the `/api/v1` guards refuse an `Authorization` header
  (400) and a cross-origin write (403 `forbidden_origin`); there is no MCP tool and nothing under `/p/:slug/api`.
  Error texts, health and failures are never exposed over MCP.
- **Responses** carry `Cache-Control: no-store`. No GET has a side effect: polling never probes or pulls.
- **Secrets are write-only** (`SecretJson`): a response says whether a key is set, readable, overridden by env,
  locked and when it changed, never the value, a hash or a hint. Audit `data` holds ids, tags, field names, hosts and
  counts only (`secret: set|cleared|unchanged`).
- **Limiter.** "Test connection", the test embed of `POST /embedding/models`, "Check now" (probe) and "Pull again"
  share one limiter, in memory per process: one at a time and 10 a minute per admin, 30 a minute for the instance.
  Over it: 429 `rate_limited` with `Retry-After` (the design said `busy`, which is a 503 here).
- **501 `not_implemented`.** A server without the database registry (a static test registry) answers every route
  but `models/enabled` with 501; probe, pulls and accept-digest answer 501 until the Ollama manager is bound
  (`embedding.setOllama`).
- Writes are audited at instance level with `via = 'web'`; the config service writes the rows of its writes in the
  same transaction, the Ollama manager those of pull and accept-digest, and the retry route its own.

| method | path | request | response |
|---|---|---|---|
| GET | `/embedding/config` | | 200 `EmbeddingConfigResponse` `{secrets:{key_set, key_id, previous_key_set, on_previous_key, unreadable}, default:{model, locked_by}, jobs_enabled, providers:[ProviderJson], models:[ModelJson], catalog:[CatalogModel]}`. `on_previous_key` counts stored keys sealed with `SPOOR_SECRETS_KEY_PREVIOUS` (re-encrypt them with the rekey route) and users' TOTP secrets (not the AI judge's key, which the route re-encrypts all the same), `unreadable` stored keys that open with neither key or no longer match their URL. `default.locked_by` is `SPOOR_EMBEDDING_DEFAULT` when env sets it. Reloads the registry first when another process changed the config |
| POST | `/embedding/providers` | `{id, kind, label?, enabled?, config, secret?}` (`providerCreateRequest`) | 201 `ProviderJson`. 409 `already_exists`, `reserved_id` (a built-in id for another kind), `secrets_key_missing`; 400 `invalid_input` (`local` cannot be created; a config field the kind does not take; a missing required field), `blocked_destination`, `plain_http_secret`. Audit `embedding.provider.create` |
| PATCH | `/embedding/providers/:id` | `{label?, enabled?, config?, secret?: string\|null}` | 200 `ProviderJson`. 409 `env_locked` (`details.locked_by`), `model_in_use` (disabling, `details.projects`), `secrets_key_missing`, `secret_rebind_required` (a `base_url` origin or `account_id` change under a stored key without `secret`), `builtin` (disabling `local`). A request-relevant change resets the parked and backing-off chunks of the provider's models. Audit `embedding.provider.update` (`data.fields`, old and new host or account id, `data.secret`) |
| DELETE | `/embedding/providers/:id` | | 204, with its unused models. 409 `env_locked`, `builtin`, `model_in_use`. Audit `embedding.provider.delete` |
| POST | `/embedding/providers/:id/test` | `{config?, secret?: string\|null, model?}`: unsaved values allowed | 200 `ProviderTestResponse` `{ok, latency_ms, load_duration_ms, dims, models, error:{kind, message}\|null}`; a provider failure is a result, not an error. 409 `secret_rebind_required` (an unsaved URL or account without `secret`); 429. Audit `embedding.provider.test` when it used the stored key or an unsaved URL |
| POST | `/embedding/providers/:id/probe` | kind `ollama` | 200 `ProviderJson` with a fresh `status` and `ollama`. 400 for another kind; 429; 501 without the manager |
| POST | `/embedding/providers/:id/pulls` | `{model}`, a model configured on the provider | 202 `PullJson` (the open one when a pull of it runs already). 400 for a model that is not configured or another kind; 429; 501 without the manager. Audit `embedding.pull` (by the manager) |
| GET | `/embedding/pulls` | `?provider=&status=queued\|running\|done\|failed&open=true` | 200 `{items:[PullJson]}`, the newest 50. `PullJson` is `{id, provider, model, reason, status, status_text, total, completed, error, created_at, started_at, finished_at}`; `provider` is the Ollama provider's id. The light endpoint the Status and Embedding pages poll every 2 s during a pull |
| POST | `/embedding/models` | `{provider, catalog_key?, model?, variant?, dims?, label?, max_input_tokens?, query_prefix?, passage_prefix?, options?}` (exactly one of `catalog_key`, `model`) | 201 `ModelJson`, after a test embed of a fixed text within the model's test timeout (dims detected when not given); an Ollama model the server does not have yet is stored without the test with `state: 'pulling'` when its width is known, and its pull is queued. 422 `test_failed` (`details: {kind, message, dims?}`); 409 `already_exists`, `tag_has_data` (the tag still has chunks: pick another variant); 429. Audit `embedding.model.create` |
| PATCH | `/embedding/models/:id` | `{label?, enabled?}` (the identity never changes) | 200 `ModelJson`; enabling an Ollama model that its provider's last probe does not list queues an `enable` pull and answers `state: "pulling"`. 409 `model_in_use`, `default_model`, `builtin`, `env_locked` (an env model; its in-memory id `env:<tag>` is always 409). 404 for an id that is not a uuid. Audit `embedding.model.update` |
| DELETE | `/embedding/models/:id` | | 204. 409 as PATCH. Audit `embedding.model.delete` |
| POST | `/embedding/models/:id/accept-digest` | | 200 `ModelJson` (a `model_changed` Ollama model embeds again with the new weights). 400 for another kind or no new digest; 501 without the manager. Audit `embedding.model.accept_digest` (old and new digest) |
| PUT | `/embedding/providers/:id/default-model` | `{model: tag, dry_run?}` | 200 `{provider: ProviderJson, retargeted:[{slug, name}]}`: the projects that follow the provider default and get the new model as their re-embed target; with `dry_run` nothing is written. 409 `env_locked`; 400 for a model that is not an enabled model of the provider. Audit `embedding.provider.default_model` (old and new tag) |
| PUT | `/embedding/default` | `{model: tag}` | 200 `{model}`: the instance default (new projects, `_shared`). 409 `env_locked` (`SPOOR_EMBEDDING_DEFAULT`); 400 for a model that is not assignable. Audit `embedding.default` (old and new tag) |
| GET | `/embedding/failures` | `?model=&project=<slug>&parked=true\|false&cursor&limit` (1 to 200, default 50) | 200 `EmbeddingFailuresResponse` `{items:[{chunk_id, project:{slug, name}, item:{handle, title}, ordinal, attempts, parked, next_at, error, chars}], next_cursor}`: chunks without a vector that have attempts, an error or are parked, most attempts first, then by id. `chunk_id` is the decimal bigint; `next_at` an ISO time, `infinity` (parked) or `-infinity` (due); `error` the sanitised text of the last failure; `chars` the chunk's length (never its text) |
| POST | `/embedding/retry` | `{model?, project?, chunk_ids?}` (at least one; `chunk_ids` as the failures list gives them, at most 500) | 200 `{reset}`: the matching failed or parked chunks start over (`embed_attempts = 0`, due now, no error), the backoff and failure count of their models (and of `model`) are cleared, and `embed-pending` is nudged. 404 for an unknown project. Audit `embedding.retry` (`data`: the filter, the count of chunk ids, `reset`) |
| POST | `/embedding/secrets/rekey` | | 200 `{rekeyed}`: every stored key sealed with the previous key is sealed again with the current one (compare-and-swap, under the config lock), the AI judge's key and users' TOTP secrets included. 409 `secrets_key_missing`. Audit `embedding.secrets_rekeyed` (`data.count`, `data.judge`, `data.totp`) |
| GET | `/embedding/models/enabled` | (`embedding.models.read`) | 200 `EnabledModelsResponse` `{default: tag, models:[{tag, provider, provider_label, kind, host_class, label, dims, remote, multilingual, deprecated, state, is_provider_default}]}`: every enabled model of an enabled provider (owner decision §20 Q4: no "offered to projects" flag), usable or not, with no URLs, config or health. The project settings picker uses it |

Shapes (`ProviderJson`, `ModelJson`, `HealthJson`, `PullJson`):

- `ProviderJson`: `{id, kind, label, enabled, enabled_locked_by, remote, host_class: builtin|self_hosted|vendor,
  config:{<field>:{value, locked_by}}, secret: SecretJson|null, default_model, state:
  ok|secret_unavailable|disabled|env_conflict, status:{checked_at, reachable, version, error}|null, ollama?}`.
  `config` lists the fields of the kind (`PROVIDER_CONFIG_FIELDS`) with the effective value (env over stored) and the
  env variable that locks it. `host_class` of an `openai_compatible` provider is `self_hosted` on a loopback,
  private or single-label host, else `vendor`. `state` is `secret_unavailable` when a required key is missing or a
  stored key does not open. `ollama` (kind `ollama`): `{models:[{name, size, present_for:[tag]}], loaded:[{name,
  size_vram, expires_at}], auto_pull_stopped:[name], pulls:[PullJson]}` from the last probe and the open and five
  newest finished pulls.
- `ModelJson`: `{id, provider, tag, model, variant, dims, family, calibrated, label, catalog_key, max_input_tokens,
  query_prefix, passage_prefix, options, origin: builtin|env|admin, enabled, locked_by, state, projects:{active,
  target, pinned, shared}, health: HealthJson|null}`. `calibrated` is true when the measured dedupe and recall defaults
  apply (`defaultsKey`); `locked_by` names the env variable of an env model; `state` is `provider_disabled` for a
  model of a disabled provider; `projects` counts the projects that use the tag as their active model, their target
  and their pin, without `_shared` (the admin projects list the counts link to does not show it); `shared` is true
  when `_shared` uses the tag in any of the three ways, which blocks disable and delete as well.
- `HealthJson`: `{last_ok_at, last_error_at, last_error_kind, last_error_level, last_error, consecutive_failures,
  backoff_until, batch_size, last_latency_ms, pending, due, parked, embedded_last_hour_by_job}` from
  `embedding_model_health` and the pending-chunk counts; `backoff_until` is null once it has passed;
  `embedded_last_hour_by_job` sums `job_runs.stats.by_tag[tag].embedded` of `embed-pending` over the last hour
  (inline embeds are not counted).
- `PullJson`: `{id, model, reason, status, status_text, total, completed, error, created_at, started_at,
  finished_at}`.
