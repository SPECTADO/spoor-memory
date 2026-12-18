/**
 * One typed function per `/api/v1` endpoint the SPA calls (docs/design/api.md). No caching here: the
 * TanStack Query hooks in hooks.ts wrap these. Path segments always go through `seg()`.
 */
import { API_PREFIX, api, apiUrl, type QueryParams, seg } from './client'
import type {
  AdminUserJson,
  AuditFilters,
  AuditRowJson,
  BackupItemJson,
  BackupListResponse,
  BackupProjectsResponse,
  BackupSettings,
  BackupSettingsResponse,
  BackupStartedResponse,
  BackupVerifyResponse,
  ContextParams,
  ContextPreview,
  DashboardJson,
  DeviceApproveResponse,
  DeviceLookup,
  DuplicateDismissResult,
  EdgeJson,
  EdgesResponse,
  EmbeddingConfigResponse,
  EmbeddingFailureFilters,
  EmbeddingFailuresResponse,
  EmbeddingPullFilters,
  EmbeddingRetryBody,
  EmbeddingRetryResponse,
  EnabledModelsResponse,
  ExportTaskListResponse,
  ExportTaskResponse,
  FactorAddedResponse,
  GraphParams,
  GraphResponse,
  HealthJson,
  ImportResult,
  InstanceJobsJson,
  InstanceJson,
  InstanceStatusJson,
  InviteAcceptBody,
  InviteAcceptResponse,
  InviteCreateBody,
  InviteCreateResponse,
  InviteFilters,
  InviteJson,
  InvitePreview,
  ItemAction,
  ItemCreateBody,
  ItemJson,
  ItemListFilters,
  ItemPatchBody,
  ItemSummary,
  ItemsOf,
  ItemWriteResponse,
  JudgeConfigResponse,
  JudgeProviderJson,
  JudgeProviderPutRequest,
  JudgeSettings,
  JudgeStatusResponse,
  JudgeTestRequest,
  JudgeTestResponse,
  LinkedProjectsResponse,
  LinkJson,
  LinkRequestResponse,
  LinkSuggestionAcceptResponse,
  LinkSuggestionJson,
  LinkSuggestionKind,
  LinkSuggestionState,
  LinkSuggestionsResponse,
  LinksResponse,
  LinkTokensResponse,
  LinkWriteMode,
  LiveAllResponse,
  LiveEventsResponse,
  LiveResponse,
  LoginBody,
  LoginCompleteResponse,
  LoginResponse,
  MemberJson,
  MeResponse,
  ModelCreateRequest,
  ModelJson,
  ModelPatchBody,
  Page,
  PageParams,
  PasskeyAddedResponse,
  PasskeyAddRequest,
  PasskeyAssertionRequest,
  PasskeyCreationOptionsResponse,
  PasskeyRequestOptionsResponse,
  PasswordChangeBody,
  ProjectCreateRequest,
  ProjectJobsJson,
  ProjectJson,
  ProjectListItem,
  ProjectPatchRequest,
  ProjectRestoreRequest,
  ProjectRestoreResponse,
  ProjectRole,
  ProposalAcceptResponse,
  ProposalJson,
  ProposalStatus,
  ProposalsResponse,
  ProviderCreateRequest,
  ProviderDefaultModelBody,
  ProviderDefaultModelResponse,
  ProviderJson,
  ProviderPatchRequest,
  ProviderTestRequest,
  ProviderTestResponse,
  PullJson,
  PullsResponse,
  ReauthRequest,
  ReauthResponse,
  RecoveryCodesResponse,
  RecoveryLoginResponse,
  RelatedResponse,
  RelationKind,
  RequestFilters,
  RequestRowJson,
  RequestStatsJson,
  RestoreBody,
  RestorePrepareResponse,
  RestoreStartedResponse,
  RestoreStatusJson,
  ReviewBulkBody,
  ReviewBulkResult,
  ReviewCounts,
  ReviewRowOf,
  ReviewSection,
  RevisionSnapshot,
  RevisionSummary,
  RunJobResult,
  SearchParams,
  SearchResponse,
  SecretsRekeyResponse,
  SkillsResponse,
  Space,
  SupersedeBody,
  SupersedeResponse,
  TokenCreateRequest,
  TokenCreateResponse,
  TokenJson,
  TotpSetupResponse,
  TwoFactorChangeResponse,
  TwoFactorPolicyJson,
  TwoFactorStatusJson,
  UndraftedDecisionsResponse,
  UpdateRunResponse,
  UpdateStartedResponse,
  UpdateStatusJson,
  UsageJson,
  UsageRange,
  UserFilters,
  UserJson,
  UserPatchBody,
} from './types'

