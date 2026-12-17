/**
 * Compare two strings by UTF-16 code units: the order of a bare `.sort()`, independent of the locale. For lists whose
 * order reaches a hash, an archive or a committed file (`localeCompare` would differ between machines).
 */
export const compareStrings = (a: string, b: string): number => {
  if (a < b) return -1
  return a > b ? 1 : 0
}
