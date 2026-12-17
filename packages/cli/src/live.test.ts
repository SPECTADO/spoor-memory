/** The live-session reporter (cmd/live.ts): `spoor hook report`, and the events of SessionStart and Stop. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { settingsJsonBlock } from '@spoor/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  LIVE_NOT_REPORTED,
  LIVE_PAUSE_LONG_MS,
  LIVE_PAUSE_SHORT_MS,
  maskSecrets,
  pauseLive,
  promptExcerpt,
  toolSkills,
  toolTarget,
  transcriptModel,
} from './cmd/live.js'
import { mergeSettingsJson } from './settings-files.js'
import {
  deadUrl,
  type FakeServer,
  fakeServer,
  localEnv,
  makeRepo,
  run,
  writeFile,
} from './testing/harness.js'
import { HOOK_AGENT, HOOK_SESSION, hookInputs, transcriptLines } from './testing/hook-inputs.js'

let srv: FakeServer
beforeEach(async () => {
  srv = await fakeServer()
})
afterEach(async () => {
  await srv.close()
})

const LIVE = 'POST /p/acme/api/live'
const NOW = Date.parse('2026-11-28T10:00:00Z')
const TOKEN = `spr_${'A'.repeat(43)}`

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
const pauseFile = (repo: string) => join(repo, '.spoor/live-pause-until')
const pausedUntil = (repo: string) =>
  existsSync(pauseFile(repo)) ? Number(readFileSync(pauseFile(repo), 'utf8')) : 0
const liveRepo = () => {
  const repo = makeRepo({ local: localEnv(srv.url) })
  srv.on(LIVE, { status: 204 })
  return repo
}

describe('hook report: the event of each real hook input', () => {
  it('UserPromptSubmit sends the prompt excerpt; no effort is known there', async () => {
    const repo = liveRepo()
    const r = await report(repo, hookInputs(repo).userPromptSubmit)
    expect(r).toMatchObject({ code: 0, out: '', err: '' })
    expect(sent()).toEqual([
      {
        v: 1,
        session_id: HOOK_SESSION,
        event: 'prompt',
        ts: NOW,
        client: 'claude-code',
        detail: true,
        prompt: 'Do exactly these three things then stop: 1) run the Bash command: echo hi',
      },
    ])
    expect(srv.requests[0]?.headers.authorization).toBe('Bearer spr_testtoken123')
  })

  it('PreToolUse sends the tool, its short target and the effort', async () => {
    const repo = liveRepo()
    const inputs = hookInputs(repo)
    await report(repo, inputs.preToolUseBash)
    await report(repo, inputs.preToolUseAgent, { env: { CLAUDE_EFFORT: 'high' } })
    expect(sent()).toEqual([
      {
        v: 1,
        session_id: HOOK_SESSION,
        event: 'tool',
        ts: NOW,
        client: 'claude-code',
        detail: true,
        effort: 'medium',
        tool: { name: 'Bash', target: 'Echo hi' },
      },
      {
        v: 1,
        session_id: HOOK_SESSION,
        event: 'tool',
        ts: NOW,
        client: 'claude-code',
        detail: true,
        // the environment wins over the input
        effort: 'high',
        // the subagent's type only: never its description or prompt
        tool: { name: 'Agent', target: 'general-purpose' },
      },
    ])
  })

  it('a tool call inside a subagent names the subagent; SubagentStop ends it', async () => {
    const repo = liveRepo()
    const inputs = hookInputs(repo)
    await report(repo, inputs.preToolUseInSubagent)
    await report(repo, inputs.subagentStop)
    const agent = { id: HOOK_AGENT, type: 'general-purpose' }
    expect(sent()).toMatchObject([
      { event: 'tool', agent, tool: { name: 'Bash', target: 'Echo sub' }, effort: 'medium' },
      { event: 'agent_stop', agent, effort: 'medium' },
    ])
    // the subagent's last message never leaves the machine
    expect(JSON.stringify(sent())).not.toContain('printed')
  })

  it('SessionEnd sends session_end; events the block does not render send nothing', async () => {
    const repo = liveRepo()
    const inputs = hookInputs(repo)
    await report(repo, inputs.sessionEnd)
    expect(sent()).toEqual([
      { v: 1, session_id: HOOK_SESSION, event: 'session_end', ts: NOW, client: 'claude-code', detail: true },
    ])
    // SessionStart and Stop report in-process; SubagentStart, PostToolUse and unknown names are not sent
    for (const input of [
      inputs.sessionStart,
      inputs.stop,
      inputs.subagentStart,
      { ...inputs.preToolUseBash, hook_event_name: 'PostToolUse' },
      { ...inputs.preToolUseBash, hook_event_name: 'PostModelSwitch' },
      { session_id: HOOK_SESSION, cwd: repo },
    ])
      await report(repo, input)
    expect(sent()).toHaveLength(1)
  })

  it('Notification: a session that waits for the user says so; other notifications send nothing', async () => {
    const repo = liveRepo()
    const inputs = hookInputs(repo)
    await report(repo, inputs.notificationPermission)
    await report(repo, inputs.notificationIdle)
    await report(repo, { ...inputs.notificationIdle, notification_type: 'elicitation_dialog' })
    // a Claude Code that names no type: judged by the message
    const { notification_type: _type, ...untyped } = inputs.notificationPermission
    await report(repo, untyped)
    const waiting = {
      v: 1,
      session_id: HOOK_SESSION,
      event: 'waiting',
      ts: NOW,
      client: 'claude-code',
      detail: true,
    }
    // never the message or the title of the notification
    expect(sent()).toEqual([waiting, waiting, waiting, waiting])
    await report(repo, { ...inputs.notificationIdle, notification_type: 'auth_success' })
    await report(repo, { ...untyped, message: 'Login successful' })
    expect(sent()).toHaveLength(4)
  })

  it('a prompt or SubagentStop without its subject, and an input without a session id, send nothing', async () => {
    const repo = liveRepo()
    const inputs = hookInputs(repo)
    await report(repo, { ...inputs.userPromptSubmit, agent_id: HOOK_AGENT })
    await report(repo, { ...inputs.stop, hook_event_name: 'SubagentStop' })
    await report(repo, { ...inputs.preToolUseBash, session_id: undefined })
    await report(repo, { ...inputs.preToolUseBash, tool_name: undefined })
    expect(sent()).toHaveLength(0)
  })

  it('a session id the server would not take is hashed', async () => {
    const repo = liveRepo()
    await report(repo, { ...hookInputs(repo).sessionEnd, session_id: 'my session/1' })
    expect(sent()[0]?.session_id).toMatch(/^[0-9a-f]{32}$/)
  })
})

describe('tool targets', () => {
  const root = '/repo'
  const t = (name: string, input: Record<string, unknown>, cwd = root) => toolTarget(name, input, root, cwd)

  it('Bash: the description, else the first word of the command, never the command line', () => {
    expect(
      t('Bash', { command: 'curl -H "Authorization: x" https://a.example', description: 'Fetch the page' }),
    ).toBe('Fetch the page')
    expect(t('Bash', { command: 'pnpm test --filter server' })).toBe('pnpm')
    expect(t('Bash', { command: 'API_KEY=abc123 FOO=1 /usr/local/bin/deploy --prod' })).toBe('deploy')
    expect(t('Bash', { command: 'SECRET=abc' })).toBeUndefined()
    // a quoted value may hold spaces: no piece of it is taken for the command
    expect(t('Bash', { command: 'PGPASSWORD="my secret pass" psql -h db' })).toBe('psql')
    expect(t('Bash', { command: 'A=\'x y\' B="p \\" q" C=$(cat key) ./run.sh now' })).toBeUndefined()
    expect(t('Bash', { command: 'A=\'x y\' B="p \\" q" ./run.sh now' })).toBe('run.sh')
    // a line that is not understood gives nothing
    expect(t('Bash', { command: 'TOKEN="abc def psql' })).toBeUndefined()
    expect(t('Bash', { command: 'echo"x y" z' })).toBeUndefined()
    expect(t('Bash', {})).toBeUndefined()
  })

  it('files: repo-relative, last three segments; outside the repo only the name', () => {
    expect(t('Read', { file_path: '/repo/packages/server/src/modules/live/service.ts' })).toBe(
      'modules/live/service.ts',
    )
    expect(t('Edit', { file_path: 'src/a.ts' }, '/repo/packages/cli')).toBe('cli/src/a.ts')
    expect(t('Write', { file_path: '/repo/README.md' })).toBe('README.md')
    expect(t('NotebookEdit', { notebook_path: '/repo/nb/x.ipynb' })).toBe('nb/x.ipynb')
    expect(t('Read', { file_path: '/home/ann/.ssh/id_rsa' })).toBe('id_rsa')
    expect(t('Read', {})).toBeUndefined()
  })

  it('Grep and Glob: the pattern, masked; Agent: its type; Skill: its name; WebFetch: the host', () => {
    expect(t('Grep', { pattern: 'liveStatus\\(', path: '/repo/secret-dir' })).toBe('liveStatus\\(')
    expect(t('Grep', { pattern: `token ${TOKEN}` })).toBe('token [secret]')
    expect(t('Glob', { pattern: 'packages/**/*.test.ts' })).toBe('packages/**/*.test.ts')
    expect(t('Task', { subagent_type: 'Explore', prompt: 'find the secret', description: 'Find it' })).toBe(
      'Explore',
    )
    expect(t('Skill', { skill: 'spoor:code-review', args: 'the whole diff' })).toBe('spoor:code-review')
    expect(t('WebFetch', { url: 'https://docs.example.com/a/b?key=abc', prompt: 'summarise' })).toBe(
      'docs.example.com',
    )
    expect(t('WebFetch', { url: 'not a url' })).toBeUndefined()
  })

  it('MCP tools and everything else: no target', () => {
    expect(t('mcp__spoor__spoor_search', { query: 'how do we deploy' })).toBeUndefined()
    expect(t('mcp__github__create_issue', { title: 'x' })).toBeUndefined()
    expect(t('WebSearch', { query: 'x' })).toBeUndefined()
  })

  it('a target is one line of at most 120 characters', () => {
    const long = t('Bash', { description: `Run\nthe ${'very '.repeat(40)}long thing` }) as string
    expect(long.startsWith('Run the very')).toBe(true)
    expect(long.length).toBeLessThanOrEqual(120)
  })
})

