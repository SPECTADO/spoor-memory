import { describe, expect, it } from 'vitest'
import { liveEventSchema } from './api/live.js'
import {
  isSpoorSkill,
  isSpoorTool,
  LIVE_BACKGROUND_TASKS_MAX,
  LIVE_BODY_MAX,
  LIVE_EVENTS_MAX,
  LIVE_LIMITS,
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
    expect(isSpoorTool('mcp__plugin_x_spoor__spoor_get')).toBe(true)
    expect(isSpoorTool('mcp__plugin_x_other__spoor_get')).toBe(false)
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
    expect(liveEventSchema.safeParse({ ...base, v: 3 }).success).toBe(false)
    expect(liveEventSchema.safeParse({ ...base, event: 'boom' }).success).toBe(false)
    expect(liveEventSchema.safeParse({ ...base, session_id: 'a/b' }).success).toBe(false)
    expect(liveEventSchema.safeParse({ ...base, prompt: 'x'.repeat(161) }).success).toBe(false)
    expect(liveEventSchema.safeParse({ ...base, model: 'x'.repeat(81) }).success).toBe(false)
    const six = Array.from({ length: 6 }, (_, i) => ({ name: `s${i}`, by: 'user' }))
    expect(liveEventSchema.safeParse({ ...base, skills: six }).success).toBe(false)
  })
})