type Sig = { signal?: AbortSignal }
const P = (slug: string) => `/projects/${seg(slug)}`
const I = (slug: string, ref: string) => `${P(slug)}/items/${seg(ref)}`

// ---- 1. auth, me, instance ---------------------------------------------------------------------------

export const login = (body: LoginBody) => api<LoginResponse>('/auth/login', { body })
export const logout = () => api<void>('/auth/logout', { method: 'POST' })
export const getMe = (o: Sig = {}) => api<MeResponse>('/me', o)
export const patchMe = (body: { name: string }) => api<{ user: UserJson }>('/me', { method: 'PATCH', body })
export const changePassword = (body: PasswordChangeBody) => api<void>('/me/password', { body })
export const getInstance = (o: Sig = {}) => api<InstanceJson>('/instance', o)

// ---- 1.1 two-factor login and passkeys (two-factor.md section 6) ---------------------------------------

/** Second step after `login` answered `mfa_required`; the challenge cookie travels by itself. */
export const loginTotp = (code: string) => api<LoginCompleteResponse>('/auth/login/totp', { body: { code } })
export const loginRecovery = (code: string) =>
  api<RecoveryLoginResponse>('/auth/login/recovery', { body: { code } })
export const loginPasskeyOptions = () =>
  api<PasskeyRequestOptionsResponse>('/auth/login/passkey/options', { method: 'POST' })
export const loginPasskey = (response: PasskeyAssertionRequest['response']) =>
  api<LoginCompleteResponse>('/auth/login/passkey', { body: { response } })
/** Login with a passkey alone. */
export const passkeySignInOptions = () =>
  api<PasskeyRequestOptionsResponse>('/auth/passkey/options', { method: 'POST' })
export const passkeySignIn = (response: PasskeyAssertionRequest['response']) =>
  api<LoginCompleteResponse>('/auth/passkey', { body: { response } })

export const getTwoFactor = (o: Sig = {}) => api<TwoFactorStatusJson>('/me/two-factor', o)
export const reauthPasskeyOptions = () =>
  api<PasskeyRequestOptionsResponse>('/me/two-factor/reauth/passkey/options', { method: 'POST' })
export const reauth = (body: ReauthRequest) => api<ReauthResponse>('/me/two-factor/reauth', { body })
export const totpSetup = () => api<TotpSetupResponse>('/me/two-factor/totp/setup', { method: 'POST' })
export const totpConfirm = (code: string) =>
  api<FactorAddedResponse>('/me/two-factor/totp/confirm', { body: { code } })
export const removeTotp = () => api<TwoFactorChangeResponse>('/me/two-factor/totp', { method: 'DELETE' })
export const passkeyAddOptions = () =>
  api<PasskeyCreationOptionsResponse>('/me/two-factor/passkeys/options', { method: 'POST' })
export const addPasskey = (body: PasskeyAddRequest) =>
  api<PasskeyAddedResponse>('/me/two-factor/passkeys', { body })
export const removePasskey = (id: string) =>
  api<TwoFactorChangeResponse>(`/me/two-factor/passkeys/${seg(id)}`, { method: 'DELETE' })
export const newRecoveryCodes = () =>
  api<RecoveryCodesResponse>('/me/two-factor/recovery-codes', { method: 'POST' })

// ---- 2.1 invites -------------------------------------------------------------------------------------

/** A read, but POST: the token goes in the body, never in a URL. */
export const previewInvite = (token: string, o: Sig = {}) =>
  api<InvitePreview>('/invites/preview', { body: { token }, ...o })
export const acceptInvite = (body: InviteAcceptBody) => api<InviteAcceptResponse>('/invites/accept', { body })
export const listInvites = (f: InviteFilters = {}, o: Sig = {}) =>
  api<Page<InviteJson>>('/invites', { query: { ...f }, ...o })
export const createInvite = (body: InviteCreateBody) => api<InviteCreateResponse>('/invites', { body })
export const revokeInvite = (id: string) => api<void>(`/invites/${seg(id)}`, { method: 'DELETE' })

