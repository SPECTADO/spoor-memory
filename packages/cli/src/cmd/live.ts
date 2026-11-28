/**
 * The live-session reporter (cli-and-hooks.md section 5.5): `spoor hook report` turns one Claude Code hook input into
 * one short event and posts it to `POST /p/:slug/api/live`; the SessionStart and Stop hooks send their own event
 * in-process. Reporting never prints, never fails a hook and never trips the circuit breaker: on a failure it only
 * writes `.spoor/live-pause-until`, and events are skipped until that time (the rare events that change what the
 * page says about a session, `URGENT_EVENTS`, are still tried through a short pause). Only short excerpts leave
 * the machine (section 5.5 lists them); what looks like a secret is masked here, before anything is sent.
 */
import { closeSync, fstatSync, openSync, readSync, unlinkSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  cleanLine,
  LIVE_EVENT_SKILLS_MAX,
  LIVE_LIMITS,
  LIVE_SESSION_ID_RE,
  type LiveEvent,
  type LiveEventName,
  looksLikeToken,
  SKILL_HANDLE_RE,
  spoorSkillName,
  TYPED_COMMAND_RE,
  typedCommandName,
} from '@spoor/shared'
import { api, authProblem, type Ctx, projectPath, USER_AGENT } from '../ctx.js'
import { readJsonObject, readText, sha256, spoorDir, writeAtomic } from '../fsutil.js'
import { createClient } from '../http.js'
import type { Deadline } from '../runtime.js'

export const REPORT_DEADLINE_MS = 1500
/** One event gets this long; the in-process sends of SessionStart and Stop hold the process no longer. */
export const LIVE_SEND_TIMEOUT_MS = 1000
/** After a network error, a timeout, 429, 401 or 403. */
export const LIVE_PAUSE_SHORT_MS = 15_000
/** After 404 (a server older than live sessions) or `live_disabled` (the project switched it off). */
export const LIVE_PAUSE_LONG_MS = 3600_000
const TRANSCRIPT_TAIL_BYTES = 64 * 1024
const CLIENT = 'claude-code'

type Input = Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined)
const obj = (v: unknown): Input => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Input) : {})

// ---- pause file ------------------------------------------------------------------------------------

const pausePath = (root: string) => join(spoorDir(root), 'live-pause-until')

/**
 * Events that end something: without them the page keeps showing a session as working, or as live, until a
 * timeout. They are few (one per turn, subagent or session), so they are still sent during a short pause; only
 * a long pause (the server has no live sessions, or the project switched them off) holds them back.
 */
export const URGENT_EVENTS: ReadonlySet<LiveEventName> = new Set(['turn_end', 'agent_stop', 'session_end'])
const URGENT_HOOKS = new Set(['SubagentStop', 'SessionEnd'])

/** Whether the hook input is one whose event passes a short pause (`spoor hook report` checks before any config). */
export const urgentHookInput = (input: Input): boolean => URGENT_HOOKS.has(str(input.hook_event_name) ?? '')

/**
 * Epoch ms until which no event is sent, or 0. With `urgent`, a pause that ends within the short pause's length
 * does not count.
 */
export function livePausedUntil(root: string, now: number, urgent = false): number {
  const until = Number((readText(pausePath(root)) ?? '').trim())
  if (!Number.isFinite(until) || until <= now) return 0
  return urgent && until - now <= LIVE_PAUSE_SHORT_MS ? 0 : until
}

/** Pause until `until`; a pause that already lasts longer is kept. */
export function pauseLive(root: string, until: number): void {
  try {
    if (livePausedUntil(root, until) > 0) return
    writeAtomic(pausePath(root), String(until))
  } catch {
    // a read-only checkout: the next event is tried again
  }
}

export function resumeLive(root: string): void {
  try {
    unlinkSync(pausePath(root))
  } catch {
    // no pause
  }
}

/**
 * What the `Spoor-Live` header of `GET /context` says: `off` pauses for an hour, `on` ends a pause. True when a
 * pause was ended: whatever it held back since this process started can go out now.
 */
export function applyLiveHeader(ctx: Ctx, value: string | null | undefined): boolean {
  if (value === 'off') pauseLive(ctx.root, ctx.rt.now() + LIVE_PAUSE_LONG_MS)
  else if (value === 'on') {
    const paused = livePausedUntil(ctx.root, ctx.rt.now()) > 0
    resumeLive(ctx.root)
    return paused
  }
  return false
}

// ---- privacy filters -------------------------------------------------------------------------------