describe('privacy filters', () => {
  it('masks URL credentials only after a scheme at a word boundary', () => {
    expect(maskSecrets('a.b+c://u:p@h x_y://u:p@h')).toBe('a.b+c://[secret]@h x_y://u:p@h')
    expect(maskSecrets('1x://u:p@h 9://u:p@h')).toBe('1x://u:p@h 9://u:p@h')
    expect(maskSecrets('s://u:p@h/s://a:b@c s://nocolon@h s://u:p\t@h')).toBe(
      's://[secret]@h/s://[secret]@c s://nocolon@h s://u:p\t@h',
    )
    expect(maskSecrets('s://u:p@q:r@h')).toBe('s://[secret]@q:r@h')
  })

  it('masks URL credentials in linear time', () => {
    const t = performance.now()
    for (const s of [`${'a.'.repeat(50_000)}x`, 'a://'.repeat(25_000), `a://${':'.repeat(100_000)}`]) {
      expect(maskSecrets(s)).toBe(s)
    }
    expect(performance.now() - t).toBeLessThan(1000)
  })

  it('masks Spoor tokens and other long opaque words', () => {
    expect(maskSecrets(`use ${TOKEN} here`)).toBe('use [secret] here')
    expect(maskSecrets(`sprs_${'b'.repeat(43)}`)).toBe('[secret]')
    expect(maskSecrets('key sk-ant-api03-Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0Fe')).toBe('key [secret]')
    // ordinary long words and short ids stay
    expect(maskSecrets('internationalization_of_everything_everywhere')).toBe(
      'internationalization_of_everything_everywhere',
    )
    expect(maskSecrets('commit 5298050 on feat/0.9-mcp-v2-skills')).toBe(
      'commit 5298050 on feat/0.9-mcp-v2-skills',
    )
  })

  it('masks the credentials of a URL and base64-like keys, and leaves paths alone', () => {
    expect(
      maskSecrets(
        'use AWS key wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY and db postgres://admin:S3cretPw@db.internal/app',
      ),
    ).toBe('use AWS key [secret] and db postgres://[secret]@db.internal/app')
    expect(maskSecrets('redis://:hunter2@cache:6379/0 and https://ann:pw@git.example.com/x.git')).toBe(
      'redis://[secret]@cache:6379/0 and https://[secret]@git.example.com/x.git',
    )
    // base64 of 32 bytes
    expect(maskSecrets('key q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA=')).toBe('key [secret]')
    for (const plain of [
      'fix packages/server/src/modules/live/service.ts and packages/web/src/pages/LivePage.tsx',
      'see https://docs.example.com:8443/guide/section@v2 for it',
      'mail ann@example.com about http://localhost:3000/projects/acme/live',
      'packages/server/src/modules/requests/middleware/handlers/index',
    ])
      expect(maskSecrets(plain), plain).toBe(plain)
  })

  it('prompt: 160 characters on one line; nothing for a prompt that starts with <; only the name of a command', () => {
    expect(promptExcerpt(`fix\n\tthe   bug ${'x'.repeat(300)}`)).toBe(`fix the bug ${'x'.repeat(148)}`)
    expect(
      promptExcerpt('<task-notification>agent finished: the secret plan</task-notification>'),
    ).toBeUndefined()
    expect(promptExcerpt('  <system-reminder>x</system-reminder>')).toBeUndefined()
    expect(promptExcerpt('/deploy staging --token hunter2')).toBe('/deploy')
    // a prompt that starts with a path (a dragged-in file) is a prompt, not a command
    expect(promptExcerpt('/Users/ann/app/src/index.ts crashes on start')).toBe(
      '/Users/ann/app/src/index.ts crashes on start',
    )
    expect(promptExcerpt(`my token is ${TOKEN}`)).toBe('my token is [secret]')
    expect(promptExcerpt('   ')).toBeUndefined()
  })

  it('a typed command is reported by name only, as a skill use by the user', async () => {
    const repo = liveRepo()
    const inputs = hookInputs(repo)
    await report(repo, {
      ...inputs.userPromptSubmit,
      prompt: '/spoor:code-review the auth module, password hunter2',
    })
    await report(repo, { ...inputs.userPromptSubmit, prompt: '/mcp__github__review 12' })
    await report(repo, { ...inputs.userPromptSubmit, prompt: '/model opus' })
    await report(repo, { ...inputs.userPromptSubmit, prompt: '/rename my session' })
    // a file dragged into the prompt puts its path first
    await report(repo, {
      ...inputs.userPromptSubmit,
      prompt: '/Users/ann/app/src/index.ts crashes on start, why?',
    })
    await report(repo, { ...inputs.userPromptSubmit, prompt: '/tmp/shot.png' })
    expect(sent().map((b) => [b.prompt, b.skills])).toEqual([
      ['/spoor:code-review', [{ name: 'spoor:code-review', by: 'user' }]],
      // an MCP prompt and a command of Claude Code itself are not skills
      ['/mcp__github__review', undefined],
      ['/model', undefined],
      ['/rename', undefined],
      // and neither is a path
      ['/Users/ann/app/src/index.ts crashes on start, why?', undefined],
      ['/tmp/shot.png', undefined],
    ])
    expect(JSON.stringify(sent())).not.toContain('hunter2')
  })

  it('the session title and the prompt are masked and cut before they are sent', async () => {
    const repo = liveRepo()
    await report(repo, {
      ...hookInputs(repo).userPromptSubmit,
      session_title: `Rotate ${TOKEN} ${'t'.repeat(100)}`,
      prompt: `<loop iteration>${TOKEN}`,
    })
    const [b] = sent()
    expect(b?.prompt).toBeUndefined()
    expect(b?.title).toMatch(/^Rotate \[secret\] t+$/)
    expect(String(b?.title)).toHaveLength(80)
  })
})

