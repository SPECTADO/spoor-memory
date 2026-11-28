/**
 * Finding the one container the updater may replace, and the preflight: every reason an update is refused,
 * checked without changing anything. The allowlist lives here: the compose project is the updater's own (read
 * from its own labels), the service is the configured one, the image repository is the configured one.
 */
import { isNewerRelease, isStableRelease } from '@spoor/shared'
import { type ContainerInspect, type Docker, ENGINE_API, EngineError, type ImageInspect } from './engine.js'
import {
  COMPOSE_ONEOFF,
  COMPOSE_PROJECT,
  COMPOSE_SERVICE,
  nameOf,
  PREV_SUFFIX,
  parseImageRef,
  VERSION_LABEL,
} from './recreate.js'

/** The only shape a target version may have (it goes into an Engine query and an image tag). */
export const VERSION_RE = /^\d+\.\d+\.\d+$/
export const isTargetVersion = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 32 && VERSION_RE.test(v) && isStableRelease(v)

export const REFUSALS = [
  'docker_unreachable',
  'docker_too_old',
  'self_not_found',
  'not_found',
  'multiple_instances',
  'leftover_previous',
  'repo_not_allowed',
  'tag_not_latest',
  'version_unknown',
  'not_newer',
  'anonymous_volume',
  'no_shared_network',
] as const
export type Refusal = (typeof REFUSALS)[number]

/** What preflight found: everything a run needs to know about the service's container. */
export interface Target {
  project: string
  container: ContainerInspect
  image: ImageInspect
  /** the container's `Config.Image`: `<repo>:latest` */
  imageRef: string
  /** the running version, from the image's label */
  from: string
}

export type Preflight = { ok: true; target: Target } | { ok: false; reason: Refusal }

const atLeast = (version: string, min: string): boolean => {
  const [a = 0, b = 0] = version.split('.').map(Number)
  const [c = 0, d = 0] = min.split('.').map(Number)
  return Number.isFinite(a) && Number.isFinite(b) && (a > c || (a === c && b >= d))
}

export const serviceLabels = (project: string, service: string): string[] => [
  `${COMPOSE_PROJECT}=${project}`,
  `${COMPOSE_SERVICE}=${service}`,
  `${COMPOSE_ONEOFF}=False`,
]

/** True when one of the image's registry digests is in `repo` (a local build has none). */
export const fromRepo = (image: ImageInspect, repo: string): boolean =>
  (image.RepoDigests ?? []).some((d) => d.startsWith(`${repo}@`))

export const versionOf = (image: ImageInspect): string => image.Config?.Labels?.[VERSION_LABEL] ?? ''

/** A volume the Engine named itself (64 hex digits) would not follow the service into a new container. */
const hasAnonymousVolume = (c: ContainerInspect): boolean =>
  (c.Mounts ?? []).some((m) => m.Type === 'volume' && /^[0-9a-f]{64}$/.test(m.Name ?? ''))

const sharesNetwork = (a: ContainerInspect, b: ContainerInspect): boolean => {
  const mine = Object.keys(a.NetworkSettings?.Networks ?? {})
  return Object.keys(b.NetworkSettings?.Networks ?? {}).some((n) => mine.includes(n))
}

/**
 * The service's container: exactly one in the project, not counting one-off (`compose run`) containers.
 * A `_spoor_prev` container is a previous update that was not cleaned up, and blocks the next one.
 */
export async function findService(
  docker: Docker,
  project: string,
  service: string,
): Promise<{ ok: true; container: ContainerInspect } | { ok: false; reason: Refusal }> {
  const all = await docker.listContainers(serviceLabels(project, service))
  if (all.some((c) => (c.Names ?? []).some((n) => n.endsWith(PREV_SUFFIX))))
    return { ok: false, reason: 'leftover_previous' }
  if (all.length === 0) return { ok: false, reason: 'not_found' }
  if (all.length > 1) return { ok: false, reason: 'multiple_instances' }
  const container = await docker.inspectContainer(all[0]?.Id ?? '')
  if (!container) return { ok: false, reason: 'not_found' }
  // the label filter is the Engine's; the allowlist is checked again on what inspect returned
  const labels = container.Config.Labels ?? {}
  if (labels[COMPOSE_PROJECT] !== project || labels[COMPOSE_SERVICE] !== service)
    return { ok: false, reason: 'not_found' }
  if (nameOf(container).endsWith(PREV_SUFFIX)) return { ok: false, reason: 'leftover_previous' }
  return { ok: true, container }
}

export interface PreflightInput {
  docker: Docker
  /** the updater's own container (`os.hostname()` is its ID unless someone set a hostname) */
  hostname: string
  service: string
  repo: string
  version: string
}

/** All checks, no side effects. The first failing one is the reason. */
export async function preflight(input: PreflightInput): Promise<Preflight> {
  const { docker, service, repo, version } = input
  const no = (reason: Refusal): Preflight => ({ ok: false, reason })
  try {
    let api: string
    try {
      api = await docker.apiVersion()
    } catch {
      return no('docker_unreachable')
    }
    if (!atLeast(api, ENGINE_API)) return no('docker_too_old')

    const self = await docker.inspectContainer(input.hostname)
    const project = self?.Config.Labels?.[COMPOSE_PROJECT]
    if (!self || !project) return no('self_not_found')

    const found = await findService(docker, project, service)
    if (!found.ok) return found
    const container = found.container

    const imageRef = container.Config.Image ?? ''
    const ref = parseImageRef(imageRef)
    const image = await docker.inspectImage(container.Image)
    if (ref.repo !== repo || !image || !fromRepo(image, repo)) return no('repo_not_allowed')
    if (ref.digest || ref.tag !== 'latest') return no('tag_not_latest')

    const from = versionOf(image)
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(from) || from.startsWith('0.0.0'))
      return no('version_unknown')
    if (!isNewerRelease(version, from)) return no('not_newer')
    if (hasAnonymousVolume(container)) return no('anonymous_volume')
    // the health wait asks the new container for its version over a network both are on
    if (!sharesNetwork(self, container)) return no('no_shared_network')

    return { ok: true, target: { project, container, image, imageRef, from } }
  } catch (err) {
    if (err instanceof EngineError) return no('docker_unreachable')
    throw err
  }
}
