import { describe, expect, it } from 'vitest'
import { boundedData, DATA_STRING_MAX } from './log.js'

describe('boundedData', () => {
  it('keeps ordinary values as they are and drops undefined', () => {
    expect(boundedData(undefined)).toEqual({})
    expect(
      boundedData({ files: ['src/app.ts'], status: 200, ok: true, none: null, gone: undefined }),
    ).toEqual({
      files: ['src/app.ts'],
      status: 200,
      ok: true,
      none: null,
    })
  })

  it('cuts a long list to 20 entries', () => {
    const files = Array.from({ length: 200 }, (_, i) => `f${i}`)
    expect(boundedData({ files }).files).toEqual([...files.slice(0, 20), '…'])
  })

  it('cuts a long string, also inside a list or an object, so no caller-supplied value makes a row large', () => {
    const long = 'a'.repeat(900_000)
    const cut = `${'a'.repeat(DATA_STRING_MAX)}…`
    const out = boundedData({ uri: long, list: [long, 'short'], nested: { deep: { uri: long } } })
    expect(out).toEqual({ uri: cut, list: [cut, 'short'], nested: { deep: { uri: cut } } })
    expect(JSON.stringify(out).length).toBeLessThan(4 * DATA_STRING_MAX)
  })

  it('stops at a fixed depth', () => {
    expect(boundedData({ a: { b: { c: { d: { e: 1 } } } } })).toEqual({ a: { b: { c: { d: '…' } } } })
  })
})
