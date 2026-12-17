/**
 * Test double of the Docker Engine API on a unix socket (never shipped: excluded in tsconfig.build.json). It
 * keeps containers, images and tags in memory, answers the calls engine.ts makes the way the real Engine does
 * (status codes, the merge of image defaults into a created container, an `error` line inside a 200 pull), and
 * records every changing call. The fixtures are real `GET /containers/{id}/json` and `/images/{name}/json`
 * output (API 1.44) of a compose-created `app` and `updater`, with host paths and secrets replaced.
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ContainerConfig, ContainerInspect, ImageInspect } from './engine.js'

const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')) as T

export const REPO = 'ghcr.io/spectado/spoor-memory'
export const appFixture = () => fixture<ContainerInspect>('app-container')
export const updaterFixture = () => fixture<ContainerInspect>('updater-container')
export const imageFixture = () => fixture<ImageInspect>('image')

/** Values of the app fixture's environment that must never show up in a state file or a log line. */
export const SECRET_VALUES = [
  'fixture-pg-password',
  'fixture-app-password',
  'fixture-admin-password',
  'fixture-updater-secret-0123456789abcdef',
]

const ZERO_TIME = '0001-01-01T00:00:00Z'

/** An image like the fixture, as another release: its own ID, digest, version label and one changed default. */
export function release(version: string, repo = REPO): ImageInspect {
  const img = imageFixture()
  const id = `sha256:${randomBytes(32).toString('hex')}`
  const cfg = img.Config as ContainerConfig
  return {
    ...img,
    Id: id,
    RepoTags: [`${repo}:${version}`],
    RepoDigests: [`${repo}@sha256:${randomBytes(32).toString('hex')}`],
    Config: {
      ...cfg,
      Env: (cfg.Env ?? []).map((e) => (e.startsWith('NODE_VERSION=') ? 'NODE_VERSION=99.0.0' : e)),
      Labels: { ...cfg.Labels, 'org.opencontainers.image.version': version },
    },
  }
}

interface Failure {
  match: RegExp
  status: number
  times: number
  skip: number
}

export class FakeEngine {
  readonly dir = mkdtempSync(join(tmpdir(), 'spoor-upd-'))
  readonly socketPath = join(this.dir, 'd.sock')
  apiVersion = '1.47'
  containers = new Map<string, ContainerInspect>()
  images = new Map<string, ImageInspect>()
  /** `repo:tag` -> image ID in the local store */
  tags = new Map<string, string>()
  /** what a pull can fetch: `repo:tag` -> image */
  registry = new Map<string, ImageInspect>()
  /** every call that changes something, as `METHOD /path?query` without the version prefix */
  calls: string[] = []
  /** bodies of `POST /containers/create`, in order */
  created: Record<string, unknown>[] = []
  /** called after a container was started */
  onStart: (c: ContainerInspect) => void = () => {}
  /** called for every changing call, before it is answered (the test's hand in the middle of a sequence) */
  onCall: (call: string) => void = () => {}
  /** a start does start the container, and is then answered 500: an Engine that was too slow to say so */
  startUnconfirmed = false
  /** what `GET /containers/{id}/logs` returns, by container ID */
  logs = new Map<string, string>()
  /** a pull answers only after this resolves */
  pullGate: Promise<void> = Promise.resolve()
  #failures: Failure[] = []
  #server: Server | null = null

  /**
   * Calls matching `METHOD /path` answer `status` with an Engine-style error body: `times` of them, after
   * letting the first `skip` pass.
   */
  fail(match: RegExp, status = 500, times = 1, skip = 0): void {
    this.#failures.push({ match, status, times, skip })
  }

  addImage(image: ImageInspect, ...refs: string[]): ImageInspect {
    this.images.set(image.Id, image)
    for (const r of refs) this.tags.set(r, image.Id)
    return image
  }

  addContainer(c: ContainerInspect): ContainerInspect {
    this.containers.set(c.Id, c)
    return c
  }

  find(ref: string): ContainerInspect | undefined {
    for (const c of this.containers.values())
      if (c.Id === ref || c.Name === `/${ref}` || (ref.length >= 12 && c.Id.startsWith(ref))) return c
    return undefined
  }

