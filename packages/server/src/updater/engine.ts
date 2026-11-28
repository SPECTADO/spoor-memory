/**
 * The Docker Engine API as the updater uses it: `node:http` over the unix socket, pinned to API 1.44 (the first
 * version that attaches several networks in one create). Only the calls below exist; nothing here can exec into
 * a container, read a file out of one or touch a volume.
 *
 * Secrecy: an Engine error body can echo parts of a create request (the app's environment), so `EngineError`
 * carries only our own name of the call and the HTTP status. The Engine's text is dropped here, on purpose.
 */
import { request as httpRequest } from 'node:http'

export const ENGINE_API = '1.44'
export const DEFAULT_SOCKET = '/var/run/docker.sock'

/** A failed Engine call: what we tried (`op`, our words) and the status (0 = no answer). Never the Engine's text. */
export class EngineError extends Error {
  constructor(
    readonly op: string,
    readonly status: number,
  ) {
    super(status === 0 ? `${op}: the Docker Engine did not answer` : `${op}: Docker Engine HTTP ${status}`)
    this.name = 'EngineError'
  }
}

export interface HealthcheckConfig {
  Test?: string[] | null
  [k: string]: unknown
}

/** `Config` of a container or an image, as inspect returns it. */
export interface ContainerConfig {
  Hostname?: string
  Domainname?: string
  User?: string
  Env?: string[] | null
  Cmd?: string[] | null
  Entrypoint?: string[] | null
  Image?: string
  Labels?: Record<string, string> | null
  WorkingDir?: string
  Healthcheck?: HealthcheckConfig | null
  ExposedPorts?: Record<string, unknown> | null
  Volumes?: Record<string, unknown> | null
  StopSignal?: string | null
  StopTimeout?: number | null
  Shell?: string[] | null
  [k: string]: unknown
}

export interface EndpointSettings {
  IPAMConfig?: unknown
  Links?: string[] | null
  Aliases?: string[] | null
  DriverOpts?: Record<string, string> | null
  IPAddress?: string
  [k: string]: unknown
}

export interface ContainerState {
  Status?: string
  Running?: boolean
  StartedAt?: string
  Health?: { Status?: string } | null
}

export interface MountPoint {
  Type?: string
  Name?: string
  Destination?: string
}

export interface ContainerInspect {
  Id: string
  Name: string
  /** the image ID (`sha256:…`) the container was created from */
  Image: string
  RestartCount?: number
  State?: ContainerState
  Config: ContainerConfig
  HostConfig: Record<string, unknown>
  Mounts?: MountPoint[] | null
  NetworkSettings?: { Networks?: Record<string, EndpointSettings> | null }
}

export interface ContainerSummary {
  Id: string
  Names?: string[]
  State?: string
  Labels?: Record<string, string>
}

export interface ImageInspect {
  Id: string
  RepoTags?: string[] | null
  RepoDigests?: string[] | null
  Config?: ContainerConfig | null
}

interface Reply {
  status: number
  body: Buffer
}

const seg = (s: string) => encodeURIComponent(s)
/** An image reference in a path: slashes and the tag colon stay, everything else is encoded. */
const refPath = (ref: string) => ref.split('/').map(seg).join('/').replace(/%3A/g, ':')

export class Docker {
  constructor(private readonly socketPath: string = DEFAULT_SOCKET) {}

