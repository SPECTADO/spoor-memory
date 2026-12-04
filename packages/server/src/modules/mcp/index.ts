/**
 * MCP module: the agent endpoint `/p/:slug/mcp` (docs/design/mcp.md). Streamable HTTP through the MCP
 * TypeScript SDK 2.x, both protocol eras on the one endpoint: revision 2026-07-28 statelessly (one McpServer
 * per request, the client name from the request's `_meta` envelope) and 2025-era clients through sessions (one
 * McpServer per session, bound to its token, idle TTL with a sweep, the client name from `initialize`).
 * Bearer auth on every request, the client name on every write (`via='mcp'`), a role-aware tool list, and the
 * nine `spoor_*` tools, which delegate to the items and search services. Each tool call is recorded in the
 * request log (ADR-0018). Every server also carries the MCP skills extension (skills.ts): the project's active
 * skills (ADR-0044) for clients that know it, read from the database per call.
 *
 * Wiring: createAppModules (app.ts) builds it on the items module's ItemService and the search module's
 * SearchService / ContextService; createApp mounts `routes` at `/p/:slug/mcp` with no other guards; src/index.ts
 * calls `close()` on SIGTERM (stops the sweep, closes every session and in-flight stateless request).
 */
import type { ServerDeps } from '../../lib/deps.js'
import { activeSkills, type ItemService } from '../items/index.js'
import { ProposalService } from '../proposals/index.js'
import { RequestLog } from '../requests/index.js'
import type { ContextService, SearchService } from '../search/index.js'
import { type McpRouteOptions, mcpRoutes } from './routes.js'
import { SESSION_SWEEP_MS, SessionStore, type SessionStoreOptions } from './sessions.js'
import { createSkillsExtension } from './skills.js'

export { FRAMING_LINE } from './format.js'
export type { McpAuthExtra, McpServices } from './handlers.js'
export { clientLabel, type McpRouteOptions, type McpServerScope } from './routes.js'
export { buildMcpServer, toolsFor } from './server.js'
export {
  type McpSession,
  SESSION_IDLE_TTL_MS,
  SESSION_SWEEP_MS,
  SESSIONS_PER_TOKEN,
  SESSIONS_TOTAL,
  SessionStore,
} from './sessions.js'
export {
  createSkillsExtension,
  renderSkillMarkdown,
  SKILL_READ_OPERATION,
  SKILLS_CACHE_HINT,
  skillSource,
  skillUri,
} from './skills.js'
export {
  INSTRUCTIONS,
  instructionsFor,
  READ_ONLY_INSTRUCTIONS,
  READ_TOOLS,
  TOOL_SPECS,
  type ToolName,
  WRITE_TOOLS,
} from './tools.js'

export interface McpModuleServices {
  items: ItemService
  search: SearchService
  context: ContextService
  /** Files proposals into linked projects (0.11); built on `items` when not given. */
  proposals?: ProposalService
  /** The request log every tool call is recorded in; built on `deps` when not given. */
  requests?: RequestLog
}

export function createMcpModule(
  deps: ServerDeps,
  services: McpModuleServices,
  opts: {
    sessions?: SessionStoreOptions
    sweepMs?: number | null
    /** Adds to every McpServer before it is connected, after the skills extension (see `McpRouteOptions.extend`). */
    extend?: McpRouteOptions['extend']
  } = {},
) {
  const store = new SessionStore(opts.sessions)
  const sweepMs = opts.sweepMs === undefined ? SESSION_SWEEP_MS : opts.sweepMs
  let timer: NodeJS.Timeout | null = null
  if (sweepMs !== null) {
    timer = setInterval(() => {
      const n = store.sweep()
      if (n > 0) deps.logger.debug({ swept: n }, 'mcp-session-sweep')
    }, sweepMs)
    timer.unref?.()
  }
  const mcpServices = {
    requests: new RequestLog(deps.db, deps.logger),
    activeSkills: (projectId: string) => activeSkills(deps.db, projectId),
    ...services,
    proposals: services.proposals ?? new ProposalService(deps, services.items),
    logger: deps.logger,
  }
  const skills = createSkillsExtension(mcpServices)
  const routes = mcpRoutes(deps, {
    store,
    services: mcpServices,
    extend: async (mcp, scope) => {
      // declared before the extension registers its resources, which would otherwise advertise list-change
      // notices that Spoor never sends (freshness is the cache hint's minute)
      mcp.server.registerCapabilities({ resources: { listChanged: false } })
      skills.attach(mcp)
      await opts.extend?.(mcp, scope)
    },
  })
  return {
    name: 'mcp',
    /** The sessions of 2025-era clients; a 2026-07-28 client has none. */
    sessions: store,
    /** Mount on `/p/:slug/mcp` (no other guards: the Origin check, bearer auth and the 1 MB cap are inside). */
    routes: routes.app,
    /** Stop the sweep, close every session and abort the in-flight stateless requests (shutdown). */
    close() {
      if (timer) clearInterval(timer)
      timer = null
      store.closeAll()
      void routes.close().catch(() => {})
    },
  }
}

export type McpModule = ReturnType<typeof createMcpModule>
