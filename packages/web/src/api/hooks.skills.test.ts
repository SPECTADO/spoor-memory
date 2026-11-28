import { describe, expect, it } from 'vitest'
import { summary } from '../test/browseFixtures'
import { withOptionalSkills } from './hooks'
import type { SkillCatalogEntry, SkillsResponse } from './types'

const entry = (name: string, over: Partial<SkillCatalogEntry> = {}): SkillCatalogEntry => ({
  item: summary({ id: name, space: 'skills', title: name }),
  name,
  description: `What ${name} does.`,
  origin: 'shared',
  required: false,
  enabled: false,
  active: false,
  hidden_by: null,
  ...over,
})

describe('withOptionalSkills', () => {
  const catalog: SkillsResponse = {
    skills: [
      entry('own', { origin: 'project', active: true }),
      entry('house-style', { required: true, active: true }),
      entry('review-pr'),
      entry('write-adr', { enabled: true, active: true }),
      entry('hidden', { hidden_by: 'K4' }),
    ],
    optional: ['gone', 'write-adr'],
    can_configure: true,
  }

  it('sets the list and the state of each optional shared skill, and leaves own and required ones alone', () => {
    const next = withOptionalSkills(catalog, ['gone', 'hidden', 'review-pr'])
    expect(next.optional).toEqual(['gone', 'hidden', 'review-pr'])
    expect(next.can_configure).toBe(true)
    expect(next.skills.map((s) => [s.name, s.enabled, s.active])).toEqual([
      ['own', false, true],
      ['house-style', false, true],
      ['review-pr', true, true],
      ['write-adr', false, false],
      // switched on, but a project skill of the same name replaces it
      ['hidden', true, false],
    ])
    expect(catalog.optional).toEqual(['gone', 'write-adr'])
  })
})
