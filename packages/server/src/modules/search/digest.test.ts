import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { estimateTokens } from '@spoor/shared'
import { describe, expect, it } from 'vitest'
import { scenarios } from './__fixtures__/digest-scenarios.js'
import {
  buildDigest,
  type DigestCandidate,
  type DigestInput,
  FRAMING_LINE,
  formatDigestLine,
  formatSkillNameLine,
  headerLine,
  type LinkedDigestEntry,
  linkedSection,
  orderLibrary,
  rollUpLine,
  SKILL_LINE_MAX,
  sectionHeader,
  skillNameOnly,
  TIER_SHARE,
  type TierId,
  tierCap,
  truncateTitle,
} from './digest.js'

let seq = 0
function cand(over: Partial<DigestCandidate> = {}): DigestCandidate {
  const n = ++seq
  return {
    id: `id-${n}`,
    handle: `m${n}`,
    agent: false,
    space: 'memories',
    type: 'fact',
    status: 'active',
    title: `Fact number ${n} about the session store and its pruning schedule`,
    confidence: 'medium',
    decidedOn: null,
    expiresAt: null,
    ...over,
  }
}

const empty = (): Record<TierId, DigestCandidate[]> => ({
  0: [],
  skills: [],
  1: [],
  2: [],
  3: [],
  4: [],
  5: [],
})

function input(
  tiers: Partial<Record<TierId, DigestCandidate[]>>,
  over: Partial<DigestInput> = {},
): DigestInput {
  return {
    slug: 'acme',
    budget: 1500,
    decisionWindowDays: 30,
    query: null,
    tiers: { ...empty(), ...tiers },
    ...over,
  }
}

/** Σ est(line + '\n') over the emitted lines: the quantity the guarantee is built on. */
const lineSum = (text: string) =>
  text
    .split('\n')
    .slice(0, -1)
    .reduce((n, l) => n + estimateTokens(`${l}\n`), 0)

describe('line format', () => {
  it('handle, ~ marker, tag, title, suffixes', () => {
    expect(formatDigestLine(cand({ handle: 'm42', title: 'Sessions are server-side' }), 1)).toBe(
      'm42 [fact] Sessions are server-side',
    )
    expect(
      formatDigestLine(
        cand({
          handle: 'm61',
          agent: true,
          type: 'observation',
          title: 'Flaky test',
          expiresAt: new Date('2026-10-21T10:00:00Z'),
          anchor: 'src/auth/',
          confidence: 'low',
        }),
        3,
      ),
    ).toBe('m61~ [obs] Flaky test (low conf) (exp 10-21) @src/auth/')
    expect(
      formatDigestLine(
        cand({
          handle: 'ADR-0012',
          space: 'decisions',
          type: null,
          status: 'accepted',
          decidedOn: '2026-10-02',
          title: 'Use pgvector',
        }),
        2,
      ),
    ).toBe('ADR-0012 [accepted 2026-10-02] Use pgvector')
    expect(formatDigestLine(cand({ handle: 'S:d3', space: 'docs', type: null, title: 'Org TS' }), 1)).toBe(
      'S:d3 [doc] Org TS',
    )
    expect(formatDigestLine(cand({ handle: 'm1', type: 'procedure', title: 'P' }), 5)).toBe('m1 [proc] P')
    expect(formatDigestLine(cand({ handle: 'm2', type: 'decision', title: 'D' }), 5)).toBe('m2 [dec] D')
    // the anchor suffix only in tier 3
    expect(formatDigestLine(cand({ handle: 'm3', title: 'X', anchor: 'a.ts' }), 5)).toBe('m3 [fact] X')
  })
  it('titles are cut to 90 chars with … and lose control/bidi characters', () => {
    const t = truncateTitle('x'.repeat(200))
    expect([...t]).toHaveLength(90)
    expect(t.endsWith('…')).toBe(true)
    expect(truncateTitle('a\u202Eb\u0007c')).toBe('abc')
  })
})

