import { afterEach, describe, expect, it } from 'vitest'
import { isTargetVersion, preflight } from './checks.js'
import { Docker } from './engine.js'
import { appFixture, type FakeEngine, REPO, world } from './fake-engine.js'

let engine: FakeEngine | undefined
afterEach(async () => {
  await engine?.close()
  engine = undefined
})

async function check(change: (w: Awaited<ReturnType<typeof world>>) => void = () => {}, version = '0.9.0') {
  const w = await world()
  engine = w.engine
  change(w)
  const before = JSON.stringify([...w.engine.containers.values(), [...w.engine.tags]])
  const r = await preflight({
    docker: new Docker(w.engine.socketPath),
    hostname: w.updater.Config.Hostname ?? '',
    service: 'app',
    repo: REPO,
    version,
  })
  // no side effects: nothing but GETs, nothing changed
  expect(w.engine.calls).toEqual([])
  expect(JSON.stringify([...w.engine.containers.values(), [...w.engine.tags]])).toBe(before)
  return r
}
const reason = async (...args: Parameters<typeof check>) => {
  const r = await check(...args)
  return r.ok ? 'ok' : r.reason
}

describe('preflight', () => {
  it('accepts the fixture deployment and reports what it found', async () => {
    const r = await check()
    if (!r.ok) throw new Error(r.reason)
    expect(r.target.project).toBe('spoor')
    expect(r.target.from).toBe('0.7.1')
    expect(r.target.imageRef).toBe(`${REPO}:latest`)
    expect(r.target.container.Name).toBe('/spoor-app-1')
  })

  it('docker_unreachable: no Engine on the socket', async () => {
    const r = await preflight({
      docker: new Docker('/nonexistent/docker.sock'),
      hostname: 'x',
      service: 'app',
      repo: REPO,
      version: '0.9.0',
    })
    expect(r).toEqual({ ok: false, reason: 'docker_unreachable' })
  })

  it('docker_unreachable: the Engine fails mid-way', async () => {
    expect(await reason((w) => w.engine.fail(/GET \/containers\/json/, 500))).toBe('docker_unreachable')
  })

  it('docker_too_old: API below 1.44', async () => {
    expect(await reason((w) => (w.engine.apiVersion = '1.43'))).toBe('docker_too_old')
    expect(await reason((w) => (w.engine.apiVersion = '1.44'))).toBe('ok')
  })

  it('self_not_found: the hostname is not a container, or it is not part of a compose project', async () => {
    expect(await reason((w) => w.engine.containers.delete(w.updater.Id))).toBe('self_not_found')
    expect(await reason((w) => delete w.updater.Config.Labels?.['com.docker.compose.project'])).toBe(
      'self_not_found',
    )
  })

  it('not_found: the project has no container of the service', async () => {
    expect(await reason((w) => w.engine.containers.delete(w.app.Id))).toBe('not_found')
  })

  it('not_found: a one-off container (compose run) is not the service', async () => {
    expect(await reason((w) => ((w.app.Config.Labels ?? {})['com.docker.compose.oneoff'] = 'True'))).toBe(
      'not_found',
    )
  })

  it('ignores the same service of another project', async () => {
    expect(
      await reason((w) => {
        const other = appFixture()
        other.Id = 'a'.repeat(64)
        other.Name = '/other-app-1'
        ;(other.Config.Labels ?? {})['com.docker.compose.project'] = 'other'
        w.engine.addContainer(other)
      }),
    ).toBe('ok')
  })

  it('multiple_instances: a scaled service', async () => {
    expect(
      await reason((w) => {
        const second = appFixture()
        second.Id = 'b'.repeat(64)
        second.Name = '/spoor-app-2'
        w.engine.addContainer(second)
      }),
    ).toBe('multiple_instances')
  })

  it('leftover_previous: a _spoor_prev container of an earlier update', async () => {
    expect(
      await reason((w) => {
        const prev = appFixture()
        prev.Id = 'c'.repeat(64)
        prev.Name = '/spoor-app-1_spoor_prev'
        w.engine.addContainer(prev)
      }),
    ).toBe('leftover_previous')
  })

  it('repo_not_allowed: the local build, another repository, or a local image under the right name', async () => {
    expect(await reason((w) => (w.app.Config.Image = 'spoor-memory:local'))).toBe('repo_not_allowed')
    expect(await reason((w) => (w.app.Config.Image = 'ghcr.io/someone/spoor-memory:latest'))).toBe(
      'repo_not_allowed',
    )
    expect(await reason((w) => (w.app.Config.Image = 'docker.io/spectado/spoor-memory:latest'))).toBe(
      'repo_not_allowed',
    )
    // `build:` with the published name: the image has no registry digest
    expect(await reason((w) => (w.oldImage.RepoDigests = []))).toBe('repo_not_allowed')
    expect(await reason((w) => (w.oldImage.RepoDigests = ['ghcr.io/someone/spoor-memory@sha256:abc']))).toBe(
      'repo_not_allowed',
    )
  })

  it('tag_not_latest: a version pin, a minor pin, a digest, no tag', async () => {
    for (const ref of [
      `${REPO}:0.9.0`,
      `${REPO}:0.9`,
      `${REPO}@sha256:abc`,
      `${REPO}:latest@sha256:abc`,
      REPO,
    ])
      expect(await reason((w) => (w.app.Config.Image = ref)), ref).toBe('tag_not_latest')
  })

  it('version_unknown: the running image has no usable version label', async () => {
    const label = 'org.opencontainers.image.version'
    expect(await reason((w) => delete w.oldImage.Config?.Labels?.[label])).toBe('version_unknown')
    expect(await reason((w) => ((w.oldImage.Config?.Labels ?? {})[label] = 'develop'))).toBe(
      'version_unknown',
    )
    expect(await reason((w) => ((w.oldImage.Config?.Labels ?? {})[label] = '0.0.0'))).toBe('version_unknown')
  })

  it('not_newer: the same version or an older one', async () => {
    expect(await reason(undefined, '0.7.1')).toBe('not_newer')
    expect(await reason(undefined, '0.7.0')).toBe('not_newer')
    expect(await reason(undefined, '0.7.2')).toBe('ok')
  })

  it('reads the running version from the image label, not from anything the container says', async () => {
    expect(
      await reason((w) => {
        // a container claiming to be older than its image
        ;(w.app.Config.Labels ?? {})['org.opencontainers.image.version'] = '0.1.0'
      }, '0.7.1'),
    ).toBe('not_newer')
  })

  it('anonymous_volume: a volume the Engine named itself', async () => {
    expect(
      await reason((w) => w.app.Mounts?.push({ Type: 'volume', Name: 'd'.repeat(64), Destination: '/data' })),
    ).toBe('anonymous_volume')
  })

  it('no_shared_network: the updater could not ask the new container for its version', async () => {
    expect(await reason((w) => delete w.app.NetworkSettings?.Networks?.spoor_updater)).toBe(
      'no_shared_network',
    )
  })
})

describe('isTargetVersion', () => {
  it('accepts x.y.z only', () => {
    expect(isTargetVersion('0.9.0')).toBe(true)
    expect(isTargetVersion('10.20.30')).toBe(true)
    for (const v of [
      '0.9',
      'v0.9.0',
      '0.9.0-rc.1',
      '0.9.0\n',
      'latest',
      '0.0.0',
      '0.9.0&tag=x',
      '1'.repeat(40),
      9,
    ])
      expect(isTargetVersion(v), String(v)).toBe(false)
  })
})
