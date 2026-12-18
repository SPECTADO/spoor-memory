/**
 * TanStack Query hooks: one per endpoint of endpoints.ts. Reads are `useQuery` / `useInfiniteQuery` (cursor
 * lists, "Load more"), writes are `useMutation` and own their cache policy, which is the invalidation table of
 * docs/design/web-ui.md §3 implemented once in `invalidateItemScope` and friends. Components never call
 * `queryClient.invalidateQueries` themselves.
 */

import { isLiveStatus, isMfaRequired } from '@spoor/shared'
import {
  type InfiniteData,
  keepPreviousData,
  type QueryClient,
  queryOptions,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { foldEvents, type LiveEventsState } from '../lib/liveTimeline'
import { ApiError } from './client'
import * as E from './endpoints'
import { qk } from './keys'
import type {
  AuditFilters,
  BackupListResponse,
  BackupSettings,
  ContextParams,
  EmbeddingConfigResponse,
  EmbeddingFailureFilters,
  EmbeddingPullFilters,
  EmbeddingRetryBody,
  ExportTaskJson,
  GraphParams,
  InviteCreateBody,
  InviteFilters,
  InviteJson,
  ItemAction,
  ItemCreateBody,
  ItemJson,
  ItemListFilters,
  ItemPatchBody,
  JudgeProviderPutRequest,
  JudgeSettings,
  JudgeTestRequest,
  LinkSuggestionKind,
  LinkWriteMode,
  MemberJson,
  MeResponse,
  ModelCreateRequest,
  ModelPatchBody,
  Page,
  ProjectCreateRequest,
  ProjectJson,
  ProjectPatchRequest,
  ProjectRestoreRequest,
  ProjectRole,
  ProviderCreateRequest,
  ProviderDefaultModelBody,
  ProviderJson,
  ProviderPatchRequest,
  ProviderTestRequest,
  PullJson,
  PullsResponse,
  RelationKind,
  RequestFilters,
  RestoreBody,
  ReviewBulkBody,
  ReviewRowOf,
  ReviewSection,
  RevisionConflictDetails,
  SearchParams,
  SkillsResponse,
  Space,
  SupersedeBody,
  TokenCreateRequest,
  TokenJson,
  UsageRange,
  UserFilters,
  UserPatchBody,
} from './types'

// ---- helpers -----------------------------------------------------------------------------------------

type Cursor = string | undefined

/** All rows of an infinite list, in order. */
export function flattenPages<T>(data: InfiniteData<Page<T>> | undefined): T[] {
  return data ? data.pages.flatMap((p) => p.items) : []
}

const nextCursor = <T>(last: Page<T>): Cursor => last.next_cursor ?? undefined

/** `details` of a 409 `revision_conflict`, or null for any other error. */
export function revisionConflict(e: unknown): RevisionConflictDetails | null {
  if (!(e instanceof ApiError) || e.code !== 'revision_conflict') return null
  const d = e.details as Partial<RevisionConflictDetails> | undefined
  return d && typeof d.current_revision === 'number' && d.current ? (d as RevisionConflictDetails) : null
}

/**
 * After any content write or item action (web-ui.md §3): lists, item pages, revisions, edges, graph, related
 * items, dashboard, review queue and search of the project; `counts` also refreshes the project list (its
 * counts and badges).
 */
export function invalidateItemScope(qc: QueryClient, slug: string, opts: { counts?: boolean } = {}) {
  for (const queryKey of [
    qk.items(slug),
    qk.item(slug),
    qk.revisions(slug),
    qk.edges(slug),
    qk.graph(slug),
    qk.related(slug),
    qk.dashboard(slug),
    qk.review(slug),
    qk.search(slug),
    // a skill edit changes the catalog; a shared skill's edit changes it in every project
    qk.skills(),
  ]) {
    void qc.invalidateQueries({ queryKey })
  }
  if (opts.counts) void qc.invalidateQueries({ queryKey: qk.projects() })
}

/** Put a fresh item into the cache under the ref the page used and under its handle. */
function storeItem(qc: QueryClient, slug: string, item: ItemJson, ref?: string) {
  qc.setQueryData(qk.item(slug, item.handle), item)
  if (ref && ref !== item.handle) qc.setQueryData(qk.item(slug, ref), item)
}

// ---- auth, me, instance ------------------------------------------------------------------------------

export const meQueryOptions = () =>
  queryOptions({ queryKey: qk.me(), queryFn: ({ signal }) => E.getMe({ signal }), staleTime: 60_000 })

export const useMe = () => useQuery(meQueryOptions())

/** Polled every 5 minutes while the tab is visible: the shell's version footer must notice a server upgrade. */
export const useInstance = () =>
  useQuery({
    queryKey: qk.instance(),
    queryFn: ({ signal }) => E.getInstance({ signal }),
    staleTime: 5 * 60_000,
    refetchInterval: 5 * 60_000,
  })

/**
 * On a finished login the whole cache is dropped: nothing of a previous user may survive it. The answer
 * `mfa_required` is no login yet (the second step follows, see hooks.twoFactor.ts), so the cache stays.
 */
export function useLogin() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: E.login,
    onSuccess: (r) => {
      if (!isMfaRequired(r)) qc.clear()
    },
  })
}

/**
 * No cache clearing here: `useSignOut` clears it after leaving the page. Cleared first, the auth guard sees the ended
 * session and sends the user to `/login?next=<this page>`, so the next login lands back there.
 */
export function useLogout() {
  return useMutation({ mutationFn: E.logout })
}

export function usePatchMe() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: E.patchMe,
    onMutate: async ({ name }) => {
      await qc.cancelQueries({ queryKey: qk.me() })
      const prev = qc.getQueryData<MeResponse>(qk.me())
      if (prev) qc.setQueryData<MeResponse>(qk.me(), { ...prev, user: { ...prev.user, name } })
      return { prev }
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.me(), ctx.prev)
    },
    onSettled: () => qc.invalidateQueries({ queryKey: qk.me() }),
  })
}

export const useChangePassword = () => useMutation({ mutationFn: E.changePassword })

// ---- invites -----------------------------------------------------------------------------------------

export const useInvitePreview = (token: string | null) =>
  useQuery({
    queryKey: qk.invitePreview(token ?? ''),
    queryFn: ({ signal }) => E.previewInvite(token as string, { signal }),
    enabled: !!token,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: Number.POSITIVE_INFINITY,
  })

/** Accepting logs the new user in (Set-Cookie), unless `login_required` (a reset of a 2FA user): drop the cache. */
export function useAcceptInvite() {
  const qc = useQueryClient()
  return useMutation({ mutationFn: E.acceptInvite, onSuccess: () => qc.clear() })
}

export const useInvites = (filters: Omit<InviteFilters, 'cursor'> = {}) =>
  useInfiniteQuery({
    queryKey: qk.invites(filters),
    queryFn: ({ pageParam, signal }) => E.listInvites({ ...filters, cursor: pageParam }, { signal }),
    initialPageParam: undefined as Cursor,
    getNextPageParam: nextCursor,
  })

export function useCreateInvite() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: InviteCreateBody) => E.createInvite(body),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.invites() }),
  })
}

