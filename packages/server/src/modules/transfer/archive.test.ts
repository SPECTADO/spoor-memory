// Parsing and validating archives without a database (data-model.md section 8).

import { serializeMarkdown as renderMarkdown } from '@spoor/shared'
import { strToU8 } from 'fflate'
import { describe, expect, it } from 'vitest'
import { ApiError } from '../../lib/errors.js'
import { entryAllowed, importedLabel, parseArchive } from './archive.js'
import { sha256Hex } from './canonical.js'
import { readZip, writeZip } from './zip.js'

const ID = '11111111-1111-4111-8111-111111111111'
const ID2 = '22222222-2222-4222-8222-222222222222'
const T = '2026-10-19T12:00:00.000Z'

function item(over: Record<string, unknown> = {}, text?: string) {
  const fm = {
    spoor_id: ID,
    title: 'Session store',
    tags: ['auth'],
    anchors: [],
    pinned: false,
    last_verified: T,
    relations: [],
    type: 'fact',
    confidence: 'medium',
    status: 'active',
  }
  const file = text ?? renderMarkdown(fm, 'Body text\n')
  const m = {
    id: ID,
    space: 'memories',
    number: 1,
    adr_number: null,
    slug: 'session-store',
    path: 'memories/session-store.md',
    revision: 2,
    content_sha256: sha256Hex(file),
    pinned: false,
    lifecycle: 'active',
    provenance: 'agent',
    last_verified_at: T,
    last_used_at: null,
    expires_at: null,
    stale_since: null,
    archived_at: null,
    archive_reason: null,
    status_changed_at: T,
    decided_on: null,
    source_path: null,
    push_conflict_at: null,
    created_at: T,
    created_by_label: 'ann@example.com',
    updated_at: T,
    updated_by_label: 'bob@example.com',
    client_name: 'claude-code/2.1',
    ...over,
  }
  return { m, file }
}
const rev = (n: number, over: Record<string, unknown> = {}) => ({
  revision: n,
  title: 'Session store',
  body: n === 1 ? 'Old body\n' : 'Body text\n',
  status: 'active',
  frontmatter: {
    spoor_id: ID,
    title: 'Session store',
    tags: ['auth'],
    anchors: [],
    type: 'fact',
    confidence: 'medium',
  },
  change: n === 1 ? 'create' : 'update',
  actor_label: 'ann@example.com',
  via: 'mcp',
  client_name: 'claude-code/2.1',
  imported_from: null,
  created_at: T,
  ...over,
})

function build(
  opts: {
    history?: boolean
    edges?: unknown[]
    mutate?: (files: Record<string, Uint8Array>, manifest: Record<string, unknown>) => void
    it?: ReturnType<typeof item>
  } = {},
) {
  const history = opts.history ?? true
  const { m, file } = opts.it ?? item()
  const manifest: Record<string, unknown> = {
    format: 'spoor-export/1',
    exported_at: '2026-10-19T12:00:00Z',
    spoor_version: '0.1.0',
    history,
    project: {
      id: ID2,
      kind: 'project',
      slug: 'acme',
      name: 'Acme',
      description: '',
      settings: {},
      next_item_number: 5,
      next_adr_number: 1,
    },
    items: [m],
    edges: opts.edges ?? [],
  }
  const files: Record<string, Uint8Array> = { [m.path as string]: strToU8(file) }
  if (history) {
    files[`revisions/${m.id}.jsonl`] = strToU8(`${JSON.stringify(rev(1))}\n${JSON.stringify(rev(2))}\n`)
    files['audit.jsonl'] = strToU8(
      `${JSON.stringify({ at: T, actor_label: 'ann@example.com', via: 'mcp', client_name: null, action: 'item.create', item_id: ID, item_handle: 'm1', summary: 'ann created m1', data: {} })}\n`,
    )
  }
  opts.mutate?.(files, manifest)
  files['manifest.json'] = strToU8(JSON.stringify(manifest))
  // through the real zip path so names are checked as an import would
  return readZip(writeZip(files, new Date(T)), entryAllowed)
}

