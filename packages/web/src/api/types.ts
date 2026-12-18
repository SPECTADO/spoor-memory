/**
 * Response and request shapes the SPA uses (docs/design/api.md). Everything `@spoor/shared` defines is re-exported
 * (or aliased under the SPA's older name, e.g. `LoginBody = LoginRequest`) from there, never copied (deviations G5,
 * H12); the rest mirrors the server's route handlers (packages/server/src/modules/*) and moves to `@spoor/shared`
 * when the server exports it.
 */
import type {
  ActorJson,
  AuditRowJson,
  adrStatuses,
  ConflictReviewRow,
  confidences,
  DashboardRequestJson,
  DashboardResponse,
  DashboardStatsJson,
  DeviceApproveResponse,
  DeviceLookupResponse,
  DuplicateDismissResponse,
  DuplicateReviewRow,
  HealthJson as EmbeddingHealthJson,
  ExpiringReviewRow,
  INVITE_STATUSES,
  InviteAcceptRequest,
  InviteCreateRequest,
  ItemSummary,
  LastRequestJson,
  LinkedProjectJson,
  LinkedProjectsResponse,
  LinkJson,
  LinkRequestResponse,
  LinkSuggestionAcceptResponse,
  LinkSuggestionJson,
  LinkSuggestionKind,
  LinkSuggestionState,
  LinkSuggestionsResponse,
  LinksResponse,
  LinkTokenJson,
  LinkTokensResponse,
  LinkWriteMode,
  LiveAgentDetailJson,
  LiveAgentJson,
  LiveAllProject,
  LiveAllResponse,
  LiveEventJson,
  LiveEventsResponse,
  LiveLaneJson,
  LiveResponse,
  LiveSessionDetailJson,
  LiveSessionJson,
  LiveSpoorLineJson,
  LiveStatsJson,
  LiveStatus,
  LoginRequest,
  MemberJson,
  MeResponse,
  ModelState,
  memoryTypes,
  ProjectCreateRequest,
  ProjectEmbeddingLastErrorJson,
  ProjectJson,
  ProjectListEmbeddingJson,
  ProjectListItem,
  ProjectPatchRequest,
  ProjectRole,
  ProposalAcceptResponse,
  ProposalJson,
  ProposalStatus,
  ProposalsResponse,
  ProviderKind,
  ProviderState,
  ProviderStatusJson,
  PullJson,
  PullStatus,
  PushConflictReviewRow,
  RequestKind,
  RequestRowJson,
  RequestStatsJson,
  RequestSurface,
  ReviewBulkRequest,
  ReviewBulkResponse,
  ReviewCounts,
  ReviewSection,
  relationKinds,
  SkillCatalogEntry,
  SkillsResponse,
  Space,
  StaleReviewRow,
  TokenCreateRequest,
  TokenCreateResponse,
  TokenJson,
  UndraftedDecision,
  UndraftedDecisionsResponse,
  UpdateInfoJson,
  UpdateRunJson,
  UpdaterStatusJson,
  UserJson,
  UserPatchRequest,
} from '@spoor/shared'

