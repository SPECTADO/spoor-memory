/**
 * The 0.11 live reporter (cmd/live.ts, wire `v:2`) against the captured hook inputs of Claude Code 2.1.336
 * (`liveHookInputs`): the event of each hook, the version gating in both directions, the fallback after a 400 and the
 * privacy cuts.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { liveEventSchema, SERVER_VERSION_HEADER, settingsJsonBlock } from '@spoor/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  backgroundTasks,
  LIVE_SERVER_VERSION_TTL_MS,
  resultSize,
  serverTakesV2,
  spoorOp,
  toV1,
} from './cmd/live.js'
import { VERSION } from './ctx.js'
import { type FakeServer, fakeServer, localEnv, makeRepo, run, writeFile } from './testing/harness.js'
import {
  HOOK_AGENT,
  HOOK_AGENT_BACKGROUND,
  HOOK_AGENT_NESTED,
  HOOK_SESSION,
  liveHookInputs,
  subagentMeta,
  subagentTranscriptLines,
} from './testing/hook-inputs.js'

let srv: FakeServer
beforeEach(async () => {
  srv = await fakeServer()
})
afterEach(async () => {
  await srv.close()
})

const LIVE = 'POST /p/acme/api/live'
const NOW = Date.parse('2026-12-04T10:00:00Z')
type Body = Record<string, unknown>
const sent = () => srv.requests.filter((q) => `${q.method} ${q.path}` === LIVE).map((q) => q.body as Body)
const hook = (
  name: string,
  repo: string,
  input: Record<string, unknown>,
  o: Partial<Parameters<typeof run>[1]> = {},
) => run(['hook', name], { now: () => NOW, ...o, cwd: repo, stdin: JSON.stringify(input) })
const report = (repo: string, input: Record<string, unknown>, o: Partial<Parameters<typeof run>[1]> = {}) =>
  hook('report', repo, input, o)
const versionFile = (repo: string) => join(repo, '.spoor/session/server-version.json')
const markerFile = (repo: string, session = HOOK_SESSION) => join(repo, `.spoor/session/live-v1-${session}`)
const pauseFile = (repo: string) => join(repo, '.spoor/live-pause-until')

/** The `.claude/settings.json` `spoor init` of 0.11 writes (the timeline hooks included). */
const settings011 = () =>
  JSON.stringify(settingsJsonBlock({ server: 'https://spoor.example.com', slug: 'acme', version: '0.11.0' }))

/**
 * A checkout whose reporter has seen a server of `version` (as the SessionStart hook leaves it), set up by `spoor init`
 * of 0.11 unless `settings` names another `.claude/settings.json`.
 */
async function repoOf(version: string | null = '0.11.0', settings = settings011()) {
  const repo = makeRepo({
    local: localEnv(srv.url),
    agents: true,
    files: { '.claude/settings.json': settings },
  })
  srv.on(LIVE, { status: 204 })
  srv.on('GET /p/acme/api/context', {
    text: 'Spoor digest acme\n',
    headers: version ? { [SERVER_VERSION_HEADER]: version } : {},
  })
  const inputs = liveHookInputs(repo)
  await hook('session-start', repo, inputs.sessionStart)
  srv.requests.length = 0
  return { repo, inputs }
}

