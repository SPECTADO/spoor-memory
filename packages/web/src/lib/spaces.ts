/**
 * The human-only spaces as the UI sees them (ADR-0014 library, ADR-0044 skills): written only in the web by
 * holders of the library right, never pinned, verified or stale. One place for the checks that used to read
 * `space === 'library'`; the rule itself is `HUMAN_ONLY_SPACES` of the shared package.
 */
import { HUMAN_ONLY_SPACES } from '@spoor/shared'
import type { Space } from '../api/types'

/** Whether `space` is library or skills. Takes loose input (a graph node's space, an unknown target). */
export const humanOnly = (space: string | null | undefined): boolean =>
  space != null && (HUMAN_ONLY_SPACES as readonly string[]).includes(space)

/** The gate that guards writes in `space`: the library right there, the editor role elsewhere. */
export const writeGate = (space: string | null | undefined): 'library' | 'editor' =>
  humanOnly(space) ? 'library' : 'editor'

/**
 * `conflicts_with` never joins a library page or skill and an agent-writable item (the server refuses it);
 * two human-only items, or two others, may conflict. An unknown side counts as agent-writable.
 */
export const mayConflict = (a: string | null | undefined, b: string | null | undefined): boolean =>
  humanOnly(a) === humanOnly(b)

/** `from` of a wikilink lookup: the space of a library page or skill (it sets the slug rank), else nothing. */
export const wikilinkFrom = (space: Space): Space | undefined => (humanOnly(space) ? space : undefined)

/**
 * Where "create" for a dangling wikilink goes: a library page for a link written in a library page or skill
 * (only a human-only item resolves it, ADR-0014), a doc otherwise.
 */
export const danglingTarget = (from: string | null | undefined): 'library' | 'docs' =>
  humanOnly(from) ? 'library' : 'docs'

/** Every space, in the order the UI lists them. */
export const ALL_SPACES: readonly Space[] = ['memories', 'decisions', 'docs', 'library', 'skills']