export type {
  GraphEdge,
  GraphLifecycle,
  GraphMeta,
  GraphNode,
  GraphParams,
  GraphQuery,
  GraphResponse,
  RelatedItem,
  RelatedResponse,
  ResourceMetric,
  ResourcePointJson,
  ResourceSummaryJson,
  UsageJson,
  UsageRange,
} from '@spoor/shared'
export { EDGE_KINDS, GRAPH_LIFECYCLES, GRAPH_NODE_CAP, REVIEW_SECTIONS } from '@spoor/shared'
export type {
  ActorJson,
  AuditRowJson,
  DashboardRequestJson,
  DashboardStatsJson,
  DeviceApproveResponse,
  ItemSummary,
  LastRequestJson,
  LinkedProjectJson,
  LinkedProjectsResponse,
  LinkJson,
  LinkRequestResponse,
  LinkSuggestionAcceptResponse,
  LinkSuggestionJson,
  LinkSuggestionKind,
  LinkSuggestionState,
  LinkSuggestionsResponse,
  LinksResponse,
  LinkTokenJson,
  LinkTokensResponse,
  LinkWriteMode,
  LiveAgentDetailJson,
  LiveAgentJson,
  LiveAllProject,
  LiveAllResponse,
  LiveEventJson,
  LiveEventsResponse,
  LiveLaneJson,
  LiveResponse,
  LiveSessionDetailJson,
  LiveSessionJson,
  LiveSpoorLineJson,
  LiveStatsJson,
  LiveStatus,
  MemberJson,
  MeResponse,
  ProjectCreateRequest,
  ProjectEmbeddingLastErrorJson,
  ProjectJson,
  ProjectListEmbeddingJson,
  ProjectListItem,
  ProjectPatchRequest,
  ProjectRole,
  ProposalAcceptResponse,
  ProposalJson,
  ProposalStatus,
  ProposalsResponse,
  RequestKind,
  RequestRowJson,
  RequestStatsJson,
  RequestSurface,
  ReviewCounts,
  ReviewSection,
  SkillCatalogEntry,
  SkillsResponse,
  Space,
  TokenCreateRequest,
  TokenCreateResponse,
  TokenJson,
  UndraftedDecision,
  UndraftedDecisionsResponse,
  UserJson,
}

// ---- conventions (api.md §0.5) -----------------------------------------------------------------------

/** A cursor-paginated list. */
export interface Page<T> {
  items: T[]
  next_cursor: string | null
}
/** A bounded list (`{items}` without a cursor). */
export interface ItemsOf<T> {
  items: T[]
}
export interface PageParams {
  cursor?: string
  limit?: number
}

// ---- auth, instance (api.md §1) ----------------------------------------------------------------------

export type LoginBody = LoginRequest
export interface PasswordChangeBody {
  current_password: string
  new_password: string
}
export interface InstanceJson {
  version: string
  public_url: string
  providers: { name: string; tag: string; dims: number; remote: boolean }[]
  default_provider: string
  /** Passkeys work under this instance's `SPOOR_PUBLIC_URL`: the login page may offer them. */
  passkeys: boolean
}

// ---- two-factor login and passkeys (docs/design/two-factor.md section 6) ------------------------------

export type {
  AdminUserJson,
  FactorAddedResponse,
  InviteAcceptResponse,
  LoginCompleteResponse,
  LoginResponse,
  MeTwoFactorJson,
  MfaRequiredResponse,
  PasskeyAddedResponse,
  PasskeyAddRequest,
  PasskeyAssertionRequest,
  PasskeyCreationOptionsResponse,
  PasskeyJson,
  PasskeyRequestOptionsResponse,
  ReauthRequest,
  ReauthResponse,
  RecoveryCodeRequest,
  RecoveryCodesResponse,
  RecoveryLoginResponse,
  SecondFactorMethod,
  TotpCodeRequest,
  TotpSetupResponse,
  TotpState,
  TwoFactorChangeResponse,
  TwoFactorPolicy,
  TwoFactorPolicyJson,
  TwoFactorStatusJson,
} from '@spoor/shared'

// ---- invites and users (api.md §2) -------------------------------------------------------------------

export type InviteStatus = (typeof INVITE_STATUSES)[number]
export interface InviteGrant {
  project: { slug: string; name: string }
  role: ProjectRole
}
export interface InvitePreview {
  email: string | null
  is_admin: boolean
  shared_editor: boolean
  reset: boolean
  grants: InviteGrant[]
  expires_at: string
}
export type InviteAcceptBody = InviteAcceptRequest
export interface InviteJson {
  id: string
  email: string | null
  is_admin: boolean
  shared_editor: boolean
  reset: boolean
  reset_user_id: string | null
  grants: InviteGrant[]
  status: InviteStatus
  created_by: string | null
  created_at: string
  expires_at: string
  used_at: string | null
  used_by: string | null
  revoked_at: string | null
}
export type InviteCreateBody = InviteCreateRequest
export interface InviteCreateResponse {
  invite: InviteJson
  /** `spi_…`, shown once. */
  token: string
  link: string
}
export interface InviteFilters extends PageParams {
  status?: InviteStatus
}
export interface UserFilters extends PageParams {
  q?: string
}
export type UserPatchBody = UserPatchRequest