describe('wire version gating', () => {
  it('a server version is read as 0.11 or later; unknown is v:1', () => {
    for (const v of ['0.11.0', '0.11.3', '0.12.0', '1.0.0', '0.11.0-rc.1', '0.0.0'])
      expect(serverTakesV2(v), v).toBe(true)
    for (const v of ['0.10.1', '0.9.0', '', 'latest', 'v0.11.0', '0.10.99'])
      expect(serverTakesV2(v), v).toBe(false)
  })

  it('SessionStart caches the server version; a 0.11 server gets v:2, an older one and an unknown one v:1', async () => {
    for (const [version, v] of [
      ['0.11.0', 2],
      ['0.10.1', 1],
      [null, 1],
    ] as const) {
      srv.requests.length = 0
      const { repo, inputs } = await repoOf(version)
      expect(existsSync(versionFile(repo)), String(version)).toBe(version !== null)
      await report(repo, inputs.preToolUseBash)
      expect(sent().map((b) => b.v)).toEqual([v])
    }
  })

  it('a 0.11 server under the hook block of an older spoor init is v:1: the page asks for spoor init', async () => {
    // the 0.10 block: the reporter on PreToolUse and SubagentStop, no SubagentStart, no PostToolUse reporter group
    const block = settingsJsonBlock({ server: 'https://spoor.example.com', slug: 'acme', version: '0.10.1' })
    const { SubagentStart: _s, PostToolUseFailure: _f, ...hooks } = block.hooks
    const old = { ...block, hooks: { ...hooks, PostToolUse: [hooks.PostToolUse[0]] } }
    for (const [settings, v] of [
      [JSON.stringify(old), 1],
      ['{ not json', 1],
      [settings011(), 2],
    ] as const) {
      srv.requests.length = 0
      const { repo, inputs } = await repoOf('0.11.0', settings)
      await report(repo, inputs.preToolUseAgent)
      await report(repo, inputs.userPromptSubmit)
      expect(
        sent().map((b) => b.v),
        settings,
      ).toEqual([v, v])
      if (v === 1) {
        expect(sent()[0]).not.toHaveProperty('tool_use_id')
        expect(sent()[1]).not.toHaveProperty('prompt_id')
      }
    }
  })

  it('the session whose SessionStart hook ran spoor init itself stays v:1 (its hooks were read before); the next is v:2', async () => {
    const block = settingsJsonBlock({ server: 'https://spoor.example.com', slug: 'acme', version: '0.10.1' })
    const { SubagentStart: _s, PostToolUseFailure: _f, ...hooks } = block.hooks
    const old = { ...block, hooks: { ...hooks, PostToolUse: [hooks.PostToolUse[0]] } }
    // the CLI and the server on the same release: the hook writes the 0.11 block during this session's start
    const { repo, inputs } = await repoOf(VERSION, JSON.stringify(old))
    expect(readFileSync(join(repo, '.claude/settings.json'), 'utf8')).toContain('SubagentStart')
    expect(existsSync(markerFile(repo))).toBe(true)
    await report(repo, inputs.preToolUseBash)
    expect(sent().map((b) => b.v)).toEqual([1])
    const next = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    await hook('session-start', repo, { ...inputs.sessionStart, session_id: next })
    srv.requests.length = 0
    await report(repo, { ...inputs.preToolUseBash, session_id: next })
    expect(sent().map((b) => b.v)).toEqual([2])
  })

  it('no cached version at all (a resumed session on a fresh checkout, no SessionStart yet) is v:1', async () => {
    const repo = makeRepo({ local: localEnv(srv.url) })
    srv.on(LIVE, { status: 204 })
    const inputs = liveHookInputs(repo)
    await report(repo, inputs.preToolUseBash)
    // the events that exist only in v:2 are not sent at all
    await report(repo, inputs.subagentStartBackground)
    await report(repo, inputs.postToolUseAgent)
    expect(sent().map((b) => [b.v, b.event])).toEqual([[1, 'tool']])
    expect(sent()[0]).not.toHaveProperty('prompt_id')
  })

  it('the cached version expires; a later SessionStart renews it, and an old server removes it', async () => {
    const { repo, inputs } = await repoOf()
    await report(repo, inputs.preToolUseBash, { now: () => NOW + LIVE_SERVER_VERSION_TTL_MS - 1000 })
    await report(repo, inputs.preToolUseBash, { now: () => NOW + LIVE_SERVER_VERSION_TTL_MS + 1000 })
    expect(sent().map((b) => b.v)).toEqual([2, 1])
    // the server was downgraded: the next SessionStart says no header, and the cache goes
    srv.on('GET /p/acme/api/context', { text: 'Spoor digest acme\n' })
    await hook('session-start', repo, inputs.sessionStart)
    expect(existsSync(versionFile(repo))).toBe(false)
  })

  it('the Stop of a 0.11 server is v:2, of an older one v:1', async () => {
    const { repo, inputs } = await repoOf()
    await hook('stop', repo, inputs.stop)
    expect(sent()[0]).toMatchObject({ v: 2, event: 'turn_end', prompt_id: expect.any(String) })
    expect(sent()[0]?.background_tasks).toEqual([])
    const old = await repoOf('0.10.1')
    await hook('stop', old.repo, old.inputs.stop)
    expect(sent().at(-1)).toMatchObject({ v: 1, event: 'turn_end' })
    expect(sent().at(-1)).not.toHaveProperty('background_tasks')
  })
})

