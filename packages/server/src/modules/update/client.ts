/**
 * The server's client of the optional `updater` compose service (src/updater, operations.md section 7): four
 * calls over the internal network, `Authorization: Bearer <SPOOR_UPDATER_SECRET>`. Bound as `ports.updater` in
 * src/runtime.ts; without the secret the port is `NO_UPDATER` and nothing is ever sent.
 *
 * - The only things sent are the version (`x.y.z`) and the run's UUID.
 * - Every call has a timeout, reads at most 8 KiB and validates the answer; anything else is an `UpdaterError`.
 *   The updater's raw text never travels further: only its fixed codes do, cut to a safe character set.
 * - `status()` checks the protocol: an updater that speaks another one is `outdated`.
 */
import { trimEndChar } from '@spoor/shared'
import { z } from 'zod'
import { UpdaterError, type UpdaterPort, type UpdaterRun } from '../../ports.js'

/** The updater protocol this server speaks (`protocol` of `GET /v1/status`). */
export const UPDATER_PROTOCOL = 1
/** `GET /v1/status` and `POST /v1/preflight`. */
export const UPDATER_TIMEOUT_MS = 5000
/** `POST /v1/pull` and `/v1/apply` run the updater's checks (and start a container) before they answer. */
export const UPDATER_START_TIMEOUT_MS = 30_000
const MAX_BODY_BYTES = 8192

/** One of the updater's fixed codes: lower-case words, never free text. */
const code = z
  .string()
  .max(64)
  .regex(/^[a-z0-9_]+$/)
const stamp = z.string().max(40)

const runSchema = z.object({
  update_id: z.uuid(),
  from: z.string().max(64),
  to: z.string().max(32),
  phase: code,
  error_code: code.optional(),
  warnings: z.array(code).max(8).optional(),
  started_at: stamp,
  deadline_at: stamp.optional(),
  finished_at: stamp.optional(),
})
const statusSchema = z.object({
  protocol: z.number().int(),
  updater_version: z.string().max(64),
  run: runSchema.nullable(),
})
const preflightSchema = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), reason: code }),
])
const startedSchema = z.object({ run: runSchema })
const errorSchema = z.object({ error: code, reason: code.optional() })

export interface UpdaterClientOptions {
  /** `SPOOR_UPDATER_URL`, e.g. `http://updater:8765`. */
  url: string
  secret: string
  fetch?: typeof fetch
  timeoutMs?: number
  startTimeoutMs?: number
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw new UpdaterError('failed', 'response_too_large')
    }
    parts.push(value)
  }
  return Buffer.concat(parts).toString('utf8')
}

const pickRun = (r: z.infer<typeof runSchema>): UpdaterRun => ({ ...r })

export function createUpdaterClient(o: UpdaterClientOptions): UpdaterPort {
  const doFetch = o.fetch ?? globalThis.fetch
  const base = trimEndChar(o.url, '/')

  async function call(method: 'GET' | 'POST', path: string, body: unknown, timeoutMs: number) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    timer.unref?.()
    let res: Response
    let text: string
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        signal: ctrl.signal,
        redirect: 'error',
        headers: {
          authorization: `Bearer ${o.secret}`,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      text = await readCapped(res)
    } catch (err) {
      if (err instanceof UpdaterError) throw err
      // refused, no such host, timeout: all the same to the caller, and the cause may name the URL
      throw new UpdaterError('unreachable')
    } finally {
      clearTimeout(timer)
    }
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      throw new UpdaterError('failed', `http_${res.status}`)
    }
    if (res.ok) return json
    const e = errorSchema.safeParse(json)
    if (!e.success) throw new UpdaterError('failed', `http_${res.status}`)
    // anything else keeps the updater's code: `unauthorized` (the two secrets differ), `busy`, `wrong_phase`
    if (res.status === 409 && e.data.error === 'refused') {
      throw new UpdaterError('refused', e.data.reason ?? 'refused')
    }
    throw new UpdaterError('failed', e.data.error)
  }

  const parsed = <T>(schema: z.ZodType<T>, json: unknown): T => {
    const r = schema.safeParse(json)
    if (!r.success) throw new UpdaterError('failed', 'bad_answer')
    return r.data
  }
  const timeoutMs = o.timeoutMs ?? UPDATER_TIMEOUT_MS
  const startTimeoutMs = o.startTimeoutMs ?? UPDATER_START_TIMEOUT_MS

  return {
    enabled: true,
    async status() {
      const s = parsed(statusSchema, await call('GET', '/v1/status', undefined, timeoutMs))
      if (s.protocol !== UPDATER_PROTOCOL) throw new UpdaterError('outdated')
      return { updater_version: s.updater_version, run: s.run ? pickRun(s.run) : null }
    },
    async preflight(version) {
      return parsed(preflightSchema, await call('POST', '/v1/preflight', { version }, timeoutMs))
    },
    async pull(version, updateId) {
      const body = { version, update_id: updateId }
      return pickRun(parsed(startedSchema, await call('POST', '/v1/pull', body, startTimeoutMs)).run)
    },
    async apply(updateId) {
      const body = { update_id: updateId }
      return pickRun(parsed(startedSchema, await call('POST', '/v1/apply', body, startTimeoutMs)).run)
    },
  }
}