// ---- device flow, browser side (api.md §3) -----------------------------------------------------------

export type DeviceLookup = DeviceLookupResponse

// ---- projects (api.md §4) ----------------------------------------------------------------------------

export type DashboardJson = DashboardResponse
export interface ContextParams {
  budget?: number
  query?: string
  file?: string[]
  include_shared?: boolean
}
export interface ContextPreview {
  text: string
  budget: number
  est_tokens: number
  items: string[]
  dropped: number
}
export interface TokenListParams {
  include_revoked?: boolean
}

// ---- items (api.md §5) -------------------------------------------------------------------------------

export type ItemJson = ItemSummary & {
  body: string
  extra: Record<string, unknown>
  created_by: { id: string | null; label: string }
  superseded_by: string | null
}
export type MemoryType = (typeof memoryTypes)[number]
export type Confidence = (typeof confidences)[number]
export type AdrStatus = (typeof adrStatuses)[number]
export type RelationKind = (typeof relationKinds)[number]
export type EdgeKind = RelationKind | 'supersedes' | 'drafted_from' | 'wikilink'

export interface ItemListFilters extends PageParams {
  type?: MemoryType[]
  status?: string[]
  /** Default on the server: `active,stale`. */
  lifecycle?: ('active' | 'stale' | 'archived' | 'all')[]
  tag?: string[]
  pinned?: boolean
  anchor?: string
  q_title?: string
  sort?: 'updated' | 'created' | 'verified' | 'number'
  dir?: 'asc' | 'desc'
}
export interface ItemWarning {
  code: 'near_duplicate' | 'embedding_pending' | 'mirrored_item' | string
  handle?: string
  cos?: number
  title?: string
  source_path?: string
  [key: string]: unknown
}
export interface ItemCreateBody {
  title: string
  body?: string
  tags?: string[]
  anchors?: string[]
  pinned?: boolean
  slug?: string
  extra?: Record<string, unknown>
  relations?: { kind: RelationKind; to: string }[]
  supersedes?: string
  type?: MemoryType
  confidence?: Confidence
  allow_duplicate?: boolean
  status?: AdrStatus
  adr_number?: number
  decided_on?: string
}
export interface ItemPatchBody {
  /** The revision the user last saw (required; never last-write-wins). */
  revision: number
  title?: string
  body?: string
  type?: MemoryType
  confidence?: Confidence
  status?: string
  tags?: string[]
  anchors?: string[]
  extra?: Record<string, unknown>
  decided_on?: string | null
}
export interface ItemWriteResponse {
  item: ItemJson
  warnings: ItemWarning[]
}
export type ItemAction = 'pin' | 'unpin' | 'verify' | 'archive'
export interface RestoreBody {
  note?: string
  promote_to_fact?: boolean
  revision?: number
}
export interface SupersedeBody {
  new?: {
    title: string
    body?: string
    type?: MemoryType
    confidence?: Confidence
    anchors?: string[]
    tags?: string[]
  }
  new_id?: string
  revision?: number
  reason?: string
}
export interface SupersedeResponse {
  new: ItemJson
  old: ItemJson
  warnings?: ItemWarning[]
}
/** `details` of 409 `revision_conflict`. */
export interface RevisionConflictDetails {
  current_revision: number
  current: ItemJson
}

export interface RevisionSummary {
  revision: number
  title: string
  status: string
  change: 'create' | 'update' | 'status' | 'supersede' | 'import' | 'push' | string
  actor: ActorJson
  created_at: string
}
export interface RevisionSnapshot extends RevisionSummary {
  body: string
  frontmatter: Record<string, unknown>
}

export interface EdgeJson {
  id: string
  kind: EdgeKind
  editable: boolean
  /** `null` for a dangling wikilink (see `dst_ref`). */
  other: ItemSummary | null
  dst_ref?: string
  /** A relation into a linked project the viewer cannot read: no slug, no title, no ref (0.11). */
  no_access?: true
  /** A backlink written by another project (0.11): a provider admin may remove it. */
  foreign?: true
}
export interface EdgesResponse {
  outgoing: EdgeJson[]
  incoming: EdgeJson[]
}

