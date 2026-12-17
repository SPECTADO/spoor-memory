/**
 * Request schemas and response shapes of projects, memberships, tokens, the audit log and `whoami`
 * (docs/design/api.md sections 4, 7.2 and 10). Shared by the server, the SPA and the CLI.
 */
import { z } from 'zod'
import { projectSettingsPatch } from '../settings.js'
import { isValidProjectSlug } from '../slug.js'
import { emailSchema, nameSchema, PROJECT_ROLES, type ProjectRole } from './auth.js'
import type { RestoredFromJson } from './backups.js'
import type { ModelState } from './embedding.js'
import type { ItemSummary } from './items.js'
import type { LastRequestJson, RequestKind, RequestSurface } from './requests.js'
import type { ReviewSection } from './review.js'

// ---- projects (api.md 4.1) ----------------------------------------------------------------------------

export const projectSlugSchema = z
  .string()
  .max(40)
  .refine(isValidProjectSlug, 'lower-case letters, digits and inner dashes, 1 to 40 characters, not reserved')

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const DESCRIPTION_STRIP_RE = /[\u0000-\u0008\u000b-\u001f\u007f\u200E\u200F\u202A-\u202E\u2066-\u2069]/g

/** Multi-line text: only control characters other than tab and newline are dropped. */
export const descriptionSchema = z
  .string()
  .max(4000)
  .transform((s) => s.replace(DESCRIPTION_STRIP_RE, ''))
  .pipe(z.string().max(2000))

export const projectCreateRequest = z.strictObject({
  slug: projectSlugSchema,
  name: nameSchema,
  description: descriptionSchema.default(''),
  settings: projectSettingsPatch.optional(),
})

/** The slug is immutable: sending it is 400 `invalid_input` (unknown field). */
export const projectPatchRequest = z.strictObject({
  name: nameSchema.optional(),
  description: descriptionSchema.optional(),
  settings: projectSettingsPatch.optional(),
})

export type ProjectCreateRequest = z.input<typeof projectCreateRequest>
export type ProjectPatchRequest = z.input<typeof projectPatchRequest>

export interface ProjectListItem {
  slug: string
  name: string
  description: string
  /** Effective role: `admin` for an instance admin without a membership. */
  role: ProjectRole
  /** Items that are not archived, per space. */
  counts: { memories: number; decisions: number; docs: number; library: number; skills: number }
  /** Sum of the review-queue sections (cleanup-and-jobs.md section 6). */
  review_total: number
  /** The project's embedding state (0.10, embedding-providers.md section 10.2); absent from older servers. */
  embedding?: ProjectListEmbeddingJson
}

/**
 * One project's embedding line on the project list (0.10). `pending` counts the chunks of the active and target
 * models still without a vector that are not parked (due and backing off), `parked` the parked ones; `error` is
 * true when the active or target model failed last (`consecutive_failures > 0`) or cannot embed right now.
 * `remaining` (items) is null here: the list counts chunks only.
 */
export interface ProjectListEmbeddingJson {
  model: string
  /** The model's label, else its tag. */
  label: string
  /** The provider's label, else its id. */
  provider_label: string
  target: string | null
  target_label: string | null
  remaining: number | null
  target_pending: number
  target_total: number
  pending: number
  parked: number
  error: boolean
  /** The settings name a model (`settings.embedding.model`); absent from servers before 0.10.0's S8. */
  pinned?: boolean
}

/**
 * The last embedding error of a project's active or target model (section 3.6). Instance admins get the
 * sanitised `message`; everyone else gets the kind only (the web shows a fixed text per kind).
 */
export interface ProjectEmbeddingLastErrorJson {
  kind: string
  message?: string
  at: string
}

