/**
 * "The same text" of search-and-digest.md section 5 (ADR-0025): title and body compared trimmed, with whitespace
 * runs as one space, lower-cased. The one definition, used by the duplicate candidate query (`same_text`), the
 * create's in-transaction same-text check, and the `items_same_text_idx` expression index (schema.ts). The index
 * is used only when a query spells the key exactly as `sameTextKeyOfColumns` does.
 */
import { type SQL, sql } from 'drizzle-orm'

const normRaw = (e: string) => `lower(regexp_replace(btrim(${e}), '[[:space:]]+', ' ', 'g'))`

/** Normalised text of an SQL expression. */
export const normText = (e: SQL): SQL => sql`lower(regexp_replace(btrim(${e}), '[[:space:]]+', ' ', 'g'))`

/**
 * md5 of the normalised title and body, joined by a newline (a normalised title has none, so the join is
 * unambiguous). Raw SQL over the `items` columns: the index expression and the query's left side.
 */
export const SAME_TEXT_KEY_COLUMNS = `md5(${normRaw('title')} || chr(10) || ${normRaw("coalesce(body, '')")})`

/** The same key of a new title and body (bound parameters). */
export const sameTextKeyOf = (title: string, body: string): SQL =>
  sql`md5(${normText(sql`${title}::text`)} || chr(10) || ${normText(sql`${body}::text`)})`