// ---- 2.2 users (instance admin) ----------------------------------------------------------------------

export const listUsers = (f: UserFilters = {}, o: Sig = {}) =>
  api<Page<AdminUserJson>>('/users', { query: { ...f }, ...o })
export const getUser = (id: string, o: Sig = {}) => api<AdminUserJson>(`/users/${seg(id)}`, o)
export const patchUser = (id: string, body: UserPatchBody) =>
  api<AdminUserJson>(`/users/${seg(id)}`, { method: 'PATCH', body })
export const deleteUser = (id: string, confirmEmail: string) =>
  api<void>(`/users/${seg(id)}`, { method: 'DELETE', query: { confirm: confirmEmail } })

/** An instance admin removes all 2FA of another user (needs a recent re-authentication of the admin). */
export const removeUserTwoFactor = (id: string) =>
  api<AdminUserJson>(`/users/${seg(id)}/two-factor`, { method: 'DELETE' })
export const getTwoFactorPolicy = (o: Sig = {}) => api<TwoFactorPolicyJson>('/two-factor/policy', o)
export const putTwoFactorPolicy = (body: TwoFactorPolicyJson) =>
  api<TwoFactorPolicyJson>('/two-factor/policy', { method: 'PUT', body })

// ---- 3. device flow (browser side) -------------------------------------------------------------------

export const deviceLookup = (code: string, o: Sig = {}) =>
  api<DeviceLookup>('/device/lookup', { query: { code }, ...o })
export const deviceApprove = (code: string, readOnly: boolean) =>
  api<DeviceApproveResponse>('/device/approve', { body: { code, read_only: readOnly } })
export const deviceDeny = (code: string) => api<{ status: 'denied' }>('/device/deny', { body: { code } })

// ---- 4.1 projects ------------------------------------------------------------------------------------

export const listProjects = (o: Sig = {}) => api<ItemsOf<ProjectListItem>>('/projects', o)
export const getProject = (slug: string, o: Sig = {}) => api<ProjectJson>(P(slug), o)
export const createProject = (body: ProjectCreateRequest) => api<ProjectJson>('/projects', { body })
export const patchProject = (slug: string, body: ProjectPatchRequest) =>
  api<ProjectJson>(P(slug), { method: 'PATCH', body })
export const deleteProject = (slug: string) =>
  api<void>(P(slug), { method: 'DELETE', query: { confirm: slug } })
export const getDashboard = (slug: string, o: Sig = {}) => api<DashboardJson>(`${P(slug)}/dashboard`, o)
/** The live agent sessions of a project (api.md §7.4); never on `_shared`. */
export const getLive = (slug: string, o: Sig = {}) => api<LiveResponse>(`${P(slug)}/live`, o)
/** 0.11: the timeline of one live session; `after` is the last event id held (incremental polling). */
export const getLiveEvents = (slug: string, sessionId: string, o: Sig & { after?: number | null } = {}) =>
  api<LiveEventsResponse>(`${P(slug)}/live/${seg(sessionId)}/events`, {
    ...(o.signal ? { signal: o.signal } : {}),
    ...(o.after != null ? { query: { after: o.after } } : {}),
  })
/** The live agent sessions of every project the user may read them in, by slug; only projects with one. */
export const getLiveAll = (o: Sig = {}) => api<LiveAllResponse>('/live', o)
/** The skills a project sees: its own and the shared ones, with what makes each active there (ADR-0044). */
export const getSkills = (slug: string, o: Sig = {}) => api<SkillsResponse>(`${P(slug)}/skills`, o)
/** Digest preview (cookie twin of the hook endpoint), always as JSON. */
export const getContextPreview = (slug: string, params: ContextParams = {}, o: Sig = {}) =>
  api<ContextPreview>(`${P(slug)}/context`, { query: { ...params, format: 'json' } as QueryParams, ...o })

// ---- 4.2 memberships ---------------------------------------------------------------------------------

