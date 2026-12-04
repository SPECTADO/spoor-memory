/**
 * Judge module (0.11): the AI judge's provider configuration, its clients and its guarded call. Design:
 * docs/design/project-links.md section 11. The `link-judge` job (job.ts) calls `JudgeService.judge()`.
 */
import type { ServerDeps } from '../../lib/deps.js'
import { createSecrets, type Secrets } from '../../lib/secrets.js'
import type { JobContext } from '../jobs/types.js'
import { runLinkJudge } from './job.js'
import { judgeRoutes } from './routes.js'
import { JudgeService, type JudgeServiceOptions } from './service.js'

export * from './clients.js'
export { runLinkJudge } from './job.js'
export * from './prompt.js'
export { judgeRoutes } from './routes.js'
export * from './service.js'

export type JudgeModuleOptions = Partial<Omit<JudgeServiceOptions, 'secrets'>> & { secrets?: Secrets }

export function createJudgeModule(deps: ServerDeps, opts: JudgeModuleOptions = {}) {
  const secrets =
    opts.secrets ??
    createSecrets({
      current: deps.config.SPOOR_SECRETS_KEY,
      previous: deps.config.SPOOR_SECRETS_KEY_PREVIOUS,
    })
  const service = new JudgeService(deps, { ...opts, secrets })
  return {
    name: 'judge',
    service,
    routes: judgeRoutes(deps, service),
    /** The `link-judge` job handler (project-links.md section 11). */
    jobHandler: (ctx: JobContext) => runLinkJudge(deps, service, ctx),
  }
}

export type JudgeModule = ReturnType<typeof createJudgeModule>
