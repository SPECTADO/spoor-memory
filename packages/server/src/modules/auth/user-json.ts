/** A user row as the API and the AuthContext see it (no service needed, so every file of the module can use it). */
import type { UserJson } from '@spoor/shared'
import type { users } from '../../db/schema.js'
import type { AuthUser } from '../../lib/auth-context.js'

type UserRow = typeof users.$inferSelect

export function userJson(u: Pick<UserRow, 'id' | 'email' | 'name' | 'isAdmin' | 'sharedEditor'>): UserJson {
  return { id: u.id, email: u.email, name: u.name, is_admin: u.isAdmin, shared_editor: u.sharedEditor }
}

export function authUser(u: UserRow): AuthUser {
  return { id: u.id, email: u.email, name: u.name, isAdmin: u.isAdmin, sharedEditor: u.sharedEditor }
}
