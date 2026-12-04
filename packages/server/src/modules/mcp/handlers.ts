/**
 * The nine tool handlers (docs/design/mcp.md sections 5 to 8). Each one turns its validated input into
 * calls of the items and search services (the business rules live there: dedupe, OCC, scope resolution,
 * shared read-only, mirrored items, audit with `via='mcp'` and the client name) and formats the result as
 * the documented text. Role checks run on every call (roles can change mid-session). Every call is recorded
 * in the request log (ADR-0018); a handler notes what it read or wrote in its `RequestNote`.
 */
import type { CallToolResult } from '@modelcontextprotocol/server'
import { EDGE_KINDS, type RelatedItem, spaces } from '@spoor/shared'
import type { Logger } from 'pino'
import type { z } from 'zod'
import { type AuthContext, actorLabel, type LinkedProject, linksAsUsable } from '../../lib/auth-context.js'
import { ApiError, loggableError } from '../../lib/errors.js'
import type { Space } from '../../ports.js'
import { assertCan, bearerPrincipal } from '../auth/index.js'
import {
  type ActiveSkill,
  type Caller,
  handleOf,
  type ItemService,
  isForeign,
  itemHandle,
  type LoadedItem,
  markedHandle,
  type NearDuplicate,
  type RefusedDuplicate,
  viewOf,
} from '../items/index.js'
import type { ProposalInput, ProposalService } from '../proposals/index.js'
import { common, type RequestLog, type RequestNote } from '../requests/index.js'
import {
  type ContextService,
  formatSearchResults,
  type SearchService,
  searchHitHandle,
} from '../search/index.js'
import {
  apiErrorText,
  duplicateText,
  errorText,
  FRAMING_LINE,
  fail,
  foreignLine,
  getItemText,
  graphBlock,
  type LinkView,
  noteLines,
  ok,
  type RelatedView,
  relatedLine,
  similarLine,
  tagOf,
} from './format.js'
import type {
  contextInput,
  decideInput,
  docWriteInput,
  getInput,
  relateInput,
  rememberInput,
  searchInput,
  supersedeInput,
  ToolName,
  verifyInput,
} from './tools.js'
import { READ_TOOLS } from './tools.js'

export interface McpServices {
  items: ItemService
  search: SearchService
  context: ContextService
  logger: Logger
  /** Files proposals into linked projects; absent in unit tests of a single handler. */
  proposals?: ProposalService
  /** The request log; absent in unit tests of a single handler. */
  requests?: RequestLog
  /**
   * The active skills of a project (ADR-0044), read per call: `spoor_get` frames a skill as instructions only
   * when it is one of them. Absent in unit tests: every live skill then counts as active.
   */
  activeSkills?: (projectId: string) => Promise<ActiveSkill[]>
}

/** `authInfo.extra` of every MCP request (mcp.md section 2 step 6). Handlers read only this. */
export interface McpAuthExtra {
  userId: string | null
  tokenId: string
  projectId: string
  sharedProjectId: string | null
  role: AuthContext['role']
  actorLabel: string
  /** The linked providers this token may read, as computed for this request (ADR-0012). */
  linked: LinkedProject[]
  /** The request's AuthContext, with `clientName` = the client label (the session's, or the request's own). */
  auth: AuthContext & { project: NonNullable<AuthContext['project']> }
  requestId: string
}

/** The part of the SDK's handler context (`ServerContext`) the tools read: the request's `authInfo`. */
export interface ToolExtra {
  http?: { authInfo?: { extra?: Record<string, unknown> } }
}

export function authExtraOf(extra: ToolExtra): McpAuthExtra {
  const x = extra.http?.authInfo?.extra as McpAuthExtra | undefined
  if (!x?.auth?.project) throw new Error('MCP tool called without authInfo')
  return x
}

