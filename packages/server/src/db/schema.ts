/**
 * Drizzle schema, mirrors docs/design/data-model.md sections 2 to 4 (casing: 'snake_case').
 *
 * What Drizzle cannot express lives in hand-written migrations (src/db/migrations):
 *   0000_extensions.sql         vector + unaccent, spoor_unaccent(), spoor_append_only()
 *   0002_triggers_and_hnsw.sql  append-only triggers, edge scope trigger, HNSW index of the default model
 *   0003_library_space.sql      generated: the `library` space, memberships.library_editor, library shape check
 *   0004_library_guards.sql     library edge rules (SQLSTATE SPL01), no mcp/cli library revisions (SPL02),
 *                               reserved `l<n>` slug backfill
 *   0005_request_log.sql        generated: the agent request log (ADR-0018)
 *   0008_duplicate_pairs.sql    generated: possible duplicates for the review queue
 *   0010_backups.sql            generated: instance_settings, export_tasks, projects.restored_from (0.8)
 *   0011_skills_space.sql       generated: the `skills` space, its shape check, one live skill per name (0.9)
 *   0012_skills_guards.sql      the 0004 guards extended to skills (SPL01, SPL02), reserved `k<n>` slug backfill
 *   0013_live_sessions.sql      generated: live agent sessions (0.9)
 *   0014_embedding_queue.sql    per-chunk embedding state, pending indexes, dims repair, model health (0.10)
 *   0015_embedding_providers.sql  provider and model tables, the circular deferrable default-model FK, the
 *                               built-in `local` rows (0.10)
 *   0016_live_events.sql        generated: the live event history, `live_sessions.stats` and `events_n` (0.11)
 *   0017_project_links.sql      generated tables `project_links` and `project_link_tokens`, then by hand: the
 *                               reserved-slug clash check and CHECK, the no-`_shared` link trigger, the service
 *                               token scope trigger (0.11)
 *   0019_proposals.sql          generated: `proposals` and `item_revisions.origin` (0.11)
 *   0021_link_suggestions.sql   generated: `link_suggestions` and `link_scan_cursors` (0.11)
 *   0022_judge.sql              generated: `judge_providers` and `judge_usage` (the AI judge, 0.11)
 *   0025_two_factor.sql         generated: TOTP, passkeys, recovery codes, login challenges, code locks and
 *                               `sessions.reauth_at` (docs/design/two-factor.md)
 * Enum-like columns are `text` + CHECK (as in the design), not Postgres enum types, so adding a value
 * is a one-line migration. The value lists are exported for the services and for zod schemas.
 */
import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { SAME_TEXT_KEY_COLUMNS } from './same-text.js'

// ---- value lists ---------------------------------------------------------------------------------

export const LINK_SUGGESTION_STATES = ['open', 'accepted', 'dismissed'] as const
export const PROJECT_KINDS = ['project', 'shared'] as const
export const ROLES = ['admin', 'editor', 'viewer'] as const
export const TOKEN_ROLES = ['editor', 'viewer'] as const
export const TOKEN_KINDS = ['user', 'service'] as const
export const TOKEN_ORIGINS = ['web', 'device'] as const
export const DEVICE_STATUSES = ['pending', 'approved', 'denied', 'consumed'] as const
/** Mirrors `spaces` of @spoor/shared (drizzle-kit loads this file without workspace packages); a test pins it. */
export const SPACES = ['memories', 'decisions', 'docs', 'library', 'skills'] as const
export const MEMORY_TYPES = ['decision', 'fact', 'procedure', 'observation'] as const
export const CONFIDENCES = ['low', 'medium', 'high'] as const
export const LIFECYCLES = ['active', 'stale', 'archived'] as const
export const ARCHIVE_REASONS = ['stale', 'expired', 'manual'] as const
export const PROVENANCES = ['human', 'agent'] as const
export const REVISION_CHANGES = ['create', 'update', 'status', 'supersede', 'import', 'push'] as const
export const VIAS = ['web', 'mcp', 'cli', 'import', 'system'] as const
export const EDGE_KINDS = [
  'refines',
  'supports',
  'depends_on',
  'conflicts_with',
  'supersedes',
  'drafted_from',
  'wikilink',
] as const
export const LINK_STATUSES = ['pending', 'active', 'revoked'] as const
export const LINK_WRITE_MODES = ['none', 'propose'] as const
export const PROPOSAL_STATUSES = ['pending', 'accepted', 'rejected', 'expired'] as const
export const PROPOSAL_OPS = ['remember', 'decide'] as const
export const JOB_STATUSES = ['running', 'ok', 'error'] as const
export const REQUEST_KINDS = ['read', 'write'] as const
export const REQUEST_SURFACES = ['mcp', 'cli'] as const
/** Mirror `EXPORT_FORMATS` / `EXPORT_TASK_STATUSES` of @spoor/shared (ADR-0041). */
export const EXPORT_FORMATS = ['markdown'] as const
export const EXPORT_TASK_STATUSES = ['queued', 'running', 'ready', 'failed', 'expired'] as const
export const AUTH_CHALLENGE_PURPOSES = [
  'login_second_factor',
  'passkey_login',
  'passkey_register',
  'reauth',
] as const
/** The two values of @simplewebauthn's `CredentialDeviceType`. */
export const PASSKEY_DEVICE_TYPES = ['singleDevice', 'multiDevice'] as const
/** Mirrors `PASSKEY_TRANSPORTS` of @spoor/shared; spaces.test.ts pins it. */
export const PASSKEY_TRANSPORTS = ['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb'] as const
/** Mirrors `AUTH_CHALLENGE_ATTEMPTS` of @spoor/shared; spaces.test.ts pins it. */
export const AUTH_CHALLENGE_ATTEMPTS = 5

// ---- custom column types -------------------------------------------------------------------------

/** sha256 digests and the like. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' })

/** `vector` without a typmod: the dimension is per row (`chunks.dims`), see data-model.md deviation D1. */
const vectorAny = customType<{ data: number[]; driverData: string }>({
  dataType: () => 'vector',
  toDriver: (v) => `[${v.join(',')}]`,
  fromDriver: (v) => v.slice(1, -1).split(',').map(Number),
})

const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' })

// ---- helpers -------------------------------------------------------------------------------------

const tstz = () => timestamp({ withTimezone: true, mode: 'date' })
const id = () => uuid().primaryKey().defaultRandom()
const raw = (s: string) => sql.raw(s)
const inList = (col: string, values: readonly string[]) =>
  raw(`${col} IN (${values.map((v) => `'${v}'`).join(',')})`)
const emptyTextArray = sql`'{}'::text[]`
/** A nullable column that holds a secret sealed by lib/secrets.ts (`SEALED_RE`). */
const sealedOrNull = (col: string) =>
  raw(`${col} IS NULL OR ${col} ~ '^v1\\.[A-Za-z0-9_-]{11}\\.[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]+$'`)

// ---- 2. identity and access ----------------------------------------------------------------------

export const users = pgTable(
  'users',
  {
    id: id(),
    email: text().notNull(),
    name: text().notNull(),
    passwordHash: text().notNull(), // 'scrypt$17$8$1$<salt b64url>$<hash b64url>'
    isAdmin: boolean().notNull().default(false),
    sharedEditor: boolean().notNull().default(false),
    disabledAt: tstz(),
    passwordChangedAt: tstz().notNull().defaultNow(),
    createdAt: tstz().notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('users_email_uq').on(t.email),
    check('users_email_check', raw(`email = lower(btrim(email)) AND email LIKE '%_@_%'`)),
    check('users_name_check', raw('length(name) BETWEEN 1 AND 100')),
  ],
)

export const sessions = pgTable(
  'sessions',
  {
    idHash: bytea().primaryKey(), // sha256(cookie value)
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: tstz().notNull().defaultNow(),
    lastSeenAt: tstz().notNull().defaultNow(), // idle expiry: last_seen_at + 14 d
    expiresAt: tstz().notNull(), // absolute: created_at + 30 d
    userAgent: text(),
    /** The last re-authentication of this session; it may change 2FA for `REAUTH_TTL_S` after it. */
    reauthAt: tstz(),
  },
  (t) => [
    index('sessions_user_idx').on(t.userId),
    index('sessions_expires_idx').on(t.expiresAt),
    check('sessions_user_agent_check', raw('length(user_agent) <= 300')),
  ],
)

/**
 * TOTP of a user (docs/design/two-factor.md section 2). Both secrets are sealed (lib/secrets.ts) and bound to the user
 * and this table. A setup writes only the `pending_` pair; confirming a code moves it into `secret_enc`, so a TOTP that
 * is being replaced stays in force until the new one is proven. TOTP is on when `confirmed_at` is set.
 */
