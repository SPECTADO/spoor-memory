/**
 * `POST|DELETE /p/:slug/mcp` (docs/design/mcp.md sections 1 to 3): Streamable HTTP for both protocol eras on
 * one endpoint. Order per request:
 * 1. `Origin` (403 for a browser origin that is not the public URL or a loopback one; a request without the
 *    header, which is every non-browser client, passes);
 * 2. bearer token (the auth module's `bearerAuth`: 401 `invalid_token` + `WWW-Authenticate`, 403
 *    `token_project_mismatch`, effective role, `last_used_at` bump) on EVERY request;
 * 3. 405 for anything but POST and DELETE (Spoor sends no server-initiated messages, so no GET stream);
 * 4. 415 for a POST that is not JSON, 413 for a body over 1 MB, 400 for one that does not parse, all before
 *    the SDK sees it;
 * 5. the era, decided by the SDK's own classifier (`isLegacyRequest`):
 *    - modern (revision 2026-07-28, a per-request `_meta` envelope): stateless. A fresh McpServer for the
 *      role answers the one request; there is no `initialize` and no `Mcp-Session-Id`. The client label
 *      comes from the envelope's `clientInfo`. `subscriptions/listen` is refused (404, -32601): no
 *      `listChanged` is advertised and nothing is ever published, so no long-lived stream exists.
 *    - legacy (2025-era, `initialize` + session): an `initialize` without `Mcp-Session-Id` creates a session
 *      (new McpServer for the role), a known id bound to the same token is served, anything else is 404
 *      `Session not found` (the client re-initializes; a foreign token never learns that the session
 *      exists). The client label comes from `initialize`.
 */
import { randomUUID } from 'node:crypto'
import {
  type AuthInfo,
  CLIENT_INFO_META_KEY,
  createMcpHandler,
  isInitializeRequest,
  isJsonContentType,
  isLegacyRequest,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  type McpServer,
  validateHostHeader,
  validateOriginHeader,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server'
import { cleanLine, type ProjectRole } from '@spoor/shared'
import { eq } from 'drizzle-orm'
import { Hono, type MiddlewareHandler } from 'hono'
import { projects } from '../../db/schema.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError, apiErrorResponse, errorResponse, loggableError } from '../../lib/errors.js'
import { JSON_BODY_LIMIT } from '../../lib/validate.js'
import type { AppEnv } from '../../types.js'
import { bearerAuth, requireBearer } from '../auth/index.js'
import { resolveSettings } from '../projects/index.js'
import { buildAuthExtra, type McpAuthExtra, type McpServices } from './handlers.js'
import { buildMcpServer } from './server.js'
import type { McpSession, SessionStore } from './sessions.js'

const CLIENT_MAX = 64
const UA_MAX = 50

/**
 * `claude-code/2.1.303` from the client's own `clientInfo` (initialize, or the per-request envelope), else
 * `ua:<User-Agent>`; cleaned, capped; null if neither.
 */
export function clientLabel(
  info: { name?: string; version?: string } | undefined,
  userAgent: string | undefined,
): string | null {
  if (info?.name) {
    const raw = info.version ? `${info.name}/${info.version}` : info.name
    const clean = [...cleanLine(raw)].slice(0, CLIENT_MAX).join('').trim()
    if (clean !== '') return clean
  }
  if (userAgent) {
    const ua = [...cleanLine(userAgent)].slice(0, UA_MAX).join('').trim()
    if (ua !== '') return `ua:${ua}`
  }
  return null
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * `clientInfo` of a 2026-07-28 request: `params._meta["io.modelcontextprotocol/clientInfo"]`. The spec makes
 * it a SHOULD and it is self-reported, so anything that is not a `{ name, version? }` of strings is ignored.
 */
export function envelopeClientInfo(body: unknown): { name: string; version?: string } | undefined {
  if (!isRecord(body) || !isRecord(body.params) || !isRecord(body.params._meta)) return undefined
  const info = body.params._meta[CLIENT_INFO_META_KEY]
  if (!isRecord(info) || typeof info.name !== 'string') return undefined
  return { name: info.name, ...(typeof info.version === 'string' ? { version: info.version } : {}) }
}

/** A JSON-RPC error body without an id, the shape the SDK transport uses for its HTTP-level errors. */
/** The 2026-07-28 method that opens a long-lived notification stream; this endpoint does not serve it. */
const LISTEN_METHOD = 'subscriptions/listen'

/** The id of a JSON-RPC request body, to echo in a hand-built error; null when it has none. */
const rpcId = (body: Record<string, unknown>): string | number | null =>
  typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null

function rpcError(
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
  id: string | number | null = null,
) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id }), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

/**
 * The 403 for a request a browser sent from a page that is not ours (the spec's DNS-rebinding rule), or
 * undefined when the request may go on. Only requests with an `Origin` header are judged: agents and other
 * non-browser clients send none, and they reach the server under whatever name their network gives it
 * (reverse proxy, container DNS). With the header, the origin must be the public URL's host or a loopback
 * one (a local inspector), and so must the `Host` the browser addressed. Matching is by hostname.
 */