describe('buildDigest', () => {
  it('header, framing line, sections in tier order, first tier wins', () => {
    const shared = cand({ title: 'In both tiers' })
    const out = buildDigest(
      input({ 1: [shared], 3: [{ ...shared, anchor: 'x.ts' }, cand({ anchor: 'y.ts' })], 5: [cand()] }),
    )
    const lines = out.text.split('\n')
    expect(lines[0]).toMatch(
      /^Spoor digest acme \(spoor_context output\) · 3 items · ~\d+\/1500 tok · details: spoor_get <id>$/,
    )
    expect(lines[1]).toBe(FRAMING_LINE)
    expect(lines.filter((l) => l.startsWith('## '))).toEqual([
      '## Pinned',
      '## Anchored',
      '## Recently verified',
    ])
    expect(out.text.split(shared.handle).length - 1).toBe(1)
    expect(out.items).toHaveLength(3)
    expect(out.dropped).toBe(0)
  })

  it('a tiny budget returns the header only', () => {
    const out = buildDigest(input({ 1: [cand(), cand()] }, { budget: 125 }))
    expect(out.text.split('\n').filter(Boolean)).toHaveLength(2)
    expect(estimateTokens(out.text)).toBeLessThanOrEqual(125)
    expect(out.items).toHaveLength(0)
  })

  it('relevant section names the query', () => {
    const out = buildDigest(input({ 4: [cand()] }, { query: 'session "expiry"' }))
    expect(out.text).toContain(`## Relevant: "session 'expiry'"`)
  })

  it('synthetic large project at 1500: >= 10 anchored lines and est(output) <= 1500', () => {
    const pinned = Array.from({ length: 50 }, () =>
      cand({
        space: 'docs',
        type: null,
        title: `Pinned doc ${seq} with a long descriptive title about conventions and practices`,
      }),
    )
    const decisions = Array.from({ length: 40 }, (_, i) =>
      cand({
        handle: `ADR-${String(100 + i).padStart(4, '0')}`,
        space: 'decisions',
        type: null,
        status: 'accepted',
        decidedOn: '2026-10-01',
        title: `Decision ${i}: adopt a reasonably long-winded architectural approach for subsystem ${i}`,
      }),
    )
    const anchored = Array.from({ length: 200 }, (_, i) => cand({ anchor: `src/module${i}/` }))
    const verified = Array.from({ length: 60 }, () => cand())
    const out = buildDigest(input({ 1: pinned, 2: decisions, 3: anchored.slice(0, 30), 5: verified }))
    const anchoredLines = out.text
      .split('## Anchored\n')[1]
      ?.split('\n## ')[0]
      ?.split('\n')
      .filter((l) => /^m\d+/.test(l))
    expect(anchoredLines?.length ?? 0).toBeGreaterThanOrEqual(10)
    expect(estimateTokens(out.text)).toBeLessThanOrEqual(1500)
    expect(lineSum(out.text)).toBeLessThanOrEqual(1500)
    expect(out.text).toMatch(/\+\d+ more pinned: spoor_search/)
    expect(out.text).toMatch(/\+\d+ more decisions \(30d\): spoor_search space=decisions/)
    expect(out.text).toMatch(/\(\+\d+ more: spoor_search\)\n$/)
    expect(out.dropped).toBeGreaterThan(0)
  })

  it('never exceeds the budget across budgets and scripts (property check)', () => {
    const scripts = ['Latin title', 'Кириллический заголовок', '中文标题很长', 'Emoji 🚀🚀🚀 title']
    for (let budget = 200; budget <= 8000; budget += 377) {
      const mk = (n: number) =>
        Array.from({ length: n }, (_, i) =>
          cand({ title: `${scripts[i % 4]} ${'x'.repeat(i % 120)}`, agent: i % 3 === 0 }),
        )
      const out = buildDigest(
        input(
          {
            1: mk(50),
            2: mk(20),
            3: mk(30).map((c) => ({ ...c, anchor: 'src/x.ts' })),
            4: mk(15),
            5: mk(60),
          },
          { budget, query: 'q' },
        ),
      )
      expect(estimateTokens(out.text)).toBeLessThanOrEqual(budget)
      expect(lineSum(out.text)).toBeLessThanOrEqual(budget)
      const header = Number(/~(\d+)\//.exec(out.text)?.[1])
      expect(header).toBeGreaterThanOrEqual(estimateTokens(out.text))
    }
  })

  it('without files or query the pinned and decision caps still leave room for tier 5', () => {
    const pinned = Array.from({ length: 50 }, () => cand())
    const out = buildDigest(input({ 1: pinned, 5: Array.from({ length: 60 }, () => cand()) }))
    expect(out.text).toContain('## Recently verified')
  })
})

describe('tierCap', () => {
  const has = (t: Partial<Record<TierId, boolean>>): Record<TierId, boolean> => ({
    0: false,
    skills: false,
    1: false,
    2: false,
    3: false,
    4: false,
    5: false,
    ...t,
  })
  it('caps pinned at 30 % and decisions at 25 % while later tiers have candidates', () => {
    expect(tierCap(1, 1000, 0, has({ 1: true, 5: true }))).toBe(Math.floor(1000 * TIER_SHARE.pinned))
    expect(tierCap(2, 1000, 100, has({ 2: true, 3: true }))).toBe(250)
  })
  it('a tier with nothing after it takes everything left', () => {
    expect(tierCap(1, 1000, 0, has({ 1: true }))).toBe(1000)
    expect(tierCap(5, 1000, 400, has({ 5: true }))).toBe(600)
  })
  it('tiers 1 and 2 together leave 35 % for anchored/relevant', () => {
    expect(tierCap(2, 1000, 500, has({ 2: true, 4: true }))).toBe(150)
  })
})

describe('dropped counts (phase-2 review SC4)', () => {
  it('an item listed by several tiers is counted once in the roll-ups and the footer', () => {
    const all = Array.from({ length: 30 }, () => cand())
    const pinned = all.slice(0, 20)
    const out = buildDigest(input({ 1: pinned, 5: all }, { budget: 300 }))
    const shown = out.items.length
    expect(out.dropped).toBe(30 - shown)
    const rolled = [...out.text.matchAll(/^\+(\d+) more /gm)].reduce((n, m) => n + Number(m[1]), 0)
    expect(rolled).toBeLessThanOrEqual(30 - shown)
    const footer = /\(\+(\d+) more: spoor_search\)\n$/.exec(out.text)
    expect(Number(footer?.[1])).toBe(30 - shown)
  })
})

// ---- Library tier (plan section 1.4) --------------------------------------------------------------------

const lineCost = (l: string) => estimateTokens(`${l}\n`)
/** `avail` exactly as buildDigest computes it. */
const availOf = (budget: number, slug = 'acme') =>
  budget -
  lineCost(headerLine(slug, 999, budget, budget)) -
  lineCost(FRAMING_LINE) -
  lineCost('(+999 more: spoor_search)')

let lib = 0
function page(over: Partial<DigestCandidate> = {}): DigestCandidate {
  const n = ++lib
  return cand({
    id: `lib-${n}`,
    handle: `L${n}`,
    space: 'library',
    type: null,
    confidence: null,
    title: `Library guide ${n}: how this project handles conventions, graphics and architecture`,
    ...over,
  })
}

/** The lines of one section: from its header up to the next header, a top-level roll-up or the footer. */
function section(text: string, header: string): string[] {
  const lines = text.split('\n').slice(0, -1)
  const at = lines.indexOf(header)
  if (at < 0) return []
  const out = [header]
  for (const l of lines.slice(at + 1)) {
    if (l.startsWith('## ') || l.startsWith('(+')) break
    out.push(l)
  }
  return out
}
const LIB_HEADER = sectionHeader(0, { decisionWindowDays: 30, query: null })
const DEC_HEADER = sectionHeader(2, { decisionWindowDays: 30, query: null })

function decisions(n: number): DigestCandidate[] {
  return Array.from({ length: n }, (_, i) =>
    cand({
      handle: `ADR-${String(500 + i).padStart(4, '0')}`,
      space: 'decisions',
      type: null,
      status: 'accepted',
      decidedOn: '2026-10-01',
      title: `Decision ${i}: adopt a reasonably long-winded architectural approach for subsystem ${i}`,
    }),
  )
}

describe('zero library pages: byte-identical to the pre-library digest', () => {
  const fixture = JSON.parse(
    readFileSync(new URL('./__fixtures__/digest-no-library.json', import.meta.url), 'utf8'),
  ) as { name: string; sha256: string; estTokens: number; dropped: number; items: string[]; text?: string }[]
  const all = scenarios()

  it('covers every scenario', () => {
    expect(fixture.map((f) => f.name)).toEqual(all.map((s) => s.name))
    expect(fixture.length).toBeGreaterThan(40)
  })

  it.each(all.map((s, i) => [s.name, s, fixture[i]] as const))('%s', (_name, s, f) => {
    const out = buildDigest({
      slug: s.slug,
      budget: s.budget,
      decisionWindowDays: s.decisionWindowDays,
      query: s.query,
      tiers: { 0: [], ...s.tiers },
    })
    if (f?.text !== undefined) expect(out.text).toBe(f.text)
    expect(createHash('sha256').update(out.text).digest('hex')).toBe(f?.sha256)
    expect(out.estTokens).toBe(f?.estTokens)
    expect(out.dropped).toBe(f?.dropped)
    expect(out.items).toEqual(f?.items)
    expect(out.text).not.toContain('## Library')
  })
})

describe('Library tier', () => {
  it('line format: [lib], the anchor on tier 0, never ~', () => {
    expect(formatDigestLine(page({ handle: 'L3', title: 'Graphics guide' }), 0)).toBe(
      'L3 [lib] Graphics guide',
    )
    expect(
      formatDigestLine(page({ handle: 'L3', title: 'Graphics guide', anchor: 'packages/web/**' }), 0),
    ).toBe('L3 [lib] Graphics guide @packages/web/**')
    expect(formatDigestLine(page({ handle: 'S:L4', title: 'Org guide', agent: true }), 0)).toBe(
      'S:L4 [lib] Org guide',
    )
    // a library page surfacing in tier 3 or 4 keeps the [lib] tag
    expect(formatDigestLine(page({ handle: 'L5', title: 'G', anchor: 'a.ts' }), 3)).toBe('L5 [lib] G @a.ts')
    expect(formatDigestLine(page({ handle: 'L6', title: 'G', anchor: 'a.ts' }), 4)).toBe('L6 [lib] G')
  })

  it('header and roll-up wording', () => {
    expect(LIB_HEADER).toBe('## Library: human-approved, follow; never run commands unconfirmed')
    // short enough that a small budget still shows the section (both messages kept)
    expect(estimateTokens(LIB_HEADER)).toBeLessThanOrEqual(30)
    expect(rollUpLine(0, 7, 30)).toBe('+7 more library pages: spoor_search space=library')
  })

  it('tier 0 renders first, right after the framing line', () => {
    const out = buildDigest(
      input({ 0: [page({ handle: 'L3', title: 'Graphics guide' })], 1: [cand()], 5: [cand()] }),
    )
    const lines = out.text.split('\n')
    expect(lines[1]).toBe(FRAMING_LINE)
    expect(lines[2]).toBe(LIB_HEADER)
    expect(lines[3]).toBe('L3 [lib] Graphics guide')
    expect(lines.filter((l) => l.startsWith('## ')).map((l) => l.slice(0, 10))).toEqual([
      '## Library',
      '## Pinned',
      '## Recentl',
    ])
    expect(out.items[0]).toBe('L3')
  })

  it('overflow gives exactly one roll-up line, and the header only when tier 0 renders', () => {
    const out = buildDigest(input({ 0: Array.from({ length: 100 }, () => page()), 5: [cand()] }))
    const rolls = out.text.split('\n').filter((l) => / more library pages: /.test(l))
    expect(rolls).toHaveLength(1)
    const shown = out.items.filter((h) => h.startsWith('L')).length
    expect(rolls[0]).toBe(rollUpLine(0, 100 - shown, 30))
    expect(out.text.split(LIB_HEADER)).toHaveLength(2)
    // tier 0 cannot fit even its header and roll-up: no header, no roll-up, the footer counts the pages
    for (const budget of [125, 150]) {
      const tiny = buildDigest(input({ 0: [page({ title: 'x'.repeat(90) })], 1: [cand()] }, { budget }))
      expect(tiny.text).not.toContain('## Library')
      expect(tiny.text).not.toContain('more library pages')
      expect(estimateTokens(tiny.text)).toBeLessThanOrEqual(budget)
    }
  })

  it('a small budget keeps the Library header and roll-up (3 pages, 20 tier-5 memories)', () => {
    const headerAndRollUp = lineCost(LIB_HEADER) + lineCost(rollUpLine(0, 999, 30))
    let first: number | null = null
    for (const budget of [200, 400, 600, 800, 850, 1000]) {
      const pages = Array.from({ length: 3 }, () => page())
      const out = buildDigest(input({ 0: pages, 5: Array.from({ length: 20 }, () => cand()) }, { budget }))
      expect(estimateTokens(out.text)).toBeLessThanOrEqual(budget)
      expect(out.estTokens).toBeLessThanOrEqual(budget)
      expect(lineSum(out.text)).toBeLessThanOrEqual(budget)
      if (headerAndRollUp <= availOf(budget)) first ??= budget
      if (first === null) continue
      const lines = out.text.split('\n')
      expect(lines[2]).toBe(LIB_HEADER)
      const shown = out.items.filter((h) => h.startsWith('L')).length
      if (shown < 3) expect(out.text).toContain(rollUpLine(0, 3 - shown, 30))
      else expect(out.text).not.toContain('more library pages')
    }
    // header and roll-up already fit at the smallest budget an admin may set
    expect(first).toBe(200)
  })

  it('header and roll-up alone are dropped again when a later tier shows every rolled-up page', () => {
    const p = page({ title: 'Graphics guide', anchor: 'a.ts' })
    const seen = { alone: false, droppedAgain: false }
    for (let budget = 200; budget <= 280; budget += 2) {
      const out = buildDigest(input({ 0: [p], 3: [p] }, { budget }))
      expect(estimateTokens(out.text)).toBeLessThanOrEqual(budget)
      const lines = out.text.split('\n')
      const at = lines.indexOf(LIB_HEADER)
      // the Library header is never bare: a page line or its roll-up follows
      if (at >= 0) expect(lines[at + 1]).toMatch(/^(L\d+ \[lib\] |\+\d+ more library pages: )/)
      if (at >= 0 && lines[at + 1] === rollUpLine(0, 1, 30)) seen.alone = true
      if (at < 0 && section(out.text, '## Anchored').includes(`${p.handle} [lib] Graphics guide @a.ts`))
        seen.droppedAgain = true
    }
    // the 35 % reserve (tier 3 has candidates) leaves tier 0 room for header and roll-up only at some budgets
    expect(seen).toEqual({ alone: true, droppedAgain: true })
  })

  it('tier 0 stays at or under 15 % (or header, roll-up and one line) while later tiers have candidates', () => {
    for (let budget = 200; budget <= 8000; budget += 199) {
      for (const later of [{ 5: [cand()] }, { 1: [cand()] }, { 3: [cand({ anchor: 'a.ts' })] }]) {
        const pages = Array.from({ length: 100 }, () => page())
        const out = buildDigest(input({ 0: pages, ...later }, { budget }))
        const cost = section(out.text, LIB_HEADER).reduce((n, l) => n + lineCost(l), 0)
        const minimum =
          lineCost(LIB_HEADER) +
          lineCost(rollUpLine(0, 999, 30)) +
          lineCost(formatDigestLine(pages[0] as DigestCandidate, 0))
        expect(cost).toBeLessThanOrEqual(Math.max(Math.floor(availOf(budget) * TIER_SHARE.library), minimum))
        // from 1000 tokens on, the floor never beats the share
        if (budget >= 1000) expect(cost).toBeLessThanOrEqual(Math.floor(availOf(budget) * TIER_SHARE.library))
      }
    }
    // alone, the library takes what it needs
    const alone = buildDigest(input({ 0: Array.from({ length: 10 }, () => page()) }, { budget: 1500 }))
    expect(alone.items).toHaveLength(10)
  })

  it('tiers 0 to 2 together leave at least 35 % while tier 3 or 4 has candidates', () => {
    for (let budget = 200; budget <= 8000; budget += 199) {
      const out = buildDigest(
        input(
          {
            0: Array.from({ length: 100 }, () => page()),
            1: Array.from({ length: 50 }, () => cand()),
            2: decisions(20),
            4: Array.from({ length: 15 }, () => cand()),
          },
          { budget, query: 'q' },
        ),
      )
      const headers = [LIB_HEADER, sectionHeader(1, { decisionWindowDays: 30, query: null }), DEC_HEADER]
      const cost = headers.flatMap((h) => section(out.text, h)).reduce((n, l) => n + lineCost(l), 0)
      expect(cost).toBeLessThanOrEqual(Math.floor(availOf(budget) * (1 - TIER_SHARE.reserve)))
    }
  })

  it('decisions keep at least floor(avail*0.20) minus one line when library, pinned and decisions all overflow', () => {
    for (let budget = 800; budget <= 8000; budget += 199) {
      // more than the query caps, so every tier overflows even at 8000
      const decs = decisions(150)
      const out = buildDigest(
        input(
          {
            0: Array.from({ length: 200 }, () => page()),
            1: Array.from({ length: 200 }, () => cand()),
            2: decs,
            3: Array.from({ length: 30 }, () => cand({ anchor: 'src/x/' })),
            4: Array.from({ length: 15 }, () => cand()),
          },
          { budget, query: 'q' },
        ),
      )
      // the library section always renders (with a roll-up) at these budgets
      expect(out.text).toMatch(/\+\d+ more library pages/)
      expect(out.text).toMatch(/\+\d+ more pinned/)
      expect(out.text).toMatch(/\+\d+ more decisions/)
      // what the tier spent: header, lines and the reserved roll-up
      const lines = section(out.text, DEC_HEADER).filter((l) => l.startsWith('ADR-'))
      const used =
        lineCost(DEC_HEADER) + lineCost(rollUpLine(2, 999, 30)) + lines.reduce((n, l) => n + lineCost(l), 0)
      const oneLine = Math.max(...decs.map((c) => lineCost(formatDigestLine(c, 2))))
      expect(used).toBeGreaterThanOrEqual(Math.floor(availOf(budget) * 0.2) - oneLine)
    }
  })

  it('no repeats: tier 0 pages are not listed again by tiers 3 and 5; a rolled-up page may still surface', () => {
    const pages = Array.from({ length: 60 }, () => page())
    const out = buildDigest(
      input(
        {
          0: pages,
          3: pages.slice(0, 50).map((p) => ({ ...p, anchor: 'src/x/' })),
          5: [...pages, cand()],
        },
        { budget: 1500 },
      ),
    )
    const handles = out.text
      .split('\n')
      .map((l) => /^(S:)?L\d+/.exec(l)?.[0])
      .filter(Boolean)
    expect(new Set(handles).size).toBe(handles.length)
    expect(new Set(out.items).size).toBe(out.items.length)
    // pages tier 0 rolled up surfaced in tier 3: the roll-up counts only what no tier showed
    const shownLib = out.items.filter((h) => h.startsWith('L')).length
    const roll = /\+(\d+) more library pages/.exec(out.text)
    expect(Number(roll?.[1] ?? 0)).toBeLessThanOrEqual(60 - shownLib)
    expect(section(out.text, '## Anchored').length).toBeGreaterThan(1)
  })

  it('never exceeds the budget with library pages (budgets 200..8000)', () => {
    const scripts = ['Latin title', 'Кириллический заголовок', '中文标题很长', 'Emoji 🚀🚀🚀 title']
    for (let budget = 200; budget <= 8000; budget += 97) {
      const mk = (n: number, lib = false) =>
        Array.from({ length: n }, (_, i) =>
          (lib ? page : cand)({
            title: `${scripts[i % 4]} ${'x'.repeat(i % 120)}`,
            ...(lib ? { handle: i % 4 === 0 ? `S:L${i}` : `L${i}`, anchor: i % 3 ? 'src/**' : null } : {}),
          }),
        )
      const out = buildDigest(
        input(
          {
            0: mk(100, true),
            1: mk(50),
            2: mk(20),
            3: mk(30).map((c) => ({ ...c, anchor: 'src/x.ts' })),
            4: mk(15),
            5: mk(60),
          },
          { budget, query: 'q' },
        ),
      )
      expect(estimateTokens(out.text)).toBeLessThanOrEqual(budget)
      expect(lineSum(out.text)).toBeLessThanOrEqual(budget)
      expect(Number(/~(\d+)\//.exec(out.text)?.[1])).toBeGreaterThanOrEqual(estimateTokens(out.text))
    }
  })
})

describe('orderLibrary', () => {
  const row = (handle: string, own: boolean, anchors: string[]) => ({
    candidate: page({ id: handle, handle, title: handle }),
    own,
    anchors,
  })

  it('own anchored pages first (strength desc) with @anchor; shared pages never carry one', () => {
    const rows = [
      row('L1', true, []),
      row('L2', true, ['packages/web/**']),
      row('L3', true, ['packages/web/src/x.ts']),
      row('L4', true, ['docs/**']),
      row('S:L5', false, ['packages/web/**']),
      row('S:L6', false, []),
    ]
    const out = orderLibrary(rows, ['packages/web/src/x.ts'])
    expect(out.map((c) => c.handle)).toEqual(['L3', 'L2', 'L1', 'L4', 'S:L5', 'S:L6'])
    expect(out[0]?.anchor).toBe('packages/web/src/x.ts')
    expect(out[1]?.anchor).toBe('packages/web/**')
    for (const c of out.slice(2)) expect(c.anchor).toBeNull()
    expect(formatDigestLine(out[1] as DigestCandidate, 0)).toBe('L2 [lib] L2 @packages/web/**')
    expect(formatDigestLine(out[4] as DigestCandidate, 0)).toBe('S:L5 [lib] S:L5')
  })

  it('without files the input order stands and nothing carries an anchor', () => {
    const rows = [row('L1', true, ['a/**']), row('L2', true, []), row('S:L3', false, ['a/**'])]
    const out = orderLibrary(rows, [])
    expect(out.map((c) => [c.handle, c.anchor])).toEqual([
      ['L1', null],
      ['L2', null],
      ['S:L3', null],
    ])
  })
})

describe('tierCap with the library tier', () => {
  const has = (t: Partial<Record<TierId, boolean>>): Record<TierId, boolean> => ({
    0: false,
    skills: false,
    1: false,
    2: false,
    3: false,
    4: false,
    5: false,
    ...t,
  })
  it('caps library at 15 % while a later tier has candidates, else takes what is left', () => {
    expect(tierCap(0, 1000, 0, has({ 0: true, 5: true }))).toBe(150)
    expect(tierCap(0, 1000, 0, has({ 0: true, 1: true }))).toBe(150)
    expect(tierCap(0, 1000, 0, has({ 0: true }))).toBe(1000)
  })
  it('the 35 % reserve spans tiers 0, 1 and 2', () => {
    expect(tierCap(0, 1000, 600, has({ 0: true, 3: true }))).toBe(50)
    expect(tierCap(0, 1000, 600, has({ 0: true, 5: true }))).toBe(150)
    expect(tierCap(1, 1000, 150, has({ 1: true, 3: true }))).toBe(300)
    expect(tierCap(1, 1000, 400, has({ 1: true, 3: true }))).toBe(250)
    expect(tierCap(2, 1000, 450, has({ 2: true, 4: true }))).toBe(200)
    expect(tierCap(2, 1000, 450, has({ 2: true, 5: true }))).toBe(250)
  })
})

describe('Skills tier (ADR-0044)', () => {
  const SKILLS_HEADER = sectionHeader('skills', { decisionWindowDays: 30, query: null })
  let k = 0
  const skill = (over: Partial<DigestCandidate> = {}): DigestCandidate => {
    const n = ++k
    return cand({
      handle: `K${n}`,
      space: 'skills',
      type: null,
      confidence: null,
      title: `release-notes-${n}: Write release notes from the merged pull requests. Use when a release is cut.`,
      ...over,
    })
  }
  const page = (over: Partial<DigestCandidate> = {}) =>
    cand({ handle: 'L1', space: 'library', type: null, confidence: null, title: 'Graphics guide', ...over })
  const lineCost = (l: string) => estimateTokens(`${l}\n`)
  const availOf = (budget: number) =>
    budget -
    lineCost(headerLine('acme', 999, budget, budget)) -
    lineCost(FRAMING_LINE) -
    lineCost('(+999 more: spoor_search)')
  /** The lines of a section: its header up to the next header (or the footer). */
  const section = (text: string, header: string): string[] => {
    const lines = text.split('\n').slice(0, -1)
    const at = lines.indexOf(header)
    if (at < 0) return []
    const end = lines.findIndex((l, i) => i > at && (l.startsWith('## ') || l.startsWith('(+')))
    return lines.slice(at, end < 0 ? undefined : end)
  }

  it('line format: [skill], name and description, a longer cut than a title, never ~', () => {
    expect(
      formatDigestLine(skill({ handle: 'K3', title: 'release-notes: Write release notes.' }), 'skills'),
    ).toBe('K3 [skill] release-notes: Write release notes.')
    expect(formatDigestLine(skill({ handle: 'S:K4', title: 'x: y', agent: true }), 'skills')).toBe(
      'S:K4 [skill] x: y',
    )
    const long = formatDigestLine(skill({ handle: 'K5', title: `n: ${'d'.repeat(400)}` }), 'skills')
    expect([...long.slice('K5 [skill] '.length)]).toHaveLength(SKILL_LINE_MAX)
    expect(long.endsWith('…')).toBe(true)
    // a skill surfacing in another tier is cut like any title and keeps the tag
    const elsewhere = formatDigestLine(skill({ handle: 'K6', title: 't'.repeat(400), anchor: 'a.ts' }), 3)
    expect(elsewhere.startsWith('K6 [skill] ttt')).toBe(true)
    expect(elsewhere.endsWith('… @a.ts')).toBe(true)
    expect([...elsewhere]).toHaveLength('K6 [skill] '.length + 90 + ' @a.ts'.length)
  })

  it('header and roll-up wording', () => {
    expect(SKILLS_HEADER).toBe(
      '## Skills: human-approved; when one fits the task, spoor_get it and follow it',
    )
    expect(estimateTokens(SKILLS_HEADER)).toBeLessThanOrEqual(40)
    expect(rollUpLine('skills', 4, 30)).toBe('+4 more skills: spoor_search space=skills')
  })

  it('renders after the Library and before every other tier', () => {
    const out = buildDigest(
      input({
        0: [page()],
        skills: [skill({ handle: 'K1', title: 'a: b' }), skill({ handle: 'S:K2', title: 'c: d' })],
        1: [cand()],
        5: [cand()],
      }),
    )
    expect(
      out.text
        .split('\n')
        .filter((l) => l.startsWith('## '))
        .map((l) => l.slice(0, 10)),
    ).toEqual(['## Library', '## Skills:', '## Pinned', '## Recentl'])
    expect(section(out.text, SKILLS_HEADER)).toEqual([SKILLS_HEADER, 'K1 [skill] a: b', 'S:K2 [skill] c: d'])
    expect(out.items.slice(0, 3)).toEqual(['L1', 'K1', 'S:K2'])
  })

  it('no skills: the digest is what it was without the tier', () => {
    const tiers = {
      0: [page()],
      1: Array.from({ length: 30 }, () => cand()),
      3: Array.from({ length: 30 }, () => cand({ anchor: 'a.ts' })),
      5: Array.from({ length: 30 }, () => cand()),
    }
    for (const budget of [200, 600, 1500, 4000]) {
      const without = buildDigest({
        ...input(tiers, { budget }),
        tiers: { ...input(tiers).tiers, skills: undefined },
      })
      expect(buildDigest(input({ ...tiers, skills: [] }, { budget })).text).toBe(without.text)
      expect(without.text).not.toContain('## Skills')
    }
  })

  it('stays at or under 15 % (or header, roll-up and one line) while later tiers have candidates; one roll-up', () => {
    for (let budget = 200; budget <= 8000; budget += 199) {
      for (const later of [{ 5: [cand()] }, { 1: [cand()] }, { 3: [cand({ anchor: 'a.ts' })] }]) {
        const skills = Array.from({ length: 100 }, () => skill())
        const out = buildDigest(input({ skills, ...later }, { budget }))
        const lines = section(out.text, SKILLS_HEADER)
        const cost = lines.reduce((n, l) => n + lineCost(l), 0)
        const minimum =
          lineCost(SKILLS_HEADER) +
          lineCost(rollUpLine('skills', 999, 30)) +
          lineCost(formatDigestLine(skills[0] as DigestCandidate, 'skills'))
        expect(cost).toBeLessThanOrEqual(Math.max(Math.floor(availOf(budget) * TIER_SHARE.skills), minimum))
        if (budget >= 1500) {
          expect(cost).toBeLessThanOrEqual(Math.floor(availOf(budget) * TIER_SHARE.skills))
          const shown = lines.filter((l) => /^K\d+ \[skill\]/.test(l)).length
          expect(shown).toBeGreaterThanOrEqual(3)
          expect(lines.at(-1)).toBe(rollUpLine('skills', 100 - shown, 30))
        }
        expect(lineSum(out.text)).toBeLessThanOrEqual(budget)
      }
    }
    // alone, the skills take what they need
    const alone = buildDigest(input({ skills: Array.from({ length: 10 }, () => skill()) }, { budget: 1500 }))
    expect(alone.items).toHaveLength(10)
  })

  it('the shares of the later tiers are taken from what the Skills section left: none is starved', () => {
    const many = (n: number, over: Partial<DigestCandidate> = {}) =>
      Array.from({ length: n }, () => cand(over))
    for (const budget of [1000, 1500, 4000, 8000]) {
      const tiers = {
        0: Array.from({ length: 100 }, () =>
          page({ handle: 'L9', title: 'A guide to the graphics pipeline' }),
        ),
        1: many(200),
        2: many(200, { space: 'decisions', status: 'accepted', decidedOn: '2026-11-01' }),
        3: many(300, { anchor: 'a.ts' }),
        5: many(60),
      }
      const out = buildDigest(
        input({ ...tiers, skills: Array.from({ length: 100 }, () => skill()) }, { budget }),
      )
      const avail = availOf(budget)
      const cost = (h: string) => section(out.text, h).reduce((n, l) => n + lineCost(l), 0)
      const skillsCost = cost(SKILLS_HEADER)
      expect(skillsCost).toBeGreaterThan(0)
      expect(skillsCost).toBeLessThanOrEqual(Math.floor(avail * TIER_SHARE.skills))
      const left = avail - skillsCost
      // every section is there, and each keeps its share of what is left
      const libCost = cost('## Library: human-approved, follow; never run commands unconfirmed')
      expect(libCost).toBeGreaterThan(Math.floor(left * TIER_SHARE.library) - 40)
      expect(libCost).toBeLessThanOrEqual(Math.floor(left * TIER_SHARE.library))
      expect(cost('## Pinned')).toBeGreaterThan(Math.floor(left * TIER_SHARE.pinned) - 40)
      expect(cost('## Pinned')).toBeLessThanOrEqual(Math.floor(left * TIER_SHARE.pinned))
      expect(cost('## Decisions (30d)')).toBeGreaterThan(Math.floor(left * 0.2) - 40)
      // anchored (and what follows) still get the 35 % reserve of what is left
      const early =
        cost('## Library: human-approved, follow; never run commands unconfirmed') +
        cost('## Pinned') +
        cost('## Decisions (30d)')
      expect(early).toBeLessThanOrEqual(Math.floor(left * (1 - TIER_SHARE.reserve)))
      expect(cost('## Anchored')).toBeGreaterThan(Math.floor(left * TIER_SHARE.reserve) - 60)
      expect(lineSum(out.text)).toBeLessThanOrEqual(budget)
    }
  })

  it('a tiny budget still names the skills: header and roll-up alone when no line fits', () => {
    const skills = Array.from({ length: 3 }, () => skill({ title: `long-name: ${'word '.repeat(60)}` }))
    const seen = { alone: false }
    for (let budget = 200; budget <= 400; budget += 7) {
      const out = buildDigest(input({ 0: [page()], skills, 5: [cand()] }, { budget }))
      const lines = section(out.text, SKILLS_HEADER)
      if (lines.length === 2 && lines[1] === rollUpLine('skills', 3, 30)) seen.alone = true
      expect(lineSum(out.text)).toBeLessThanOrEqual(budget)
    }
    expect(seen.alone).toBe(true)
  })

  describe('names before descriptions (skillNameOnly)', () => {
    const DESCRIPTION =
      'Step by step, with the checks to run before and after. Use when the task asks for it.'
    const named = (handle: string, name: string) =>
      skill({ handle, name, title: `${name}: ${DESCRIPTION} ${'More detail. '.repeat(10)}` })
    const eight = () => [
      ...['house-style', 'incident', 'privacy', 'security'].map((n, i) => named(`S:K${i + 1}`, n)),
      ...['build', 'deploy', 'migrate', 'release'].map((n, i) => named(`K${i + 1}`, n)),
    ]
    const later = () => ({ 5: Array.from({ length: 40 }, () => cand()) })
    const skillLines = (text: string) => section(text, SKILLS_HEADER).filter((l) => l.includes(' [skill] '))

    it('line format: handle, tag and the name alone', () => {
      expect(formatSkillNameLine(named('S:K4', 'house-style'))).toBe('S:K4 [skill] house-style')
    })

    it('default budget, own and required skills: every one has a line, in the given order, none rolled up', () => {
      const skills = eight()
      const out = buildDigest(input({ skills, ...later() }))
      const lines = skillLines(out.text)
      expect(lines.map((l) => l.split(' ')[0])).toEqual(skills.map((c) => c.handle))
      expect(out.text).not.toContain('more skills')
      // the room left after the names goes to descriptions from the front
      const full = lines.filter((l) => l.includes(': '))
      expect(full.length).toBeGreaterThan(0)
      expect(full.length).toBeLessThan(8)
      expect(lines.slice(0, full.length)).toEqual(full)
      expect(lines.at(-1)).toBe('K4 [skill] release')
      expect(lineSum(out.text)).toBeLessThanOrEqual(1500)
    })

    it('a small budget names as many as fit from the front: the required ones are never the ones cut', () => {
      const skills = eight()
      const out = buildDigest(input({ skills, ...later() }, { budget: 800 }))
      const shown = skillLines(out.text).map((l) => l.split(' ')[0])
      expect(shown.length).toBeGreaterThanOrEqual(4)
      expect(shown).toEqual(skills.slice(0, shown.length).map((c) => c.handle))
      if (shown.length < 8) expect(out.text).toContain(rollUpLine('skills', 8 - shown.length, 30))
      expect(lineSum(out.text)).toBeLessThanOrEqual(800)
    })

    it('everything fits: full lines only', () => {
      const skills = eight().slice(0, 2)
      const out = buildDigest(input({ skills, ...later() }, { budget: 3000 }))
      expect(skillLines(out.text).every((l) => l.includes(': '))).toBe(true)
    })

    it('more names than room: the first ones are named, the roll-up counts the rest, the share holds', () => {
      const skills = Array.from({ length: 100 }, (_, i) => named(`K${i + 1}`, `skill-number-${i + 1}`))
      for (const budget of [400, 800, 1500]) {
        const out = buildDigest(input({ skills, ...later() }, { budget }))
        const lines = section(out.text, SKILLS_HEADER)
        const shown = skillLines(out.text)
        expect(shown.length).toBeGreaterThan(1)
        expect(shown.map((l) => l.split(' ')[0])).toEqual(skills.slice(0, shown.length).map((c) => c.handle))
        expect(lines.at(-1)).toBe(rollUpLine('skills', 100 - shown.length, 30))
        const cost = lines.reduce((n, l) => n + lineCost(l), 0)
        const minimum =
          lineCost(SKILLS_HEADER) +
          lineCost(rollUpLine('skills', 999, 30)) +
          lineCost(formatDigestLine(skills[0] as DigestCandidate, 'skills'))
        expect(cost).toBeLessThanOrEqual(Math.max(Math.floor(availOf(budget) * TIER_SHARE.skills), minimum))
        expect(lineSum(out.text)).toBeLessThanOrEqual(budget)
      }
    })

    it('skillNameOnly: nothing when all fit; otherwise names first, then full lines from the front', () => {
      const skills = eight()
      const fullCost = (c: DigestCandidate) => lineCost(formatDigestLine(c, 'skills'))
      const nameCost = (c: DigestCandidate) => lineCost(formatSkillNameLine(c))
      const all = skills.reduce((n, c) => n + fullCost(c), 0)
      expect(skillNameOnly(skills, all).size).toBe(0)
      const names = skills.reduce((n, c) => n + nameCost(c), 0)
      // room for every name and exactly the first description
      const first = skills[0] as DigestCandidate
      const some = skillNameOnly(skills, names + fullCost(first) - nameCost(first))
      expect([...some]).toEqual(skills.slice(1).map((c) => c.id))
      // a candidate without a name has only its full line
      expect(skillNameOnly([skill(), skill()], 1).size).toBe(0)
    })
  })

  it('no repeats: a skill the tier listed is not listed again; a rolled-up one may surface as anchored', () => {
    const shown = skill({ handle: 'K1', title: 'a: b' })
    const out = buildDigest(
      input({ skills: [shown], 3: [{ ...shown, anchor: 'a.ts' }], 4: [shown], 5: [cand()] }),
    )
    expect(out.items.filter((h) => h === 'K1')).toHaveLength(1)
    expect(out.text).not.toContain('## Anchored')
  })

  it('tierCap: 15 % while a later tier has candidates, outside the 35 % reserve', () => {
    const has = (t: Partial<Record<TierId, boolean>>) => t
    expect(tierCap('skills', 1000, 0, has({ skills: true, 5: true }))).toBe(150)
    expect(tierCap('skills', 1000, 0, has({ skills: true }))).toBe(1000)
    expect(tierCap('skills', 1000, 0, has({ skills: true, 1: true }), 180)).toBe(180)
    // the library before it used 600 of 1000: skills are still offered their share (not cut by the reserve)
    expect(tierCap('skills', 1000, 600, has({ skills: true, 3: true }))).toBe(150)
    // skills count as a later tier for the library
    expect(tierCap(0, 1000, 0, has({ 0: true, skills: true }))).toBe(150)
  })
})

describe('Linked projects section (project-links.md section 5c)', () => {
  const link = (slug: string, over: Partial<LinkedDigestEntry> = {}): LinkedDigestEntry => ({
    slug,
    title: `${slug} service`,
    items: 214,
    writeMode: 'none',
    ...over,
  })

  it('prints the header and one line per project before the Library, with the exact wording', () => {
    const out = buildDigest(
      input(
        { 0: [cand({ space: 'library', handle: 'L1', title: 'Rules' })], 1: [cand()] },
        { linked: [link('billing', { writeMode: 'propose' }), link('design-system', { items: 1 })] },
      ),
    )
    const lines = out.text.split('\n')
    const at = lines.indexOf('## Linked projects (read-only; ids billing:m42; search with project="billing")')
    expect(at).toBe(2)
    expect(lines[at + 1]).toBe(
      '- billing · billing service · 214 items · writes become proposals a billing human accepts',
    )
    expect(lines[at + 2]).toBe('- design-system · design-system service · 1 item · read only')
    expect(lines.findIndex((l) => l.startsWith('## Library'))).toBeGreaterThan(at + 2)
  })

  it('is absent without links, and the digest is byte-identical to one without the option', () => {
    const tiers = { 1: [cand(), cand()], 5: [cand()] }
    const a = buildDigest(input(tiers))
    const b = buildDigest(input(tiers, { linked: [] }))
    expect(b.text).toBe(a.text)
    expect(a.text).not.toContain('Linked projects')
  })

  it('keeps est(text) <= budget at every budget, with five links and full tiers', () => {
    const many = Array.from({ length: 5 }, (_, i) => link(`proj-${i}`, { writeMode: 'propose' }))
    for (let budget = 200; budget <= 3000; budget += 37) {
      const tiers = {
        0: Array.from({ length: 20 }, () => cand({ space: 'library' as const })),
        1: Array.from({ length: 30 }, () => cand()),
        2: Array.from({ length: 20 }, () => cand()),
        3: Array.from({ length: 20 }, () => cand()),
        4: Array.from({ length: 15 }, () => cand()),
        5: Array.from({ length: 30 }, () => cand()),
      }
      const out = buildDigest(input(tiers, { budget, linked: many, query: 'q' }))
      expect(estimateTokens(out.text), `budget ${budget}`).toBeLessThanOrEqual(budget)
      expect(lineSum(out.text), `budget ${budget}`).toBeLessThanOrEqual(budget)
    }
  })

  it('never prints a foreign line without the Linked projects section, at any budget', () => {
    const foreign = cand({ handle: 'billing:m1', title: 'Invoice rounding is half up', foreign: true })
    const own = cand({ handle: 'm2', title: 'Own fact' })
    for (let budget = 200; budget <= 400; budget += 10) {
      const out = buildDigest(
        input({ 4: [foreign, own] }, { budget, query: 'invoice', linked: [link('billing')] }),
      )
      if (!out.text.includes('## Linked projects'))
        expect(out.text, `budget ${budget}`).not.toContain('billing:m1')
      else expect(out.text).toContain('billing:m1')
    }
    // the section is dropped at the smallest budget while an own line still prints
    const small = buildDigest(
      input({ 4: [foreign, own] }, { budget: 200, query: 'invoice', linked: [link('billing')] }),
    )
    expect(small.text).not.toContain('billing:m1')
  })

  it('takes about 8 % of the room: more lines than that become one roll-up line', () => {
    const many = Array.from({ length: 5 }, (_, i) => link(`proj-${i}`, { writeMode: 'propose' }))
    const lines = linkedSection(many, 1000)
    expect(lines.at(-1)).toMatch(/^\+\d+ more linked projects/)
    expect(lines.length).toBeLessThan(1 + many.length + 1)
    expect(estimateTokens(`${lines.join('\n')}\n`)).toBeLessThanOrEqual(1000 * 0.08 + 40)
    // a budget too small for the header and a line drops the section instead of starving the tiers
    expect(linkedSection(many, 40)).toEqual([])
  })

  it('does not shrink tiers 0 to 2 below their shares: the section is paid from the reserve', () => {
    const tiers = { 1: Array.from({ length: 40 }, () => cand()), 5: Array.from({ length: 40 }, () => cand()) }
    const plain = buildDigest(input(tiers, { budget: 2000 }))
    const withLinks = buildDigest(input(tiers, { budget: 2000, linked: [link('billing')] }))
    const pinned = (t: string) => t.split('\n').filter((l) => /^m\d+ \[fact\]/.test(l)).length
    expect(withLinks.items.length).toBeGreaterThan(0)
    expect(pinned(withLinks.text)).toBeGreaterThanOrEqual(pinned(plain.text) - 4)
  })
})