export const userTotp = pgTable(
  'user_totp',
  {
    userId: uuid()
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    secretEnc: text(),
    confirmedAt: tstz(),
    /** The last accepted time step (unix time / 30): a code of this or an earlier step is a replay. */
    lastStep: bigint({ mode: 'number' }),
    pendingSecretEnc: text(),
    pendingExpiresAt: tstz(),
    createdAt: tstz().notNull().defaultNow(),
  },
  () => [
    check('user_totp_secret_enc_check', sealedOrNull('secret_enc')),
    check('user_totp_pending_secret_enc_check', sealedOrNull('pending_secret_enc')),
    // a confirmed TOTP always has the step its confirming code used, so that code cannot be used again
    check(
      'user_totp_confirmed_check',
      raw('(secret_enc IS NULL) = (confirmed_at IS NULL) AND (secret_enc IS NULL) = (last_step IS NULL)'),
    ),
    check('user_totp_pending_check', raw('(pending_secret_enc IS NULL) = (pending_expires_at IS NULL)')),
    check('user_totp_not_empty_check', raw('secret_enc IS NOT NULL OR pending_secret_enc IS NOT NULL')),
    check('user_totp_last_step_check', raw('last_step >= 0')),
  ],
)

/** Passkeys: WebAuthn discoverable credentials. The public key is not secret. At most `PASSKEY_LIMIT` per user (service). */
export const userPasskeys = pgTable(
  'user_passkeys',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    credentialId: text().notNull().unique('user_passkeys_credential_id_key'), // base64url, as the browser sends it
    /** The host it was registered for. After a change of `SPOOR_PUBLIC_URL` the browser no longer offers it. */
    rpId: text().notNull(),
    publicKey: bytea().notNull(), // COSE
    counter: bigint({ mode: 'number' }).notNull(),
    transports: text().array().notNull().default(emptyTextArray),
    deviceType: text({ enum: PASSKEY_DEVICE_TYPES }).notNull(),
    backedUp: boolean().notNull(),
    name: text().notNull(),
    createdAt: tstz().notNull().defaultNow(),
    lastUsedAt: tstz(),
  },
  (t) => [
    index('user_passkeys_user_idx').on(t.userId),
    check(
      'user_passkeys_credential_id_check',
      raw("length(credential_id) <= 1364 AND credential_id ~ '^[A-Za-z0-9_-]+$'"),
    ),
    check('user_passkeys_rp_id_check', raw('length(rp_id) BETWEEN 1 AND 253')),
    check('user_passkeys_public_key_check', raw('octet_length(public_key) BETWEEN 1 AND 4096')),
    check('user_passkeys_counter_check', raw('counter BETWEEN 0 AND 4294967295')),
    check(
      'user_passkeys_transports_check',
      raw(`transports <@ ARRAY[${PASSKEY_TRANSPORTS.map((v) => `'${v}'`).join(',')}]::text[]`),
    ),
    check('user_passkeys_device_type_check', inList('device_type', PASSKEY_DEVICE_TYPES)),
    check('user_passkeys_name_check', raw('length(name) BETWEEN 1 AND 100')),
  ],
)

/** Single-use recovery codes: sha256 is enough, a code has 80 random bits. Used rows stay for the count. */
export const userRecoveryCodes = pgTable(
  'user_recovery_codes',
  {
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: bytea().notNull(), // sha256(normalised code)
    createdAt: tstz().notNull().defaultNow(),
    usedAt: tstz(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.codeHash] }),
    check('user_recovery_codes_code_hash_check', raw('octet_length(code_hash) = 32')),
  ],
)

/**
 * The state between two requests of a login, a passkey registration or a re-authentication. Found only by the cookie
 * value, good for one purpose and 5 minutes; excluded from dumps. `session_id_hash` has no foreign key on purpose: a
 * full restore truncates `sessions`, which Postgres refuses for a referenced table, and a row of a session that is gone
 * is useless anyway (the session must be the request's own).
 */
export const authChallenges = pgTable(
  'auth_challenges',
  {
    idHash: bytea().primaryKey(), // sha256(cookie value)
    purpose: text({ enum: AUTH_CHALLENGE_PURPOSES }).notNull(),
    /** Null only for `passkey_login`: who it is comes out of the passkey. */
    userId: uuid().references(() => users.id, { onDelete: 'cascade' }),
    sessionIdHash: bytea(),
    /** base64url; on `login_second_factor` set when passkey options are asked for, and cleared by their use. */
    webauthnChallenge: text(),
    /** `users.password_changed_at` when the password was checked: a change since then ends the login. */
    passwordChangedAt: tstz(),
    attempts: smallint().notNull().default(0),
    createdAt: tstz().notNull().defaultNow(),
    expiresAt: tstz().notNull(), // created_at + 5 min
  },
  (t) => [
    index('auth_challenges_user_idx').on(t.userId),
    index('auth_challenges_expires_idx').on(t.expiresAt),
    index('auth_challenges_anonymous_idx').on(t.createdAt).where(sql`purpose = 'passkey_login'`),
    check('auth_challenges_purpose_check', inList('purpose', AUTH_CHALLENGE_PURPOSES)),
    check('auth_challenges_user_check', raw("(user_id IS NULL) = (purpose = 'passkey_login')")),
    check(
      'auth_challenges_session_check',
      raw("(session_id_hash IS NOT NULL) = (purpose IN ('passkey_register','reauth'))"),
    ),
    check(
      'auth_challenges_webauthn_check',
      raw(
        "(webauthn_challenge IS NOT NULL OR purpose = 'login_second_factor') AND length(webauthn_challenge) <= 128",
      ),
    ),
    check(
      'auth_challenges_password_check',
      raw("(password_changed_at IS NOT NULL) = (purpose = 'login_second_factor')"),
    ),
    check('auth_challenges_attempts_check', raw(`attempts BETWEEN 0 AND ${AUTH_CHALLENGE_ATTEMPTS}`)),
  ],
)

/**
 * Wrong second-factor codes of a user in a row, over all logins and sessions. Only a request that already knew the
 * password adds to it, so a stranger cannot lock anyone out. A right code deletes the row. Excluded from dumps.
 */
export const secondFactorLocks = pgTable(
  'second_factor_locks',
  {
    userId: uuid()
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    failures: integer().notNull(),
    lockedUntil: tstz(),
    updatedAt: tstz().notNull().defaultNow(),
  },
  () => [check('second_factor_locks_failures_check', raw('failures >= 1'))],
)

export type InviteGrant = { project_id: string; role: (typeof ROLES)[number] }

/** `projects.restored_from` (mirrors `RestoredFromJson` of @spoor/shared). */
export type RestoredFrom = { backup_id: string; source_slug: string; restored_at: string }

export const invites = pgTable(
  'invites',
  {
    id: id(),
    tokenHash: bytea().notNull().unique('invites_token_hash_key'), // sha256('spi_' + 32 random bytes b64url)
    email: text(), // optional: locks the invite to one email
    isAdmin: boolean().notNull().default(false),
    sharedEditor: boolean().notNull().default(false),
    grants: jsonb().$type<InviteGrant[]>().notNull().default([]),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz().notNull().defaultNow(),
    expiresAt: tstz().notNull(), // default created_at + 7 d
    usedAt: tstz(),
    usedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    revokedAt: tstz(),
    resetUserId: uuid().references(() => users.id, { onDelete: 'cascade' }), // password reset for this user
    resetRevokeTokens: boolean().notNull().default(true),
  },
  () => [
    check('invites_email_check', raw('email = lower(btrim(email))')),
    check(
      'invites_reset_check',
      raw(`reset_user_id IS NULL OR (grants = '[]'::jsonb AND NOT is_admin AND NOT shared_editor)`),
    ),
  ],
)

export const projects = pgTable(
  'projects',
  {
    id: id(),
    kind: text({ enum: PROJECT_KINDS }).notNull().default('project'),
    slug: text().notNull().unique('projects_slug_key'),
    name: text().notNull(),
    description: text().notNull().default(''),
    settings: jsonb().$type<Record<string, unknown>>().notNull().default({}), // data-model.md 2.1
    nextItemNumber: integer().notNull().default(1),
    nextAdrNumber: integer().notNull().default(1),
    embeddingModel: text().notNull(), // active model tag
    embeddingTarget: text(), // non-null while a re-embed is running
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz().notNull().defaultNow(),
    /** Set on a project restored from a backup as a copy (ADR-0038); drives the "Restored copy" banner. */
    restoredFrom: jsonb().$type<RestoredFrom>(),
  },
  (t) => [
    uniqueIndex('projects_single_shared').on(t.kind).where(sql`kind = 'shared'`),
    check('projects_kind_check', inList('kind', PROJECT_KINDS)),
    check('projects_name_check', raw('length(name) BETWEEN 1 AND 100')),
    check('projects_description_check', raw('length(description) <= 2000')),
    check('projects_next_item_number_check', raw('next_item_number >= 1')),
    check('projects_next_adr_number_check', raw('next_adr_number >= 1')),
    check(
      'projects_slug_check',
      raw(
        "(kind = 'shared' AND slug = '_shared') OR (kind = 'project' AND slug ~ '^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$' AND slug NOT IN ('shared','s','adr'))",
      ),
    ),
  ],
)