  /** One call. `onData` streams the body instead of collecting it; `signal` aborts (a superseded pull). */
  #call(
    method: string,
    path: string,
    opts: {
      query?: Record<string, string>
      body?: unknown
      timeoutMs?: number
      onData?: (chunk: Buffer) => void
      signal?: AbortSignal
      unversioned?: boolean
    } = {},
  ): Promise<Reply> {
    const qs = opts.query ? `?${new URLSearchParams(opts.query).toString()}` : ''
    const payload = opts.body === undefined ? undefined : Buffer.from(JSON.stringify(opts.body))
    return new Promise<Reply>((resolve, reject) => {
      const req = httpRequest(
        {
          socketPath: this.socketPath,
          method,
          path: `${opts.unversioned ? '' : `/v${ENGINE_API}`}${path}${qs}`,
          headers: {
            Host: 'docker',
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
          },
          signal: opts.signal,
        },
        (res) => {
          const chunks: Buffer[] = []
          const ok = (res.statusCode ?? 0) < 400
          res.on('data', (c: Buffer) => (ok && opts.onData ? opts.onData(c) : chunks.push(c)))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }))
          res.on('error', reject)
        },
      )
      req.setTimeout(opts.timeoutMs ?? 30_000, () => req.destroy(new Error('timeout')))
      req.on('error', reject)
      req.end(payload)
    })
  }

  /** JSON in, JSON out. A status in `allow` is returned as null instead of thrown (404 = "no such thing"). */
  async #json<T>(
    op: string,
    method: string,
    path: string,
    opts: { query?: Record<string, string>; body?: unknown; timeoutMs?: number; allow?: number[] } = {},
  ): Promise<T | null> {
    let reply: Reply
    try {
      reply = await this.#call(method, path, opts)
    } catch {
      throw new EngineError(op, 0)
    }
    if (opts.allow?.includes(reply.status)) return null
    if (reply.status >= 400) throw new EngineError(op, reply.status)
    if (reply.body.length === 0) return null
    try {
      return JSON.parse(reply.body.toString('utf8')) as T
    } catch {
      throw new EngineError(op, reply.status)
    }
  }

  /** The Engine's highest API version, e.g. `1.47`. */
  async apiVersion(): Promise<string> {
    // unversioned on purpose: an Engine older than 1.44 must still be able to say so
    let reply: Reply
    try {
      reply = await this.#call('GET', '/version', { timeoutMs: 5_000, unversioned: true })
    } catch {
      throw new EngineError('version', 0)
    }
    if (reply.status !== 200) throw new EngineError('version', reply.status)
    try {
      return String((JSON.parse(reply.body.toString('utf8')) as { ApiVersion?: string }).ApiVersion ?? '')
    } catch {
      throw new EngineError('version', reply.status)
    }
  }

  /** By ID, ID prefix or name; null when there is none. */
  inspectContainer(idOrName: string): Promise<ContainerInspect | null> {
    return this.#json<ContainerInspect>('inspect container', 'GET', `/containers/${seg(idOrName)}/json`, {
      allow: [404],
    })
  }

  /** Every container (stopped ones too) carrying all of `labels` (`key=value`). */
  async listContainers(labels: string[]): Promise<ContainerSummary[]> {
    const out = await this.#json<ContainerSummary[]>('list containers', 'GET', '/containers/json', {
      query: { all: 'true', filters: JSON.stringify({ label: labels }) },
    })
    return out ?? []
  }

  /** By ID or `repo:tag`; null when the image is not in the local store. */
  inspectImage(ref: string): Promise<ImageInspect | null> {
    return this.#json<ImageInspect>('inspect image', 'GET', `/images/${refPath(ref)}/json`, { allow: [404] })
  }

  /**
   * Pull `repo:tag`. The Engine answers 200 and reports a failure as an `error` line inside the NDJSON stream,
   * so every line is parsed; such a line is a failed pull (status 200 on the error).
   */
  async pull(
    repo: string,
    tag: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<void> {
    let buf = ''
    let failed = false
    const line = (l: string) => {
      if (!l.trim()) return
      try {
        const o = JSON.parse(l) as { error?: unknown; errorDetail?: unknown }
        if (o.error !== undefined || o.errorDetail !== undefined) failed = true
      } catch {
        failed = true
      }
    }
    let reply: Reply
    try {
      reply = await this.#call('POST', '/images/create', {
        query: { fromImage: repo, tag },
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        onData: (c) => {
          buf += c.toString('utf8')
          let nl = buf.indexOf('\n')
          while (nl >= 0) {
            line(buf.slice(0, nl))
            buf = buf.slice(nl + 1)
            nl = buf.indexOf('\n')
          }
        },
      })
    } catch {
      throw new EngineError('pull image', 0)
    }
    if (reply.status >= 400) throw new EngineError('pull image', reply.status)
    line(buf)
    if (failed) throw new EngineError('pull image', reply.status)
  }

  /** Point `repo:tag` at `imageId` in the local store. */
  async tag(imageId: string, repo: string, tag: string): Promise<void> {
    await this.#json('tag image', 'POST', `/images/${refPath(imageId)}/tag`, { query: { repo, tag } })
  }

  /** Returns the new container's ID. `body` is the only place the app's environment passes through. */
  async create(name: string, body: unknown): Promise<string> {
    const out = await this.#json<{ Id?: string }>('create container', 'POST', '/containers/create', {
      query: { name },
      body,
    })
    if (!out?.Id) throw new EngineError('create container', 0)
    return out.Id
  }

  /** 304 (already running) is fine. */
  async start(id: string): Promise<void> {
    await this.#json('start container', 'POST', `/containers/${seg(id)}/start`, { allow: [304] })
  }

  /** SIGTERM, then SIGKILL after `seconds`. 304 (already stopped) is fine. */
  async stop(id: string, seconds: number): Promise<void> {
    await this.#json('stop container', 'POST', `/containers/${seg(id)}/stop`, {
      query: { t: String(seconds) },
      timeoutMs: (seconds + 30) * 1000,
      allow: [304],
    })
  }

  async rename(id: string, name: string): Promise<void> {
    await this.#json('rename container', 'POST', `/containers/${seg(id)}/rename`, { query: { name } })
  }

  /** Removes the container only: `v` stays false, so no volume is ever deleted. A missing one is fine. */
  async remove(id: string): Promise<void> {
    await this.#json('remove container', 'DELETE', `/containers/${seg(id)}`, {
      query: { force: 'true' },
      allow: [404],
    })
  }

  /**
   * Untag `repo:tag`. Never forced: the Engine deletes the image only when that was its last tag and no
   * container uses it, and answers 409 otherwise. True when something was removed.
   */
  async removeImage(ref: string): Promise<boolean> {
    const out = await this.#json<unknown[]>('remove image', 'DELETE', `/images/${refPath(ref)}`, {
      allow: [404, 409],
    })
    return Array.isArray(out)
  }

  /** The last lines a container wrote (our own worker's), demultiplexed; empty when unavailable. */
  async logs(id: string, tail = 200): Promise<string> {
    let reply: Reply
    try {
      reply = await this.#call('GET', `/containers/${seg(id)}/logs`, {
        query: { stdout: 'true', stderr: 'true', tail: String(tail) },
      })
    } catch {
      return ''
    }
    if (reply.status !== 200) return ''
    return demux(reply.body)
  }
}

/** The Engine's log framing for a container without a TTY: 8-byte header (stream, 0, 0, 0, uint32 length). */
export function demux(body: Buffer): string {
  const parts: Buffer[] = []
  let at = 0
  while (at + 8 <= body.length) {
    const len = body.readUInt32BE(at + 4)
    parts.push(body.subarray(at + 8, at + 8 + len))
    at += 8 + len
  }
  return Buffer.concat(parts).toString('utf8')
}