export function originRejection(req: Request, publicOrigin: string): Response | undefined {
  const origin = req.headers.get('origin')
  if (origin === null || origin === '') return undefined
  const publicHost = new URL(publicOrigin).hostname
  if (!validateOriginHeader(origin, [publicHost, ...localhostAllowedOrigins()]).ok) {
    return rpcError(403, -32000, 'Forbidden: Origin not allowed')
  }
  const host = req.headers.get('host') ?? new URL(req.url).host
  if (!validateHostHeader(host, [publicHost, ...localhostAllowedHostnames()]).ok) {
    return rpcError(403, -32000, 'Forbidden: Host not allowed')
  }
  return undefined
}

/** The body as text, or `null` when it is over `limit` bytes (declared or streamed). */
export async function readCapped(req: Request, limit: number): Promise<string | null> {
  const declared = Number(req.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > limit) return null
  if (!req.body) return ''
  const reader = req.body.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => {})
      return null
    }
    parts.push(value)
  }
  return new TextDecoder().decode(Buffer.concat(parts))
}

const isInitialize = (body: unknown) =>
  Array.isArray(body) ? body.some((m) => isInitializeRequest(m)) : isInitializeRequest(body)

/** What a new McpServer is built for: handed to `McpRouteOptions.extend` with the server. */
export interface McpServerScope {
  /** `legacy`: the server lives as long as its session. `modern`: it answers one request. */
  era: 'legacy' | 'modern'
  projectId: string
  /** The id of `_shared`, or null on an instance without one. */
  sharedProjectId: string | null
  /** The caller's role when the server is built (a legacy session keeps its server while the role changes). */
  role: ProjectRole | null
}

export interface McpRouteOptions {
  store: SessionStore
  services: McpServices
  /**
   * Adds to every McpServer before it is connected, in both eras: more capabilities, resources, a protocol
   * extension. Per call, the handlers it registers get the same `ctx.http.authInfo.extra` (`McpAuthExtra`)
   * as the tools.
   */
  extend?: (mcp: McpServer, scope: McpServerScope) => void | Promise<void>
}

/** `authInfo.extra` of a modern request: what the per-request server factory needs on top of the tools' part. */
interface ModernAuthExtra extends McpAuthExtra {
  memoryExclusive: boolean
}

/** The id of `_shared` (for `authInfo.extra`); cached once found, it never changes. */
function sharedProjectIdLookup(deps: ServerDeps) {
  let cached: string | null = null
  return async (): Promise<string | null> => {
    if (cached) return cached
    const [row] = await deps.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.kind, 'shared'))
      .limit(1)
    cached = row?.id ?? null
    return cached
  }
}

/** The project's `memory.exclusive` setting, read when the instructions are built (ADR-0015). */
async function memoryExclusive(deps: ServerDeps, projectId: string): Promise<boolean> {
  const [row] = await deps.db
    .select({ settings: projects.settings })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  return resolveSettings(row?.settings).memory.exclusive
}

/** A request id and logger even when mounted outside app.ts's middleware (tests). */
const ensureRequestContext =
  (deps: ServerDeps): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    if (!c.get('requestId')) {
      const id = randomUUID()
      c.set('requestId', id)
      c.header('X-Request-Id', id)
    }
    if (!c.get('log')) c.set('log', deps.logger.child({ request_id: c.get('requestId') }))
    await next()
  }