export const memberships = pgTable(
  'memberships',
  {
    projectId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text({ enum: ROLES }).notNull(),
    /** May write library pages (ADR-0014). Always false for an admin: the role implies the right. */
    libraryEditor: boolean().notNull().default(false),
    createdAt: tstz().notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.userId] }),
    index('memberships_user_idx').on(t.userId),
    check('memberships_role_check', inList('role', ROLES)),
  ],
)

export const tokens = pgTable(
  'tokens',
  {
    id: id(),
    kind: text({ enum: TOKEN_KINDS }).notNull(),
    tokenHash: bytea().notNull().unique('tokens_token_hash_key'), // sha256(full token string)
    prefix: text().notNull(), // first 12 chars, display only
    name: text().notNull(),
    projectId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: uuid().references(() => users.id, { onDelete: 'cascade' }),
    role: text({ enum: TOKEN_ROLES }), // service: required; user: optional cap (NULL = inherit)
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz().notNull().defaultNow(),
    lastUsedAt: tstz(), // bumped at most once per minute
    expiresAt: tstz(), // NULL = no expiry; device-minted tokens default to +90 d
    revokedAt: tstz(),
    origin: text({ enum: TOKEN_ORIGINS }).notNull().default('web'),
  },
  (t) => [
    index('tokens_project_idx').on(t.projectId),
    index('tokens_user_idx').on(t.userId),
    check('tokens_kind_check', inList('kind', TOKEN_KINDS)),
    check('tokens_name_check', raw('length(name) BETWEEN 1 AND 100')),
    check('tokens_role_check', raw(`role IN ('editor','viewer')`)),
    check('tokens_origin_check', inList('origin', TOKEN_ORIGINS)),
    check(
      'tokens_kind_shape_check',
      raw(
        `(kind = 'user' AND user_id IS NOT NULL) OR (kind = 'service' AND user_id IS NULL AND role IS NOT NULL)`,
      ),
    ),
  ],
)

/**
 * Project links (0.11, docs/design/project-links.md): a one-way grant, the provider lets the consumer read it.
 * Revoking (or rejecting a request) is a status change, never a delete; a re-request is a new row. At most one
 * non-revoked row per pair. `_shared` is never a side (trigger `project_links_scope`, migration 0017). This
 * table grants no read access by itself in this slice.
 */
export const projectLinks = pgTable(
  'project_links',
  {
    id: id(),
    consumerId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    providerId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    status: text({ enum: LINK_STATUSES }).notNull().default('pending'),
    writeMode: text({ enum: LINK_WRITE_MODES }).notNull().default('none'),
    /** The consumer's admin accepted that queries go to the provider's embedding provider when it differs. */
    embeddingEgressAck: boolean().notNull().default(false),
    /**
     * The embedding provider (the tag's provider part) the consumer's admin acknowledged. An acknowledgement counts
     * only while the provider's model is still served by this provider (null with an ack from before 0020 = none).
     */
    embeddingEgressProvider: text(),
    requestedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    approvedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz().notNull().defaultNow(),
    approvedAt: tstz(),
    revokedAt: tstz(),
  },
  (t) => [
    uniqueIndex('project_links_open_uq').on(t.consumerId, t.providerId).where(sql`status <> 'revoked'`),
    index('project_links_provider_idx').on(t.providerId),
    check('project_links_status_check', inList('status', LINK_STATUSES)),
    check('project_links_write_mode_check', inList('write_mode', LINK_WRITE_MODES)),
    check('project_links_sides_check', raw('consumer_id <> provider_id')),
  ],
)

/**
 * Service tokens of the consumer that the provider's admin approved for one link. Inert unless the link is
 * active; a token revoked or deleted on the consumer side cascades away. Trigger `project_link_tokens_scope`
 * requires a service token of the link's consumer.
 */
export const projectLinkTokens = pgTable(
  'project_link_tokens',
  {
    linkId: uuid()
      .notNull()
      .references(() => projectLinks.id, { onDelete: 'cascade' }),
    tokenId: uuid()
      .notNull()
      .references(() => tokens.id, { onDelete: 'cascade' }),
    approvedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    approvedAt: tstz().notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.linkId, t.tokenId] }),
    index('project_link_tokens_token_idx').on(t.tokenId),
  ],
)

/**
 * Proposals (0.11, docs/design/project-links.md section 8): a write an agent of a consumer project filed into a
 * provider project through a link with `write_mode = 'propose'`. Nothing is in `items` until a human of the target
 * accepts. `payload` is the validated tool input with every reference resolved to a uuid inside the target. History
 * outlives a revoked link and a deleted consumer, token or user (set null; the slug and token name are snapshots).
 */
export const proposals = pgTable(
  'proposals',
  {
    id: id(),
    /** The target project (the provider, B). */
    projectId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Per target project, from 1 (`billing#P7`). */
    number: integer().notNull(),
    linkId: uuid().references(() => projectLinks.id, { onDelete: 'set null' }),
    consumerId: uuid().references(() => projects.id, { onDelete: 'set null' }),
    consumerSlug: text().notNull(),
    tokenId: uuid(), // no FK: the token may be deleted, the name below stays
    tokenName: text().notNull(),
    userId: uuid().references(() => users.id, { onDelete: 'set null' }),
    op: text({ enum: PROPOSAL_OPS }).notNull(),
    payload: jsonb().$type<Record<string, unknown>>().notNull(),
    status: text({ enum: PROPOSAL_STATUSES }).notNull().default('pending'),
    /** Set on accept. */
    itemId: uuid().references(() => items.id, { onDelete: 'set null' }),
    decidedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    decidedAt: tstz(),
    createdAt: tstz().notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('proposals_project_number_uq').on(t.projectId, t.number),
    index('proposals_project_status_idx').on(t.projectId, t.status, t.createdAt.desc()),
    index('proposals_link_pending_idx').on(t.linkId).where(sql`status = 'pending'`),
    index('proposals_pending_age_idx').on(t.createdAt).where(sql`status = 'pending'`),
    check('proposals_status_check', inList('status', PROPOSAL_STATUSES)),
    check('proposals_op_check', inList('op', PROPOSAL_OPS)),
    check('proposals_payload_check', raw('octet_length(payload::text) <= 65536')),
    check('proposals_decided_check', raw(`(status = 'pending') = (decided_at IS NULL)`)),
  ],
)

/**
 * Link suggestions (0.11, docs/design/project-links.md section 10): cross-project pairs the `link-scan` job found by
 * embedding similarity, in the direction of an active link (`src` in the consumer, `dst` in the provider). Derived data:
 * the rows are not in backups (data excluded), exports or transfers, and a restore may let a dismissed pair come back.
 * One row per unordered pair whatever its state, so a dismissed or accepted pair is never suggested again. Open rows
 * go when the link is revoked; accepted and dismissed rows stay. `judge` is reserved for the later AI judge.
 */
export const linkSuggestions = pgTable(
  'link_suggestions',
  {
    id: id(),
    srcId: uuid()
      .notNull()
      .references(() => items.id, { onDelete: 'cascade' }),
    dstId: uuid()
      .notNull()
      .references(() => items.id, { onDelete: 'cascade' }),
    srcProjectId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    dstProjectId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    cos: real().notNull(),
    /** The embedding model tag both projects used when the pair was found. */
    model: text().notNull(),
    state: text({ enum: LINK_SUGGESTION_STATES }).notNull().default('open'),
    judge: jsonb().$type<Record<string, unknown>>(),
    decidedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    decidedAt: tstz(),
    createdAt: tstz().notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('link_suggestions_pair_uq').on(
      sql`least(${t.srcId}, ${t.dstId})`,
      sql`greatest(${t.srcId}, ${t.dstId})`,
    ),
    index('link_suggestions_src_idx').on(t.srcProjectId, t.state, t.cos.desc()),
    index('link_suggestions_dst_idx').on(t.dstProjectId, t.state),
    index('link_suggestions_dst_item_idx').on(t.dstId),
    check('link_suggestions_state_check', inList('state', LINK_SUGGESTION_STATES)),
    check('link_suggestions_projects_check', raw('src_project_id <> dst_project_id')),
    check('link_suggestions_decided_check', raw(`(state = 'open') = (decided_at IS NULL)`)),
  ],
)

