/**
 * Accounts and sessions (auth-and-security.md sections 2, 3, 7; api.md sections 1 and 2.2).
 * No Hono here: routes.ts parses requests and calls these with the caller's AuthContext.
 */
import type {
  AdminUserJson,
  MeResponse,
  MeTwoFactorJson,
  MfaRequiredResponse,
  ProjectRole,
  UserJson,
} from '@spoor/shared'
import { and, asc, eq, gt, ilike, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core'
import { memberships, projects, sessions, tokens, users } from '../../db/schema.js'
import { webActor, writeAudit } from '../../lib/audit.js'
import type { AuthUser } from '../../lib/auth-context.js'
import { type DbOrTx, escapeLike, type Tx, withTx } from '../../lib/db.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError } from '../../lib/errors.js'
import { decodeTypedCursor, page } from '../../lib/pagination.js'
import { deleteChallenge, deleteUserChallenges } from './challenges.js'
import { isTwoFactorOn, lockUser, usersWithTwoFactor } from './factors.js'
import { revokeUnbackedInvites } from './invites.js'
import type { UserContext } from './middleware.js'
import { needsRehash, type PasswordHasher } from './passwords.js'
import { createSession, deleteSession, deleteUserSessions } from './sessions.js'
import {
  invalidCredentials,
  type LoginDone,
  type LoginRequestContext,
  type TwoFactorService,
} from './two-factor.js'
import { userJson } from './user-json.js'

type UserRow = typeof users.$inferSelect

/** Memberships of regular projects (the shared project never has any). */
export async function membershipsOf(db: DbOrTx, userIds: string[]) {
  if (userIds.length === 0) return new Map<string, MeResponse['memberships']>()
  const rows = await db
    .select({
      userId: memberships.userId,
      role: memberships.role,
      id: projects.id,
      slug: projects.slug,
      name: projects.name,
    })
    .from(memberships)
    .innerJoin(projects, eq(projects.id, memberships.projectId))
    .where(inArray(memberships.userId, userIds))
    .orderBy(asc(projects.slug))
  const out = new Map<string, MeResponse['memberships']>()
  for (const r of rows) {
    const list = out.get(r.userId) ?? []
    list.push({ project: { id: r.id, slug: r.slug, name: r.name }, role: r.role as ProjectRole })
    out.set(r.userId, list)
  }
  return out
}

/**
 * Serialises every change that could remove the last enabled instance admin, so two concurrent
 * demotions cannot both pass the check.
 */
async function lockAdminSet(tx: Tx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('spoor-instance-admins'))`)
}

async function otherEnabledAdmins(tx: Tx, exceptUserId: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(users)
    .where(and(eq(users.isAdmin, true), isNull(users.disabledAt), ne(users.id, exceptUserId)))
  return row?.n ?? 0
}

const lastAdmin = () =>
  new ApiError('last_admin', {
    message: 'This would remove the last instance admin.',
    hint: 'Make another user an instance admin first.',
  })

export class AuthService {
  constructor(
    private readonly deps: ServerDeps,
    private readonly hasher: PasswordHasher,
    private readonly twoFactor: TwoFactorService,
  ) {}

  /**
   * Unknown email, wrong password and disabled user look the same (and cost the same). Only after a right password
   * does the answer depend on 2FA: with it there is no session yet (`mfa`), only the state for the second step.
   */
  async login(
    email: string,
    password: string,
    req: LoginRequestContext,
  ): Promise<LoginDone | { mfa: MfaRequiredResponse; cookie: string }> {
    const { db } = this.deps
    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1)
    if (!user || user.disabledAt !== null) {
      await this.hasher.dummyVerify(password)
      throw invalidCredentials()
    }
    if (!(await this.hasher.verify(password, user.passwordHash))) throw invalidCredentials()
    const verifiedHash = await this.#rehash(user, password)
    const done = (await isTwoFactorOn(db, user.id))
      ? null
      : await this.#plainLogin(user.id, verifiedHash, req)
    if (done) return done
    const started = await this.twoFactor.startLogin(user.id, verifiedHash, req.challenge)
    if (!started) throw invalidCredentials()
    return { mfa: started.body, cookie: started.cookie }
  }

  /**
   * The hash the password was verified against, for the checks under the lock: the stored one, or a fresh one when the
   * parameters were outdated. A password that changed in the meantime is not overwritten; the login then compares with
   * what is stored now (another login may have re-hashed the same password).
   */
  async #rehash(user: UserRow, password: string): Promise<string> {
    if (!needsRehash(user.passwordHash)) return user.passwordHash
    const { db } = this.deps
    const fresh = await this.hasher.hash(password)
    const updated = await db
      .update(users)
      .set({ passwordHash: fresh })
      .where(and(eq(users.id, user.id), eq(users.passwordHash, user.passwordHash)))
      .returning({ id: users.id })
    if (updated.length > 0) return fresh
    const [now] = await db.select({ hash: users.passwordHash }).from(users).where(eq(users.id, user.id))
    if (!now || !(await this.hasher.verify(password, now.hash))) throw invalidCredentials()
    return now.hash
  }

  /** The session of a user without 2FA; null when 2FA was switched on since it was looked at. */
  #plainLogin(userId: string, verifiedHash: string, req: LoginRequestContext): Promise<LoginDone | null> {
    return withTx(this.deps.db, async (tx) => {
      const user = await lockUser(tx, userId, 'share')
      if (!user || user.disabledAt !== null || user.passwordHash !== verifiedHash) throw invalidCredentials()
      if (await isTwoFactorOn(tx, userId)) return null
      if (req.challenge) await deleteChallenge(tx, req.challenge)
      if (req.oldSession) await deleteSession(tx, req.oldSession)
      return { user: userJson(user), sid: await createSession(tx, userId, req.userAgent) }
    })
  }

  async logout(idHash: Buffer | undefined): Promise<void> {
    if (idHash) await deleteSession(this.deps.db, idHash)
  }

  async me(user: AuthUser, twoFactor: MeTwoFactorJson): Promise<MeResponse> {
    const [row] = await this.deps.db.select().from(users).where(eq(users.id, user.id)).limit(1)
    if (!row) throw new ApiError('unauthenticated')
    const ms = await membershipsOf(this.deps.db, [user.id])
    return { user: userJson(row), memberships: ms.get(user.id) ?? [], two_factor: twoFactor }
  }

  async updateMe(ctx: UserContext, name: string): Promise<UserJson> {
    return withTx(this.deps.db, async (tx) => {
      const [row] = await tx.update(users).set({ name }).where(eq(users.id, ctx.user.id)).returning()
      if (!row) throw new ApiError('unauthenticated')
      await writeAudit(tx, webActor(ctx), {
        action: 'user.update',
        summary: `${row.email} changed their name`,
        data: { user_id: row.id, fields: ['name'] },
      })
      return userJson(row)
    })
  }

  /**
   * Every other session of the user is deleted; the current one stays. Open logins end too. The count of wrong codes
   * stays: this needs only the password, so whoever guesses codes with it could start the count again at will.
   */
  async changePassword(ctx: UserContext, current: string, next: string, keepSession: Buffer | undefined) {
    const { db } = this.deps
    const [row] = await db.select().from(users).where(eq(users.id, ctx.user.id)).limit(1)
    if (!row) throw new ApiError('unauthenticated')
    if (!(await this.hasher.verify(current, row.passwordHash))) throw invalidCredentials()
    const hash = await this.hasher.hash(next)
    await withTx(db, async (tx) => {
      const locked = await lockUser(tx, row.id, 'update')
      // changed while the hashes were computed: the password that was checked is no longer the current one
      if (locked?.passwordHash !== row.passwordHash) throw invalidCredentials()
      await tx
        .update(users)
        .set({ passwordHash: hash, passwordChangedAt: sql`now()` })
        .where(eq(users.id, row.id))
      await deleteUserSessions(tx, row.id, keepSession)
      await deleteUserChallenges(tx, row.id)
      await writeAudit(tx, webActor(ctx), {
        action: 'user.password_change',
        summary: `${row.email} changed their password`,
        data: { user_id: row.id },
      })
    })
  }
}

/** Instance-admin user management (api.md section 2.2). Users are created only through invites. */
export class UserService {
  constructor(private readonly deps: ServerDeps) {}

  async #toJson(rows: UserRow[]): Promise<AdminUserJson[]> {
    const ids = rows.map((r) => r.id)
    const ms = await membershipsOf(this.deps.db, ids)
    const withTwoFactor = await usersWithTwoFactor(this.deps.db, ids)
    return rows.map((r) => ({
      ...userJson(r),
      disabled_at: r.disabledAt?.toISOString() ?? null,
      created_at: r.createdAt.toISOString(),
      memberships: ms.get(r.id) ?? [],
      two_factor: withTwoFactor.has(r.id),
    }))
  }

  async list(q: string | undefined, cursor: string | undefined, limit: number) {
    const conds = []
    if (q) {
      const pat = `${escapeLike(q.trim().toLowerCase())}%`
      conds.push(or(ilike(users.email, pat), ilike(users.name, pat)))
    }
    if (cursor) {
      const [email, id] = decodeTypedCursor(cursor, ['string', 'uuid'] as const)
      conds.push(or(gt(users.email, email), and(eq(users.email, email), gt(users.id, id))))
    }
    const rows = await this.deps.db
      .select()
      .from(users)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(asc(users.email), asc(users.id))
      .limit(limit + 1)
    const json = await this.#toJson(rows)
    const byId = new Map(json.map((j) => [j.id, j]))
    return page(
      rows,
      limit,
      (r) => [r.email, r.id],
      (r) => byId.get(r.id) as AdminUserJson,
    )
  }

  async get(id: string): Promise<AdminUserJson> {
    const [row] = await this.deps.db.select().from(users).where(eq(users.id, id)).limit(1)
    if (!row) throw new ApiError('not_found')
    const [json] = await this.#toJson([row])
    return json as AdminUserJson
  }

  /**
   * Disabling deletes the user's sessions and open logins; disabling or demoting revokes the open invites the user no
   * longer backs. Removing the last enabled instance admin is 409 `last_admin`.
   */
  async update(
    ctx: UserContext,
    id: string,
    patch: { name?: string; is_admin?: boolean; shared_editor?: boolean; disabled?: boolean },
  ): Promise<AdminUserJson> {
    await withTx(this.deps.db, async (tx) => {
      await lockAdminSet(tx)
      const [row] = await tx.select().from(users).where(eq(users.id, id)).for('update')
      if (!row) throw new ApiError('not_found')
      const wasActiveAdmin = row.isAdmin && row.disabledAt === null
      const willBeActiveAdmin =
        (patch.is_admin ?? row.isAdmin) &&
        (patch.disabled === undefined ? row.disabledAt === null : !patch.disabled)
      if (wasActiveAdmin && !willBeActiveAdmin && (await otherEnabledAdmins(tx, id)) === 0) throw lastAdmin()

      const set: PgUpdateSetSource<typeof users> = {}
      const fields: string[] = []
      if (patch.name !== undefined && patch.name !== row.name) {
        set.name = patch.name
        fields.push('name')
      }
      if (patch.is_admin !== undefined && patch.is_admin !== row.isAdmin) {
        set.isAdmin = patch.is_admin
        fields.push('is_admin')
      }
      if (patch.shared_editor !== undefined && patch.shared_editor !== row.sharedEditor) {
        set.sharedEditor = patch.shared_editor
        fields.push('shared_editor')
      }
      const disabling = patch.disabled === true && row.disabledAt === null
      if (disabling) {
        set.disabledAt = sql`now()`
        fields.push('disabled')
      }
      if (patch.disabled === false && row.disabledAt !== null) {
        set.disabledAt = null
        fields.push('enabled')
      }
      if (fields.length === 0) return
      await tx.update(users).set(set).where(eq(users.id, id))
      if (disabling) {
        await deleteUserSessions(tx, id)
        await deleteUserChallenges(tx, id)
      }
      // a disabled or demoted creator no longer backs their open invites (accept re-checks it as well)
      const invitesRevoked = disabling || set.isAdmin === false ? await revokeUnbackedInvites(tx, id) : 0
      await writeAudit(tx, webActor(ctx), {
        action: 'user.update',
        summary: `${ctx.user.email} updated ${row.email}: ${fields.join(', ')}`,
        data: {
          user_id: id,
          fields,
          ...(fields.includes('is_admin') ? { is_admin: patch.is_admin } : {}),
          ...(fields.includes('shared_editor') ? { shared_editor: patch.shared_editor } : {}),
          ...(invitesRevoked ? { invites_revoked: invitesRevoked } : {}),
        },
      })
    })
    return this.get(id)
  }

  /**
   * `confirm` must equal the user's email. Tokens, sessions and memberships cascade; the user's open
   * invites are revoked first.
   */
  async delete(ctx: UserContext, id: string, confirm: string | undefined): Promise<void> {
    await withTx(this.deps.db, async (tx) => {
      await lockAdminSet(tx)
      const [row] = await tx.select().from(users).where(eq(users.id, id)).for('update')
      if (!row) throw new ApiError('not_found')
      if ((confirm ?? '').trim().toLowerCase() !== row.email) {
        throw new ApiError('invalid_input', {
          message: 'confirm must equal the user’s email.',
          details: { issues: [{ path: 'confirm', message: 'must equal the email' }] },
        })
      }
      if (row.isAdmin && row.disabledAt === null && (await otherEnabledAdmins(tx, id)) === 0)
        throw lastAdmin()
      const invitesRevoked = await revokeUnbackedInvites(tx, id, true)
      await tx.delete(users).where(eq(users.id, id))
      await writeAudit(tx, webActor(ctx), {
        action: 'user.delete',
        summary: `${ctx.user.email} deleted ${row.email}`,
        data: {
          user_id: id,
          email: row.email,
          ...(invitesRevoked ? { invites_revoked: invitesRevoked } : {}),
        },
      })
    })
  }
}

/** Used by the reset-invite path: revoke every live API token of a user. */
export async function revokeUserTokens(db: DbOrTx, userId: string): Promise<number> {
  const rows = await db
    .update(tokens)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(tokens.userId, userId), isNull(tokens.revokedAt)))
    .returning({ id: tokens.id })
  return rows.length
}

/** Live sessions of a user (tests and the admin UI). */
export async function countSessions(db: DbOrTx, userId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(sessions)
    .where(eq(sessions.userId, userId))
  return row?.n ?? 0
}