describe('skill uses', () => {
  it('the Skill tool: the name the model invoked', () => {
    expect(toolSkills('Skill', { skill: 'mattpocock-skills:grilling', args: 'x' })).toEqual([
      { name: 'mattpocock-skills:grilling', by: 'model' },
    ])
    expect(toolSkills('Skill', {})).toEqual([])
  })

  it('spoor_get of K handles: one use per distinct handle, named spoor:K<n>', () => {
    expect(toolSkills('mcp__spoor__spoor_get', { ids: ['K5', 'm12', 'S:K2', 'K5', 'ADR-0007', 7] })).toEqual([
      { name: 'spoor:K5', by: 'model' },
      { name: 'spoor:S:K2', by: 'model' },
    ])
    expect(toolSkills('mcp__spoor__spoor_get', { ids: ['m1', 'L2'] })).toEqual([])
    expect(toolSkills('mcp__spoor__spoor_get', { ids: ['K1', 'K2', 'K3', 'K4', 'K5', 'K6'] })).toHaveLength(5)
    // another server's tool of the same name is not Spoor
    expect(toolSkills('mcp__other__spoor_get', { ids: ['K5'] })).toEqual([])
  })

  it('are sent with the tool event', async () => {
    const repo = liveRepo()
    const inputs = hookInputs(repo)
    await report(repo, {
      ...inputs.preToolUseBash,
      tool_name: 'mcp__spoor__spoor_get',
      tool_input: { ids: ['K5', 'm3'] },
    })
    await report(repo, {
      ...inputs.preToolUseBash,
      tool_name: 'Skill',
      tool_input: { skill: 'spoor:deploy' },
    })
    expect(sent()).toMatchObject([
      { tool: { name: 'mcp__spoor__spoor_get' }, skills: [{ name: 'spoor:K5', by: 'model' }] },
      { tool: { name: 'Skill', target: 'spoor:deploy' }, skills: [{ name: 'spoor:deploy', by: 'model' }] },
    ])
    expect(sent()[0]?.tool).toEqual({ name: 'mcp__spoor__spoor_get' })
  })
})

