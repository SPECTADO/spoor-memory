import { describe, expect, it } from 'vitest'
import { compareStrings } from './sort.js'

describe('compareStrings', () => {
  it('orders upper case before lower case', () => {
    expect(['b', 'B', 'a', 'A'].sort(compareStrings)).toEqual(['A', 'B', 'a', 'b'])
  })

  it('orders diacritics after ASCII, by code unit', () => {
    expect(['é', 'z', 'e', 'Z', 'ä', 'a'].sort(compareStrings)).toEqual(['Z', 'a', 'e', 'z', 'ä', 'é'])
  })

  it('orders astral characters by surrogate code units, not code points', () => {
    // U+1F600 is the surrogate pair D83D DE00, so it sorts before U+FF5E (a single unit above D800).
    const list = ['\uff5e', '\u{1f600}', 'a']
    expect(list.sort(compareStrings)).toEqual(['a', '\u{1f600}', '\uff5e'])
  })

  it('treats a prefix as smaller and equal strings as equal', () => {
    expect(compareStrings('ab', 'abc')).toBeLessThan(0)
    expect(compareStrings('abc', 'ab')).toBeGreaterThan(0)
    expect(compareStrings('abc', 'abc')).toBe(0)
  })

  it('matches a bare sort for any input', () => {
    const list = [
      'b',
      'B',
      'é',
      'e',
      'Z',
      '\u{1f600}',
      '\uff5e',
      '',
      'a-b',
      'a_b',
      'a b',
      '10',
      '9',
      'ä',
      'ß',
      'ss',
    ]
    expect([...list].sort(compareStrings)).toEqual([...list].sort())
  })
})