// ---- search (api.md §6) ------------------------------------------------------------------------------

export interface SearchParams {
  q: string
  space?: Space
  type?: MemoryType
  tag?: string[]
  limit?: number
  include_shared?: boolean
  include_inactive?: boolean
  /** `own`: this project and shared only; a linked slug: only that provider (0.11). */
  project?: string
}
export interface SearchHit {
  item: ItemSummary
  score: number
  snippet: string
}
export interface SearchResponse {
  items: SearchHit[]
  notes: string[]
}

// ---- review queue (api.md §8) ------------------------------------------------------------------------

export type StaleRow = StaleReviewRow
export type ArchivedRow = ItemSummary
export type ExpiringRow = ExpiringReviewRow
export type ConflictRow = ConflictReviewRow
export type DuplicateRow = DuplicateReviewRow
export type DuplicateDismissResult = DuplicateDismissResponse
export type PushConflictRow = PushConflictReviewRow
export interface ReviewRowOf {
  stale: StaleRow
  archived: ArchivedRow
  expiring: ExpiringRow
  conflicts: ConflictRow
  duplicates: DuplicateRow
  push_conflicts: PushConflictRow
}
export type ReviewRow = ReviewRowOf[ReviewSection]
export type ReviewBulkBody = ReviewBulkRequest
export type ReviewBulkResult = ReviewBulkResponse

// ---- export / import (api.md §9) ---------------------------------------------------------------------

export interface ImportResult {
  project: { slug: string }
  counts: { items: number; revisions: number; edges: number; audit: number }
  remapped: boolean
  appended_revisions: string[]
  dangling_edges: { from: string; dst_ref: string }[]
  notes: string[]
}

// ---- audit and jobs (api.md §10) ---------------------------------------------------------------------

export interface AuditFilters extends PageParams {
  /** Repeatable; a value ending in `.` is a prefix (`item.`). */
  action?: string[]
  /** Project audit only. */
  item?: string
  actor?: string
  via?: ActorJson['via']
  since?: string
  until?: string
}
/** `GET /projects/:slug/requests` (api.md §10.3): the agent request log, admins only. */
export interface RequestFilters extends PageParams {
  kind?: RequestKind
  surface?: RequestSurface
  /** Exact tool name or `METHOD /path`. */
  operation?: string
  /** Actor, token name or agent substring. */
  actor?: string
  since?: string
  until?: string
}

