import { skillNameSchema } from '@spoor/shared'
import { describe, expect, it } from 'vitest'
import {
  createBody,
  emptyValues,
  fieldOfIssue,
  isChanged,
  parseAnchors,
  patchBody,
  skillDescriptionProblem,
  skillNameFromTitle,
  skillNameProblem,
  validate,
  valuesFromItem,
} from './editorModel'
import { itemFixture } from './testFixtures'

describe('library editor model', () => {
  it('has the docs shape', () => {
    const v = emptyValues({ title: 'Guide', body: 'text', tags: ['a'], anchors: 'src/' })
    expect(createBody(v, 'library')).toEqual(createBody(v, 'docs'))
    expect(validate(v, 'library', 'create')).toEqual(validate(v, 'docs', 'create'))
    const item = itemFixture({ space: 'library', type: null, confidence: null })
    const base = valuesFromItem(item)
    expect(patchBody({ ...base, title: 'New' }, base, item.revision, 'library')).toEqual(
      patchBody({ ...base, title: 'New' }, base, item.revision, 'docs'),
    )
  })
})

describe('editor validation', () => {
  it('requires a one-line title of at most 200 characters', () => {
    expect(validate(emptyValues(), 'memories', 'create').title).toBe('A title is required.')
    expect(validate(emptyValues({ title: '   ' }), 'docs', 'create').title).toBe('A title is required.')
    expect(validate(emptyValues({ title: 'x'.repeat(201) }), 'docs', 'create').title).toMatch(/200/)
    // 200 emoji are 200 code points (400 UTF-16 units): allowed, like the server counts
    expect(validate(emptyValues({ title: '🙂'.repeat(200) }), 'docs', 'create').title).toBeUndefined()
    expect(validate(emptyValues({ title: 'Sessions' }), 'docs', 'create')).toEqual({})
  })

  it('checks tags against the shared tag pattern', () => {
    const e = validate(emptyValues({ title: 't', tags: ['auth', 'Bad Tag'] }), 'memories', 'edit')
    expect(e.tags).toMatch(/"Bad Tag" is not a valid tag/)
    const many = Array.from({ length: 21 }, (_, i) => `t${i}`)
    expect(validate(emptyValues({ title: 't', tags: many }), 'memories', 'edit').tags).toMatch(/At most 20/)
  })

  it('normalises anchors with the shared normaliser and reports the first bad line', () => {
    expect(parseAnchors('./src//auth/\n\n  docs/*.md \nsrc/auth/')).toEqual({
      anchors: ['src/auth/', 'docs/*.md'],
      error: null,
    })
    expect(parseAnchors('src/\n../etc/passwd').error).toMatch(/^Line 2: /)
    expect(parseAnchors('src/***/x').error).toMatch(/three or more consecutive/)
    expect(validate(emptyValues({ title: 't', anchors: 'a/{b,{c}}' }), 'docs', 'create').anchors).toMatch(
      /^Line 1: nested/,
    )
  })

  it('checks slug shape on create only, and decision date and ADR number', () => {
    expect(validate(emptyValues({ title: 't', slug: 'Bad Slug' }), 'docs', 'create').slug).toBeDefined()
    expect(validate(emptyValues({ title: 't', slug: 'Bad Slug' }), 'docs', 'edit').slug).toBeUndefined()
    const d = validate(
      emptyValues({ title: 't', decided_on: '2026-13-45', adr_number: '0' }),
      'decisions',
      'create',
    )
    expect(d.decided_on).toBeDefined()
    expect(d.adr_number).toBeDefined()
  })

  it('rejects a body over 200,000 characters', () => {
    expect(validate(emptyValues({ title: 't', body: 'x'.repeat(200_001) }), 'docs', 'edit').body).toMatch(
      /200,000/,
    )
  })
})