const firstItem = (mf: Record<string, unknown>) =>
  (mf.items as Record<string, unknown>[])[0] as Record<string, unknown>

const issue = (fn: () => unknown): string => {
  try {
    fn()
    return 'ok'
  } catch (e) {
    if (e instanceof ApiError) return `${e.code}: ${e.message}`
    throw e
  }
}

describe('parseArchive (manifest)', () => {
  it('parses a valid archive with history and marks provenance', () => {
    const a = parseArchive(build())
    if (a.kind !== 'lossless') throw new Error('expected lossless')
    expect(a.items).toHaveLength(1)
    const pi = a.items[0]
    expect(pi?.revision).toBe(2)
    expect(pi?.appended).toBe(false)
    expect(pi?.content).toMatchObject({
      title: 'Session store',
      body: 'Body text\n',
      type: 'fact',
      tags: ['auth'],
    })
    expect(pi?.revisions.map((r) => r.revision)).toEqual([1, 2])
    for (const r of pi?.revisions ?? []) {
      expect(r.via).toBe('import')
      expect(r.actorLabel).toBe('imported: ann@example.com')
      expect(r.importedFrom).toEqual({
        via: 'mcp',
        actor_label: 'ann@example.com',
        token_id: null,
        client_name: 'claude-code/2.1',
      })
    }
    expect(pi?.updatedByLabel).toBe('imported: bob@example.com')
    expect(a.audit[0]).toMatchObject({
      actorLabel: 'imported: ann@example.com',
      data: { imported_from: { via: 'mcp', actor_label: 'ann@example.com' } },
    })
  })

  it('keeps an existing imported_from and does not stack prefixes', () => {
    expect(importedLabel('imported: ann')).toBe('imported: ann')
    expect(importedLabel('a\u202Eb')).toBe('imported: ab')
    const original = { via: 'mcp', actor_label: 'ann', token_id: null, client_name: null }
    const a = parseArchive(
      build({
        mutate: (files) => {
          const id = ID
          files[`revisions/${id}.jsonl`] = strToU8(
            `${JSON.stringify(rev(1, { via: 'import', actor_label: 'imported: ann', imported_from: original }))}\n${JSON.stringify(rev(2, { via: 'import', actor_label: 'imported: ann', imported_from: original }))}\n`,
          )
        },
      }),
    )
    if (a.kind !== 'lossless') throw new Error('expected lossless')
    expect(a.items[0]?.revisions[0]).toMatchObject({ actorLabel: 'imported: ann', importedFrom: original })
  })

  it('appends one revision when the Markdown file was edited after the export', () => {
    const edited = renderMarkdown(
      {
        spoor_id: ID,
        title: 'Session store v2',
        tags: ['auth'],
        anchors: [],
        pinned: false,
        relations: [],
        type: 'fact',
        confidence: 'high',
        status: 'active',
      },
      'New body\n',
    )
    const base = item()
    const a = parseArchive(
      build({
        it: { m: base.m, file: edited } /* manifest keeps the OLD hash */,
        mutate: (_f, mf) => {
          firstItem(mf).content_sha256 = base.m.content_sha256
        },
      }),
    )
    if (a.kind !== 'lossless') throw new Error('expected lossless')
    const pi = a.items[0]
    expect(pi?.appended).toBe(true)
    expect(pi?.revision).toBe(3)
    expect(pi?.content).toMatchObject({ title: 'Session store v2', body: 'New body\n', confidence: 'high' })
    expect(pi?.revisions.at(-1)).toMatchObject({ revision: 3, change: 'import', via: 'import' })
  })

  it('does not append a revision when only operational state changed in the file', () => {
    const edited = renderMarkdown(
      {
        spoor_id: ID,
        title: 'Session store',
        tags: ['auth'],
        anchors: [],
        pinned: true,
        last_verified: '2027-01-01T00:00:00Z',
        relations: [],
        type: 'fact',
        confidence: 'medium',
        status: 'active',
      },
      'Body text\n',
    )
    const base = item()
    const a = parseArchive(
      build({
        it: { m: base.m, file: edited },
        mutate: (_f, mf) => {
          firstItem(mf).content_sha256 = base.m.content_sha256
        },
      }),
    )
    if (a.kind !== 'lossless') throw new Error('expected lossless')
    expect(a.items[0]?.appended).toBe(false)
    expect(a.items[0]?.revision).toBe(2)
  })

  it('synthesises one revision per item at the item revision when history is false', () => {
    const a = parseArchive(build({ history: false }))
    if (a.kind !== 'lossless') throw new Error('expected lossless')
    const pi = a.items[0]
    expect(pi?.revisions).toHaveLength(1)
    expect(pi?.revisions[0]).toMatchObject({
      revision: 2,
      change: 'import',
      via: 'import',
      actorLabel: 'imported: bob@example.com',
    })
    expect(pi?.revisions[0]?.frontmatter).toMatchObject({
      spoor_id: ID,
      title: 'Session store',
      type: 'fact',
    })
    expect(a.audit).toEqual([])
  })

  it('rejects broken archives', () => {
    expect(
      issue(() =>
        parseArchive(
          build({
            mutate: (_f, mf) => {
              mf.format = 'other'
            },
          }),
        ),
      ),
    ).toMatch(/^invalid_archive/)
    expect(
      issue(() =>
        parseArchive(
          build({
            mutate: (f) => {
              delete f[`revisions/${ID}.jsonl`]
            },
          }),
        ),
      ),
    ).toMatch(/^invalid_archive/)
    expect(
      issue(() =>
        parseArchive(
          build({
            mutate: (f) => {
              f['docs/extra.md'] = strToU8('# x')
            },
          }),
        ),
      ),
    ).toMatch(/^invalid_archive/)
    expect(
      issue(() =>
        parseArchive(
          build({
            mutate: (f) => {
              f[`revisions/${ID2}.jsonl`] = strToU8('')
            },
          }),
        ),
      ),
    ).toMatch(/^invalid_archive/)
    expect(
      issue(() =>
        parseArchive(
          build({
            mutate: (f) => {
              f[`revisions/${ID}.jsonl`] = strToU8(`${JSON.stringify(rev(1))}\n`)
            },
          }),
        ),
      ),
    ).toMatch(/last revision/)
    expect(
      issue(() =>
        parseArchive(
          build({
            mutate: (f) => {
              f[`revisions/${ID}.jsonl`] = strToU8(`${JSON.stringify(rev(2))}\n${JSON.stringify(rev(1))}\n`)
            },
          }),
        ),
      ),
    ).toMatch(/ascending/)
    expect(
      issue(() =>
        parseArchive(
          build({
            mutate: (f) => {
              f[`revisions/${ID}.jsonl`] = strToU8('{not json}\n')
            },
          }),
        ),
      ),
    ).toMatch(/JSON/)
    expect(
      issue(() =>
        parseArchive(
          build({
            mutate: (_f, mf) => {
              firstItem(mf).path = 'docs/session-store.md'
            },
          }),
        ),
      ),
    ).toMatch(/^invalid_archive/)
    expect(
      issue(() =>
        parseArchive(
          build({
            mutate: (_f, mf) => {
              firstItem(mf).number = 0
            },
          }),
        ),
      ),
    ).toMatch(/^invalid_archive/)
    expect(
      issue(() =>
        parseArchive(
          build({
            mutate: (_f, mf) => {
              mf.unexpected = 1
            },
          }),
        ),
      ),
    ).toMatch(/^invalid_archive/)
    expect(
      issue(() =>
        parseArchive(
          build({
            history: false,
            mutate: (f) => {
              f['audit.jsonl'] = strToU8('')
            },
          }),
        ),
      ),
    ).toMatch(/history is false/)
    // an observation must carry an expiry
    expect(
      issue(() =>
        parseArchive(
          build({
            mutate: (_f, mf) => {
              firstItem(mf).expires_at = T
            },
          }),
        ),
      ),
    ).toMatch(/expires_at/)
  })

  it('rejects edges whose source is not in the archive, duplicates and self loops', () => {
    const e = (over: Record<string, unknown> = {}) => ({
      id: '33333333-3333-4333-8333-333333333333',
      src_id: ID,
      kind: 'wikilink',
      dst_ref: 'x',
      dst_id: null,
      created_at: T,
      created_by_label: null,
      client_name: null,
      ...over,
    })
    expect(issue(() => parseArchive(build({ edges: [e()] })))).toBe('ok')
    expect(issue(() => parseArchive(build({ edges: [e({ src_id: ID2 })] })))).toMatch(/^invalid_archive/)
    expect(
      issue(() => parseArchive(build({ edges: [e(), e({ id: '44444444-4444-4444-8444-444444444444' })] }))),
    ).toMatch(/^invalid_archive/)
    expect(issue(() => parseArchive(build({ edges: [e({ dst_id: ID })] })))).toMatch(/own source/)
  })
})