export const listMembers = (slug: string, o: Sig = {}) => api<ItemsOf<MemberJson>>(`${P(slug)}/members`, o)
export const addMember = (
  slug: string,
  body: { email: string; role: ProjectRole; library_editor?: boolean },
) => api<MemberJson>(`${P(slug)}/members`, { body })
export const setMember = (
  slug: string,
  userId: string,
  patch: { role?: ProjectRole; library_editor?: boolean },
) => api<MemberJson>(`${P(slug)}/members/${seg(userId)}`, { method: 'PUT', body: patch })
export const removeMember = (slug: string, userId: string) =>
  api<void>(`${P(slug)}/members/${seg(userId)}`, { method: 'DELETE' })

// ---- 4.5 project links (0.11) ------------------------------------------------------------------------

export const listLinks = (slug: string, o: Sig = {}) => api<LinksResponse>(`${P(slug)}/links`, o)
/** Any member: the active links this project consumes, with whether the viewer may read each provider. */
export const listLinked = (slug: string, o: Sig = {}) => api<LinkedProjectsResponse>(`${P(slug)}/linked`, o)
export const requestLink = (slug: string, body: { provider: string; embedding_egress_ack: boolean }) =>
  api<LinkRequestResponse>(`${P(slug)}/links`, { body })
export const approveLink = (slug: string, id: string) =>
  api<LinkJson>(`${P(slug)}/links/${seg(id)}/approve`, { method: 'POST' })
export const rejectLink = (slug: string, id: string) =>
  api<LinkJson>(`${P(slug)}/links/${seg(id)}/reject`, { method: 'POST' })
export const setLinkWriteMode = (slug: string, id: string, write_mode: LinkWriteMode) =>
  api<LinkJson>(`${P(slug)}/links/${seg(id)}`, { method: 'PATCH', body: { write_mode } })
export const revokeLink = (slug: string, id: string) =>
  api<void>(`${P(slug)}/links/${seg(id)}`, { method: 'DELETE' })
export const listLinkTokens = (slug: string, id: string, o: Sig = {}) =>
  api<LinkTokensResponse>(`${P(slug)}/links/${seg(id)}/tokens`, o)
export const approveLinkToken = (slug: string, id: string, tokenId: string) =>
  api<LinkTokensResponse>(`${P(slug)}/links/${seg(id)}/tokens/${seg(tokenId)}`, { method: 'PUT' })
export const removeLinkToken = (slug: string, id: string, tokenId: string) =>
  api<void>(`${P(slug)}/links/${seg(id)}/tokens/${seg(tokenId)}`, { method: 'DELETE' })

// ---- 4.3 tokens --------------------------------------------------------------------------------------

export const listTokens = (slug: string, includeRevoked = false, o: Sig = {}) =>
  api<ItemsOf<TokenJson>>(`${P(slug)}/tokens`, {
    query: { include: includeRevoked ? 'revoked' : undefined },
    ...o,
  })
export const createToken = (slug: string, body: TokenCreateRequest) =>
  api<TokenCreateResponse>(`${P(slug)}/tokens`, { body })
export const revokeToken = (slug: string, id: string) =>
  api<void>(`${P(slug)}/tokens/${seg(id)}`, { method: 'DELETE' })

// ---- 5.1 / 5.2 items ---------------------------------------------------------------------------------

export function itemListQuery(f: ItemListFilters): QueryParams {
  return {
    type: f.type?.join(','),
    status: f.status?.join(','),
    lifecycle: f.lifecycle?.join(','),
    tag: f.tag,
    pinned: f.pinned ? 'true' : undefined,
    anchor: f.anchor,
    q_title: f.q_title,
    sort: f.sort,
    dir: f.dir,
    cursor: f.cursor,
    limit: f.limit,
  }
}
export const listItems = (slug: string, space: Space, f: ItemListFilters = {}, o: Sig = {}) =>
  api<Page<ItemSummary>>(`${P(slug)}/spaces/${seg(space)}/items`, { query: itemListQuery(f), ...o })
export const createItem = (slug: string, space: Space, body: ItemCreateBody) =>
  api<ItemWriteResponse>(`${P(slug)}/spaces/${seg(space)}/items`, { body })
export const getItem = (slug: string, ref: string, o: Sig = {}) => api<ItemJson>(I(slug, ref), o)
export const patchItem = (slug: string, ref: string, body: ItemPatchBody) =>
  api<ItemWriteResponse>(I(slug, ref), { method: 'PATCH', body })
/** Hard delete; `handle` must be the item's handle (the server checks `confirm`). */
export const deleteItem = (slug: string, handle: string) =>
  api<void>(I(slug, handle), { method: 'DELETE', query: { confirm: handle } })