/** How far `link-scan` has looked, per directed project pair: items of `project_id` changed after `scanned_until`. */
export const linkScanCursors = pgTable(
  'link_scan_cursors',
  {
    projectId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    peerProjectId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    scannedUntil: tstz().notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.peerProjectId] })],
)

export const deviceCodes = pgTable(
  'device_codes',
  {
    id: id(),
    deviceCodeHash: bytea().notNull().unique('device_codes_device_code_hash_key'), // sha256(device_code)
    userCode: text().notNull(), // stored without dash
    projectId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    clientName: text().notNull(),
    status: text({ enum: DEVICE_STATUSES }).notNull().default('pending'),
    roleCap: text({ enum: TOKEN_ROLES }), // chosen on approval ("read-only")
    userId: uuid().references(() => users.id, { onDelete: 'cascade' }), // approver
    tokenId: uuid().references(() => tokens.id, { onDelete: 'set null' }), // minted token
    intervalS: integer().notNull().default(5),
    lastPolledAt: tstz(),
    requesterIp: text(), // shown on the approval page
    createdAt: tstz().notNull().defaultNow(),
    expiresAt: tstz().notNull(), // created_at + 10 min
    decidedAt: tstz(),
  },
  (t) => [
    uniqueIndex('device_codes_live_user_code').on(t.userCode).where(sql`status IN ('pending','approved')`),
    index('device_codes_pending_idx').on(t.createdAt).where(sql`status = 'pending'`),
    check('device_codes_user_code_check', raw("user_code ~ '^[BCDFGHJKLMNPQRSTVWXZ]{8}$'")),
    check('device_codes_client_name_check', raw('length(client_name) BETWEEN 1 AND 64')),
    check('device_codes_status_check', inList('status', DEVICE_STATUSES)),
    check('device_codes_role_cap_check', raw(`role_cap IN ('editor','viewer')`)),
    check('device_codes_requester_ip_check', raw('length(requester_ip) <= 45')),
  ],
)

// ---- 3. content ----------------------------------------------------------------------------------

export const items = pgTable(
  'items',
  {
    id: id(),
    projectId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    space: text({ enum: SPACES }).notNull(),
    number: integer().notNull(), // per-project counter (handles m42 / d7)
    adrNumber: integer(),
    slug: text().notNull(),
    title: text().notNull(),
    type: text({ enum: MEMORY_TYPES }), // memories only
    status: text().notNull(),
    lifecycle: text({ enum: LIFECYCLES }).notNull().default('active'),
    confidence: text({ enum: CONFIDENCES }), // memories only
    tags: text().array().notNull().default(emptyTextArray),
    anchors: text().array().notNull().default(emptyTextArray),
    // extra/unknown keys only; a skill's `name`, `description` and `required` live here too (ADR-0044)
    frontmatter: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    body: text().notNull().default(''),
    revision: integer().notNull().default(1),
    pinned: boolean().notNull().default(false),
    decidedOn: date({ mode: 'string' }), // decisions: frontmatter `date`
    statusChangedAt: tstz().notNull().defaultNow(),
    sourcePath: text(), // repo-relative path for mirrored ADRs/docs
    lastVerifiedAt: tstz().notNull().defaultNow(),
    lastUsedAt: tstz(),
    expiresAt: tstz(), // observations only
    staleSince: tstz(),
    archivedAt: tstz(),
    archiveReason: text({ enum: ARCHIVE_REASONS }),
    pushConflictAt: tstz(),
    provenance: text({ enum: PROVENANCES }).notNull().default('human'),
    createdAt: tstz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    createdByLabel: text().notNull(),
    // content writes only: set by the one write statement, deliberately NO $onUpdate (data-model.md section 3)
    updatedAt: tstz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    updatedByLabel: text().notNull(),
    clientName: text(), // last writer's MCP client / 'web' / 'spoor-cli'
  },
  (t) => [
    unique('items_project_space_slug_uq').on(t.projectId, t.space, t.slug),
    unique('items_project_number_uq').on(t.projectId, t.number),
    uniqueIndex('items_adr_uq').on(t.projectId, t.adrNumber).where(sql`adr_number IS NOT NULL`),
    uniqueIndex('items_source_uq').on(t.projectId, t.sourcePath).where(sql`source_path IS NOT NULL`),
    index('items_browse_idx').on(t.projectId, t.space, t.lifecycle, t.status),
    index('items_updated_idx').on(t.projectId, t.updatedAt.desc()),
    index('items_verified_idx').on(t.projectId, t.lastVerifiedAt.desc()).where(sql`lifecycle = 'active'`),
    index('items_pinned_idx').on(t.projectId).where(sql`pinned`),
    index('items_tags_gin').using('gin', t.tags),
    index('items_anchored_idx').on(t.projectId).where(sql`cardinality(anchors) > 0`),
    index('items_cleanup_idx').on(t.projectId, t.lifecycle).where(sql`space = 'memories'`),
    index('items_created_idx').on(t.createdAt), // /admin/usage: items created per day
    // the create's same-text check (search-and-digest.md section 5): one index probe, no scan of the space
    index('items_same_text_idx').on(t.projectId, t.space, sql.raw(SAME_TEXT_KEY_COLUMNS)),
    // one live (not archived) skill per name in a project (ADR-0044); an archived one frees its name
    uniqueIndex('items_skill_name_uq')
      .on(t.projectId, sql`(frontmatter->>'name')`)
      .where(sql`space = 'skills' AND lifecycle <> 'archived'`),
    check('items_space_check', inList('space', SPACES)),
    check('items_adr_number_check', raw('adr_number BETWEEN 1 AND 99999')),
    check('items_slug_check', raw("slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND length(slug) <= 80")),
    check('items_title_check', raw(String.raw`length(title) BETWEEN 1 AND 200 AND title !~ '[\r\n]'`)),
    check('items_lifecycle_check', inList('lifecycle', LIFECYCLES)),
    check('items_confidence_check', inList('confidence', CONFIDENCES)),
    check('items_body_check', raw('length(body) <= 200000')),
    check('items_archive_reason_check', inList('archive_reason', ARCHIVE_REASONS)),
    check('items_provenance_check', inList('provenance', PROVENANCES)),
    check('items_client_name_check', raw('length(client_name) <= 64')),
    check('items_decision_adr_check', raw(`(space = 'decisions') = (adr_number IS NOT NULL)`)),
    check(
      'items_memory_shape_check',
      raw(`(space = 'memories') = (type IS NOT NULL AND confidence IS NOT NULL)`),
    ),
    check(
      'items_memory_type_check',
      raw(`space <> 'memories' OR type IN ('decision','fact','procedure','observation')`),
    ),
    check(
      'items_status_check',
      raw(
        `CASE space WHEN 'decisions' THEN status IN ('proposed','accepted','superseded','deprecated') ELSE status IN ('active','superseded') END`,
      ),
    ),
    check('items_observation_expiry_check', raw(`(type = 'observation') = (expires_at IS NOT NULL)`)),
    check('items_stale_check', raw(`(lifecycle = 'stale') = (stale_since IS NOT NULL)`)),
    check(
      'items_archived_check',
      raw(`(lifecycle = 'archived') = (archived_at IS NOT NULL AND archive_reason IS NOT NULL)`),
    ),
    check('items_array_limits_check', raw('cardinality(tags) <= 20 AND cardinality(anchors) <= 20')),
    // library pages: human-written, never mirrored, pinned, expiring or stale (ADR-0014)
    check(
      'items_library_shape_check',
      sql`${t.space} <> 'library' OR (${t.sourcePath} IS NULL AND ${t.pushConflictAt} IS NULL AND ${t.pinned} = false AND ${t.expiresAt} IS NULL AND ${t.staleSince} IS NULL AND ${t.lifecycle} IN ('active','archived') AND ${t.provenance} = 'human' AND ${t.status} = 'active')`,
    ),
    // skills: the library shape, plus an agentskills.io `name` and `description` in the frontmatter (ADR-0044);
    // the coalesce matters: a missing key would make the check NULL, which a CHECK accepts
    check(
      'items_skills_shape_check',
      sql`${t.space} <> 'skills' OR (${t.sourcePath} IS NULL AND ${t.pushConflictAt} IS NULL AND ${t.pinned} = false AND ${t.expiresAt} IS NULL AND ${t.staleSince} IS NULL AND ${t.lifecycle} IN ('active','archived') AND ${t.provenance} = 'human' AND ${t.status} = 'active' AND coalesce(jsonb_typeof(${t.frontmatter}->'name'), '') = 'string' AND ${t.frontmatter}->>'name' ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(${t.frontmatter}->>'name') <= 64 AND coalesce(jsonb_typeof(${t.frontmatter}->'description'), '') = 'string' AND length(${t.frontmatter}->>'description') <= 1024 AND btrim(${t.frontmatter}->>'description') <> '' AND coalesce(jsonb_typeof(${t.frontmatter}->'required'), 'boolean') = 'boolean')`,
    ),
  ],
)