export function useRevokeInvite() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: E.revokeInvite,
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: qk.invites() })
      const snapshot = qc.getQueriesData<InfiniteData<Page<InviteJson>>>({ queryKey: qk.invites() })
      const now = new Date().toISOString()
      qc.setQueriesData<InfiniteData<Page<InviteJson>>>({ queryKey: qk.invites() }, (d) =>
        d
          ? {
              ...d,
              pages: d.pages.map((p) => ({
                ...p,
                items: p.items.map((i) => (i.id === id ? { ...i, status: 'revoked', revoked_at: now } : i)),
              })),
            }
          : d,
      )
      return { snapshot }
    },
    onError: (_e, _v, ctx) => {
      for (const [k, d] of ctx?.snapshot ?? []) qc.setQueryData(k, d)
    },
    onSettled: () => qc.invalidateQueries({ queryKey: qk.invites() }),
  })
}

// ---- users (instance admin) --------------------------------------------------------------------------

export const useUsers = (filters: Omit<UserFilters, 'cursor'> = {}) =>
  useInfiniteQuery({
    queryKey: qk.users(filters),
    queryFn: ({ pageParam, signal }) => E.listUsers({ ...filters, cursor: pageParam }, { signal }),
    initialPageParam: undefined as Cursor,
    getNextPageParam: nextCursor,
  })

export const useUser = (id: string) =>
  useQuery({ queryKey: qk.user(id), queryFn: ({ signal }) => E.getUser(id, { signal }) })

export function usePatchUser() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: UserPatchBody }) => E.patchUser(id, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.users() })
      void qc.invalidateQueries({ queryKey: qk.me() })
    },
  })
}

export function useDeleteUser() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, email }: { id: string; email: string }) => E.deleteUser(id, email),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.users() }),
  })
}

// ---- device flow -------------------------------------------------------------------------------------

/**
 * Every 404 of lookup/approve/deny counts as a miss toward a 10-minute lock (api.md §3), so the lookup never
 * refetches by itself: no retry, no refetch on focus or reconnect.
 */
export const useDeviceLookup = (code: string | null) =>
  useQuery({
    queryKey: qk.deviceLookup(code ?? ''),
    queryFn: ({ signal }) => E.deviceLookup(code as string, { signal }),
    enabled: !!code,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })

export const useDeviceApprove = () =>
  useMutation({
    mutationFn: ({ code, readOnly }: { code: string; readOnly: boolean }) => E.deviceApprove(code, readOnly),
  })

export const useDeviceDeny = () => useMutation({ mutationFn: (code: string) => E.deviceDeny(code) })

// ---- projects ----------------------------------------------------------------------------------------

export const useProjects = () =>
  useQuery({ queryKey: qk.projects(), queryFn: ({ signal }) => E.listProjects({ signal }) })

export const projectQueryOptions = (slug: string) =>
  queryOptions({ queryKey: qk.project(slug), queryFn: ({ signal }) => E.getProject(slug, { signal }) })

export const useProject = (slug: string | undefined) =>
  useQuery({ ...projectQueryOptions(slug ?? ''), enabled: !!slug })

export function useCreateProject() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: ProjectCreateRequest) => E.createProject(body),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.projects() }),
  })
}

/** A skills catalog as it reads once `skills.optional` is `optional`: the list, and each shared skill's state. */
export function withOptionalSkills(catalog: SkillsResponse, optional: readonly string[]): SkillsResponse {
  return {
    ...catalog,
    optional: [...optional],
    skills: catalog.skills.map((s) => {
      if (s.origin !== 'shared' || s.required) return s
      const enabled = optional.includes(s.name)
      return { ...s, enabled, active: enabled && s.hidden_by === null }
    }),
  }
}

export function usePatchProject(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: ProjectPatchRequest) => E.patchProject(slug, body),
    onSuccess: (project, body) => {
      // the PATCH answer may lack the caller-specific `role`; keep the cached one
      const prev = qc.getQueryData<ProjectJson>(qk.project(slug))
      qc.setQueryData<ProjectJson>(qk.project(slug), {
        ...prev,
        ...project,
        role: project.role ?? prev?.role,
      })
      void qc.invalidateQueries({ queryKey: qk.project(slug) })
      void qc.invalidateQueries({ queryKey: qk.projects() })
      if (body.settings?.skills?.optional !== undefined) {
        // The opt-in list is sent whole, built from the cached catalog: write what the server stored into
        // that cache before this mutation settles, so the next toggle starts from it and not from the list
        // as it was before (the refetch below may be slow, or fail). An older answer still in flight is dropped.
        const stored = project.settings?.skills?.optional ?? body.settings.skills.optional
        void qc.cancelQueries({ queryKey: qk.skills(slug) })
        qc.setQueryData<SkillsResponse>(qk.skills(slug), (prev) => prev && withOptionalSkills(prev, stored))
        void qc.invalidateQueries({ queryKey: qk.skills(slug) })
      }
      if (body.settings?.embedding !== undefined) void qc.invalidateQueries({ queryKey: qk.jobs(slug) })
      if (body.settings?.live !== undefined) {
        // switching live reporting off deletes the sessions: the Live page and the dashboard tile show it at once
        void qc.invalidateQueries({ queryKey: qk.live(slug) })
        void qc.invalidateQueries({ queryKey: qk.dashboard(slug) })
      }
    },
  })
}

export function useDeleteProject() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (slug: string) => E.deleteProject(slug),
    onSuccess: (_r, slug) => {
      for (const prefix of [
        'project',
        'dashboard',
        'items',
        'item',
        'review',
        'members',
        'tokens',
        'audit',
      ]) {
        qc.removeQueries({ queryKey: [prefix, slug] })
      }
      void qc.invalidateQueries({ queryKey: qk.projects() })
      void qc.invalidateQueries({ queryKey: qk.me() })
    },
  })
}

/** How often an open dashboard refetches (web-ui.md §3, polling). */
export const DASHBOARD_REFRESH_MS = 60_000

/**
 * Polled every minute while the tab is visible (TanStack pauses the interval in a hidden tab, and the
 * focus refetch catches up when it returns). A refetch keeps the old data on screen, so no skeleton.
 */
export const useDashboard = (slug: string) =>
  useQuery({
    queryKey: qk.dashboard(slug),
    queryFn: ({ signal }) => E.getDashboard(slug, { signal }),
    staleTime: 30_000,
    refetchInterval: DASHBOARD_REFRESH_MS,
    refetchIntervalInBackground: false,
  })

/** How often the open Live page refetches. */
export const LIVE_REFRESH_MS = 5_000

/**
 * The live agent sessions of a project, polled every 5 s while the tab is visible (paused in a hidden tab; the
 * focus refetch catches up). Never cached as fresh: the page shows what happens now. A failed refetch keeps
 * the last answer.
 */
export const useLive = (slug: string, enabled = true) =>
  useQuery({
    queryKey: qk.live(slug),
    queryFn: ({ signal }) => E.getLive(slug, { signal }),
    enabled,
    staleTime: 0,
    refetchInterval: LIVE_REFRESH_MS,
    refetchIntervalInBackground: false,
  })