// ---- 5.3 operational actions -------------------------------------------------------------------------

export const itemAction = (slug: string, ref: string, action: ItemAction, note?: string) =>
  api<{ item: ItemJson }>(`${I(slug, ref)}/${action}`, note ? { body: { note } } : { method: 'POST' })
export const restoreItem = (slug: string, ref: string, body: RestoreBody = {}) =>
  api<{ item: ItemJson }>(`${I(slug, ref)}/restore`, Object.keys(body).length ? { body } : { method: 'POST' })
export const supersedeItem = (slug: string, ref: string, body: SupersedeBody) =>
  api<SupersedeResponse>(`${I(slug, ref)}/supersede`, { body })

// ---- 5.4 revisions -----------------------------------------------------------------------------------

export const listRevisions = (slug: string, ref: string, p: PageParams = {}, o: Sig = {}) =>
  api<Page<RevisionSummary>>(`${I(slug, ref)}/revisions`, { query: { ...p }, ...o })
export const getRevision = (slug: string, ref: string, n: number, o: Sig = {}) =>
  api<RevisionSnapshot>(`${I(slug, ref)}/revisions/${seg(n)}`, o)

// ---- 5.5 edges, resolve ------------------------------------------------------------------------------

export const getEdges = (slug: string, ref: string, o: Sig = {}) =>
  api<EdgesResponse>(`${I(slug, ref)}/edges`, o)
export const addEdge = (slug: string, ref: string, body: { kind: RelationKind; to: string }) =>
  api<{ edge: EdgeJson }>(`${I(slug, ref)}/edges`, { body })
export const removeEdge = (slug: string, edgeId: string) =>
  api<void>(`${P(slug)}/edges/${seg(edgeId)}`, { method: 'DELETE' })
export const resolveRef = (slug: string, ref: string, o: Sig = {}, from?: string) =>
  api<{ item: ItemSummary }>(`${P(slug)}/resolve`, { query: from ? { ref, from } : { ref }, ...o })

/** Lists go out comma-separated (`?kinds=refines,supports`); omitted keys take the server defaults. */
const graphQueryParams = (p: GraphParams): QueryParams => ({
  spaces: p.spaces?.join(','),
  kinds: p.kinds?.join(','),
  lifecycle: p.lifecycle?.join(','),
  include_superseded: p.include_superseded === undefined ? undefined : String(p.include_superseded),
  unlinked: p.unlinked === undefined ? undefined : String(p.unlinked),
  focus: p.focus,
  depth: p.focus && p.depth ? p.depth : undefined,
})
export const getGraph = (slug: string, p: GraphParams = {}, o: Sig = {}) =>
  api<GraphResponse>(`${P(slug)}/graph`, { query: graphQueryParams(p), ...o })
export const getRelated = (slug: string, ref: string, limit?: number, o: Sig = {}) =>
  api<RelatedResponse>(`${I(slug, ref)}/related`, { query: { limit }, ...o })

// ---- 6. search ---------------------------------------------------------------------------------------

export const search = (slug: string, p: SearchParams, o: Sig = {}) =>
  api<SearchResponse>(`${P(slug)}/search`, { query: { ...p }, ...o })

// ---- 8. review queue ---------------------------------------------------------------------------------

export const getReviewCounts = (slug: string, o: Sig = {}) => api<ReviewCounts>(`${P(slug)}/review`, o)
export const listReviewSection = <S extends ReviewSection>(
  slug: string,
  section: S,
  p: PageParams = {},
  o: Sig = {},
) => api<Page<ReviewRowOf[S]>>(`${P(slug)}/review/${seg(section)}`, { query: { ...p }, ...o })
export const reviewBulk = (slug: string, body: ReviewBulkBody) =>
  api<ReviewBulkResult>(`${P(slug)}/review/bulk`, { body })
/** "Not a duplicate" on a possible duplicate (editors). */
export const dismissDuplicate = (slug: string, pairId: string) =>
  api<DuplicateDismissResult>(`${P(slug)}/review/duplicates/${seg(pairId)}/dismiss`, { method: 'POST' })