describe('request bodies', () => {
  it('PATCH sends only the changed fields with the base revision', () => {
    const base = valuesFromItem(itemFixture())
    expect(patchBody(base, base, 3, 'memories')).toEqual({ revision: 3 })
    const v = { ...base, title: ' New title ', anchors: './src/auth/\nsrc/db/', confidence: 'high' as const }
    expect(patchBody(v, base, 3, 'memories')).toEqual({
      revision: 3,
      title: 'New title',
      anchors: ['src/auth/', 'src/db/'],
      confidence: 'high',
    })
    // "save my version over r7": same changes, newer revision
    expect(patchBody(v, base, 7, 'memories').revision).toBe(7)
    expect(isChanged(v, base)).toBe(true)
    expect(isChanged({ ...base, tags: [...base.tags] }, base)).toBe(false)
  })

  it('a cleared decision date is sent as null', () => {
    const base = valuesFromItem(
      itemFixture({ space: 'decisions', status: 'proposed', decided_on: '2026-10-01' }),
    )
    expect(patchBody({ ...base, decided_on: '', status: 'accepted' }, base, 2, 'decisions')).toEqual({
      revision: 2,
      decided_on: null,
      status: 'accepted',
    })
  })

  it('create sends space-specific fields only', () => {
    const v = emptyValues({
      title: 'T',
      tags: ['a'],
      anchors: 'src/',
      allow_duplicate: true,
      adr_number: '7',
    })
    expect(createBody(v, 'memories')).toEqual({
      title: 'T',
      body: '',
      tags: ['a'],
      anchors: ['src/'],
      type: 'fact',
      confidence: 'medium',
      allow_duplicate: true,
    })
    expect(createBody(v, 'decisions')).toEqual({
      title: 'T',
      body: '',
      tags: ['a'],
      anchors: ['src/'],
      status: 'proposed',
      adr_number: 7,
    })
  })
})

