// The library (and skill, ADR-0044) edge and claim rules of an import (ADR-0014), without a database.
// Layering: the importer refuses any supersedes of or by a library page; the DB trigger alone accepts a
// library-to-library supersedes, so the two layers differ by design (import never writes one).
import { describe, expect, it } from 'vitest'
import { libraryClaimAllowed, oneSuperseder, refusedLibraryEdge } from './import.js'

describe('refusedLibraryEdge', () => {
  it('keeps wikilinks and refines / supports / depends_on in both directions', () => {
    for (const kind of ['wikilink', 'refines', 'supports', 'depends_on']) {
      expect(refusedLibraryEdge(kind, 'library', 'memories'), kind).toBe(false)
      expect(refusedLibraryEdge(kind, 'memories', 'library'), kind).toBe(false)
      expect(refusedLibraryEdge(kind, 'library', 'library'), kind).toBe(false)
    }
  })

  it('refuses conflicts_with across the boundary, drafted_from into a library page, any supersedes with one', () => {
    expect(refusedLibraryEdge('conflicts_with', 'library', 'docs')).toBe(true)
    expect(refusedLibraryEdge('conflicts_with', 'memories', 'library')).toBe(true)
    expect(refusedLibraryEdge('conflicts_with', 'library', 'library')).toBe(false)
    expect(refusedLibraryEdge('drafted_from', 'decisions', 'library')).toBe(true)
    expect(refusedLibraryEdge('drafted_from', 'decisions', 'memories')).toBe(false)
    expect(refusedLibraryEdge('supersedes', 'memories', 'library')).toBe(true)
    expect(refusedLibraryEdge('supersedes', 'library', 'memories')).toBe(true)
    expect(refusedLibraryEdge('supersedes', 'library', 'library')).toBe(true)
    expect(refusedLibraryEdge('supersedes', 'memories', 'memories')).toBe(false)
  })

  it('refuses supersedes and conflicts_with from a library page even to an unresolved target', () => {
    expect(refusedLibraryEdge('supersedes', 'library', null)).toBe(true)
    expect(refusedLibraryEdge('conflicts_with', 'library', null)).toBe(true)
  })

  it('keeps other edges to an unresolved target', () => {
    expect(refusedLibraryEdge('wikilink', 'library', null)).toBe(false)
    expect(refusedLibraryEdge('refines', 'library', null)).toBe(false)
    expect(refusedLibraryEdge('supersedes', 'memories', null)).toBe(false)
    expect(refusedLibraryEdge('conflicts_with', 'memories', null)).toBe(false)
  })
})

describe('libraryClaimAllowed', () => {
  it('a library source is claimed only while dangling and only by a library page', () => {
    expect(libraryClaimAllowed('library', null, 'library')).toBe(true)
    expect(libraryClaimAllowed('library', null, 'docs')).toBe(false)
    expect(libraryClaimAllowed('library', 'some-id', 'library')).toBe(false)
  })

  it('other sources are unrestricted', () => {
    expect(libraryClaimAllowed('memories', null, 'docs')).toBe(true)
    expect(libraryClaimAllowed('memories', 'some-id', 'library')).toBe(true)
  })
})

describe('skills count as library pages (ADR-0044)', () => {
  it('the edge rule: one human-only side, the agent-writable spaces on the other', () => {
    expect(refusedLibraryEdge('conflicts_with', 'skills', 'docs')).toBe(true)
    expect(refusedLibraryEdge('conflicts_with', 'memories', 'skills')).toBe(true)
    expect(refusedLibraryEdge('conflicts_with', 'skills', 'library')).toBe(false)
    expect(refusedLibraryEdge('conflicts_with', 'library', 'skills')).toBe(false)
    expect(refusedLibraryEdge('drafted_from', 'decisions', 'skills')).toBe(true)
    for (const [src, dst] of [
      ['memories', 'skills'],
      ['skills', 'memories'],
      ['skills', 'skills'],
      ['skills', 'library'],
    ] as const)
      expect(refusedLibraryEdge('supersedes', src, dst), `${src}→${dst}`).toBe(true)
    expect(refusedLibraryEdge('supersedes', 'skills', null)).toBe(true)
    expect(refusedLibraryEdge('conflicts_with', 'skills', null)).toBe(true)
    for (const kind of ['wikilink', 'refines', 'supports', 'depends_on']) {
      expect(refusedLibraryEdge(kind, 'skills', 'memories'), kind).toBe(false)
      expect(refusedLibraryEdge(kind, 'memories', 'skills'), kind).toBe(false)
      expect(refusedLibraryEdge(kind, 'skills', null), kind).toBe(false)
    }
  })

  it("a skill's dangling link is claimed only by a skill or a library page, and never taken over", () => {
    expect(libraryClaimAllowed('skills', null, 'skills')).toBe(true)
    expect(libraryClaimAllowed('skills', null, 'library')).toBe(true)
    expect(libraryClaimAllowed('library', null, 'skills')).toBe(true)
    expect(libraryClaimAllowed('skills', null, 'docs')).toBe(false)
    expect(libraryClaimAllowed('skills', 'some-id', 'skills')).toBe(false)
    expect(libraryClaimAllowed('docs', 'some-id', 'skills')).toBe(true)
  })
})

describe('oneSuperseder', () => {
  const e = (srcId: string, kind: 'supersedes' | 'refines', dstId: string | null, s = 0) => ({
    srcId,
    kind,
    dstRef: dstId ?? 'gone',
    dstId,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, s)),
  })
  it('keeps the earliest superseder per target; later ones become refines, or go when refines exists', () => {
    const { rows, changed } = oneSuperseder([
      e('b', 'supersedes', 'o', 2),
      e('a', 'supersedes', 'o', 1),
      e('c', 'supersedes', 'o', 3),
      e('c', 'refines', 'o'),
      e('d', 'supersedes', 'p', 1),
      e('x', 'supersedes', null),
      e('y', 'supersedes', null),
    ])
    expect(changed).toBe(2)
    expect(rows.map((r) => `${r.srcId} ${r.kind} ${r.dstId}`)).toEqual([
      'b refines o',
      'a supersedes o',
      'c refines o',
      'd supersedes p',
      'x supersedes null',
      'y supersedes null',
    ])
  })
})