/** Every this many reads of a live timeline the whole history is read again (see `useLiveEvents`). */
export const LIVE_FULL_EVERY = 6
/** Pages one poll follows while the server says more events wait (500 events each). */
const LIVE_PAGES_MAX = 20

/**
 * The timeline of one live session (0.11). Polls every 5 s while the session runs and stops once it has ended
 * or was lost. A poll asks only for events after the last id held (`after`), and follows `truncated` at once.
 * The cursor never returns an event that changed after it was read (a Spoor call matched to the request log
 * later, a spawn link made later), so every `LIVE_FULL_EVERY`th read, and the one that sees the session end, reads
 * the whole history again and replaces what is held. The session part (agents, links, counters) is always new.
 */
export const useLiveEvents = (slug: string, sessionId: string, enabled = true) => {
  const qc = useQueryClient()
  const key = qk.liveEvents(slug, sessionId)
  return useQuery<LiveEventsState>({
    queryKey: key,
    enabled,
    staleTime: 0,
    structuralSharing: false,
    refetchInterval: (q) => {
      const s = q.state.data?.session
      return q.state.data?.enabled && s && isLiveStatus(s.status) ? LIVE_REFRESH_MS : false
    },
    refetchIntervalInBackground: false,
    queryFn: async ({ signal }): Promise<LiveEventsState> => {
      const prev = qc.getQueryData<LiveEventsState>(key)
      const read = async (from: LiveEventsState | undefined): Promise<LiveEventsState> => {
        let state = from
        let r = await E.getLiveEvents(slug, sessionId, { after: state?.next_after ?? null, signal })
        state = foldEvents(state, r)
        for (let i = 1; r.truncated && i < LIVE_PAGES_MAX; i++) {
          r = await E.getLiveEvents(slug, sessionId, { after: r.next_after, signal })
          state = foldEvents(state, r)
        }
        return state
      }
      const polls = (prev?.polls ?? 0) + 1
      const full = prev === undefined || polls % LIVE_FULL_EVERY === 0
      let state = await read(full ? undefined : prev)
      const wasLive = prev?.session ? isLiveStatus(prev.session.status) : false
      if (!full && wasLive && state.session && !isLiveStatus(state.session.status))
        state = await read(undefined)
      return { ...state, polls }
    },
  })
}

/** The live agent sessions of every project the user may read them in (`/live`), polled like `useLive`. */
export const useLiveAll = () =>
  useQuery({
    queryKey: qk.liveAll(),
    queryFn: ({ signal }) => E.getLiveAll({ signal }),
    staleTime: 0,
    refetchInterval: LIVE_REFRESH_MS,
    refetchIntervalInBackground: false,
  })

/** The skill catalog of a project (own and shared skills, and which of them its agents are given). */
export const useSkills = (slug: string, enabled = true) =>
  useQuery({
    queryKey: qk.skills(slug),
    queryFn: ({ signal }) => E.getSkills(slug, { signal }),
    enabled,
  })

/** Digest preview: runs only when `params` is set (the form was submitted). */
export const useContextPreview = (slug: string, params: ContextParams | null) =>
  useQuery({
    queryKey: qk.context(slug, params ?? {}),
    queryFn: ({ signal }) => E.getContextPreview(slug, params ?? {}, { signal }),
    enabled: params !== null,
    staleTime: 0,
  })

// ---- members -----------------------------------------------------------------------------------------

export const useMembers = (slug: string) =>
  useQuery({ queryKey: qk.members(slug), queryFn: ({ signal }) => E.listMembers(slug, { signal }) })

function invalidateMembers(qc: QueryClient, slug: string) {
  void qc.invalidateQueries({ queryKey: qk.members(slug) })
  void qc.invalidateQueries({ queryKey: qk.project(slug) })
  void qc.invalidateQueries({ queryKey: qk.me() })
}

export function useAddMember(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: { email: string; role: ProjectRole; library_editor?: boolean }) =>
      E.addMember(slug, body),
    onSettled: () => invalidateMembers(qc, slug),
  })
}

/**
 * Change a member's role and/or library right. Optimistic, rolled back on error. The server may change the
 * flag implicitly (admin implies it, leaving admin clears it), so the members and project are refetched after.
 */
export function useSetMember(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ userId, ...patch }: { userId: string; role?: ProjectRole; library_editor?: boolean }) =>
      E.setMember(slug, userId, patch),
    onMutate: async ({ userId, role, library_editor }) => {
      await qc.cancelQueries({ queryKey: qk.members(slug) })
      const prev = qc.getQueryData<{ items: MemberJson[] }>(qk.members(slug))
      if (prev) {
        qc.setQueryData(qk.members(slug), {
          items: prev.items.map((m) => {
            if (m.user.id !== userId) return m
            const next = { ...m, role: role ?? m.role }
            if (library_editor !== undefined) next.library_editor = library_editor
            else if (role !== undefined && role !== m.role && (role === 'admin' || m.role === 'admin'))
              next.library_editor = false
            return next
          }),
        })
      }
      return { prev }
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.members(slug), ctx.prev)
    },
    onSettled: () => invalidateMembers(qc, slug),
  })
}

export function useRemoveMember(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (userId: string) => E.removeMember(slug, userId),
    onMutate: async (userId) => {
      await qc.cancelQueries({ queryKey: qk.members(slug) })
      const prev = qc.getQueryData<{ items: MemberJson[] }>(qk.members(slug))
      if (prev) qc.setQueryData(qk.members(slug), { items: prev.items.filter((m) => m.user.id !== userId) })
      return { prev }
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.members(slug), ctx.prev)
    },
    onSettled: () => {
      invalidateMembers(qc, slug)
      // removing a member revokes their tokens of the project
      void qc.invalidateQueries({ queryKey: qk.tokens(slug) })
    },
  })
}

// ---- project links (0.11) ----------------------------------------------------------------------------

export const useLinks = (slug: string) =>
  useQuery({ queryKey: qk.links(slug), queryFn: ({ signal }) => E.listLinks(slug, { signal }) })

/** The active links this project consumes (any member); `enabled` is false for the shared space. */
export const useLinked = (slug: string, enabled = true) =>
  useQuery({
    queryKey: qk.linked(slug),
    queryFn: ({ signal }) => E.listLinked(slug, { signal }),
    enabled,
  })

/** A link change concerns both projects' lists (the other side's settings page shows the same row). */
function invalidateProjectLinks(qc: QueryClient) {
  void qc.invalidateQueries({ queryKey: ['links'] })
}

export function useRequestLink(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: { provider: string; embedding_egress_ack: boolean }) => E.requestLink(slug, body),
    onSettled: () => invalidateProjectLinks(qc),
  })
}

export function useDecideLink(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, how }: { id: string; how: 'approve' | 'reject' }) =>
      how === 'approve' ? E.approveLink(slug, id) : E.rejectLink(slug, id),
    onSettled: () => invalidateProjectLinks(qc),
  })
}

export function useSetLinkWriteMode(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, write_mode }: { id: string; write_mode: LinkWriteMode }) =>
      E.setLinkWriteMode(slug, id, write_mode),
    onSettled: () => invalidateProjectLinks(qc),
  })
}

