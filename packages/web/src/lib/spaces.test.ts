import { describe, expect, it } from 'vitest'
import { ALL_SPACES, danglingTarget, humanOnly, mayConflict, wikilinkFrom, writeGate } from './spaces'

describe('human-only spaces', () => {
  it('library and skills are human-only, the agent-writable spaces and unknown input are not', () => {
    expect(ALL_SPACES.filter(humanOnly)).toEqual(['library', 'skills'])
    expect(humanOnly(undefined)).toBe(false)
    expect(humanOnly(null)).toBe(false)
    expect(humanOnly('nope')).toBe(false)
  })

  it('writes there need the library right, elsewhere the editor role', () => {
    expect(ALL_SPACES.map(writeGate)).toEqual(['editor', 'editor', 'editor', 'library', 'library'])
  })

  it('conflicts_with stays on one side of the boundary', () => {
    expect(mayConflict('memories', 'docs')).toBe(true)
    expect(mayConflict('library', 'skills')).toBe(true)
    expect(mayConflict('skills', 'memories')).toBe(false)
    expect(mayConflict('decisions', 'library')).toBe(false)
    // a target nobody picked yet counts as agent-writable
    expect(mayConflict('skills', undefined)).toBe(false)
    expect(mayConflict('memories', undefined)).toBe(true)
  })

  it('a wikilink from a library page or skill carries its space and is claimed by a library page', () => {
    expect(wikilinkFrom('skills')).toBe('skills')
    expect(wikilinkFrom('library')).toBe('library')
    expect(wikilinkFrom('docs')).toBeUndefined()
    expect(danglingTarget('skills')).toBe('library')
    expect(danglingTarget('memories')).toBe('docs')
    expect(danglingTarget(undefined)).toBe('docs')
  })
})