/** Decision memories without an ADR yet (cookie twin of the Stop hook's bearer list), every member's. */
export const listUndraftedDecisions = (slug: string, o: Sig = {}) =>
  api<UndraftedDecisionsResponse>(`${P(slug)}/decisions/undrafted`, o)

// ---- 8c. link suggestions across linked projects (0.11) -----------------------------------------------

export const listLinkSuggestions = (slug: string, state: LinkSuggestionState = 'open', o: Sig = {}) =>
  api<LinkSuggestionsResponse>(`${P(slug)}/link-suggestions`, { query: { state }, ...o })
/** An editor of the source project: the edge goes from the consumer's item to the provider's. */
export const acceptLinkSuggestion = (slug: string, id: string, kind: LinkSuggestionKind) =>
  api<LinkSuggestionAcceptResponse>(`${P(slug)}/link-suggestions/${seg(id)}/accept`, { body: { kind } })
export const dismissLinkSuggestion = (slug: string, id: string) =>
  api<{ suggestion: LinkSuggestionJson }>(`${P(slug)}/link-suggestions/${seg(id)}/dismiss`, {
    method: 'POST',
  })

// ---- 8b. proposals from linked projects (0.11) -------------------------------------------------------

export const listProposals = (slug: string, status?: ProposalStatus, o: Sig = {}) =>
  api<ProposalsResponse>(`${P(slug)}/proposals`, { query: status ? { status } : undefined, ...o })
export const getProposal = (slug: string, n: number, o: Sig = {}) =>
  api<ProposalJson>(`${P(slug)}/proposals/${n}`, o)
/** Editors of the target: replay the proposal as an item. `allow_duplicate` saves it although a near-copy exists. */
export const acceptProposal = (slug: string, n: number, allow_duplicate = false) =>
  api<ProposalAcceptResponse>(`${P(slug)}/proposals/${n}/accept`, { body: { allow_duplicate } })
export const rejectProposal = (slug: string, n: number) =>
  api<ProposalJson>(`${P(slug)}/proposals/${n}/reject`, { method: 'POST' })

// ---- 9. export / import ------------------------------------------------------------------------------

/** A plain link (the browser downloads the zip with the cookie); not fetched through `api()`. */
export const exportUrl = (slug: string, withHistory = true): string =>
  apiUrl(`${P(slug)}/export`, { history: withHistory ? undefined : '0' })
export function importIntoProject(slug: string, file: File, remapIds: boolean) {
  const form = new FormData()
  form.append('file', file)
  form.append('remap_ids', String(remapIds))
  return api<ImportResult>(`${P(slug)}/import`, { body: form })
}

// ---- 10. audit and jobs ------------------------------------------------------------------------------

export const listProjectAudit = (slug: string, f: AuditFilters = {}, o: Sig = {}) =>
  api<Page<AuditRowJson>>(`${P(slug)}/audit`, { query: { ...f }, ...o })
export const listInstanceAudit = (f: Omit<AuditFilters, 'item'> = {}, o: Sig = {}) =>
  api<Page<AuditRowJson>>('/audit', { query: { ...f }, ...o })
export const listProjectRequests = (slug: string, f: RequestFilters = {}, o: Sig = {}) =>
  api<Page<RequestRowJson>>(`${P(slug)}/requests`, { query: { ...f }, ...o })
export const getProjectRequestStats = (slug: string, o: Sig = {}) =>
  api<RequestStatsJson>(`${P(slug)}/requests/stats`, o)
export const getProjectJobs = (slug: string, o: Sig = {}) => api<ProjectJobsJson>(`${P(slug)}/jobs`, o)
export const getInstanceJobs = (o: Sig = {}) => api<InstanceJobsJson>('/jobs', o)
export const getInstanceStatus = (o: Sig = {}) => api<InstanceStatusJson>('/status', o)
export const getInstanceUsage = (range: UsageRange, o: Sig = {}) =>
  api<UsageJson>('/status/usage', { query: { range }, ...o })
export const getUpdateInfo = (o: Sig = {}) => api<UpdateStatusJson>('/status/update', o)
export const startUpdate = (version: string) =>
  api<UpdateStartedResponse>('/status/update/start', { body: { version } })
export const getUpdateRun = (o: Sig = {}) => api<UpdateRunResponse>('/status/update/run', o)

/**
 * `GET /healthz` (outside `/api/v1`, no session): null when nothing that looks like Spoor answered (a network
 * error, a proxy's 502). Never throws, apart from an abort.
 */
