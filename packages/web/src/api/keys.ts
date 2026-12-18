/**
 * Query keys (docs/design/web-ui.md §3). Keys are hierarchical arrays so a prefix invalidates a family:
 * `qk.items(slug)` covers every space and filter of the project, `qk.item(slug)` every item page of it.
 * Always build keys here; never write a key literal in a component.
 */
import type {
  AuditFilters,
  ContextParams,
  EmbeddingFailureFilters,
  EmbeddingPullFilters,
  GraphParams,
  InviteFilters,
  ItemListFilters,
  RequestFilters,
  ReviewSection,
  SearchParams,
  Space,
  UserFilters,
} from './types'

export const qk = {
  me: () => ['me'] as const,
  instance: () => ['instance'] as const,
  /** The own two-factor state (`GET /me/two-factor`). */
  twoFactor: () => ['two-factor'] as const,
  twoFactorPolicy: () => ['two-factor-policy'] as const,
  invitePreview: (token: string) => ['invite-preview', token] as const,
  deviceLookup: (code: string) => ['device-lookup', code] as const,

  projects: () => ['projects'] as const,
  project: (slug: string) => ['project', slug] as const,
  dashboard: (slug: string) => ['dashboard', slug] as const,
  live: (slug: string) => ['live', slug] as const,
  /** One session's timeline (0.11); under `live`, so switching live reporting off refreshes it too. */
  liveEvents: (slug: string, sessionId: string) => ['live', slug, 'events', sessionId] as const,
  /** `/live`: the live sessions of every project (not under `live`, which is per project). */
  liveAll: () => ['live-all'] as const,
  /** The skill catalog of a project; `qk.skills()` covers every project (a shared skill shows in all). */
  skills: (slug?: string) => (slug === undefined ? (['skills'] as const) : (['skills', slug] as const)),
  context: (slug: string, params?: ContextParams) =>
    params ? (['context', slug, params] as const) : (['context', slug] as const),
  members: (slug: string) => ['members', slug] as const,
  /** Project links of a project, both directions (0.11). */
  links: (slug: string) => ['links', slug] as const,
  /** The read-only list of linked providers (0.11); under the links prefix, so a link change refreshes it. */
  linked: (slug: string) => ['links', slug, 'linked'] as const,
  linkTokens: (slug: string, id: string) => ['links', slug, id, 'tokens'] as const,
  tokens: (slug: string, includeRevoked?: boolean) =>
    includeRevoked === undefined
      ? (['tokens', slug] as const)
      : (['tokens', slug, { includeRevoked }] as const),
  jobs: (slug: string) => ['jobs', slug] as const,

  items: (slug: string, space?: Space, filters?: Omit<ItemListFilters, 'cursor'>) =>
    space === undefined
      ? (['items', slug] as const)
      : filters === undefined
        ? (['items', slug, space] as const)
        : (['items', slug, space, filters] as const),
  item: (slug: string, ref?: string) =>
    ref === undefined ? (['item', slug] as const) : (['item', slug, ref] as const),
  edges: (slug: string, ref?: string) =>
    ref === undefined ? (['edges', slug] as const) : (['edges', slug, ref] as const),
  revisions: (slug: string, ref?: string) =>
    ref === undefined ? (['revisions', slug] as const) : (['revisions', slug, ref] as const),
  revision: (slug: string, ref: string, n: number) => ['revision', slug, ref, n] as const,
  graph: (slug: string, params?: GraphParams) =>
    params ? (['graph', slug, params] as const) : (['graph', slug] as const),
  related: (slug: string, ref?: string, limit?: number) =>
    ref === undefined ? (['related', slug] as const) : (['related', slug, ref, limit ?? null] as const),
  resolve: (slug: string, ref: string, from?: string) => ['resolve', slug, ref, from ?? null] as const,
  search: (slug: string, params?: SearchParams) =>
    params ? (['search', slug, params] as const) : (['search', slug] as const),
  review: (slug: string, section?: ReviewSection) =>
    section === undefined ? (['review', slug] as const) : (['review', slug, section] as const),
  /** Counts live under the same prefix as the sections, so `qk.review(slug)` refreshes both. */
  reviewCounts: (slug: string) => ['review', slug, 'counts'] as const,
  /** Under the review prefix too: any item write that refreshes the queue refreshes it. */
  undrafted: (slug: string) => ['review', slug, 'undrafted'] as const,
  /** Proposals of linked projects (0.11): under the review prefix, so a review refresh covers them. */
  /** Link suggestions (0.11): under the review prefix, so a review refresh covers them. */
  linkSuggestions: (slug: string) => ['review', slug, 'link-suggestions'] as const,
  proposals: (slug: string) => ['review', slug, 'proposals'] as const,
  proposal: (slug: string, n: number) => ['review', slug, 'proposal', n] as const,
  audit: (slug: string, filters?: Omit<AuditFilters, 'cursor'>) =>
    filters ? (['audit', slug, filters] as const) : (['audit', slug] as const),
  requests: (slug: string, filters?: Omit<RequestFilters, 'cursor'>) =>
    filters ? (['requests', slug, filters] as const) : (['requests', slug] as const),

  requestStats: (slug: string) => ['requests', slug, 'stats'] as const,

  users: (filters?: Omit<UserFilters, 'cursor'>) =>
    filters ? (['users', filters] as const) : (['users'] as const),
  user: (id: string) => ['users', 'one', id] as const,
  invites: (filters?: Omit<InviteFilters, 'cursor'>) =>
    filters ? (['invites', filters] as const) : (['invites'] as const),
  adminJobs: () => ['admin-jobs'] as const,
  adminStatus: () => ['admin-status'] as const,
  adminUsage: (range: string) => ['admin-usage', range] as const,
  adminUpdate: () => ['admin-update'] as const,
  /** The run of a one-click update, polled by its dialog. */
  updateRun: () => ['update-run'] as const,
  health: () => ['health'] as const,
  /** The backups page: status, settings and the list; prefix of everything below. */
  backups: () => ['backups'] as const,
  backupProjects: (id: string) => ['backups', 'projects', id] as const,
  restoreStatus: () => ['backups', 'restore-status'] as const,
  /** A project's live Markdown-zip tasks. */
  exportTask: (id: string) => ['export-task', id] as const,
  exportTasks: (slug: string) => ['export-tasks', slug] as const,
  /** Admin Embedding page (IA): prefix of the config, pulls and failures below. */
  embedding: () => ['embedding'] as const,
  embeddingConfig: () => ['embedding', 'config'] as const,
  embeddingPulls: (filters?: EmbeddingPullFilters) =>
    filters ? (['embedding', 'pulls', filters] as const) : (['embedding', 'pulls'] as const),
  embeddingFailures: (filters?: Omit<EmbeddingFailureFilters, 'cursor'>) =>
    filters ? (['embedding', 'failures', filters] as const) : (['embedding', 'failures'] as const),
  /** The AI judge: the admin page's config and the settings switch's status (any signed-in user). */
  judge: () => ['judge'] as const,
  judgeConfig: () => ['judge', 'config'] as const,
  judgeStatus: () => ['judge', 'status'] as const,
  /** The assignable models of the project settings picker (any signed-in user; not under the IA prefix). */
  instanceModels: () => ['instance-models'] as const,
  /** Every project's `GET /projects/:slug` answer (a default-model change re-targets many). */
  anyProject: () => ['project'] as const,
  instanceAudit: (filters?: Omit<AuditFilters, 'cursor' | 'item'>) =>
    filters ? (['instance-audit', filters] as const) : (['instance-audit'] as const),
}