describe('hook report: never in the way', () => {
  it('does nothing outside a Spoor project, for an opted-out teammate, without a token, and when disabled', async () => {
    srv.on(LIVE, { status: 204 })
    const bare = makeRepo({ bare: true, local: localEnv(srv.url) })
    const optedOut = makeRepo({})
    const noToken = makeRepo({ local: { SPOOR_URL: srv.url, SPOOR_PROJECT: 'acme' } })
    for (const repo of [bare, optedOut, noToken]) {
      const r = await report(repo, hookInputs(repo).preToolUseBash)
      expect(r).toMatchObject({ code: 0, out: '', err: '' })
      expect(existsSync(join(repo, '.spoor'))).toBe(false)
    }
    const repo = makeRepo({ local: localEnv(srv.url) })
    for (const env of [{ SPOOR_DISABLE: '1' }, { SPOOR_DRAFTING: '1' }])
      expect(await report(repo, hookInputs(repo).preToolUseBash, { env })).toMatchObject({ code: 0, out: '' })
    expect(srv.requests).toHaveLength(0)
  })

  it('a read-only login reports', async () => {
    const repo = liveRepo()
    writeFile(
      repo,
      '.spoor/state.json',
      JSON.stringify({ login: { role: 'viewer', prefix: 'spr_testtoke' } }),
    )
    await report(repo, hookInputs(repo).preToolUseBash)
    expect(sent()).toHaveLength(1)
  })

  it('exits 0 in silence on garbage input, a dead server, a slow server and a server error', async () => {
    const dead = makeRepo({ local: localEnv(await deadUrl()) })
    expect(await report(dead, hookInputs(dead).preToolUseBash)).toMatchObject({ code: 0, out: '', err: '' })
    expect(pausedUntil(dead)).toBe(NOW + LIVE_PAUSE_SHORT_MS)
    // the reporter never touches the circuit breaker of the other hooks
    expect(existsSync(join(dead, '.spoor/offline-until'))).toBe(false)

    const repo = makeRepo({ local: localEnv(srv.url) })
    expect(await run(['hook', 'report'], { cwd: repo, stdin: '{not json' })).toMatchObject({
      code: 0,
      out: '',
      err: '',
    })
    srv.on(LIVE, { status: 500, body: { error: 'internal' } })
    expect(await report(repo, hookInputs(repo).preToolUseBash)).toMatchObject({ code: 0, out: '', err: '' })
    expect(pausedUntil(repo)).toBe(NOW + LIVE_PAUSE_SHORT_MS)
    expect(existsSync(join(repo, '.spoor/offline-until'))).toBe(false)

    const slow = makeRepo({ local: localEnv(srv.url) })
    srv.on(LIVE, 'hang')
    const r = await report(slow, hookInputs(slow).preToolUseBash)
    expect(r).toMatchObject({ code: 0, out: '', err: '' })
    expect(r.ms).toBeLessThan(1500)
    expect(pausedUntil(slow)).toBe(NOW + LIVE_PAUSE_SHORT_MS)
  })
})

