/**
 * The Claude Code hooks that print for the agent (cli-and-hooks.md section 5): SessionStart digest injection, the
 * Stop nag plus the detached drafting run, PostToolUse push on change and UserPromptSubmit prompt recall. Callers
 * wrap them in `runHook` (always exit 0). SessionStart and Stop also send their live-session event (cmd/live.ts).
 */
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import {
  agentsMdBlock,
  checkInstallBlockValues,
  claudeMdImportsAgents,
  compareStrings,
  currentAgentsBlock,
  isReleaseVersion,
  LATEST_VERSION_HEADER,
  LIVE_HEADER,
  MEMORY_MODE_HEADER,
  MEMORY_RULE,
  mcpJsonBlock,
  SERVER_VERSION_HEADER,
  settingsJsonBlock,
} from '@spoor/shared'
import { normalizeServer } from '../config.js'
import {
  api,
  authProblem,
  type Ctx,
  clientFor,
  installUrl,
  mcpUrlMismatch,
  projectPath,
  VERSION,
} from '../ctx.js'
import {
  jsonText,
  lockHolder,
  logRun,
  oncePerDay,
  readJsonObject,
  readText,
  repoFileTarget,
  sha256,
  spoorDir,
  writeAtomic,
} from '../fsutil.js'
import { gitAnchors, gitDiffNames, gitHead, gitStatusPaths, isNoisePath, mtimeMs } from '../git.js'
import { offlineUntil } from '../http.js'
import { importRunning, unfinishedImportPaths, unfinishedImports } from '../import-queue.js'
import { fileList, localMemoryLines, pullLocalMemory } from '../local-memory.js'
import {
  classify,
  orphans,
  PUSH_TIMEOUT_MS,
  pushFile,
  replayPending,
  repoRelative,
  sweepMirror,
} from '../mirror.js'
import type { Deadline } from '../runtime.js'
import { mergeMcpJson, mergeSettingsJson } from '../settings-files.js'
import { addPending, type Drafted, readState, type State, updateState } from '../state.js'
import { padAdr } from '../writeback.js'
import { contextQuery, latestLines } from './info.js'
import {
  applyLiveHeader,
  fallBackToV1,
  liveSessionHeaders,
  liveSessionId,
  rememberServerVersion,
  reportInProcess,
  timelineHooksInstalled,
} from './live.js'
import { autoInit, autoInitEnabled } from './setup.js'

export const SESSION_START_DEADLINE_MS = 7000
export const STOP_DEADLINE_MS = 6000
export const POST_TOOL_USE_DEADLINE_MS = 8000
export const USER_PROMPT_SUBMIT_DEADLINE_MS = 3000
export const OUTPUT_MAX = 9500
const MARKER_MAX_AGE_MS = 14 * 24 * 3600 * 1000
const NO_MARKER_WINDOW_MS = 6 * 3600 * 1000

export type HookInput = Record<string, unknown>

export function parseHookInput(text: string): HookInput {
  try {
    const v = JSON.parse(text)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as HookInput) : {}
  } catch {
    return {}
  }
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined)

/** File-name-safe session id (Claude Code uses uuids; anything else is hashed). */
export function sessionKey(id: string | undefined): string | undefined {
  if (!id) return undefined
  return /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id : sha256(id).slice(0, 32)
}

const sessionDir = (ctx: Ctx) => join(spoorDir(ctx.root), 'session')

/** Handles at the start of digest and recall lines: `m12`, `d3~`, `L2`, `K5`, `ADR-0007`, `S:m4`. */
const HANDLE_LINE_RE = /^((?:S:)?(?:[mdLK]\d+|ADR-\d+))~?(?= )/gm
/** At most this many handles are remembered per session (and sent as `exclude`). */
const SHOWN_MAX = 300

/** Handles named by the lines of a digest or a recall answer. */
export function handlesIn(text: string): string[] {
  return [...text.matchAll(HANDLE_LINE_RE)].map((m) => m[1] as string)
}

const shownPath = (ctx: Ctx, key: string) => join(sessionDir(ctx), `${key}.shown`)

/** Handles this session's context already holds (from the digest and earlier recalls). */
function readShown(ctx: Ctx, key: string): string[] {
  try {
    const v: unknown = JSON.parse(readText(shownPath(ctx, key)) ?? '[]')
    return Array.isArray(v) ? v.filter((h): h is string => typeof h === 'string') : []
  } catch {
    return []
  }
}

