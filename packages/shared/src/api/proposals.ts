/**
 * Proposals (0.11, docs/design/project-links.md section 8): a write an agent of a linked consumer project filed into a
 * provider project. Request and response shapes of the cookie routes under `/api/v1/projects/:slug/proposals`
 * (`:slug` is the target, the provider). Nothing is an item until a human of the target accepts.
 */
import { z } from 'zod'

export const PROPOSAL_STATUSES = ['pending', 'accepted', 'rejected', 'expired'] as const
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number]
export const PROPOSAL_OPS = ['remember', 'decide'] as const
export type ProposalOp = (typeof PROPOSAL_OPS)[number]

/** At most this many pending proposals per link; a further one is refused (409 `proposal_limit`). */
export const PROPOSAL_PENDING_CAP = 50
/** The stored payload (the validated tool input) is at most this many bytes of JSON. */
export const PROPOSAL_PAYLOAD_MAX = 64 * 1024
/** A pending proposal expires after this many days (the `cleanup` job), or at once when its link ends. */
export const PROPOSAL_EXPIRE_DAYS = 30

/**
 * The stored input of `spoor_remember` / `spoor_decide` with `project` set. `relations[].to` are item uuids inside the
 * target project; `supersedes` is never stored.
 */
export interface ProposalPayload {
  title: string
  type?: string
  body?: string
  confidence?: string
  anchors?: string[]
  tags?: string[]
  relations?: { kind: string; to: string }[]
  allow_duplicate?: boolean
}

export interface ProposalJson {
  id: string
  /** The `P<number>` of the target project. */
  number: number
  /** The target (the project the page is read from). */
  project: string
  status: ProposalStatus
  op: ProposalOp
  /** Who filed it: the consumer project and the token (snapshots; the consumer may be gone). */
  consumer: string
  token_name: string
  /** Display names of what the relations point at in the target, resolved at read time. */
  relations: { kind: string; to: string; handle: string | null; title: string | null }[]
  payload: ProposalPayload
  /** The created item's handle, once accepted (and while the item exists). */
  item: string | null
  decided_by: string | null
  decided_at: string | null
  created_at: string
  /** `created_at` plus 30 days. */
  expires_at: string
}

export interface ProposalsResponse {
  items: ProposalJson[]
  /** Pending proposals of the project (the review tab's badge). */
  pending: number
}

/** `POST …/proposals/:n/accept`: `allow_duplicate` saves it although a near-copy exists (after the human saw it). */
export const proposalAcceptBody = z.strictObject({ allow_duplicate: z.boolean().default(false) })
export type ProposalAcceptBody = z.input<typeof proposalAcceptBody>

export const proposalListQuery = z.strictObject({
  status: z.enum(PROPOSAL_STATUSES).optional(),
})

/** The reply of accept: the decided proposal and the item it created. */
export interface ProposalAcceptResponse {
  proposal: ProposalJson
  item: { handle: string; title: string }
}