export function useRevokeLink(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => E.revokeLink(slug, id),
    onSettled: () => invalidateProjectLinks(qc),
  })
}

export const useLinkTokens = (slug: string, id: string, enabled = true) =>
  useQuery({
    queryKey: qk.linkTokens(slug, id),
    queryFn: ({ signal }) => E.listLinkTokens(slug, id, { signal }),
    enabled,
  })

export function useSetLinkToken(slug: string, id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ tokenId, approve }: { tokenId: string; approve: boolean }) => {
      if (approve) await E.approveLinkToken(slug, id, tokenId)
      else await E.removeLinkToken(slug, id, tokenId)
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: qk.linkTokens(slug, id) }),
  })
}

// ---- tokens ------------------------------------------------------------------------------------------

export const useTokens = (slug: string, includeRevoked = false) =>
  useQuery({
    queryKey: qk.tokens(slug, includeRevoked),
    queryFn: ({ signal }) => E.listTokens(slug, includeRevoked, { signal }),
  })

/** Token lists of several projects at once (the account page's "My tokens"). */
export const useTokensAcross = (slugs: string[]) =>
  useQueries({
    queries: slugs.map((slug) => ({
      queryKey: qk.tokens(slug, false),
      queryFn: ({ signal }: { signal: AbortSignal }) => E.listTokens(slug, false, { signal }),
    })),
  })

export function useCreateToken(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: TokenCreateRequest) => E.createToken(slug, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.tokens(slug) })
      void qc.invalidateQueries({ queryKey: qk.project(slug) })
    },
  })
}

/** Optimistic: the row leaves lists without revoked tokens and is marked revoked in the others. */
export function useRevokeToken(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => E.revokeToken(slug, id),
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: qk.tokens(slug) })
      const snapshot = qc.getQueriesData<{ items: TokenJson[] }>({ queryKey: qk.tokens(slug) })
      const now = new Date().toISOString()
      for (const [key, data] of snapshot) {
        if (!data) continue
        const withRevoked = (key[2] as { includeRevoked?: boolean } | undefined)?.includeRevoked === true
        qc.setQueryData(key, {
          items: withRevoked
            ? data.items.map((t) => (t.id === id ? { ...t, revoked_at: t.revoked_at ?? now } : t))
            : data.items.filter((t) => t.id !== id),
        })
      }
      return { snapshot }
    },
    onError: (_e, _v, ctx) => {
      for (const [k, d] of ctx?.snapshot ?? []) qc.setQueryData(k, d)
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.tokens(slug) })
      void qc.invalidateQueries({ queryKey: qk.project(slug) })
    },
  })
}

// ---- items -------------------------------------------------------------------------------------------

export const useItems = (slug: string, space: Space, filters: Omit<ItemListFilters, 'cursor'> = {}) =>
  useInfiniteQuery({
    queryKey: qk.items(slug, space, filters),
    queryFn: ({ pageParam, signal }) =>
      E.listItems(slug, space, { ...filters, cursor: pageParam }, { signal }),
    initialPageParam: undefined as Cursor,
    getNextPageParam: nextCursor,
    placeholderData: keepPreviousData,
  })

export const useItem = (slug: string, ref: string | undefined) =>
  useQuery({
    queryKey: qk.item(slug, ref ?? ''),
    queryFn: ({ signal }) => E.getItem(slug, ref as string, { signal }),
    enabled: !!ref,
  })

export function useCreateItem(slug: string, space: Space) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: ItemCreateBody) => E.createItem(slug, space, body),
    onSuccess: (res) => {
      storeItem(qc, slug, res.item)
      invalidateItemScope(qc, slug, { counts: true })
    },
  })
}

/**
 * Edit with the revision the form was loaded from. A 409 `revision_conflict` rejects with an ApiError;
 * `revisionConflict(error)` gives `{current_revision, current}` for the conflict dialog.
 */
export function usePatchItem(slug: string, ref: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: ItemPatchBody) => E.patchItem(slug, ref, body),
    onSuccess: (res) => {
      storeItem(qc, slug, res.item, ref)
      invalidateItemScope(qc, slug, { counts: true })
    },
  })
}

export function useDeleteItem(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ handle }: { handle: string; ref?: string }) => E.deleteItem(slug, handle),
    onSuccess: (_r, { handle, ref }) => {
      qc.removeQueries({ queryKey: qk.item(slug, handle) })
      if (ref) qc.removeQueries({ queryKey: qk.item(slug, ref) })
      invalidateItemScope(qc, slug, { counts: true })
    },
  })
}

/** pin / unpin / verify / archive. Pin and unpin flip `pinned` optimistically. */
export function useItemAction(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ ref, action, note }: { ref: string; action: ItemAction; note?: string }) =>
      E.itemAction(slug, ref, action, note),
    onMutate: async ({ ref, action }) => {
      if (action !== 'pin' && action !== 'unpin') return { prev: undefined }
      await qc.cancelQueries({ queryKey: qk.item(slug, ref) })
      const prev = qc.getQueryData<ItemJson>(qk.item(slug, ref))
      if (prev) qc.setQueryData<ItemJson>(qk.item(slug, ref), { ...prev, pinned: action === 'pin' })
      return { prev }
    },
    onError: (_e, { ref }, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.item(slug, ref), ctx.prev)
    },
    onSuccess: (res, { ref }) => storeItem(qc, slug, res.item, ref),
    onSettled: () => invalidateItemScope(qc, slug, { counts: true }),
  })
}

/** Restore an archived item; an expired observation needs `{promote_to_fact: true, revision}`. */
export function useRestoreItem(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ ref, body }: { ref: string; body?: RestoreBody }) => E.restoreItem(slug, ref, body),
    onSuccess: (res, { ref }) => storeItem(qc, slug, res.item, ref),
    onSettled: () => invalidateItemScope(qc, slug, { counts: true }),
  })
}

/** Memories only: supersede `ref` with a new memory or an existing one (`new_id`). */
export function useSupersedeItem(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ ref, body }: { ref: string; body: SupersedeBody }) => E.supersedeItem(slug, ref, body),
    onSuccess: (res, { ref }) => {
      storeItem(qc, slug, res.old, ref)
      storeItem(qc, slug, res.new)
    },
    onSettled: () => invalidateItemScope(qc, slug, { counts: true }),
  })
}

// ---- revisions ---------------------------------------------------------------------------------------

export const useRevisions = (slug: string, ref: string) =>
  useInfiniteQuery({
    queryKey: qk.revisions(slug, ref),
    queryFn: ({ pageParam, signal }) => E.listRevisions(slug, ref, { cursor: pageParam }, { signal }),
    initialPageParam: undefined as Cursor,
    getNextPageParam: nextCursor,
  })

/** Snapshots are immutable: cached forever per `n`. */
export const useRevision = (slug: string, ref: string, n: number | null) =>
  useQuery({
    queryKey: qk.revision(slug, ref, n ?? 0),
    queryFn: ({ signal }) => E.getRevision(slug, ref, n as number, { signal }),
    enabled: n !== null && n > 0,
    staleTime: Number.POSITIVE_INFINITY,
  })