export interface JobRunJson {
  id: number
  name: string
  project_id: string | null
  started_at: string
  finished_at: string | null
  status: string
  stats: Record<string, unknown>
  error: string | null
}
export interface ProjectJobsJson {
  embedding: {
    model: string
    target: string | null
    remaining: number
    /** 0.10: re-embed progress in chunks (absent from older servers). */
    target_pending?: number
    target_total?: number
    /** 0.10: target chunks on hold after repeated failures. */
    parked?: number
    /** The assignable tags (0.10); provider names on older servers. */
    providers_enabled: string[]
  }
  runs: JobRunJson[]
}
/** `GET /api/v1/status` (IA, api.md §10.4). */
export interface InstanceStatusJson {
  instance: {
    version: string
    public_url: string
    started_at: string
    uptime_s: number
    node: string
    platform: string
    hostname: string
    jobs_enabled: boolean
  }
  embedding: {
    default: {
      name: string
      model: string
      variant: string
      dims: number
      tag: string
      max_input_tokens: number
    }
    /** 0.10: one entry per provider (before 0.10 one per model: that list is now `models`). */
    providers: StatusEmbeddingProviderJson[]
    /** 0.10: every enabled model with its health. */
    models?: StatusEmbeddingModelJson[]
    /** 0.10: the instance default model cannot embed (section 6.5). */
    default_unusable?: boolean
    /** 0.10: projects whose settings name a model this instance does not enable (they keep it; section 10.3). */
    projects_on_disabled_model?: { slug: string; name: string; model: string }[]
    /** 0.10: one entry per Ollama provider. */
    ollama?: StatusOllamaJson[]
    /** 0.10: a pull is queued or running; the pull bars poll `GET /embedding/pulls?open=true`. */
    pull_active?: boolean
    local_threads: number
    /** `parked` from 0.10 on. */
    chunks: { model: string; dims: number; chunks: number; pending: number; parked?: number }[]
    projects_by_model: { model: string; projects: number; reembedding: number }[]
  }
  records: {
    projects: number
    users: number
    users_active: number
    memberships: number
    tokens_active: number
    web_sessions: number
    items: Record<string, Record<string, number>>
    items_total: number
    revisions: number
    edges: number
    chunks: number
    chunks_pending: number
    audit_rows: number
    request_log_rows: number
    job_runs: number
  }
  database: {
    version: string | null
    name: string | null
    size_bytes: number
    connections: number | null
    extensions: { name: string; version: string }[]
    tables: { name: string; bytes: number; rows_estimate: number }[]
    pool: { max: number; total: number | null; idle: number | null; waiting: number | null }
  }
  runtime: {
    rss_bytes: number
    heap_used_bytes: number
    heap_total_bytes: number
    external_bytes: number
    load_avg: number[]
    cpus: number
    system_memory_bytes: number
    system_free_bytes: number
    mcp_sessions: number
  }
  /** The newest release from the server's update check; null while the check is off or has no answer. */
  update: UpdateInfoJson | null
  /** Scheduled backups at a glance (api.md §10.4); null when the backup module is absent or failed. */
  backups?: {
    enabled: boolean
    available: boolean
    reason: string | null
    last_good_at: string | null
    next_due_at: string | null
    overdue: boolean
  } | null
}
/** `GET /status` `embedding.providers[]` (0.10). */
export interface StatusEmbeddingProviderJson {
  id: string
  kind: ProviderKind
  enabled: boolean
  state: ProviderState
  status: ProviderStatusJson | null
}
/** `GET /status` `embedding.models[]` (0.10). */
export interface StatusEmbeddingModelJson {
  tag: string
  label: string
  provider: string
  kind: ProviderKind
  state: ModelState
  health: EmbeddingHealthJson | null
  /** The 0.9.1 per-provider fields, kept on each model. */
  model?: string
  dims?: number
  remote?: boolean
}
/** `GET /status` `embedding.ollama[]` (0.10): the Ollama card of the Status page (section 11.2). */
export interface StatusOllamaJson {
  provider: string
  /** null before the first probe. */
  reachable: boolean | null
  version: string | null
  checked_at: string | null
  error: string | null
  /** Enabled models (present or missing) and the extra ones the server has. */
  models: { name: string; enabled: boolean; present: boolean }[]
  loaded: { name: string; size_vram: number; expires_at: string | null }[]
  pulls: PullJson[]
}

// ---- update check and one-click update (api.md §10.4, shared/src/api/update.ts) -------------------------
export type {
  UpdateInfoJson,
  UpdatePhase,
  UpdateRunJson,
  UpdateRunResponse,
  UpdaterStatusJson,
  UpdateStartedResponse,
} from '@spoor/shared'

/**
 * `GET /api/v1/status/update` as the SPA reads it: `updater` and `run` are missing in the answer of a server
 * older than 0.9 (a browser tab can outlive the server it was loaded from).
 */
export interface UpdateStatusJson {
  update: UpdateInfoJson | null
  updater?: UpdaterStatusJson
  run?: UpdateRunJson | null
}

/** `GET /healthz` as the update dialog reads it; the server answers it with 200 or 503, both with this body. */
export interface HealthJson {
  /** `ok`, `starting` (startup or a migration still running) or `unhealthy`. */
  status: string
  version: string | null
  /** `checks.schema == 'newer'`: the database was migrated by a newer Spoor than the server now running. */
  schemaNewer: boolean
}
export interface InstanceJobsJson {
  scheduler: { enabled: boolean }
  jobs: {
    name: string
    every_s: number | null
    last_run_at: string | null
    last_status: string | null
    last_error: string | null
    locked_until: string | null
    locked_by: string | null
    running_here: boolean
  }[]
  recent: JobRunJson[]
}
export interface RunJobResult {
  name: string
  started: boolean
  reason?: 'disabled' | 'running' | 'stopped'
}