/** Append-only (trigger in 0002): full snapshot per content revision. */
export const itemRevisions = pgTable(
  'item_revisions',
  {
    itemId: uuid()
      .notNull()
      .references(() => items.id, { onDelete: 'cascade' }), // cascade only under spoor.allow_purge
    revision: integer().notNull(),
    title: text().notNull(),
    body: text().notNull(),
    status: text().notNull(),
    frontmatter: jsonb().$type<Record<string, unknown>>().notNull(), // FULL canonical frontmatter
    change: text({ enum: REVISION_CHANGES }).notNull(),
    actorUserId: uuid(), // no FK: rows are immutable, users may be deleted
    actorLabel: text().notNull(),
    tokenId: uuid(), // no FK, same reason
    via: text({ enum: VIAS }).notNull(),
    clientName: text(),
    importedFrom: jsonb().$type<Record<string, unknown>>(), // zip import only; untrusted text
    /** Where an accepted proposal came from (0.11): `{ proposal, project, token }`; null for every other revision. */
    origin: jsonb().$type<Record<string, unknown>>(),
    createdAt: tstz().notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.itemId, t.revision] }),
    index('item_revisions_created_idx').on(t.createdAt), // /admin/usage: revisions written per day
    check('item_revisions_change_check', inList('change', REVISION_CHANGES)),
    check('item_revisions_via_check', inList('via', VIAS)),
  ],
)

export const chunks = pgTable(
  'chunks',
  {
    id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    itemId: uuid()
      .notNull()
      .references(() => items.id, { onDelete: 'cascade' }),
    projectId: uuid().notNull(), // denormalised for filtering
    space: text().notNull(), // denormalised for filtering
    ordinal: integer().notNull(),
    itemRevision: integer().notNull(), // revision the chunk was built from
    text: text().notNull(), // chunk text incl. heading-path prefix (no 'passage: ')
    model: text().notNull(), // model tag
    dims: smallint().notNull(),
    embedding: vectorAny(), // untyped vector; NULL = pending embedding
    tsv: tsvector().generatedAlwaysAs(sql`to_tsvector('simple', spoor_unaccent(text))`),
    // embedding queue state (ADR-0075), meaningful only while `embedding IS NULL`:
    embedAttempts: smallint().notNull().default(0), // blamed input-level failures so far
    embedNextAt: tstz().notNull().default(sql`'-infinity'`), // not tried before; 'infinity' = parked
    embedError: text(), // sanitised error of the last failure, at most 300 chars (capped in code, no CHECK)
  },
  (t) => [
    unique('chunks_item_model_ordinal_uq').on(t.itemId, t.model, t.ordinal),
    index('chunks_tsv_gin').using('gin', t.tsv),
    index('chunks_scope_idx').on(t.projectId, t.model, t.space),
    // the order embed-pending reads in; parked rows ('infinity') sort to the end and are never read
    index('chunks_pending_idx').on(t.model, t.embedNextAt, t.id).where(sql`embedding IS NULL`),
    index('chunks_pending_project_idx').on(t.projectId, t.model).where(sql`embedding IS NULL`),
    check('chunks_ordinal_check', raw('ordinal >= 0')),
    check('chunks_dims_check', raw('dims BETWEEN 1 AND 2000')),
    check('chunks_embedding_dims_check', raw('embedding IS NULL OR vector_dims(embedding) = dims')),
    // partial expression HNSW index per model tag: 0002_triggers_and_hnsw.sql (default model), re-embed job (others)
  ],
)

export const edges = pgTable(
  'edges',
  {
    id: id(),
    projectId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }), // project of src
    srcId: uuid()
      .notNull()
      .references(() => items.id, { onDelete: 'cascade' }),
    kind: text({ enum: EDGE_KINDS }).notNull(),
    dstRef: text().notNull(),
    dstId: uuid().references(() => items.id, { onDelete: 'set null' }), // NULL = dangling
    /**
     * The project of `dst_id`, filled by the scope trigger (0018) and kept when the item goes (a dangling edge
     * still names the provider it pointed into); NULL once that project is deleted. Only a cross-project edge
     * (`dst_project_id <> project_id`) is indexed.
     */
    dstProjectId: uuid().references(() => projects.id, { onDelete: 'set null' }),
    createdAt: tstz().notNull().defaultNow(),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    createdByLabel: text(),
    clientName: text(),
  },
  (t) => [
    unique('edges_src_kind_dst_ref_uq').on(t.srcId, t.kind, t.dstRef),
    index('edges_dst_idx').on(t.dstId, t.kind),
    // one superseder per item (0007, which first repairs older duplicates); NULL dst_id (dangling) never clashes
    uniqueIndex('edges_one_superseder_uq').on(t.dstId).where(sql`kind = 'supersedes'`),
    index('edges_project_idx').on(t.projectId), // the project graph (0006)
    index('edges_dangling_idx').on(t.projectId, t.dstRef).where(sql`dst_id IS NULL`),
    // the incoming foreign edges of a provider (0018)
    index('edges_dst_project_idx').on(t.dstProjectId).where(sql`dst_project_id <> project_id`),
    check('edges_kind_check', inList('kind', EDGE_KINDS)),
    check('edges_no_self_loop_check', raw('src_id <> dst_id')),
    // scope trigger spoor_edge_scope: 0002_triggers_and_hnsw.sql
  ],
)

/**
 * A create saved next to a similar item (cos at or above `dedupe.threshold`, values agree): the review queue's
 * "Possible duplicates" section (cleanup-and-jobs.md section 6). One row per pair; it goes with either item.
 * `dismissed_*`: an editor said "Not a duplicate".
 */
export const duplicatePairs = pgTable(
  'duplicate_pairs',
  {
    id: id(),
    projectId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    newItemId: uuid()
      .notNull()
      .references(() => items.id, { onDelete: 'cascade' }),
    existingItemId: uuid()
      .notNull()
      .references(() => items.id, { onDelete: 'cascade' }),
    cos: real().notNull(),
    createdAt: tstz().notNull().defaultNow(),
    dismissedAt: tstz(),
    dismissedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    dismissedByLabel: text(),
  },
  (t) => [
    unique('duplicate_pairs_pair_uq').on(t.newItemId, t.existingItemId),
    index('duplicate_pairs_open_idx').on(t.projectId, t.createdAt.desc()).where(sql`dismissed_at IS NULL`),
    index('duplicate_pairs_existing_idx').on(t.existingItemId),
    check('duplicate_pairs_distinct_check', raw('new_item_id <> existing_item_id')),
  ],
)

// ---- 4. audit and jobs ---------------------------------------------------------------------------

