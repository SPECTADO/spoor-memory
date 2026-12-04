/**
 * Ending proposals without a human (docs/design/project-links.md section 8): when a link is revoked or its write mode
 * goes back to `none`, its pending proposals become `expired` in the same transaction (the history stays); the
 * `cleanup` job expires the ones nobody decided in 30 days. Each gets a `proposal.expire` audit row in the target.
 */
import { PROPOSAL_EXPIRE_DAYS } from '@spoor/shared'
import { and, eq, sql } from 'drizzle-orm'
import { proposals } from '../../db/schema.js'
import { type AuditActor, systemActor, writeAudit } from '../../lib/audit.js'
import type { Tx } from '../../lib/db.js'

async function expire(
  tx: Tx,
  actor: AuditActor,
  where: ReturnType<typeof and>,
  why: string,
): Promise<number> {
  const rows = await tx
    .update(proposals)
    .set({ status: 'expired', decidedAt: sql`now()` })
    .where(and(eq(proposals.status, 'pending'), where))
    .returning({ projectId: proposals.projectId, number: proposals.number, consumer: proposals.consumerSlug })
  for (const r of rows) {
    await writeAudit(tx, actor, {
      projectId: r.projectId,
      action: 'proposal.expire',
      summary: `proposal P${r.number} from ${r.consumer} expired: ${why}`,
      data: { proposal: r.number, consumer: r.consumer, reason: why },
    })
  }
  return rows.length
}

/** A link ended or lost its `propose` mode: its pending proposals expire now. */
export function expireForLink(tx: Tx, linkId: string, why: string, actor: AuditActor): Promise<number> {
  return expire(tx, actor, eq(proposals.linkId, linkId), why)
}

/** The consumer project is being deleted: what it filed and nobody decided expires now (its link goes with it). */
export function expireForConsumer(
  tx: Tx,
  consumerId: string,
  why: string,
  actor: AuditActor,
): Promise<number> {
  return expire(tx, actor, eq(proposals.consumerId, consumerId), why)
}

/** One pending proposal found past its 30 days when someone tries to accept it (before the cleanup job came). */
export function expireOne(tx: Tx, id: string, actor: AuditActor): Promise<number> {
  return expire(tx, actor, eq(proposals.id, id), `pending for ${PROPOSAL_EXPIRE_DAYS} days`)
}

/** The cleanup job: pending for more than 30 days. */
export function expireStale(tx: Tx): Promise<number> {
  return expire(
    tx,
    systemActor,
    sql`${proposals.createdAt} < now() - make_interval(days => ${PROPOSAL_EXPIRE_DAYS}::int)`,
    `pending for ${PROPOSAL_EXPIRE_DAYS} days`,
  )
}