// ---- backups, restore, export tasks (api.md §13, shared/src/api/backups.ts) --------------------------

export type {
  BackupItemJson,
  BackupKind,
  BackupListResponse,
  BackupProjectJson,
  BackupProjectsResponse,
  BackupSettings,
  BackupSettingsResponse,
  BackupStartedResponse,
  BackupStatusJson,
  BackupTier,
  BackupTierEvery,
  BackupVerifyResponse,
  ExportTaskJson,
  ExportTaskListResponse,
  ExportTaskResponse,
  ProjectRestoreMode,
  ProjectRestoreRequest,
  ProjectRestoreResponse,
  RestoredFromJson,
  RestorePrepareResponse,
  RestoreStartedResponse,
  RestoreStatusJson,
  RestoreWarningJson,
} from '@spoor/shared'
export {
  BACKUP_TIER_EVERY,
  BACKUP_TIER_KEEP_MAX,
  BACKUP_TIERS_MAX,
  DEFAULT_BACKUP_TIERS,
  EXPORT_TASK_POLL_MS,
  isOpenExportTask,
} from '@spoor/shared'

// ---- embedding providers and models (0.10, IA; embedding-providers.md section 10, shared/src/api/embedding.ts) --

export type {
  CatalogModel,
  ConfigFieldJson,
  EmbeddingConfigResponse,
  EmbeddingFailureJson,
  EmbeddingFailuresResponse,
  EmbeddingModelOptions,
  EmbeddingRetryResponse,
  EmbedErrorLevel,
  EnabledModelJson,
  EnabledModelsResponse,
  ModelCreateRequest,
  ModelJson,
  ModelOrigin,
  ModelState,
  OllamaProviderJson,
  ProjectEmbeddingErrorJson,
  ProviderConfig,
  ProviderConfigField,
  ProviderCreateRequest,
  ProviderDefaultModelResponse,
  ProviderHostClass,
  ProviderJson,
  ProviderKind,
  ProviderPatchRequest,
  ProviderState,
  ProviderStatusJson,
  ProviderTestRequest,
  ProviderTestResponse,
  PullJson,
  PullReason,
  PullStatus,
  PullsResponse,
  SecretJson,
  SecretsRekeyResponse,
} from '@spoor/shared'
/** The model health of `ModelJson.health` (named apart from `HealthJson`, the `/healthz` answer). */
export type { EmbeddingHealthJson }

/** `PATCH /embedding/models/:id`: only the label and enabled change. */
export interface ModelPatchBody {
  label?: string
  enabled?: boolean
}
/** `PUT /embedding/providers/:id/default-model`; `dry_run` lists the projects that would re-embed. */
export interface ProviderDefaultModelBody {
  model: string
  dry_run?: boolean
}
/** `POST /embedding/retry`: at least one filter. */
export interface EmbeddingRetryBody {
  model?: string
  project?: string
  chunk_ids?: string[]
}
/** `GET /embedding/failures` filters. */
export interface EmbeddingFailureFilters {
  model?: string
  project?: string
  parked?: boolean
  cursor?: string
  limit?: number
}
/** `GET /embedding/pulls` filters; `open` lists the queued and running ones. */
export interface EmbeddingPullFilters {
  provider?: string
  status?: PullStatus
  open?: boolean
}

// ---- the AI judge (0.11, project-links.md section 11) ----------------------------------------------------------
export type {
  JudgeConfigResponse,
  JudgeDestinationJson,
  JudgeKind,
  JudgeProviderJson,
  JudgeProviderPutRequest,
  JudgeSettings,
  JudgeStatusResponse,
  JudgeTestRequest,
  JudgeTestResponse,
  JudgeUsageDayJson,
  JudgeUsageProjectJson,
  JudgeVerdict,
} from '@spoor/shared'
export { JUDGE_KIND_NEEDS_SECRET, JUDGE_KIND_NEEDS_URL, JUDGE_KINDS } from '@spoor/shared'
