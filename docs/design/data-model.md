# Data model

Status: design, 2026-10-19. Source of truth for `packages/server/src/db/schema.ts` (Drizzle,
`casing: 'snake_case'`) and `packages/shared` (zod frontmatter schemas). DDL below is Postgres 17 +
pgvector 0.8.7 (`pgvector/pgvector:0.8.7-pg17`). Anything Drizzle cannot express (extensions,
functions, triggers, expression/partial vector indexes) goes in hand-written custom migrations.
Deviations from BRIEF.md are listed in [deviations.md](deviations.md).

## 0. Conventions

- Ids: `uuid` (`gen_random_uuid()`); timestamps `timestamptz`, UTC.
- **Shared space = one project row with `kind = 'shared'`, slug `_shared`.** Every item therefore has
  a `project_id`; ADR numbering, settings, export and search code paths are reused unchanged.
- **Handles** (what agents and humans type, short on purpose):

  | space | handle | example | shared-space form |
  |---|---|---|---|
  | memories | `m<number>` | `m42` | `S:m4` |
  | docs | `d<number>` | `d7` | `S:d2` |
  | decisions | `ADR-<adr_number 4-digit>` | `ADR-0012` | `S:ADR-0003` |
  | library | `L<number>` | `L3` | `S:L1` |
  | skills | `K<number>` | `K5` | `S:K2` |

  `number` comes from one per-project counter shared by all spaces, so `m`/`d`/`L`/`K` numbers never collide (and are sparse: there is no counter per space). The letter of a handle is case-insensitive for `L` and `K` (`L3` and `l3`, `K5` and `k5` all parse); `m` and `d` stay lower-case only.
  Resolution order for an id argument: `S:` prefix selects the shared project, then
  `^[mdlk]\d+$` → number, `^ADR-\d+$` (case-insensitive) → adr_number, uuid → id, otherwise slug
  (searched memories, decisions, docs, library, skills; >1 hit → `ambiguous_id` error listing the handles). A read of a slug that names exactly one own agent-writable item (not a library page or skill) while `_shared` holds a library page or skill with that slug also answers `ambiguous_id` (listing for example `d4, S:L3`), so an agent-written slug twin cannot silently replace a shared library page or skill.