const cut = (s: string, max: number) => [...s].slice(0, max).join('').trim()

/**
 * What looks like a secret becomes `[secret]`:
 * - the `user:password` of a URL (`postgres://admin:pw@host`);
 * - a base64-like run of 40 or more characters (letters, digits, `+`, `/`) holding an upper-case letter, a
 *   lower-case letter and a digit: cloud secret keys, base64 of 30 bytes or more;
 * - Spoor tokens, and any other opaque word of 32 or more characters (letters, digits, `_`, `-`) holding both a
 *   letter and a digit: API keys, hashes.
 * This is a pattern match, not a guarantee: a short password in plain words passes through.
 */
export function maskSecrets(s: string): string {
  return s
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*:[^\s/@]*@/gi, '$1[secret]@')
    .replace(/[A-Za-z0-9+/]{40,}={0,2}/g, (w) =>
      /[A-Z]/.test(w) && /[a-z]/.test(w) && /\d/.test(w) ? '[secret]' : w,
    )
    .replace(/[A-Za-z0-9_-]{24,}/g, (w) =>
      looksLikeToken(w) || (w.length >= 32 && /[A-Za-z]/.test(w) && /\d/.test(w)) ? '[secret]' : w,
    )
}

/** One masked line of at most `max` characters, or undefined for nothing. */
export function shortLine(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const line = cut(maskSecrets(cleanLine(v.replace(/\s+/g, ' '))), max)
  return line === '' ? undefined : line
}

/**
 * Local commands of Claude Code itself: typed with a slash, but not skills. The list is a snapshot; a command it
 * lacks would count as one "other" skill if Claude Code runs UserPromptSubmit for it.
 */
const BUILTIN_COMMANDS = new Set(
  'add-dir agents bashes branch btw bug chrome clear color compact config context copy cost desktop diff doctor effort exit export extra-usage fast feedback fork help hooks ide install-github-app keybindings login logout mcp memory mobile model output-style permissions plan plugin privacy-settings quit release-notes reload-plugins remote-env rename resume rewind sandbox skills stats status statusline stickers tag tasks terminal-setup theme todos upgrade usage vim voice'.split(
    ' ',
  ),
)

/**
 * What of a prompt may be sent: `/name` for a typed command (never its arguments), nothing for a prompt that starts
 * with `<` (subagent reports, loop iterations, messages from other sessions), else the first 160 characters.
 */
export function promptExcerpt(prompt: string): string | undefined {
  const text = prompt.trimStart()
  const m = TYPED_COMMAND_RE.exec(text)
  if (m) return cut(`/${m[1]}`, LIVE_LIMITS.prompt)
  if (text.startsWith('<')) return undefined
  return shortLine(text, LIVE_LIMITS.prompt)
}

// ---- tool targets ----------------------------------------------------------------------------------

/** A file as the last three segments of its repo-relative path; outside the repo only its name. */
function fileTarget(root: string, cwd: string, path: string): string | undefined {
  const rel = relative(root, isAbsolute(path) ? path : resolve(cwd, path))
  if (rel === '') return undefined
  const outside = rel.startsWith('..') || isAbsolute(rel)
  const parts = (outside ? basename(path) : rel).split(sep).filter((p) => p !== '')
  return shortLine(parts.slice(-3).join('/'), LIVE_LIMITS.target)
}

/** Leading `VAR=value` assignments of a command line; a value may be quoted and hold spaces. */
const LEADING_ASSIGNMENTS_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'])*(?:\s+|$))*/

/**
 * The first word of a command line after its `VAR=value` assignments (its name only, never its arguments).
 * Nothing when that word still holds a quote, `=`, `$` or a parenthesis: the line was not understood (an open
 * quote, a command substitution), and a piece of a value must not be taken for the command.
 */