describe('the pause file', () => {
  const failing = async (reply: Parameters<FakeServer['on']>[1]) => {
    const repo = makeRepo({ local: localEnv(srv.url) })
    srv.on(LIVE, reply)
    await report(repo, hookInputs(repo).preToolUseBash)
    return repo
  }

  it('15 s after 401, 403 and 429', async () => {
    for (const status of [401, 403, 429]) {
      const repo = await failing({ status, body: { error: 'x' } })
      expect(pausedUntil(repo), String(status)).toBe(NOW + LIVE_PAUSE_SHORT_MS)
    }
  })

  it('an hour after 404 (a server without live sessions) and after live_disabled', async () => {
    const old = await failing({ status: 404, body: { error: 'not_found' } })
    expect(pausedUntil(old)).toBe(NOW + LIVE_PAUSE_LONG_MS)
    const off = await failing({ status: 403, body: { error: 'live_disabled' } })
    expect(pausedUntil(off)).toBe(NOW + LIVE_PAUSE_LONG_MS)
  })

  it('no pause after an event the server refused as invalid', async () => {
    const repo = await failing({ status: 400, body: { error: 'invalid_input' } })
    expect(existsSync(pauseFile(repo))).toBe(false)
  })

  it('while it holds nothing is sent, and no config is read; afterwards events flow again', async () => {
    const repo = liveRepo()
    writeFile(repo, '.spoor/live-pause-until', String(NOW + 5000))
    // a broken config would be reported by any hook that reads it
    writeFile(repo, 'spoor.config.json', '{broken')
    await report(repo, hookInputs(repo).preToolUseBash)
    expect(srv.requests).toHaveLength(0)
    writeFile(repo, 'spoor.config.json', '{}')
    await report(repo, hookInputs(repo).preToolUseBash, { now: () => NOW + 5001 })
    expect(sent()).toHaveLength(1)
    // a leftover temp file is never left next to it
    expect(readFileSync(pauseFile(repo), 'utf8')).toBe(String(NOW + 5000))
  })

  it('a short pause does not hold back the end of a turn, of a subagent or of the session', async () => {
    const repo = liveRepo()
    const inputs = hookInputs(repo)
    writeFile(repo, '.spoor/live-pause-until', String(NOW + LIVE_PAUSE_SHORT_MS))
    // what happens all the time waits
    await report(repo, inputs.preToolUseBash)
    await report(repo, inputs.userPromptSubmit)
    await report(repo, inputs.notificationPermission)
    await hook('session-start', repo, { ...inputs.sessionStart, source: 'resume' })
    expect(sent()).toHaveLength(0)
    // what the page would otherwise show wrongly until a timeout does not
    await hook('stop', repo, inputs.stop)
    await report(repo, inputs.subagentStop)
    await report(repo, inputs.sessionEnd)
    expect(sent().map((b) => b.event)).toEqual(['turn_end', 'agent_stop', 'session_end'])
    expect(pausedUntil(repo)).toBe(NOW + LIVE_PAUSE_SHORT_MS)
  })

  it('a long pause holds everything back until its last seconds', async () => {
    const repo = liveRepo()
    const inputs = hookInputs(repo)
    writeFile(repo, '.spoor/live-pause-until', String(NOW + LIVE_PAUSE_LONG_MS))
    await hook('stop', repo, inputs.stop)
    await report(repo, inputs.subagentStop)
    await report(repo, inputs.sessionEnd)
    await report(repo, inputs.preToolUseBash)
    expect(sent()).toHaveLength(0)
    // in its last seconds the ends go out again; a refused one pauses as any failure does
    const later = NOW + LIVE_PAUSE_LONG_MS - 5000
    srv.on(LIVE, { status: 429, body: { error: 'rate_limited' } })
    await report(repo, inputs.sessionEnd, { now: () => later })
    expect(sent().map((b) => b.event)).toEqual(['session_end'])
    expect(pausedUntil(repo)).toBe(later + LIVE_PAUSE_SHORT_MS)
    // a pause is never shortened: a failure that would end earlier leaves the longer one
    writeFile(repo, '.spoor/live-pause-until', String(NOW + LIVE_PAUSE_LONG_MS))
    pauseLive(repo, NOW + LIVE_PAUSE_SHORT_MS)
    expect(pausedUntil(repo)).toBe(NOW + LIVE_PAUSE_LONG_MS)
  })

  it('the Spoor-Live header of the digest: off pauses for an hour, on ends a pause', async () => {
    const repo = makeRepo({ local: localEnv(srv.url), agents: true })
    srv.on(LIVE, { status: 403, body: { error: 'live_disabled' } })
    srv.on('GET /p/acme/api/context', { text: 'Spoor digest acme\n', headers: { 'Spoor-Live': 'off' } })
    const off = await hook('session-start', repo, hookInputs(repo).sessionStart)
    expect(off.out).toBe('Spoor digest acme\n')
    expect(pausedUntil(repo)).toBe(NOW + LIVE_PAUSE_LONG_MS)

    srv.on(LIVE, { status: 204 })
    srv.on('GET /p/acme/api/context', { text: 'Spoor digest acme\n', headers: { 'Spoor-Live': 'on' } })
    const before = sent().length
    await hook('session-start', repo, hookInputs(repo).sessionStart)
    expect(existsSync(pauseFile(repo))).toBe(false)
    // the start the pause held back went out once the digest said "on"
    expect(
      sent()
        .slice(before)
        .map((b) => b.event),
    ).toEqual(['session_start'])
    await report(repo, hookInputs(repo).preToolUseBash)
    expect(sent().at(-1)).toMatchObject({ event: 'tool' })
  })

  it('spoor context follows the Spoor-Live header too', async () => {
    const repo = makeRepo({ local: localEnv(srv.url), agents: true })
    srv.on('GET /p/acme/api/context', { text: 'Spoor digest acme\n', headers: { 'Spoor-Live': 'off' } })
    const r = await run(['context'], { now: () => NOW, cwd: repo })
    expect(r).toMatchObject({ code: 0, out: 'Spoor digest acme\n' })
    expect(pausedUntil(repo)).toBe(NOW + LIVE_PAUSE_LONG_MS)
    srv.on('GET /p/acme/api/context', { text: 'Spoor digest acme\n', headers: { 'Spoor-Live': 'on' } })
    await run(['context'], { now: () => NOW, cwd: repo })
    expect(existsSync(pauseFile(repo))).toBe(false)
  })

  it('never suppresses the notices of session-start', async () => {
    const repo = makeRepo({ local: { SPOOR_URL: srv.url, SPOOR_PROJECT: 'acme' } })
    writeFile(repo, '.spoor/live-pause-until', String(NOW + 5000))
    const r = await hook('session-start', repo, hookInputs(repo).sessionStart)
    expect(r.out).toBe(
      'Spoor: not configured for this repo, memory not loaded this session. Ask the user to run spoor login.\n',
    )
  })
})