// ---- edges and links ---------------------------------------------------------------------------------

export const useEdges = (slug: string, ref: string | undefined) =>
  useQuery({
    queryKey: qk.edges(slug, ref ?? ''),
    queryFn: ({ signal }) => E.getEdges(slug, ref as string, { signal }),
    enabled: !!ref,
  })

/** A link changes the edges, the map, the suggestions (they exclude linked items) and the dashboard's link line. */
function invalidateLinks(qc: QueryClient, slug: string) {
  for (const queryKey of [qk.edges(slug), qk.graph(slug), qk.related(slug), qk.dashboard(slug)]) {
    void qc.invalidateQueries({ queryKey })
  }
}

export function useAddEdge(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ ref, kind, to }: { ref: string; kind: RelationKind; to: string }) =>
      E.addEdge(slug, ref, { kind, to }),
    onSettled: (_r, _e, { kind }) => {
      invalidateLinks(qc, slug)
      if (kind === 'conflicts_with') void qc.invalidateQueries({ queryKey: qk.review(slug) })
    },
  })
}

export function useRemoveEdge(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (edgeId: string) => E.removeEdge(slug, edgeId),
    onSettled: () => {
      invalidateLinks(qc, slug)
      void qc.invalidateQueries({ queryKey: qk.review(slug) })
    },
  })
}

/**
 * The project map (`GET …/graph`); the previous graph stays on screen while a filter change loads, but never
 * across projects (another project's nodes must not show under this slug).
 */
export const useGraph = (slug: string, params: GraphParams = {}) =>
  useQuery({
    queryKey: qk.graph(slug, params),
    queryFn: ({ signal }) => E.getGraph(slug, params, { signal }),
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === slug ? prev : undefined),
  })

/** Suggested links of one item (`GET …/items/:ref/related`); idle without a ref. */
export const useRelated = (slug: string, ref: string | undefined, limit?: number) =>
  useQuery({
    queryKey: qk.related(slug, ref ?? '', limit),
    queryFn: ({ signal }) => E.getRelated(slug, ref as string, limit, { signal }),
    enabled: !!ref,
  })

export const useResolve = (slug: string, ref: string, from?: string) =>
  useQuery({
    queryKey: qk.resolve(slug, ref, from),
    queryFn: ({ signal }) => E.resolveRef(slug, ref, { signal }, from),
    retry: false,
  })

// ---- search ------------------------------------------------------------------------------------------

/** Keeps the previous results visible while the next query loads; idle for an empty `q`. */
export const useSearch = (slug: string, params: SearchParams) =>
  useQuery({
    queryKey: qk.search(slug, params),
    queryFn: ({ signal }) => E.search(slug, params, { signal }),
    enabled: params.q.trim().length > 0,
    placeholderData: keepPreviousData,
  })

// ---- review queue ------------------------------------------------------------------------------------

export const useReviewCounts = (slug: string | undefined) =>
  useQuery({
    queryKey: qk.reviewCounts(slug ?? ''),
    queryFn: ({ signal }) => E.getReviewCounts(slug as string, { signal }),
    enabled: !!slug,
  })

export const useReviewSection = <S extends ReviewSection>(slug: string, section: S) =>
  useInfiniteQuery({
    queryKey: qk.review(slug, section),
    queryFn: ({ pageParam, signal }) => E.listReviewSection(slug, section, { cursor: pageParam }, { signal }),
    initialPageParam: undefined as Cursor,
    getNextPageParam: (last: Page<ReviewRowOf[S]>) => nextCursor(last),
  })

export const useUndraftedDecisions = (slug: string) =>
  useQuery({
    queryKey: qk.undrafted(slug),
    queryFn: ({ signal }) => E.listUndraftedDecisions(slug, { signal }),
  })

// ---- link suggestions across linked projects (0.11) ---------------------------------------------------

export const useLinkSuggestions = (slug: string) =>
  useQuery({
    queryKey: qk.linkSuggestions(slug),
    queryFn: ({ signal }) => E.listLinkSuggestions(slug, 'open', { signal }),
  })

/** Link (with a kind) or dismiss; both take the row out of the queue, and a link adds an edge to the item pages. */
export function useDecideLinkSuggestion(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({
      id,
      how,
      kind,
    }: {
      id: string
      how: 'accept' | 'dismiss'
      kind?: LinkSuggestionKind
    }) => {
      if (how === 'accept') return E.acceptLinkSuggestion(slug, id, kind ?? 'refines')
      return E.dismissLinkSuggestion(slug, id)
    },
    onSettled: () => invalidateItemScope(qc, slug, { counts: true }),
  })
}

// ---- proposals from linked projects (0.11) ------------------------------------------------------------

export const useProposals = (slug: string) =>
  useQuery({
    queryKey: qk.proposals(slug),
    queryFn: ({ signal }) => E.listProposals(slug, undefined, { signal }),
  })

export const useProposal = (slug: string, n: number) =>
  useQuery({
    queryKey: qk.proposal(slug, n),
    queryFn: ({ signal }) => E.getProposal(slug, n, { signal }),
    enabled: n > 0,
  })

/** Accept or reject; both change the queue, and an accept adds an item. */
export function useDecideProposal(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({
      n,
      how,
      allow_duplicate,
    }: {
      n: number
      how: 'accept' | 'reject'
      allow_duplicate?: boolean
    }): Promise<{ item: { handle: string } | null }> => {
      if (how === 'accept') return E.acceptProposal(slug, n, allow_duplicate === true)
      await E.rejectProposal(slug, n)
      return { item: null }
    },
    onSettled: () => invalidateItemScope(qc, slug, { counts: true }),
  })
}

/** Identity of a review row: the edge id for conflicts, the pair id for duplicates, the handle otherwise. */
export function reviewRowKey(row: ReviewRowOf[ReviewSection]): string {
  if ('edge_id' in row) return row.edge_id
  if ('pair_id' in row) return row.pair_id
  return row.handle
}

/** Outcome callbacks of a review action. They run on the mutation itself, so they still fire when the
 * optimistic removal of the last row has unmounted the component that started it (a `mutate(…, {onSuccess})`
 * callback would be dropped then). */
export interface ReviewActionNotify<V, R> {
  onSuccess?: (data: R, vars: V) => void
  onError?: (error: Error, vars: V) => void
}

/**
 * Wrap any review-row action (verify, archive, restore, supersede, delete, remove relation…): the rows named
 * by `rowKeys` disappear from the section at once and come back if the call fails (web-ui.md §7).
 */