export async function getHealth(o: Sig = {}): Promise<HealthJson | null> {
  try {
    const res = await fetch('/healthz', { cache: 'no-store', credentials: 'same-origin', signal: o.signal })
    const body = (await res.json()) as { status?: unknown; version?: unknown; checks?: { schema?: unknown } }
    if (typeof body?.status !== 'string') return null
    return {
      status: body.status,
      version: typeof body.version === 'string' ? body.version : null,
      schemaNewer: body.checks?.schema === 'newer',
    }
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e
    return null
  }
}
export const runJob = (name: string) => api<RunJobResult>(`/jobs/${seg(name)}/run`, { method: 'POST' })

// ---- 13. backups, restore, export tasks (IA, cookie only) ---------------------------------------------

const B = (id: string) => `/backups/${seg(id)}`
export const getBackups = (o: Sig = {}) => api<BackupListResponse>('/backups', o)
export const putBackupSettings = (body: BackupSettings) =>
  api<BackupSettingsResponse>('/backups/settings', { method: 'PUT', body })
export const startBackup = () => api<BackupStartedResponse>('/backups', { method: 'POST' })
export const patchBackup = (id: string, body: { pinned: boolean }) =>
  api<BackupItemJson>(B(id), { method: 'PATCH', body })
export const deleteBackup = (id: string) => api<void>(B(id), { method: 'DELETE' })
export const verifyBackup = (id: string) => api<BackupVerifyResponse>(`${B(id)}/verify`, { method: 'POST' })
export const prepareRestore = (id: string) =>
  api<RestorePrepareResponse>(`${B(id)}/restore/prepare`, { method: 'POST' })
export const startRestore = (id: string, body: { token: string; password: string; phrase: string }) =>
  api<RestoreStartedResponse>(`${B(id)}/restore`, { body })
/** Answers during maintenance too (503 `maintenance` on every other route). */
export const getRestoreStatus = (o: Sig = {}) => api<RestoreStatusJson>('/backups/restore-status', o)
export const listBackupProjects = (id: string, o: Sig = {}) =>
  api<BackupProjectsResponse>(`${B(id)}/projects`, o)
export const restoreBackupProject = (id: string, projectId: string, body: ProjectRestoreRequest) =>
  api<ProjectRestoreResponse>(`${B(id)}/projects/${seg(projectId)}/restore`, { body })
export const createBackupProjectExport = (id: string, projectId: string) =>
  api<ExportTaskResponse>(`${B(id)}/projects/${seg(projectId)}/exports`, { body: { format: 'markdown' } })
export const createProjectExport = (slug: string) =>
  api<ExportTaskResponse>(`${P(slug)}/exports`, { body: { format: 'markdown' } })
export const listProjectExports = (slug: string, o: Sig = {}) =>
  api<ExportTaskListResponse>(`${P(slug)}/exports`, o)
export const getExportTask = (id: string, o: Sig = {}) => api<ExportTaskResponse>(`/exports/${seg(id)}`, o)
export const deleteExportTask = (id: string) => api<void>(`/exports/${seg(id)}`, { method: 'DELETE' })

/** Public install doc of a project (served by the server, not under /api). */
export const installDocUrl = (slug: string) => `/p/${seg(slug)}/install.md`
export { API_PREFIX }

// ---- 14. embedding providers and models (IA, cookie only; embedding-providers.md section 10.2) -------------

const EP = (id: string) => `/embedding/providers/${seg(id)}`
const EM = (id: string) => `/embedding/models/${seg(id)}`
/** Providers, models, the instance default, secrets state and the catalog. Never polled. */
export const getEmbeddingConfig = (o: Sig = {}) => api<EmbeddingConfigResponse>('/embedding/config', o)
export const createEmbeddingProvider = (body: ProviderCreateRequest) =>
  api<ProviderJson>('/embedding/providers', { body })
/** `secret: null` clears the stored secret, a string replaces it, absent keeps it. */
export const patchEmbeddingProvider = (id: string, body: ProviderPatchRequest) =>
  api<ProviderJson>(EP(id), { method: 'PATCH', body })