describe('liveEventSchema v2', () => {
  const base = { v: 2, session_id: 's1', event: 'tool_end', ts: 1, client: 'claude-code', detail: true }
  const ok = (e: unknown) => liveEventSchema.safeParse(e).success

  it('keeps the history ring at 2000 events', () => {
    expect(LIVE_EVENTS_MAX).toBe(2000)
  })

  it('v:1 stays as it was: no new events, no new fields', () => {
    const v1 = { ...base, v: 1, event: 'tool' }
    expect(ok(v1)).toBe(true)
    expect(ok({ ...v1, event: 'tool_end' })).toBe(false)
    expect(ok({ ...v1, event: 'agent_start' })).toBe(false)
    for (const extra of [
      { tool_use_id: 'toolu_1' },
      { prompt_id: 'p1' },
      { duration_ms: 5 },
      { outcome: 'ok' },
      { spoor: { op: 'search', outcome: 'ok' } },
      { background_tasks: [] },
      { spawned_agent_id: 'a1' },
      { agent: { id: 'a1', model: 'sonnet' } },
    ])
      expect(ok({ ...v1, ...extra }), JSON.stringify(extra)).toBe(false)
  })

  it('v:2 takes every v:1 field and event, and the two new events', () => {
    for (const event of [
      'session_start',
      'prompt',
      'tool',
      'turn_end',
      'waiting',
      'agent_stop',
      'session_end',
      'agent_start',
      'tool_end',
    ])
      expect(ok({ ...base, event }), event).toBe(true)
    expect(ok({ ...base, event: 'boom' })).toBe(false)
    expect(
      ok({
        ...base,
        event: 'tool',
        model: 'claude-haiku-5-5',
        effort: 'high',
        title: 't',
        prompt: 'fix it',
        agent: { id: 'a1', type: 'general-purpose' },
        tool: { name: 'Bash', target: 'ls' },
        skills: [{ name: 'spoor:K5', by: 'model' }],
        continued: true,
      }),
    ).toBe(true)
  })

  it('v:2 new optional fields', () => {
    const full = {
      ...base,
      tool_use_id: 'toolu_01ABC',
      prompt_id: 'prompt-1',
      agent: { id: 'a1', type: 'workflow-subagent', model: 'claude-sonnet-5-5', model_source: 'resolved' },
      spawned_agent_id: 'a2',
      tool: { name: 'Agent' },
      duration_ms: 1234,
      outcome: 'interrupted',
      spoor: { op: 'search', outcome: 'error', duration_ms: 80, size: 900 },
      background_tasks: [
        { type: 'workflow', status: 'running', name: 'review' },
        { type: 'subagent', status: 'running', name: 'general-purpose' },
        { type: 'shell', status: 'running' },
      ],
    }
    expect(ok(full)).toBe(true)
    // a background launch says so (and carries no duration)
    expect(ok({ ...base, event: 'tool_end', background: true })).toBe(true)
    expect(ok({ ...base, event: 'tool_end', background: false })).toBe(false)
    for (const source of ['requested', 'resolved', 'transcript', 'inherited'])
      expect(ok({ ...base, agent: { id: 'a1', model: 'sonnet', model_source: source } }), source).toBe(true)
    expect(ok({ ...base, agent: { id: 'a1', model_source: 'guess' } })).toBe(false)
  })

  it('v:2 refuses unknown fields, also nested, and anything that would carry content', () => {
    for (const extra of [
      { extra: 1 },
      { spoor: { op: 'search', outcome: 'ok', hits: 3 } },
      { spoor: { op: 'get', outcome: 'ok', handles: ['m1'] } },
      { spoor: { op: 'search', outcome: 'ok', query: 'secret' } },
      { agent: { id: 'a1', parent: 'a0' } },
      { agent: { id: 'a1', description: 'do it' } },
      { background_tasks: [{ type: 'shell', status: 'running', command: 'rm -rf /' }] },
      { background_tasks: [{ type: 'shell', status: 'running', description: 'x' }] },
      { tool_response: {} },
      { prompt_text: 'x' },
    ])
      expect(ok({ ...base, ...extra }), JSON.stringify(extra)).toBe(false)
  })

  it('v:2 refuses bad values and oversize fields', () => {
    const L = LIVE_LIMITS
    const bad: Record<string, unknown>[] = [
      { tool_use_id: 'x'.repeat(L.tool_use_id + 1) },
      { tool_use_id: '' },
      { prompt_id: 'x'.repeat(L.prompt_id + 1) },
      { spawned_agent_id: 'x'.repeat(L.agent + 1) },
      { agent: { id: 'a1', model: 'x'.repeat(L.model + 1) } },
      { duration_ms: -1 },
      { duration_ms: 1.5 },
      { duration_ms: 86_400_001 },
      { outcome: 'maybe' },
      { spoor: { op: 'Search', outcome: 'ok' } },
      { spoor: { op: 'x'.repeat(33), outcome: 'ok' } },
      { spoor: { op: 'search' } },
      { spoor: { op: 'search', outcome: 'ok', size: -1 } },
      { spoor: { op: 'search', outcome: 'ok', size: 10_000_001 } },
      {
        background_tasks: Array.from({ length: LIVE_BACKGROUND_TASKS_MAX + 1 }, () => ({
          type: 'shell',
          status: 'running',
        })),
      },
      { background_tasks: [{ type: 'x'.repeat(L.task_type + 1), status: 'running' }] },
      { background_tasks: [{ type: 'shell', status: 'x'.repeat(L.task_status + 1) }] },
      { background_tasks: [{ type: 'workflow', status: 'running', name: 'x'.repeat(L.agent + 1) }] },
      { prompt: 'x'.repeat(L.prompt + 1) },
    ]
    for (const b of bad) expect(ok({ ...base, ...b }), JSON.stringify(b)).toBe(false)
  })

  it('a v:2 event with every field at its limit still fits the body limit', () => {
    const L = LIVE_LIMITS
    const full = {
      v: 2,
      session_id: 's'.repeat(128),
      event: 'session_start',
      ts: 1_800_000_000_000,
      client: 'c'.repeat(40),
      detail: true,
      model: 'm'.repeat(L.model),
      effort: 'e'.repeat(L.effort),
      title: 't'.repeat(L.title),
      agent: {
        id: 'a'.repeat(L.agent),
        type: 'a'.repeat(L.agent),
        model: 'm'.repeat(L.model),
        model_source: 'transcript',
      },
      prompt: 'p'.repeat(L.prompt),
      tool: { name: 'n'.repeat(L.tool_name), target: 't'.repeat(L.target) },
      skills: Array.from({ length: 5 }, () => ({ name: 's'.repeat(L.skill), by: 'model' })),
      continued: true,
      tool_use_id: 'u'.repeat(L.tool_use_id),
      prompt_id: 'p'.repeat(L.prompt_id),
      spawned_agent_id: 'a'.repeat(L.agent),
      duration_ms: 86_400_000,
      outcome: 'interrupted',
      spoor: { op: 'o'.repeat(32), outcome: 'error', duration_ms: 86_400_000, size: 10_000_000 },
      background_tasks: Array.from({ length: LIVE_BACKGROUND_TASKS_MAX }, () => ({
        type: 't'.repeat(L.task_type),
        status: 's'.repeat(L.task_status),
        name: 'n'.repeat(L.agent),
      })),
    }
    expect(ok(full)).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(full))).toBeLessThanOrEqual(LIVE_BODY_MAX)
  })
})