/** Append-only (trigger in 0002). No FKs: rows are immutable and outlive users, tokens, items, projects. */
export const auditLog = pgTable(
  'audit_log',
  {
    id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    at: tstz().notNull().defaultNow(),
    projectId: uuid(), // NULL = instance-level
    actorUserId: uuid(),
    actorLabel: text().notNull(),
    tokenId: uuid(),
    via: text({ enum: VIAS }).notNull(),
    clientName: text(),
    action: text().notNull(),
    itemId: uuid(),
    itemHandle: text(), // snapshot 'm42' / 'ADR-0007'
    summary: text().notNull(),
    data: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [
    index('audit_project_idx').on(t.projectId, t.at.desc()),
    index('audit_item_idx').on(t.itemId, t.at.desc()).where(sql`item_id IS NOT NULL`),
    check('audit_log_via_check', inList('via', VIAS)),
    check('audit_log_summary_check', raw('length(summary) <= 300')),
  ],
)

/** Scheduler lease, one row per job name (seeded at startup). */
export const jobLocks = pgTable(
  'job_locks',
  {
    name: text().primaryKey(),
    lockedUntil: tstz().notNull().default(sql`'-infinity'`),
    lockedBy: text(), // instance id (hostname:pid)
    lastRunAt: tstz(),
    lastStatus: text({ enum: ['ok', 'error'] }),
    lastError: text(),
  },
  () => [check('job_locks_last_status_check', raw(`last_status IN ('ok','error')`))],
)

/** History for the admin UI; pruned to 30 days. */
export const jobRuns = pgTable(
  'job_runs',
  {
    id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    name: text().notNull(),
    projectId: uuid(),
    startedAt: tstz().notNull().defaultNow(),
    finishedAt: tstz(),
    status: text({ enum: JOB_STATUSES }).notNull(),
    stats: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    error: text(),
  },
  (t) => [
    index('job_runs_name_idx').on(t.name, t.startedAt.desc()),
    check('job_runs_status_check', inList('status', JOB_STATUSES)),
  ],
)

/**
 * Agent requests (ADR-0018): one row per MCP tool call and per CLI call on `/p/:slug/api`. Not the audit
 * log: reads are here too, rows are deleted after 14 days (`purge-ephemeral`) and with their project.
 * Actor and token columns are snapshots without FKs, like `audit_log`.
 */
export const requestLog = pgTable(
  'request_log',
  {
    id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    at: tstz().notNull().defaultNow(),
    projectId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    kind: text({ enum: REQUEST_KINDS }).notNull(),
    surface: text({ enum: REQUEST_SURFACES }).notNull(),
    operation: text().notNull(), // 'spoor_search' | 'GET /context'
    actorUserId: uuid(),
    actorLabel: text().notNull(),
    tokenId: uuid(),
    tokenName: text(),
    tokenPrefix: text(),
    clientName: text(),
    space: text(),
    memoryType: text(),
    handles: text().array().notNull().default(sql`'{}'::text[]`),
    query: text(),
    outcome: text().notNull(), // 'ok' or the error code
    durationMs: integer().notNull(),
    data: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [
    index('request_log_project_idx').on(t.projectId, t.id.desc()),
    index('request_log_project_kind_idx').on(t.projectId, t.kind, t.id.desc()),
    index('request_log_at_idx').on(t.at),
    // the project request statistics (api.md 10.3): one project over 14 days (migration 0016)
    index('request_log_project_at_idx').on(t.projectId, t.at),
    check('request_log_kind_check', inList('kind', REQUEST_KINDS)),
    check('request_log_surface_check', inList('surface', REQUEST_SURFACES)),
    check('request_log_query_check', raw('length(query) <= 200')),
  ],
)

/**
 * Host resource samples for /admin/usage (ADR-0033): one row every 5 minutes from the `resource-sample` job,
 * written by whichever instance holds the job's lease (`host`). Deleted after 14 days (`purge-ephemeral`).
 * Nullable columns are values the sampler could not read (no pool counters, first CPU sample).
 */
export const resourceSamples = pgTable(
  'resource_samples',
  {
    id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    at: tstz().notNull().defaultNow(),
    host: text().notNull(),
    cpuPercent: real(), // process CPU since the previous sample, percent of one core
    loadAvg1: real().notNull(),
    rssBytes: bigint({ mode: 'number' }).notNull(),
    heapUsedBytes: bigint({ mode: 'number' }).notNull(),
    eventLoopDelayMs: real(), // p99 since the previous sample
    dbSizeBytes: bigint({ mode: 'number' }).notNull(),
    dbConnections: integer().notNull(),
    poolTotal: integer(),
    poolWaiting: integer(),
    mcpSessions: integer().notNull(),
    embeddingsPending: integer().notNull(),
  },
  (t) => [index('resource_samples_at_idx').on(t.at)],
)

// ---- 0.8 backups (ADR-0038 to ADR-0041) -------------------------------------------------------------

/**
 * Instance-wide settings, one row per key (ADR-0040). Key `backup` holds the zod `BackupSettings` of
 * @spoor/shared. A full restore writes the live `backup` value back afterwards, so the schedule survives it.
 */
export const instanceSettings = pgTable('instance_settings', {
  key: text().primaryKey(),
  value: jsonb().$type<Record<string, unknown>>().notNull(),
  updatedAt: tstz().notNull().defaultNow(),
  updatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
})

/**
 * Async export tasks (ADR-0041): a Markdown zip of a live project (`project_id`) or of a project archive inside
 * a backup (`backup_id` + `source_project_id`). Files live in `<SPOOR_BACKUP_DIR>/exports/<id>.zip`.
 */
export const exportTasks = pgTable(
  'export_tasks',
  {
    id: id(),
    projectId: uuid().references(() => projects.id, { onDelete: 'set null' }),
    backupId: text(),
    sourceProjectId: uuid(),
    format: text({ enum: EXPORT_FORMATS }).notNull(),
    requestedBy: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    status: text({ enum: EXPORT_TASK_STATUSES }).notNull().default('queued'),
    fileName: text(),
    sizeBytes: bigint({ mode: 'number' }),
    sha256: text(),
    error: text(),
    heartbeatAt: tstz(),
    createdAt: tstz().notNull().defaultNow(),
    finishedAt: tstz(),
    expiresAt: tstz(),
  },
  (t) => [
    index('export_tasks_status_idx').on(t.status, t.createdAt),
    index('export_tasks_requested_by_idx').on(t.requestedBy, t.createdAt.desc()),
    index('export_tasks_project_idx').on(t.projectId, t.createdAt.desc()),
    check('export_tasks_format_check', inList('format', EXPORT_FORMATS)),
    check('export_tasks_status_check', inList('status', EXPORT_TASK_STATUSES)),
  ],
)

// ---- 0.9 live agent sessions -----------------------------------------------------------------------

export const LIVE_STATES = ['working', 'idle'] as const
/** Mirror `LIVE_MODEL_SOURCES` and `LIVE_OUTCOMES` of @spoor/shared (0.11; a test pins them). */
export const LIVE_MODEL_SOURCES = ['requested', 'resolved', 'transcript', 'inherited', 'meta'] as const
export type LiveModelSource = (typeof LIVE_MODEL_SOURCES)[number]
export const LIVE_OUTCOMES = ['ok', 'error', 'interrupted'] as const

/**
 * One subagent of a live session: its type, what it last did and when (ms since the epoch, the event's `ts`).
 * After its stop only `{ at, stopped: true }` is left: a marker that keeps a late event of it from re-adding it.
 */
export interface LiveAgentEntry {
  type?: string | null
  tool?: string | null
  target?: string | null
  at: number
  stopped?: boolean
  /** 0.11: when the agent started (SubagentStart, ms), and when it stopped. A stopped entry keeps what it had. */
  started_at?: number
  stopped_at?: number
  /** 0.11: the spawning agent (null = the main agent); only meaningful when `linked`. */
  parent?: string | null
  /** 0.11: the spawn is known: `exact` (the Agent call's result names this agent) or `unique` (one candidate). */
  linked?: 'exact' | 'unique'
  model?: string | null
  model_source?: LiveModelSource | null
}

/** 0.11: counters of a session (`live_sessions.stats`); a missing key is 0. */
export interface LiveStats {
  /** Spoor calls by operation (`search`, `get`, ...). */
  ops?: Record<string, number>
  errors?: number
  writes?: number
  /** Tokens (characters / 4) that reached the agent, by source: Spoor tool results (the hook's size estimate), the digest, recall. */
  tokens_injected?: { tool?: number; digest?: number; recall?: number }
  /** Handles of the `search` calls that were matched to their request-log row (0.11, read-only match). */
  hits?: number
  /** Handles of the `get` calls that were matched to their request-log row. */
  handles_used?: number
  /** Tool events the ring dropped (the oldest ones, to make room). */
  dropped?: number
  /** Protected events (Spoor calls, agent starts, turns...) refused at the hard cap: the history is incomplete. */
  refused?: number
}

/**
 * Live agent sessions (data-model.md section 4): what an agent session reports about itself right now. One row
 * per `(project, owner, session_key)`, where `owner` is `u:<user id>` or `t:<token id>` (a service token), so a
 * token never touches another owner's session. Telemetry, not content: pruned to the running sessions and a few
 * finished ones per project, deleted when `live.enabled` is switched off, never exported or backed up.
 * `state_ts`, `ended_ts` and `last_skill_ts` are client clocks in ms (capped at the server's), used only to
 * order events of one session.
 */
export const liveSessions = pgTable(
  'live_sessions',
  {
    id: id(),
    projectId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    owner: text().notNull(),
    sessionKey: text().notNull(),
    userId: uuid().references(() => users.id, { onDelete: 'set null' }),
    tokenId: uuid(),
    tokenName: text(),
    client: text(),
    model: text(),
    effort: text(),
    title: text(),
    prompt: text(),
    state: text({ enum: LIVE_STATES }).notNull().default('idle'),
    stateTs: bigint({ mode: 'number' }).notNull().default(0),
    /** The full hook block reports (tool calls and prompts), not only session start and turn end. */
    detail: boolean().notNull().default(false),
    toolName: text(),
    toolTarget: text(),
    agents: jsonb().$type<Record<string, LiveAgentEntry>>().notNull().default({}),
    turns: integer().notNull().default(0),
    spoorCalls: integer().notNull().default(0),
    skillsSpoor: integer().notNull().default(0),
    skillsOther: integer().notNull().default(0),
    skillNames: jsonb().$type<string[]>().notNull().default([]),
    lastSkill: text(),
    lastSkillTs: bigint({ mode: 'number' }),
    startedAt: tstz().notNull().defaultNow(),
    lastSeenAt: tstz().notNull().defaultNow(),
    endedAt: tstz(),
    endedTs: bigint({ mode: 'number' }),
    /** 0.11: per-operation Spoor counts, errors, writes, tokens, dropped events (`LiveStats`). */
    stats: jsonb().$type<LiveStats>().notNull().default({}),
    /** 0.11: rows of this session in `live_events` (so the ring never counts them). */
    eventsN: integer().notNull().default(0),
  },
  (t) => [
    unique('live_sessions_owner_key').on(t.projectId, t.owner, t.sessionKey),
    index('live_sessions_project_idx').on(t.projectId, t.lastSeenAt.desc()),
    check('live_sessions_state_check', inList('state', LIVE_STATES)),
  ],
)

export const LIVE_EVENT_KINDS = [
  'session_start',
  'prompt',
  'tool',
  'tool_end',
  'agent_start',
  'agent_stop',
  'waiting',
  'turn_end',
  'spoor',
  'inject',
  'session_end',
] as const
export type LiveEventKind = (typeof LIVE_EVENT_KINDS)[number]

/**
 * The event history of a live session (0.11, data-model.md section 4): a bounded ring owned by the session row,
 * deleted with it (prune, `live.enabled` off, its project). Telemetry like the row: never exported, backed up or
 * written to the request log. No prompt text (a `prompt` row is a turn marker), no tool output, no search query.
 * `ts` is the event clock (capped at the server's), `id` the arrival order. `parent_agent_id` is only set on an
 * `agent_start` whose spawn is known (`data.link`); null alone does not mean "the main agent".
 */
export const liveEvents = pgTable(
  'live_events',
  {
    id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    sessionId: uuid()
      .notNull()
      .references(() => liveSessions.id, { onDelete: 'cascade' }),
    /** Denormalised from the session, so the `live.enabled` delete and project counts need no join. */
    projectId: uuid().notNull(),
    ts: tstz().notNull(),
    kind: text({ enum: LIVE_EVENT_KINDS }).notNull(),
    /** null = the main agent. */
    agentId: text(),
    parentAgentId: text(),
    toolUseId: text(),
    promptId: text(),
    name: text(),
    target: text(),
    model: text(),
    modelSource: text({ enum: LIVE_MODEL_SOURCES }),
    durationMs: integer(),
    outcome: text({ enum: LIVE_OUTCOMES }),
    data: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    /** Later, read-only matching of a Spoor call to its `request_log` row; nothing is written to that table. */
    matchedRequestId: bigint({ mode: 'number' }),
  },
  (t) => [
    index('live_events_session_idx').on(t.sessionId, t.id),
    index('live_events_project_idx').on(t.projectId),
    // one request-log row is claimed by one event; also the lookup of the claim check of the read-only match
    uniqueIndex('live_events_matched_idx').on(t.matchedRequestId).where(sql`matched_request_id IS NOT NULL`),
    check('live_events_kind_check', inList('kind', LIVE_EVENT_KINDS)),
    // a NULL passes a CHECK, so the optional columns need no IS NULL branch
    check('live_events_model_source_check', inList('model_source', LIVE_MODEL_SOURCES)),
    check('live_events_outcome_check', inList('outcome', LIVE_OUTCOMES)),
  ],
)

// ---- 0.10 embedding queue (ADR-0075) ----------------------------------------------------------------

export const EMBED_ERROR_LEVELS = ['provider', 'model', 'systemic', 'chunk'] as const

/**
 * Health per model tag (docs/design/embedding-providers.md section 3.3): the last success and failure, the
 * model backoff and the tuner's current batch size. Written by embed-pending and by inline calls. Ephemeral:
 * shared by every project on the tag, excluded from dumps, rebuilt by the next requests.
 */
export const embeddingModelHealth = pgTable(
  'embedding_model_health',
  {
    tag: text().primaryKey(),
    lastOkAt: tstz(),
    lastErrorAt: tstz(),
    lastErrorKind: text(),
    lastErrorLevel: text({ enum: EMBED_ERROR_LEVELS }),
    lastError: text(),
    consecutiveFailures: integer().notNull().default(0),
    backoffUntil: tstz(),
    batchSize: smallint(),
    lastLatencyMs: integer(),
    updatedAt: tstz().notNull().defaultNow(),
  },
  () => [
    check(
      'embedding_model_health_last_error_level_check',
      raw(
        `last_error_level IS NULL OR last_error_level IN (${EMBED_ERROR_LEVELS.map((v) => `'${v}'`).join(',')})`,
      ),
    ),
    check('embedding_model_health_last_error_check', raw('last_error IS NULL OR length(last_error) <= 300')),
  ],
)

// ---- 0.10 embedding providers and models (ADR-0066, ADR-0068, ADR-0070, ADR-0072) ---------------------

/** Mirrors `PROVIDER_KINDS` of @spoor/shared (drizzle-kit loads this file without workspace packages); a test pins it. */
export const EMBEDDING_PROVIDER_KINDS = [
  'local',
  'openai',
  'voyage',
  'ollama',
  'cloudflare',
  'gemini',
  'openai_compatible',
] as const
/** Mirrors `MODEL_ORIGINS`, `PULL_REASONS` and `PULL_STATUSES` of @spoor/shared. */
export const EMBEDDING_MODEL_ORIGINS = ['builtin', 'env', 'admin'] as const
export const OLLAMA_PULL_REASONS = ['startup', 'probe', 'enable', 'manual', 'not_found'] as const
export const OLLAMA_PULL_STATUSES = ['queued', 'running', 'done', 'failed'] as const
/** The source of `EMBEDDING_TAG_RE` of @spoor/shared, the CHECK of `embedding_models.tag`; a test pins it. */
export const EMBEDDING_TAG_RE_SOURCE = '^[A-Za-z0-9:/@._-]+$'

/**
 * Configured embedding providers (embedding-providers.md section 5, ADR-0066). `config` holds the non-secret
 * fields only (section 7.1); `secret_enc` the sealed secret (`v1.<kid>.<iv>.<ct>`, ADR-0067), never plain text.
 * The four 0.9.1 ids are reserved for their own kind. `default_model_id` references `embedding_models` with a
 * deferrable FK that only the migration's SQL can express (Drizzle has no DEFERRABLE): it is declared there.
 */
export const embeddingProviders = pgTable(
  'embedding_providers',
  {
    id: text().primaryKey(),
    kind: text({ enum: EMBEDDING_PROVIDER_KINDS }).notNull(),
    label: text().notNull().default(''),
    enabled: boolean().notNull().default(true),
    config: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    secretEnc: text(),
    secretUpdatedAt: tstz(),
    defaultModelId: uuid(),
    createdAt: tstz().notNull().defaultNow(),
    updatedAt: tstz().notNull().defaultNow(),
    /** The last request-relevant change (§6.4): what auto-pull's "3 failures in a row" stop counts from. */
    configChangedAt: tstz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    unique('embedding_providers_id_kind_uq').on(t.id, t.kind),
    check('embedding_providers_id_check', raw("id ~ '^[a-z][a-z0-9-]{0,31}$'")),
    check('embedding_providers_kind_check', inList('kind', EMBEDDING_PROVIDER_KINDS)),
    check('embedding_providers_label_check', raw('length(label) <= 80')),
    check(
      'embedding_providers_secret_enc_check',
      raw(
        "secret_enc IS NULL OR secret_enc ~ '^v1\\.[A-Za-z0-9_-]{11}\\.[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]+$'",
      ),
    ),
    check(
      'embedding_providers_reserved_ids',
      raw("id NOT IN ('local','openai','voyage','ollama') OR kind = id"),
    ),
  ],
)

/**
 * Models enabled on a provider (section 6.3, ADR-0068). The identity (tag, model, variant, dims, family, prompts,
 * options) never changes after insert; only `label` and `enabled` do. `kind` is denormalised from the provider
 * (composite FK) for the per-kind model-name CHECKs. No FK from `projects.embedding_model` or `chunks.model`: a
 * tag may exist in data without a configured model (FTS-only).
 */
export const embeddingModels = pgTable(
  'embedding_models',
  {
    id: id(),
    providerId: text().notNull(),
    kind: text().notNull(),
    tag: text().notNull().unique('embedding_models_tag_key'),
    model: text().notNull(),
    variant: text().notNull().default(''),
    dims: smallint().notNull(),
    family: text(),
    catalogKey: text(),
    label: text().notNull().default(''),
    maxInputTokens: integer().notNull(),
    queryPrefix: text().notNull().default(''),
    passagePrefix: text().notNull().default(''),
    options: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    ollamaDigest: text(),
    origin: text({ enum: EMBEDDING_MODEL_ORIGINS }).notNull().default('admin'),
    enabled: boolean().notNull().default(true),
    createdAt: tstz().notNull().defaultNow(),
    updatedAt: tstz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    foreignKey({
      name: 'embedding_models_provider_fk',
      columns: [t.providerId, t.kind],
      foreignColumns: [embeddingProviders.id, embeddingProviders.kind],
    }).onDelete('restrict'),
    index('embedding_models_provider_idx').on(t.providerId),
    check('embedding_models_tag_check', raw(`tag ~ '${EMBEDDING_TAG_RE_SOURCE}' AND length(tag) <= 200`)),
    // no `@` (it starts the variant), except Cloudflare's own `@cf/` prefix (its CHECK below allows no other)
    check(
      'embedding_models_model_check',
      raw("length(model) BETWEEN 1 AND 160 AND (position('@' IN model) = 0 OR kind = 'cloudflare')"),
    ),
    check('embedding_models_variant_check', raw("variant ~ '^([a-z0-9._-]{1,32})?$'")),
    check('embedding_models_dims_check', raw('dims BETWEEN 1 AND 2000')),
    check('embedding_models_label_check', raw('length(label) <= 80')),
    check('embedding_models_max_input_tokens_check', raw('max_input_tokens BETWEEN 64 AND 131072')),
    check('embedding_models_query_prefix_check', raw('length(query_prefix) <= 200')),
    check('embedding_models_passage_prefix_check', raw('length(passage_prefix) <= 200')),
    check(
      'embedding_models_ollama_digest_check',
      raw("ollama_digest IS NULL OR ollama_digest ~ '^(sha256:)?[0-9a-f]{12,64}$'"),
    ),
    check('embedding_models_origin_check', inList('origin', EMBEDDING_MODEL_ORIGINS)),
    check(
      'embedding_models_cloudflare_model',
      raw(
        "kind <> 'cloudflare' OR (model ~ '^@cf/[a-z0-9-]+/[A-Za-z0-9._-]+$' AND model !~ '(^|/)\\.\\.(/|$)')",
      ),
    ),
    check('embedding_models_gemini_model', raw("kind <> 'gemini' OR model ~ '^[a-z0-9][a-z0-9.-]{0,79}$'")),
  ],
)

/**
 * The last probe of a provider (Ollama: version, tags, ps; others: the last "Test connection"). Ephemeral:
 * excluded from dumps (section 13).
 */
export const embeddingProviderStatus = pgTable(
  'embedding_provider_status',
  {
    providerId: text()
      .primaryKey()
      .references(() => embeddingProviders.id, { onDelete: 'cascade' }),
    checkedAt: tstz().notNull(),
    reachable: boolean().notNull(),
    version: text(),
    models: jsonb().$type<unknown[]>().notNull().default([]),
    loaded: jsonb().$type<unknown[]>().notNull().default([]),
    error: text(),
  },
  () => [
    check('embedding_provider_status_version_check', raw('version IS NULL OR length(version) <= 40')),
    check('embedding_provider_status_error_check', raw('error IS NULL OR length(error) <= 300')),
  ],
)

/**
 * Ollama pulls (section 8.2, ADR-0070). At most one open (queued or running) pull per provider and model;
 * `holder` and `progress_at` are the runner's heartbeat (stale after 2 minutes). Ephemeral: excluded from dumps.
 */
export const ollamaPulls = pgTable(
  'ollama_pulls',
  {
    id: id(),
    providerId: text()
      .notNull()
      .references(() => embeddingProviders.id, { onDelete: 'cascade' }),
    model: text().notNull(),
    reason: text({ enum: OLLAMA_PULL_REASONS }).notNull(),
    status: text({ enum: OLLAMA_PULL_STATUSES }).notNull().default('queued'),
    statusText: text(),
    total: bigint({ mode: 'number' }),
    completed: bigint({ mode: 'number' }),
    error: text(),
    holder: text(),
    progressAt: tstz(),
    requestedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz().notNull().defaultNow(),
    startedAt: tstz(),
    finishedAt: tstz(),
  },
  (t) => [
    uniqueIndex('ollama_pulls_open_idx').on(t.providerId, t.model).where(sql`status IN ('queued','running')`),
    index('ollama_pulls_created_idx').on(t.createdAt.desc()),
    check('ollama_pulls_reason_check', inList('reason', OLLAMA_PULL_REASONS)),
    check('ollama_pulls_status_check', inList('status', OLLAMA_PULL_STATUSES)),
    check('ollama_pulls_status_text_check', raw('status_text IS NULL OR length(status_text) <= 120')),
    check('ollama_pulls_error_check', raw('error IS NULL OR length(error) <= 300')),
  ],
)

// ---- 0.11 AI judge (docs/design/project-links.md section 11, ADR-0008 amended) -------------------------------

export const JUDGE_PROVIDER_KINDS = ['openai_compatible', 'anthropic', 'ollama'] as const

/**
 * The AI judge's provider (0.11): one row, id `default`, set by an instance admin in the web UI only. `secret_enc` is
 * sealed exactly like an embedding provider's (lib/secrets.ts, ADR-0067) and bound to this row, its kind and the origin
 * it is sent to; it is never returned by the API. Database only: no env override (the judge is optional and has no
 * 0.9.1 predecessor to stay compatible with). `last_error` is the sanitised excerpt of the last failed call.
 */
export const judgeProviders = pgTable(
  'judge_providers',
  {
    id: text().primaryKey(),
    kind: text({ enum: JUDGE_PROVIDER_KINDS }).notNull(),
    baseUrl: text(),
    model: text().notNull(),
    secretEnc: text(),
    secretUpdatedAt: tstz(),
    enabled: boolean().notNull().default(false),
    lastError: text(),
    lastErrorAt: tstz(),
    lastOkAt: tstz(),
    updatedAt: tstz().notNull().defaultNow(),
    updatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
  },
  () => [
    check('judge_providers_id_check', raw("id = 'default'")),
    check('judge_providers_kind_check', inList('kind', JUDGE_PROVIDER_KINDS)),
    check('judge_providers_model_check', raw('length(model) BETWEEN 1 AND 200')),
    check('judge_providers_base_url_check', raw('base_url IS NULL OR length(base_url) <= 500')),
    check('judge_providers_last_error_check', raw('last_error IS NULL OR length(last_error) <= 300')),
    check(
      'judge_providers_secret_enc_check',
      raw(
        "secret_enc IS NULL OR secret_enc ~ '^v1\\.[A-Za-z0-9_-]{11}\\.[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]+$'",
      ),
    ),
  ],
)

/** What the judge used per UTC day, provider and project: calls and the tokens the API reported. Counters only. */
export const judgeUsage = pgTable(
  'judge_usage',
  {
    day: date({ mode: 'string' }).notNull(),
    providerId: text()
      .notNull()
      .references(() => judgeProviders.id, { onDelete: 'cascade' }),
    projectId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    calls: integer().notNull().default(0),
    inputTokens: bigint({ mode: 'number' }).notNull().default(0),
    outputTokens: bigint({ mode: 'number' }).notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.day, t.providerId, t.projectId] }),
    check('judge_usage_counts_check', raw('calls >= 0 AND input_tokens >= 0 AND output_tokens >= 0')),
  ],
)

export const TABLES = {
  users,
  sessions,
  userTotp,
  userPasskeys,
  userRecoveryCodes,
  authChallenges,
  secondFactorLocks,
  invites,
  projects,
  memberships,
  tokens,
  deviceCodes,
  items,
  itemRevisions,
  chunks,
  edges,
  duplicatePairs,
  auditLog,
  jobLocks,
  jobRuns,
  requestLog,
  resourceSamples,
  instanceSettings,
  exportTasks,
  liveSessions,
  liveEvents,
  embeddingModelHealth,
  embeddingProviders,
  embeddingModels,
  embeddingProviderStatus,
  ollamaPulls,
  judgeProviders,
  judgeUsage,
} as const