describe('session-start and stop send their own event', () => {
  it('session_start goes out next to the digest, also on resume and fork, and prints nothing', async () => {
    const repo = makeRepo({ local: localEnv(srv.url), agents: true })
    srv.on(LIVE, { status: 204 })
    srv.on('GET /p/acme/api/context', { text: 'Spoor digest acme\n' })
    const inputs = hookInputs(repo)
    const r = await hook('session-start', repo, inputs.sessionStart)
    expect(r).toMatchObject({ code: 0, out: 'Spoor digest acme\n', err: '' })
    expect(sent()).toEqual([
      {
        v: 1,
        session_id: HOOK_SESSION,
        event: 'session_start',
        ts: NOW,
        client: 'claude-code',
        detail: false,
      },
    ])
    for (const source of ['resume', 'fork']) {
      const again = await hook('session-start', repo, { ...inputs.sessionStart, source })
      expect(again.out).toBe('')
    }
    expect(sent()).toHaveLength(3)
  })

  it('the npx fallback of SessionStart sends no session_start: nothing could report its end', async () => {
    // no `spoor` on PATH: the hook block runs only SessionStart (through npx), every other Spoor hook exits
    const repo = makeRepo({ local: localEnv(srv.url), agents: true })
    srv.on(LIVE, { status: 204 })
    srv.on('GET /p/acme/api/context', { text: 'Spoor digest acme\n' })
    const r = await hook('session-start', repo, hookInputs(repo).sessionStart, {
      env: { npm_command: 'exec' },
    })
    expect(r).toMatchObject({ code: 0, out: 'Spoor digest acme\n', err: '' })
    expect(sent()).toEqual([])
    // the installed CLI reports as ever, whatever else npm left in the environment
    await hook('session-start', repo, hookInputs(repo).sessionStart, { env: { npm_command: 'run-script' } })
    expect(sent().map((b) => b.event)).toEqual(['session_start'])
  })

  it('a slow live endpoint delays neither the digest nor the exit by more than its second', async () => {
    const repo = makeRepo({ local: localEnv(srv.url), agents: true })
    srv.on(LIVE, 'hang')
    srv.on('GET /p/acme/api/context', { text: 'Spoor digest acme\n' })
    const r = await hook('session-start', repo, hookInputs(repo).sessionStart)
    expect(r.out).toBe('Spoor digest acme\n')
    expect(r.ms).toBeLessThan(1600)
    expect(existsSync(join(repo, '.spoor/offline-until'))).toBe(false)
  })

  it('turn_end goes out before the read-only return of stop; an opted-out teammate sends nothing', async () => {
    const repo = liveRepo()
    writeFile(
      repo,
      '.spoor/state.json',
      JSON.stringify({ login: { role: 'viewer', prefix: 'spr_testtoke' } }),
    )
    const inputs = hookInputs(repo)
    const r = await hook('stop', repo, inputs.stop)
    expect(r).toMatchObject({ code: 0, out: '', err: '' })
    await hook('stop', repo, { ...inputs.stop, stop_hook_active: true })
    expect(sent()).toEqual([
      {
        v: 1,
        session_id: HOOK_SESSION,
        event: 'turn_end',
        ts: NOW,
        client: 'claude-code',
        detail: false,
        effort: 'medium',
      },
      {
        v: 1,
        session_id: HOOK_SESSION,
        event: 'turn_end',
        ts: NOW,
        client: 'claude-code',
        detail: false,
        effort: 'medium',
        continued: true,
      },
    ])
    const optedOut = makeRepo({})
    await hook('stop', optedOut, hookInputs(optedOut).stop)
    await hook('session-start', optedOut, hookInputs(optedOut).sessionStart)
    expect(sent()).toHaveLength(2)
  })
})

