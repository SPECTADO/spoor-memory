/**
 * The values guard of the near-duplicate check (search-and-digest.md section 5, ADR-0025). e5 cosine barely
 * sees numbers and identifiers, so "admin API: 60 requests/min" and "public API: 600 requests/min" score
 * like paraphrases. Two texts whose values disagree are different claims, never duplicates.
 */

const CODE_SPAN = /`([^`\n]{1,80})`/g
const QUOTED = /["“„]([^"“”„\n]{1,80})["”“]/g
const NUMBER = /\d+(?:[.,:]\d+)*/g
const NOT_IDENT = new Set(['e.g', 'i.e', 'etc', 'vs'])

/** The values a text states: numbers, identifiers, code spans and quoted strings, lower-cased. */
export function factValues(text: string): Set<string> {
  const out = new Set<string>()
  for (const m of text.matchAll(CODE_SPAN)) out.add((m[1] as string).trim().toLowerCase())
  for (const m of text.matchAll(QUOTED)) out.add((m[1] as string).trim().toLowerCase())
  for (const m of text.matchAll(NUMBER)) out.add(m[0])
  for (const ident of identifiers(text)) {
    const v = ident.toLowerCase()
    if (!NOT_IDENT.has(v)) out.add(v)
  }
  out.delete('')
  return out
}

const isAlnum = (c: string | undefined) => c !== undefined && /^[A-Za-z0-9]$/.test(c)
const isLower = (c: string | undefined) => c !== undefined && c >= 'a' && c <= 'z'
const isUpper = (c: string | undefined) => c !== undefined && c >= 'A' && c <= 'Z'
const isJoiner = (c: string | undefined) => c === '_' || c === '.' || c === '/' || c === ':'

// Words joined by `_ . / :` (env vars, paths, hosts, `a.b` keys, URLs) or camelCase; `-` is ordinary prose. The
// matches of /[A-Za-z][A-Za-z0-9]*(?:[_./:]+[A-Za-z0-9]+)+|[a-z]+[A-Z][A-Za-z0-9]*/g, found run by run (that regex
// retried every position of a long word).
function identifiers(text: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < text.length) {
    if (!isAlnum(text[i])) {
      i++
      continue
    }
    const run = i
    while (isAlnum(text[i])) i++
    let letter = run
    while (letter < i && !isLower(text[letter]) && !isUpper(text[letter])) letter++
    if (letter === i) continue // digits only: neither form starts here
    // joined words: from the first letter of the run through every `<joiners><word>` that follows
    let end = i
    for (;;) {
      let j = end
      while (isJoiner(text[j])) j++
      if (j === end || !isAlnum(text[j])) break
      while (isAlnum(text[j])) j++
      end = j
    }
    if (end > i) {
      out.push(text.slice(letter, end))
      i = end
      continue
    }
    // camelCase: from the first lower-case run that runs into an upper-case letter to the end of the run
    let upper = run + 1
    while (upper < i && !(isUpper(text[upper]) && isLower(text[upper - 1]))) upper++
    if (upper < i) {
      let lower = upper - 1
      while (lower > run && isLower(text[lower - 1])) lower--
      out.push(text.slice(lower, i))
    }
  }
  return out
}

/**
 * Values each side states that the other does not, or `null` when one side's values are a subset of the
 * other's (an elaboration or a rewording, which can still be a duplicate). Only a two-sided difference
 * (`60` vs `600`) makes the texts different claims.
 */
export function differentValues(
  probe: string,
  existing: string,
): { new: string[]; existing: string[] } | null {
  const a = factValues(probe)
  const b = factValues(existing)
  const onlyA = [...a].filter((v) => !b.has(v))
  const onlyB = [...b].filter((v) => !a.has(v))
  return onlyA.length > 0 && onlyB.length > 0 ? { new: onlyA, existing: onlyB } : null
}
