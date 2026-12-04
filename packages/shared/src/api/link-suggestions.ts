/**
 * Link suggestions (0.11, docs/design/project-links.md section 10): pairs of items in two linked projects that the
 * `link-scan` job found by embedding similarity, listed in the review queue and accepted or dismissed by a human.
 * Cookie routes under `/api/v1/projects/:slug/link-suggestions`; agents never see them.
 */
import { z } from 'zod'
import type { ItemSummary } from './items.js'

export const LINK_SUGGESTION_STATES = ['open', 'accepted', 'dismissed'] as const
export type LinkSuggestionState = (typeof LINK_SUGGESTION_STATES)[number]
/** The edge kinds an accepted suggestion can become: `conflicts_with` never crosses projects. */
export const LINK_SUGGESTION_KINDS = ['refines', 'supports', 'depends_on'] as const
export type LinkSuggestionKind = (typeof LINK_SUGGESTION_KINDS)[number]

/** `GET …/link-suggestions?state=` (default `open`). */
export const linkSuggestionListQuery = z.strictObject({
  state: z.enum(LINK_SUGGESTION_STATES).default('open'),
})
export type LinkSuggestionListQuery = z.input<typeof linkSuggestionListQuery>

/** `POST …/link-suggestions/:id/accept`: the edge goes from the source (consumer side) to the target. */
export const linkSuggestionAcceptBody = z.strictObject({ kind: z.enum(LINK_SUGGESTION_KINDS) })
export type LinkSuggestionAcceptBody = z.input<typeof linkSuggestionAcceptBody>

/**
 * The AI judge's machine suggestion on a pair (project-links.md section 11): shown as plain text labelled "machine
 * suggestion"; the human still chooses. Never sent to agents. A reply that failed the schema leaves no judgement.
 */
export interface LinkSuggestionJudgeJson {
  verdict: 'related' | 'unrelated'
  /** The proposed edge kind (`null` for an unrelated pair): pre-selected in the picker. */
  kind: LinkSuggestionKind | null
  /** Plain text, at most 200 characters. */
  reason: string
  provider_model: string
  at: string
}

export interface LinkSuggestionJson {
  id: string
  state: LinkSuggestionState
  /** Cosine, 3 decimals. */
  cos: number
  created_at: string
  decided_at: string | null
  /** The item in the consumer project: the edge starts here. Handles carry a `<slug>:` prefix when not of this project. */
  src: ItemSummary
  /** The item in the provider project: the edge ends here. */
  dst: ItemSummary
  /** Slugs of the two projects (`src` in the consumer, `dst` in the provider). */
  src_project: string
  dst_project: string
  /** The viewer may accept it: an editor of the source project (an instance admin counts as one). */
  can_accept: boolean
  /** The judge's verdict, or `null` (not judged, judge off, or the reply was invalid). */
  judge: LinkSuggestionJudgeJson | null
}

export interface LinkSuggestionsResponse {
  suggestions: LinkSuggestionJson[]
}

/** The reply of accept: the decided suggestion and the id of the edge. */
export interface LinkSuggestionAcceptResponse {
  suggestion: LinkSuggestionJson
  edge_id: string
}
