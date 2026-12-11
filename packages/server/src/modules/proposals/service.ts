/**
 * Proposals (0.11, docs/design/project-links.md section 8). An agent of a consumer project files `spoor_remember` or
 * `spoor_decide` into a linked provider project (`project=<slug>`); nothing reaches the provider's items until a human
 * editor of the provider accepts it in the web UI. Accepting replays the stored payload through `ItemService.create`
 * with the deciding human as the caller, so the item is `provenance = human` (the approval is the review) and its first
 * revision records where it came from (`item_revisions.origin`).
 *
 * Rules fixed when the proposal is filed (review defects 4 and 8):
 * - every reference of the payload is resolved in the TARGET project and stored as a uuid; a bare handle means the
 *   target's item, never the proposer's; a target outside the target project (own project, `_shared`, another link) is
 *   refused, and so are `supersedes` and updates of existing items;
 * - the link must be readable by the token (it is in `AuthContext.linked`, computed on this request), in write mode
 *   `propose`, and below the cap of pending proposals; the token's role must be at least editor.
 *
 * Lock order: filing and accepting lock only the target project row (filing: the number allocation; accepting: the
 * item allocation inside `create`), plus the proposal's own row. Nothing is written to the consumer's project.
 */
import {
  PROPOSAL_EXPIRE_DAYS,
  PROPOSAL_PAYLOAD_MAX,
  PROPOSAL_PENDING_CAP,
  type ProposalAcceptResponse,
  type ProposalJson,
  type ProposalOp,
  type ProposalPayload,
  type ProposalStatus,
  type ProposalsResponse,
} from '@spoor/shared'
import { and, count, desc, eq, inArray, sql } from 'drizzle-orm'
import { items, proposals, users } from '../../db/schema.js'
import { systemActor, webActor, writeAudit } from '../../lib/audit.js'
import type { AuthContext } from '../../lib/auth-context.js'
import { type DbOrTx, type Tx, withTx } from '../../lib/db.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError } from '../../lib/errors.js'
import { assertCan, bearerPrincipal } from '../auth/index.js'
import { type Caller, handleOf, type ItemService, loadItems, type TypedKind, viewOf } from '../items/index.js'
import { type ProjectAccess, requireRegularProject } from '../projects/index.js'
import { expireOne } from './expire.js'

type Row = typeof proposals.$inferSelect

/** Pending for longer than the expiry window (the cleanup job has not run yet). */
const isStale = (row: Row) => expiresAt(row.createdAt).getTime() <= Date.now()

/** The tool input of `spoor_remember` / `spoor_decide`, as far as a proposal reads it. */
export interface ProposalInput {
  title: string
  type?: string
  body?: string
  confidence?: string
  anchors?: string[]
  tags?: string[]
  relations?: { kind: string; to: string }[]
  allow_duplicate?: boolean
  /** Refused: a proposal creates; it never edits an existing item. */
  id?: string
  revision?: number
  /** Refused: it would change the status of an item of the target. */
  supersedes?: string
}

export interface Filed {
  number: number
  /** The target's slug. */
  project: string
  projectId: string
  /** Path of the proposal in the web UI (`/projects/<slug>/proposals/<n>`). */
  path: string
  /** The absolute URL, or `null` when the server has no public base URL. */
  url: string | null
}

const invalid = (path: string, message: string) =>
  new ApiError('invalid_input', { message, details: { issues: [{ path, message }] } })

const notLinked = (slug: string) => new ApiError('not_found', { message: `No linked project "${slug}".` })

const expiresAt = (createdAt: Date) => new Date(createdAt.getTime() + PROPOSAL_EXPIRE_DAYS * 86_400_000)

/** The web path of a proposal. */
export const proposalPath = (slug: string, number: number) => `/projects/${slug}/proposals/${number}`

export class ProposalService {
  constructor(
    private readonly deps: ServerDeps,
    private readonly items: ItemService,
  ) {}

  // ---- filing (MCP) -------------------------------------------------------------------------------------

