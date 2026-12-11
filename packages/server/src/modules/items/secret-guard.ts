/**
 * The write-time secret guard (auth-and-security.md section 19). `findSecrets` scans the text fields a write
 * changes (title, body, string values of the extras) with the shared scanner; `enforceSecrets` applies the
 * project's `write_guard.secrets` mode for the write path: `block` throws 400 `secret_detected`, `warn` writes an
 * `item.secret_guard` audit row and returns the `secret_detected` warning (MCP: a `note:` line). Field names and
 * labels only, never the matched text: not in the error, the warning, the audit row or a log line.
 *
 * The write primitives call it (`insertNew` for every new item, `writeContent` for every content change), so
 * every path is covered; create and update also call `assertNoSecrets` before the embedding call, so a refused
 * secret never reaches an embedding provider.
 */
import {
  resolveProjectSettings,
  type SecretGuardMode,
  secretGuardMode,
  secretLabels,
  stricterSecretGuardMode,
} from '@spoor/shared'
import { eq } from 'drizzle-orm'
import { auditLog, projects } from '../../db/schema.js'
import type { DbOrTx } from '../../lib/db.js'
import { ApiError } from '../../lib/errors.js'

export interface SecretFinding {
  /** `title`, `body` or `extra.<key>`. */
  field: string
  labels: string[]
}

/** The `secret_detected` warning of a saved write (REST `warnings`, MCP `note:`). */
export interface SecretWarning {
  code: 'secret_detected'
  findings: SecretFinding[]
  /** The full note text, e.g. `body looks like it holds a GitHub token`. */
  message: string
}

/** Where a content write hands its warning back (assigned, not appended, so a retried transaction does not repeat it). */
export interface SecretSink {
  warning: SecretWarning | null
}

interface TextFields {
  title: string
  body: string
  extras: Record<string, unknown>
}

/** String leaves of the extras by dotted path (`extra.name`, `extra.links.0`). */
function stringLeaves(v: unknown, path: string, out: Map<string, string>): Map<string, string> {
  if (typeof v === 'string') out.set(path, v)
  else if (Array.isArray(v)) {
    for (const [i, x] of v.entries()) stringLeaves(x, `${path}.${i}`, out)
  } else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) stringLeaves(x, `${path}.${k}`, out)
  }
  return out
}

/**
 * The fields of `next` that changed against `prev` (all of them on a create, `prev` null) and hold a secret. A field
 * the write leaves as it was is not scanned again, so a status change or a title edit of an item flagged earlier
 * passes.
 */
export function findSecrets(next: TextFields, prev: TextFields | null): SecretFinding[] {
  const out: SecretFinding[] = []
  const check = (field: string, text: string) => {
    const labels = secretLabels(text)
    if (labels.length > 0) out.push({ field, labels })
  }
  if (!prev || prev.title !== next.title) check('title', next.title)
  if (!prev || prev.body !== next.body) check('body', next.body)
  const before = prev ? stringLeaves(prev.extras, 'extra', new Map()) : new Map<string, string>()
  for (const [path, text] of stringLeaves(next.extras, 'extra', new Map())) {
    if (before.get(path) !== text) check(path, text)
  }
  return out
}

const article = (label: string) => (/^(?:[AEIO]|npm)/.test(label) ? `an ${label}` : `a ${label}`)

/** `body looks like it holds a GitHub token; title looks like it holds an AWS access key id`. */
export function secretMessage(findings: readonly SecretFinding[]): string {
  return findings
    .map((f) => `${f.field} looks like it holds ${f.labels.map(article).join(' and ')}`)
    .join('; ')
}

export const SECRET_HINT = 'remove the secret (name where it lives instead) and retry'

export function secretDetected(findings: SecretFinding[]): ApiError {
  return new ApiError('secret_detected', {
    message: secretMessage(findings),
    hint: SECRET_HINT,
    details: { findings },
  })
}

/** The project's guard mode for a write through `via` (one settings read; only called when something was found). */
export async function guardModeOf(
  db: DbOrTx,
  projectId: string,
  via: 'mcp' | 'web' | 'cli' | 'import',
  stored?: unknown,
): Promise<SecretGuardMode> {
  let settings = stored
  if (settings === undefined) {
    const [p] = await db
      .select({ settings: projects.settings })
      .from(projects)
      .where(eq(projects.id, projectId))
    settings = p?.settings
  }
  return secretGuardMode(resolveProjectSettings(settings), via)
}