export interface ProjectJson {
  id: string
  slug: string
  name: string
  description: string
  kind: 'project' | 'shared'
  /** The resolved settings (defaults filled in). */
  settings: {
    cleanup: { stale_days: number; archive_days: number; observation_days: number }
    digest: { default_budget: number; decision_window_days: number }
    dedupe: { threshold: number; related_min_cos: number; refuse_threshold: number | null }
    /** `model`: the pinned model tag (0.10); absent = the project follows the provider's default model. */
    embedding: { provider: string; model?: string }
    memory: { exclusive: boolean }
    skills: { optional: string[] }
    /** Live agent sessions (0.9). Optional: a server before 0.9 leaves it out; read a missing one as on. */
    live?: { enabled: boolean }
    /** Link scan (0.11): a server before 0.11 leaves it out; read a missing one as on. */
    links?: { scan: { enabled: boolean; judge: boolean } }
    /** The secret guard (0.11.2): `secrets` absent = the default (block for MCP, warn elsewhere). */
    write_guard?: { secrets?: 'off' | 'warn' | 'block' }
  }
  /**
   * Effective role. Projects: the membership role, `admin` for an instance admin. `_shared`: `admin` for an
   * instance admin, `editor` for a shared editor, `viewer` for everyone else.
   */
  role: ProjectRole
  /**
   * The caller may create, edit, archive and restore library pages and skills here (`library.write`): project
   * admins, instance admins and library editors; on `_shared`, shared writers. The SPA gates on this, never on
   * role.
   */
  can_edit_library: boolean
  /**
   * The active model and a re-embed in progress. `remaining`: items without a target chunk (drops to 0 within a
   * run or two of the re-embed job). 0.10: progress in chunks, `target_pending` (target chunks without a vector
   * that are not parked) of `target_total`; both 0 without a target, absent from servers before 0.10.
   */
  embedding: {
    model: string
    target: string | null
    remaining: number
    target_pending?: number
    target_total?: number
    /** 0.10 (section 10.2); absent from older servers. The active model's label, else its tag. */
    label?: string
    /** The settings name a model (`settings.embedding.model`) rather than following the provider default. */
    pinned?: boolean
    /** Chunks of the active and target models without a vector that are not parked. */
    pending?: number
    /** Chunks parked after repeated failures (Admin, Embedding, Failures). */
    parked?: number
    /** The active model's state (`ok` when it can embed). */
    provider_state?: ModelState
    /** The newest error of the active or target model; null when both last succeeded. */
    last_error?: ProjectEmbeddingLastErrorJson | null
  }
  created_at: string
  /** Set on a copy restored from a backup (0.8, ADR-0038); always sent by 0.8 servers. */
  restored_from?: RestoredFromJson | null
}

/** Items per lifecycle in one space (`GET …/dashboard`). */
export interface LifecycleCounts {
  active: number
  stale: number
  archived: number
}

/**
 * What `recent` rows report: a content change (`create`, `update`, `supersede` (the old item became
 * superseded), `push` (a repo push wrote it)) or a lifecycle change (`stale`, `archive`, `expire` (an
 * observation passed its expiry), `restore`).
 */
export const DASHBOARD_CHANGES = [
  'create',
  'update',
  'supersede',
  'push',
  'stale',
  'archive',
  'expire',
  'restore',
] as const
export type DashboardChange = (typeof DASHBOARD_CHANGES)[number]

/** `GET /api/v1/projects/:slug/dashboard` (api.md 4.1). */
export interface DashboardResponse {
  counts: {
    memories: LifecycleCounts
    decisions: LifecycleCounts
    docs: LifecycleCounts
    library: LifecycleCounts
    skills: LifecycleCounts
  }
  /** The review-queue counts (the same numbers as `GET …/review`). */
  review: Record<ReviewSection, number>
  /** The last 15 content or lifecycle changes of items that still exist, newest first. */
  recent: { item: ItemSummary; change: DashboardChange; actor: ActorJson; at: string }[]
  /** The newest agent read and write in the request log (14 days), `null` when there is none. */
  last_requests: { read: LastRequestJson | null; write: LastRequestJson | null }
  /**
   * Link health (the map's defaults): `unlinked_items` = active or stale items of the project, status not
   * superseded or deprecated, with no edge of any kind in either direction; `dangling_refs` = distinct refs of
   * dangling wikilinks written in such items.
   */
  links: { unlinked_items: number; dangling_refs: number }
  /** Activity overview and basic numbers for every member. Optional: older servers leave it out. */
  stats?: DashboardStatsJson
  /**
   * The newest agent requests (at most 8, newest first). Only for project admins and instance admins
   * (`requests.read`, ADR-0018): the server leaves the field out for other members and on `_shared`.
   */
  activity?: DashboardRequestJson[]
  /**
   * Live agent sessions of the project right now (working, quiet or idle) and how many of them are working.
   * Optional: left out by older servers, on `_shared`, and while `live.enabled` is off (nothing is reported
   * then, so there is no number to show).
   */
  live_sessions?: number
  live_working?: number
}