describe('parseArchive (folder of Markdown files)', () => {
  const zip = (files: Record<string, string>) =>
    readZip(
      writeZip(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])), new Date(T)),
      entryAllowed,
    )

  it('reads files without a manifest: titles, ADR numbers from names, relations', () => {
    const a = parseArchive(
      zip({
        'memories/cache-ttl.md':
          '---\ntype: fact\ntitle: Cache TTL\nrelations:\n  - kind: supports\n    to: use-redis\n---\nBody [[use-redis]]',
        'decisions/0007-use-redis.md': '# ADR-0007: Use Redis\n\nWe use it.',
        'docs/runbook.md': 'no frontmatter at all',
      }),
    )
    if (a.kind !== 'files') throw new Error('expected files')
    const by = Object.fromEntries(a.files.map((f) => [f.path, f]))
    expect(by['memories/cache-ttl.md']).toMatchObject({
      space: 'memories',
      slug: 'cache-ttl',
      content: { title: 'Cache TTL', type: 'fact' },
      relations: [{ kind: 'supports', to: 'use-redis' }],
    })
    expect(by['decisions/0007-use-redis.md']).toMatchObject({
      adr: 7,
      slug: 'use-redis',
      content: { title: 'Use Redis', status: 'accepted' },
    })
    expect(by['docs/runbook.md']?.content.title).toBe('Runbook')
  })

  it('takes a title from the first H1: closing hashes and whitespace go, also on long runs', () => {
    const t = performance.now()
    const a = parseArchive(
      zip({
        'docs/a.md': '# Runbook ##\n',
        'docs/b.md': '#\u00a0Ops\u00a0#\n',
        'docs/c.md': '# a\u2028b\n',
        'docs/d.md': `#${' '.repeat(50_000)}Long${' \t'.repeat(25_000)}#${' '.repeat(50_000)}\n`,
      }),
    )
    expect(performance.now() - t).toBeLessThan(1000)
    if (a.kind !== 'files') throw new Error('expected files')
    expect(a.files.map((f) => f.content.title)).toEqual(['Runbook', 'Ops', 'C', 'Long'])
  })

  it('rejects a memory without a type, an empty archive, and revisions without a manifest', () => {
    expect(issue(() => parseArchive(zip({ 'memories/a.md': '---\ntitle: A\n---\nx' })))).toMatch(
      /^invalid_archive/,
    )
    expect(issue(() => parseArchive(zip({ 'audit.jsonl': '' })))).toMatch(/manifest/)
  })
})