function addShown(ctx: Ctx, key: string, handles: string[], reset = false): void {
  try {
    const all = [...new Set([...(reset ? [] : readShown(ctx, key)), ...handles])].slice(-SHOWN_MAX)
    mkdirSync(sessionDir(ctx), { recursive: true })
    writeAtomic(shownPath(ctx, key), JSON.stringify(all))
  } catch {
    // without the list a recall may repeat an item: harmless
  }
}

interface Marker {
  started_at: string
  head: string | null
  source: string
}

function readMarker(ctx: Ctx, key: string): Marker | undefined {
  try {
    const m = readJsonObject(join(sessionDir(ctx), `${key}.json`))
    return typeof m.started_at === 'string' ? (m as unknown as Marker) : undefined
  } catch {
    return undefined
  }
}

function sweepOldMarkers(ctx: Ctx): void {
  try {
    const dir = sessionDir(ctx)
    for (const n of readdirSync(dir)) {
      const p = join(dir, n)
      try {
        if (ctx.rt.now() - statSync(p).mtimeMs > MARKER_MAX_AGE_MS) unlinkSync(p)
      } catch {
        // raced with another session
      }
    }
  } catch {
    // no directory yet
  }
}

/** Cut at a line boundary to at most `max` characters. */
export function cutOutput(text: string, max = OUTPUT_MAX): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const nl = cut.lastIndexOf('\n')
  return nl > 0 ? cut.slice(0, nl + 1) : cut
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)

/** Drafted ADR files not announced yet whose file still exists (a human has not deleted or moved them). */
function newDrafts(ctx: Ctx, state: State): [string, Drafted][] {
  return Object.entries(state.drafted).filter(
    ([, d]) => d.announced !== true && d.adr !== undefined && existsSync(join(ctx.root, d.path)),
  )
}

/** Status lines shown before the digest: open push conflicts, a foreign `.mcp.json` URL, new drafts, orphans. */
export function statusLines(ctx: Ctx): string[] {
  const state = readState(ctx.root)
  const lines: string[] = []
  const c = state.conflicts
  if (c.length > 0) {
    const list = c.map((x) => `${x.path} (${x.handle})`).join(', ')
    lines.push(
      `Spoor: ${c.length} repo ${plural(c.length, 'file', 'files')} not pushed because ${plural(c.length, 'it was', 'they were')} edited in the Spoor web UI: ${list}. Ask the user to resolve ${plural(c.length, 'it', 'them')}.`,
    )
  }
  const mismatch = mcpUrlMismatch(ctx)
  if (mismatch) lines.push(`Spoor: warning: ${mismatch}. Tell the user before using the spoor tools.`)
  const drafts = newDrafts(ctx, state)
  if (drafts.length > 0) {
    const list = drafts
      .map(
        ([, d]) =>
          `${d.path}${d.adr ? ` (${d.adr})` : ''}${d.fallback ? ' [fallback template: needs writing]' : ''}`,
      )
      .join(', ')
    lines.push(
      `Spoor: ${drafts.length} ADR ${plural(drafts.length, 'draft was', 'drafts were')} written from recorded decisions and ${plural(drafts.length, 'waits', 'wait')} for a human to accept (status: proposed): ${list}. Tell the user.`,
    )
  }
  const o = orphans(ctx, state)
  if (o.length > 0) {
    const list = o.map((x) => `${x.base.path} (${x.base.handle ?? x.id})`).join(', ')
    lines.push(
      `Spoor: ${o.length} mirrored ${plural(o.length, 'file was', 'files were')} deleted or renamed: ${list}. Ask the user to retire ${plural(o.length, 'it', 'them')} in the web UI.`,
    )
  }
  try {
    for (const u of unfinishedImports(ctx.root))
      lines.push(
        `Spoor: an import of this repo is unfinished (${u.remaining} of ${u.total} files remaining). Ask the user to run spoor ${u.kind === 'adr' ? 'adr' : 'docs'} import.`,
      )
  } catch {
    // a broken queue file must not break the digest
  }
  return lines
}

