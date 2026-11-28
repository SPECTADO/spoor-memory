import { describe, expect, it } from 'vitest'
import { liveEventSchema } from './api/live.js'
import {
  isSpoorSkill,
  isSpoorTool,
  LIVE_QUIET_S,
  LIVE_SESSION_ID_RE,
  LIVE_TIMEOUT_S,
  liveFinishedKept,
  liveStatus,
  SKILL_HANDLE_RE,
  spoorSkillName,
  typedCommandName,
} from './live.js'

describe('live name rules', () => {
  it('a Spoor tool is a tool of the `spoor` MCP server', () => {
    expect(isSpoorTool('mcp__spoor__spoor_search')).toBe(true)
    expect(isSpoorTool('mcp__spoorx__search')).toBe(false)
    expect(isSpoorTool('mcp__plugin_x_spoor__spoor_get')).toBe(false)
    expect(isSpoorTool('Bash')).toBe(false)
  })

  it('a Spoor skill is delivered by the spoor server or read as a K handle', () => {
    for (const name of ['spoor:code-review', 'mcp__spoor__code-review', spoorSkillName('K5'), 'spoor:S:K2'])
      expect(isSpoorSkill(name), name).toBe(true)
    for (const name of ['code-review', 'docs:pdf', 'my-plugin:spoor', 'claude_ai_spoor:x', 'xspoor:a'])
      expect(isSpoorSkill(name), name).toBe(false)
  })

  it('skill handles: K<n>, also shared', () => {
    for (const h of ['K1', 'K120', 'S:K3']) expect(SKILL_HANDLE_RE.test(h), h).toBe(true)
    for (const h of ['m1', 'L2', 'ADR-0001', 'K', 'k5', 'S:m2', 'K5x'])
      expect(SKILL_HANDLE_RE.test(h), h).toBe(false)
  })

  it('a typed command gives its name, never its arguments; MCP prompts are not skills', () => {
    expect(typedCommandName('/deploy staging --token abc')).toBe('deploy')
    expect(typedCommandName('/my-plugin:example-skill do it')).toBe('my-plugin:example-skill')
    expect(typedCommandName('/spoor:code-review')).toBe('spoor:code-review')
    expect(typedCommandName('/mcp__github__review 12')).toBeNull()
    expect(typedCommandName('please /deploy')).toBeNull()
    expect(typedCommandName('/ nothing')).toBeNull()
  })

  it('a prompt that starts with a file path is not a typed command', () => {
    for (const prompt of [
      '/Users/ann/app/src/index.ts crashes on start',
      '/tmp/shot.png what is wrong here?',
      '/var/log/app.log',
      '/deploy/now',
      '/deploy.sh fails',
    ])
      expect(typedCommandName(prompt), prompt).toBeNull()
    expect(typedCommandName('/deploy')).toBe('deploy')
    expect(typedCommandName('/deploy\nstaging')).toBe('deploy')
  })

  it('session ids: uuids and other short safe names', () => {
    expect(LIVE_SESSION_ID_RE.test('81f3ba7b-0d58-4524-8c7d-ecb3f07aa622')).toBe(true)
    expect(LIVE_SESSION_ID_RE.test('a.b:c_d-1')).toBe(true)
    expect(LIVE_SESSION_ID_RE.test('')).toBe(false)
    expect(LIVE_SESSION_ID_RE.test('a b')).toBe(false)
    expect(LIVE_SESSION_ID_RE.test('x'.repeat(129))).toBe(false)
  })
})

describe('liveStatus', () => {
  const now = 10_000_000_000
  const s = (over: Partial<Parameters<typeof liveStatus>[0]> = {}) => ({
    endedAt: null,
    lastSeenAt: now - 1000,
    state: 'idle' as const,
    agentsAt: [],
    ...over,
  })

  it('ended wins, then lost after the timeout', () => {
    expect(liveStatus(s({ endedAt: now - 5, state: 'working' }), now)).toBe('ended')
    expect(liveStatus(s({ lastSeenAt: now - LIVE_TIMEOUT_S * 1000, state: 'working' }), now)).toBe('lost')
    expect(liveStatus(s({ lastSeenAt: now - LIVE_TIMEOUT_S * 1000 + 1 }), now)).toBe('idle')
  })

  it('working while the main session works or a fresh subagent runs; quiet after the quiet window', () => {
    expect(liveStatus(s({ state: 'working' }), now)).toBe('working')
    expect(liveStatus(s({ agentsAt: [now - 2000] }), now)).toBe('working')
    expect(liveStatus(s({ state: 'working', lastSeenAt: now - LIVE_QUIET_S * 1000 - 1 }), now)).toBe('quiet')
    // an old subagent entry is ignored: the session waits for input
    expect(liveStatus(s({ agentsAt: [now - LIVE_QUIET_S * 1000 - 1] }), now)).toBe('idle')
    expect(liveStatus(s(), now)).toBe('idle')
  })

  it('finished sessions shown: up to five in all, and always one', () => {
    expect([0, 1, 4, 5, 9].map(liveFinishedKept)).toEqual([5, 4, 1, 1, 1])
  })
})

describe('liveEventSchema', () => {
  const base = { v: 1, session_id: 's1', event: 'tool', ts: 1, client: 'claude-code', detail: true }

  it('accepts a full event and rejects unknown keys and long fields', () => {
    const full = {
      ...base,
      model: 'claude-haiku-5-5',
      effort: 'medium',
      title: 'Fix the login bug',
      agent: { id: 'a83584e0b6be9177c', type: 'general-purpose' },
      tool: { name: 'Bash', target: 'Run the tests' },
      skills: [{ name: 'spoor:K5', by: 'model' }],
    }
    expect(liveEventSchema.safeParse(full).success).toBe(true)
    expect(liveEventSchema.safeParse({ ...base, extra: 1 }).success).toBe(false)
    expect(liveEventSchema.safeParse({ ...base, tool: { name: 'Bash', input: {} } }).success).toBe(false)
    expect(liveEventSchema.safeParse({ ...base, v: 2 }).success).toBe(false)
    expect(liveEventSchema.safeParse({ ...base, event: 'boom' }).success).toBe(false)
    expect(liveEventSchema.safeParse({ ...base, session_id: 'a/b' }).success).toBe(false)
    expect(liveEventSchema.safeParse({ ...base, prompt: 'x'.repeat(161) }).success).toBe(false)
    expect(liveEventSchema.safeParse({ ...base, model: 'x'.repeat(81) }).success).toBe(false)
    const six = Array.from({ length: 6 }, (_, i) => ({ name: `s${i}`, by: 'user' }))
    expect(liveEventSchema.safeParse({ ...base, skills: six }).success).toBe(false)
  })
})