- **Every resolution is project-scoped.** One resolver (`packages/server/src/modules/items/resolve.ts`) serves MCP,
  REST, repo push, `adr/import`, frontmatter `relations` / `supersedes` / `drafted_from`, wikilinks and zip
  import edges, and every lookup it runs carries `AND project_id = ANY($allowed)`:
  - write targets, sources and `old`/`new_id` positions: `$allowed` = the caller's project only;
  - read ids (`spoor_get`, REST reads) and edge-target positions (`to`, `relations[].to`, wikilink
    targets): the caller's project plus `_shared`.
  A handle resolves in the project its prefix names (`S:` → `_shared`, else the caller's project); a uuid or
  slug is looked up in `$allowed`, the caller's project first. A uuid of another project is `not_found`,
  exactly like a uuid that does not exist. A repo push whose `spoor_id` is not in the project is treated
  as if it had no `spoor_id` (§7) and never touches the foreign item.
- **Canonical refs** (wikilink text, ADR refs, handle refs): `ADR-0007`, `adr-7`, `ADR-07` → `adr-7`
  (unpadded); `m42` → `m42`; `d7` → `d7`; `L3`, `l3` → `l3`; anything else → `slugify`. Both sides use the same function, so
  a stored `dst_ref` always compares equal to the refs of the item it names.
- Promoted frontmatter fields live in columns; `items.frontmatter` keeps only unknown/extra keys, so
  columns are always authoritative and nothing is stored twice.
- Text that agents and other users will read as one-liners (titles, tags, `client_name`) has control
  characters (Unicode `Cc`) and bidi controls (U+200E, U+200F, U+202A–U+202E, U+2066–U+2069) stripped on
  every write path (auth-and-security.md §13).

## 1. Extensions, helper functions, triggers (custom migration `0000_extensions.sql`)

```sql
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS unaccent;

CREATE FUNCTION spoor_unaccent(text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
  AS $$ SELECT public.unaccent('public.unaccent'::regdictionary, $1) $$;

-- append-only guard for item_revisions and audit_log; purge bypass for human hard-delete only
CREATE FUNCTION spoor_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('spoor.allow_purge', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'P0001';
END $$;
```
The hard-delete transaction (UI only, project admin / instance admin) runs
`SET LOCAL spoor.allow_purge = 'on'` before `DELETE FROM items ...`. Nothing else sets it.

## 2. Identity and access

```sql
CREATE TABLE users (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email               text NOT NULL CHECK (email = lower(btrim(email)) AND email LIKE '%_@_%'),
  name                text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  password_hash       text NOT NULL,          -- 'scrypt$17$8$1$<salt b64url>$<hash b64url>'
  is_admin            boolean NOT NULL DEFAULT false,   -- instance admin
  shared_editor       boolean NOT NULL DEFAULT false,   -- may write the shared space (web UI only)
  disabled_at         timestamptz,
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_uq ON users (email);

CREATE TABLE sessions (
  id_hash      bytea PRIMARY KEY,              -- sha256(cookie value)
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),   -- idle expiry: last_seen_at + 14 d
  expires_at   timestamptz NOT NULL,                  -- absolute: created_at + 30 d
  user_agent   text CHECK (length(user_agent) <= 300),
  reauth_at    timestamptz                     -- last re-authentication, good for 10 min of 2FA changes (migration 0025)
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

CREATE TABLE invites (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash    bytea NOT NULL UNIQUE,         -- sha256('spi_' + 32 random bytes b64url)
  email         text CHECK (email = lower(btrim(email))),  -- optional: locks the invite to one email
  is_admin      boolean NOT NULL DEFAULT false,
  shared_editor boolean NOT NULL DEFAULT false,
  grants        jsonb NOT NULL DEFAULT '[]',   -- [{"project_id": uuid, "role": "admin|editor|viewer"}]
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,          -- default created_at + 7 d
  used_at       timestamptz,
  used_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  revoked_at    timestamptz,
  reset_user_id uuid REFERENCES users(id) ON DELETE CASCADE,  -- IA only: password reset for this user
  reset_revoke_tokens boolean NOT NULL DEFAULT true,         -- reset also revokes the user's API tokens
  CHECK (reset_user_id IS NULL OR (grants = '[]'::jsonb AND NOT is_admin AND NOT shared_editor))
);
-- accept: reset only when reset_user_id is set (matched by user id, never by email). Any other invite
-- whose (locked or supplied) email belongs to an existing user → 409 already_exists, no password written.

CREATE TABLE projects (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind             text NOT NULL DEFAULT 'project' CHECK (kind IN ('project','shared')),
  slug             text NOT NULL UNIQUE,
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  description      text NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
  settings         jsonb NOT NULL DEFAULT '{}',   -- see 2.1
  next_item_number integer NOT NULL DEFAULT 1 CHECK (next_item_number >= 1),
  next_adr_number  integer NOT NULL DEFAULT 1 CHECK (next_adr_number >= 1),
  embedding_model  text NOT NULL,                 -- active model tag, e.g. 'local:Xenova/multilingual-e5-small@q8/384'
  embedding_target text,                          -- non-null while a re-embed is running
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  restored_from    jsonb,                         -- {backup_id, source_slug, restored_at}: a copy restored from a backup (0.8, migration 0010)
  CHECK ((kind = 'shared' AND slug = '_shared')
      OR (kind = 'project' AND slug ~ '^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$'))
);
CREATE UNIQUE INDEX projects_single_shared ON projects (kind) WHERE kind = 'shared';
-- the shared row is inserted by the server at startup if missing (idempotent)

CREATE TABLE memberships (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('admin','editor','viewer')),
  library_editor boolean NOT NULL DEFAULT false,   -- right to write the project's library (ADR-0014)
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX memberships_user_idx ON memberships (user_id);
-- app rule: no memberships on the shared project (access there = is_admin / shared_editor / any reader)
-- app rule: library_editor is stored false whenever role = 'admin' (the role implies the right). Promoting to
-- admin clears it; demoting from admin sets it to the request's library_editor, default false, so no one keeps
-- the right without a visible decision; a viewer/editor change keeps it. Every implicit change is audited.

CREATE TABLE tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         text NOT NULL CHECK (kind IN ('user','service')),
  token_hash   bytea NOT NULL UNIQUE,          -- sha256(full token string)
  prefix       text NOT NULL,                  -- first 12 chars, e.g. 'spr_Ab12Cd34', display only
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  project_id   uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id      uuid REFERENCES users(id) ON DELETE CASCADE,
  role         text CHECK (role IN ('editor','viewer')),
               -- service: required, fixed role. user: optional cap (NULL = inherit membership role)
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,                    -- bumped at most once per minute
  expires_at   timestamptz,                    -- NULL = no expiry; device-minted tokens default to +90 d
  revoked_at   timestamptz,
  origin       text NOT NULL DEFAULT 'web' CHECK (origin IN ('web','device')),  -- shown in the token list
  CHECK ((kind = 'user' AND user_id IS NOT NULL)
      OR (kind = 'service' AND user_id IS NULL AND role IS NOT NULL))
);
CREATE INDEX tokens_project_idx ON tokens (project_id);
CREATE INDEX tokens_user_idx ON tokens (user_id);
-- app rule: tokens never target the shared project; shared is readable through any project token

CREATE TABLE device_codes (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_code_hash bytea NOT NULL UNIQUE,      -- sha256(device_code)
  user_code        text NOT NULL CHECK (user_code ~ '^[BCDFGHJKLMNPQRSTVWXZ]{8}$'), -- stored without dash
  project_id       uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  client_name      text NOT NULL CHECK (length(client_name) BETWEEN 1 AND 64),
  status           text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','approved','denied','consumed')),
  role_cap         text CHECK (role_cap IN ('editor','viewer')),   -- chosen on approval ("read-only")
  user_id          uuid REFERENCES users(id) ON DELETE CASCADE,     -- approver
  token_id         uuid REFERENCES tokens(id) ON DELETE SET NULL,   -- minted token
  interval_s       integer NOT NULL DEFAULT 5,
  last_polled_at   timestamptz,
  requester_ip     text CHECK (length(requester_ip) <= 45),  -- shown on the approval page
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,       -- created_at + 10 min
  decided_at       timestamptz
);
CREATE UNIQUE INDEX device_codes_live_user_code ON device_codes (user_code)
  WHERE status IN ('pending','approved');
CREATE INDEX device_codes_pending_idx ON device_codes (created_at) WHERE status = 'pending';
-- storage bound: at most 10,000 live rows instance-wide; a new code evicts the oldest pending rows
-- (auth-and-security.md §6).
```

### 2.0a Two-factor login and passkeys (migration 0025, [two-factor.md](two-factor.md) section 2)

```sql
CREATE TABLE user_totp (                        -- the authenticator app: at most one per user
  user_id            uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_enc         text,                      -- sealed under SPOOR_SECRETS_KEY (lib/secrets.ts), bound to the user
  confirmed_at       timestamptz,               -- set = this factor is on
  last_step          bigint CHECK (last_step >= 0),  -- time step of the last accepted code: no code works twice
  pending_secret_enc text,                      -- a setup nobody confirmed yet; the old app keeps working
  pending_expires_at timestamptz,               -- 10 minutes
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((secret_enc IS NULL) = (confirmed_at IS NULL) AND (secret_enc IS NULL) = (last_step IS NULL)),
  CHECK ((pending_secret_enc IS NULL) = (pending_expires_at IS NULL)),
  CHECK (secret_enc IS NOT NULL OR pending_secret_enc IS NOT NULL)
);                                              -- both *_enc columns also CHECK the sealed format `v1.<kid>.<iv>.<data>`

CREATE TABLE user_passkeys (                    -- at most 20 per user (app rule)
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id text NOT NULL UNIQUE CHECK (length(credential_id) <= 1364 AND credential_id ~ '^[A-Za-z0-9_-]+$'),
  rp_id         text NOT NULL CHECK (length(rp_id) BETWEEN 1 AND 253),  -- the host it was made for
  public_key    bytea NOT NULL CHECK (octet_length(public_key) BETWEEN 1 AND 4096),  -- COSE
  counter       bigint NOT NULL CHECK (counter BETWEEN 0 AND 4294967295),
  transports    text[] NOT NULL DEFAULT '{}',   -- CHECK: only the known transport names
  device_type   text NOT NULL CHECK (device_type IN ('singleDevice','multiDevice')),
  backed_up     boolean NOT NULL,
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz
);
CREATE INDEX user_passkeys_user_idx ON user_passkeys (user_id);

CREATE TABLE user_recovery_codes (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash  bytea NOT NULL CHECK (octet_length(code_hash) = 32),  -- sha256 of the normalised code (80 random bits)
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at    timestamptz,                       -- single use; a used code stays until the set is replaced
  PRIMARY KEY (user_id, code_hash)
);

CREATE TABLE auth_challenges (                  -- the state between two requests of one flow, 5 minutes
  id_hash             bytea PRIMARY KEY,        -- sha256(challenge cookie)
  purpose             text NOT NULL CHECK (purpose IN ('login_second_factor','passkey_login','passkey_register','reauth')),
  user_id             uuid REFERENCES users(id) ON DELETE CASCADE,  -- NULL exactly for passkey_login
  session_id_hash     bytea,                    -- passkey_register and reauth; no foreign key, see below
  webauthn_challenge  text,
  password_changed_at timestamptz,              -- login_second_factor: a changed password ends the login
  attempts            smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  created_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL      -- further CHECKs tie each purpose to its columns
);
CREATE INDEX auth_challenges_user_idx ON auth_challenges (user_id);
CREATE INDEX auth_challenges_expires_idx ON auth_challenges (expires_at);
CREATE INDEX auth_challenges_anonymous_idx ON auth_challenges (created_at) WHERE purpose = 'passkey_login';

CREATE TABLE second_factor_locks (              -- wrong codes in a row over all logins of a user
  user_id      uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  failures     integer NOT NULL CHECK (failures >= 1),
  locked_until timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
```

- 2FA is on when `user_totp.confirmed_at` is set or the user has a `user_passkeys` row; recovery codes and a pending setup
  alone do not count.
- `auth_challenges.session_id_hash` has no foreign key, because a full restore truncates `sessions` and Postgres refuses
  that for a table another one references.
- `auth_challenges` and `second_factor_locks` are left out of backup dumps. The other three are in them, but a full restore
  puts the live rows of every user the instance knows back (two-factor.md section 8). For that it writes the helper table
  `spoor_restore_two_factor`, which is not in `schema.ts` and exists only from the restore's commit to the next startup step.

### 2.0 Project links (0.11, migration 0017)

```sql
CREATE TABLE project_links (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  consumer_id   uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,   -- reads
  provider_id   uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,   -- is read
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','revoked')),
  write_mode    text NOT NULL DEFAULT 'none' CHECK (write_mode IN ('none','propose')),
  embedding_egress_ack boolean NOT NULL DEFAULT false,  -- consumer's admin accepted queries going to the provider's embedding provider
  embedding_egress_provider text,                       -- which provider (tag prefix) was acknowledged; the ack counts only for it (0020)
  requested_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  approved_at   timestamptz,
  revoked_at    timestamptz,
  CHECK (consumer_id <> provider_id)
);
CREATE UNIQUE INDEX project_links_open_uq ON project_links (consumer_id, provider_id) WHERE status <> 'revoked';
CREATE INDEX project_links_provider_idx ON project_links (provider_id);
-- trigger project_links_scope (SQLSTATE SPL03): neither side may be kind = 'shared'

CREATE TABLE project_link_tokens (   -- service tokens of the consumer the provider's admin approved for this link
  link_id     uuid NOT NULL REFERENCES project_links(id) ON DELETE CASCADE,
  token_id    uuid NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
  approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (link_id, token_id)
);
-- trigger project_link_tokens_scope (SQLSTATE SPL04): the token is a service token of the link's consumer
```

Revoking or rejecting sets `status = 'revoked'` and `revoked_at`; rows are never deleted by the app, only by the cascade of a project delete. A re-request is a new row (the unique index only covers non-revoked rows). Approvals in `project_link_tokens` are inert unless the link is `active`. Migration 0017 also replaces `projects_slug_check` so that a regular project cannot be called `shared`, `s` or `adr` (handle prefixes of linked projects, §6), after a clash check that stops the migration, naming the projects, while one already holds such a slug. `authenticateBearer` reads the active rows on every request to build the token's linked list (project-links.md section 5a).

```sql
CREATE TABLE proposals (   -- 0.11: a write an agent of a linked project filed here; nothing is in items until a human accepts
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,    -- the target (provider)
  number        integer NOT NULL,                                           -- per target project, P<number>
  link_id       uuid REFERENCES project_links(id) ON DELETE SET NULL,       -- history outlives the link
  consumer_id   uuid REFERENCES projects(id) ON DELETE SET NULL,
  consumer_slug text NOT NULL,                                              -- snapshots
  token_id      uuid,                                                       -- no FK (token may be deleted)
  token_name    text NOT NULL,
  user_id       uuid REFERENCES users(id) ON DELETE SET NULL,
  op            text NOT NULL CHECK (op IN ('remember','decide')),
  payload       jsonb NOT NULL CHECK (octet_length(payload::text) <= 65536), -- validated tool input, relations as uuids of the target
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','expired')),
  item_id       uuid REFERENCES items(id) ON DELETE SET NULL,               -- set on accept
  decided_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at    timestamptz,                                                -- also set on expiry
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'pending') = (decided_at IS NULL))
);
CREATE UNIQUE INDEX proposals_project_number_uq ON proposals (project_id, number);
CREATE INDEX proposals_project_status_idx ON proposals (project_id, status, created_at DESC);
CREATE INDEX proposals_link_pending_idx ON proposals (link_id) WHERE status = 'pending';
CREATE INDEX proposals_pending_age_idx ON proposals (created_at) WHERE status = 'pending';
ALTER TABLE item_revisions ADD COLUMN origin jsonb;  -- {proposal, consumer, token} on the first revision of an accepted proposal
```

Numbers are allocated under B's project row lock (`max(number) + 1`). A proposal is created, accepted, rejected or expired only through the proposals module (project-links.md section 8); pending ones expire when the link is revoked or its write mode goes back to `none`, and after 30 days in the `cleanup` job. Migration 0019.

```sql
CREATE TABLE link_suggestions (   -- 0.11: cross-project pairs found by the link-scan job (embeddings only); derived data
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  src_id         uuid NOT NULL REFERENCES items(id) ON DELETE CASCADE,       -- the item in the consumer: the edge starts here
  dst_id         uuid NOT NULL REFERENCES items(id) ON DELETE CASCADE,       -- the item in the provider
  src_project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  dst_project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  cos            real NOT NULL,
  model          text NOT NULL,                                              -- the embedding tag both projects used
  state          text NOT NULL DEFAULT 'open' CHECK (state IN ('open','accepted','dismissed')),
  judge          jsonb,                                                      -- the AI judge's answer (project-links.md section 11a): {verdict, kind, reason, provider_model, at}, or {status:'invalid', at}; null = not judged
  decided_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (src_project_id <> dst_project_id),
  CHECK ((state = 'open') = (decided_at IS NULL))
);
CREATE UNIQUE INDEX link_suggestions_pair_uq ON link_suggestions (least(src_id, dst_id), greatest(src_id, dst_id));
CREATE INDEX link_suggestions_src_idx ON link_suggestions (src_project_id, state, cos DESC);
CREATE INDEX link_suggestions_dst_idx ON link_suggestions (dst_project_id, state);
CREATE INDEX link_suggestions_dst_item_idx ON link_suggestions (dst_id);
CREATE TABLE link_scan_cursors (  -- 0.11: how far link-scan has looked per link (project = consumer, peer = provider)
  project_id      uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  peer_project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  scanned_until   timestamptz NOT NULL,
  PRIMARY KEY (project_id, peer_project_id)
);
```

```sql
-- 0.11 AI judge (migration 0022, project-links.md section 11)
CREATE TABLE judge_providers (   -- one row, id 'default'; database only (no env override)
  id text PRIMARY KEY CHECK (id = 'default'),
  kind text NOT NULL CHECK (kind IN ('openai_compatible','anthropic','ollama')),
  base_url text CHECK (base_url IS NULL OR length(base_url) <= 500),      -- NULL for anthropic (fixed address)
  model text NOT NULL CHECK (length(model) BETWEEN 1 AND 200),            -- free text
  secret_enc text CHECK (secret_enc IS NULL OR secret_enc ~ '^v1\.[A-Za-z0-9_-]{11}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$'),
  secret_updated_at timestamptz,
  enabled boolean NOT NULL DEFAULT false,
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 300), -- sanitised excerpt (ADR-0073)
  last_error_at timestamptz, last_ok_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE TABLE judge_usage (       -- counters only, per UTC day, provider and (consumer) project
  day date NOT NULL,
  provider_id text NOT NULL REFERENCES judge_providers(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  calls integer NOT NULL DEFAULT 0, input_tokens bigint NOT NULL DEFAULT 0, output_tokens bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (day, provider_id, project_id),
  CHECK (calls >= 0 AND input_tokens >= 0 AND output_tokens >= 0)
);
```

`secret_enc` is sealed like `embedding_providers.secret_enc` (lib/secrets.ts, ADR-0067) with the table name `judge_providers` in the AAD, so the two tables' ciphertexts do not open for each other. Deleting a project deletes its usage rows. The instance-wide judge settings (`max_calls_per_day`, `max_input_chars`, `top_k_per_item`, `min_cos`) are the `instance_settings` row with key `judge`. No item text, prompt or reply is stored anywhere.

There is one suggestion row per unordered item pair whatever its state, so an accepted or dismissed pair is never suggested again. The `link-scan` job inserts rows (project-links.md section 10); the cookie routes decide them. Revoking a link deletes its OPEN rows and its cursor; accepted and dismissed rows stay. Both tables are **derived data**: `link_suggestions` and `link_scan_cursors` are left out of the table data of a backup dump (`DUMP_EXCLUDED_TABLE_DATA`) and are not part of any export or transfer, so after a restore the scan runs again and a pair that was only dismissed may be suggested again (review defect 13). Migration 0021.

### 2.1 `projects.settings` (zod schema in `packages/shared`; missing keys take defaults on read)

```json
{
  "cleanup":   { "stale_days": 30, "archive_days": 90, "observation_days": 7 },
  "digest":    { "default_budget": 1500, "decision_window_days": 30 },
  "dedupe":    { "threshold": 0.87, "related_min_cos": 0.7, "refuse_threshold": null },
  "embedding": { "provider": "local" },
  "memory":    { "exclusive": true },
  "skills":    { "optional": [] },
  "live":      { "enabled": true },
  "links":     { "scan": { "enabled": true, "judge": false } },
  "write_guard": {}
}
```
`write_guard.secrets` (0.11.2) is `off`, `warn` or `block` and unset by default: the secret guard then blocks MCP writes and
warns on every other path; `block` refuses MCP and web writes, push and import still only warn (auth-and-security.md §19).
`secrets: null` in a patch removes the key (back to the default).
`links.scan.enabled` (0.11) is a boolean, default true: the `link-scan` job looks for related items between this project (as the consumer) and the providers it links to (project-links.md section 10). `links.scan.judge` (0.11) is a boolean, default false: item text of this project may be sent to the instance's AI judge (project-links.md section 11); nothing is sent while no provider is enabled or while the other project of a pair has it off. A patch merges the keys of `scan` one by one (`{links:{scan:{judge:true}}}` keeps a stored `enabled: false`); unknown keys under `links` and `scan` are refused.
Ranges: `stale_days` 1–3650, `archive_days` 1–3650, `observation_days` 1–365,
`default_budget` 200–8000, `decision_window_days` 1–365, `threshold` 0.60–0.99, `related_min_cos` 0.40–0.90, `refuse_threshold` 0.80–1.0 or `null` (the `dedupe` defaults shown are those of the built-in model; a key nobody stored takes the default of the project's active embedding model, 0.75, 0.50 and 0.90 for embeddinggemma, search-and-digest.md §5, ADR-0028),
`embedding.provider` ∈ the configured providers (§4 `embedding_providers`; `local` always). `embedding.model` (0.10.0,
optional) is a pinned model tag of that provider (`EMBEDDING_TAG_RE`, at most 200): absent, the project follows the
provider's default model, as every 0.9.1 project does; it is stored only when someone chose a model, and `model: null`
in a patch removes it (unpins). The server resolves both with `registry.forSettings` (embedding-providers.md §10.3,
ADR-0068). A patch with `model` alone fills `provider` from the model (both with different providers is 400); a patch
that names another provider without a model unpins. The model must be assignable (an enabled model on an enabled
provider): a project write takes `FOR SHARE` on the model row and its provider row in its own transaction, and a
model the registry snapshot does not know is looked up again after a synchronous reload before the write answers 400
`invalid_input` at `settings.embedding.model` (or `.provider`).
Measured `dedupe` and recall defaults apply only to the configuration they were measured on, keyed
`<kind>:<family>@<dims>` with the measured prompts (`defaultsKey`, ADR-0072); a tag with no model row falls back to
0.9.1's name-based key for the `ollama` and `local` providers (by name, whatever the width). `memory.exclusive` is a boolean, default true (ADR-0015): when on, the
MCP instructions, the `AGENTS.md` block and the SessionStart hook tell agents to use no other memory store. Changing the provider or
the pinned model sets `embedding_target` to the model the settings now resolve to (see search-and-digest.md §3); resolving to the
active model again clears it. A changed provider default re-targets the projects that follow it (`syncEmbeddingTargets`), never the
pinned ones.
`live.enabled` is a boolean, default true (0.9): agent sessions report what they do right now (§4 `live_sessions`,
api.md §7.4). Switching it off deletes the project's stored sessions in the same transaction, makes the live endpoint answer
403 `live_disabled`, and tells the CLI's reporter to pause through the `Spoor-Live` header of the digest.
`skills.optional` (ADR-0044; the required/optional rule is Spoor decision m73, ADR pending) is the list of optional `_shared` skills this project switched on, by skill `name`
(each a valid skill name, at most 200, default `[]`). A project admin changes it with `PATCH /api/v1/projects/:slug`; the whole list is
replaced and stored sorted without repeats. A name is not checked against the shared skills: one that no live shared skill carries is
inert, so archiving or deleting a shared skill needs no cleanup, and a required shared skill needs no entry. Renaming a live shared
skill rewrites its name in every project's list in the same transaction (`renameOptionalSkill`); renaming an archived one does not
(an archived skill holds no name). On `_shared` itself the key is refused (`invalid_input`).
`dedupe.related_min_cos` (ADR-0023) is the cosine floor of related-item suggestions (search-and-digest.md §5a, api.md §5.7). It is read
only through `relatedMinCos(settings)` = `min(related_min_cos, threshold − 0.01)` (rounded to 2 decimals), so the floor always stays
below the duplicate threshold; a stored value at or above the threshold is accepted on write and clamped on read (threshold 0.85 and
0.90 give 0.84). Patched like every setting (`PATCH /api/v1/projects/:slug`, audit path `dedupe.related_min_cos`).
`dedupe.refuse_threshold` is the cut-off at which an MCP create is refused as a near-copy (search-and-digest.md §5 step 5);
`null` = off. It is read through `refuseThreshold(settings)` = `max(refuse_threshold, threshold)`, so a stored threshold above the
model's default cut-off raises it. A stored `null` is kept (it turns a model default off). When the stored settings hold both
`threshold` and a non-null `refuse_threshold`, a write with `refuse_threshold < threshold` is 400 `invalid_input`
(`dedupeOrderIssue`, issue path `settings.dedupe.refuse_threshold`).
Unknown keys are rejected on write. The column stores only the keys an admin set (a write deep-merges the
patch and validates the result), so a changed default reaches every project that never overrode it. A new
project without `settings.embedding` stores `embedding.provider` = the provider of the instance default model
(embedding-providers.md §6.5: `SPOOR_EMBEDDING_DEFAULT`, else `instance_settings.embedding.default_model`, else
`local`), unpinned, and takes the instance default's tag as `embedding_model`; only when the instance default is not its
provider's default model is it stored pinned (`{provider, model}`), so the settings resolve to the same tag. `_shared` is
created at startup the same way (`ensureSharedProject`). A project from an archive (transfer import, project restore)
keeps the archive's `settings.embedding` when that model is assignable here; otherwise an import falls back to the
provider's default model, else the instance default, and a project restore to an assignable model with the archive's
`remote` value, else `local`; each fallback is an import note (embedding-providers.md §10.3, §13). Export writes the
stored settings, so `embedding.model` only for a pinned project; a 0.9.1 importer refuses such an archive.

## 3. Content

```sql
CREATE TABLE items (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id       uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  space            text NOT NULL CHECK (space IN ('memories','decisions','docs','library','skills')),
  number           integer NOT NULL,           -- per-project counter (handles m42 / d7 / L3)
  adr_number       integer CHECK (adr_number BETWEEN 1 AND 99999),
  slug             text NOT NULL CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND length(slug) <= 80),
  title            text NOT NULL CHECK (length(title) BETWEEN 1 AND 200 AND title !~ '[\r\n]'),
  type             text,                       -- memories only
  status           text NOT NULL,
  lifecycle        text NOT NULL DEFAULT 'active' CHECK (lifecycle IN ('active','stale','archived')),
  confidence       text CHECK (confidence IN ('low','medium','high')),  -- memories only
  tags             text[] NOT NULL DEFAULT '{}',
  anchors          text[] NOT NULL DEFAULT '{}',
  frontmatter      jsonb NOT NULL DEFAULT '{}', -- extra/unknown keys only (<= 8 KB)
  body             text NOT NULL DEFAULT '' CHECK (length(body) <= 200000),
  revision         integer NOT NULL DEFAULT 1,
  pinned           boolean NOT NULL DEFAULT false,
  decided_on       date,                       -- decisions: frontmatter `date`
  status_changed_at timestamptz NOT NULL DEFAULT now(),
  source_path      text,                       -- repo-relative path for mirrored ADRs/docs
  last_verified_at timestamptz NOT NULL DEFAULT now(),  -- creation counts as verification
  last_used_at     timestamptz,
  expires_at       timestamptz,                -- observations only (hard expiry)
  stale_since      timestamptz,
  archived_at      timestamptz,
  archive_reason   text CHECK (archive_reason IN ('stale','expired','manual')),
  push_conflict_at timestamptz,                -- set by a rejected repo push, cleared by the next accepted one
  provenance       text NOT NULL DEFAULT 'human' CHECK (provenance IN ('human','agent')),
                                               -- 'agent' after an MCP content write; 'human' after a web
                                               -- create/edit/verify/pin or a CLI push (a reviewed repo file)
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_by_label text NOT NULL,              -- actor label at creation; survives user deletion and import
  updated_at       timestamptz NOT NULL DEFAULT now(),  -- content writes only (no ORM $onUpdate)
  updated_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_by_label text NOT NULL,
  client_name      text CHECK (length(client_name) <= 64),  -- last writer's MCP client / 'web' / 'spoor-cli'
  UNIQUE (project_id, space, slug),
  UNIQUE (project_id, number),
  CHECK ((space = 'decisions') = (adr_number IS NOT NULL)),
  CHECK ((space = 'memories') = (type IS NOT NULL AND confidence IS NOT NULL)),
  CHECK (space <> 'memories' OR type IN ('decision','fact','procedure','observation')),
  CHECK (CASE space
           WHEN 'decisions' THEN status IN ('proposed','accepted','superseded','deprecated')
           ELSE status IN ('active','superseded') END),
  CHECK ((type = 'observation') = (expires_at IS NOT NULL)),
  CHECK ((lifecycle = 'stale') = (stale_since IS NOT NULL)),
  CHECK ((lifecycle = 'archived') = (archived_at IS NOT NULL AND archive_reason IS NOT NULL)),
  CHECK (cardinality(tags) <= 20 AND cardinality(anchors) <= 20),
  -- library pages are active or archived, never stale, expiring, pinned, mirrored or agent-written
  CONSTRAINT items_library_shape_check CHECK (space <> 'library' OR (source_path IS NULL AND push_conflict_at IS NULL
    AND pinned = false AND expires_at IS NULL AND stale_since IS NULL AND lifecycle IN ('active','archived')
    AND provenance = 'human' AND status = 'active')),
  -- skills (migration 0011): the library shape, plus the skill keys in frontmatter
  CONSTRAINT items_skills_shape_check CHECK (space <> 'skills' OR (source_path IS NULL AND push_conflict_at IS NULL
    AND pinned = false AND expires_at IS NULL AND stale_since IS NULL AND lifecycle IN ('active','archived')
    AND provenance = 'human' AND status = 'active'
    AND coalesce(jsonb_typeof(frontmatter->'name'), '') = 'string'
    AND frontmatter->>'name' ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(frontmatter->>'name') <= 64
    AND coalesce(jsonb_typeof(frontmatter->'description'), '') = 'string'
    AND length(frontmatter->>'description') <= 1024 AND btrim(frontmatter->>'description') <> ''
    AND coalesce(jsonb_typeof(frontmatter->'required'), 'boolean') = 'boolean'))
);
-- one live skill per name in a project (migration 0011); archiving frees the name
CREATE UNIQUE INDEX items_skill_name_uq ON items (project_id, (frontmatter->>'name'))
  WHERE space = 'skills' AND lifecycle <> 'archived';
CREATE UNIQUE INDEX items_adr_uq ON items (project_id, adr_number) WHERE adr_number IS NOT NULL;
CREATE UNIQUE INDEX items_source_uq ON items (project_id, source_path) WHERE source_path IS NOT NULL;
CREATE INDEX items_browse_idx ON items (project_id, space, lifecycle, status);
CREATE INDEX items_updated_idx ON items (project_id, updated_at DESC);
CREATE INDEX items_verified_idx ON items (project_id, last_verified_at DESC) WHERE lifecycle = 'active';
CREATE INDEX items_pinned_idx ON items (project_id) WHERE pinned;
CREATE INDEX items_tags_gin ON items USING gin (tags);
CREATE INDEX items_anchored_idx ON items (project_id) WHERE cardinality(anchors) > 0;
CREATE INDEX items_cleanup_idx ON items (project_id, lifecycle) WHERE space = 'memories';
CREATE INDEX items_created_idx ON items (created_at);  -- /admin/usage: items created per day (migration 0009)
-- the MCP create's same-text check (search-and-digest.md section 5, migration 0023); norm(x) =
-- lower(regexp_replace(btrim(x), '[[:space:]]+', ' ', 'g'))
CREATE INDEX items_same_text_idx ON items (project_id, space, md5(norm(title) || chr(10) || norm(coalesce(body, ''))));

CREATE TABLE item_revisions (            -- append-only, full snapshot per content revision
  item_id      uuid NOT NULL REFERENCES items(id) ON DELETE CASCADE,  -- cascade only under allow_purge
  revision     integer NOT NULL,
  title        text NOT NULL,
  body         text NOT NULL,
  status       text NOT NULL,
  frontmatter  jsonb NOT NULL,           -- FULL canonical frontmatter at this revision (columns + extras)
  change       text NOT NULL CHECK (change IN ('create','update','status','supersede','import','push')),
  actor_user_id uuid,                    -- no FK: rows are immutable, users may be deleted; NULL on imported rows
  actor_label  text NOT NULL,            -- email / 'service:<token name>' / 'system' / 'imported: <original label>'
  token_id     uuid,                     -- no FK, same reason; NULL on imported rows
  via          text NOT NULL CHECK (via IN ('web','mcp','cli','import','system')),
  client_name  text,
  imported_from jsonb,                   -- zip import only: {"via","actor_label","token_id","client_name"} as found
                                         -- in the archive; untrusted text, shown as "imported: …"
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id, revision)
);
CREATE INDEX item_revisions_created_idx ON item_revisions (created_at);  -- /admin/usage: revisions per day (0009)
CREATE TRIGGER item_revisions_append_only BEFORE UPDATE OR DELETE ON item_revisions
  FOR EACH ROW EXECUTE FUNCTION spoor_append_only();
```

What creates a revision: changes to title, body, status, type, confidence, tags, anchors, extras
(i.e. anything that appears in the exported Markdown except operational state). Operational state
(`pinned`, `lifecycle`, `last_verified_at`, `last_used_at`, `stale_since`, `archived_*`,
`push_conflict_at`, `provenance`) changes do NOT bump `revision` or `updated_at`; they are recorded in
`audit_log`. `updated_at` is set only by this statement (no Drizzle `$onUpdate`), because the stale rule
reads it as a freshness signal. Every content write (MCP, REST, push, restore with promotion) uses this
one complete statement:

```sql
WITH upd AS (
  UPDATE items SET title=$t, body=$b, status=$s, type=$type, confidence=$conf, tags=$tags, anchors=$a,
         frontmatter=$fm, decided_on=$dec, provenance=$prov,
         expires_at = CASE WHEN $type = 'observation'
                           THEN CASE WHEN type = 'observation' THEN expires_at
                                     ELSE now() + make_interval(days => $obs_days) END
                           ELSE NULL END,
         status_changed_at = CASE WHEN status IS DISTINCT FROM $s THEN now() ELSE status_changed_at END,
         lifecycle   = CASE WHEN lifecycle = 'stale' THEN 'active' ELSE lifecycle END,
         stale_since = CASE WHEN lifecycle = 'stale' THEN NULL ELSE stale_since END,
         revision = revision + 1, updated_at = now(), updated_by = $u, updated_by_label = $label,
         client_name = $c
  WHERE id = $id AND revision = $expected
  RETURNING *)
INSERT INTO item_revisions (item_id, revision, title, body, status, frontmatter, change,
                            actor_user_id, actor_label, token_id, via, client_name)
SELECT id, revision, title, body, status, $full_fm, $change, $u, $label, $tok, $via, $c FROM upd
RETURNING revision;
```
Right-hand column references in `SET` read the old row, so a stale item becomes active and a type change
to `observation` gets `now() + observation_days` (never `created_at + …`). 0 rows → re-read: missing →
`not_found`, otherwise `revision_conflict` (current revision returned). Chunk and wikilink-edge rewrites
run in the same transaction; the transaction first takes
`SELECT embedding_model, embedding_target FROM projects WHERE id=$p FOR SHARE` (search-and-digest.md §3).

```sql
CREATE TABLE chunks (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  item_id       uuid NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  project_id    uuid NOT NULL,                 -- denormalised for filtering
  space         text NOT NULL,                 -- denormalised for filtering
  ordinal       integer NOT NULL CHECK (ordinal >= 0),
  item_revision integer NOT NULL,              -- revision the chunk was built from
  text          text NOT NULL,                 -- chunk text incl. heading-path prefix (no 'passage: ')
  model         text NOT NULL,                 -- model tag
  dims          smallint NOT NULL CHECK (dims BETWEEN 1 AND 2000),
  embedding     vector,                        -- untyped; NULL = pending embedding
  tsv           tsvector GENERATED ALWAYS AS (to_tsvector('simple', spoor_unaccent(text))) STORED,
  -- embedding queue state (ADR-0075, migration 0014); meaningful only while embedding IS NULL
  embed_attempts smallint NOT NULL DEFAULT 0,               -- blamed input-level failures so far
  embed_next_at  timestamptz NOT NULL DEFAULT '-infinity',  -- not tried before; 'infinity' = parked
  embed_error    text,                                      -- sanitised last error, <= 300 chars (capped in code)
  UNIQUE (item_id, model, ordinal),
  CHECK (embedding IS NULL OR vector_dims(embedding) = dims)
);
CREATE INDEX chunks_tsv_gin ON chunks USING gin (tsv);
CREATE INDEX chunks_scope_idx ON chunks (project_id, model, space);
CREATE INDEX chunks_pending_idx ON chunks (model, embed_next_at, id) WHERE embedding IS NULL;  -- embed-pending's read order
CREATE INDEX chunks_pending_project_idx ON chunks (project_id, model) WHERE embedding IS NULL; -- per-project pending counts
-- one partial expression HNSW index per model tag (custom migration for the default model,
-- created by the re-embed job for others); name = 'chunks_hnsw_' || left(md5(tag), 12):
CREATE INDEX chunks_hnsw_<md5> ON chunks
  USING hnsw ((embedding::vector(384)) vector_cosine_ops) WITH (m = 16, ef_construction = 64)
  WHERE model = 'local:Xenova/multilingual-e5-small@q8/384';
```
`vector(384)` is the default model's width, not a column type: the column is untyped so a project can
re-embed to a model with a different dimension (deviation D1).

A pending chunk is **due** when `embedding IS NULL AND embed_next_at <= now()`, and **parked** when `embed_next_at =
'infinity'` (8 blamed failures, or at once for an input over the model's window). Fresh writes and imports are due at
`-infinity`; rows written by the re-embed job get `now()`, so they queue behind fresh writes. A blamed failure sets
`embed_next_at = now() + min(2^attempts minutes, 6 h)`; "Retry" resets all three columns. The item write path deletes
and inserts an item's chunks, so new text starts clean. Migration 0014 adds the columns with constant defaults and no
CHECK (no table rewrite or scan) and repairs pending rows stored with the old `dims = 1` fallback from the tag's
`/<dims>` suffix. Details: embedding-providers.md §3.

```sql
CREATE TABLE edges (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,  -- project of src
  src_id     uuid NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('refines','supports','depends_on','conflicts_with',
                                           'supersedes','drafted_from','wikilink')),
  dst_ref    text NOT NULL,        -- typed/system: target uuid, or 'shared:<space>/<slug>' for a shared target;
                                   -- wikilink: canonical link text ('auth-flow', 'adr-7', 'm42', 'shared:style-guide')
  dst_id     uuid REFERENCES items(id) ON DELETE SET NULL,   -- resolved target; NULL = dangling
  dst_project_id uuid REFERENCES projects(id) ON DELETE SET NULL, -- project of dst_id, set by the trigger (0018)
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_by_label text,           -- actor label; kept when the user is deleted or the edge is imported
  client_name text,
  UNIQUE (src_id, kind, dst_ref),
  CHECK (src_id <> dst_id)
);
CREATE INDEX edges_dst_idx ON edges (dst_id, kind);
CREATE INDEX edges_project_idx ON edges (project_id);   -- the project graph (migration 0006_edges_project_idx)
CREATE INDEX edges_dangling_idx ON edges (project_id, dst_ref) WHERE dst_id IS NULL;
-- one superseder per item (migration 0007_edges_one_superseder); a dangling supersedes edge never clashes
CREATE UNIQUE INDEX edges_one_superseder_uq ON edges (dst_id) WHERE kind = 'supersedes';
-- the incoming foreign edges of a provider (migration 0018_cross_project_edges)
CREATE INDEX edges_dst_project_idx ON edges (dst_project_id) WHERE dst_project_id <> project_id;

-- scope guard (custom migration): an edge belongs to its source's project, and nothing in _shared
-- points out of _shared; a project item may point only into its own project or into _shared
CREATE FUNCTION spoor_edge_scope() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE src_p uuid; dst_p uuid; shared_p uuid;
BEGIN
  SELECT project_id INTO src_p FROM items WHERE id = NEW.src_id;
  SELECT id INTO shared_p FROM projects WHERE kind = 'shared';
  IF NEW.project_id IS DISTINCT FROM src_p THEN
    RAISE EXCEPTION 'edge project must equal source project' USING ERRCODE = 'P0002';
  END IF;
  IF NEW.dst_id IS NOT NULL THEN
    SELECT project_id INTO dst_p FROM items WHERE id = NEW.dst_id;
    IF dst_p <> src_p AND (dst_p <> shared_p OR src_p = shared_p) THEN
      RAISE EXCEPTION 'edge crosses projects' USING ERRCODE = 'P0002';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER edges_scope BEFORE INSERT OR UPDATE OF src_id, dst_id, project_id ON edges
  FOR EACH ROW EXECUTE FUNCTION spoor_edge_scope();
```
The item service maps `P0002` to `read_only_space` (shared target in a write position) or `not_found`;
the trigger is the backstop, not the primary check.

Edge visibility on reads follows from that scope: `edges.project_id` is the source's project, so a regular project's
edges are the rows with its `project_id` (into the project, into `_shared`, or dangling), and `_shared`'s own rows link
two shared items. The per-item edges list and the project graph (api.md §5.5, §5.6) show a project its own rows plus the
`_shared` rows (in the graph only around a shared item it focuses on, because an edge between two ghosts is never
returned); `_shared` sees its own rows plus the project rows pointing into it, those only from the viewer's member
projects (all for an instance admin). `edges_project_idx` (migration `0006_edges_project_idx`) serves the whole-project
read.

Migration `0018_cross_project_edges.sql` (0.11, project-links.md §6) rewrites `spoor_edge_scope()` and adds `dst_project_id`:
the trigger sets it from `dst_id` (and keeps it when the target item goes), and an edge into **another regular project**
is allowed only while an `active` `project_links` row (consumer = the source's project, provider = the target's project)
exists (else `P0002`) and only for `refines`, `supports` and `depends_on` (else the custom SQLSTATE **`SPL05`**, mapped to
`wrong_space`). The `_shared` rule and the SPL01 guards are unchanged. A foreign edge stores the provider item's uuid in
`dst_ref`; a revoked link leaves it in place. The graph and the item's edges list show it only to callers who read the
provider (rendering, backlinks and the provider's right to remove an incoming edge: project-links.md §6).

Migration `0024_edge_scope_on_cascade.sql` adds one rule for deletes of many items. The foreign-key actions of one
`DELETE` run after all its rows are gone, in row order. When an edge's target comes first, its `ON DELETE SET NULL`
updates `dst_id` while the source is already missing, and the trigger refused the whole delete with `P0002`. Now an
`UPDATE` that keeps `src_id` and finds no source item passes unchecked: the `src_id` cascade of the same statement
deletes the edge right after. No edge without a source can get in this way. `src_id` has a `NOT NULL` foreign key to
`items` that is not deferrable, so a missing source is seen only inside the delete that removes it. An insert, or an
update that changes `src_id`, runs every check as before. The order of a delete no longer matters, so a project
restore and other multi-item deletes need no edges-first step.

Migration `0004_library_guards.sql` extends `spoor_edge_scope()` (the body above plus the library rules) and raises the
custom SQLSTATE **`SPL01`** (not `P0003`, which is plpgsql's built-in `too_many_rows`) when
(a) a non-library source points at a library page with `conflicts_with`, `supersedes` or `drafted_from`, or
(b) a library source has `conflicts_with` to a non-library item. The service maps `SPL01` to `wrong_space` (library wording).
Other outgoing links of a library page (`wikilink`, `refines`, `supports`, `depends_on`) may point at any item, in the project or
in `_shared`: they are a human choice at save time. The trigger does not restrict `dst_id` updates, because the human save path
re-resolves wikilinks with an upsert of `dst_id`; capture and takeover are refused in the services instead (claim filters
below). The same migration adds `spoor_library_revision_guard()` as a `BEFORE INSERT` trigger on `item_revisions`: a revision of
a library page whose `via` is `mcp` or `cli` raises **`SPL02`** (mapped to `read_only_space`), a backstop for every content write.
Migration `0012_skills_guards.sql` (ADR-0044) widens both functions from `library` to the human-only spaces, `library` and `skills`:
they are one side of the rule, so (a) and (b) read "library page or skill", an edge between a library page and a skill (a
`conflicts_with` included) is a human choice like any edge inside the library, and a revision of a skill made through MCP or the CLI
raises `SPL02`. Everything this section and the claim rules below say about a library page holds for a skill as well; a library page
or a skill may fill the dangling link of either.
Edge kinds: agent-settable `refines | supports | depends_on | conflicts_with` (src → dst;
`conflicts_with` is symmetric, stored once, queried both ways; the reverse-direction check and the insert
run under a transaction advisory lock on the unordered pair, so concurrent `a→b` and `b→a` store one edge);
system `supersedes` (new → old; at most one per old item, see below),
`drafted_from` (ADR → decision memory it was drafted from), `wikilink` (rewritten from the body on
every content revision; typed edges untouched). Cross-project edges are allowed from a project
item to a shared item, and (0.11) from a project item to an item of a project it has an active link to (kinds
`refines`, `supports`, `depends_on`), never from shared to a project (`spoor_edge_scope` above; `supersedes` and
`drafted_from` therefore never start in `_shared` through an agent path). `supersedes` and `drafted_from`
also never END in another project: no write path (including both import kinds) resolves them into
`_shared`, and an item's `superseded_by` counts only superseders of its own project. Wikilink grammar (shared regex in
`packages/shared`, fenced and inline code stripped first):
`\[\[(?:(shared):)?([^\[\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]`. Target text is canonicalised
(§0: `ADR-0007` → `adr-7`, `m42` stays `m42`, else slugify). Resolution order inside the source
project: handle forms by number (`m`, `d`, `l`, `k` and `adr-` refs), then slug in the source's own space, then docs, decisions, memories, with the human-only spaces ranking first for every source (library pages rank 0, skills 1, the source's own space 2, then docs, decisions, memories). A library source resolves handles and slugs in any space: its links are a human choice at save time, a link that resolves to nothing is stored dangling; `shared:` prefix →
shared project only. A newly created item has `refs_of_new = {slug, 'm<n>' | 'd<n>' | 'l<n>' | 'k<n>' | 'adr-<n>'}` (prefixed
`shared:` for a shared item) and, in its create transaction:
1. resolves dangling edges:
   `UPDATE edges SET dst_id=$new WHERE dst_id IS NULL AND kind='wikilink' AND project_id=ANY($scope) AND dst_ref=ANY($refs_of_new)`,
   with the source joined and `AND (s.space <> 'library' OR <new item's space> = 'library')`: a dangling link written in a
   library page is claimed only by a new library page;
2. takes over wikilinks whose slug text currently resolves to a lower-precedence item (for example a memory
   `auth-flow` when the new item is doc `auth-flow`) in the same scope, except links whose source is a library page
   (`s.space <> 'library'`): a resolved library link is never taken over by a newer item.
Capture is therefore blocked: an agent cannot redirect a library link by creating a slug twin later.
When a human re-saves a library page, wikilinks whose ref text is unchanged keep their stored target; an unchanged dangling ref resolves later only to a library page; refs newly added in that save resolve normally (library pages rank first); to repoint a link the human changes the ref text, for example to the item's handle. Both updates map edge
errors through `mapEdgeError`.
For a shared item the scope is every project.

**One superseder per item.** An item has at most one incoming `supersedes` edge (`edges_one_superseder_uq`).
A supersede (REST, MCP `spoor_supersede`, a create with `supersedes`, `spoor_decide` with `supersedes`, push) first
locks the old item's row (`FOR UPDATE`), then checks the revision when given, then looks for a `supersedes` edge from
another item. If one exists, the write fails with `409 revision_conflict` (`details.superseded_by: {handle, revision}`)
and its transaction rolls back, including the new item a create would have added. So of two concurrent supersedes of one
item, the second waits for the first and then fails. A retry by the same successor is a no-op. Push and `adr/import`
do not fail the file: they skip the edge and return the warning `supersede_conflict` (section 7). Both import kinds
keep the earliest `supersedes` edge per target and turn later ones into `refines` (dropped when that `refines` edge
already exists), with a note. Migration 0007 repaired existing data the same way before it built the index; it does not
change statuses. If a write skips the locked check, the index refuses the edge and `addEdge` maps the unique violation to
the same 409. The edge counts only while the old item is `superseded`: an item that went back to another status (possible
once its successor is itself superseded, see the sticky status in section 7) keeps a stale incoming edge, and the next
supersede of it, under the same row lock, first turns that edge into `refines` (dropped when that `refines` edge already
exists), so the new successor takes the slot.

**Possible duplicates** (migration `0008_duplicate_pairs`): a create saved next to a similar item whose values agree
(search-and-digest.md §5 step 6) records the pair, read by the review queue (cleanup-and-jobs.md §6).
```sql
CREATE TABLE duplicate_pairs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id         uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  new_item_id        uuid NOT NULL REFERENCES items ON DELETE CASCADE,  -- the create that was saved
  existing_item_id   uuid NOT NULL REFERENCES items ON DELETE CASCADE,  -- the similar item it was saved next to
  cos                real NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  dismissed_at       timestamptz,                                       -- "Not a duplicate"
  dismissed_by       uuid REFERENCES users ON DELETE SET NULL,
  dismissed_by_label text,
  CONSTRAINT duplicate_pairs_pair_uq UNIQUE (new_item_id, existing_item_id),
  CHECK (new_item_id <> existing_item_id)
);
CREATE INDEX duplicate_pairs_open_idx ON duplicate_pairs (project_id, created_at DESC) WHERE dismissed_at IS NULL;
CREATE INDEX duplicate_pairs_existing_idx ON duplicate_pairs (existing_item_id);
```
A pair is open while `dismissed_at` is null and both items are not archived and active or accepted; an archived or superseded
item hides its pairs (a restore brings them back), a deleted item takes them with it. Pairs are not exported.
The similarity check runs before the create's transaction, so the similar item may be deleted in between: the pair is
inserted only while that item still exists (`INSERT … SELECT … WHERE EXISTS (… FOR KEY SHARE)`), and the create is saved
without it otherwise.

**Hard delete of an item** (purge transaction): incoming typed, `supersedes` and `drafted_from` edges are
deleted (they have no meaning without their target); incoming wikilinks become dangling (`dst_id NULL`,
by the FK); typed edges written by another project (0.11) go too, with one audit row in that project. An item whose only `supersedes` source was the deleted item goes back to `status='active'`
(memory) or `'accepted'` (decision) with a `change='status'` revision by the deleting user.

## 4. Audit and jobs

```sql
CREATE TABLE audit_log (                -- append-only (same trigger); hard deletes leave their row
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at            timestamptz NOT NULL DEFAULT now(),
  project_id    uuid,                   -- NULL = instance-level (users, invites, projects); no FK
  actor_user_id uuid,                   -- no FK (immutable rows)
  actor_label   text NOT NULL,
  token_id      uuid,
  via           text NOT NULL CHECK (via IN ('web','mcp','cli','import','system')),
  client_name   text,
  action        text NOT NULL,          -- 'item.create','item.update','item.verify','item.pin','item.stale',
                                        -- 'item.archive','item.restore','item.delete','edge.add','edge.remove',
                                        -- 'item.push','item.push_rejected','item.dedupe_hit',
                                        -- 'item.secret_guard' (data: action blocked|warned, labels, fields; never the value),
                                        -- 'review.duplicate_dismissed','token.create',
                                        -- 'token.revoke','member.set','member.remove','project.update',
                                        -- 'item.expire','project.settings','project.import',
                                        -- 'device.approve','device.deny'; instance-level
                                        -- (project_id NULL): 'project.create','project.delete','job.run',
                                        -- 'user.*', 'invite.*', ...
  item_id       uuid,
  item_handle   text,                   -- snapshot 'm42' / 'ADR-0007', relative to project_id (plain in _shared)
  summary       text NOT NULL CHECK (length(summary) <= 300),
  data          jsonb NOT NULL DEFAULT '{}'   -- e.g. {"revision":[3,4]}, never secrets or bodies;
                                        -- imported rows: {"imported_from":{…}} (§8 step 3)
);
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION spoor_append_only();
CREATE INDEX audit_project_idx ON audit_log (project_id, at DESC);
CREATE INDEX audit_item_idx ON audit_log (item_id, at DESC) WHERE item_id IS NOT NULL;

CREATE TABLE job_locks (                -- scheduler lease, one row per job name (seeded at startup)
  name         text PRIMARY KEY,
  locked_until timestamptz NOT NULL DEFAULT '-infinity',
  locked_by    text,                    -- instance id (hostname:pid)
  last_run_at  timestamptz,
  last_status  text CHECK (last_status IN ('ok','error')),
  last_error   text
);

CREATE TABLE job_runs (                 -- history for the admin UI; pruned to 30 days
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text NOT NULL,
  project_id  uuid,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status      text NOT NULL CHECK (status IN ('running','ok','error')),
  stats       jsonb NOT NULL DEFAULT '{}',   -- {"staled":3,"archived":1,"expired":2} / {"embedded":120,"remaining":0}
  error       text
);
CREATE INDEX job_runs_name_idx ON job_runs (name, started_at DESC);
```
```sql
CREATE TABLE request_log (              -- agent requests, kept 14 days (ADR-0018); not append-only
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at            timestamptz NOT NULL DEFAULT now(),
  project_id    uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('read','write')),
  surface       text NOT NULL CHECK (surface IN ('mcp','cli')),
  operation     text NOT NULL,          -- tool name 'spoor_search' or 'GET /context'
  actor_user_id uuid,                   -- snapshots, no FKs (like audit_log)
  actor_label   text NOT NULL,          -- email or 'service:<token name>'
  token_id      uuid,
  token_name    text,
  token_prefix  text,
  client_name   text,                   -- MCP initialize client or CLI user agent
  space         text,                   -- targeted or written, when one
  memory_type   text,
  handles       text[] NOT NULL DEFAULT '{}',  -- read or written, at most 50
  query         text CHECK (length(query) <= 200),
  outcome       text NOT NULL,          -- 'ok' or the error code
  duration_ms   integer NOT NULL,
  data          jsonb NOT NULL DEFAULT '{}'    -- digest files, tags, budget, HTTP status
);
CREATE INDEX request_log_project_idx ON request_log (project_id, id DESC);  -- also the dashboard's activity and 14-day stats
CREATE INDEX request_log_project_kind_idx ON request_log (project_id, kind, id DESC);
CREATE INDEX request_log_at_idx ON request_log (at);  -- purge-ephemeral, /admin/usage
CREATE INDEX request_log_project_at_idx ON request_log (project_id, at);  -- the project request statistics (0.11, migration 0016)
```
```sql
CREATE TABLE resource_samples (         -- host resources for /admin/usage, kept 14 days (ADR-0033, migration 0009)
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at                  timestamptz NOT NULL DEFAULT now(),
  host                text NOT NULL,      -- os.hostname() of the instance that held the job's lease
  cpu_percent         real,               -- process CPU since the previous sample, percent of one core
  load_avg1           real NOT NULL,      -- 1-minute load average
  rss_bytes           bigint NOT NULL,
  heap_used_bytes     bigint NOT NULL,
  event_loop_delay_ms real,               -- p99 since the previous sample; NULL on the first sample
  db_size_bytes       bigint NOT NULL,    -- pg_database_size(current_database())
  db_connections      integer NOT NULL,   -- pg_stat_activity rows of this database
  pool_total          integer,            -- the app pool's open connections; NULL without pool counters
  pool_waiting        integer,
  mcp_sessions        integer NOT NULL,   -- open MCP sessions of that process
  embeddings_pending  integer NOT NULL    -- chunks with embedding IS NULL
);
CREATE INDEX resource_samples_at_idx ON resource_samples (at);
```
The `resource-sample` job writes one row every 5 minutes (cleanup-and-jobs.md §4) and `purge-ephemeral` deletes
rows older than 14 days. Rows are not append-only and have no project.
```sql
CREATE TABLE live_sessions (            -- what agent sessions report right now (0.9, migration 0013); not append-only
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  owner         text NOT NULL,          -- 'u:<user id>', or 't:<token id>' for a service token
  session_key   text NOT NULL,          -- the client's session id
  user_id       uuid REFERENCES users(id) ON DELETE SET NULL,
  token_id      uuid,                   -- the token of the last event (no FK: a revoked token leaves the row)
  token_name    text,
  client        text,                   -- 'claude-code'
  model         text,
  effort        text,
  title         text,
  prompt        text,                   -- excerpt, at most 160 characters
  state         text NOT NULL DEFAULT 'idle' CHECK (state IN ('working','idle')),  -- the main session
  state_ts      bigint NOT NULL DEFAULT 0,       -- client clock (ms) of the event that set state, tool or prompt
  detail        boolean NOT NULL DEFAULT false,  -- the full hook block reports, not only start and turn end
  tool_name     text,
  tool_target   text,
  agents        jsonb NOT NULL DEFAULT '{}',     -- {<agent id>: {type, tool, target, at, started_at?, stopped?, stopped_at?,
                                                 -- parent?, linked?, model?, model_source?}}; at most 16, the newest by `at`
  turns         integer NOT NULL DEFAULT 0,
  spoor_calls   integer NOT NULL DEFAULT 0,
  skills_spoor  integer NOT NULL DEFAULT 0,
  skills_other  integer NOT NULL DEFAULT 0,
  skill_names   jsonb NOT NULL DEFAULT '[]',     -- the first 10 distinct names
  last_skill    text,
  last_skill_ts bigint,                          -- with last_skill: the same name within 5 s is one use
  started_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  ended_at      timestamptz,
  ended_ts      bigint,                          -- client clock (ms) of the end: only a later start or prompt reopens
  stats         jsonb NOT NULL DEFAULT '{}',     -- 0.11: {ops:{<op>:n}, errors, writes, hits, handles_used, tokens_injected:{tool,digest,recall}, dropped, refused}; a missing key is 0
  events_n      integer NOT NULL DEFAULT 0,      -- 0.11: rows of this session in live_events (the ring's counter)
  CONSTRAINT live_sessions_owner_key UNIQUE (project_id, owner, session_key)
);
CREATE INDEX live_sessions_project_idx ON live_sessions (project_id, last_seen_at DESC);
```
Every event of the reporter is one statement on this table (`INSERT … ON CONFLICT DO UPDATE`; `session_end` and
`agent_stop` are plain updates), so counters are atomic and the state survives a restart. The statement reads
`live.enabled` under a share lock on the project row, and the settings change deletes the rows under that row's update
lock, so no event writes a row after the switch. The only state outside the
table is the per-token event budget, in memory. Status is computed when the table is read (api.md §7.4): a row is live
while `ended_at IS NULL` and `last_seen_at` is younger than 1800 s.

Retention, per project: every live row stays; of the finished ones (ended, or lost: not ended and silent for 1800 s) the
newest `max(1, 5 − live)` are shown and kept, however old they are, so a project always has its last finished session.
An ended row outside that rank is deleted. A lost row outside it stays until 24 hours after its last event, so a
session that reports again finds its counters, and is deleted then. The delete runs after the first event of each new
session and in `purge-ephemeral`; it tests each row again as it is at the moment of the delete, so a session that is
being reopened just then is kept. Switching `live.enabled` off deletes the project's rows, and the delete also removes
any row of a project that has the setting off. The table's data is left out of backups (`--exclude-table-data`) and is
never part of a project export; a full restore therefore starts with no live sessions. Sessions of MCP clients without
hooks are not stored here: their cards are derived from `request_log` at read time.

**Event history (0.11, migration 0016).** Each event of the reporter is also appended to `live_events`, in the same
transaction as the session statement (so under the same share lock on the project row):
```sql
CREATE TABLE live_events (              -- the history of one live session: a bounded ring, owned by the session row
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,   -- arrival order (async hooks: not event order)
  session_id         uuid NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
  project_id         uuid NOT NULL,       -- denormalised for the live.enabled delete; no FK, the session's cascade removes the rows
  ts                 timestamptz NOT NULL, -- the event clock, capped at the server's; readers sort by it
  kind               text NOT NULL CHECK (kind IN ('session_start','prompt','tool','tool_end','agent_start','agent_stop',
                                                   'waiting','turn_end','spoor','inject','session_end')),
  agent_id           text,                -- the emitter, null = the main agent (an Agent call's result: the caller, from agent.parent_id)
  parent_agent_id    text,                -- agent_start only, set when the spawn is known (data.link); null alone is not "main"
  tool_use_id        text,                -- Claude Code's id; pairs tool and tool_end, and an agent_start with its spawn
  prompt_id          text,                -- the turn
  name               text,                -- tool name; subagent type (agent_*); Spoor operation (spoor)
  target             text,                -- the same filtered target as live_sessions.tool_target (at most 120)
  model              text,                -- the model of the agent the row is about (the spawned one on an Agent result)
  model_source       text CHECK (model_source IN ('requested','resolved','transcript','inherited','meta')),
  duration_ms        integer,
  outcome            text CHECK (outcome IN ('ok','error','interrupted')),
  data               jsonb NOT NULL DEFAULT '{}',  -- spoor: {size}, once matched also {hits, handles, outcome};
                                                   -- Agent call: {requested_model}; its result: {spawned_agent_id, background?};
                                                   -- agent_start: {link, declared, parent}; inject: {via, items, tokens};
                                                   -- turn_end, agent_stop: {background_tasks:[{type,status,name?}]}
  matched_request_id bigint                -- the request_log row a spoor event was matched to (read-only; never written there)
);
CREATE INDEX live_events_session_idx ON live_events (session_id, id);
CREATE INDEX live_events_project_idx ON live_events (project_id);
CREATE UNIQUE INDEX live_events_matched_idx ON live_events (matched_request_id) WHERE matched_request_id IS NOT NULL;
```
- **No prompt text.** A `prompt` row is a turn marker (`prompt_id`); the excerpt stays on the session row for the card.
  No tool output and no search query. The hits and handles of a Spoor call are not reported by the hook: they are
  copied from its request-log row by the read-only match (Attribution, below).
- **The ring.** `events_n` counts the rows, so no event runs a `COUNT(*)`. When it passes `LIVE_EVENTS_MAX` (2000) the
  oldest `tool` and `tool_end` rows of the session (by `ts`) are deleted in the same transaction and `stats.dropped`
  counts them. Rows of kind `agent_start`, `agent_stop`, `spoor`, `inject`, `prompt`, `turn_end`, `waiting` and
  `session_*` are never dropped; if only those are left and the cap is full, the new event is refused (and counted in
  `stats.refused`), so a session never holds more than 2000 rows.
- **Subagent entries.** `agents` entries gain `started_at` (SubagentStart), `stopped_at` (a stopped entry keeps what it
  had and is marked `stopped`, up to the cap of 16 by `at`), `parent` and `linked`, and `model` with `model_source`. A
  model replaces the entry's only from an equal or better source (`transcript` > `resolved` = `meta` > `requested` >
  `inherited`). `meta` is the model of the sub-agent's `meta.json` read at SubagentStart. `requested` is the alias of the
  spawn call (kept in the call row's `data.requested_model`), applied when the spawn is linked. `inherited` is set when a
  child is linked and no source named a model: the spawner's model, for the main agent the session's `model`; a better
  source replaces it later. An `agent_start` that carries a `tool_use_id` is marked `data.declared` (and `data.parent`
  with the spawner's id) and is linked exactly to the `Agent` call with that id, never by the unique rule.
- **Spawn matching.** A child (`agent_start`) is linked to the `Agent` call that spawned it only when that is certain,
  from whichever event arrives last (the report hooks are async): *exact* when the call's result (`tool_end` with
  `spawned_agent_id`, same `tool_use_id`) names the agent, and an exact link also corrects a unique one; *unique* when,
  in the same `prompt_id`, exactly one spawn and one start of that type (`subagent_type`, or `general-purpose` when the
  call named none) are still unlinked. Anything else is left "origin unknown": `parent_agent_id` stays null, `data.link`
  and the entry's `linked` are absent. Background and workflow tasks are not agents with a start: they are only the
  coarse `background_tasks` list on a `turn_end` or `agent_stop` row.
- **Stats.** `live_sessions.stats` is updated in the statement that appends the event: `ops.<op>` per Spoor operation,
  `errors` (failed Spoor calls; a failed `Agent` call is not counted), `writes` (successful Spoor calls other than `context`, `get`, `search`), `tokens_injected`
  by source (`tool`: the hook's size estimates of Spoor results; `digest` and `recall`: `chars / 4` of what the hook's
  own REST calls injected, from the `Spoor-Session` header), `hits` and `handles_used` (handles of the `search` and
  `get` calls matched to the request log, below), `dropped` (tool events the ring deleted) and `refused` (protected events it could not store).
  The sums are computed as bigint (one Spoor result may count up to `LIVE_SPOOR_SIZE_MAX` tokens).
- **Attribution.** `live_events.matched_request_id` is the `request_log.id` a `spoor` event was matched to: read-only,
  only when exactly one unclaimed row of the same token and operation lies within 5 s; unique among live events
  (`live_events_matched_idx`, partial). The matched row's handle count, first 10 handles and outcome are copied into the
  event's `data` (`hits`, `handles`, `outcome`). An `inject` event has `name` `digest` or `recall` and `data`
  `{via, items, tokens}`. Nothing is written to `request_log`.
- **Retention** is the session's: the rows go with the session (the prune, the project's deletion, and the
  `live.enabled` switch, which deletes the sessions and so the events). The table is in `DUMP_EXCLUDED_TABLE_DATA` (its
  data is not in a backup, so a project restore and a full restore start without it), is never in an export or a
  transfer, and nothing about it is written to `request_log` or the audit log.
```sql
CREATE TABLE embedding_model_health (   -- health per model tag (ADR-0075, migration 0014); ephemeral, not append-only
  tag                  text PRIMARY KEY,
  last_ok_at           timestamptz,
  last_error_at        timestamptz,
  last_error_kind      text,             -- ProviderError kind: 'unreachable', 'not_found', 'timeout', ...
  last_error_level     text CHECK (last_error_level IS NULL OR last_error_level IN ('provider','model','systemic','chunk')),
  last_error           text CHECK (last_error IS NULL OR length(last_error) <= 300),  -- sanitised; instance admins only
  consecutive_failures integer NOT NULL DEFAULT 0,
  backoff_until        timestamptz,      -- the model is skipped by embed-pending and the inline write path until then
  batch_size           smallint,         -- the tuner's current size, for display
  last_latency_ms      integer,
  updated_at           timestamptz NOT NULL DEFAULT now()
);
```
Written by `embed-pending` and by inline embedding calls; shared by every project on the tag, so its error text is
shown to instance admins only (ADR-0073). No foreign key: a tag is not a row. Its data is left out of backups and is
rebuilt by the next requests (embedding-providers.md §3.3, §13).

Embedding providers and models (0.10.0, migration 0015, ADR-0066 and ADR-0068; embedding-providers.md §5 to §8):
```sql
CREATE TABLE embedding_providers (      -- configured providers; env values are an in-memory overlay, never written here
  id                text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9-]{0,31}$'),  -- tag prefix, settings.embedding.provider
  kind              text NOT NULL CHECK (kind IN ('local','openai','voyage','ollama','cloudflare','gemini','openai_compatible')),
  label             text NOT NULL DEFAULT '' CHECK (length(label) <= 80),
  enabled           boolean NOT NULL DEFAULT true,
  config            jsonb NOT NULL DEFAULT '{}',   -- non-secret fields only: base_url, keep_alive, auto_pull, account_id, ...
  secret_enc        text CHECK (secret_enc IS NULL OR secret_enc ~ '^v1\.[A-Za-z0-9_-]{11}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$'),
  secret_updated_at timestamptz,                   -- secret_enc: AES-256-GCM under SPOOR_SECRETS_KEY (ADR-0067)
  default_model_id  uuid,                          -- FK below (deferrable: the two tables reference each other)
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  config_changed_at timestamptz NOT NULL DEFAULT now(), -- the last request-relevant change; auto-pull's 3-failure stop counts from it
  updated_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT embedding_providers_reserved_ids CHECK (id NOT IN ('local','openai','voyage','ollama') OR kind = id),
  CONSTRAINT embedding_providers_id_kind_uq UNIQUE (id, kind)
);
CREATE TABLE embedding_models (         -- models enabled on a provider; the identity never changes (ADR-0068)
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id      text NOT NULL,
  kind             text NOT NULL,                  -- the provider's kind, denormalised for the per-kind CHECKs
  tag              text NOT NULL UNIQUE CHECK (tag ~ '^[A-Za-z0-9:/@._-]+$' AND length(tag) <= 200),
  model            text NOT NULL CHECK (length(model) BETWEEN 1 AND 160 AND (position('@' IN model) = 0 OR kind = 'cloudflare')),
  variant          text NOT NULL DEFAULT '' CHECK (variant ~ '^([a-z0-9._-]{1,32})?$'),
  dims             smallint NOT NULL CHECK (dims BETWEEN 1 AND 2000),
  family           text,                           -- dedupe and recall defaults (ADR-0072); NULL = uncalibrated
  catalog_key      text,                           -- NULL = custom model
  label            text NOT NULL DEFAULT '' CHECK (length(label) <= 80),
  max_input_tokens integer NOT NULL CHECK (max_input_tokens BETWEEN 64 AND 131072),
  query_prefix     text NOT NULL DEFAULT '' CHECK (length(query_prefix) <= 200),
  passage_prefix   text NOT NULL DEFAULT '' CHECK (length(passage_prefix) <= 200),
  options          jsonb NOT NULL DEFAULT '{}',    -- send_dimensions, pooling, request_format, task types
  ollama_digest    text CHECK (ollama_digest IS NULL OR ollama_digest ~ '^(sha256:)?[0-9a-f]{12,64}$'),
  origin           text NOT NULL DEFAULT 'admin' CHECK (origin IN ('builtin','env','admin')),
  enabled          boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT embedding_models_provider_fk FOREIGN KEY (provider_id, kind)
    REFERENCES embedding_providers (id, kind) ON DELETE RESTRICT,
  CONSTRAINT embedding_models_cloudflare_model
    CHECK (kind <> 'cloudflare' OR (model ~ '^@cf/[a-z0-9-]+/[A-Za-z0-9._-]+$' AND model !~ '(^|/)\.\.(/|$)')),
  CONSTRAINT embedding_models_gemini_model CHECK (kind <> 'gemini' OR model ~ '^[a-z0-9][a-z0-9.-]{0,79}$')
);
CREATE INDEX embedding_models_provider_idx ON embedding_models (provider_id);
ALTER TABLE embedding_providers ADD CONSTRAINT embedding_providers_default_model_fk FOREIGN KEY (default_model_id)
  REFERENCES embedding_models (id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE embedding_provider_status (  -- the last probe or test of a provider; ephemeral, not in backups
  provider_id text PRIMARY KEY REFERENCES embedding_providers(id) ON DELETE CASCADE,
  checked_at  timestamptz NOT NULL,
  reachable   boolean NOT NULL,
  version     text CHECK (version IS NULL OR length(version) <= 40),
  models      jsonb NOT NULL DEFAULT '[]',  -- Ollama /api/tags: [{name, size, digest, family, quantization}], at most 500
  loaded      jsonb NOT NULL DEFAULT '[]',  -- Ollama /api/ps: [{name, size_vram, expires_at, context_length}]
  error       text CHECK (error IS NULL OR length(error) <= 300)
);
CREATE TABLE ollama_pulls (             -- model pulls (ADR-0070); ephemeral, not in backups
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id  text NOT NULL REFERENCES embedding_providers(id) ON DELETE CASCADE,
  model        text NOT NULL,
  reason       text NOT NULL CHECK (reason IN ('startup','probe','enable','manual','not_found')),
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
  status_text  text CHECK (status_text IS NULL OR length(status_text) <= 120),
  total        bigint,                    -- bytes, summed over layers
  completed    bigint,
  error        text CHECK (error IS NULL OR length(error) <= 300),
  holder       text,                      -- the runner's process id; with progress_at the heartbeat (stale after 2 min)
  progress_at  timestamptz,
  requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz,
  finished_at  timestamptz
);
CREATE UNIQUE INDEX ollama_pulls_open_idx ON ollama_pulls (provider_id, model) WHERE status IN ('queued','running');
CREATE INDEX ollama_pulls_created_idx ON ollama_pulls (created_at DESC);
```
Migration 0015 seeds the built-in provider `local` (label `Built-in`) and its model
`local:Xenova/multilingual-e5-small@q8/384` (`origin = 'builtin'`, prompts `query: ` / `passage: `, 512 tokens) and
makes it the provider's default; the tag equals the server's `LOCAL_TAG` (a migration test pins it). Env providers and
models are inserted at startup by `seedEmbeddingConfig`, never by SQL. The tag CHECK is the text of
`EMBEDDING_TAG_RE` of `@spoor/shared`, the pattern `assertSafeTag` and zod use too (a test compares them); the model and
variant are read from the row, never parsed from the tag. The only `@` a model name may hold is Cloudflare's leading
`@cf/` (its own CHECK allows no other), so the tag's `@variant` stays the last `@`. There is no foreign key from
`projects.embedding_model`, `projects.embedding_target` or `chunks.model` to `embedding_models.tag`: a tag may exist in
data without a configured model (an old model after a cut-over, a restore), and that project stays FTS-only. A provider
that still has models cannot be deleted (`RESTRICT`); deleting a provider's default model clears `default_model_id`.
Every write goes through the embedding config service (`modules/search/config-service.ts`, ADR-0068): one transaction
under the `spoor-embedding-config` advisory lock with a fresh `embedding_generation` id. A model's identity (`tag`,
`model`, `variant`, `dims`, `family`, prefixes, `options`) never changes; only `label` and `enabled` do. A tag that a
row already has is 409 `already_exists`, and one that still has rows in `chunks` is 409 `tag_has_data` (the admin
picks another variant). Disabling or deleting a model, and disabling or deleting a provider, takes `FOR UPDATE` on the
rows and checks the references in the same transaction: a project's `embedding_model`, `embedding_target` or pinned
`settings.embedding.model` (409 `model_in_use`), a provider's default model or the instance default (409
`default_model`), a model or provider env names (409 `env_locked`), the built-in `local` rows (409 `builtin`). A
change to `base_url`, `account_id`, `keep_alive`, `send_encoding_format`, `allow_plain_http` or the secret resets the
parked and backing-off chunks of the provider's models (`embed_attempts = 0, embed_next_at = '-infinity'`) and clears
their `backoff_until`. `secret_enc` is written only with `SPOOR_SECRETS_KEY` (409 `secrets_key_missing`), and a change
of the URL origin or the Cloudflare `account_id` of a provider with a stored secret needs the secret again (409
`secret_rebind_required`).
Two `instance_settings` keys belong to it (no schema change): `embedding` = `{default_model: tag | null}`, the instance
default, and `embedding_generation` = `{id: uuid}`, replaced with a fresh random id by one `UPDATE` in the same
transaction as any change to these tables or to `embedding` (ADR-0069).
```sql
CREATE TABLE instance_settings (        -- instance-wide settings edited in the web UI (ADR-0040, migration 0010)
  key        text PRIMARY KEY,          -- 'backup': BackupSettings of packages/shared/src/api/backups.ts;
                                        -- 'embedding', 'embedding_generation' (0.10.0, see above);
                                        -- 'two_factor': {policy: off|admins|all} (no row = off, unreadable = all)
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE export_tasks (             -- async Markdown zips (ADR-0041, migration 0010)
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id        uuid REFERENCES projects(id) ON DELETE SET NULL,  -- live source; NULL for a backup source or once deleted
  backup_id         text,               -- backup source: the bundle id
  source_project_id uuid,               -- backup source: the project's id inside the bundle
  format            text NOT NULL CHECK (format IN ('markdown')),
  requested_by      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status            text NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued','running','ready','failed','expired')),
  file_name         text,               -- spoor-<slug>-markdown-<YYYYMMDD>.zip, set when the task is created
  size_bytes        bigint,
  sha256            text,
  error             text,               -- safe one-line message
  heartbeat_at      timestamptz,        -- the runner's; a running row older than 5 min is failed by the exports job
  created_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz,
  expires_at        timestamptz         -- ready + 24 h; then the file is deleted and the row is 'expired'
);                                      -- the exports job drops failed and expired rows after 30 days
CREATE INDEX export_tasks_status_idx ON export_tasks (status, created_at);
CREATE INDEX export_tasks_requested_by_idx ON export_tasks (requested_by, created_at DESC);
CREATE INDEX export_tasks_project_idx ON export_tasks (project_id, created_at DESC);
```
Backups themselves have no table: the backup directory is the catalog (ADR-0038). A full restore keeps the live
`instance_settings` `backup` value (ADR-0039) and, for a backup of this instance, the live `two_factor` value.
Project deletion (instance admin, UI only) sets `spoor.allow_purge` and cascades everything.
`audit_log` rows of the project are kept (no FK) and are purged only by that same transaction.