function commandWord(command: string): string | undefined {
  const word = command.trim().replace(LEADING_ASSIGNMENTS_RE, '').split(/\s+/)[0] ?? ''
  if (word === '' || /["'`=$()]/.test(word)) return undefined
  return shortLine(basename(word), LIVE_LIMITS.target)
}

/** The short, harmless part of a tool call (section 5.5): never a full command line, URL or file content. */
export function toolTarget(name: string, ti: Input, root: string, cwd: string): string | undefined {
  switch (name) {
    case 'Bash':
      return (
        shortLine(ti.description, LIVE_LIMITS.target) ??
        (str(ti.command) ? commandWord(ti.command as string) : undefined)
      )
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'NotebookEdit': {
      const p = str(ti.file_path) ?? str(ti.notebook_path)
      return p ? fileTarget(root, cwd, p) : undefined
    }
    case 'Grep':
    case 'Glob':
      return shortLine(ti.pattern, LIVE_LIMITS.target)
    case 'Agent':
    case 'Task':
      return shortLine(ti.subagent_type, LIVE_LIMITS.target)
    case 'Skill':
      return shortLine(ti.skill, LIVE_LIMITS.target)
    case 'WebFetch':
      try {
        return shortLine(new URL(str(ti.url) ?? '').host, LIVE_LIMITS.target)
      } catch {
        return undefined
      }
    default:
      return undefined
  }
}

type Skill = NonNullable<LiveEvent['skills']>[number]

/**
 * Skill uses a tool call stands for: the `Skill` tool, and `spoor_get` of `K` handles (one use per distinct handle,
 * named `spoor:K<n>`), which is how an agent without MCP-delivered skills reads a Spoor skill.
 */
export function toolSkills(name: string, ti: Input): Skill[] {
  if (name === 'Skill') {
    const skill = shortLine(ti.skill, LIVE_LIMITS.skill)
    return skill ? [{ name: skill, by: 'model' }] : []
  }
  if (name === 'mcp__spoor__spoor_get' && Array.isArray(ti.ids)) {
    const handles = ti.ids.filter((h): h is string => typeof h === 'string' && SKILL_HANDLE_RE.test(h))
    return [...new Set(handles)]
      .slice(0, LIVE_EVENT_SKILLS_MAX)
      .map((h) => ({ name: spoorSkillName(h), by: 'model' }) satisfies Skill)
  }
  return []
}

// ---- model -----------------------------------------------------------------------------------------

/** The model of a SessionStart input: a string id, or an object with `id`. */
function inputModel(v: unknown): string | undefined {
  return shortLine(typeof v === 'string' ? v : obj(v).id, LIVE_LIMITS.model)
}

/**
 * `.spoor/session/model-<CLAUDE_PID>.json`: the model of the Claude Code process, kept because SessionStart names
 * it only sometimes (not after `/clear`, not in `-p` mode). Without `CLAUDE_PID` the session id is the key.
 */
function modelPath(ctx: Ctx, sessionId: string): string {
  const pid = ctx.rt.env.CLAUDE_PID
  const key = pid && /^\d{1,10}$/.test(pid) ? pid : sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100)
  return join(spoorDir(ctx.root), 'session', `model-${key}.json`)
}

export function knownModel(ctx: Ctx, sessionId: string): string | undefined {
  try {
    return inputModel(readJsonObject(modelPath(ctx, sessionId)).model)
  } catch {
    return undefined
  }
}

function rememberModel(ctx: Ctx, sessionId: string, model: string | undefined): void {
  try {
    if (model === undefined) unlinkSync(modelPath(ctx, sessionId))
    else writeAtomic(modelPath(ctx, sessionId), `${JSON.stringify({ model })}\n`)
  } catch {
    // without the file the model is read from the transcript again
  }
}

/**
 * The newest `message.model` of a main-session assistant line in the last 64 KB of the transcript. Only the model id
 * is taken; the format is Claude Code's own and undocumented, so anything unexpected gives undefined.
 */
export function transcriptModel(path: string | undefined): string | undefined {
  if (!path) return undefined
  let text: string
  try {
    const fd = openSync(path, 'r')
    try {
      const size = fstatSync(fd).size
      const length = Math.min(size, TRANSCRIPT_TAIL_BYTES)
      const buf = Buffer.alloc(length)
      readSync(fd, buf, 0, length, size - length)
      text = buf.toString('utf8')
      // the first line of a tail is usually cut
      if (size > length) text = text.slice(text.indexOf('\n') + 1)
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i] as string
    if (!l.includes('"model"') || !l.includes('"assistant"')) continue
    try {
      const o = obj(JSON.parse(l))
      if (o.type !== 'assistant' || o.isSidechain === true) continue
      const model = inputModel(obj(o.message).model)
      if (model && !model.startsWith('<')) return model
    } catch {
      // a cut or foreign line
    }
  }
  return undefined
}

// ---- events ----------------------------------------------------------------------------------------

/** The session id as the server takes it (Claude Code uses uuids; anything else is hashed). */
function liveSessionId(input: Input): string | undefined {
  const id = str(input.session_id)
  if (!id) return undefined
  return LIVE_SESSION_ID_RE.test(id) ? id : sha256(id).slice(0, 32)
}

function baseEvent(ctx: Ctx, input: Input, event: LiveEventName, detail: boolean): LiveEvent | undefined {
  const sessionId = liveSessionId(input)
  if (!sessionId) return undefined
  const ev: LiveEvent = { v: 1, session_id: sessionId, event, ts: ctx.rt.now(), client: CLIENT, detail }
  // hook commands get CLAUDE_EFFORT; the input names it on events with a tool-use context
  const effort = shortLine(ctx.rt.env.CLAUDE_EFFORT || obj(input.effort).level, LIVE_LIMITS.effort)
  if (effort) ev.effort = effort
  const title = shortLine(input.session_title, LIVE_LIMITS.title)
  if (title) ev.title = title
  return ev
}

function agentOf(input: Input): LiveEvent['agent'] | undefined {
  const id = shortLine(input.agent_id, LIVE_LIMITS.agent)
  if (!id) return undefined
  const type = shortLine(input.agent_type, LIVE_LIMITS.agent)
  return type ? { id, type } : { id }
}

/**
 * A Notification that says the session waits for the user: a permission dialog, an MCP elicitation, or the idle
 * prompt (60 s without input, which is also what follows an interrupted turn). Other notifications (a finished
 * login, for one) say nothing about the session. A Claude Code that names no type is judged by the message.
 */
function waitsForUser(input: Input): boolean {
  const type = str(input.notification_type)
  if (type) return type === 'permission_prompt' || type === 'idle_prompt' || type === 'elicitation_dialog'
  return /permission|waiting for your input/i.test(str(input.message) ?? '')
}

/**
 * The event of one hook input for `spoor hook report` (`detail: true`), or undefined for a hook event the reporter
 * does not send: SessionStart and Stop report in-process, everything else is not rendered into the hook block.
 * `REPORT_HOOK_EVENTS` (shared) lists the hook events handled here.
 */
export function reportEvent(ctx: Ctx, input: Input): LiveEvent | undefined {
  const agent = agentOf(input)
  switch (str(input.hook_event_name)) {
    case 'UserPromptSubmit': {
      if (agent) return undefined
      const ev = baseEvent(ctx, input, 'prompt', true)
      if (!ev) return undefined
      const prompt = (str(input.prompt) ?? '').trimStart()
      const excerpt = promptExcerpt(prompt)
      if (excerpt) ev.prompt = excerpt
      const typed = typedCommandName(prompt)
      if (typed && !BUILTIN_COMMANDS.has(typed))
        ev.skills = [{ name: cut(typed, LIVE_LIMITS.skill), by: 'user' }]
      return ev
    }
    case 'PreToolUse': {
      const name = shortLine(input.tool_name, LIVE_LIMITS.tool_name)
      const ev = name ? baseEvent(ctx, input, 'tool', true) : undefined
      if (!ev || !name) return undefined
      const ti = obj(input.tool_input)
      const target = toolTarget(name, ti, ctx.root, str(input.cwd) ?? ctx.root)
      ev.tool = target ? { name, target } : { name }
      if (agent) ev.agent = agent
      const skills = toolSkills(name, ti)
      if (skills.length > 0) ev.skills = skills
      // SessionStart rarely names the model: until one is known, the first tool calls look for it in the transcript
      if (!agent && knownModel(ctx, ev.session_id) === undefined) {
        const model = transcriptModel(str(input.transcript_path))
        if (model) {
          rememberModel(ctx, ev.session_id, model)
          ev.model = model
        }
      }
      return ev
    }
    case 'SubagentStop': {
      const ev = agent ? baseEvent(ctx, input, 'agent_stop', true) : undefined
      if (!ev || !agent) return undefined
      ev.agent = agent
      return ev
    }
    case 'SessionEnd':
      return baseEvent(ctx, input, 'session_end', true)
    case 'Notification':
      // the session stands still until the user answers: Stop does not run for it (nor after an interrupted turn)
      return waitsForUser(input) ? baseEvent(ctx, input, 'waiting', true) : undefined
    default:
      return undefined
  }
}

/** The SessionStart hook's own event: the model when the input names it, else the one this process had before. */
export function sessionStartEvent(ctx: Ctx, input: Input): LiveEvent | undefined {
  const ev = baseEvent(ctx, input, 'session_start', false)
  if (!ev) return undefined
  let model = inputModel(input.model)
  if (model) rememberModel(ctx, ev.session_id, model)
  // a new process: whatever an earlier process with this pid left behind is not its model
  else if ((str(input.source) ?? 'startup') === 'startup') rememberModel(ctx, ev.session_id, undefined)
  else model = knownModel(ctx, ev.session_id)
  if (model) ev.model = model
  return ev
}

/** The Stop hook's own event: the turn ended; the transcript's newest model also catches a `/model` switch. */
export function turnEndEvent(ctx: Ctx, input: Input): LiveEvent | undefined {
  const ev = baseEvent(ctx, input, 'turn_end', false)
  if (!ev) return undefined
  const known = knownModel(ctx, ev.session_id)
  const model = transcriptModel(str(input.transcript_path)) ?? known
  if (model && model !== known) rememberModel(ctx, ev.session_id, model)
  if (model) ev.model = model
  if (input.stop_hook_active === true) ev.continued = true
  return ev
}

// ---- sending ---------------------------------------------------------------------------------------

/** Whether this checkout reports at all: set up for Spoor, logged in, and able to authenticate. Read-only logins do. */
export function canReport(ctx: Ctx): boolean {
  return ctx.initialized && !ctx.optedOut && authProblem(ctx) === undefined
}

/** Post one event. Never throws and prints nothing; a failure only writes the pause file. */
export async function sendLive(ctx: Ctx, ev: LiveEvent, timeoutMs = LIVE_SEND_TIMEOUT_MS): Promise<void> {
  try {
    const now = ctx.rt.now()
    if (livePausedUntil(ctx.root, now, URGENT_EVENTS.has(ev.event))) return
    const client = createClient({
      repoRoot: ctx.root,
      now: ctx.rt.now,
      server: ctx.server ?? '',
      userAgent: USER_AGENT,
      breaker: 'off',
      ...(ctx.token ? { token: ctx.token } : {}),
    })
    const r = await api<unknown>(client, 'POST', projectPath(ctx, '/api/live'), { body: ev, timeoutMs })
    if (r.kind === 'ok') return
    if (r.kind === 'error') {
      if (r.status === 404 || r.code === 'live_disabled') pauseLive(ctx.root, now + LIVE_PAUSE_LONG_MS)
      else if (r.status === 403 || r.status === 429) pauseLive(ctx.root, now + LIVE_PAUSE_SHORT_MS)
      return
    }
    // network error, timeout, 5xx, 401
    pauseLive(ctx.root, now + LIVE_PAUSE_SHORT_MS)
  } catch {
    // reporting never breaks a hook
  }
}

/**
 * This process is the `npx` fallback of the SessionStart hook (npm names its command in the environment): the
 * teammate has no `spoor` on PATH, so every other Spoor hook of the block, the reporter included, exits at once.
 */
export const runsThroughNpx = (ctx: Ctx): boolean => ctx.rt.env.npm_command === 'exec'

/**
 * Send the event of the SessionStart or Stop hook next to the hook's own work: the promise is parked on the context
 * and the hook runner waits for it only after the hook's output is written. `turn_end` passes a short pause
 * (`URGENT_EVENTS`); `sendLive` decides, the check here only saves building an event nobody sends.
 */
export function reportInProcess(ctx: Ctx, event: 'session_start' | 'turn_end', input: Input): void {
  try {
    if (!canReport(ctx) || livePausedUntil(ctx.root, ctx.rt.now(), URGENT_EVENTS.has(event))) return
    // a start that no turn end and no session end can follow would stay on the page as a live, idle session
    if (event === 'session_start' && runsThroughNpx(ctx)) return
    const ev = event === 'session_start' ? sessionStartEvent(ctx, input) : turnEndEvent(ctx, input)
    if (ev) ctx.pending.push(sendLive(ctx, ev))
  } catch {
    // reporting never breaks a hook
  }
}

/** `spoor hook report`. Always returns no output. */
export async function hookReport(ctx: Ctx, input: Input, deadline: Deadline): Promise<string> {
  if (!canReport(ctx)) return ''
  const ev = reportEvent(ctx, input)
  if (ev) await sendLive(ctx, ev, Math.min(LIVE_SEND_TIMEOUT_MS, deadline.cap(LIVE_SEND_TIMEOUT_MS, 100)))
  return ''
}

/** `.claude/settings.json` holds the reporter's hook block (`spoor init` of this version wrote it). */
export function reportHooksInstalled(root: string): boolean {
  return (readText(join(root, '.claude', 'settings.json')) ?? '').includes('spoor hook report')
}

export const LIVE_NOT_REPORTED = 'activity not reported (run spoor init)'