describe('the 400 fallback', () => {
  it('a 400 to a v:2 event sends it again as v:1, marks the session and does not pause', async () => {
    const { repo, inputs } = await repoOf()
    srv.on(LIVE, (req) =>
      (req.body as Body).v === 2 ? { status: 400, body: { error: 'invalid_input' } } : { status: 204 },
    )
    await report(repo, inputs.preToolUseBash)
    expect(sent().map((b) => b.v)).toEqual([2, 1])
    expect(sent()[1]).toEqual({
      v: 1,
      session_id: HOOK_SESSION,
      event: 'tool',
      ts: NOW,
      client: 'claude-code',
      detail: true,
      effort: 'medium',
      tool: { name: 'Bash', target: 'Echo hi' },
    })
    expect(existsSync(markerFile(repo))).toBe(true)
    expect(existsSync(pauseFile(repo))).toBe(false)
    // the rest of the session: v:1 at once, no v:2 attempt; v:2-only events are not sent
    srv.requests.length = 0
    await report(repo, inputs.preToolUseBash)
    await report(repo, inputs.subagentStartBackground)
    await report(repo, inputs.postToolUseAgent)
    expect(sent().map((b) => [b.v, b.event])).toEqual([[1, 'tool']])
    // another session of the checkout is untouched (the cached version was dropped, so it asks the next SessionStart)
    expect(existsSync(versionFile(repo))).toBe(true)
  })

  it('a v:2-only event refused with 400 is not retried; the session still falls back', async () => {
    const { repo, inputs } = await repoOf()
    srv.on(LIVE, { status: 400, body: { error: 'invalid_input' } })
    await report(repo, inputs.subagentStartBackground)
    expect(sent()).toHaveLength(1)
    expect(existsSync(markerFile(repo))).toBe(true)
    expect(existsSync(pauseFile(repo))).toBe(false)
  })

  it('other errors still pause as before and leave the version alone', async () => {
    const { repo, inputs } = await repoOf()
    srv.on(LIVE, { status: 429, body: { error: 'rate_limited' } })
    await report(repo, inputs.preToolUseBash)
    expect(existsSync(pauseFile(repo))).toBe(true)
    expect(existsSync(markerFile(repo))).toBe(false)
    expect(existsSync(versionFile(repo))).toBe(true)
  })

  it('a new SessionStart (it asks the server) of the same session tries v:2 again', async () => {
    const { repo, inputs } = await repoOf()
    srv.on(LIVE, { status: 400, body: { error: 'invalid_input' } })
    await report(repo, inputs.preToolUseBash)
    expect(existsSync(markerFile(repo))).toBe(true)
    srv.on(LIVE, { status: 204 })
    await hook('session-start', repo, inputs.sessionStart)
    expect(existsSync(markerFile(repo))).toBe(false)
    srv.requests.length = 0
    await report(repo, inputs.preToolUseBash)
    expect(sent().map((b) => b.v)).toEqual([2])
  })

  it('toV1 drops every v:2 field, and has no form for agent_start and tool_end', () => {
    const full = {
      v: 2 as const,
      session_id: 's',
      event: 'tool' as const,
      ts: 1,
      client: 'c',
      detail: true,
      tool: { name: 'Agent' },
      tool_use_id: 'toolu_1',
      prompt_id: 'p',
      agent: { id: 'a', type: 't', model: 'm', model_source: 'meta' as const, parent_id: 'p0' },
      requested_model: 'sonnet',
      duration_ms: 3,
      outcome: 'ok' as const,
      background_tasks: [],
    }
    const old = toV1(full)
    expect(old).toEqual({
      v: 1,
      session_id: 's',
      event: 'tool',
      ts: 1,
      client: 'c',
      detail: true,
      tool: { name: 'Agent' },
      agent: { id: 'a', type: 't' },
    })
    expect(liveEventSchema.safeParse(old).success).toBe(true)
    expect(toV1({ ...full, event: 'tool_end' })).toBeUndefined()
    expect(toV1({ ...full, event: 'agent_start' })).toBeUndefined()
  })
})

const PROMPT = '00000000-0000-4000-8000-000000000001'
const base = { session_id: HOOK_SESSION, ts: NOW, client: 'claude-code', detail: true, v: 2 }