## 5. Frontmatter schema per space

Files and exports use YAML frontmatter (`yaml` 2.9.1, `schema: 'core'`, `maxAliasCount: 20`).
Canonical key order on output is the table order. Unknown keys → `items.frontmatter` (round-trip).

Common to all spaces:

| key | type | req | default | maps to |
|---|---|---|---|---|
| `spoor_id` | uuid | no (server assigns) | — | `id` |
| `title` | string, 1–200, single line | no in files¹ | — | `title` |
| `tags` | string[] ≤20, `^[a-z0-9][a-z0-9_/-]{0,39}$` | no | `[]` | `tags` |
| `anchors` | string[] ≤20, repo-relative path/glob ≤256 chars | no | `[]` | `anchors` |
| `pinned` | bool | no | `false` | `pinned` (operational: applied only when an import or push **creates** the item) |
| `last_verified` | ISO date or date-time | no | creation time | `last_verified_at` (operational: same rule) |
| `relations` | `[{kind: refines\|supports\|depends_on\|conflicts_with, to: <handle\|uuid>}]` | no | `[]` | typed `edges` |
| `supersedes` | handle/uuid | no | — | `supersedes` edge |
| `superseded_by` | handle | output only | — | derived from edges |

Export writes `relations[].to`, `supersedes` and `drafted_from` as `spoor_id` uuids (a shared target as
`shared:<space>/<slug>`), so an archive never depends on another project's handle numbers. Repo files
written by the CLI keep handles. Server-owned extras (`renumbered_from`, `original_status`) survive a push
whose file lacks them.