/**
 * Section 5.1 step 5a (ADR-0015): the repo's `AGENTS.md` must hold the block `spoor init` writes for the project's
 * memory mode, and `CLAUDE.md` must import it. When it does not, the agent is told to ask for `spoor init` and, for an
 * exclusive project, gets the memory rule for this session. Read-only: a hook never edits committed files.
 */
export function agentsLines(ctx: Ctx, exclusive: boolean): string[] {
  const agents = repoFileTarget(ctx.root, 'AGENTS.md')
  const claude = repoFileTarget(ctx.root, 'CLAUDE.md')
  const blockOk =
    agents !== undefined && currentAgentsBlock(readText(agents) ?? '') === agentsMdBlock(exclusive)
  const importOk =
    claude !== undefined && (claude === agents || claudeMdImportsAgents(readText(claude) ?? ''))
  if (blockOk && importOk) return []
  const what = [
    ...(blockOk ? [] : ['AGENTS.md has no current Spoor block']),
    ...(importOk ? [] : ['CLAUDE.md does not import AGENTS.md']),
  ].join(' and ')
  return [
    `Spoor: ${what}; ask the user to run spoor init.`,
    ...(exclusive ? [`Spoor: until then: ${MEMORY_RULE}`] : []),
  ]
}

/**
 * Section 5.1 step 9: the CLI is installed globally and does not update itself, so the digest says when its version
 * differs from the server's (the version install.md pins). Silent for an older server without the header and for a
 * source build (`0.0.0`) on either side.
 */
export function versionLines(cli: string, server: string | null | undefined, auto = false): string[] {
  if (!server || server === cli || !isReleaseVersion(server) || !isReleaseVersion(cli)) return []
  const then = auto
    ? '; the next session then runs spoor init by itself (it updates the version the hooks pin).'
    : ', then spoor init (it updates the version the hooks pin).'
  return [
    `Spoor: the spoor CLI is ${cli} but the server is ${server}; ask the user to run npm i -g spoor-memory@${server}${then}`,
  ]
}

/** JSON text with object keys sorted, so two objects compare equal whatever order their keys were written in. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object')
    return `{${Object.keys(v)
      .sort(compareStrings)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`
  return JSON.stringify(v)
}

/**
 * Section 5.1 step 9b: the committed files `spoor init` writes are from an older init. The hook renders the same
 * blocks init would, from SPOOR_URL, the project and the server's version, and merges them into `.claude/settings.json`
 * and `.mcp.json` in memory; when the result differs from the file, init would change it (new hooks, a new pinned
 * version), so the agent is told to ask for `spoor init`. Read-only: a hook never edits committed files. Only when the
 * CLI and the server run the same release (otherwise the version line already asks for init), and silent for a file
 * that is missing or not valid JSON.
 */
export function initLines(ctx: Ctx, cli: string, server: string | null | undefined): string[] {
  if (!server || server !== cli || !isReleaseVersion(server) || !ctx.server || !ctx.project) return []
  let values: ReturnType<typeof checkInstallBlockValues>
  try {
    values = checkInstallBlockValues({
      server: normalizeServer(ctx.server),
      slug: ctx.project,
      version: server,
    })
  } catch {
    return []
  }
  const files: [string, (cur: Record<string, unknown>) => Record<string, unknown>][] = [
    [
      '.claude/settings.json',
      (cur) => mergeSettingsJson(cur, settingsJsonBlock(values, { recall: ctx.repo.recall.enabled })),
    ],
    ['.mcp.json', (cur) => mergeMcpJson(cur, mcpJsonBlock(values))],
  ]
  const stale: string[] = []
  for (const [rel, merge] of files) {
    const path = join(ctx.root, rel)
    if (!existsSync(path)) continue
    try {
      const cur = readJsonObject(path)
      if (canonical(merge(cur)) !== canonical(cur)) stale.push(rel)
    } catch {
      // invalid JSON: spoor init would refuse it too; nothing useful to say here
    }
  }
  if (stale.length === 0) return []
  return [
    `Spoor: ${stale.join(' and ')} ${stale.length === 1 ? 'is' : 'are'} from an older spoor init (hooks or settings of ${server} are missing); ask the user to run spoor init to update ${stale.length === 1 ? 'it' : 'them'} (it takes effect in the next session).`,
  ]
}