/** Builds the `authInfo.extra` for one request. */
export function buildAuthExtra(
  auth: AuthContext & { project: NonNullable<AuthContext['project']> },
  sharedProjectId: string | null,
  requestId: string,
): McpAuthExtra {
  return {
    userId: auth.user?.id ?? null,
    tokenId: auth.tokenId as string,
    projectId: auth.project.id,
    sharedProjectId,
    role: auth.role,
    actorLabel: actorLabel(auth),
    linked: auth.linked ?? [],
    auth,
    requestId,
  }
}

const callerOf = (x: McpAuthExtra): Caller => ({
  ctx: x.auth,
  via: 'mcp',
  project: { id: x.auth.project.id, slug: x.auth.project.slug, kind: x.auth.project.kind },
})

/** `forbidden_role` for a viewer or a read-only token (mcp.md section 6). The token's project is never `_shared`. */
const assertWriter = (x: McpAuthExtra) =>
  assertCan(bearerPrincipal(x.auth, 'mcp'), 'item.write', { shared: false })

/** Related items shown after a write (`related:`) and in spoor_get (`see also:`), contract §6. */
const RELATED_SHOWN = 3

const relatedView = (r: RelatedItem): RelatedView => ({
  handle: r.item.handle,
  title: r.item.title,
  space: r.item.space,
  type: r.item.type,
  provenance: r.item.provenance,
  cos: r.cos,
})

/**
 * Up to three related unlinked items of `item` (ADR-0022), or `null` while it has no vector. `item` given by
 * id is loaded first (after an update). A failing load or lookup is logged and gives `null`: it never fails
 * the tool call, whose write is already committed.
 */
async function relatedOf(
  s: McpServices,
  caller: Caller,
  item: LoadedItem | string,
  note: RequestNote,
  excludeIds: string[] = [],
): Promise<RelatedView[] | null> {
  try {
    const row = typeof item === 'string' ? await s.items.load(caller, item, 'read') : item
    const res = await s.items.relatedByProbe(caller, { item: row, excludeIds }, RELATED_SHOWN)
    if (res.note) return null
    // a linked provider's handle and title shown here is a read of it: its own request-log row, handles only
    const bySlug = new Map((caller.ctx.linked ?? []).map((l) => [l.slug, l.projectId]))
    const reads: { projectId: string; handles: string[] }[] = []
    for (const r of res.items) {
      const at = r.item.handle.indexOf(':')
      const projectId = at > 0 ? bySlug.get(r.item.handle.slice(0, at)) : undefined
      if (projectId) reads.push({ projectId, handles: [r.item.handle.slice(at + 1)] })
    }
    addProviderReads(note, reads)
    return res.items.map(relatedView)
  } catch (err) {
    const id = typeof item === 'string' ? item : item.id
    s.logger.warn({ err: loggableError(err), item: id }, 'related items lookup failed')
    return null
  }
}

/**
 * The `related:` line after a committed write (contract §6 i) of the item with handle `from`; counts the hint
 * in the request note.
 */
async function relatedHint(
  s: McpServices,
  caller: Caller,
  from: string,
  item: LoadedItem | string,
  excludeIds: string[],
  note: RequestNote,
): Promise<string[]> {
  const related = await relatedOf(s, caller, item, note, excludeIds)
  if (related === null) return []
  note.data = { ...note.data, related: related.length }
  const line = relatedLine(from, related)
  return line ? [line] : []
}

/**
 * The `note: similar to` line of a create saved next to a similar item (ADR-0025); counts it in the request note.
 * That item is left out of the `related:` line (`similarId`).
 */
function similarLines(
  similar: NearDuplicate | null,
  space: Space,
  from: string,
  note: RequestNote,
): string[] {
  if (!similar) return []
  note.data = { ...note.data, similar: similar.handle, similar_values_differ: similar.values !== null }
  return [similarLine({ ...similar, space }, from)]
}

/** Request-log data of a refused create: which item, how close, and whether it was the same text or a near-copy. */
const duplicateData = (d: RefusedDuplicate) => ({
  duplicate: d.handle,
  match: d.match,
  cos: Number(d.cos.toFixed(4)),
})