export const deleteEmbeddingProvider = (id: string) => api<void>(EP(id), { method: 'DELETE' })
/** "Test connection", with unsaved values allowed (section 9.4); a failed test is `ok: false`, not an error. */
export const testEmbeddingProvider = (id: string, body: ProviderTestRequest = {}) =>
  api<ProviderTestResponse>(`${EP(id)}/test`, { body })
/** Ollama: probe now; the answer carries fresh `status` and `ollama`. */
export const probeEmbeddingProvider = (id: string) => api<ProviderJson>(`${EP(id)}/probe`, { method: 'POST' })
/** Ollama: pull a configured model; 202 with the open pull (an existing one when it already runs). */
export const startEmbeddingPull = (id: string, model: string) =>
  api<PullJson>(`${EP(id)}/pulls`, { body: { model } })
export const listEmbeddingPulls = (f: EmbeddingPullFilters = {}, o: Sig = {}) =>
  api<PullsResponse>('/embedding/pulls', {
    query: {
      provider: f.provider,
      status: f.status,
      open: f.open === undefined ? undefined : String(f.open),
    },
    ...o,
  })
/** Adds a model after a test embed (422 `test_failed` with `details.kind`); Ollama may answer `state: 'pulling'`. */
export const createEmbeddingModel = (body: ModelCreateRequest) =>
  api<ModelJson>('/embedding/models', { body })
export const patchEmbeddingModel = (id: string, body: ModelPatchBody) =>
  api<ModelJson>(EM(id), { method: 'PATCH', body })
/** Ollama: accept a changed model digest (`model_changed`, section 8.3). */
export const acceptEmbeddingModelDigest = (id: string) =>
  api<ModelJson>(`${EM(id)}/accept-digest`, { method: 'POST' })
export const deleteEmbeddingModel = (id: string) => api<void>(EM(id), { method: 'DELETE' })
/** A provider's default model; with `dry_run` nothing is written and `retargeted` lists who would re-embed. */
export const putProviderDefaultModel = (id: string, body: ProviderDefaultModelBody) =>
  api<ProviderDefaultModelResponse>(`${EP(id)}/default-model`, { method: 'PUT', body })
/** The instance default model (new projects and `_shared`). */
export const putEmbeddingDefault = (model: string) =>
  api<{ model: string }>('/embedding/default', { method: 'PUT', body: { model } })
/** Chunks that fail to embed, most attempts first. */
export const listEmbeddingFailures = (f: EmbeddingFailureFilters = {}, o: Sig = {}) =>
  api<EmbeddingFailuresResponse>('/embedding/failures', {
    query: {
      model: f.model,
      project: f.project,
      parked: f.parked === undefined ? undefined : String(f.parked),
      cursor: f.cursor,
      limit: f.limit,
    },
    ...o,
  })
/** Resets attempts and backoff of the matching chunks and nudges `embed-pending`. */
export const retryEmbedding = (body: EmbeddingRetryBody) =>
  api<EmbeddingRetryResponse>('/embedding/retry', { body })
/** Re-encrypts every stored secret with the current `SPOOR_SECRETS_KEY`. */
export const rekeyEmbeddingSecrets = () =>
  api<SecretsRekeyResponse>('/embedding/secrets/rekey', { method: 'POST' })
/** The models a project admin may choose (`embedding.models.read`, any signed-in user); no URLs or health. */
export const listEnabledEmbeddingModels = (o: Sig = {}) =>
  api<EnabledModelsResponse>('/embedding/models/enabled', o)

// ---- the AI judge (IA, cookie only; project-links.md section 11, api.md section 4.7) --------------------------

export const getJudgeConfig = (o: Sig = {}) => api<JudgeConfigResponse>('/judge', o)
/** Any signed-in user: whether a provider is usable and where item text would go. */
export const getJudgeStatus = (o: Sig = {}) => api<JudgeStatusResponse>('/judge/status', o)
/** `secret: null` removes the stored key, a string replaces it, absent keeps it. */
export const putJudgeProvider = (body: JudgeProviderPutRequest) =>
  api<{ provider: JudgeProviderJson }>('/judge/provider', { method: 'PUT', body })
export const putJudgeSettings = (body: JudgeSettings) =>
  api<{ settings: JudgeSettings }>('/judge/settings', { method: 'PUT', body })
/** A failed test is `ok: false`, not an error. */
export const testJudge = (body: JudgeTestRequest = {}) => api<JudgeTestResponse>('/judge/test', { body })