function sessionNotice(
  ctx: Ctx,
  kind: 'unreachable' | 'rejected' | 'not_configured' | 'error',
  detail?: string,
): string {
  switch (kind) {
    case 'unreachable':
      return 'Spoor: server unreachable, memory not loaded this session.'
    case 'rejected':
      return `Spoor: token rejected by ${ctx.server ?? 'the server'} (401), memory not loaded this session. Ask the user to run spoor login.`
    case 'not_configured':
      return 'Spoor: not configured for this repo, memory not loaded this session. Ask the user to run spoor login.'
    case 'error':
      return `Spoor: the server answered ${detail ?? 'an error'}, memory not loaded this session.`
  }
}

/** Section 5.1. Returns what goes to stdout (plain text). */
export async function sessionStart(ctx: Ctx, input: HookInput, deadline: Deadline): Promise<string> {
  const source = str(input.source) ?? 'startup'
  // the live-session event goes out next to everything below (also for a resumed session); it prints nothing
  reportInProcess(ctx, 'session_start', input)
  if (ctx.optedOut) {
    if (!oncePerDay(ctx.root, 'opt-out', ctx.rt.now())) return ''
    const url = installUrl(ctx)
    return url
      ? `Spoor memory is set up for this repo but not for you; see ${url}\n`
      : 'Spoor memory is set up for this repo but not for you; run spoor login.\n'
  }
  if (source === 'resume' || source === 'fork') return ''

  // 3. session marker
  const key = sessionKey(str(input.session_id))
  sweepOldMarkers(ctx)
  if (key) {
    const exists = readMarker(ctx, key) !== undefined
    if (!(source === 'compact' && exists)) {
      try {
        mkdirSync(sessionDir(ctx), { recursive: true })
        const marker: Marker = {
          started_at: new Date(ctx.rt.now()).toISOString(),
          head: await gitHead(ctx.root, deadline.cap(1000)),
          source,
        }
        writeAtomic(join(sessionDir(ctx), `${key}.json`), jsonText(marker))
      } catch (e) {
        logRun(ctx.root, `session-start: marker not written (${(e as Error).message})`, ctx.rt.now())
      }
    }
  }

  const problem = authProblem(ctx)
  let main: string
  let answered = false
  let agents: string[] = []
  let version: string[] = []
  let update: string[] = []
  const memory: string[] = []
  if (problem) {
    logRun(ctx.root, problem, ctx.rt.now())
    main = sessionNotice(ctx, 'not_configured')
  } else if (offlineUntil({ repoRoot: ctx.root, now: ctx.rt.now })) {
    main = sessionNotice(ctx, 'unreachable')
  } else {
    // 4. anchors from git
    const files = await gitAnchors(ctx.root, ctx.repo.context.max_files, deadline.cap(2000), ctx.rt.now)
    // 5. digest
    const client = clientFor(ctx, { breaker: 'check' })
    const r = await api<unknown>(client, 'GET', projectPath(ctx, `/api/context${contextQuery({ files })}`), {
      timeoutMs: deadline.cap(4000),
      headers: liveSessionHeaders(input),
    })
    if (r.kind === 'ok') {
      answered = true
      // an older server sends no header: its projects are exclusive by default
      const exclusive = r.headers?.get(MEMORY_MODE_HEADER) !== 'shared'
      const serverVersion = r.headers?.get(SERVER_VERSION_HEADER)
      agents = agentsLines(ctx, exclusive)
      version = versionLines(VERSION, serverVersion, autoInitEnabled(ctx.rt.env))
      let older = initLines(ctx, VERSION, serverVersion)
      // 9c. what these lines would ask for, the hook does itself; they stay when it could not
      let lateHooks = false
      if (agents.length > 0 || older.length > 0) {
        const hadTimeline = timelineHooksInstalled(ctx.root)
        const ran = await autoInit(ctx, VERSION, serverVersion, exclusive)
        if (ran.length > 0) {
          lateHooks = !hadTimeline && timelineHooksInstalled(ctx.root)
          agents = agentsLines(ctx, exclusive)
          older = initLines(ctx, VERSION, serverVersion)
          version.push(...ran)
        }
      }
      version.push(...older)
      update = latestLines(r.headers?.get(SERVER_VERSION_HEADER), r.headers?.get(LATEST_VERSION_HEADER))
      // `live.enabled` of the project: off pauses the reporter for an hour, on ends a pause (older servers: no header)
      // (a pause that held this session's start back is over: send it now)
      // and the server version, which tells the reporter processes whether the server takes wire v:2 (0.11)
      rememberServerVersion(ctx, serverVersion, liveSessionId(input))
      // Claude Code read the hooks before init wrote the timeline ones: this session has a card, the next a timeline
      const sid = liveSessionId(input)
      if (lateHooks && sid) fallBackToV1(ctx, sid)
      if (applyLiveHeader(ctx, r.headers?.get(LIVE_HEADER))) reportInProcess(ctx, 'session_start', input)
      if (update.length > 0 && !oncePerDay(ctx.root, 'update', ctx.rt.now())) update = []
      const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body)
      main = text.endsWith('\n') ? text.slice(0, -1) : text
      // prompt recall leaves out what this digest already shows (a new digest after clear or compact starts over)
      if (key && ctx.repo.recall.enabled) addShown(ctx, key, handlesIn(text), true)
      // 6. queue replay and mirror sweep in the time left (marked automatic: not the agent's own recording);
      // skipped while an import runs in this checkout, so the two never overlap on the server
      const auto = clientFor(ctx, { breaker: 'check', auto: true })
      try {
        if (!importRunning(ctx.root, ctx.rt.now())) {
          if (!deadline.expired(1000)) await replayPending(ctx, auto, deadline)
          // local memory files kept in sync (ADR-0036): take what is newer in Spoor before the sweep pushes
          if (!deadline.expired(1500)) {
            const pulled = (await pullLocalMemory(ctx, auto, { deadline })).pulled
            if (pulled.length > 0)
              memory.push(
                `Spoor: ${fileList(pulled)} ${pulled.length === 1 ? 'was' : 'were'} updated from Spoor (edited there since the last sync).`,
              )
          }
          if (!deadline.expired(1000)) await sweepMirror(ctx, auto, deadline)
        }
      } catch (e) {
        logRun(ctx.root, `session-start: sweep failed (${(e as Error).message})`, ctx.rt.now())
      }
    } else if (r.kind === 'unauthorized') main = sessionNotice(ctx, 'rejected')
    else if (r.kind === 'error') main = sessionNotice(ctx, 'error', `${r.status} ${r.code}`)
    else main = sessionNotice(ctx, 'unreachable')
    if (!answered) logRun(ctx.root, main, ctx.rt.now())
  }
  const status = statusLines(ctx)
  // 5b. memory files from before Spoor that nobody decided about (at most once a day)
  const local = localMemoryLines(ctx)
  if (local.length > 0 && oncePerDay(ctx.root, 'local-memory', ctx.rt.now())) memory.push(...local)
  const announced = newDrafts(ctx, readState(ctx.root)).map(([h]) => h)
  if (announced.length > 0)
    await updateState(ctx.root, (s) => {
      for (const h of announced) {
        const d = s.drafted[h]
        if (d) d.announced = true
      }
    })
  const out = [...status, ...memory, ...agents, ...version, ...update, main].join('\n')
  return cutOutput(`${out}\n`)
}