export function useReviewAction<V extends { rowKeys: string[] }, R = unknown>(
  slug: string,
  section: ReviewSection,
  run: (vars: V) => Promise<R>,
  notify: ReviewActionNotify<V, R> = {},
) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: run,
    onMutate: async ({ rowKeys }) => {
      const queryKey = qk.review(slug, section)
      await qc.cancelQueries({ queryKey })
      const prev = qc.getQueryData<InfiniteData<Page<ReviewRowOf[ReviewSection]>>>(queryKey)
      if (prev) {
        const hide = new Set(rowKeys)
        qc.setQueryData(queryKey, {
          ...prev,
          pages: prev.pages.map((p) => ({ ...p, items: p.items.filter((r) => !hide.has(reviewRowKey(r))) })),
        })
      }
      return { prev }
    },
    onSuccess: (data, vars) => notify.onSuccess?.(data, vars),
    onError: (e, vars, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.review(slug, section), ctx.prev)
      notify.onError?.(e, vars)
    },
    onSettled: () => invalidateItemScope(qc, slug, { counts: true }),
  })
}

type ReviewBulkVars = ReviewBulkBody & { rowKeys: string[] }

/** `review/bulk` with optimistic row removal; skipped items return with the refetch. */
export const useReviewBulk = (
  slug: string,
  section: ReviewSection,
  notify?: ReviewActionNotify<ReviewBulkVars, Awaited<ReturnType<typeof E.reviewBulk>>>,
) =>
  useReviewAction(
    slug,
    section,
    ({ action, refs }: ReviewBulkVars) => E.reviewBulk(slug, { action, refs }),
    notify,
  )

// ---- export / import ---------------------------------------------------------------------------------

export function useImportIntoProject(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ file, remapIds }: { file: File; remapIds: boolean }) =>
      E.importIntoProject(slug, file, remapIds),
    onSuccess: () => {
      invalidateItemScope(qc, slug, { counts: true })
      void qc.invalidateQueries({ queryKey: qk.audit(slug) })
      void qc.invalidateQueries({ queryKey: qk.project(slug) })
    },
  })
}

// ---- audit and jobs ----------------------------------------------------------------------------------

export const useProjectAudit = (slug: string, filters: Omit<AuditFilters, 'cursor'> = {}) =>
  useInfiniteQuery({
    queryKey: qk.audit(slug, filters),
    queryFn: ({ pageParam, signal }) =>
      E.listProjectAudit(slug, { ...filters, cursor: pageParam }, { signal }),
    initialPageParam: undefined as Cursor,
    getNextPageParam: nextCursor,
  })

export const useInstanceAudit = (filters: Omit<AuditFilters, 'cursor' | 'item'> = {}) =>
  useInfiniteQuery({
    queryKey: qk.instanceAudit(filters),
    queryFn: ({ pageParam, signal }) => E.listInstanceAudit({ ...filters, cursor: pageParam }, { signal }),
    initialPageParam: undefined as Cursor,
    getNextPageParam: nextCursor,
  })

/** The agent request log of a project (admins). */
export const useProjectRequests = (slug: string, filters: Omit<RequestFilters, 'cursor'> = {}) =>
  useInfiniteQuery({
    queryKey: qk.requests(slug, filters),
    queryFn: ({ pageParam, signal }) =>
      E.listProjectRequests(slug, { ...filters, cursor: pageParam }, { signal }),
    initialPageParam: undefined as Cursor,
    getNextPageParam: nextCursor,
  })

/** The request log's statistics of a project (admins): 14 days of the log, refetched every 60 s. */
export const useProjectRequestStats = (slug: string) =>
  useQuery({
    queryKey: qk.requestStats(slug),
    queryFn: ({ signal }) => E.getProjectRequestStats(slug, { signal }),
    refetchInterval: 60_000,
  })

/** Polls every 5 s while a re-embed runs (`embedding.target` set), web-ui.md §3. */
export const useProjectJobs = (slug: string, enabled = true) =>
  useQuery({
    queryKey: qk.jobs(slug),
    queryFn: ({ signal }) => E.getProjectJobs(slug, { signal }),
    enabled,
    refetchInterval: (q) => (q.state.data?.embedding.target ? 5_000 : false),
  })

export const useInstanceJobs = () =>
  useQuery({ queryKey: qk.adminJobs(), queryFn: ({ signal }) => E.getInstanceJobs({ signal }) })

/** The instance status page; refreshed every 15 s while open. */
export const useInstanceStatus = () =>
  useQuery({
    queryKey: qk.adminStatus(),
    queryFn: ({ signal }) => E.getInstanceStatus({ signal }),
    refetchInterval: 15_000,
  })

/** `/admin/usage`: request-log aggregates and host samples; heavier than status, so every 60 s (paused in hidden tabs). */
export const useInstanceUsage = (range: UsageRange) =>
  useQuery({
    queryKey: qk.adminUsage(range),
    queryFn: ({ signal }) => E.getInstanceUsage(range, { signal }),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  })

/**
 * The sidebar's "Update available" notice (instance admins only: `enabled`). The server caches its update check
 * for hours, so an hourly poll is plenty; this never touches the status page's heavy queries.
 */
export const useUpdateInfo = (enabled: boolean) =>
  useQuery({
    queryKey: qk.adminUpdate(),
    queryFn: ({ signal }) => E.getUpdateInfo({ signal }),
    enabled,
    staleTime: 60 * 60_000,
    refetchInterval: 60 * 60_000,
  })

/**
 * `/admin/status`: the same answer as the sidebar's notice (one cache entry), but fresh on every visit and
 * every minute, because it also says whether the one-click update can start and how the last one ended.
 */
export const useUpdateStatus = () =>
  useQuery({
    queryKey: qk.adminUpdate(),
    queryFn: ({ signal }) => E.getUpdateInfo({ signal }),
    staleTime: 0,
    refetchInterval: 60_000,
  })

/**
 * The run alone, for a status page opened while an update's maintenance gate is on: `/status/update` answers
 * 503 then, `/status/update/run` still answers. Asked only while the fuller answer fails.
 */
export const useOpenUpdateRun = (enabled: boolean) =>
  useQuery({
    queryKey: [...qk.updateRun(), 'on-load'],
    queryFn: ({ signal }) => E.getUpdateRun({ signal }),
    enabled,
    retry: false,
    staleTime: 0,
    refetchInterval: 15_000,
  })

/** Start the one-click update (IA, cookie only); the caller opens the progress dialog with the run. */
export const useStartUpdate = () => useMutation({ mutationFn: (version: string) => E.startUpdate(version) })

/**
 * Polls `GET /status/update/run` while an update runs. The server restarts in the middle of it, so a failed
 * poll is expected: the dialog keeps the last answer and the poll goes on (no retry of its own).
 */
export const useUpdateRun = (enabled: boolean, intervalMs = 2_000) =>
  useQuery({
    queryKey: qk.updateRun(),
    queryFn: ({ signal }) => E.getUpdateRun({ signal }),
    enabled,
    refetchInterval: intervalMs,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  })

/** Polls `/healthz` while the server is being replaced; `data` is null while nothing answers. */
export const useHealth = (enabled: boolean, intervalMs = 2_000) =>
  useQuery({
    queryKey: qk.health(),
    queryFn: ({ signal }) => E.getHealth({ signal }),
    enabled,
    refetchInterval: intervalMs,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  })

export function useRunJob() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (name: string) => E.runJob(name),
    onSettled: () => qc.invalidateQueries({ queryKey: qk.adminJobs() }),
  })
}

// ---- backups, restore, export tasks (IA, cookie only; api.md §13) ----------------------------------------