describe('v:2 events of the captured hook inputs', () => {
  it('UserPromptSubmit and PreToolUse carry the ids of the turn and of the call', async () => {
    const { repo, inputs } = await repoOf()
    await report(repo, inputs.userPromptSubmit)
    await report(repo, inputs.preToolUseAgentModel)
    await report(repo, inputs.preToolUseAgentNoModel, { env: { CLAUDE_EFFORT: 'high' } })
    const [p, withModel, noModel] = sent()
    expect(p).toMatchObject({ ...base, event: 'prompt', prompt_id: PROMPT })
    // the requested alias of the call has its own field (the wire's `agent` names the emitter); the sub-agent's
    // type is the target
    expect(withModel).toEqual({
      ...base,
      event: 'tool',
      effort: 'medium',
      prompt_id: PROMPT,
      tool_use_id: 'toolu_01AgentModel0000000000',
      requested_model: 'sonnet',
      tool: { name: 'Agent' },
    })
    expect(noModel).toEqual({
      ...base,
      event: 'tool',
      effort: 'high',
      prompt_id: PROMPT,
      tool_use_id: 'toolu_01AgentNoModel0000000000',
      tool: { name: 'Agent', target: 'general-purpose' },
    })
    for (const b of sent()) expect(liveEventSchema.safeParse(b).success).toBe(true)
  })

  it('PreToolUse of an Agent call made inside a sub-agent names the calling agent', async () => {
    const { repo, inputs } = await repoOf()
    await report(repo, inputs.preToolUseAgentNested)
    expect(sent()[0]).toMatchObject({
      event: 'tool',
      agent: { id: HOOK_AGENT, type: 'general-purpose' },
      tool_use_id: 'toolu_01AgentNested000000000',
      tool: { name: 'Agent', target: 'general-purpose' },
    })
  })

  it('SubagentStart is agent_start with the agent and the turn; v:1 sends nothing', async () => {
    const { repo, inputs } = await repoOf()
    await report(repo, inputs.subagentStartBackground)
    await report(repo, inputs.subagentStartWorkflow)
    expect(sent()).toEqual([
      {
        ...base,
        event: 'agent_start',
        prompt_id: PROMPT,
        agent: { id: HOOK_AGENT_BACKGROUND, type: 'general-purpose' },
      },
      {
        ...base,
        event: 'agent_start',
        prompt_id: PROMPT,
        agent: { id: 'a2c3d4e5f6a7b8c90', type: 'workflow-subagent' },
      },
    ])
    // no meta file yet (it may not exist when the sub-agent starts): no model, no parent, no spawn id
    expect(JSON.stringify(sent())).not.toMatch(/model|parent|tool_use_id/)
  })

  describe('SubagentStart reads the meta file of the sub-agent', () => {
    const start = async (
      setup: (repo: string) => void,
      input: 'subagentStartBackground' | 'subagentStartNested' = 'subagentStartBackground',
    ) => {
      const { repo, inputs } = await repoOf()
      setup(repo)
      await report(repo, inputs[input])
      return sent()[0] as Body
    }

    it('present: the model (source meta), the spawn call id and the parent id; nothing else of the file', async () => {
      const b = await start((repo) =>
        writeFile(
          repo,
          'transcript/subagents/agent-a0b1c2d3e4f5a6b70.meta.json',
          JSON.stringify({ ...subagentMeta.background, prompt: 'SECRET PROMPT', parentAgentId: HOOK_AGENT }),
        ),
      )
      expect(b).toMatchObject({
        event: 'agent_start',
        tool_use_id: 'toolu_01AgentBackground00000',
        agent: {
          id: HOOK_AGENT_BACKGROUND,
          type: 'general-purpose',
          model: 'claude-haiku-5-5',
          model_source: 'meta',
          parent_id: HOOK_AGENT,
        },
      })
      expect(liveEventSchema.safeParse(b).success).toBe(true)
      // privacy: only model, ids; never the description, the prompt or the depth
      expect(JSON.stringify(b)).not.toMatch(/Background task|SECRET|spawnDepth|requestShape|description/)
    })

    it('a main-agent spawn has no parent id; a nested agent names its parent', async () => {
      const main = await start((repo) =>
        writeFile(
          repo,
          'transcript/subagents/agent-a0b1c2d3e4f5a6b70.meta.json',
          JSON.stringify(subagentMeta.background),
        ),
      )
      expect((main.agent as Body).parent_id).toBeUndefined()
      srv.requests.length = 0
      const nested = await start(
        (repo) =>
          writeFile(
            repo,
            'transcript/subagents/agent-a1b2c3d4e5f6a7b80.meta.json',
            JSON.stringify(subagentMeta.nested),
          ),
        'subagentStartNested',
      )
      expect(nested).toMatchObject({
        agent: { id: HOOK_AGENT_NESTED, parent_id: HOOK_AGENT, model_source: 'meta' },
      })
    })

    it('absent, malformed, empty, oversized or unusable: the plain start', async () => {
      const plain = {
        ...base,
        event: 'agent_start',
        prompt_id: PROMPT,
        agent: { id: HOOK_AGENT_BACKGROUND, type: 'general-purpose' },
      }
      for (const content of [
        null,
        '{"model":',
        '',
        '[1,2]',
        '{"model":7,"toolUseId":{}}',
        `{"model":"x","pad":"${'a'.repeat(40_000)}"}`,
      ]) {
        srv.requests.length = 0
        const b = await start((repo) => {
          if (content !== null)
            writeFile(repo, 'transcript/subagents/agent-a0b1c2d3e4f5a6b70.meta.json', content)
        })
        expect(b).toEqual(plain)
      }
    })

    it('a transcript path that is not a session transcript reads nothing', async () => {
      const { repo, inputs } = await repoOf()
      writeFile(
        repo,
        'transcript/subagents/agent-a0b1c2d3e4f5a6b70.meta.json',
        JSON.stringify(subagentMeta.background),
      )
      await report(repo, { ...inputs.subagentStartBackground, transcript_path: `${repo}/transcript` })
      await report(repo, {
        ...inputs.subagentStartBackground,
        agent_id: '../../x',
        transcript_path: `${repo}/transcript.jsonl`,
      })
      expect(JSON.stringify(sent())).not.toMatch(/model/)
    })

    it('a v:1 server gets nothing for SubagentStart', async () => {
      const { repo, inputs } = await repoOf('0.10.1')
      writeFile(
        repo,
        'transcript/subagents/agent-a0b1c2d3e4f5a6b70.meta.json',
        JSON.stringify(subagentMeta.background),
      )
      await report(repo, inputs.subagentStartBackground)
      expect(sent()).toEqual([])
    })
  })

  it('PostToolUse of a foreground Agent call: duration, the spawned agent and its resolved model', async () => {
    const { repo, inputs } = await repoOf()
    await report(repo, inputs.postToolUseAgent)
    expect(sent()).toEqual([
      {
        ...base,
        event: 'tool_end',
        effort: 'medium',
        prompt_id: PROMPT,
        tool_use_id: 'toolu_01AgentModel0000000000',
        tool: { name: 'Agent' },
        outcome: 'ok',
        duration_ms: 1435,
        spawned_agent_id: HOOK_AGENT,
        agent: {
          id: HOOK_AGENT,
          type: 'general-purpose',
          model: 'claude-sonnet-5-5',
          model_source: 'resolved',
        },
      },
    ])
  })

  it('an Agent call that named no model: the resolved model is still the best source; no model at all stays absent', async () => {
    const { repo, inputs } = await repoOf()
    await report(repo, inputs.postToolUseAgentNoModel)
    expect(sent()[0]).toMatchObject({
      duration_ms: 5032,
      tool: { name: 'Agent', target: 'general-purpose' },
      agent: { id: HOOK_AGENT, model: 'claude-haiku-5-5', model_source: 'resolved' },
    })
    // a result without resolvedModel falls back to the requested alias
    const { tool_response: r, ...rest } = inputs.postToolUseAgent
    const { resolvedModel: _gone, ...res } = r
    await report(repo, { ...rest, tool_response: res })
    expect(sent()[1]?.agent).toEqual({
      id: HOOK_AGENT,
      type: 'general-purpose',
      model: 'sonnet',
      model_source: 'requested',
    })
    // and none at all: no model, no source
    const { model: _m, ...input } = inputs.postToolUseAgent.tool_input
    await report(repo, { ...rest, tool_input: input, tool_response: res })
    expect(sent()[2]?.agent).toEqual({ id: HOOK_AGENT, type: 'general-purpose' })
  })

  it('a background launch is marked and has no duration: the launch time is not the run time', async () => {
    const { repo, inputs } = await repoOf()
    await report(repo, inputs.postToolUseAgentBackground)
    const [b] = sent()
    expect(b).toMatchObject({
      event: 'tool_end',
      background: true,
      spawned_agent_id: HOOK_AGENT_BACKGROUND,
      agent: { id: HOOK_AGENT_BACKGROUND, model: 'claude-haiku-5-5', model_source: 'resolved' },
      outcome: 'ok',
    })
    expect(b).not.toHaveProperty('duration_ms')
    expect(liveEventSchema.safeParse(b).success).toBe(true)
    // the task description, prompt and output file of the launch never leave
    expect(JSON.stringify(b)).not.toMatch(/sleep 8|Background task|outputFile|\.output/)
  })

  it('a nested spawn: the result names the child; the call inside the parent is not sent as the child agent', async () => {
    const { repo, inputs } = await repoOf()
    const nested = {
      ...inputs.postToolUseAgent,
      agent_id: HOOK_AGENT,
      agent_type: 'general-purpose',
      tool_use_id: 'toolu_01AgentNested000000000',
      tool_response: { ...inputs.postToolUseAgent.tool_response, agentId: HOOK_AGENT_NESTED },
    }
    await report(repo, nested)
    // the caller (the parent sub-agent) is `parent_id`: the server records the end under it, not the main agent
    expect(sent()[0]).toMatchObject({
      spawned_agent_id: HOOK_AGENT_NESTED,
      agent: { id: HOOK_AGENT_NESTED, parent_id: HOOK_AGENT },
      tool_use_id: 'toolu_01AgentNested000000000',
    })
    expect(liveEventSchema.safeParse(sent()[0]).success).toBe(true)
    // a spawn of the main agent names no parent
    await report(repo, inputs.postToolUseAgent)
    expect(sent()[1]?.agent).not.toHaveProperty('parent_id')
  })

  it('PostToolUseFailure: error or interrupted, with its duration, and never the error text', async () => {
    const { repo, inputs } = await repoOf()
    const agentFail = {
      ...inputs.postToolUseFailure,
      tool_name: 'Agent',
      tool_input: inputs.preToolUseAgentNoModel.tool_input,
      tool_use_id: 'toolu_01AgentNoModel0000000000',
    }
    await report(repo, agentFail)
    await report(repo, { ...agentFail, is_interrupt: true })
    // a Bash failure is not a call the reporter knows (the hook block's matcher does not send it either)
    await report(repo, inputs.postToolUseFailure)
    expect(sent()).toHaveLength(2)
    expect(sent()[0]).toMatchObject({
      event: 'tool_end',
      outcome: 'error',
      duration_ms: 784,
      tool: { name: 'Agent', target: 'general-purpose' },
      tool_use_id: 'toolu_01AgentNoModel0000000000',
    })
    expect(sent()[1]).toMatchObject({ outcome: 'interrupted' })
    expect(sent()[0]).not.toHaveProperty('spawned_agent_id')
    expect(JSON.stringify(sent())).not.toMatch(/nonexistent|Exit code|No such file/)
  })

  it('a Spoor MCP call: operation, outcome, duration and a size estimate, nothing of its content', async () => {
    const { repo, inputs } = await repoOf()
    const call = (name: string, response: unknown, over: Record<string, unknown> = {}) => ({
      ...inputs.postToolUseMcp,
      tool_name: name,
      tool_input: { query: 'where do we keep the payroll secrets', limit: 5 },
      tool_response: response,
      mcp_server: { name: 'spoor', source: 'project' },
      ...over,
    })
    const text = `m42 Payroll key rotation ${'x'.repeat(120)}`
    await report(repo, call('mcp__spoor__spoor_search', [{ type: 'text', text }]))
    await report(repo, call('mcp__plugin_spoor_spoor__spoor_get', [{ type: 'text', text: 'y'.repeat(400) }]))
    await report(repo, {
      ...call('mcp__spoor__spoor_remember', [{ type: 'text', text: 'ok' }]),
      agent_id: HOOK_AGENT,
      agent_type: 'general-purpose',
    })
    expect(sent()).toEqual([
      {
        ...base,
        event: 'tool_end',
        effort: 'medium',
        prompt_id: PROMPT,
        tool_use_id: 'toolu_01Mcp0000000000000000',
        spoor: { op: 'search', outcome: 'ok', duration_ms: 5, size: Math.ceil(text.length / 4) },
      },
      {
        ...base,
        event: 'tool_end',
        effort: 'medium',
        prompt_id: PROMPT,
        tool_use_id: 'toolu_01Mcp0000000000000000',
        spoor: { op: 'get', outcome: 'ok', duration_ms: 5, size: 100 },
      },
      {
        ...base,
        event: 'tool_end',
        effort: 'medium',
        prompt_id: PROMPT,
        tool_use_id: 'toolu_01Mcp0000000000000000',
        agent: { id: HOOK_AGENT, type: 'general-purpose' },
        spoor: { op: 'remember', outcome: 'ok', duration_ms: 5, size: 1 },
      },
    ])
    // not the query, not the result text, not the tool's server
    expect(JSON.stringify(sent())).not.toMatch(/payroll|Payroll|secrets|m42|xxxx|mcp_server|project/)
    for (const b of sent()) expect(liveEventSchema.safeParse(b).success, JSON.stringify(b)).toBe(true)
  })

  it('a failed Spoor call has the outcome and no size; other MCP servers and tools are not reported', async () => {
    const { repo, inputs } = await repoOf()
    await report(repo, {
      ...inputs.postToolUseFailure,
      tool_name: 'mcp__spoor__spoor_search',
      tool_input: { query: 'secret query' },
      error: 'MCP error: secret query failed',
    })
    await report(repo, inputs.postToolUseMcp)
    await report(repo, inputs.postToolUseMcpInSubagent)
    await report(repo, inputs.postToolUseInSubagent)
    await report(repo, inputs.postToolUseBashBackground)
    await report(repo, inputs.postToolUseWorkflow)
    expect(sent()).toHaveLength(1)
    expect(sent()[0]?.spoor).toEqual({ op: 'search', outcome: 'error', duration_ms: 784 })
    expect(JSON.stringify(sent())).not.toContain('secret')
  })

  it('operation names and sizes', () => {
    expect(spoorOp('mcp__spoor__spoor_search')).toBe('search')
    expect(spoorOp('mcp__plugin_spoor_spoor__spoor_decide')).toBe('decide')
    expect(spoorOp('mcp__plugin_spoor-memory_spoor__spoor_get')).toBe('get')
    for (const n of [
      'mcp__cap__ping',
      'mcp__spoor__',
      'mcp__spoor__Bad-Op',
      'Agent',
      'mcp__spoorx__spoor_get',
    ])
      expect(spoorOp(n), n).toBeUndefined()
    expect(
      resultSize([
        { type: 'text', text: 'abcdefgh' },
        { type: 'text', text: 'ijkl' },
      ]),
    ).toBe(3)
    expect(resultSize('abcde')).toBe(2)
    expect(resultSize(undefined)).toBeUndefined()
    expect(resultSize({ a: 1 })).toBe(Math.ceil('{"a":1}'.length / 4))
    expect(resultSize([{ type: 'text', text: 'x'.repeat(100_000_000) }])).toBe(10_000_000)
  })

  it('SubagentStop: the model of the sub-agent transcript, and only the coarse background tasks', async () => {
    const { repo, inputs } = await repoOf()
    writeFile(
      repo,
      `subagents/agent-${HOOK_AGENT_BACKGROUND}.jsonl`,
      `${subagentTranscriptLines('claude-sonnet-5-5', HOOK_AGENT_BACKGROUND).join('\n')}\n`,
    )
    await report(repo, inputs.subagentStopBackground)
    expect(sent()[0]).toEqual({
      ...base,
      event: 'agent_stop',
      effort: 'medium',
      prompt_id: PROMPT,
      agent: {
        id: HOOK_AGENT_BACKGROUND,
        type: 'general-purpose',
        model: 'claude-sonnet-5-5',
        model_source: 'transcript',
      },
      background_tasks: [{ type: 'subagent', status: 'running', name: 'general-purpose' }],
    })
    // never the task's id, description or command, nor the agent's last message
    expect(JSON.stringify(sent())).not.toMatch(/Background task|ok\b.*last|description|command/)
  })

  it('SubagentStop without a readable transcript sends no model; a workflow agent lists its workflow by name', async () => {
    const { repo, inputs } = await repoOf()
    await report(repo, inputs.subagentStopWorkflow)
    await report(repo, { ...inputs.subagentStop, agent_transcript_path: '/nonexistent/agent.jsonl' })
    expect(sent()[0]).toMatchObject({
      event: 'agent_stop',
      agent: { id: 'a2c3d4e5f6a7b8c90', type: 'workflow-subagent' },
      background_tasks: [{ type: 'workflow', status: 'running', name: 'sleep-echo-ok' }],
    })
    expect(sent()[0]?.agent).not.toHaveProperty('model')
    expect(sent()[1]?.agent).not.toHaveProperty('model')
    expect(sent()[1]?.background_tasks).toEqual([])
    expect(JSON.stringify(sent())).not.toMatch(/sleep 10|echo wf|One agent runs/)
  })

  it('SubagentStop on a v:1 server is the old event: no ids, no model, no tasks', async () => {
    const { repo, inputs } = await repoOf('0.10.1')
    writeFile(
      repo,
      `subagents/agent-${HOOK_AGENT}.jsonl`,
      `${subagentTranscriptLines('claude-sonnet-5-5').join('\n')}\n`,
    )
    await report(repo, inputs.subagentStop)
    expect(sent()).toEqual([
      {
        v: 1,
        session_id: HOOK_SESSION,
        event: 'agent_stop',
        ts: NOW,
        client: 'claude-code',
        detail: true,
        effort: 'medium',
        agent: { id: HOOK_AGENT, type: 'general-purpose' },
      },
    ])
  })

  it('Stop lists the coarse background tasks; the Stop after a notification lists none', async () => {
    const { repo, inputs } = await repoOf()
    await hook('stop', repo, inputs.stopWithBackgroundTasks)
    await hook('stop', repo, inputs.stopAfterNotification)
    expect(sent()[0]).toMatchObject({
      v: 2,
      event: 'turn_end',
      detail: false,
      background_tasks: [
        { type: 'workflow', status: 'running', name: 'sleep-echo-ok' },
        { type: 'shell', status: 'running' },
        { type: 'subagent', status: 'running', name: 'general-purpose' },
      ],
    })
    expect(sent()[1]).toMatchObject({ v: 2, event: 'turn_end', background_tasks: [] })
    expect(JSON.stringify(sent())).not.toMatch(
      /sleep \d|echo (wf|shell|sub)|wieeulufb|bey2kmy8w|launched|description/,
    )
    for (const b of sent()) expect(liveEventSchema.safeParse(b).success).toBe(true)
  })

  it('background_tasks: at most 8, entries without a type or status dropped, long values cut', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      type: 'shell',
      status: 'running',
      command: `c${i}`,
    }))
    expect(backgroundTasks({ background_tasks: many })).toHaveLength(8)
    expect(
      backgroundTasks({
        background_tasks: [{ type: 'shell' }, 'x', null, { type: 't'.repeat(40), status: 'running' }],
      }),
    ).toEqual([{ type: 't'.repeat(24), status: 'running' }])
    expect(backgroundTasks({})).toBeUndefined()
  })

  it('UserPromptSubmit of a task notification keeps its privacy cut: no excerpt, only the turn id', async () => {
    const { repo, inputs } = await repoOf()
    await report(repo, inputs.userPromptSubmitTaskNotification)
    expect(sent()[0]).toMatchObject({
      v: 2,
      event: 'prompt',
      prompt_id: '00000000-0000-4000-8000-000000000002',
    })
    expect(sent()[0]).not.toHaveProperty('prompt')
    expect(JSON.stringify(sent())).not.toMatch(/task-notification|result|output-file/)
  })

  it('every body of every captured input fits the body limit and the v:2 schema; no input text leaks', async () => {
    const { repo, inputs } = await repoOf()
    for (const [name, input] of Object.entries(inputs)) {
      if (name === 'stop' || name === 'stopWithBackgroundTasks' || name === 'stopAfterNotification') continue
      if (name === 'sessionStart') continue
      await report(repo, input as Record<string, unknown>)
    }
    expect(sent().length).toBeGreaterThan(15)
    for (const q of srv.requests.filter((r) => `${r.method} ${r.path}` === LIVE)) {
      expect(JSON.stringify(q.body).length).toBeLessThan(2048)
      expect(liveEventSchema.safeParse(q.body).success, JSON.stringify(q.body)).toBe(true)
    }
    const all = JSON.stringify(sent())
    // descriptions, prompts of agents, tool results, last messages, error text, workflow scripts, output paths
    for (const leak of [
      'Reply ok check',
      'reply ok',
      'run Bash',
      'sub1',
      'pong',
      'hello',
      'last_assistant',
      'nonexistent',
      'Exit code',
      'phases',
      'outputFile',
      'transcript',
      'sleep 6',
      'sleep 8',
      'sleep 10',
      'stdout',
      'echo sub',
    ])
      expect(all, leak).not.toContain(leak)
  })

  it('the hook of an older install (no PostToolUse group) still works; a missing id or session is skipped', async () => {
    const { repo, inputs } = await repoOf()
    const { session_id: _s, ...noSession } = inputs.postToolUseAgent
    await report(repo, noSession)
    await report(repo, { ...inputs.postToolUseAgent, tool_name: undefined })
    await report(repo, { ...inputs.subagentStartBackground, agent_id: undefined })
    expect(sent()).toEqual([])
  })

  it('reads the file named by the cached version only; a corrupt cache is v:1', async () => {
    const { repo, inputs } = await repoOf()
    writeFile(repo, '.spoor/session/server-version.json', '{not json')
    await report(repo, inputs.preToolUseBash)
    expect(sent().map((b) => b.v)).toEqual([1])
    expect(readFileSync(versionFile(repo), 'utf8')).toBe('{not json')
  })
})

describe('the Spoor-Session header and the reporter latency', () => {
  it('the digest call of SessionStart names the live session', async () => {
    const { repo, inputs } = await repoOf()
    await hook('session-start', repo, inputs.sessionStart)
    const q = srv.requests.find((r) => r.path === '/p/acme/api/context')
    expect(q?.headers['spoor-session']).toBe(HOOK_SESSION)
  })

  it('a report is one POST, async to the tool path: no GET, no other call', async () => {
    const { repo, inputs } = await repoOf()
    await report(repo, inputs.postToolUseAgent)
    await report(repo, inputs.preToolUseBash)
    expect(srv.requests.map((r) => `${r.method} ${r.path}`)).toEqual([LIVE, LIVE])
  })
})