/**
 * Section 5.4 (ADR-0037): prompt recall. For a prompt long enough to mean something, ask the server for the few
 * items that clearly match it and print them (plain stdout becomes context). Silent on every failure, and it never
 * trips the circuit breaker: a slow answer here must not switch the other hooks off.
 */
export async function userPromptSubmit(ctx: Ctx, input: HookInput, deadline: Deadline): Promise<string> {
  const cfg = ctx.repo.recall
  if (!cfg.enabled || ctx.optedOut || authProblem(ctx)) return ''
  const prompt = (str(input.prompt) ?? '').trim()
  // commands, shell escapes and short answers ("yes, go on") carry no topic
  if (prompt.length < cfg.min_chars || /^[/!#]/.test(prompt) || prompt.split(/\s+/).length < 4) return ''
  if (offlineUntil({ repoRoot: ctx.root, now: ctx.rt.now })) return ''
  const key = sessionKey(str(input.session_id))
  const params = new URLSearchParams({ query: prompt.slice(0, 500), limit: String(cfg.max_items) })
  if (cfg.min_cos !== undefined) params.set('min_cos', String(cfg.min_cos))
  const shown = key ? readShown(ctx, key) : []
  if (shown.length > 0) params.set('exclude', shown.join(','))
  const r = await api<unknown>(
    clientFor(ctx, { breaker: 'off', auto: true }),
    'GET',
    projectPath(ctx, `/api/recall?${params.toString()}`),
    { timeoutMs: deadline.cap(2000), headers: liveSessionHeaders(input) },
  )
  if (r.kind !== 'ok' || typeof r.body !== 'string' || r.body.trim() === '') return ''
  const text = cutOutput(r.body.endsWith('\n') ? r.body : `${r.body}\n`, 2000)
  if (key) addShown(ctx, key, handlesIn(text))
  return text
}

/** Files changed in this session (section 5.2 step 2.1): mirrored files and noise excluded. */
export async function sessionChangedFiles(
  ctx: Ctx,
  sessionId: string | undefined,
  timeoutMs = 2000,
): Promise<string[]> {
  const key = sessionKey(sessionId)
  const marker = key ? readMarker(ctx, key) : undefined
  const startedMs = marker ? Date.parse(marker.started_at) : ctx.rt.now() - NO_MARKER_WINDOW_MS
  const out = new Set<string>()
  const keep = (p: string) => !isNoisePath(p) && classify(ctx, p) === undefined
  for (const p of await gitStatusPaths(ctx.root, timeoutMs)) {
    if (!keep(p)) continue
    const m = mtimeMs(join(ctx.root, p))
    if (m !== undefined && m > startedMs) out.add(p)
  }
  if (marker?.head) {
    const head = await gitHead(ctx.root, 1000)
    if (head && head !== marker.head)
      for (const p of await gitDiffNames(ctx.root, `${marker.head}..HEAD`, timeoutMs)) if (keep(p)) out.add(p)
  }
  return [...out]
}

export function nagReason(changed: string[]): string {
  const shown = changed.slice(0, 2)
  const more = changed.length - shown.length
  const list = more > 0 ? `${shown.join(', ')}, +${more} more` : shown.join(', ')
  return `Spoor: this session changed files (${list}) but nothing was recorded in Spoor. If you made or confirmed a lasting decision, call spoor_decide; for durable facts call spoor_remember. If there is nothing worth recording, say so in one sentence and stop. This reminder appears once per session.`
}

/** Section 5.2. Returns stdout: the block JSON, or empty. */
/** The token was a read-only (viewer) token at login: it cannot record anything, so no nag and no drafting. */
export function readOnlyLogin(ctx: Ctx): boolean {
  const login = readState(ctx.root).login
  return login?.role === 'viewer' && !!ctx.token && ctx.token.startsWith(login.prefix)
}

export async function stop(ctx: Ctx, input: HookInput, deadline: Deadline): Promise<string> {
  // the turn ended: the live-session event, also for a read-only login (which gets no nag and no drafting)
  reportInProcess(ctx, 'turn_end', input)
  if (ctx.optedOut || authProblem(ctx) || readOnlyLogin(ctx)) return ''
  const sid = str(input.session_id)
  const key = sessionKey(sid)
  const breakerOpen = offlineUntil({ repoRoot: ctx.root, now: ctx.rt.now }) > 0
  const nagged = key ? existsSync(join(sessionDir(ctx), `${key}.nagged`)) : true
  if (input.stop_hook_active !== true && !breakerOpen && !nagged && key) {
    const changed = await sessionChangedFiles(ctx, sid, deadline.cap(2000))
    if (changed.length > 0) {
      const marker = readMarker(ctx, key)
      const since = marker?.started_at ?? new Date(ctx.rt.now() - NO_MARKER_WINDOW_MS).toISOString()
      const r = await api<{ writes?: number }>(
        clientFor(ctx, { breaker: 'check' }),
        'GET',
        projectPath(ctx, `/api/activity?since=${encodeURIComponent(since)}`),
        { timeoutMs: deadline.cap(3000) },
      )
      if (r.kind === 'ok' && typeof r.body?.writes === 'number' && r.body.writes === 0) {
        try {
          mkdirSync(sessionDir(ctx), { recursive: true })
          writeAtomic(join(sessionDir(ctx), `${key}.nagged`), new Date(ctx.rt.now()).toISOString())
        } catch {
          return '' // without the marker a nag could repeat: stay silent instead
        }
        return `${JSON.stringify({ decision: 'block', reason: nagReason(changed) })}\n`
      }
    }
  }
  maybeSpawnDraft(ctx, sid)
  return ''
}

/** Section 5.2 step 3: start `spoor adr draft` detached when drafting is enabled and nobody holds the lock. */
export function maybeSpawnDraft(ctx: Ctx, sid: string | undefined): boolean {
  const d = ctx.repo.draft
  if (!d.enabled) return false
  if (ctx.rt.env.CI && !d.in_ci) return false
  if (offlineUntil({ repoRoot: ctx.root, now: ctx.rt.now })) return false
  if (lockHolder(join(spoorDir(ctx.root), 'draft.lock')) !== undefined) return false
  const args = ['adr', 'draft', '--background']
  if (sid) args.push('--session', sid)
  try {
    ctx.rt.spawnDetached(args, { cwd: ctx.root, env: ctx.rt.env })
    return true
  } catch (e) {
    logRun(ctx.root, `stop: drafting not started (${(e as Error).message})`, ctx.rt.now())
    return false
  }
}

export function conflictContext(handle: string): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: `Spoor: ${handle} was edited in the Spoor web UI after the last push, so this file change was NOT pushed. Tell the user that the file and Spoor now differ and that they need to resolve it themselves; do not try to resolve it.`,
    },
  })
}