describe('skill editor model', () => {
  const skill = (extra: Record<string, unknown> = {}) =>
    itemFixture({
      space: 'skills',
      handle: 'K3',
      type: null,
      confidence: null,
      extra: { name: 'review-pr', description: 'Review a pull request.', ...extra },
    })

  it('validates the name by the agentskills.io rules and says which one broke', () => {
    expect(skillNameProblem('review-pr')).toBeNull()
    expect(skillNameProblem('a')).toBeNull()
    expect(skillNameProblem('x'.repeat(64))).toBeNull()
    expect(skillNameProblem('')).toBe('A name is required.')
    expect(skillNameProblem('x'.repeat(65))).toBe('At most 64 characters.')
    expect(skillNameProblem('Review PR')).toBe('Only lower-case letters, digits and hyphens.')
    expect(skillNameProblem('review_pr')).toBe('Only lower-case letters, digits and hyphens.')
    expect(skillNameProblem('-review')).toBe('It cannot start or end with a hyphen.')
    expect(skillNameProblem('review-')).toBe('It cannot start or end with a hyphen.')
    expect(skillNameProblem('review--pr')).toBe('No two hyphens in a row.')
  })

  it('agrees with the shared validator on every name', () => {
    for (const name of ['review-pr', 'a1', '', '-a', 'a-', 'a--b', 'A', 'a b', 'é', 'x'.repeat(65), '1-2-3'])
      expect(skillNameProblem(name) === null).toBe(skillNameSchema.safeParse(name).success)
  })

  it('wants a description of 1 to 1024 characters', () => {
    expect(skillDescriptionProblem('Does a thing.')).toBeNull()
    expect(skillDescriptionProblem('   ')).toBe('A description is required.')
    expect(skillDescriptionProblem('x'.repeat(1024))).toBeNull()
    expect(skillDescriptionProblem('x'.repeat(1025))).toBe('At most 1,024 characters.')
    // code points, like the server counts
    expect(skillDescriptionProblem('🙂'.repeat(1024))).toBeNull()
  })

  it('checks name and description for skills only', () => {
    const v = emptyValues({ title: 'Review a PR' })
    expect(validate(v, 'skills', 'create')).toEqual({
      name: 'A name is required.',
      description: 'A description is required.',
    })
    expect(validate(v, 'library', 'create')).toEqual({})
    expect(
      validate({ ...v, name: 'review-pr', description: 'Review a pull request.' }, 'skills', 'create'),
    ).toEqual({})
  })

  it('proposes a name from the title', () => {
    expect(skillNameFromTitle('Review a PR')).toBe('review-a-pr')
    expect(skillNameFromTitle('  ')).toBe('')
    const long = skillNameFromTitle('word '.repeat(30))
    expect(long.length).toBeLessThanOrEqual(64)
    expect(skillNameProblem(long)).toBeNull()
  })

  it('create sends the keys in extra: required only in the shared space, never the duplicate flag', () => {
    const v = emptyValues({
      title: 'Review a PR',
      body: 'Steps.',
      name: 'review-pr',
      description: 'Review a pull request.',
      required: true,
      allow_duplicate: true,
    })
    expect(createBody(v, 'skills')).toEqual({
      title: 'Review a PR',
      body: 'Steps.',
      extra: { name: 'review-pr', description: 'Review a pull request.' },
    })
    expect(createBody(v, 'skills', { shared: true }).extra).toEqual({
      name: 'review-pr',
      description: 'Review a pull request.',
      required: true,
    })
    expect(createBody({ ...v, required: false }, 'skills', { shared: true }).extra).toMatchObject({
      required: false,
    })
  })

  it('reads the keys of a stored skill', () => {
    expect(valuesFromItem(skill({ required: true }))).toMatchObject({
      name: 'review-pr',
      description: 'Review a pull request.',
      required: true,
    })
    expect(valuesFromItem(skill()).required).toBe(false)
  })

  it('PATCH sends the whole extra set when a key changed, keeping the other keys', () => {
    const item = skill({ license: 'MIT' })
    const base = valuesFromItem(item)
    expect(patchBody({ ...base, title: 'New' }, base, 3, 'skills', { extra: item.extra })).toEqual({
      revision: 3,
      title: 'New',
    })
    expect(patchBody({ ...base, name: 'review-prs' }, base, 3, 'skills', { extra: item.extra })).toEqual({
      revision: 3,
      extra: { name: 'review-prs', description: 'Review a pull request.', license: 'MIT' },
    })
    expect(isChanged({ ...base, description: 'Other.' }, base)).toBe(true)
  })

  it('PATCH sends required for a shared skill only, and drops a stray key on a project skill', () => {
    const item = skill({ required: false })
    const base = valuesFromItem(item)
    expect(
      patchBody({ ...base, required: true }, base, 3, 'skills', { shared: true, extra: item.extra }).extra,
    ).toEqual({ name: 'review-pr', description: 'Review a pull request.', required: true })
    // a project's own skill: the switch is not shown, and a stored `required` is not sent back
    const imported = skill({ required: true })
    const b = valuesFromItem(imported)
    expect(
      patchBody({ ...b, description: 'Other.' }, b, 3, 'skills', { extra: imported.extra }).extra,
    ).toEqual({ name: 'review-pr', description: 'Other.' })
    expect(patchBody({ ...b, required: false }, b, 3, 'skills', { extra: imported.extra })).toEqual({
      revision: 3,
    })
  })

  it('"save my version over rN" lays only the changed keys over the newer extras', () => {
    const base = valuesFromItem(skill())
    const theirs = { name: 'review-pull-request', description: 'Review a pull request.', required: true }
    expect(
      patchBody({ ...base, description: 'Mine.' }, base, 7, 'skills', { shared: true, extra: theirs }).extra,
    ).toEqual({ name: 'review-pull-request', description: 'Mine.', required: true })
  })

  it('maps a server issue on extra.name to the name field', () => {
    expect(fieldOfIssue('extra.name')).toBe('name')
    expect(fieldOfIssue('extra.description')).toBe('description')
    expect(fieldOfIssue('extra.license')).toBeNull()
    expect(fieldOfIssue('tags.2')).toBe('tags')
  })
})
