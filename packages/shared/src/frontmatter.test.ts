import { describe, expect, it } from 'vitest'
import { extrasOf, frontmatterSchemas, knownKeys, skillMetaOf, spaces } from './frontmatter.js'
import { projectSettings } from './settings.js'

describe('frontmatter schemas', () => {
  it('applies memory defaults and keeps unknown keys', () => {
    const r = frontmatterSchemas.memories.parse({ type: 'fact', extra: 1 })
    expect(r.confidence).toBe('medium')
    expect(r.tags).toEqual([])
    expect(r.pinned).toBe(false)
    expect((r as Record<string, unknown>).extra).toBe(1)
  })
  it('requires memory type', () => expect(frontmatterSchemas.memories.safeParse({}).success).toBe(false))
  it('validates tags and ADR fields', () => {
    expect(frontmatterSchemas.docs.safeParse({ tags: ['Bad Tag'] }).success).toBe(false)
    expect(
      frontmatterSchemas.decisions.safeParse({ adr: 7, status: 'accepted', date: '2026-10-19' }).success,
    ).toBe(true)
    expect(frontmatterSchemas.decisions.safeParse({ adr: 0 }).success).toBe(false)
  })
  it('library: the doc shape, unknown keys kept, status known', () => {
    expect(spaces).toContain('library')
    const r = frontmatterSchemas.library.parse({
      title: 'Graphics guide',
      anchors: ['packages/web/**'],
      x: 1,
    })
    expect(r.tags).toEqual([])
    expect(r.pinned).toBe(false)
    expect(r.anchors).toEqual(['packages/web/**'])
    expect((r as Record<string, unknown>).x).toBe(1)
    expect(frontmatterSchemas.library.safeParse({ tags: ['Bad Tag'] }).success).toBe(false)
    expect(knownKeys('library').has('status')).toBe(true)
    expect(knownKeys('library').has('type')).toBe(false)
    expect(extrasOf('library', { status: 'active', title: 't', foo: 2 })).toEqual({ foo: 2 })
  })
  it('skills: name and description by the agentskills.io rules, stored as extras', () => {
    expect(spaces).toContain('skills')
    const ok = { name: 'code-review', description: 'Review a diff. Use before a commit.' }
    const r = frontmatterSchemas.skills.parse({ ...ok, title: 'Code review', x: 1 })
    expect(r.name).toBe('code-review')
    expect(r.required).toBeUndefined()
    expect(r.pinned).toBe(false)
    expect((r as Record<string, unknown>).x).toBe(1)
    expect(frontmatterSchemas.skills.safeParse({ ...ok, required: true }).success).toBe(true)
    expect(frontmatterSchemas.skills.safeParse({ description: 'd' }).success).toBe(false)
    expect(frontmatterSchemas.skills.safeParse({ name: 'a' }).success).toBe(false)
    for (const name of ['', 'Code', 'a_b', '-a', 'a-', 'a--b', 'a b', 'x'.repeat(65)])
      expect(frontmatterSchemas.skills.safeParse({ ...ok, name }).success, name).toBe(false)
    for (const name of ['a', 'a1', '9', 'a-b-c', 'x'.repeat(64)])
      expect(frontmatterSchemas.skills.safeParse({ ...ok, name }).success, name).toBe(true)
    for (const description of ['', '   ', 'x'.repeat(1025)])
      expect(frontmatterSchemas.skills.safeParse({ ...ok, description }).success).toBe(false)
    expect(frontmatterSchemas.skills.safeParse({ ...ok, description: 'x'.repeat(1024) }).success).toBe(true)
    expect(frontmatterSchemas.skills.safeParse({ ...ok, required: 'yes' }).success).toBe(false)
    // the skill keys are extras: export writes them, import reads them back
    expect(knownKeys('skills').has('name')).toBe(false)
    expect(extrasOf('skills', { status: 'active', title: 't', ...ok, required: true })).toEqual({
      ...ok,
      required: true,
    })
    expect(skillMetaOf(ok)).toEqual({ ...ok, required: false })
    expect(skillMetaOf({ ...ok, required: true })?.required).toBe(true)
    expect(skillMetaOf({ name: 'a' })).toBeNull()
  })
})

describe('projectSettings', () => {
  it('fills defaults and rejects unknown keys', () => {
    expect(projectSettings.parse({}).digest.default_budget).toBe(1500)
    expect(projectSettings.safeParse({ nope: 1 }).success).toBe(false)
    expect(projectSettings.safeParse({ dedupe: { threshold: 0.5 } }).success).toBe(false)
  })
})
