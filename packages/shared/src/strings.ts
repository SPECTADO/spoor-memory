/**
 * Linear-time trims of a repeated character. `s.replace(/x+$/, '')` retries the run from every start position, so a
 * long run that is not at the end costs quadratic time; these scan from the end once.
 */

/** `s` without the run of `ch` at its end, e.g. trailing `/` of a URL. `ch` is one UTF-16 code unit. */
export function trimEndChar(s: string, ch: string): string {
  let end = s.length
  while (end > 0 && s[end - 1] === ch) end--
  return end === s.length ? s : s.slice(0, end)
}

/** `s` without the runs of `ch` at both ends. `ch` is one UTF-16 code unit. */
export function trimChar(s: string, ch: string): string {
  let start = 0
  while (start < s.length && s[start] === ch) start++
  return trimEndChar(s.slice(start), ch)
}