export function renumberContext(from: number, to: number, path: string): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: `Spoor: ADR number ${padAdr(from)} was already taken; the file was renamed to ${path} (adr: ${to}). Use the new path from now on.`,
    },
  })
}

/** Section 5.3. Returns stdout (empty unless a conflict or a renumber needs the agent's attention). */
export async function postToolUse(ctx: Ctx, input: HookInput, deadline: Deadline): Promise<string> {
  const tool = str(input.tool_name)
  if (tool !== 'Write' && tool !== 'Edit') return ''
  const ti = (input.tool_input ?? {}) as Record<string, unknown>
  const tr = (input.tool_response ?? {}) as Record<string, unknown>
  const filePath = str(ti.file_path) ?? str(tr.filePath)
  if (!filePath) return ''
  const rel = repoRelative(ctx.root, filePath, str(input.cwd) ?? ctx.root)
  if (!rel) return ''
  const kind = classify(ctx, rel)
  if (!kind) return ''
  if (ctx.optedOut || authProblem(ctx)) return ''
  if (offlineUntil({ repoRoot: ctx.root, now: ctx.rt.now })) {
    await updateState(ctx.root, (s) => addPending(s, kind, rel, ctx.rt.now()))
    return ''
  }
  // an import runs in this checkout: queue the file (the import sends the latest content of the files it planned);
  // a file of an unfinished import is queued too: the import resumes it with reserve_above, not a push of its own
  if (importRunning(ctx.root, ctx.rt.now()) || unfinishedImportPaths(ctx.root, ctx.rt.now()).has(rel)) {
    await updateState(ctx.root, (s) => addPending(s, kind, rel, ctx.rt.now()))
    return ''
  }
  const client = clientFor(ctx, { breaker: 'check' })
  const out = await pushFile(ctx, client, kind, rel, { timeoutMs: deadline.cap(PUSH_TIMEOUT_MS) })
  switch (out.kind) {
    case 'conflict':
      return `${conflictContext(out.handle)}\n`
    case 'pushed': {
      for (const n of out.notes) logRun(ctx.root, `post-tool-use: ${n}`, ctx.rt.now())
      if (!deadline.expired(1500))
        await replayPending(ctx, clientFor(ctx, { breaker: 'check', auto: true }), deadline)
      if (out.renumbered) return `${renumberContext(out.renumbered.from, out.renumbered.to, out.path)}\n`
      return ''
    }
    case 'error':
      logRun(
        ctx.root,
        `post-tool-use: ${rel}: ${out.code}${out.message ? `: ${out.message}` : ''}`,
        ctx.rt.now(),
      )
      return ''
    case 'unauthorized':
      logRun(ctx.root, `spoor: token rejected by ${ctx.server ?? ''} (401). Run: spoor login`, ctx.rt.now())
      return ''
    default:
      return ''
  }
}