¹ Title fallback: first `# H1` (with `ADR-0007:` / `7.` prefixes stripped for decisions), then the
humanised file name. MCP tools always require `title`.

`memories`:

| key | type | req | default |
|---|---|---|---|
| `type` | `decision\|fact\|procedure\|observation` | **yes** | — |
| `confidence` | `low\|medium\|high` | no | `medium` (`high` for `spoor_decide`) |
| `status` | `active\|superseded` | output only | `active` |
| `expires` | ISO date-time | output only; observations | `now() + observation_days` at create or at the type change to `observation` |

`decisions` (ADR):

| key | type | req | default |
|---|---|---|---|
| `adr` | integer ≥1 | no | file-name prefix, H1 number, else `next_adr_number` |
| `status` | `proposed\|accepted\|superseded\|deprecated` | no | `proposed` (web create, drafted ADRs); `accepted` for a repo file (push or `adr/import`) with neither a `status` key nor a `## Status` section |
| `date` | `YYYY-MM-DD` | no | today on create; absent on import if the file has none → `decided_on` NULL |
| `deciders` | string[] | no | — (extra) |
| `drafted_from` | handle[] | no | — (`drafted_from` edges) |

Import status mapping when there is no `status` key: first word of a `## Status` section (MADR /
adr-tools), lower-cased; `rejected` → `deprecated` (original kept as extra `original_status`);
`superseded by …` → `superseded` plus a `supersedes` edge when the ref resolves. This mapping applies to
push and `adr/import`; the manifest-less folder import of §8 does not apply it yet (deviations.md G9).