describe('lifecycle invariants of a manifest item (phase-2 review)', () => {
  it('a pinned item cannot be stale', () => {
    const it = item({ pinned: true, lifecycle: 'stale', stale_since: T })
    expect(issue(() => parseArchive(build({ it })))).toMatch(/^invalid_archive/)
  })
  it('an archive edit of only a decision date appends a revision (date is content)', () => {
    const fm = (date: string) => ({
      spoor_id: ID,
      title: 'Use Postgres',
      tags: [],
      anchors: [],
      pinned: false,
      relations: [],
      adr: 7,
      status: 'accepted',
      date,
    })
    const original = renderMarkdown(fm('2026-01-01'), 'Body text\n')
    const base = item(
      {
        space: 'decisions',
        number: 1,
        adr_number: 7,
        slug: 'use-postgres',
        path: 'decisions/0007-use-postgres.md',
        decided_on: '2026-01-01',
      },
      original,
    )
    const r = (n: number) =>
      rev(n, {
        title: 'Use Postgres',
        status: 'accepted',
        frontmatter: {
          spoor_id: ID,
          title: 'Use Postgres',
          tags: [],
          anchors: [],
          adr: 7,
          status: 'accepted',
          date: '2026-01-01',
        },
      })
    const a = parseArchive(
      build({
        it: { m: base.m, file: renderMarkdown(fm('2026-02-02'), 'Body text\n') },
        mutate: (f, mf) => {
          firstItem(mf).content_sha256 = base.m.content_sha256
          f[`revisions/${ID}.jsonl`] = strToU8(`${JSON.stringify(r(1))}\n${JSON.stringify(r(2))}\n`)
        },
      }),
    )
    if (a.kind !== 'lossless') throw new Error('expected lossless')
    expect(a.items[0]?.appended).toBe(true)
    expect(a.items[0]?.decidedOn).toBe('2026-02-02')
    expect(a.items[0]?.revisions.at(-1)?.frontmatter).toMatchObject({
      status: 'accepted',
      date: '2026-02-02',
    })
  })
})

