/**
 * Project links (0.11, docs/design/project-links.md): request and response shapes of the cookie routes under
 * `/api/v1/projects/:slug/links`. A link is a one-way grant: the provider lets the consumer read it.
 */
import { z } from 'zod'
import { projectSlugSchema } from './projects.js'

export const LINK_STATUSES = ['pending', 'active', 'revoked'] as const
export type LinkStatus = (typeof LINK_STATUSES)[number]
export const LINK_WRITE_MODES = ['none', 'propose'] as const
export type LinkWriteMode = (typeof LINK_WRITE_MODES)[number]
/** At most this many active links per consumer (checked on request and on approval). */
export const MAX_ACTIVE_LINKS = 5

/** `POST /projects/:slug/links` (the consumer's admin). */
export const linkRequestBody = z.strictObject({
  provider: projectSlugSchema,
  /** The consumer's admin accepts that their queries go to the provider's embedding provider when it differs. */
  embedding_egress_ack: z.boolean().default(false),
})
export type LinkRequestBody = z.input<typeof linkRequestBody>

/** `PATCH /projects/:slug/links/:id` (the provider's admin). */
export const linkPatchBody = z.strictObject({ write_mode: z.enum(LINK_WRITE_MODES) })
export type LinkPatchBody = z.input<typeof linkPatchBody>

export interface LinkProjectJson {
  slug: string
  name: string
}

export interface LinkJson {
  id: string
  consumer: LinkProjectJson
  provider: LinkProjectJson
  status: LinkStatus
  write_mode: LinkWriteMode
  embedding_egress_ack: boolean
  /**
   * The two projects use different embedding models, so the link scan skips this link (0.11). Optional: a server
   * before the link scan leaves it out.
   */
  models_differ?: boolean
  requested_by: string | null
  approved_by: string | null
  created_at: string
  approved_at: string | null
  revoked_at: string | null
}

/**
 * `GET /projects/:slug/links`. `outgoing`: links this project consumes; `incoming`: links where it is the provider.
 * Outgoing rows to a provider the viewer cannot see are listed only while active (no existence oracle).
 */
export interface LinksResponse {
  outgoing: LinkJson[]
  incoming: LinkJson[]
}

/**
 * `POST /projects/:slug/links`: 201 with the link when the requester can see the provider; 202 with `link: null`
 * otherwise, the same answer whether the provider exists or not.
 */
export interface LinkRequestResponse {
  link: LinkJson | null
}

export interface LinkTokenJson {
  id: string
  name: string
  prefix: string
  role: 'editor' | 'viewer'
}

/** `GET /projects/:slug/links/:id/tokens` (provider side): approved service tokens of the consumer, and the rest. */
export interface LinkTokensResponse {
  approved: LinkTokenJson[]
  available: LinkTokenJson[]
}

/**
 * `GET /projects/:slug/linked` (any member): the active links this project consumes, for the read-only list and the
 * relation picker. `readable` is true when the viewer may read the provider under the link rule (a member of it, an
 * instance admin counting as one); only those can be opened, searched or related to from this project. A link the
 * viewer cannot read is listed by slug and name (the provider's admin consented to the link) without a way in.
 */
export interface LinkedProjectJson {
  slug: string
  name: string
  write_mode: LinkWriteMode
  readable: boolean
}
export interface LinkedProjectsResponse {
  linked: LinkedProjectJson[]
}