const similarId = (res: { similar: NearDuplicate | null }): string[] => (res.similar ? [res.similar.id] : [])

type Relation = NonNullable<z.output<typeof rememberInput>['relations']>[number]

/**
 * Resolve a create's `relations` up front (the service resolves them again in its transaction): the targets
 * for the `note: linked` echo, each distinct (kind, target) once, as the service writes them.
 */
/**
 * A target in a linked project was read to resolve it: the provider's own request-log row, handles only (the same
 * row as for spoor_relate). Shared by the create and the update paths of the write tools that take `relations`.
 */
function noteProviderReads(caller: Caller, targets: readonly { to: LoadedItem }[], note: RequestNote): void {
  const view = viewOf(caller.project, true)
  const byProject = new Map<string, Set<string>>()
  for (const r of targets) {
    if (!isForeign(r.to, view)) continue
    const handles = byProject.get(r.to.projectId) ?? new Set<string>()
    handles.add(handleOf(r.to, { projectId: r.to.projectId, projectIsShared: false }))
    byProject.set(r.to.projectId, handles)
  }
  addProviderReads(
    note,
    [...byProject].map(([projectId, handles]) => ({ projectId, handles: [...handles] })),
  )
}

/** Merge provider reads into the request note: one entry per provider, each handle once. */
function addProviderReads(
  note: RequestNote,
  reads: readonly { projectId: string; handles: string[] }[],
): void {
  if (reads.length === 0) return
  const merged = new Map((note.providers ?? []).map((p) => [p.projectId, new Set(p.handles)]))
  for (const r of reads) {
    const set = merged.get(r.projectId) ?? new Set<string>()
    for (const h of r.handles) set.add(h)
    merged.set(r.projectId, set)
  }
  note.providers = [...merged].map(([projectId, handles]) => ({ projectId, handles: [...handles] }))
}