describe('library pages (ADR-0014)', () => {
  const libFile = (status?: string) =>
    renderMarkdown(
      {
        spoor_id: ID,
        title: 'Graphics guide',
        tags: [],
        anchors: [],
        pinned: true,
        last_verified: T,
        relations: [],
        ...(status ? { status } : {}),
      },
      'Use tokens.\n',
    )
  const lib = (over: Record<string, unknown> = {}, text = libFile()) =>
    item({ space: 'library', slug: 'graphics-guide', path: 'library/graphics-guide.md', ...over }, text)

  it('a crafted library item is normalised, not refused, and every change is noted', () => {
    const it = lib({
      pinned: true,
      lifecycle: 'stale',
      stale_since: T,
      expires_at: T,
      provenance: 'agent',
      source_path: 'docs/graphics.md',
      push_conflict_at: T,
    })
    const a = parseArchive(build({ it, history: false }))
    if (a.kind !== 'lossless') throw new Error('expected lossless')
    expect(a.items[0]?.m).toMatchObject({
      lifecycle: 'active',
      stale_since: null,
      expires_at: null,
      pinned: false,
      provenance: 'human',
      source_path: null,
      push_conflict_at: null,
    })
    expect(a.items[0]?.content.status).toBe('active')
    expect(a.notes).toContain(
      'library/graphics-guide.md: library page normalised (stale → active, expiry dropped, unpinned, provenance human, not repo-mirrored).',
    )
  })

  it('a well-formed library item passes unchanged, without a note; an archived one stays archived', () => {
    const a = parseArchive(build({ it: lib({ provenance: 'human' }), history: false }))
    expect(a.notes).toEqual([])
    const archived = parseArchive(
      build({
        it: lib({ provenance: 'human', lifecycle: 'archived', archived_at: T, archive_reason: 'manual' }),
        history: false,
      }),
    )
    if (archived.kind !== 'lossless') throw new Error('expected lossless')
    expect(archived.items[0]?.m.lifecycle).toBe('archived')
  })

  it('a library status other than active is invalid_archive', () => {
    const it = lib({}, libFile('superseded'))
    expect(issue(() => parseArchive(build({ it, history: false })))).toMatch(
      /^invalid_archive: .*status is invalid for library/,
    )
  })

  it('the allowlist takes library/<slug>.md; an unknown top directory is invalid_archive', () => {
    expect(entryAllowed('library/graphics-guide.md')).toBe(true)
    expect(entryAllowed('library/sub/x.md')).toBe(false)
    expect(entryAllowed('notes/x.md')).toBe(false)
    expect(issue(() => parseArchive(new Map([['notes/x.md', strToU8('# X')]])))).toMatch(
      /^invalid_archive: An entry is not in a known space directory/,
    )
  })

  it('a folder library file reads like a doc; its pin is dropped and noted', () => {
    const a = parseArchive(
      readZip(
        writeZip(
          { 'library/graphics-guide.md': strToU8('---\npinned: true\n---\n# Graphics guide\n\n[[runbook]]') },
          new Date(T),
        ),
        entryAllowed,
      ),
    )
    if (a.kind !== 'files') throw new Error('expected files')
    expect(a.files[0]).toMatchObject({
      space: 'library',
      slug: 'graphics-guide',
      pinned: false,
      content: { title: 'Graphics guide', status: 'active', type: null },
    })
    expect(a.notes).toEqual(['library/graphics-guide.md: library page normalised (unpinned).'])
  })
})