/**
 * Refuse a write early (before the embedding call and outside its transaction): when `next` holds a secret and the
 * project blocks writes through the actor's path, an `item.secret_guard` row (`blocked`) is written and
 * `secret_detected` thrown. Warnings are left to the write primitives.
 */
export async function assertNoSecrets(
  db: DbOrTx,
  args: {
    projectId: string
    actor: GuardActor
    /** The item an update changes; null on a create. */
    item: { id: string; handle: string } | null
    next: TextFields
    prev: TextFields | null
  },
): Promise<void> {
  const findings = findSecrets(args.next, args.prev)
  if (findings.length === 0) return
  if ((await guardModeOf(db, args.projectId, args.actor.via)) !== 'block') return
  await auditSecret(db, { ...args, findings, action: 'blocked' })
  throw secretDetected(findings)
}

/**
 * The secret check of a proposal when it is filed: the stricter of the target's and the consumer's effective mode for
 * an MCP write (`block` over `warn` over `off`). `block` writes the `blocked` audit row and throws `secret_detected`;
 * `warn` writes a `warned` audit row (no item yet; the accept checks again under the target's own mode); Both `off`
 * saves it unchecked. Both rows go to the target project, whose members review the proposal.
 */
export async function assertNoSecretsInProposal(
  db: DbOrTx,
  args: {
    targetProjectId: string
    consumerProjectId: string
    actor: GuardActor
    next: TextFields
  },
): Promise<void> {
  const findings = findSecrets(args.next, null)
  if (findings.length === 0) return
  const [target, consumer] = await Promise.all([
    guardModeOf(db, args.targetProjectId, 'mcp'),
    guardModeOf(db, args.consumerProjectId, 'mcp'),
  ])
  const mode = stricterSecretGuardMode(target, consumer)
  if (mode === 'off') return
  const row = { projectId: args.targetProjectId, actor: args.actor, item: null, findings }
  if (mode === 'warn') return auditSecret(db, { ...row, action: 'warned' })
  await auditSecret(db, { ...row, action: 'blocked' })
  throw secretDetected(findings)
}

/** Who wrote it, as the audit row stores it (the `Actor` of writes.ts, or an importer). */
export interface GuardActor {
  userId: string | null
  label: string
  tokenId: string | null
  via: 'mcp' | 'web' | 'cli' | 'import'
  clientName: string | null
}

/**
 * Apply the guard to a write that is about to be (or was just) stored, inside its transaction: `block` throws,
 * `warn` writes the `item.secret_guard` audit row and returns the warning, `off` or nothing found returns null.
 */
export async function enforceSecrets(
  tx: DbOrTx,
  args: {
    projectId: string
    item: { id: string; handle: string } | null
    actor: GuardActor
    findings: SecretFinding[]
    /** The project's stored settings when the caller has them (saves the read). */
    settings?: unknown
  },
): Promise<SecretWarning | null> {
  const { findings, actor } = args
  if (findings.length === 0) return null
  const mode = await guardModeOf(tx, args.projectId, actor.via, args.settings)
  if (mode === 'off') return null
  // the backstop of a path that did not check early: the transaction rolls back, so no audit row here
  if (mode === 'block') throw secretDetected(findings)
  await auditSecret(tx, { ...args, action: 'warned' })
  return { code: 'secret_detected', findings, message: secretMessage(findings) }
}

/** The `item.secret_guard` audit row: labels, fields and the action, never the value. */
export async function auditSecret(
  db: DbOrTx,
  args: {
    projectId: string
    item: { id: string; handle: string } | null
    actor: GuardActor
    findings: SecretFinding[]
    action: 'blocked' | 'warned'
  },
): Promise<void> {
  const labels = [...new Set(args.findings.flatMap((f) => f.labels))]
  const fields = args.findings.map((f) => f.field)
  await db.insert(auditLog).values({
    projectId: args.projectId,
    actorUserId: args.actor.userId,
    actorLabel: args.actor.label,
    tokenId: args.actor.tokenId,
    via: args.actor.via,
    clientName: args.actor.clientName,
    action: 'item.secret_guard',
    itemId: args.item?.id ?? null,
    itemHandle: args.item?.handle ?? null,
    summary:
      `${args.action === 'blocked' ? 'refused' : 'saved'} a write that looks like it holds ${labels.map(article).join(', ')} (${fields.join(', ')})`.slice(
        0,
        300,
      ),
    data: { action: args.action, labels, fields, findings: args.findings },
  })
}
