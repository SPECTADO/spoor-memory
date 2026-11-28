/**
 * Entry of the `updater` compose service and of its one-shot worker (`dist/updater.js`, same image as the app).
 *
 *   node dist/updater.js                              the long-lived updater (HTTP on 8765)
 *   node dist/updater.js worker <update_id> [resume]  the worker, started by the updater from the new image
 *
 * This is the only process that holds the Docker socket. It does not import the server's `config.ts`: it knows
 * nothing about the database, and reads three variables of its own. Port, state directory and timeouts are
 * constants. Logs are JSON lines on stdout holding only our own words: never the app's environment, a create
 * body or an Engine error text.
 */
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { hostname } from 'node:os'
import { VERSION } from '../version.js'
import { type ContainerInspect, DEFAULT_SOCKET, Docker } from './engine.js'
import { Updater } from './server.js'
import { StateStore } from './state.js'
import { type Healthz, type Logger, runWorker, TIMINGS, UPDATER_PORT } from './worker.js'

export const STATE_DIR = '/state'
export const DEFAULT_SERVICE = 'app'
export const DEFAULT_REPO = 'ghcr.io/spectado/spoor-memory'
export const MIN_SECRET_LENGTH = 32

type Env = Record<string, string | undefined>

export class UpdaterConfigError extends Error {}

/** `SPOOR_UPDATER_SECRET` or `SPOOR_UPDATER_SECRET_FILE` (not both), at least 32 characters. Never echoed. */
export function readSecret(env: Env): string {
  const direct = env.SPOOR_UPDATER_SECRET ?? ''
  const file = env.SPOOR_UPDATER_SECRET_FILE ?? ''
  if (direct && file)
    throw new UpdaterConfigError(
      'SPOOR_UPDATER_SECRET and SPOOR_UPDATER_SECRET_FILE are both set; set only one',
    )
  let secret = direct
  if (file) {
    try {
      secret = readFileSync(file, 'utf8').replace(/\r?\n$/, '')
    } catch {
      throw new UpdaterConfigError(`SPOOR_UPDATER_SECRET_FILE: cannot read file ${file}`)
    }
  }
  if (!secret)
    throw new UpdaterConfigError(
      'SPOOR_UPDATER_SECRET is not set. The updater needs the same secret as the app (`openssl rand -hex 32`); ' +
        'without one-click update, leave the `updater` profile off.',
    )
  if (secret.length < MIN_SECRET_LENGTH)
    throw new UpdaterConfigError(`SPOOR_UPDATER_SECRET must be at least ${MIN_SECRET_LENGTH} characters`)
  return secret
}

/** Service name and image repository: the two halves of the allowlist that come from the environment. */
export function readTarget(env: Env): { service: string; repo: string } {
  const service = env.SPOOR_UPDATER_SERVICE || DEFAULT_SERVICE
  const repo = env.SPOOR_UPDATER_IMAGE_REPO || DEFAULT_REPO
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(service))
    throw new UpdaterConfigError('SPOOR_UPDATER_SERVICE is not a compose service name')
  // host[:port]/path, lowercase, no tag and no digest
  if (!/^[a-z0-9][a-z0-9.-]*(?::\d+)?(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)+$/.test(repo) || repo.length > 200)
    throw new UpdaterConfigError(
      `SPOOR_UPDATER_IMAGE_REPO must be a repository without a tag, e.g. ${DEFAULT_REPO}`,
    )
  return { service, repo }
}

export const jsonLogger =
  (write: (line: string) => void): Logger =>
  (level, msg, fields) =>
    write(`${JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields })}\n`)

const addresses = (c: ContainerInspect): string[] =>
  Object.values(c.NetworkSettings?.Networks ?? {})
    .map((n) => n.IPAddress ?? '')
    .filter(Boolean)

/** `/healthz` of the app's container, over whichever of its networks answers. Only the port is read from its env. */
export async function probeHealthz(c: ContainerInspect): Promise<Healthz | null> {
  const port = (c.Config.Env ?? []).find((e) => e.startsWith('SPOOR_PORT='))?.slice('SPOOR_PORT='.length)
  for (const ip of addresses(c)) {
    try {
      const res = await fetch(`http://${ip}:${/^\d{1,5}$/.test(port ?? '') ? port : 3000}/healthz`, {
        signal: AbortSignal.timeout(3_000),
      })
      const body = (await res.json()) as { status?: unknown; version?: unknown }
      if (typeof body.status === 'string' && typeof body.version === 'string')
        return { status: body.status, version: body.version }
    } catch {
      // not on this network, or not listening yet
    }
  }
  return null
}

/** Any HTTP answer from the refreshed updater (it has no secret-free route; a 401 is an answer). */
export async function probeUpdater(c: ContainerInspect): Promise<boolean> {
  for (const ip of addresses(c)) {
    try {
      await fetch(`http://${ip}:${UPDATER_PORT}/v1/status`, { signal: AbortSignal.timeout(3_000) })
      return true
    } catch {
      // next address
    }
  }
  return false
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export async function main(argv: string[], env: Env): Promise<void> {
  const log = jsonLogger((l) => process.stdout.write(l))
  const docker = new Docker(DEFAULT_SOCKET)
  const store = new StateStore(STATE_DIR)

  if (argv[0] === 'worker') {
    const updateId = argv[1] ?? ''
    await runWorker(
      {
        docker,
        store,
        updaterId: env.SPOOR_UPDATER_PARENT || undefined,
        log,
        now: Date.now,
        sleep,
        logRaw: (l) => process.stdout.write(`${l}\n`),
        probe: probeHealthz,
        probeUpdater,
        timings: TIMINGS,
      },
      updateId,
      argv[2] === 'resume' ? 'resume' : 'apply',
    )
    process.exit(0)
  }

  let secret: string
  let target: { service: string; repo: string }
  try {
    secret = readSecret(env)
    target = readTarget(env)
  } catch (err) {
    console.error(err instanceof UpdaterConfigError ? err.message : 'invalid updater configuration')
    process.exit(1)
  }

  const updater = new Updater({
    docker,
    store,
    secret,
    ...target,
    hostname: hostname(),
    version: VERSION,
    log,
    now: Date.now,
    sleep,
    pollMs: TIMINGS.pollMs,
  })
  const server = createServer(updater.handle)
  server.requestTimeout = 10_000
  server.listen(UPDATER_PORT, '0.0.0.0', () =>
    log('info', 'updater listening', { port: UPDATER_PORT, service: target.service, repo: target.repo }),
  )
  const stop = () => {
    updater.stop()
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 3_000).unref()
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  await updater.boot()
}