`library`: only the common keys, except that `pinned` is refused (`invalid_input`) and the item is always `active`; the
lifecycle is `active` or `archived`, and export writes no `status`, `expires` or `last_verified` for it. Library pages are never
repo-mirrored: `source_path` is always NULL.

`skills` (ADR-0044): the library rules above, plus three keys that are validated (`skillMetaShape` in `@spoor/shared`) but stored with
the extras in `items.frontmatter`, so revisions, export and import carry them with no column of their own (Spoor decision m78):

| key | type | req | rule |
|---|---|---|---|
| `name` | string | yes | 1–64 chars of `a-z`, `0-9` and `-`; no leading, trailing or double hyphen (the agentskills.io rule); unique among the project's skills that are not archived (`items_skill_name_uq`, 409 `already_exists`) |
| `description` | string | yes | 1–1024 code points, not blank: what the skill does and when to use it |
| `required` | boolean | no | `_shared` only, default false: true = active in every project, false = optional, active where a project names it in `skills.optional` (§2.1). On a project's own skill `true` is refused (`invalid_input`) and `false` is dropped; an import keeps the key as written and it is ignored outside `_shared` |

The body is the `SKILL.md` body; a skill is one document with no bundled files (ADR-0020). Over REST the three keys travel in `extra`,
and a PATCH of `extra` replaces the whole set, so `name` and `description` are sent together. A new skill's slug is derived from its
`name`. Archiving a skill frees its name; restoring one whose name a live skill has taken is 409 `already_exists`.
Which skills a project's agents are given (its **active skills**): its own live skills, the required shared ones and the optional
shared ones named in `skills.optional`; a project skill hides a shared skill of the same name (`activeSkills` in
`modules/items/skills.ts`, with one SQL copy of the rule, `inactiveSharedSkill`, for search; a test holds the two together).