describe('the model', () => {
  const env = { CLAUDE_PID: '4242' }
  const modelFile = (repo: string) => join(repo, '.spoor/session/model-4242.json')

  it('SessionStart: taken from the input when present and reused after /clear', async () => {
    const repo = liveRepo()
    const inputs = hookInputs(repo)
    await hook(
      'session-start',
      repo,
      { ...inputs.sessionStart, source: 'resume', model: 'claude-opus-4-8' },
      { env },
    )
    expect(JSON.parse(readFileSync(modelFile(repo), 'utf8'))).toEqual({ model: 'claude-opus-4-8' })
    // /clear: a new session id in the same process, and no model in the input
    await hook(
      'session-start',
      repo,
      { ...inputs.sessionStart, session_id: 'after-clear', source: 'clear' },
      { env },
    )
    expect(sent().map((b) => [b.session_id, b.model])).toEqual([
      [HOOK_SESSION, 'claude-opus-4-8'],
      ['after-clear', 'claude-opus-4-8'],
    ])
    // a new process with the same pid starts without a model
    await hook('session-start', repo, { ...inputs.sessionStart, session_id: 'fresh' }, { env })
    expect(sent().at(-1)?.model).toBeUndefined()
    expect(existsSync(modelFile(repo))).toBe(false)
  })

  it('turn_end reads the newest model of the transcript tail, which also follows a /model switch', async () => {
    const repo = liveRepo()
    const transcript = join(repo, 'transcript.jsonl')
    const inputs = hookInputs(repo, transcript)
    writeFileSync(transcript, `${transcriptLines('claude-haiku-5-5').join('\n')}\n`)
    await hook('stop', repo, inputs.stop, { env })
    writeFileSync(
      transcript,
      `${transcriptLines('claude-haiku-5-5').concat(transcriptLines('claude-opus-4-8')).join('\n')}\n`,
    )
    await hook('stop', repo, inputs.stop, { env })
    expect(sent().map((b) => b.model)).toEqual(['claude-haiku-5-5', 'claude-opus-4-8'])
    expect(JSON.parse(readFileSync(modelFile(repo), 'utf8'))).toEqual({ model: 'claude-opus-4-8' })
    // only the id is sent: nothing else of the transcript
    expect(JSON.stringify(sent())).not.toContain('please')
  })

  it('the first tool call of a session with no known model looks in the transcript, later ones do not', async () => {
    const repo = liveRepo()
    const transcript = join(repo, 'transcript.jsonl')
    const inputs = hookInputs(repo, transcript)
    await report(repo, inputs.preToolUseBash, { env })
    writeFileSync(transcript, `${transcriptLines('claude-haiku-5-5').join('\n')}\n`)
    await report(repo, inputs.preToolUseBash, { env })
    await report(repo, inputs.preToolUseBash, { env })
    // a subagent's tool call never names the main session's model
    await report(repo, inputs.preToolUseInSubagent, { env: { CLAUDE_PID: '77' } })
    expect(sent().map((b) => b.model)).toEqual([undefined, 'claude-haiku-5-5', undefined, undefined])
  })

  it('transcriptModel: the last 64 KB, main-session assistant lines only', () => {
    const repo = makeRepo({})
    const path = join(repo, 't.jsonl')
    expect(transcriptModel(undefined)).toBeUndefined()
    expect(transcriptModel(path)).toBeUndefined()
    writeFileSync(path, 'not json\n{"type":"assistant","message":{"model":7}}\n')
    expect(transcriptModel(path)).toBeUndefined()
    const filler = JSON.stringify({ type: 'api-request-blob', message: 'x'.repeat(100_000) })
    writeFileSync(
      path,
      [...transcriptLines('claude-opus-4-8'), filler, ...transcriptLines('claude-haiku-5-5')].join('\n'),
    )
    expect(transcriptModel(path)).toBe('claude-haiku-5-5')
    // older than the tail: not found, and the cut line is skipped without an error
    writeFileSync(path, [...transcriptLines('claude-opus-4-8'), filler].join('\n'))
    expect(transcriptModel(path)).toBeUndefined()
    // a subagent's lines and synthetic messages do not count
    writeFileSync(
      path,
      [
        ...transcriptLines('claude-opus-4-8'),
        ...transcriptLines('claude-haiku-5-5', { sidechain: true }),
        ...transcriptLines('<synthetic>'),
      ].join('\n'),
    )
    expect(transcriptModel(path)).toBe('claude-opus-4-8')
  })
})