export function mcpRoutes(deps: ServerDeps, { store, services, extend }: McpRouteOptions) {
  const sharedProjectId = sharedProjectIdLookup(deps)

  const authInfoOf = (auth: McpAuthExtra['auth'], extra: McpAuthExtra): AuthInfo => ({
    token: '<redacted>',
    clientId: auth.user?.id ?? `service:${auth.tokenId}`,
    scopes: auth.role ? [auth.role] : [],
    extra: { ...extra },
  })

  const buildServer = async (
    scope: McpServerScope,
    exclusive: boolean,
    linked: boolean,
  ): Promise<McpServer> => {
    const mcp = buildMcpServer(services, scope.role, exclusive, linked)
    await extend?.(mcp, scope)
    return mcp
  }

  // The 2026-07-28 lane: one server per request, built from that request's authInfo. 2025-era traffic never
  // reaches it (`legacy: 'reject'`): the route sends it to the session table below.
  const modern = createMcpHandler(
    (ctx) => {
      const x = ctx.authInfo?.extra as ModernAuthExtra | undefined
      if (!x?.auth?.project) throw new Error('MCP request without authInfo')
      return buildServer(
        { era: 'modern', projectId: x.projectId, sharedProjectId: x.sharedProjectId, role: x.role },
        x.memoryExclusive,
        x.linked.length > 0,
      )
    },
    {
      legacy: 'reject',
      // responseMode stays `auto`: a single JSON body, since no tool sends progress or log messages first
      maxRequestBodySize: JSON_BODY_LIMIT,
      onerror: (err) => deps.logger.debug({ err: loggableError(err) }, 'mcp request rejected'),
    },
  )

  const app = new Hono<AppEnv>()
  app.onError((err, c) => {
    if (err instanceof ApiError) return apiErrorResponse(c, err)
    c.get('log')?.error({ err: loggableError(err) }, 'mcp request failed')
    return errorResponse(c, 'internal', { message: 'Internal error.' })
  })
  app.use('*', ensureRequestContext(deps))
  app.use('*', async (c, next) => originRejection(c.req.raw, deps.config.publicOrigin) ?? (await next()))
  app.use('*', bearerAuth(deps.db))

  app.all('/', async (c) => {
    const auth = requireBearer(c)
    const method = c.req.method
    if (method !== 'POST' && method !== 'DELETE') {
      return rpcError(405, -32000, 'Method not allowed.', { Allow: 'POST, DELETE' })
    }

    let parsedBody: unknown
    if (method === 'POST') {
      if (!isJsonContentType(c.req.header('content-type'))) {
        return rpcError(415, -32000, 'Unsupported Media Type: Content-Type must be application/json')
      }
      const text = await readCapped(c.req.raw, JSON_BODY_LIMIT)
      if (text === null) {
        return errorResponse(c, 'payload_too_large', { message: 'The request body is larger than 1 MB.' })
      }
      try {
        parsedBody = JSON.parse(text)
      } catch {
        return rpcError(400, -32700, 'Parse error: Invalid JSON')
      }
    }

    const requestId = c.get('requestId')
    const userAgent = c.req.header('user-agent')
    const sharedId = await sharedProjectId()

    if (!(await isLegacyRequest(c.req.raw, parsedBody, { maxRequestBodySize: JSON_BODY_LIMIT }))) {
      // Spoor never publishes a change notice, so a listen stream would only hold a socket and a timer, and
      // outlive its token (auth is checked when it opens). It is refused here, before the SDK would open one.
      if (isRecord(parsedBody) && parsedBody.method === LISTEN_METHOD) {
        return rpcError(
          404,
          -32601,
          'Method not found: this server sends no notifications.',
          {},
          rpcId(parsedBody),
        )
      }
      // modern: nothing is kept between requests, so the client names itself on each one
      const client = clientLabel(envelopeClientInfo(parsedBody), userAgent)
      const ctx = { ...auth, clientName: client ?? undefined }
      // only server/discover returns the instructions, so only it reads the setting they depend on
      const discover = isRecord(parsedBody) && parsedBody.method === 'server/discover'
      const extra: ModernAuthExtra = {
        ...buildAuthExtra(ctx, sharedId, requestId),
        memoryExclusive: discover ? await memoryExclusive(deps, auth.project.id) : true,
      }
      return modern.fetch(c.req.raw, { authInfo: authInfoOf(ctx, extra), parsedBody })
    }

    const sessionId = c.req.header('mcp-session-id')
    if (sessionId) {
      const s = store.get(sessionId)
      // bound to the token that created it: any other token gets the same 404 as an unknown id
      if (!s || s.tokenId !== auth.tokenId || s.projectId !== auth.project.id) {
        return rpcError(404, -32001, 'Session not found')
      }
      store.touch(s)
      s.role = auth.role
      const ctx = { ...auth, clientName: s.client ?? clientLabel(undefined, userAgent) ?? undefined }
      return s.transport.handleRequest(c.req.raw, {
        authInfo: authInfoOf(ctx, buildAuthExtra(ctx, sharedId, requestId)),
        parsedBody,
      })
    }

    if (method === 'DELETE' || !isInitialize(parsedBody)) {
      return rpcError(400, -32000, 'Bad Request: Mcp-Session-Id header is required')
    }

    // a new session: its own server, with the tools of the role at initialize
    const mcp = await buildServer(
      { era: 'legacy', projectId: auth.project.id, sharedProjectId: sharedId, role: auth.role },
      await memoryExclusive(deps, auth.project.id),
      (auth.linked?.length ?? 0) > 0,
    )
    let session: McpSession | undefined
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (id) => {
        session = {
          id,
          mcp,
          transport,
          tokenId: auth.tokenId as string,
          projectId: auth.project.id,
          role: auth.role,
          client: null,
          lastSeenAt: store.now(),
        }
        store.add(session)
      },
      onsessionclosed: (id) => store.remove(id),
    })
    await mcp.connect(transport)
    const res = await transport.handleRequest(c.req.raw, {
      authInfo: authInfoOf(auth, buildAuthExtra(auth, sharedId, requestId)),
      parsedBody,
    })
    if (session) {
      session.client = clientLabel(mcp.server.getClientVersion(), userAgent)
    } else {
      await mcp.close().catch(() => {})
    }
    return res
  })

  return {
    app,
    /** Abort the in-flight 2026-07-28 exchanges (shutdown); sessions are the store's to close. */
    close: () => modern.close(),
  }
}