  byName(name: string): ContainerInspect | undefined {
    return [...this.containers.values()].find((c) => c.Name === `/${name}`)
  }

  #image(ref: string): ImageInspect | undefined {
    return this.images.get(ref) ?? this.images.get(this.tags.get(ref) ?? '')
  }

  listen(): Promise<void> {
    this.#server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        void this.#handle(req, res, text ? JSON.parse(text) : undefined)
      })
    })
    return new Promise((resolve) => this.#server?.listen(this.socketPath, resolve))
  }

  async close(): Promise<void> {
    this.#server?.closeAllConnections()
    await new Promise((resolve) => (this.#server ? this.#server.close(resolve) : resolve(undefined)))
    rmSync(this.dir, { recursive: true, force: true })
  }

  async #handle(req: IncomingMessage, res: ServerResponse, body: Record<string, unknown> | undefined) {
    const url = new URL(req.url ?? '/', 'https://docker')
    const path = decodeURIComponent(url.pathname.replace(/^\/v1\.44/, ''))
    const q = url.searchParams
    const method = req.method ?? 'GET'
    const json = (status: number, value?: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(value === undefined ? '' : JSON.stringify(value))
    }
    const missing = (what: string) => json(404, { message: `No such ${what}` })
    if (method !== 'GET')
      this.calls.push(`${method} ${path}${url.search ? `?${decodeURIComponent(q.toString())}` : ''}`)

    if (method !== 'GET') this.onCall(`${method} ${path}`)
    if (method === 'POST' && path === '/containers/create') this.created.push(body ?? {})
    const matching = this.#failures.filter((f) => f.times > 0 && f.match.test(`${method} ${path}`))
    const failure = matching.find((f) => f.skip === 0)
    for (const f of matching) if (f.skip > 0) f.skip--
    if (failure) {
      failure.times--
      // what the real Engine does: the message can quote the request, which is why engine.ts drops it
      return json(failure.status, { message: `invalid config: ${JSON.stringify(body ?? {})}` })
    }

    if (method === 'GET' && url.pathname === '/version') return json(200, { ApiVersion: this.apiVersion })
    if (method === 'GET' && path === '/containers/json') {
      const labels = (JSON.parse(q.get('filters') ?? '{}') as { label?: string[] }).label ?? []
      const hit = [...this.containers.values()].filter((c) =>
        labels.every((l) => {
          const [k = '', v] = l.split(/=(.*)/s)
          const have = c.Config.Labels?.[k]
          return have !== undefined && (v === undefined || have === v)
        }),
      )
      return json(
        200,
        hit.map((c) => ({ Id: c.Id, Names: [c.Name], State: c.State?.Status, Labels: c.Config.Labels })),
      )
    }

    let m = /^\/containers\/([^/]+)\/(json|start|stop|rename|logs)$/.exec(path)
    if (m) {
      const c = this.find(m[1] ?? '')
      if (!c) return missing('container')
      const state = c.State ?? {}
      c.State = state
      switch (m[2]) {
        case 'json':
          return json(200, c)
        case 'logs': {
          // one stdout frame, as the Engine multiplexes a container without a TTY
          const text = Buffer.from(this.logs.get(c.Id) ?? '')
          const head = Buffer.alloc(8)
          head[0] = 1
          head.writeUInt32BE(text.length, 4)
          res.writeHead(200)
          return res.end(text.length ? Buffer.concat([head, text]) : undefined)
        }
        case 'start':
          if (state.Running) return json(304)
          Object.assign(state, { Status: 'running', Running: true, StartedAt: new Date().toISOString() })
          json(this.startUnconfirmed ? 500 : 204, this.startUnconfirmed ? { message: 'timeout' } : undefined)
          return this.onStart(c)
        case 'stop':
          if (!state.Running) return json(304)
          Object.assign(state, { Status: 'exited', Running: false })
          return json(204)
        case 'rename': {
          const name = q.get('name') ?? ''
          if (this.byName(name)) return json(409, { message: 'Conflict' })
          c.Name = `/${name}`
          return json(204)
        }
      }
    }
    m = /^\/containers\/([^/]+)$/.exec(path)
    if (m && method === 'DELETE') {
      const c = this.find(m[1] ?? '')
      if (!c) return missing('container')
      this.containers.delete(c.Id)
      return json(204)
    }
    if (method === 'POST' && path === '/containers/create') {
      const name = q.get('name') ?? ''
      const b = body ?? {}
      if (this.byName(name)) return json(409, { message: 'Conflict' })
      const image = this.#image(String(b.Image))
      if (!image) return missing('image')
      const { HostConfig, NetworkingConfig, ...config } = b as ContainerConfig & {
        HostConfig?: Record<string, unknown>
        NetworkingConfig?: { EndpointsConfig?: Record<string, Record<string, unknown>> }
      }
      const img = image.Config ?? {}
      const id = randomBytes(32).toString('hex')
      const networks: Record<string, Record<string, unknown>> = {}
      let n = 0
      for (const [net, ep] of Object.entries(NetworkingConfig?.EndpointsConfig ?? {}))
        networks[net] = {
          IPAMConfig: null,
          Links: null,
          DriverOpts: null,
          ...ep,
          // as API 1.44 reports it: the user's aliases plus the short ID
          Aliases: [...((ep.Aliases as string[] | undefined) ?? []), id.slice(0, 12)],
          IPAddress: `172.30.0.${10 + n++}`,
        }
      this.containers.set(id, {
        Id: id,
        Name: `/${name}`,
        Image: image.Id,
        RestartCount: 0,
        State: { Status: 'created', Running: false, StartedAt: ZERO_TIME },
        // the Engine merges the image's defaults into the container's Config
        Config: {
          ...img,
          ...config,
          Hostname: config.Hostname ?? id.slice(0, 12),
          Env: [...(config.Env ?? []), ...(img.Env ?? [])],
          Labels: { ...img.Labels, ...config.Labels },
        },
        HostConfig: HostConfig ?? {},
        Mounts: [],
        NetworkSettings: { Networks: networks },
      })
      return json(201, { Id: id, Warnings: [] })
    }

    if (method === 'POST' && path === '/images/create') {
      await this.pullGate
      const ref = `${q.get('fromImage')}:${q.get('tag')}`
      const image = this.registry.get(ref)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.write(`${JSON.stringify({ status: `Pulling from ${q.get('fromImage')}`, id: q.get('tag') })}\n`)
      if (!image) {
        const error = `manifest for ${ref} not found: manifest unknown`
        return res.end(`${JSON.stringify({ errorDetail: { message: error }, error })}\n`)
      }
      this.addImage(image, ref)
      return res.end(`${JSON.stringify({ status: `Status: Downloaded newer image for ${ref}` })}\n`)
    }
    m = /^\/images\/(.+)$/.exec(path)
    if (m && method === 'DELETE') {
      // as the Engine: a `repo:tag` is untagged; the image goes with its last tag unless a container uses it
      const ref = m[1] ?? ''
      const id = this.tags.get(ref)
      if (!id) return missing('image')
      const others = [...this.tags.entries()].some(([r, i]) => i === id && r !== ref)
      const used = [...this.containers.values()].some((c) => c.Image === id)
      if (!others && used) return json(409, { message: 'conflict: image is being used' })
      this.tags.delete(ref)
      if (!others) this.images.delete(id)
      return json(200, [{ Untagged: ref }, ...(others ? [] : [{ Deleted: id }])])
    }
    m = /^\/images\/(.+)\/(json|tag)$/.exec(path)
    if (m) {
      const image = this.#image(m[1] ?? '')
      if (!image) return missing('image')
      if (m[2] === 'json') return json(200, image)
      this.tags.set(`${q.get('repo')}:${q.get('tag')}`, image.Id)
      return json(201)
    }
    return json(404, { message: 'page not found' })
  }
}

/**
 * The fixture deployment: project `spoor` with `spoor-app-1` and `spoor-updater-1`, both running the fixture
 * image as `ghcr.io/spectado/spoor-memory:latest` (0.7.1); 0.9.0 waits in the registry.
 */
export async function world() {
  const engine = new FakeEngine()
  const oldImage = engine.addImage(imageFixture(), `${REPO}:latest`)
  const app = engine.addContainer(appFixture())
  const updater = engine.addContainer(updaterFixture())
  const newImage = release('0.9.0')
  engine.registry.set(`${REPO}:0.9.0`, newImage)
  await engine.listen()
  return { engine, oldImage, newImage, app, updater }
}
