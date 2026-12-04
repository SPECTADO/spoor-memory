/**
 * The permission matrix of auth-and-security.md section 7 as one pure function. Every route asks
 * `can(principal, action, target)`; nothing else encodes who may do what. The table-driven test
 * (permissions.test.ts) checks every row of the matrix for every kind of caller on every surface.
 *
 * Visibility is separate: a project the caller cannot see is 404 before any `can` (api.md section 1).
 */
import type { LinkWriteMode, ProjectRole } from '@spoor/shared'
import type { AuthContext } from '../../lib/auth-context.js'
import { roleAtLeast } from '../../lib/auth-context.js'
import { ApiError } from '../../lib/errors.js'

/** One action per row of the matrix (the shared-space rows reuse the item actions with `target.shared`). */
export const ACTIONS = [
  /** Read project items, search, history, backlinks, audit log. Shared target: "read shared space". */
  'project.read',
  /** Create / edit items, pin, verify, archive, restore, relate. Shared target: "write shared space". */
  'item.write',
  /**
   * Create, edit, archive, restore and relate-from library pages (ADR-0014) and skills (ADR-0044: the two
   * human-only spaces share this one right). Humans in the web UI only:
   * project admins and instance admins, or a member holding the library flag (any role, viewer included).
   * Shared target: the shared-space writers. Never a token.
   */
  'library.write',
  /** Hard-delete an item. Shared target: "hard-delete shared item". */
  'item.delete',
  /** Review-queue actions. */
  'review.act',
  /** Create one's own user token. */
  'token.create_own',
  /** Look up, approve or deny a device code for a project. */
  'device.approve',
  /** Revoke a token (`target.ownsToken` for one's own). */
  'token.revoke',
  /** Create / revoke service tokens, see every token of the project. */
  'service_token.manage',
  /** Memberships and roles of a project. */
  'members.manage',
  /** Project settings (name, description, cleanup days, embedding provider, ...). */
  'settings.manage',
  /** Export / import a project. Shared target: "export / import shared space". */
  'project.transfer',
  'project.create',
  'project.delete',
  /** Users (create via invite, disable, delete), `is_admin`, `shared_editor`. */
  'users.manage',
  /** Project invites (non-empty grants, all on own projects). */
  'invite.project',
  /** Reset invites, instance-flag invites. */
  'invite.instance',
  /** Job status, re-embed progress. */
  'jobs.read',
  /** The agent request log of a project (ADR-0018). Never on `_shared`: tokens never target it. */
  'requests.read',
  /** The live agent sessions of a project (0.9): every member. Never on `_shared`: no agent works there. */
  'live.read',
  /**
   * Backups: status, schedule, run, pin, verify, delete, full restore, projects from a backup and their
   * Markdown zips (ADR-0038 to ADR-0041). Instance admins in the web UI only, never a token.
   */
  'backups.manage',
  /**
   * Embedding providers, models, tests, probes, pulls, failures, retry, rekey and both defaults
   * (embedding-providers.md section 10, 0.10). Instance admins in the web UI only, never a token or MCP.
   */
  'embedding.manage',
  /**
   * The list of models a project may pick (`GET /embedding/models/enabled`, 0.10): any signed-in user. Labels,
   * dims and host classes only; no URLs, config or health.
   */
  'embedding.models.read',
  /**
   * Request a link to a provider project (0.11): an admin of the consumer, or an instance admin. Never `_shared`,
   * never a token. Revoking from the consumer's side uses this right too.
   */
  'link.request',
  /**
   * Decide on a link request into this project as the provider (0.11): approve, reject, set the write mode, approve
   * or remove consumer service tokens, and revoke from the provider's side. An admin of the provider, or an
   * instance admin. Never `_shared`, never a token.
   */
  'link.approve',
  /**
   * Remove a foreign relation that points into this project (0.11): the provider's veto over an edge another
   * project wrote (`DELETE …/edges/:id`). An admin of the provider, or an instance admin. Never `_shared`, never a
   * token.
   */
  'edge.remove_incoming',
  /**
   * File a proposal into a linked provider project (0.11): a token whose effective role is at least editor, through a
   * link whose write mode is `propose` (`target.linkWriteMode`). Never a cookie user (they write directly), never the
   * shared space.
   */
  'item.propose',
  /**
   * Accept or reject a proposal filed into this project (0.11): an editor or higher of the target, re-checked at use.
   * Web only, never a token, never `_shared`.
   */
  'proposal.decide',
  /**
   * The AI judge's provider, its key, its daily budget, the test call and the usage table (0.11, project-links.md
   * section 11). Instance admins in the web UI only, never a token or MCP. A project admin switches the judge on for
   * their project with `settings.manage` (`links.scan.judge`).
   */
  'judge.manage',
] as const
export type Action = (typeof ACTIONS)[number]

export type Surface = 'web' | 'rest' | 'mcp'

