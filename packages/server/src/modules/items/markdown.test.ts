import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type FrontmatterError, splitFrontmatter } from '@spoor/shared'
import { describe, expect, it } from 'vitest'
import {
  bodyField,
  canonicalFrontmatter,
  dateFromSection,
  firstH1,
  humanizeFileName,
  numberFromFileName,
  numberFromH1,
  statusFromSection,
  stripAdrPrefix,
  validateFrontmatter,
} from './markdown.js'

describe('validateFrontmatter / canonicalFrontmatter', () => {
  it('validates per space and reports paths', () => {
    expect(validateFrontmatter('decisions', { adr: 7, status: 'accepted' })).toMatchObject({
      adr: 7,
      tags: [],
    })
    try {
      validateFrontmatter('decisions', { status: 'maybe' })
      expect.unreachable()
    } catch (e) {
      expect((e as FrontmatterError).issues[0]?.path).toBe('frontmatter.status')
    }
  })
  it('canonical order: common keys, space keys, extras', () => {
    const fm = canonicalFrontmatter({
      id: 'id',
      space: 'decisions',
      title: 'T',
      tags: [],
      anchors: [],
      type: null,
      confidence: null,
      status: 'accepted',
      adrNumber: 7,
      decidedOn: '2026-10-19',
      extras: { z: 1 },
    })
    expect(Object.keys(fm)).toEqual(['spoor_id', 'title', 'tags', 'anchors', 'adr', 'status', 'date', 'z'])
  })
})

describe('ADR file conventions', () => {
  it('numbers from file name and H1', () => {
    expect(numberFromFileName('docs/adr/0007-use-postgres.md')).toBe(7)
    expect(numberFromFileName('docs/adr/use-postgres.md')).toBeNull()
    expect(numberFromH1('ADR-0012: Something')).toBe(12)
    expect(numberFromH1('3. Use X')).toBe(3)
    expect(numberFromH1('Use X')).toBeNull()
  })
  it('titles: H1 without ADR prefix, else the humanised file name', () => {
    expect(firstH1('```\n# not\n```\n# Real title\n')).toBe('Real title')
    for (const [line, title] of [
      ['# T ##', 'T'],
      ['#\tT\t#\t', 'T'],
      ['   # T', 'T'],
      ['# a #b', 'a #b'],
      ['# #', '#'],
      ['#  ', ''],
      ['# ', null],
      ['    # T', null],
      ['# T\r', null],
    ] as const)
      expect(firstH1(line), line).toBe(title)
    expect(bodyField('- **Status:** accepted**__\n', 'status')).toBe('accepted')
    expect(stripAdrPrefix('ADR-0007: Use Postgres')).toBe('Use Postgres')
    expect(stripAdrPrefix('7. Use Postgres')).toBe('Use Postgres')
    expect(humanizeFileName('docs/adr/0007-use-postgres.md', 'decisions')).toBe('Use postgres')
    expect(humanizeFileName('ARCHITECTURE.md', 'docs')).toBe('ARCHITECTURE')
  })
  it('reads an H1 and a field with long runs in linear time', () => {
    const t = performance.now()
    expect(firstH1(`# a${' '.repeat(100_000)}b${' '.repeat(100_000)}#`)).toBe(`a${' '.repeat(100_000)}b`)
    expect(bodyField(`Status: x${'*'.repeat(100_000)}y`, 'status')).toBe(`x${'*'.repeat(100_000)}y`)
    expect(performance.now() - t).toBeLessThan(1000)
  })
  it('status sections (MADR / adr-tools)', () => {
    expect(statusFromSection('# T\n\n## Status\n\nAccepted\n')).toEqual({
      status: 'accepted',
      original: null,
      supersededBy: null,
    })
    expect(statusFromSection('## Status\n\nRejected because…')).toMatchObject({
      status: 'deprecated',
      original: 'rejected',
    })
    expect(statusFromSection('## Status: Superseded by ADR-0009')).toEqual({
      status: 'superseded',
      original: null,
      supersededBy: 'ADR-0009',
    })
    expect(statusFromSection('* Status: proposed')).toMatchObject({ status: 'proposed' })
  })

  it('reads bold-bullet and emphasised headers (MADR, this repo’s own ADRs; review-log-phase5 D3)', () => {
    expect(
      statusFromSection('# Old\n\n- **Status:** Superseded by ADR-0013\n- **Date:** 2026-01-02\n'),
    ).toEqual({
      status: 'superseded',
      original: null,
      supersededBy: 'ADR-0013',
    })
    expect(statusFromSection('**Status**: Proposed\n')).toMatchObject({ status: 'proposed' })
    expect(statusFromSection('- __Status:__ Deprecated\n')).toMatchObject({ status: 'deprecated' })
    expect(statusFromSection('Status: Deprecated\n')).toMatchObject({ status: 'deprecated' })
    expect(statusFromSection('## **Status**\n\nAccepted\n')).toMatchObject({ status: 'accepted' })
    // every ADR of this repository parses to the status its header says; one drafted by `spoor adr draft`
    // carries status and date in its frontmatter instead (ADR-0016), which must then be valid
    const dir = join(dirname(fileURLToPath(import.meta.url)), '../../../../../docs/adr')
    for (const f of readdirSync(dir).filter((n) => /^\d{4}-.*\.md$/.test(n))) {
      const { data, body: text } = splitFrontmatter(readFileSync(join(dir, f), 'utf8'))
      if (data.status !== undefined) {
        expect(validateFrontmatter('decisions', data), f).toMatchObject({
          status: expect.any(String),
          date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        })
        continue
      }
      const said = /^- \*\*Status:\*\* (\w+)/m.exec(text)?.[1]?.toLowerCase()
      expect(said, f).toBeDefined()
      expect(statusFromSection(text)?.status, f).toBe(said)
      expect(dateFromSection(text), f).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    }
  })

  it('dateFromSection: a real YYYY-MM-DD from a Date line or section, else null (D5)', () => {
    expect(dateFromSection('- **Date:** 2026-10-19\n')).toBe('2026-10-19')
    expect(dateFromSection('Date: 2026-10-19 (updated)\n')).toBe('2026-10-19')
    expect(dateFromSection('## Date\n\n2025-02-28\n')).toBe('2025-02-28')
    expect(dateFromSection('Date: 2026-02-30\n')).toBeNull()
    expect(dateFromSection('Date: soon\n')).toBeNull()
    expect(dateFromSection('```\nDate: 2026-10-19\n```\n')).toBeNull()
    expect(dateFromSection('# T\n')).toBeNull()
    expect(statusFromSection('# T\n\nno status here')).toBeNull()
  })
})