  /**
   * File `input` into the linked project `slug` for the token of `auth`. Throws `not_found` for a project the token
   * does not read through a link (an unknown slug, a revoked link and a non-member look the same), `link_not_writable`
   * for a readable link in write mode `none`, `forbidden_role` below editor, `proposal_limit` over the cap and
   * `invalid_input` for a payload that is not a plain create inside the target.
   */
  async file(
    auth: AuthContext & { project: NonNullable<AuthContext['project']> },
    slug: string,
    op: ProposalOp,
    input: ProposalInput,
  ): Promise<Filed> {
    const link = auth.linked?.find((l) => l.slug === slug)
    if (!link) throw notLinked(slug)
    assertCan(bearerPrincipal(auth, 'mcp'), 'item.write', { shared: false })
    if (link.writeMode !== 'propose') {
      throw new ApiError('link_not_writable', {
        message: `The link to ${slug} is read-only.`,
        hint: `an admin of ${slug} can allow proposals on the link; until then record the fact in your own project`,
      })
    }
    assertCan(bearerPrincipal(auth, 'mcp'), 'item.propose', { shared: false, linkWriteMode: link.writeMode })
    if (input.id !== undefined || input.revision !== undefined) {
      throw invalid('id', 'a proposal creates a new item; it cannot update an existing one')
    }
    if (input.supersedes !== undefined) {
      throw invalid('supersedes', 'a proposal cannot supersede an item of another project')
    }

    // the target as a caller of its own project: bare handles mean ITS items, and no linked scope is added
    const targetRef = { id: link.projectId, slug: link.slug, kind: 'project' as const }
    const targetCaller: Caller = {
      ctx: { ...auth, project: { ...targetRef, name: link.slug }, linked: [] },
      via: 'mcp',
      project: targetRef,
    }
    // the same cleaning and limits a create runs, so a bad payload fails here and not at accept
    const decide = op === 'decide'
    this.items.cleanCreate(
      'memories',
      {
        title: input.title,
        type: (decide ? 'decision' : (input.type ?? 'fact')) as 'decision',
        body: input.body,
        confidence: (decide ? 'high' : input.confidence) as 'high' | undefined,
        anchors: input.anchors,
        tags: input.tags,
      },
      'project',
    )
    // the secret guard (auth-and-security.md section 19): the stricter of the target's and the proposing project's
    // mode for an MCP write; the accept (a web create) checks again under the target's own setting
    await this.items.checkProposalSecrets(targetCaller, auth.project.id, {
      title: input.title,
      body: input.body ?? '',
      extras: {},
    })
    const relations = await this.resolveRelations(targetCaller, input.relations ?? [])

    const payload: ProposalPayload = {
      title: input.title,
      ...(decide ? {} : { type: input.type ?? 'fact' }),
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(!decide && input.confidence !== undefined ? { confidence: input.confidence } : {}),
      ...(input.anchors?.length ? { anchors: input.anchors } : {}),
      ...(input.tags?.length ? { tags: input.tags } : {}),
      ...(relations.length ? { relations } : {}),
    }
    if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > PROPOSAL_PAYLOAD_MAX) {
      throw new ApiError('payload_too_large', { message: 'The proposal is larger than 64 KB.' })
    }