`docs`: only the common keys, plus `status` (`active|superseded`) as an output-only key like the memories'
one: export writes it when not `active`; it is never stored as an extra (one known-key table in
`@spoor/shared`). Push ignores it (output only); the manifest-less folder import reads it for memories and
docs alike, so an export → folder-import round trip keeps a superseded item superseded.

## 6. Slug rules

`slugify(title)`: NFKD, drop combining marks, lower-case, every run of chars outside `[a-z0-9]` → `-`,
trim `-`, cut to 80 chars at the last `-` boundary ≤80. Empty → `item`. Reserved shapes (would shadow
handles): `^[mdlk]\d+$`, `^adr-\d+$`, uuid shape → prefixed `x-`. Migration 0012 does for `k<n>` what 0004 did for `l<n>` (same caveat for body links `[[k<n>]]`, same NOTICE, prefixed `skills_guards:`). Migration 0004 renames existing slugs shaped `l<n>` to `x-l<n>` and rewrites the `dst_ref` of wikilinks that resolved to them (item bodies are not rewritten, because revisions are append-only, so a body link `[[l<n>]]` must be re-saved as `[[x-l<n>]]`; the migration raises a NOTICE with the counts). Import renames every item whose slug has a reserved shape, in any space, to `x-<slug>` with the usual collision rule, and lists the rename in the result notes. Collision inside (project, space) →
append `-2`, `-3`, … (same 80-char cap). Slugs are immutable after creation (wikilinks and repo
files reference them); the title can change freely. Items created by a repo push or `adr/import` take
their slug from the file name instead (`docs/intro.md` → `intro`; ADRs without the number prefix,
`0007-use-postgres.md` → `use-postgres`), through the same slugify and collision rules. Decision slugs exclude the number
(`0007-use-postgres.md` → slug `use-postgres`, `adr_number` 7). Project slugs: CHECK above, plus
reserved `api`, `assets`, `device`, `invite`, `login`, `admin`, `projects`, `shared`, `s`, `adr` (0.11: the last three are the prefixes of foreign handles; the database pins `shared`, `s` and `adr`, and migration 0017 refuses to run while a project already holds one).