/**
 * The backups page: status, settings and list. Refreshed every 30 s, every 3 s while a backup, verify or
 * restore runs (`status.running`) or `fast` is set (a manual backup was just started).
 */
export const useBackups = (fast = false) =>
  useQuery({
    queryKey: qk.backups(),
    queryFn: ({ signal }) => E.getBackups({ signal }),
    refetchInterval: (q) => (fast || q.state.data?.status.running ? 3_000 : 30_000),
  })

export function usePutBackupSettings() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: BackupSettings) => E.putBackupSettings(body),
    onSuccess: ({ settings, next_due_at }) => {
      qc.setQueryData<BackupListResponse>(qk.backups(), (old) =>
        old ? { ...old, settings, status: { ...old.status, next_due_at } } : old,
      )
      void qc.invalidateQueries({ queryKey: qk.backups() })
    },
  })
}

const refreshBackups = (qc: QueryClient) => qc.invalidateQueries({ queryKey: qk.backups() })

export function useStartBackup() {
  const qc = useQueryClient()
  return useMutation({ mutationFn: () => E.startBackup(), onSettled: () => refreshBackups(qc) })
}
export function usePinBackup() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, pinned }: { id: string; pinned: boolean }) => E.patchBackup(id, { pinned }),
    onSettled: () => refreshBackups(qc),
  })
}
export function useDeleteBackup() {
  const qc = useQueryClient()
  return useMutation({ mutationFn: (id: string) => E.deleteBackup(id), onSettled: () => refreshBackups(qc) })
}
export function useVerifyBackup() {
  const qc = useQueryClient()
  return useMutation({ mutationFn: (id: string) => E.verifyBackup(id), onSettled: () => refreshBackups(qc) })
}

/** Step 1 of a full restore: checks the bundle and hands out the confirmation token. Never cached. */
export const usePrepareRestore = () => useMutation({ mutationFn: (id: string) => E.prepareRestore(id) })
export const useStartRestore = () =>
  useMutation({
    mutationFn: ({ id, ...body }: { id: string; token: string; password: string; phrase: string }) =>
      E.startRestore(id, body),
  })

/**
 * Polls `GET /backups/restore-status` every 2 s while `enabled`. The server answers 503 `maintenance` on every
 * other route and goes away for a moment at the end: a failed poll keeps the last answer (`data`) and the poll
 * simply goes on (no retry of its own, the interval is the retry).
 */
export const useRestoreStatus = (enabled: boolean, intervalMs = 2_000) =>
  useQuery({
    queryKey: qk.restoreStatus(),
    queryFn: ({ signal }) => E.getRestoreStatus({ signal }),
    enabled,
    refetchInterval: intervalMs,
    refetchIntervalInBackground: true,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  })

export const useBackupProjects = (id: string | null) =>
  useQuery({
    queryKey: qk.backupProjects(id ?? ''),
    queryFn: ({ signal }) => E.listBackupProjects(id as string, { signal }),
    enabled: !!id,
  })

export function useRestoreBackupProject(backupId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ projectId, ...body }: { projectId: string } & ProjectRestoreRequest) =>
      E.restoreBackupProject(backupId, projectId, body),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: qk.projects() })
      void qc.invalidateQueries({ queryKey: qk.backupProjects(backupId) })
      if (r.mode === 'overwrite') {
        void qc.invalidateQueries({ queryKey: qk.project(r.project.slug) })
        invalidateItemScope(qc, r.project.slug, { counts: true })
        void qc.invalidateQueries({ queryKey: qk.audit(r.project.slug) })
      }
    },
  })
}

/** Open (queued or running) tasks are polled every 5 s (`EXPORT_TASK_POLL_MS`), a list without any is not. */
const hasOpenTask = (items: ExportTaskJson[] | undefined) =>
  items?.some((t) => t.status === 'queued' || t.status === 'running') ?? false

export const useProjectExports = (slug: string) =>
  useQuery({
    queryKey: qk.exportTasks(slug),
    queryFn: ({ signal }) => E.listProjectExports(slug, { signal }),
    refetchInterval: (q) => (hasOpenTask(q.state.data?.items) ? 5_000 : false),
  })

export function useCreateProjectExport(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => E.createProjectExport(slug),
    onSettled: () => qc.invalidateQueries({ queryKey: qk.exportTasks(slug) }),
  })
}
export function useDeleteExportTask(slug: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => E.deleteExportTask(id),
    onSettled: () => qc.invalidateQueries({ queryKey: qk.exportTasks(slug) }),
  })
}
/** "Download Markdown" from a backup: queues a task; the result is the same download link of the task list. */
export const useCreateBackupExport = (backupId: string) =>
  useMutation({
    mutationFn: (projectId: string) => E.createBackupProjectExport(backupId, projectId),
  })

/** One task (a Markdown zip made from a backup): polled every 5 s until it is ready, failed or expired. */
export const useExportTask = (id: string | null) =>
  useQuery({
    queryKey: qk.exportTask(id ?? ''),
    queryFn: ({ signal }) => E.getExportTask(id as string, { signal }),
    enabled: !!id,
    refetchInterval: (q) => (q.state.data && !hasOpenTask([q.state.data.task]) ? false : 5_000),
  })

// ---- embedding providers and models (0.10; embedding-providers.md sections 10.2 and 11) ------------------

/** The admin Embedding page's data (IA). Not polled: only writes and the open pulls refresh it. */
export const useEmbeddingConfig = (enabled = true) =>
  useQuery({
    queryKey: qk.embeddingConfig(),
    queryFn: ({ signal }) => E.getEmbeddingConfig({ signal }),
    enabled,
  })

/** The models a project admin may choose, for the settings picker (any signed-in user). */
export const useEnabledModels = (enabled = true) =>
  useQuery({
    queryKey: qk.instanceModels(),
    queryFn: ({ signal }) => E.listEnabledEmbeddingModels({ signal }),
    enabled,
    staleTime: 60_000,
  })

export const isOpenPull = (p: Pick<PullJson, 'status'>) => p.status === 'queued' || p.status === 'running'

/**
 * The pages that show what a pull changes: model states, the Status page, the settings picker, and the Pulls tab's
 * list (the open-pulls query itself is left alone: this runs inside its fetch).
 */
function refreshEmbeddingViews(qc: QueryClient) {
  void qc.invalidateQueries({ queryKey: qk.embeddingConfig() })
  void qc.invalidateQueries({
    queryKey: qk.embeddingPulls(),
    predicate: (q) => (q.queryKey[2] as EmbeddingPullFilters | undefined)?.open !== true,
  })
  void qc.invalidateQueries({ queryKey: qk.adminStatus() })
  void qc.invalidateQueries({ queryKey: qk.instanceModels() })
}

/**
 * The queued and running Ollama pulls (`GET /embedding/pulls?open=true`, the light endpoint). Polls every 2 s
 * while one is open and stops when none is; when a pull ends, the config, the Status page, the picker and the
 * Pulls tab's list are refreshed (the model's state leaves `pulling`, the row gets its outcome).
 */
