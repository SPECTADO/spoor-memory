/** SQL for the human-only spaces (library, skills: ADR-0014, ADR-0044), built from the one shared list. */
import { HUMAN_ONLY_SPACES } from '@spoor/shared'
import { type AnyColumn, type SQL, sql } from 'drizzle-orm'

const list = sql.join(
  HUMAN_ONLY_SPACES.map((s) => sql`${s}`),
  sql`, `,
)

/** `space IN ('library', 'skills')`. */
export const inHumanOnlySpace = (space: AnyColumn | SQL): SQL => sql`${space} IN (${list})`

/**
 * `space NOT IN ('library', 'skills')`: the spaces agents write. Only these go stale, reach the review queue
 * or are pinned.
 */
export const notInHumanOnlySpace = (space: AnyColumn | SQL): SQL => sql`${space} NOT IN (${list})`