## 7. ADR numbering

- `projects.next_adr_number` is the next free number. Every insert with an explicit number runs
  `UPDATE projects SET next_adr_number = greatest(next_adr_number, $n + 1)` in the same transaction;
  an insert without a number takes `next_adr_number` and increments it (row lock serialises writers).
- Number source on import/push (precedence): frontmatter `adr` → file name `^(\d{1,5})-` → H1
  `ADR-(\d+)` or `^(\d+)\.` → none (assign next).
- **Matching order** (the same for `adr/import` and push, scoped per §0): `spoor_id` found in this project →
  `(project_id, source_path)`. The ADR number is **not** a match key: a file whose number is held by another
  item is a collision and is renumbered (step 3 below), so a new file can never overwrite another ADR
  (deviations.md G3). A `spoor_id` that is not in this project is ignored for matching (warning
  `foreign_spoor_id`); it never updates the foreign item.
- `spoor adr import` processes files sorted by path, in requests of at most 10 files and 128 KiB
  ([cli-and-hooks.md](cli-and-hooks.md) §4.2). Every request carries `reserve_above` = the highest
  number among **all** local ADR files, including the ones skipped as already imported (the CLI computes it once
  before the first request). The server works in two passes per request; per file, pass 1 (content) does:
  1. Matched by `spoor_id` or `source_path` → treated as a push (update, fast-forward rules below), number
     unchanged; the response carries the existing `spoor_id` so the CLI writes it back. A file number that
     differs from the item's gives `number_mismatch` (warning only).
  2. Number free → insert with that number.
  3. Number held by another item → **renumber**: insert with
     `greatest(next_adr_number, reserve_above + 1)`, response `{renumbered: {from: 7, to: 15}}`, and store
     `renumbered_from: 7` as a server-owned extra. Only true collisions move; the repo's own later numbers
     stay free. The CLI renames the file to `0015-<slug>.md` and sets `adr: 15` when the file has an `adr`
     key. Existing Spoor items never change number. Because `next_adr_number` is always above every held number
     and a collision takes `greatest(next_adr_number, reserve_above + 1)`, collisions in different requests get
     different numbers, and a renumber target is never a number a later repo file still needs.
  4. A concurrent insert of the same new file (`23505` on `items_source_uq`) is retried once as an update.
- **ADR refs inside a batch** (`supersedes: ADR-0007`, `## Status: Superseded by ADR-0007`, `[[ADR-0007]]`,
  `drafted_from`) resolve first through the request's map `{repo number → assigned number}`, then in the
  project. A ref to a number that was renumbered in this or an earlier import (an item carries
  `renumbered_from` equal to it, or the number is a map key) is **not applied**: the response carries
  `{code:"ambiguous_ref", ref:"ADR-0007", candidates:["ADR-0007","ADR-0015"]}` and a human fixes the file.
- **The number map is per request.** Across requests a reference to ADR-N resolves in the project only: when an item
  with `renumbered_from = N` exists the result is `ambiguous_ref` (the same outcome as inside one batch), otherwise it is
  the item whose number is N. That is only right once every file of the import is on the server, so the import has two
  passes. Pass 1 sends every file with `Spoor-Import-Edges: defer`: the server stores content and writes no edges, and a
  file with edge work answers `edges_deferred`. Pass 2 sends those files again without the header (plus files that answered
  `edges_failed` or `unresolved_*`, and renamed files), and the server resolves the references against the complete
  set. Re-sending unchanged content is `unchanged` and still applies the edges. Against a server that ignores the header,
  every request runs both passes and the client repeats `unresolved_*` files in its second pass.