describe('skills (ADR-0044)', () => {
  const skillFile = (over: Record<string, unknown> = {}) =>
    renderMarkdown(
      {
        spoor_id: ID,
        title: 'Code review',
        tags: [],
        anchors: [],
        pinned: false,
        last_verified: T,
        relations: [],
        description: 'Review a diff before a commit.',
        name: 'code-review',
        ...over,
      },
      'Read the diff.\n',
    )
  const skill = (over: Record<string, unknown> = {}, text = skillFile()) =>
    item({ space: 'skills', slug: 'code-review', path: 'skills/code-review.md', ...over }, text)

  it('a skill item carries its keys as extras; a crafted one is normalised like a library page', () => {
    const a = parseArchive(build({ it: skill({ provenance: 'human' }), history: false }))
    if (a.kind !== 'lossless') throw new Error('expected lossless')
    expect(a.notes).toEqual([])
    expect(a.items[0]?.content).toMatchObject({
      status: 'active',
      extras: { name: 'code-review', description: 'Review a diff before a commit.' },
    })
    const crafted = parseArchive(
      build({
        it: skill({ pinned: true, provenance: 'agent' }, skillFile({ pinned: true })),
        history: false,
      }),
    )
    if (crafted.kind !== 'lossless') throw new Error('expected lossless')
    expect(crafted.items[0]?.m).toMatchObject({ pinned: false, provenance: 'human' })
    expect(crafted.notes).toContain('skills/code-review.md: skill normalised (unpinned, provenance human).')
  })

  it('`required` is kept as written (it counts in _shared only)', () => {
    const a = parseArchive(
      build({ it: skill({ provenance: 'human' }, skillFile({ required: true })), history: false }),
    )
    if (a.kind !== 'lossless') throw new Error('expected lossless')
    expect(a.items[0]?.content.extras).toMatchObject({ required: true })
  })

  it.each([
    ['a missing name', { name: undefined }, /extra\.name: required for a skill/],
    ['a bad name', { name: 'Code Review' }, /extra\.name/],
    ['a missing description', { description: undefined }, /extra\.description: required for a skill/],
    ['a non-boolean required', { required: 'yes' }, /extra\.required/],
    ['a status other than active', { status: 'superseded' }, /status is invalid for skills/],
  ])('%s is invalid_archive', (_what, over, message) => {
    const text = skillFile(over)
    expect(
      issue(() => parseArchive(build({ it: skill({ provenance: 'human' }, text), history: false }))),
    ).toMatch(message)
  })

  it('the allowlist takes skills/<slug>.md; a folder skill file needs its keys and is never pinned', () => {
    expect(entryAllowed('skills/code-review.md')).toBe(true)
    expect(entryAllowed('skills/code-review/SKILL.md')).toBe(false)
    const folder = (text: string) =>
      parseArchive(readZip(writeZip({ 'skills/code-review.md': strToU8(text) }, new Date(T)), entryAllowed))
    const a = folder(
      '---\nname: code-review\ndescription: Review a diff.\npinned: true\n---\n# Code review\n',
    )
    if (a.kind !== 'files') throw new Error('expected files')
    expect(a.files[0]).toMatchObject({
      space: 'skills',
      slug: 'code-review',
      pinned: false,
      content: {
        title: 'Code review',
        status: 'active',
        type: null,
        extras: { name: 'code-review', description: 'Review a diff.' },
      },
    })
    expect(a.notes).toEqual(['skills/code-review.md: skill normalised (unpinned).'])
    expect(issue(() => folder('# Code review\n'))).toMatch(/^invalid_archive: Frontmatter is invalid/)
  })
})