    const number = await withTx(this.deps.db, async (tx) => {
      // The link row is locked first, as revoke, setWriteMode and approve lock it (links/service.ts `lockLink`): a
      // revoke either commits before this reads the link (nothing is filed) or waits for this commit and then
      // expires the proposal filed here, so no pending proposal survives on a revoked link. The target project's
      // row serialises the number and the cap; the link is re-read under both, so a link revoked or switched back
      // to `none` since this request began files nothing.
      const [live] = (
        await tx.execute<{ id: string; write_mode: string }>(sql`
          SELECT id, write_mode FROM project_links
          WHERE consumer_id = ${auth.project.id} AND provider_id = ${link.projectId} AND status = 'active'
          FOR UPDATE`)
      ).rows
      if (!live) throw notLinked(slug)
      await tx.execute(sql`SELECT 1 FROM projects WHERE id = ${link.projectId} FOR UPDATE`)
      if (live.write_mode !== 'propose')
        throw new ApiError('link_not_writable', { message: `The link to ${slug} is read-only.` })
      const [pending] = await tx
        .select({ n: count() })
        .from(proposals)
        .where(and(eq(proposals.linkId, live.id), eq(proposals.status, 'pending')))
      if ((pending?.n ?? 0) >= PROPOSAL_PENDING_CAP) {
        throw new ApiError('proposal_limit', {
          message: `${auth.project.slug} already has ${PROPOSAL_PENDING_CAP} proposals waiting in ${slug}.`,
          hint: `ask a human of ${slug} to accept or reject some, then try again`,
        })
      }
      const [last] = await tx
        .select({ n: sql<number>`coalesce(max(${proposals.number}), 0)` })
        .from(proposals)
        .where(eq(proposals.projectId, link.projectId))
      const next = Number(last?.n ?? 0) + 1
      await tx.insert(proposals).values({
        projectId: link.projectId,
        number: next,
        linkId: live.id,
        consumerId: auth.project.id,
        consumerSlug: auth.project.slug,
        tokenId: auth.tokenId ?? null,
        tokenName: auth.tokenName ?? 'unknown',
        userId: auth.user?.id ?? null,
        op,
        payload: payload as unknown as Record<string, unknown>,
      })
      await writeAudit(
        tx,
        { ctx: auth, via: 'mcp' },
        {
          projectId: link.projectId,
          action: 'proposal.create',
          summary: `${auth.project.slug} proposed a ${decide ? 'decision' : 'memory'} in ${slug}: "${input.title}" (P${next})`,
          data: {
            proposal: next,
            op,
            consumer: auth.project.slug,
            token_name: auth.tokenName ?? null,
            link_id: live.id,
          },
        },
      )
      return next
    })
    const path = proposalPath(slug, number)
    const base = this.deps.config.publicOrigin
    return { number, project: slug, projectId: link.projectId, path, url: base ? `${base}${path}` : null }
  }

  /** Targets inside the target project only, as uuids; each distinct (kind, target) once. */
  private async resolveRelations(
    caller: Caller,
    relations: { kind: string; to: string }[],
  ): Promise<{ kind: string; to: string }[]> {
    if (relations.length === 0) return []
    const targets = await this.items.relationTargets(
      caller,
      relations.map((r) => ({ kind: r.kind as TypedKind, to: r.to })),
    )
    const seen = new Set<string>()
    const out: { kind: string; to: string }[] = []
    for (const [i, r] of targets.entries()) {
      if (r.to.projectId !== caller.project.id) {
        throw invalid(`relations.${i}.to`, `must be an item of ${caller.project.slug}`)
      }
      const key = `${r.kind}:${r.to.id}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ kind: r.kind, to: r.to.id })
    }
    return out
  }

  // ---- review (cookie) ----------------------------------------------------------------------------------

  /** `GET …/proposals`: newest first, at most 200; `status` narrows. Any member (the queue is read-only for a viewer). */
  async list(access: ProjectAccess, status?: ProposalStatus): Promise<ProposalsResponse> {
    requireRegularProject(access)
    access.assert('project.read')
    const rows = await this.deps.db
      .select()
      .from(proposals)
      .where(
        and(eq(proposals.projectId, access.project.id), status ? eq(proposals.status, status) : undefined),
      )
      .orderBy(desc(proposals.createdAt), desc(proposals.number))
      .limit(200)
    return {
      items: await this.jsons(this.deps.db, access, rows),
      pending: await this.pendingCount(access.project.id),
    }
  }

  async pendingCount(projectId: string, db: DbOrTx = this.deps.db): Promise<number> {
    const [r] = await db
      .select({ n: count() })
      .from(proposals)
      .where(and(eq(proposals.projectId, projectId), eq(proposals.status, 'pending')))
    return r?.n ?? 0
  }

  /** `GET …/proposals/:n`. */
  async get(access: ProjectAccess, number: number): Promise<ProposalJson> {
    requireRegularProject(access)
    access.assert('project.read')
    const row = await this.find(this.deps.db, access.project.id, number)
    return (await this.jsons(this.deps.db, access, [row]))[0] as ProposalJson
  }

  /**
   * Accept: replay the payload as a create in the target with the deciding human as the caller. A near-copy of an
   * existing item is reported (409 `proposal_duplicate`, the proposal stays pending) unless `allow_duplicate`.
   */
  async accept(
    access: ProjectAccess,
    caller: Caller,
    number: number,
    opts: { allow_duplicate: boolean },
  ): Promise<ProposalAcceptResponse> {
    requireRegularProject(access)
    access.assert('proposal.decide')
    const { project, ctx } = access
    const row0 = await this.find(this.deps.db, project.id, number)
    if (row0.status !== 'pending') throw this.notPending(row0)
    if (isStale(row0)) throw await this.expireStale(row0)
    const payload = row0.payload as unknown as ProposalPayload
    const decide = row0.op === 'decide'
    // a relation target deleted since the filing is dropped (the human sees the item, not a stale edge)
    const wanted = payload.relations ?? []
    const alive = wanted.length
      ? new Set(
          (
            await this.deps.db
              .select({ id: items.id })
              .from(items)
              .where(
                and(
                  eq(items.projectId, project.id),
                  inArray(
                    items.id,
                    wanted.map((r) => r.to),
                  ),
                ),
              )
          ).map((r) => r.id),
        )
      : new Set<string>()
    const relations = wanted
      .filter((r) => alive.has(r.to))
      .map((r) => ({ kind: r.kind as TypedKind, to: r.to }))
    const origin = {
      proposal: row0.number,
      consumer: row0.consumerSlug,
      token: row0.tokenName,
      ...(row0.tokenId ? { token_id: row0.tokenId } : {}),
    }
    // The item and the proposal's decision commit together: `inTx` runs inside the create's own transaction,
    // locks the proposal row, re-checks it is still pending and marks it accepted. Any failure there rolls the
    // item back, and two accepts at once cannot both win the row lock.
    let done: Row | undefined
    const res = await this.items.create(
      caller,
      'memories',
      {
        title: payload.title,
        type: (decide ? 'decision' : (payload.type ?? 'fact')) as 'decision',
        confidence: (decide ? 'high' : payload.confidence) as 'high' | undefined,
        body: payload.body,
        anchors: payload.anchors,
        tags: payload.tags,
        relations,
        allow_duplicate: opts.allow_duplicate,
      },
      {
        dedupe: opts.allow_duplicate ? 'off' : 'block',
        origin,
        inTx: async (tx, created) => {
          const row = await this.lock(tx, project.id, number)
          if (row.status !== 'pending') throw this.notPending(row)
          if (isStale(row)) throw this.notPending({ ...row, status: 'expired' })
          const handle = handleOf(created, viewOf(project))
          const [upd] = await tx
            .update(proposals)
            .set({ status: 'accepted', itemId: created.id, decidedBy: ctx.user.id, decidedAt: sql`now()` })
            .where(eq(proposals.id, row.id))
            .returning()
          done = upd as Row
          await writeAudit(tx, webActor(ctx), {
            projectId: project.id,
            action: 'proposal.accept',
            summary: `${ctx.user.email} accepted proposal P${row.number} from ${row.consumerSlug} as ${handle}`,
            itemId: created.id,
            itemHandle: handle,
            data: {
              proposal: row.number,
              consumer: row.consumerSlug,
              token_name: row.tokenName,
              item: handle,
              ...(relations.length < wanted.length
                ? { dropped_relations: wanted.length - relations.length }
                : {}),
            },
          })
        },
      },
    )
    if (res.duplicate) {
      throw new ApiError('proposal_duplicate', {
        message: `${res.duplicate.handle} "${res.duplicate.title}" already says this (${res.duplicate.match === 'same_text' ? 'same text' : 'near-copy'}).`,
        hint: 'reject the proposal, or accept it anyway to keep both',
        details: { handle: res.duplicate.handle, title: res.duplicate.title, match: res.duplicate.match },
      })
    }
    const item = res.item as NonNullable<typeof res.item>
    const json = (await this.jsons(this.deps.db, access, [done as Row]))[0] as ProposalJson
    return { proposal: json, item: { handle: item.handle, title: item.title } }
  }

  /** A pending proposal past its 30 days that the cleanup job has not swept yet: expire it now, audited. */
  private async expireStale(row: Row): Promise<ApiError> {
    await withTx(this.deps.db, (tx) => expireOne(tx, row.id, systemActor))
    return this.notPending({ ...row, status: 'expired' })
  }

  /** Reject: the proposal ends, nothing is created. */
  async reject(access: ProjectAccess, number: number): Promise<ProposalJson> {
    requireRegularProject(access)
    access.assert('proposal.decide')
    const { project, ctx } = access
    return withTx(this.deps.db, async (tx) => {
      const row = await this.lock(tx, project.id, number)
      if (row.status !== 'pending') throw this.notPending(row)
      if (isStale(row)) throw this.notPending({ ...row, status: 'expired' })
      const [done] = await tx
        .update(proposals)
        .set({ status: 'rejected', decidedBy: ctx.user.id, decidedAt: sql`now()` })
        .where(eq(proposals.id, row.id))
        .returning()
      await writeAudit(tx, webActor(ctx), {
        projectId: project.id,
        action: 'proposal.reject',
        summary: `${ctx.user.email} rejected proposal P${row.number} from ${row.consumerSlug}`,
        data: { proposal: row.number, consumer: row.consumerSlug, token_name: row.tokenName },
      })
      return (await this.jsons(tx, access, [done as Row]))[0] as ProposalJson
    })
  }

  // ---- internals ----------------------------------------------------------------------------------------

  private async find(db: DbOrTx, projectId: string, number: number): Promise<Row> {
    const [row] = await db
      .select()
      .from(proposals)
      .where(and(eq(proposals.projectId, projectId), eq(proposals.number, number)))
      .limit(1)
    if (!row) throw new ApiError('not_found', { message: 'No such proposal.' })
    return row
  }

  private async lock(tx: Tx, projectId: string, number: number) {
    const [row] = await tx
      .select()
      .from(proposals)
      .where(and(eq(proposals.projectId, projectId), eq(proposals.number, number)))
      .for('update')
      .limit(1)
    if (!row) throw new ApiError('not_found', { message: 'No such proposal.' })
    return row
  }

  private notPending(row: Row) {
    return new ApiError('proposal_state', {
      message: `Proposal P${row.number} is ${row.status}.`,
      details: { status: row.status },
    })
  }

  /** The JSON of rows of one project; relation targets are looked up once, in that project only. */
  private async jsons(db: DbOrTx, access: ProjectAccess, rows: Row[]): Promise<ProposalJson[]> {
    const ids = [
      ...new Set(
        rows.flatMap((r) => (r.payload as unknown as ProposalPayload).relations?.map((x) => x.to) ?? []),
      ),
    ]
    const found = ids.length
      ? await loadItems(db, and(eq(items.projectId, access.project.id), inArray(items.id, ids)))
      : []
    const view = viewOf(access.project)
    const byId = new Map(found.map((i) => [i.id, i]))
    const itemIds = rows.flatMap((r) => (r.itemId ? [r.itemId] : []))
    const made = itemIds.length
      ? await loadItems(db, and(eq(items.projectId, access.project.id), inArray(items.id, itemIds)))
      : []
    const madeById = new Map(made.map((i) => [i.id, i]))
    const deciderIds = [...new Set(rows.flatMap((r) => (r.decidedBy ? [r.decidedBy] : [])))]
    const names = deciderIds.length
      ? new Map(
          (
            await db
              .select({ id: users.id, name: users.name })
              .from(users)
              .where(inArray(users.id, deciderIds))
          ).map((u) => [u.id, u.name]),
        )
      : new Map<string, string>()
    return rows.map((r) => {
      const payload = r.payload as unknown as ProposalPayload
      const item = r.itemId ? madeById.get(r.itemId) : undefined
      return {
        id: r.id,
        number: r.number,
        project: access.project.slug,
        status: r.status,
        op: r.op,
        consumer: r.consumerSlug,
        token_name: r.tokenName,
        relations: (payload.relations ?? []).map((x) => {
          const t = byId.get(x.to)
          return { kind: x.kind, to: x.to, handle: t ? handleOf(t, view) : null, title: t?.title ?? null }
        }),
        payload,
        item: item ? handleOf(item, view) : null,
        decided_by: r.decidedBy ? (names.get(r.decidedBy) ?? null) : null,
        decided_at: r.decidedAt ? r.decidedAt.toISOString() : null,
        created_at: r.createdAt.toISOString(),
        expires_at: expiresAt(r.createdAt).toISOString(),
      }
    })
  }
}