describe('the hook block and spoor status', () => {
  const values = { server: 'https://spoor.example.com', slug: 'acme', version: '0.9.0' }
  const mine = { hooks: [{ type: 'command', command: 'echo mine' }] }

  it('mergeSettingsJson puts both Spoor groups on UserPromptSubmit, keeps the user hooks, and is idempotent', () => {
    const existing = { hooks: { UserPromptSubmit: [mine], PreToolUse: [{ matcher: 'Bash', ...mine }] } }
    const block = settingsJsonBlock(values, { recall: true })
    const once = mergeSettingsJson(existing, block)
    const hooks = once.hooks as Record<string, unknown[]>
    expect(hooks.UserPromptSubmit).toEqual([mine, ...block.hooks.UserPromptSubmit])
    expect(hooks.UserPromptSubmit).toHaveLength(3)
    expect(hooks.PreToolUse).toEqual([existing.hooks.PreToolUse[0], ...block.hooks.PreToolUse])
    expect(hooks.SessionEnd).toEqual(block.hooks.SessionEnd)
    expect(mergeSettingsJson(once, block)).toEqual(once)
    // recall switched off: its group goes, the reporter and the user hook stay
    const off = mergeSettingsJson(once, settingsJsonBlock(values, { recall: false })).hooks as Record<
      string,
      unknown[]
    >
    expect(off.UserPromptSubmit).toEqual([mine, block.hooks.UserPromptSubmit[0]])
  })

  it('an older block (recall only) gains the reporter in front of it', () => {
    const recall = settingsJsonBlock(values, { recall: true }).hooks.UserPromptSubmit[1]
    const out = mergeSettingsJson(
      { hooks: { UserPromptSubmit: [recall] } },
      settingsJsonBlock(values, { recall: true }),
    ).hooks as Record<string, unknown[]>
    expect(out.UserPromptSubmit).toEqual(settingsJsonBlock(values, { recall: true }).hooks.UserPromptSubmit)
  })

  it('spoor status says whether activity is reported', async () => {
    const repo = makeRepo({ local: localEnv(srv.url) })
    expect((await run(['status'], { cwd: repo })).out).toContain(`live     ${LIVE_NOT_REPORTED}\n`)
    writeFile(repo, '.claude/settings.json', JSON.stringify(settingsJsonBlock(values)))
    expect((await run(['status'], { cwd: repo })).out).toContain('live     reporting\n')
    writeFile(repo, '.spoor/live-pause-until', String(NOW + 60_000))
    expect((await run(['status'], { cwd: repo, now: () => NOW })).out).toContain(
      'live     paused until 2026-11-28T10:01:00.000Z\n',
    )
  })
})
