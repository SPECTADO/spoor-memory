import { describe, expect, it } from 'vitest'
import { spaces } from './frontmatter.js'
import { HUMAN_ONLY_SPACES, isHumanOnlySpace } from './spaces.js'

describe('human-only spaces', () => {
  it('library and skills', () => {
    expect(HUMAN_ONLY_SPACES).toEqual(['library', 'skills'])
    expect(spaces.filter(isHumanOnlySpace)).toEqual(['library', 'skills'])
  })
})