/** How many request rows `activity` carries. */
export const DASHBOARD_ACTIVITY = 8

/** One UTC day of the dashboard's activity overview. */
export interface DashboardDayJson {
  /** `YYYY-MM-DD` (UTC). */
  day: string
  /** Agent reads and writes (request log); 0 on `_shared`. */
  reads: number
  writes: number
  /** Item changes (audit log, the `recent` actions), items deleted since included. */
  changes: number
}

/** `DashboardResponse.stats`: counts only, no rows, queries or handles. */
export interface DashboardStatsJson {
  /** The last 14 UTC days, `from` to `to` (today) inclusive. */
  window: { days: number; from: string; to: string }
  /** One row per day of the window, oldest first. */
  per_day: DashboardDayJson[]
  /**
   * Agent requests: `today` = the current UTC day, `last_7_days` = the last 7 UTC days (today included),
   * `agents_14_days` = distinct token and client pairs. `null` on `_shared` (no request log there).
   */
  requests: { today: number; last_7_days: number; agents_14_days: number } | null
  /** Distinct people (or service tokens) with an agent request or an item change in the window; the system is not counted. */
  people_14_days: number
  /** Distinct items with a `recent` change in the last 7 UTC days. */
  items_changed_7_days: number
  /** When the instance's `cleanup` job last ran, `null` if never. */
  last_cleanup_at: string | null
}

/** A row of `DashboardResponse.activity`: no query, handles or token ids. */
export interface DashboardRequestJson {
  id: number
  at: string
  kind: RequestKind
  surface: RequestSurface
  operation: string
  actor: { label: string; client_name: string | null; token_name: string | null }
  /** `ok`, or the error code. */
  outcome: string
}

// ---- memberships (api.md 4.2) -------------------------------------------------------------------------

/** `library_editor` defaults to false and is ignored (stored false) for an admin: admin implies the right. */
export const memberAddRequest = z.strictObject({
  email: emailSchema,
  role: z.enum(PROJECT_ROLES),
  library_editor: z.boolean().optional(),
})

/**
 * `PUT …/members/:userId`: a role, the library-editor flag, or both. Promoting to admin clears the stored
 * flag; demoting from admin sets it to `library_editor ?? false` (auth-and-security.md section 7).
 */
export const memberUpdateRequest = z
  .strictObject({
    role: z.enum(PROJECT_ROLES).optional(),
    library_editor: z.boolean().optional(),
  })
  .refine((v) => v.role !== undefined || v.library_editor !== undefined, {
    message: 'send role, library_editor or both',
  })
export type MemberUpdateRequest = z.input<typeof memberUpdateRequest>
/** The older name of `memberUpdateRequest`. */
export const memberRoleRequest = memberUpdateRequest

export interface MemberJson {
  user: { id: string; email: string; name: string }
  role: ProjectRole
  /** The stored flag: always false for an admin (the role implies the right). */
  library_editor: boolean
  created_at: string
}

// ---- tokens (api.md 4.3, auth-and-security.md section 5) ----------------------------------------------

/** User tokens: `spr_` + 32 random bytes base64url (47 characters). Service tokens use `sprs_`. */
export const USER_TOKEN_PREFIX = 'spr_'
export const SERVICE_TOKEN_PREFIX = 'sprs_'
/** `tokens.prefix`: the first 12 characters, for display. */
export const TOKEN_DISPLAY_LENGTH = 12
export const TOKEN_RE = /^sprs?_[A-Za-z0-9_-]{43}$/

