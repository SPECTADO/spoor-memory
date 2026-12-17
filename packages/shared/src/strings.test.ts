import { describe, expect, it } from 'vitest'
import { trimChar, trimEndChar } from './strings.js'

describe('trimEndChar', () => {
  it('drops the whole trailing run and nothing else', () => {
    expect(trimEndChar('http://h/a///', '/')).toBe('http://h/a')
    expect(trimEndChar('/a/b', '/')).toBe('/a/b')
    expect(trimEndChar('a--b--', '-')).toBe('a--b')
  })

  it('handles empty and all-run strings', () => {
    expect(trimEndChar('', '/')).toBe('')
    expect(trimEndChar('////', '/')).toBe('')
  })

  it('matches the regex it replaces', () => {
    for (const s of ['', '-', 'a-', '-a', '--a--', 'a-b', 'a\n-', '-\n-', 'x--\n']) {
      expect(trimEndChar(s, '-')).toBe(s.replace(/-+$/, ''))
    }
  })

  it('is linear on a long run that is not at the end', () => {
    const s = `${'/'.repeat(200_000)}x`
    const t = performance.now()
    expect(trimEndChar(s, '/')).toBe(s)
    expect(performance.now() - t).toBeLessThan(100)
  })
})

describe('trimChar', () => {
  it('drops the runs at both ends', () => {
    expect(trimChar('--a-b--', '-')).toBe('a-b')
    expect(trimChar('a', '-')).toBe('a')
    expect(trimChar('---', '-')).toBe('')
    expect(trimChar('', '-')).toBe('')
  })

  it('matches the regex it replaces', () => {
    for (const s of ['', '-', 'a-', '-a', '--a--', 'a-b', '-\n-', '\n-a-\n']) {
      expect(trimChar(s, '-')).toBe(s.replace(/^-+|-+$/g, ''))
    }
  })

  it('is linear on long runs', () => {
    const s = `${'-'.repeat(100_000)}x${'-'.repeat(100_000)}y`
    const t = performance.now()
    expect(trimChar(s, '-')).toBe(s.slice(100_000))
    expect(performance.now() - t).toBeLessThan(100)
  })
})