- **A file that is not on the server is never a fallback target.** Inside one request, a ref to the number of a file whose
  pass 1 failed in that request (an `internal` result or a per-file error) stays `unresolved_*` instead of resolving to
  another item that holds the number. Across requests the client keeps the links of a file that names the number of a repo
  file not imported yet (pending or failed) for a later run (`edges`), so pass 2 never links a different ADR by number.
- **Renumber repair.** If the answer of the request that renumbered a file is lost (timeout, killed process), the file
  still has the old number and no `spoor_id`. Sending it again matches by `source_path` an item whose `renumbered_from`
  equals the file's number and whose `adr_number` differs; the server repeats `renumbered: {from, to}` (instead of
  `number_mismatch`) so the client renames the file. The import never has to send a separate follow-up push for a rename.
- Gaps are allowed and never reused. Hard-deleted numbers are not reused (counter only grows).

**Repo push** (`POST /p/:slug/api/push`, used by the PostToolUse hook and `spoor adr push`):
- Body: `{space: 'decisions'|'docs', source_path, content, base_revision?, force?}`. The CLI keeps
  `base_revision` per `spoor_id` in the gitignored `.spoor/state.json`.
- Matching order as above. If nothing matches, the push creates a new item, numbered as above for ADRs.
  A `spoor_id` match whose `source_path` differs (the file was renamed or renumbered) updates
  `source_path` in the same transaction; if another item holds that path the result is `409
  source_path_taken` and nothing is written.
- It is a fast-forward when `base_revision` equals the current revision, or when the item's latest
  revision has `via = 'cli'`, i.e. nobody edited it in Spoor since the last push. Zip-imported revisions
  (`via='import'`) never count as a fast-forward base. A fast-forward writes a revision with
  `change='push'` through the §3 statement and clears `push_conflict_at`. The §3 statement checks the
  revision the decision was made on: an edit that committed in between (for example during the embedding
  call) makes the push decide again on the fresh row (fast-forward only if that edit came from the CLI),
  never last-write-wins.
- Otherwise the result is `409 pushed_over_spoor_edit {current_revision, edited_by, via}`, nothing is
  written except `push_conflict_at = now()` (operational, audited as `item.push_rejected`, shown in the
  review queue). `spoor adr push --force` (an explicit human choice, TTY-confirmed by the CLI) writes
  anyway. Identical content is a no-op.
- **What a push applies**: content keys (title, body, tags, anchors, status, `date`, extras) follow the
  file, because the file is the mirror's source; a missing content key takes its default. Operational
  keys (`pinned`, `last_verified`) are applied only when the push creates the item. Server-owned extras
  (`renumbered_from`, `original_status`) are kept.
- `status='superseded'` is sticky: while an incoming `supersedes` edge from a non-superseded item exists, a
  push that says otherwise keeps `superseded` and returns the warning `status_kept_superseded`.
- An ADR whose frontmatter has `supersedes: ADR-0003` sets ADR-0003 to `status='superseded'` (a
  `change='supersede'` revision with `via='cli'`) and adds the edge. If another item already supersedes ADR-0003, the
  file is saved without the edge and the push returns the warning `supersede_conflict {ref, superseded_by}`. The same
  applies to `Superseded by …` in the old ADR when it names a different successor. An ADR with `drafted_from` adds
  `drafted_from` edges. A push that would **create** an ADR with `drafted_from: [m59]` while m59 already has
  a `drafted_from` edge from another, non-superseded ADR returns `409 already_drafted {handle:"m59",
  adr:"ADR-0015"}` and writes nothing (two sessions drafted the same memory). The check runs again inside
  the create transaction, after the project row lock that serialises creates, and the new ADR's
  `drafted_from` edges are inserted in that same transaction, so two concurrent drafts give one ADR and
  one 409.
- Shared ADRs have their own counter (the shared project row); handle `S:ADR-0003`.

## 8. Export zip layout and lossless import

```
manifest.json
memories/<slug>.md
decisions/<NNNN>-<slug>.md
docs/<slug>.md
library/<slug>.md
skills/<slug>.md
revisions/<item-uuid>.jsonl     -- one JSON object per revision, ascending
audit.jsonl                     -- project audit_log rows, ascending id
```
Entry-name allowlist (import): `^manifest\.json$`, `^README\.md$`, `^audit\.jsonl$`,
`^(memories|docs|library|skills)/[a-z0-9-]{1,80}\.md$`, `^decisions/\d{4,5}-[a-z0-9-]{1,80}\.md$`,
`^revisions/[0-9a-f-]{36}\.jsonl$`. Markdown files = canonical frontmatter (§5, plus `spoor_id`) +
body of the current revision; they are for humans and for manifest-less imports. A root `README.md` (the index of
a Markdown zip, ADR-0041) is accepted and skipped by both the lossless and the manifest-less import.

The **Markdown zip** (0.8, async export task, api.md §13.4) is the manifest-less form of the same archive:
`README.md` (index: project, source, date, counts, tables per space and memory type with handle, title, status and
a relative link; inactive items, i.e. archived, superseded or deprecated, in a table of their own) and the item files
above, byte-equal to an export's. No manifest, revisions or audit, so it re-imports as a folder of Markdown files.

`manifest.json` (zod-validated, ≤20 MB):
```json
{
  "format": "spoor-export/1",
  "exported_at": "2026-10-19T12:00:00Z",
  "spoor_version": "0.1.0",
  "history": true,
  "project": { "id": "uuid", "kind": "project", "slug": "acme", "name": "Acme", "description": "",
               "settings": {}, "next_item_number": 57, "next_adr_number": 13 },
  "items": [ {
      "id": "uuid", "space": "memories", "number": 42, "adr_number": null, "slug": "session-store",
      "path": "memories/session-store.md", "revision": 3, "content_sha256": "hex",
      "pinned": false, "lifecycle": "active", "provenance": "agent", "last_verified_at": "...",
      "last_used_at": null, "expires_at": null, "stale_since": null, "archived_at": null,
      "archive_reason": null, "status_changed_at": "...", "decided_on": null, "source_path": null,
      "push_conflict_at": null, "created_at": "...", "created_by_label": "ann@example.com",
      "updated_at": "...", "updated_by_label": "ann@example.com", "client_name": "claude-code/2.1.303" } ],
  "edges": [ { "id": "uuid", "src_id": "uuid", "kind": "wikilink", "dst_ref": "auth-flow",
               "dst_id": "uuid|null", "created_at": "...", "created_by_label": "ann@example.com",
               "client_name": null } ]
}
```
`content_sha256` = sha256 of the Markdown file as exported (canonical frontmatter plus body), so an edit
to either part is detected. Typed and system edges to a shared item carry `dst_ref`
`shared:<space>/<slug>`; one into a linked project carries the provider item's bare uuid (no slug, no title), re-linked on import only
while the importing project has an active link to that item's project. The manifest holds **labels, never user ids**.

Revision line: `{"revision":1,"title":…,"body":…,"status":…,"frontmatter":{…},"change":"create",
"actor_label":"ann@example.com","via":"mcp","client_name":…,"imported_from":null,"created_at":…}`.
Not exported: chunks/embeddings (rebuilt), user ids, tokens, sessions, memberships (so neither `library_editor`), password hashes,
device codes.

Import (`POST /api/v1/projects/import` new project, or into an existing **empty** project; shared
only by an instance admin into an empty shared space). It runs on the request thread (deviation I46), at most one import or
export per instance at a time (auth-and-security.md §9):
1. Unzip with hardening (auth-and-security.md §9), validate manifest and every line with zod.
2. Ids: kept as-is when no item/edge id exists anywhere in the instance; otherwise fail
   `id_collision` unless `remap_ids=true`, which assigns new uuids and rewrites `edges.src_id/dst_id`,
   `dst_ref` of typed edges, `spoor_id` in frontmatter snapshots and `audit.jsonl` `item_id` /
   `project_id` consistently (repo files that carry the old `spoor_id` then no longer match; the response
   says so).
3. **Provenance is marked, never forged.** Archive actors are never mapped to live users:
   `items.created_by/updated_by`, `edges.created_by`, `item_revisions.actor_user_id/token_id` and
   `audit_log.actor_user_id/token_id` are NULL on imported rows; the labels are kept as text. Every
   imported revision and audit row gets `via='import'`, `actor_label = 'imported: ' || <original label>`
   (a label that already starts with `imported: ` is kept as is) and `imported_from` (revisions) or
   `data.imported_from` (audit) = the original `{via, actor_label, token_id, client_name}`. One extra
   `project.import` audit row names the real importer (`via='web'`).
4. Items inserted with their `number`, `adr_number`, `revision` and all state columns; revisions
   inserted with their original `created_at` (the trigger blocks only UPDATE/DELETE). An archive without
   revisions (`history: false`, `?history=0`) gets one synthesised revision per item at the item's
   `revision`, `change='import'`, so every item has its current snapshot in `item_revisions`. Counters are
   set to `max(target counter, manifest counter, max(number)+1)` and
   `max(target counter, manifest counter, max(adr_number)+1)`, so numbers a target project once used are
   never reused.
5. If a Markdown file's `content_sha256` differs (frontmatter or body edited after export), one extra
   revision with `change='import'` is appended on top (logged in the response).
6. Edges: inserted with their ids. A `dst_id` that is neither in the archive nor an item of the target
   instance is set to NULL. Edges whose `dst_ref` starts with `shared:` re-resolve against the target
   instance's shared space (typed edges by `<space>/<slug>`, wikilinks by the wikilink rules), except
   `supersedes` and `drafted_from`, which never point into `_shared`; unresolved ones stay dangling and are
   listed in `dangling_edges`. A second `supersedes` edge into one item (an archive from before 0.7) is kept as
   `refines` (section 3, one superseder per item), with a note.
   The manifest is user-editable, so it is validated beyond the column CHECKs: a pinned item cannot be
   `stale` (422), and `last_verified_at`, `last_used_at` and `updated_at` later than the import are clamped
   to the import time (a future time would keep an item from ever going stale).
   Library rows are normalised: `lifecycle` `stale` becomes `active`, `stale_since`, `expires_at`, `source_path` and
   `push_conflict_at` are NULL, `pinned` false, `status` `active`, `provenance` `human` (the shape check would refuse the
   insert otherwise). Library → non-library `wikilink`, `refines`, `supports` and `depends_on` edges are kept; edges of the kinds
   the rule refuses (`conflicts_with` between a library and a non-library item, `supersedes` or `drafted_from` into a library page)
   are dropped and listed with the other skipped edges. The claim updates of the import apply the same two filters as §3, and a
   later `_shared` import resolves typed refs of a library source normally. A `_shared` import re-resolves the dangling
   `shared:` edges of every project, but not `supersedes` and `drafted_from`: those stay dangling there too.
   An archive that contains `library/` entries needs the library right on the target (`library.write`); a server still on 0.1.0
   rejects it with `invalid_archive`. The format stays `spoor-export/1`.
   Skills (`skills/` entries, 0.9) are treated as library rows in all of the above: the same normalisation, the same edge rule
   (library and skills are one side) and the same right on the target. Their `name` and `description` are validated as the API
   validates them, and two live skills with one name (inside the archive, or a file against a live skill of the target) are
   `invalid_archive` naming the file. `required` is kept as written. An import never touches any project's `skills.optional`.
   An archive without `skills/` imports as before; a server older than 0.9 rejects one that has them.
7. `audit.jsonl` appended with original timestamps (marked as in step 3), plus the `project.import` row.
8. All in one transaction, including the chunk rows: every imported item gets its chunks for every model
   of the project's locked set with `embedding = NULL` (FTS works at once, nothing depends on a background
   task); after the commit `embed-pending` is nudged and fills the embeddings.

Manifest-less zip (a folder of Markdown): every file becomes a new item at revision 1 (`change=import`,
`via='import'`), numbers per §7. It may target a non-empty project; then refs in `relations`,
`supersedes` and `drafted_from` resolve only as uuids or as handles/slugs of files **in the same zip**,
never against the target project's own items (unresolved refs are listed, not guessed); `supersedes` and
`drafted_from` never resolve to the shared space. `last_verified` is clamped to the import time, like push.
The new items claim the target project's existing wikilinks like any create (§3): dangling links naming a
new item's slug or handle, and slug links that now resolve to a new, higher-precedence item, in the import
transaction.

**Round-trip test (DoD 6)**: export project A (with one memory linking `[[shared:style-guide]]`, one
typed `spoor_relate` edge to `S:m4`, and history) → import into an empty instance whose shared space
lacks those items → export again. The manifests and revision lines must be equal after normalising
provenance (`imported_from ?? {via, actor_label}` per revision and audit row; `actor_label` without the
`imported: ` prefix), except `exported_at`, `project.id` when remapped, and `dst_id` of the dangling shared
edges (NULL, listed in `dangling_edges`). A second case runs `?history=0` and checks one synthesised
revision per item.