/** A cookie user, with their membership in the target project (never one on `_shared`). */
export interface WebPrincipal {
  surface: 'web'
  isAdmin: boolean
  sharedEditor: boolean
  membership: ProjectRole | null
  /** The membership's library flag (`memberships.library_editor`); never set on `_shared`. */
  libraryEditor: boolean
}

/** A bearer token: its effective role in its own project (mcp.md section 2), `null` when none. */
export interface BearerPrincipal {
  surface: 'rest' | 'mcp'
  role: ProjectRole | null
}

export type Principal = WebPrincipal | BearerPrincipal

export interface Target {
  /** The target project is `_shared`. */
  shared?: boolean
  /** `token.revoke`: the token belongs to the caller. */
  ownsToken?: boolean
  /** `item.propose`: the write mode of the link the proposal goes through. */
  linkWriteMode?: LinkWriteMode
}

function canWeb(p: WebPrincipal, action: Action, t: Target): boolean {
  const ia = p.isAdmin
  const shared = t.shared === true
  // the effective project role: instance admins count as project admin everywhere (section 7 rules)
  const role: ProjectRole | null = ia ? 'admin' : shared ? null : p.membership
  const member = role !== null
  const pa = role === 'admin'
  const sharedWriter = ia || p.sharedEditor
  switch (action) {
    case 'project.read':
      return shared ? true : member
    case 'item.write':
    case 'review.act':
      return shared ? sharedWriter : roleAtLeast(role, 'editor')
    case 'proposal.decide':
      return !shared && roleAtLeast(role, 'editor')
    case 'item.propose':
      return false
    case 'library.write':
      return shared ? sharedWriter : pa || (member && p.libraryEditor)
    case 'item.delete':
      return shared ? sharedWriter : pa
    case 'token.create_own':
    case 'device.approve':
    case 'live.read':
      return !shared && member
    case 'token.revoke':
      return !shared && (pa || (member && t.ownsToken === true))
    case 'service_token.manage':
    case 'link.request':
    case 'link.approve':
    case 'edge.remove_incoming':
    case 'members.manage':
    case 'invite.project':
    case 'requests.read':
      return !shared && pa
    case 'settings.manage':
    case 'project.transfer':
    case 'jobs.read':
      return shared ? ia : pa
    case 'project.delete':
      return !shared && ia
    case 'project.create':
    case 'users.manage':
    case 'invite.instance':
    case 'backups.manage':
    case 'embedding.manage':
    case 'judge.manage':
      return ia
    case 'embedding.models.read':
      return true
  }
}

function canBearer(p: BearerPrincipal, action: Action, t: Target): boolean {
  switch (action) {
    case 'project.read':
      // shared items are readable through any valid project token
      return p.role !== null
    case 'item.write':
      // UT >= editor, ST[editor]; never the shared space
      return t.shared !== true && roleAtLeast(p.role, 'editor')
    case 'item.propose':
      // the link must be readable (the caller checked) and open to proposals; the role is the token's effective one
      return t.shared !== true && t.linkWriteMode === 'propose' && roleAtLeast(p.role, 'editor')
    default:
      return false
  }
}

export function can(p: Principal, action: Action, target: Target = {}): boolean {
  return p.surface === 'web' ? canWeb(p, action, target) : canBearer(p, action, target)
}

/**
 * `can` or throw: web 403 `forbidden`; bearer `read_only_space` for any write on the shared space or any
 * library or skill write, otherwise 403 `forbidden_role` (a viewer or read-only token).
 */
export function assertCan(p: Principal, action: Action, target: Target = {}): void {
  if (can(p, action, target)) return
  if (p.surface === 'web') throw new ApiError('forbidden', { message: 'You may not do this here.' })
  if (target.shared && action !== 'project.read') {
    throw new ApiError('read_only_space', {
      message: 'The shared space is read-only for tokens.',
      hint: 'Shared items are edited by humans in the web UI.',
    })
  }
  if (action === 'library.write') {
    throw new ApiError('read_only_space', {
      message: 'Library pages and skills are read-only for tokens.',
      hint: 'Library pages and skills are edited by humans with the library right in the web UI.',
    })
  }
  throw new ApiError('forbidden_role', {
    message: 'This token may not do this.',
    hint: 'Ask a project admin for the editor role or a token without the read-only cap.',
  })
}

/** The principal of a bearer request (its role is already the effective, capped one). */
export function bearerPrincipal(ctx: AuthContext, surface: 'rest' | 'mcp' = 'rest'): BearerPrincipal {
  return { surface, role: ctx.role }
}

/**
 * The principal of a cookie user for a project in which they hold `membership` (or none), with that
 * membership's library flag.
 */
export function webPrincipal(
  user: { isAdmin: boolean; sharedEditor: boolean },
  membership: ProjectRole | null,
  libraryEditor = false,
): WebPrincipal {
  return {
    surface: 'web',
    isAdmin: user.isAdmin,
    sharedEditor: user.sharedEditor,
    membership,
    libraryEditor: membership !== null && libraryEditor,
  }
}
