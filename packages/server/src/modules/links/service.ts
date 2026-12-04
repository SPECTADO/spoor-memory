/**
 * Project links (0.11, docs/design/project-links.md): request, approve, reject, write mode, service-token
 * approval and revoke. A link is a one-way grant (provider lets consumer read); this slice stores and governs it
 * and grants no read access yet. Revoking or rejecting is a status change; a re-request is a new row.
 *
 * Existence oracle (review defect 10): a requester who cannot see the provider (not a member, not an instance
 * admin) always gets the same answer whether the slug exists, is pending, active, or does not exist, and the
 * consumer's own list shows a pending or revoked row only for a provider the viewer can see. Only an approved
 * (active) link is listed, which the provider's admin has consented to.
 *
 * Lock order: the link row first (`lockLink`), then at most one project row (the consumer's, to serialise the cap on
 * approval). Filing a proposal takes the same order (link row, then the provider's project row), so it serialises
 * with revoke and write-mode changes.
 */
import {
  type LinkedProjectsResponse,
  type LinkJson,
  type LinkProjectJson,
  type LinksResponse,
  type LinkTokenJson,
  type LinkTokensResponse,
  type LinkWriteMode,
  MAX_ACTIVE_LINKS,
  providerOfTag,
} from '@spoor/shared'
import { and, count, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import {
  linkScanCursors,
  linkSuggestions,
  memberships,
  projectLinks,
  projectLinkTokens,
  projects,
  tokens,
  users,
} from '../../db/schema.js'
import { webActor, writeAudit } from '../../lib/audit.js'
import { type DbOrTx, type Tx, withTx } from '../../lib/db.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError } from '../../lib/errors.js'
import { type ProjectAccess, requireRegularProject } from '../projects/index.js'
import { expireForLink } from '../proposals/expire.js'

const REVOKED_SHOWN = 20

const linkNotFound = () => new ApiError('not_found', { message: 'No such link.' })

const limitReached = () =>
  new ApiError('link_limit', {
    message: `A project can have at most ${MAX_ACTIVE_LINKS} active links.`,
    hint: 'Revoke a link you no longer need first.',
  })

const wrongState = (message: string) => new ApiError('link_state', { message })

const consumerP = alias(projects, 'consumer')
const providerP = alias(projects, 'provider')
const requester = alias(users, 'requester')
const approver = alias(users, 'approver')

const selectLink = {
  link: projectLinks,
  consumerSlug: consumerP.slug,
  consumerName: consumerP.name,
  consumerModel: consumerP.embeddingModel,
  providerModel: providerP.embeddingModel,
  providerSlug: providerP.slug,
  providerName: providerP.name,
  requestedByName: requester.name,
  approvedByName: approver.name,
}
type LinkRow = {
  link: typeof projectLinks.$inferSelect
  consumerSlug: string
  consumerName: string
  consumerModel: string
  providerModel: string
  providerSlug: string
  providerName: string
  requestedByName: string | null
  approvedByName: string | null
}

function fromJoin(db: DbOrTx) {
  return db
    .select(selectLink)
    .from(projectLinks)
    .innerJoin(consumerP, eq(consumerP.id, projectLinks.consumerId))
    .innerJoin(providerP, eq(providerP.id, projectLinks.providerId))
    .leftJoin(requester, eq(requester.id, projectLinks.requestedBy))
    .leftJoin(approver, eq(approver.id, projectLinks.approvedBy))
}

const iso = (d: Date | null) => (d ? d.toISOString() : null)

function linkJson(r: LinkRow): LinkJson {
  const side = (slug: string, name: string): LinkProjectJson => ({ slug, name })
  return {
    id: r.link.id,
    consumer: side(r.consumerSlug, r.consumerName),
    provider: side(r.providerSlug, r.providerName),
    status: r.link.status,
    write_mode: r.link.writeMode,
    embedding_egress_ack: r.link.embeddingEgressAck,
    models_differ: r.consumerModel !== r.providerModel,
    requested_by: r.requestedByName,
    approved_by: r.approvedByName,
    created_at: r.link.createdAt.toISOString(),
    approved_at: iso(r.link.approvedAt),
    revoked_at: iso(r.link.revokedAt),
  }
}

async function loadLink(db: DbOrTx, id: string): Promise<LinkRow | undefined> {
  const [row] = await fromJoin(db).where(eq(projectLinks.id, id)).limit(1)
  return row
}

/** Serialise changes to one link: later steps re-read its status under this lock. */
async function lockLink(tx: Tx, id: string): Promise<void> {
  await tx.execute(sql`SELECT 1 FROM project_links WHERE id = ${id} FOR UPDATE`)
}

async function activeCount(db: DbOrTx, consumerId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(projectLinks)
    .where(and(eq(projectLinks.consumerId, consumerId), eq(projectLinks.status, 'active')))
  return row?.n ?? 0
}

export class LinkService {
  constructor(private readonly deps: ServerDeps) {}

  /** Both lists; project admins and instance admins only (the settings tab). */
  async list(access: ProjectAccess): Promise<LinksResponse> {
    requireRegularProject(access)
    access.assert('link.request')
    access.assert('link.approve')
    const { project, ctx } = access
    const outgoingRows = await fromJoin(this.deps.db)
      .where(
        and(
          eq(projectLinks.consumerId, project.id),
          // no existence oracle: pending and revoked rows only for a provider the viewer can see
          ctx.user.isAdmin
            ? undefined
            : or(
                eq(projectLinks.status, 'active'),
                sql`EXISTS (SELECT 1 FROM ${memberships} m WHERE m.project_id = ${projectLinks.providerId}
                             AND m.user_id = ${ctx.user.id})`,
              ),
        ),
      )
      .orderBy(desc(projectLinks.createdAt))
    const incomingRows = await fromJoin(this.deps.db)
      .where(eq(projectLinks.providerId, project.id))
      .orderBy(desc(projectLinks.createdAt))
    return { outgoing: shown(outgoingRows), incoming: shown(incomingRows) }
  }

  /**
   * The active links this project consumes, for any member (the read-only "Linked projects" list, the relation
   * picker, the search filter). `readable` follows the link rule of reading: the viewer is a member of the provider
   * (an instance admin counts as one). Pending and revoked rows are never listed here.
   */
  async linked(access: ProjectAccess): Promise<LinkedProjectsResponse> {
    access.assert('project.read')
    if (access.project.kind !== 'project') return { linked: [] }
    const { ctx, project } = access
    const rows = await this.deps.db
      .select({
        slug: projects.slug,
        name: projects.name,
        writeMode: projectLinks.writeMode,
        member: sql<boolean>`EXISTS (SELECT 1 FROM ${memberships} m WHERE m.project_id = ${projects.id}
                                     AND m.user_id = ${ctx.user.id})`,
      })
      .from(projectLinks)
      .innerJoin(projects, eq(projects.id, projectLinks.providerId))
      .where(
        and(
          eq(projectLinks.consumerId, project.id),
          eq(projectLinks.status, 'active'),
          eq(projects.kind, 'project'),
        ),
      )
      .orderBy(projects.slug)
    return {
      linked: rows.map((r) => ({
        slug: r.slug,
        name: r.name,
        write_mode: r.writeMode,
        readable: ctx.user.isAdmin || r.member,
      })),
    }
  }

  /**
   * An admin of the consumer asks a provider for a link. 201 with the link when the requester can see the provider;
   * 202 with `link: null` otherwise, identically for an unknown slug, a pending, an active or a fresh request.
   */
  async request(
    access: ProjectAccess,
    input: { provider: string; embedding_egress_ack: boolean },
  ): Promise<{ status: 201 | 202; link: LinkJson | null }> {
    requireRegularProject(access)
    access.assert('link.request')
    const { ctx, project: consumer } = access
    if (input.provider === consumer.slug) {
      throw new ApiError('invalid_input', {
        message: 'A project cannot link to itself.',
        details: { issues: [{ path: 'provider', message: 'a different project' }] },
      })
    }
    const db = this.deps.db
    if ((await activeCount(db, consumer.id)) >= MAX_ACTIVE_LINKS) throw limitReached()
    const [prov] = await db
      .select({
        id: projects.id,
        slug: projects.slug,
        model: projects.embeddingModel,
        role: memberships.role,
      })
      .from(projects)
      .leftJoin(memberships, and(eq(memberships.projectId, projects.id), eq(memberships.userId, ctx.user.id)))
      .where(and(eq(projects.slug, input.provider), eq(projects.kind, 'project')))
      .limit(1)
    const visible = prov !== undefined && (ctx.user.isAdmin || prov.role !== null)
    if (ctx.user.isAdmin && !prov) throw new ApiError('not_found', { message: 'No such project.' })

    return withTx(db, async (tx) => {
      const requested = (providerSlug: string) =>
        `${ctx.user.email} requested a link to ${providerSlug}${input.embedding_egress_ack ? ' (embedding egress acknowledged)' : ''}`
      let id: string | undefined
      if (prov) {
        if (visible) {
          const [open] = await tx
            .select({ id: projectLinks.id })
            .from(projectLinks)
            .where(
              and(
                eq(projectLinks.consumerId, consumer.id),
                eq(projectLinks.providerId, prov.id),
                ne(projectLinks.status, 'revoked'),
              ),
            )
            .limit(1)
          if (open)
            throw new ApiError('already_exists', { message: 'A link to this project already exists.' })
        }
        const [row] = await tx
          .insert(projectLinks)
          .values({
            consumerId: consumer.id,
            providerId: prov.id,
            requestedBy: ctx.user.id,
            embeddingEgressAck: input.embedding_egress_ack,
            // the ack is for the provider B's model has now; search ignores it once B moves to another one
            embeddingEgressProvider: input.embedding_egress_ack ? providerOfTag(prov.model) : null,
          })
          .onConflictDoNothing()
          .returning({ id: projectLinks.id })
        id = row?.id
        if (id === undefined && visible) {
          throw new ApiError('already_exists', { message: 'A link to this project already exists.' })
        }
      }
      // the consumer's audit row is written for every accepted request, existing target or not (same trail)
      const data = { provider: input.provider, embedding_egress_ack: input.embedding_egress_ack }
      await writeAudit(tx, webActor(ctx), {
        projectId: consumer.id,
        action: 'link.request',
        summary: requested(input.provider),
        data: { ...data, ...(id && visible ? { link_id: id } : {}) },
      })
      if (id && prov) {
        await writeAudit(tx, webActor(ctx), {
          projectId: prov.id,
          action: 'link.request',
          summary: `an admin of ${consumer.slug} requested a link to ${prov.slug}${input.embedding_egress_ack ? ' (embedding egress acknowledged)' : ''}`,
          data: { link_id: id, consumer: consumer.slug, embedding_egress_ack: input.embedding_egress_ack },
        })
      }
      if (!visible || !id) return { status: 202 as const, link: null }
      return { status: 201 as const, link: linkJson((await loadLink(tx, id)) as LinkRow) }
    })
  }

  /** The provider's admin approves a pending request. The consumer's cap is checked under its project lock. */
  async approve(access: ProjectAccess, id: string): Promise<LinkJson> {
    return this.decide(access, id, 'approve')
  }

  /** The provider's admin rejects a pending request (status `revoked`). */
  async reject(access: ProjectAccess, id: string): Promise<LinkJson> {
    return this.decide(access, id, 'reject')
  }

  private async decide(access: ProjectAccess, id: string, how: 'approve' | 'reject'): Promise<LinkJson> {
    requireRegularProject(access)
    access.assert('link.approve')
    const { project } = access
    return withTx(this.deps.db, async (tx) => {
      await lockLink(tx, id)
      const found = await this.providerLink(tx, project.id, id)
      if (found.link.status !== 'pending') throw wrongState('Only a pending request can be decided.')
      if (how === 'approve') {
        // one project lock: the consumer's, so two approvals cannot both take its fifth slot
        await tx.execute(sql`SELECT 1 FROM projects WHERE id = ${found.link.consumerId} FOR UPDATE`)
        if ((await activeCount(tx, found.link.consumerId)) >= MAX_ACTIVE_LINKS) throw limitReached()
        await tx
          .update(projectLinks)
          .set({ status: 'active', approvedBy: access.ctx.user.id, approvedAt: sql`now()` })
          .where(eq(projectLinks.id, id))
      } else {
        await tx
          .update(projectLinks)
          .set({ status: 'revoked', revokedAt: sql`now()` })
          .where(eq(projectLinks.id, id))
      }
      await this.auditBoth(tx, access, found, `link.${how}`, (pair, actor) =>
        how === 'approve'
          ? `${actor} approved the link ${pair}`
          : `${actor} rejected the link request ${pair}`,
      )
      return linkJson((await loadLink(tx, id)) as LinkRow)
    })
  }

  /** The provider's admin sets what the consumer may do beyond reading (`propose` files proposals, later slice). */
  async setWriteMode(access: ProjectAccess, id: string, mode: LinkWriteMode): Promise<LinkJson> {
    requireRegularProject(access)
    access.assert('link.approve')
    const { project } = access
    return withTx(this.deps.db, async (tx) => {
      await lockLink(tx, id)
      const found = await this.providerLink(tx, project.id, id)
      if (found.link.status === 'revoked') throw wrongState('This link is revoked.')
      if (found.link.writeMode !== mode) {
        await tx.update(projectLinks).set({ writeMode: mode }).where(eq(projectLinks.id, id))
        // switching proposals off ends the ones still waiting (their history stays)
        if (mode === 'none')
          await expireForLink(tx, id, 'the link no longer accepts proposals', webActor(access.ctx))
        await this.auditBoth(
          tx,
          access,
          found,
          'link.write_mode',
          (pair, actor) => `${actor} set write mode ${mode} on the link ${pair}`,
          { write_mode: mode, previous: found.link.writeMode },
        )
      }
      return linkJson((await loadLink(tx, id)) as LinkRow)
    })
  }

  /** An admin of either side revokes (or withdraws a pending request). The row stays, as `revoked`. */
  async revoke(access: ProjectAccess, id: string): Promise<void> {
    requireRegularProject(access)
    const { project } = access
    await withTx(this.deps.db, async (tx) => {
      await lockLink(tx, id)
      const found = await loadLink(tx, id)
      if (!found) throw linkNotFound()
      const asConsumer = found.link.consumerId === project.id
      const asProvider = found.link.providerId === project.id
      if (!asConsumer && !asProvider) throw linkNotFound()
      access.assert(asProvider ? 'link.approve' : 'link.request')
      if (found.link.status === 'revoked') throw linkNotFound()
      await tx
        .update(projectLinks)
        .set({ status: 'revoked', revokedAt: sql`now()` })
        .where(eq(projectLinks.id, id))
      await expireForLink(tx, id, 'the link was revoked', webActor(access.ctx))
      // the link scan's open suggestions and cursor of this direction go; decided rows stay, so a dismissed or accepted
      // pair is not suggested again after a new link (project-links.md section 10)
      await tx
        .delete(linkSuggestions)
        .where(
          and(
            eq(linkSuggestions.state, 'open'),
            eq(linkSuggestions.srcProjectId, found.link.consumerId),
            eq(linkSuggestions.dstProjectId, found.link.providerId),
          ),
        )
      await tx
        .delete(linkScanCursors)
        .where(
          and(
            eq(linkScanCursors.projectId, found.link.consumerId),
            eq(linkScanCursors.peerProjectId, found.link.providerId),
          ),
        )
      await this.auditBoth(
        tx,
        access,
        found,
        'link.revoke',
        (pair, actor) => `${actor} revoked the link ${pair}`,
        { was: found.link.status, side: asProvider ? 'provider' : 'consumer' },
      )
    })
  }

  /** Provider side: the consumer's service tokens, approved for this link and not yet approved. */
  async tokens(access: ProjectAccess, id: string): Promise<LinkTokensResponse> {
    requireRegularProject(access)
    access.assert('link.approve')
    const found = await this.providerLink(this.deps.db, access.project.id, id)
    if (found.link.status !== 'active') throw wrongState('Service tokens are approved on an active link.')
    const rows = await this.deps.db
      .select({
        id: tokens.id,
        name: tokens.name,
        prefix: tokens.prefix,
        role: tokens.role,
        approved: sql<boolean>`${projectLinkTokens.linkId} IS NOT NULL`,
      })
      .from(tokens)
      .leftJoin(
        projectLinkTokens,
        and(eq(projectLinkTokens.tokenId, tokens.id), eq(projectLinkTokens.linkId, id)),
      )
      .where(
        and(
          eq(tokens.projectId, found.link.consumerId),
          eq(tokens.kind, 'service'),
          isNull(tokens.revokedAt),
          or(isNull(tokens.expiresAt), sql`${tokens.expiresAt} > now()`),
        ),
      )
      .orderBy(tokens.name, tokens.id)
    const json = (r: (typeof rows)[number]): LinkTokenJson => ({
      id: r.id,
      name: r.name,
      prefix: r.prefix,
      role: r.role as 'editor' | 'viewer',
    })
    return {
      approved: rows.filter((r) => r.approved).map(json),
      available: rows.filter((r) => !r.approved).map(json),
    }
  }

  /** Provider side: approve one service token of the consumer for this link. */
  async approveToken(access: ProjectAccess, id: string, tokenId: string): Promise<LinkTokensResponse> {
    requireRegularProject(access)
    access.assert('link.approve')
    const { project } = access
    await withTx(this.deps.db, async (tx) => {
      await lockLink(tx, id)
      const found = await this.providerLink(tx, project.id, id)
      if (found.link.status !== 'active') throw wrongState('Service tokens are approved on an active link.')
      const [token] = await tx
        .select({ id: tokens.id, name: tokens.name })
        .from(tokens)
        .where(
          and(
            eq(tokens.id, tokenId),
            eq(tokens.projectId, found.link.consumerId),
            eq(tokens.kind, 'service'),
            isNull(tokens.revokedAt),
            or(isNull(tokens.expiresAt), sql`${tokens.expiresAt} > now()`),
          ),
        )
        .limit(1)
      if (!token) throw new ApiError('not_found', { message: 'No such service token on the consumer.' })
      const [row] = await tx
        .insert(projectLinkTokens)
        .values({ linkId: id, tokenId, approvedBy: access.ctx.user.id })
        .onConflictDoNothing()
        .returning({ tokenId: projectLinkTokens.tokenId })
      if (row) {
        await this.auditBoth(
          tx,
          access,
          found,
          'link.token_approve',
          (pair, actor) => `${actor} approved service token ${token.name} on the link ${pair}`,
          { token_id: tokenId, token_name: token.name },
        )
      }
    })
    return this.tokens(access, id)
  }

  /** Provider side: take an approved service token off the link. */
  async removeToken(access: ProjectAccess, id: string, tokenId: string): Promise<void> {
    requireRegularProject(access)
    access.assert('link.approve')
    const { project } = access
    await withTx(this.deps.db, async (tx) => {
      const found = await this.providerLink(tx, project.id, id)
      const removed = await tx
        .delete(projectLinkTokens)
        .where(and(eq(projectLinkTokens.linkId, id), eq(projectLinkTokens.tokenId, tokenId)))
        .returning({ tokenId: projectLinkTokens.tokenId })
      if (removed.length === 0)
        throw new ApiError('not_found', { message: 'That token is not approved here.' })
      const [token] = await tx
        .select({ name: tokens.name })
        .from(tokens)
        .where(inArray(tokens.id, [tokenId]))
      await this.auditBoth(
        tx,
        access,
        found,
        'link.token_remove',
        (pair, actor) => `${actor} removed service token ${token?.name ?? tokenId} from the link ${pair}`,
        { token_id: tokenId, token_name: token?.name ?? null },
      )
    })
  }

  /** The link `id` as seen from the provider `projectId`; any other project gets 404. */
  private async providerLink(db: DbOrTx, projectId: string, id: string): Promise<LinkRow> {
    const found = await loadLink(db, id)
    if (!found || found.link.providerId !== projectId) throw linkNotFound()
    return found
  }

  /** One audit row in the consumer and one in the provider, both naming the pair. */
  private async auditBoth(
    tx: Tx,
    access: ProjectAccess,
    found: LinkRow,
    action: string,
    summary: (pair: string, actor: string) => string,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    const pair = `${found.consumerSlug} -> ${found.providerSlug}`
    const data = {
      link_id: found.link.id,
      consumer: found.consumerSlug,
      provider: found.providerSlug,
      ...extra,
    }
    for (const projectId of [found.link.consumerId, found.link.providerId]) {
      await writeAudit(tx, webActor(access.ctx), {
        projectId,
        action,
        summary: summary(
          pair,
          projectId === access.project.id ? access.ctx.user.email : `an admin of ${access.project.slug}`,
        ),
        data,
      })
    }
  }
}

/** All rows that are not revoked, then the most recent revoked ones. */
function shown(rows: LinkRow[]): LinkJson[] {
  const open = rows.filter((r) => r.link.status !== 'revoked')
  const revoked = rows.filter((r) => r.link.status === 'revoked').slice(0, REVOKED_SHOWN)
  return [...open, ...revoked].map(linkJson)
}