export function useOpenPulls(enabled = true) {
  const qc = useQueryClient()
  const key = qk.embeddingPulls({ open: true })
  return useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => {
      const before = qc.getQueryData<PullsResponse>(key)?.items.filter(isOpenPull) ?? []
      const next = await E.listEmbeddingPulls({ open: true }, { signal })
      const still = new Set(next.items.filter(isOpenPull).map((p) => p.id))
      if (before.some((p) => !still.has(p.id))) refreshEmbeddingViews(qc)
      return next
    },
    enabled,
    staleTime: 0,
    refetchInterval: (q) => (q.state.data?.items.some(isOpenPull) ? 2_000 : false),
    refetchIntervalInBackground: false,
  })
}

/** The Pulls tab: the newest 50 pulls (not polled; `useOpenPulls` follows the running ones). */
export const useEmbeddingPulls = (filters: { provider?: string } = {}) =>
  useQuery({
    queryKey: qk.embeddingPulls(filters),
    queryFn: ({ signal }) => E.listEmbeddingPulls(filters, { signal }),
  })

/** The Failures tab, "Load more" by cursor. */
export const useEmbeddingFailures = (filters: Omit<EmbeddingFailureFilters, 'cursor'> = {}) =>
  useInfiniteQuery({
    queryKey: qk.embeddingFailures(filters),
    queryFn: ({ pageParam, signal }) =>
      E.listEmbeddingFailures({ ...filters, cursor: pageParam }, { signal }),
    initialPageParam: undefined as Cursor,
    getNextPageParam: nextCursor,
  })

/**
 * After a config write: the admin page, the Status page, the project lists and every project (a default or a
 * disabled model re-targets them), and the settings picker.
 */
function refreshEmbeddingConfig(qc: QueryClient) {
  void qc.invalidateQueries({ queryKey: qk.embedding() })
  void qc.invalidateQueries({ queryKey: qk.adminStatus() })
  void qc.invalidateQueries({ queryKey: qk.projects() })
  void qc.invalidateQueries({ queryKey: qk.anyProject() })
  void qc.invalidateQueries({ queryKey: qk.instanceModels() })
}

/** Lays a provider answer over the cached config, so the card shows it before the refetch lands. */
function putProvider(qc: QueryClient, provider: ProviderJson) {
  qc.setQueryData<EmbeddingConfigResponse>(qk.embeddingConfig(), (old) =>
    old ? { ...old, providers: old.providers.map((p) => (p.id === provider.id ? provider : p)) } : old,
  )
}

export function useCreateEmbeddingProvider() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: ProviderCreateRequest) => E.createEmbeddingProvider(body),
    onSuccess: () => refreshEmbeddingConfig(qc),
  })
}

export function usePatchEmbeddingProvider() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: ProviderPatchRequest }) =>
      E.patchEmbeddingProvider(id, body),
    onSuccess: (provider) => {
      putProvider(qc, provider)
      refreshEmbeddingConfig(qc)
    },
  })
}

export function useDeleteEmbeddingProvider() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => E.deleteEmbeddingProvider(id),
    onSuccess: () => refreshEmbeddingConfig(qc),
  })
}

/** "Test connection". A test of the saved config updates the provider's status, so the config is refreshed. */
export function useTestEmbeddingProvider() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, body = {} }: { id: string; body?: ProviderTestRequest }) =>
      E.testEmbeddingProvider(id, body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.embeddingConfig() }),
  })
}

/** Ollama "Check now": the answer is the provider with fresh `status` and `ollama`. */
export function useProbeEmbeddingProvider() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => E.probeEmbeddingProvider(id),
    onSuccess: (provider) => {
      putProvider(qc, provider)
      void qc.invalidateQueries({ queryKey: qk.adminStatus() })
    },
  })
}

/** Ollama "Pull again": the open pulls list starts polling. */
export function useStartEmbeddingPull() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ provider, model }: { provider: string; model: string }) =>
      E.startEmbeddingPull(provider, model),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.embeddingPulls() })
      refreshEmbeddingViews(qc)
    },
  })
}

/** "Add model": the server test-embeds first (422 `test_failed`), so this can take a minute. */
export function useCreateEmbeddingModel() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: ModelCreateRequest) => E.createEmbeddingModel(body),
    onSuccess: (model) => {
      if (model.state === 'pulling') void qc.invalidateQueries({ queryKey: qk.embeddingPulls() })
      refreshEmbeddingConfig(qc)
    },
  })
}

export function usePatchEmbeddingModel() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: ModelPatchBody }) => E.patchEmbeddingModel(id, body),
    onSuccess: () => refreshEmbeddingConfig(qc),
  })
}

export function useAcceptEmbeddingModelDigest() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => E.acceptEmbeddingModelDigest(id),
    onSuccess: () => refreshEmbeddingConfig(qc),
  })
}

export function useDeleteEmbeddingModel() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => E.deleteEmbeddingModel(id),
    onSuccess: () => refreshEmbeddingConfig(qc),
  })
}

/** A provider's default model. A `dry_run` writes nothing, so it refreshes nothing either. */
export function useSetProviderDefaultModel() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: ProviderDefaultModelBody }) =>
      E.putProviderDefaultModel(id, body),
    onSuccess: (res, { body }) => {
      if (body.dry_run) return
      putProvider(qc, res.provider)
      refreshEmbeddingConfig(qc)
    },
  })
}

/** The instance default model. */
export function useSetEmbeddingDefault() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (model: string) => E.putEmbeddingDefault(model),
    onSuccess: () => {
      refreshEmbeddingConfig(qc)
      void qc.invalidateQueries({ queryKey: qk.instance() })
    },
  })
}

/** "Retry selected" / "Retry all of this model": the failures list, health and pending counts change. */
export function useRetryEmbedding() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: EmbeddingRetryBody) => E.retryEmbedding(body),
    onSuccess: () => refreshEmbeddingConfig(qc),
  })
}

/** "Re-encrypt": moves the secrets on the previous key to the current one. */
export function useRekeyEmbeddingSecrets() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => E.rekeyEmbeddingSecrets(),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.embeddingConfig() }),
  })
}

// ---- the AI judge ----------------------------------------------------------------------------------------------

/** The admin AI judge page's data (IA). */
export const useJudgeConfig = (enabled = true) =>
  useQuery({
    queryKey: qk.judgeConfig(),
    queryFn: ({ signal }) => E.getJudgeConfig({ signal }),
    enabled,
  })

/** Where item text would go and whether a provider is usable: the project settings' judge switch (any user). */
export const useJudgeStatus = (enabled = true) =>
  useQuery({
    queryKey: qk.judgeStatus(),
    queryFn: ({ signal }) => E.getJudgeStatus({ signal }),
    enabled,
    staleTime: 30_000,
  })

export function usePutJudgeProvider() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: JudgeProviderPutRequest) => E.putJudgeProvider(body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.judge() }),
  })
}

export function usePutJudgeSettings() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: JudgeSettings) => E.putJudgeSettings(body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.judge() }),
  })
}

export function useTestJudge() {
  return useMutation({ mutationFn: (body: JudgeTestRequest = {}) => E.testJudge(body) })
}