async function createRelations(
  s: McpServices,
  caller: Caller,
  relations: Relation[] | undefined,
  note: RequestNote,
) {
  if (!relations?.length) return []
  const targets = await s.items.relationTargets(caller, relations)
  noteProviderReads(caller, targets, note)
  const seen = new Set<string>()
  return targets.filter((r) => {
    const key = `${r.kind}:${r.to.id}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const linkedLines = (caller: Caller, rels: readonly { kind: string; to: LoadedItem }[]) =>
  rels.map((r) => `note: linked ${r.kind}→${handleOf(r.to, viewOf(caller.project, true))}`)

type Handler<S extends z.ZodType> = (
  args: z.output<S>,
  x: McpAuthExtra,
  note: RequestNote,
) => Promise<CallToolResult | string>

const isReadTool = (name: ToolName) => (READ_TOOLS as readonly string[]).includes(name)

/**
 * Wrap a handler: expected failures (`ApiError`) become `ERR <code>` results, anything else is logged and
 * reported as `ERR internal: request <id> failed` (mcp.md section 4). With `requests`, the call is then
 * recorded in the request log with its outcome (`ok` or the error code) and duration.
 */
export function guarded<S extends z.ZodType>(
  name: ToolName,
  logger: Logger,
  fn: Handler<S>,
  hints: Partial<Record<string, string>> = {},
  requests?: RequestLog,
) {
  return async (args: z.output<S>, extra: ToolExtra): Promise<CallToolResult> => {
    let requestId = 'unknown'
    let x: McpAuthExtra | undefined
    const note: RequestNote = {}
    const start = performance.now()
    let outcome = 'ok'
    try {
      x = authExtraOf(extra)
      requestId = x.requestId
      const r = await fn(args, x, note)
      const res = typeof r === 'string' ? ok(r) : r
      if (res.isError) outcome = 'error'
      return res
    } catch (err) {
      if (err instanceof ApiError) {
        outcome = err.code
        return fail(apiErrorText(err, hints))
      }
      outcome = 'internal'
      logger.error({ err: loggableError(err), request_id: requestId, tool: name }, 'mcp tool failed')
      return fail(errorText('internal', `request ${requestId} failed`))
    } finally {
      if (requests && x) {
        await requests.record({
          auth: x.auth,
          kind: isReadTool(name) ? 'read' : 'write',
          surface: 'mcp',
          operation: name,
          note,
          outcome,
          durationMs: performance.now() - start,
        })
      }
    }
  }
}

// ---- read tools -----------------------------------------------------------------------------------------

export function contextTool(s: McpServices): Handler<typeof contextInput> {
  return async (a, x, note) => {
    note.query = a.query
    note.data = { files: a.files, budget: a.budget, include_shared: a.include_shared }
    const res = await s.context.build({
      projectId: x.projectId,
      budget: a.budget,
      query: a.query ?? null,
      files: a.files ?? [],
      includeShared: a.include_shared,
      // a token below editor cannot propose: the digest says read only
      linked: linksAsUsable(x.linked, x.role),
    })
    note.handles = res.items
    if (res.providers.length > 0) note.providers = res.providers
    return res.text.replace(/\n$/, '')
  }
}

export function searchTool(s: McpServices): Handler<typeof searchInput> {
  return async (a, x, note) => {
    note.query = a.query
    note.space = a.space ?? null
    note.memoryType = a.type ?? null
    note.data = { tags: a.tags, limit: a.limit, ...(a.project ? { project: a.project } : {}) }
    const res = await s.search.search({
      projectId: x.projectId,
      query: a.query,
      spaces: a.space ? [a.space] : undefined,
      type: a.type ?? null,
      tags: a.tags ?? [],
      limit: a.limit,
      includeShared: a.include_shared,
      includeInactive: a.include_inactive,
      linked: x.linked,
      project: a.project,
    })
    note.handles = res.hits.map(searchHitHandle)
    // the provider's own row: the project was searched; the handles of its hits as it writes them
    if (res.searched.length > 0) {
      note.providers = res.searched.map((p) => ({
        projectId: p.projectId,
        handles: res.hits.filter((h) => h.linkedSlug === p.slug).map((h) => itemHandle(h, false)),
      }))
    }
    return formatSearchResults(a.query, res, foreignLine)
  }
}

export function getTool(s: McpServices): Handler<typeof getInput> {
  return async (a, x, note) => {
    const caller = callerOf(x)
    const view = viewOf(caller.project, x.linked.length > 0)
    const blocks: string[] = []
    const found: string[] = []
    const rows: LoadedItem[] = []
    const providerHandles = new Map<string, string[]>()
    // read at most once per call, and only when a skill is asked for
    let activeIds: Set<string> | null | undefined
    const skillActive = async (row: LoadedItem): Promise<boolean> => {
      if (activeIds === undefined) {
        activeIds = s.activeSkills
          ? new Set((await s.activeSkills(caller.project.id)).map((k) => k.row.id))
          : null
      }
      return activeIds === null ? row.lifecycle === 'active' : activeIds.has(row.id)
    }
    for (const ref of a.ids) {
      let row: LoadedItem
      try {
        row = await s.items.load(caller, ref, 'read')
      } catch (err) {
        if (err instanceof ApiError && ['not_found', 'ambiguous_id'].includes(err.code)) {
          blocks.push(`=== ${ref}\n${apiErrorText(err)}`)
          continue
        }
        throw err
      }
      // an item of a linked project: reference only, never active, nothing written to the provider's rows
      const foreign = isForeign(row, view)
      if (foreign) {
        const own = handleOf(row, { projectId: row.projectId, projectIsShared: false })
        providerHandles.set(row.projectId, [...(providerHandles.get(row.projectId) ?? []), own])
      }
      // links on a shared item are limited to shared items and the caller's own project (mcp.md section 6)
      const edges = await s.items.edges(caller, foreign ? ref : row.id, [caller.project.id])
      const links: LinkView[] = [
        ...edges.outgoing.map((e) => ({
          kind: e.kind,
          direction: 'out' as const,
          other: e.other?.handle ?? null,
          title: e.other?.title ?? null,
          provenance: e.other?.provenance ?? null,
          ref: 'dst_ref' in e ? (e.dst_ref as string | null) : null,
          ...('no_access' in e ? { noAccess: true } : {}),
        })),
        ...edges.incoming.map((e) => ({
          kind: e.kind,
          direction: 'in' as const,
          other: e.other?.handle ?? null,
          title: e.other?.title ?? null,
          provenance: e.other?.provenance ?? null,
        })),
      ]
      // related items and the map walk are the caller's own project; a foreign item has neither (later slices)
      const seeAlso = foreign ? [] : ((await relatedOf(s, caller, row, note)) ?? [])
      let graph: string | null = null
      if (a.depth > 0 && !foreign) {
        // the focus walk with the map's default filters (contract §6 v)
        const g = await s.items.graph(
          caller,
          {
            spaces: [...spaces],
            kinds: [...EDGE_KINDS],
            lifecycle: ['active', 'stale'],
            include_superseded: false,
            unlinked: false,
            focus: row.id,
            depth: a.depth as 1 | 2,
          },
          [caller.project.id],
        )
        graph = graphBlock(row.id, a.depth, g)
      }
      blocks.push(
        getItemText(
          {
            id: row.id,
            space: row.space,
            title: row.title,
            tags: row.tags,
            anchors: row.anchors,
            type: row.type,
            confidence: row.confidence,
            status: row.status,
            adrNumber: row.adrNumber,
            decidedOn: row.decidedOn,
            extras: row.frontmatter,
            markedHandle: markedHandle(row, view),
            handle: handleOf(row, view),
            revision: row.revision,
            slug: row.slug,
            body: row.body,
            lifecycle: row.lifecycle,
            pinned: row.pinned,
            lastVerifiedAt: row.lastVerifiedAt,
            expiresAt: row.expiresAt,
            sourcePath: row.sourcePath,
            ...(foreign ? { foreignSlug: row.projectSlug } : {}),
            ...(row.space === 'skills' ? { skillActive: foreign ? false : await skillActive(row) } : {}),
          },
          links,
          { offset: a.offset, maxChars: a.max_chars },
          { seeAlso, graph },
        ),
      )
      found.push(row.id)
      rows.push(row)
    }
    note.handles = rows.map((r) => handleOf(r, view))
    addProviderReads(
      note,
      [...providerHandles].map(([projectId, handles]) => ({ projectId, handles })),
    )
    note.space = common(rows.map((r) => r.space))
    note.memoryType = common(rows.map((r) => r.type))
    if (a.depth > 0) note.data = { depth: a.depth }
    if (found.length === 0) note.outcome = 'not_found'
    // a foreign item is never touched: reading it writes nothing to the provider's rows
    await s.items.touchUsed(rows.filter((r) => !isForeign(r, view)).map((r) => r.id))
    const text = [FRAMING_LINE, ...blocks].join('\n')
    return found.length === 0 ? fail(text) : ok(text)
  }
}

// ---- write tools ----------------------------------------------------------------------------------------

/**
 * `project=<slug>` on a write tool (0.11): file a proposal in the linked project instead of writing. The reply says in
 * plain words that nothing is stored, who must accept, the link to give to the user, and that the user is told.
 */
async function proposeInto(
  s: McpServices,
  x: McpAuthExtra,
  note: RequestNote,
  op: 'remember' | 'decide',
  slug: string,
  input: ProposalInput,
): Promise<string> {
  assertWriter(x)
  if (!s.proposals) throw new Error('proposals are not available')
  note.data = { ...note.data, propose: slug }
  const filed = await s.proposals.file(x.auth, slug, op, input)
  // the provider's own request-log row: the proposal handle only, no text
  note.providers = [{ projectId: filed.projectId, handles: [`P${filed.number}`] }]
  const where = filed.url
    ? `open ${filed.url}`
    : `open ${filed.path} on the Spoor server (no public URL is configured, so only the path is known)`
  return [
    `PROPOSED ${slug}#P${filed.number} [${op === 'decide' ? 'dec' : 'mem'}]: NOT stored yet. A human of ${slug} must accept it first.`,
    `note: review link: ${filed.url ?? filed.path}`,
    `note: tell the user now: pass on this message and the link (${where}); it waits there for 30 days`,
    `note: ids in relations were read in ${slug}, not in this project`,
  ].join('\n')
}

export function rememberTool(s: McpServices): Handler<typeof rememberInput> {
  return async (a, x, note) => {
    if (a.project !== undefined) {
      note.space = 'memories'
      note.memoryType = a.type ?? 'fact'
      return proposeInto(s, x, note, 'remember', a.project, a)
    }
    assertWriter(x)
    const caller = callerOf(x)
    note.space = 'memories'
    if (a.id === undefined) {
      note.memoryType = a.type ?? 'fact'
      const rels = await createRelations(s, caller, a.relations, note)
      const res = await s.items.create(
        caller,
        'memories',
        {
          title: a.title,
          // a create without `type` is a fact (mcp.md section 4.4): no failed first call (review-log-phase5 A5)
          type: a.type ?? 'fact',
          body: a.body,
          confidence: a.confidence,
          anchors: a.anchors,
          tags: a.tags,
          relations: a.relations,
          allow_duplicate: a.allow_duplicate,
        },
        { dedupe: 'block' },
      )
      if (res.duplicate) {
        note.outcome = 'duplicate'
        note.data = { ...note.data, ...duplicateData(res.duplicate) }
        return duplicateText({ ...res.duplicate, space: 'memories' }, 'spoor_remember')
      }
      const item = res.item as NonNullable<typeof res.item>
      note.handles = [item.handle]
      return [
        `OK created ${item.handle} r${item.revision} [${tagOf(item)}]`,
        ...noteLines(res.notes, res.warnings),
        ...similarLines(res.similar, 'memories', item.handle, note),
        ...linkedLines(caller, rels),
        ...(await relatedHint(
          s,
          caller,
          item.handle,
          res.row as LoadedItem,
          [...ids(rels), ...similarId(res)],
          note,
        )),
      ].join('\n')
    }
    // update: patch semantics, `revision` required (the service says `revision_required`); no dedupe runs.
    // The content write and the relation edges are one transaction (mcp.md section 8); relation targets are
    // resolved before anything is written (not_found names the position).
    const res = await s.items.update(
      caller,
      a.id,
      {
        revision: a.revision,
        title: a.title,
        body: a.body,
        type: a.type,
        confidence: a.confidence,
        tags: a.tags,
        anchors: a.anchors,
      },
      { expectSpace: 'memories', relations: a.relations ?? [] },
    )
    note.handles = [res.item.handle]
    note.memoryType = res.item.type
    return [
      `OK ${res.changed ? 'updated' : 'unchanged'} ${res.item.handle} r${res.item.revision}`,
      ...noteLines([], res.warnings),
      ...(await updateTail(s, caller, res, note)),
    ].join('\n')
  }
}

/** After an update: `note: linked` per new edge, and `related:` when the content changed (contract §6 i, ii). */
async function updateTail(
  s: McpServices,
  caller: Caller,
  res: Awaited<ReturnType<ItemService['update']>>,
  note: RequestNote,
): Promise<string[]> {
  noteProviderReads(caller, res.relations, note)
  const added = res.relations.filter((r) => r.changed)
  const lines = linkedLines(caller, added)
  // the related lookup reloads the item inside its best-effort path: the update is committed already
  if (res.changed) {
    lines.push(...(await relatedHint(s, caller, res.item.handle, res.item.id, ids(res.relations), note)))
  }
  return lines
}

const ids = (rels: readonly { to: LoadedItem }[]) => rels.map((r) => r.to.id)

export const REMEMBER_HINTS = {
  wrong_space: 'spoor_remember edits memories; docs: spoor_doc_write; ADRs: edit the ADR file or the web UI',
}

export function decideTool(s: McpServices): Handler<typeof decideInput> {
  return async (a, x, note) => {
    if (a.project !== undefined) {
      note.space = 'memories'
      note.memoryType = 'decision'
      return proposeInto(s, x, note, 'decide', a.project, a)
    }
    assertWriter(x)
    note.space = 'memories'
    note.memoryType = 'decision'
    const caller = callerOf(x)
    const view = viewOf(caller.project)
    let old: LoadedItem | null = null
    if (a.supersedes !== undefined) {
      old = await s.items.load(caller, a.supersedes, 'write')
      const h = handleOf(old, view)
      if (old.space === 'decisions') {
        throw new ApiError('wrong_space', {
          message: `${h} is an ADR.`,
          hint: `put supersedes: ${h} in the new ADR file`,
        })
      }
      if (old.space !== 'memories' || old.type !== 'decision') {
        throw new ApiError('wrong_space', {
          message: `${h} is not a decision memory.`,
          hint: old.space === 'docs' ? 'docs are edited with spoor_doc_write' : 'use spoor_supersede',
        })
      }
    }
    const rels = await createRelations(s, caller, a.relations, note)
    const res = await s.items.create(
      caller,
      'memories',
      {
        title: a.title,
        type: 'decision',
        confidence: 'high',
        body: a.body,
        anchors: a.anchors,
        tags: a.tags,
        supersedes: old?.id,
        relations: a.relations,
        allow_duplicate: a.allow_duplicate,
      },
      { dedupe: 'block' },
    )
    if (res.duplicate) {
      note.outcome = 'duplicate'
      note.data = { ...note.data, ...duplicateData(res.duplicate) }
      return duplicateText({ ...res.duplicate, space: 'memories' }, 'spoor_remember')
    }
    const item = res.item as NonNullable<typeof res.item>
    note.handles = old ? [item.handle, handleOf(old, view)] : [item.handle]
    let line = `OK decided ${item.handle} r${item.revision} [dec]`
    if (old) {
      const now = await s.items.get(caller, old.id)
      line += ` supersedes ${now.handle} (${now.handle} now ${now.status} r${now.revision})`
    }
    return [
      line,
      ...noteLines(res.notes, res.warnings),
      ...similarLines(res.similar, 'memories', item.handle, note),
      ...linkedLines(caller, rels),
      'note: decision recorded; an ADR is drafted from it by spoor adr draft (Claude Code with Spoor hooks: automatically at turn end)',
      ...(await relatedHint(
        s,
        caller,
        item.handle,
        res.row as LoadedItem,
        [...ids(rels), ...(old ? [old.id] : []), ...similarId(res)],
        note,
      )),
    ].join('\n')
  }
}

export function docWriteTool(s: McpServices): Handler<typeof docWriteInput> {
  return async (a, x, note) => {
    assertWriter(x)
    const caller = callerOf(x)
    note.space = 'docs'
    if (a.id === undefined) {
      const rels = await createRelations(s, caller, a.relations, note)
      const res = await s.items.create(
        caller,
        'docs',
        {
          title: a.title,
          body: a.body,
          slug: a.slug,
          anchors: a.anchors,
          tags: a.tags,
          relations: a.relations,
          allow_duplicate: a.allow_duplicate,
        },
        { dedupe: 'block' },
      )
      if (res.duplicate) {
        note.outcome = 'duplicate'
        note.data = { ...note.data, ...duplicateData(res.duplicate) }
        return duplicateText({ ...res.duplicate, space: 'docs' }, 'spoor_doc_write')
      }
      const item = res.item as NonNullable<typeof res.item>
      note.handles = [item.handle]
      return [
        `OK created ${item.handle} r${item.revision}`,
        ...noteLines(res.notes, res.warnings),
        ...similarLines(res.similar, 'docs', item.handle, note),
        ...linkedLines(caller, rels),
        ...(await relatedHint(
          s,
          caller,
          item.handle,
          res.row as LoadedItem,
          [...ids(rels), ...similarId(res)],
          note,
        )),
      ].join('\n')
    }
    if (a.slug !== undefined) {
      throw new ApiError('invalid_input', {
        message: 'A slug is fixed at creation and cannot change.',
        details: { issues: [{ path: 'slug', message: 'only on create' }] },
      })
    }
    const res = await s.items.update(
      caller,
      a.id,
      { revision: a.revision, title: a.title, body: a.body, tags: a.tags, anchors: a.anchors },
      { expectSpace: 'docs', relations: a.relations ?? [] },
    )
    note.handles = [res.item.handle]
    return [
      `OK ${res.changed ? 'updated' : 'unchanged'} ${res.item.handle} r${res.item.revision}`,
      ...noteLines([], res.warnings),
      ...(await updateTail(s, caller, res, note)),
    ].join('\n')
  }
}

export const DOC_WRITE_HINTS = {
  wrong_space: 'spoor_doc_write edits docs; memories: spoor_remember; ADRs: edit the ADR file or the web UI',
}

export function supersedeTool(s: McpServices): Handler<typeof supersedeInput> {
  return async (a, x, note) => {
    assertWriter(x)
    const caller = callerOf(x)
    const res = await s.items.supersede(caller, a.old, {
      new: a.new,
      new_id: a.new_id,
      revision: a.revision,
      reason: a.reason,
    })
    const n = res.new
    const o = res.old
    note.handles = [n.handle, o.handle]
    note.space = n.space
    note.memoryType = n.type
    return [
      `OK ${n.handle} r${n.revision} supersedes ${o.handle} (${o.handle} now ${o.status} r${o.revision})`,
      ...noteLines([], res.warnings),
    ].join('\n')
  }
}

export function relateTool(s: McpServices): Handler<typeof relateInput> {
  return async (a, x, note) => {
    assertWriter(x)
    const caller = callerOf(x)
    const view = viewOf(caller.project, true)
    const res = await s.items.relate(caller, a.from, a.kind, a.to, a.remove)
    const edge = `${handleOf(res.from, view)} ${a.kind} ${handleOf(res.to, view)}`
    note.handles = [handleOf(res.from, view), handleOf(res.to, view)]
    // a target in a linked project was read to resolve it: the provider's own request-log row, handles only
    if (isForeign(res.to, view)) {
      note.providers = [
        {
          projectId: res.to.projectId,
          handles: [handleOf(res.to, { projectId: res.to.projectId, projectIsShared: false })],
        },
      ]
    }
    note.data = { kind: a.kind, remove: a.remove || undefined }
    if (!res.changed) return `OK unchanged ${edge}`
    return a.remove ? `OK removed ${edge}` : `OK ${edge}`
  }
}

export function verifyTool(s: McpServices): Handler<typeof verifyInput> {
  return async (a, x, note) => {
    assertWriter(x)
    const res = await s.items.verifyMany(callerOf(x), a.ids, a.note)
    note.handles = res.verified
    note.space = 'memories'
    const parts = [`OK verified ${res.verified.length ? res.verified.join(' ') : 'none'}`]
    if (res.restored.length) parts.push(`restored: ${res.restored.join(' ')}`)
    if (res.skipped.length) {
      parts.push(`skipped: ${res.skipped.map((k) => `${k.handle ?? k.ref} ${k.reason}`).join(', ')}`)
    }
    return parts.join(' · ')
  }
}
