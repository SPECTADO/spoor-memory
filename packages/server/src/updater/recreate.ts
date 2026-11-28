/**
 * The create request of a replacement container, built from the old container's inspect output so the new one is
 * what `docker compose up` would have created from the new image (a later `up -d` must recreate nothing):
 *
 * - `Config` minus whatever the old image put there. Left in, the old image's PATH, CMD, labels or HEALTHCHECK
 *   would override the new image's.
 * - `HostConfig` verbatim.
 * - every network with its aliases and static addresses.
 * - the compose labels verbatim, except `com.docker.compose.image`, which names the image the container runs.
 *
 * Known limit: inspect shows the merged `Config`, so a value the compose file sets to exactly what the old image
 * has as its default cannot be told from that default and is dropped with it; the new container then gets the
 * new image's default. Keeping such values instead would pin every default the old image had (PATH, the Node
 * version) onto the new one, which is worse. The compose config hash is copied, so `docker compose up -d` sees
 * no difference; a later recreate applies the compose file's value again (operations.md section 7).
 *
 * Pure functions: no Engine calls, no logging (the result carries the app's environment).
 */
import type { ContainerConfig, ContainerInspect, ImageInspect } from './engine.js'

export const COMPOSE_PROJECT = 'com.docker.compose.project'
export const COMPOSE_SERVICE = 'com.docker.compose.service'
export const COMPOSE_ONEOFF = 'com.docker.compose.oneoff'
export const COMPOSE_IMAGE = 'com.docker.compose.image'
export const VERSION_LABEL = 'org.opencontainers.image.version'
/** Suffix of the stopped old container while the new one proves itself. */
export const PREV_SUFFIX = '_spoor_prev'

export interface ImageRef {
  repo: string
  tag?: string
  digest?: string
}

/** `repo[:tag][@digest]`. The last colon is a tag only when no slash follows it (a registry port is not a tag). */
export function parseImageRef(ref: string): ImageRef {
  let rest = ref
  let digest: string | undefined
  const at = rest.indexOf('@')
  if (at >= 0) {
    digest = rest.slice(at + 1)
    rest = rest.slice(0, at)
  }
  const colon = rest.lastIndexOf(':')
  if (colon > 0 && !rest.slice(colon + 1).includes('/'))
    return { repo: rest.slice(0, colon), tag: rest.slice(colon + 1), digest }
  return { repo: rest, digest }
}

/** A container's name without the leading slash inspect adds. */
export const nameOf = (c: { Name: string }): string => c.Name.replace(/^\//, '')
/** The 12-character ID the Engine uses as default hostname and as an automatic network alias. */
export const shortId = (id: string): string => id.slice(0, 12)

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

function withoutKeys<T>(
  mine: Record<string, T> | null | undefined,
  theirs: Record<string, unknown> | null | undefined,
  keep: (key: string, value: T) => boolean = () => false,
): Record<string, T> {
  const out: Record<string, T> = {}
  for (const [k, v] of Object.entries(mine ?? {})) if (!(k in (theirs ?? {})) || keep(k, v)) out[k] = v
  return out
}

/** Fields of `Config` copied as they are when set. Everything else is either subtracted below or dropped. */
const PLAIN_KEYS = [
  'Domainname',
  'AttachStdin',
  'AttachStdout',
  'AttachStderr',
  'Tty',
  'OpenStdin',
  'StdinOnce',
  'NetworkDisabled',
  'StopTimeout',
] as const

export interface CreateBody extends ContainerConfig {
  HostConfig: Record<string, unknown>
  NetworkingConfig: { EndpointsConfig: Record<string, Record<string, unknown>> }
}

/**
 * @param image what the new container's `Image` is: the service's `repo:latest`, already moved to the new image
 * @param newImageId the image ID that reference now resolves to (goes into the compose image label)
 */
export function buildCreateBody(
  old: ContainerInspect,
  oldImage: ImageInspect,
  image: string,
  newImageId: string,
): CreateBody {
  const c = old.Config
  const img = oldImage.Config ?? {}
  const body: Record<string, unknown> = { Image: image }

  for (const k of PLAIN_KEYS) if (c[k] !== undefined && c[k] !== null) body[k] = c[k]
  // the Engine's default hostname is the container's own short ID, which the new container does not have
  if (c.Hostname && c.Hostname !== shortId(old.Id)) body.Hostname = c.Hostname
  if (c.User && c.User !== (img.User ?? '')) body.User = c.User
  if (c.WorkingDir && c.WorkingDir !== (img.WorkingDir ?? '')) body.WorkingDir = c.WorkingDir
  if (c.StopSignal && c.StopSignal !== (img.StopSignal ?? '')) body.StopSignal = c.StopSignal
  if (c.Shell && !same(c.Shell, img.Shell)) body.Shell = c.Shell
  if (c.Healthcheck && !same(c.Healthcheck, img.Healthcheck)) body.Healthcheck = c.Healthcheck

  const imageEnv = new Set(img.Env ?? [])
  body.Env = (c.Env ?? []).filter((e) => !imageEnv.has(e))

  // an overridden entrypoint resets the image's CMD, so Cmd is only the image's when the entrypoint is too
  if (same(c.Entrypoint, img.Entrypoint)) {
    if (!same(c.Cmd, img.Cmd) && c.Cmd) body.Cmd = c.Cmd
  } else {
    if (c.Entrypoint) body.Entrypoint = c.Entrypoint
    if (c.Cmd) body.Cmd = c.Cmd
  }

  const imageLabels = img.Labels ?? {}
  const labels = withoutKeys(c.Labels, imageLabels, (k, v) => imageLabels[k] !== v)
  if (COMPOSE_IMAGE in labels) labels[COMPOSE_IMAGE] = newImageId
  body.Labels = labels

  const ports = withoutKeys(c.ExposedPorts, img.ExposedPorts)
  if (Object.keys(ports).length) body.ExposedPorts = ports
  const volumes = withoutKeys(c.Volumes, img.Volumes)
  if (Object.keys(volumes).length) body.Volumes = volumes

  const endpoints: Record<string, Record<string, unknown>> = {}
  for (const [name, ep] of Object.entries(old.NetworkSettings?.Networks ?? {})) {
    const e: Record<string, unknown> = {}
    if (ep.IPAMConfig) e.IPAMConfig = ep.IPAMConfig
    if (ep.Links?.length) e.Links = ep.Links
    // the Engine adds the short ID as an alias by itself; the old container's must not follow the new one
    const aliases = (ep.Aliases ?? []).filter((a) => a !== shortId(old.Id))
    if (aliases.length) e.Aliases = aliases
    if (ep.DriverOpts && Object.keys(ep.DriverOpts).length) e.DriverOpts = ep.DriverOpts
    endpoints[name] = e
  }

  return {
    ...(body as ContainerConfig),
    HostConfig: old.HostConfig,
    NetworkingConfig: { EndpointsConfig: endpoints },
  }
}