/** Shape check only (no lookup): what the CLI validates before saving a pasted token. */
export function looksLikeToken(s: string): boolean {
  return TOKEN_RE.test(s)
}

export const TOKEN_KINDS = ['user', 'service'] as const
export const TOKEN_ROLE_CAPS = ['editor', 'viewer'] as const
export type TokenKind = (typeof TOKEN_KINDS)[number]

export const tokenCreateRequest = z
  .strictObject({
    kind: z.enum(TOKEN_KINDS),
    name: nameSchema,
    /** Service: required fixed role. User: optional cap (`viewer` = read-only), default inherit. */
    role: z.enum(TOKEN_ROLE_CAPS).optional(),
    expires_at: z.iso.datetime({ offset: true }).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === 'service' && v.role === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['role'],
        message: 'a service token needs a role (editor or viewer)',
      })
    }
  })
export type TokenCreateRequest = z.input<typeof tokenCreateRequest>

export interface TokenJson {
  id: string
  kind: TokenKind
  origin: 'web' | 'device'
  name: string
  prefix: string
  /** Service: the fixed role. User: the cap, `null` = inherits the membership role. */
  role: 'editor' | 'viewer' | null
  user: { id: string; label: string } | null
  created_at: string
  last_used_at: string | null
  expires_at: string | null
  revoked_at: string | null
}

export interface TokenCreateResponse {
  token: TokenJson
  /** The plaintext, shown exactly once. */
  secret: string
}

// ---- whoami (api.md 7.2) ------------------------------------------------------------------------------

export interface WhoamiResponse {
  project: { slug: string; name: string; next_adr_number: number }
  token: {
    id: string
    name: string
    kind: TokenKind
    prefix: string
    role: ProjectRole
    /** ISO 8601, or null for a token without expiry (`spoor status` shows it). */
    expires_at: string | null
  }
  user: { label: string }
  server: { version: string }
  /**
   * The linked providers this token reads right now (0.11: the user token's user is a member of them, or a service
   * token was approved), with the link's write mode. Absent when there are none.
   */
  linked?: { slug: string; write_mode: 'none' | 'propose' }[]
}

// ---- audit (api.md 0.6 Actor, 10) ---------------------------------------------------------------------

export const AUDIT_VIAS = ['web', 'mcp', 'cli', 'import', 'system'] as const

export interface ActorJson {
  user_id: string | null
  label: string
  via: (typeof AUDIT_VIAS)[number]
  client_name: string | null
}

export interface AuditRowJson {
  id: number
  at: string
  actor: ActorJson
  action: string
  item_handle: string | null
  item_id: string | null
  summary: string
  data: Record<string, unknown>
}

// ---- skills (ADR-0044) -----------------------------------------------------------------------------------

/**
 * One live skill a project can see: its own, or one of `_shared`. `active` is what agents of the project are
 * given: every own skill, a required shared skill, and an optional shared skill the project switched on,
 * unless an own skill carries the same name (`hidden_by`).
 */
export interface SkillCatalogEntry {
  item: ItemSummary
  name: string
  description: string
  origin: 'project' | 'shared'
  /** Shared skills only (always false for an own skill): active in every project. */
  required: boolean
  /** Shared optional skills only: the name is in the project's `skills.optional` setting. */
  enabled: boolean
  active: boolean
  /** A shared skill only: the handle of the project's own skill with the same name, which replaces it. */
  hidden_by: string | null
}

/**
 * `GET /api/v1/projects/:slug/skills`: own skills first, then shared ones, each by name. On `_shared` only its
 * own skills, with their `required` flag. A project admin changes the opt-in with
 * `PATCH /api/v1/projects/:slug` and `settings.skills.optional` (the whole list).
 */
export interface SkillsResponse {
  skills: SkillCatalogEntry[]
  /** The stored `skills.optional` names, including ones no live shared skill carries (inert). */
  optional: string[]
  /** The caller may change `skills.optional` (`project.settings`). */
  can_configure: boolean
}
