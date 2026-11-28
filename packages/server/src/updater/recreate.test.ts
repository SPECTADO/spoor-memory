import { describe, expect, it } from 'vitest'
import { appFixture, imageFixture, REPO, release, updaterFixture } from './fake-engine.js'
import { buildCreateBody, COMPOSE_IMAGE, parseImageRef, shortId } from './recreate.js'

const NEW_ID = 'sha256:1111111111111111111111111111111111111111111111111111111111111111'
const build = (c = appFixture(), img = imageFixture()) => buildCreateBody(c, img, `${REPO}:latest`, NEW_ID)

describe('parseImageRef', () => {
  it('splits repository, tag and digest', () => {
    expect(parseImageRef('ghcr.io/spectado/spoor-memory:latest')).toEqual({
      repo: 'ghcr.io/spectado/spoor-memory',
      tag: 'latest',
    })
    expect(parseImageRef('spoor-memory:local')).toEqual({ repo: 'spoor-memory', tag: 'local' })
    expect(parseImageRef('ghcr.io/spectado/spoor-memory')).toEqual({ repo: 'ghcr.io/spectado/spoor-memory' })
    expect(parseImageRef('ghcr.io/spectado/spoor-memory:0.9.0@sha256:abc')).toEqual({
      repo: 'ghcr.io/spectado/spoor-memory',
      tag: '0.9.0',
      digest: 'sha256:abc',
    })
  })

  it('does not take a registry port for a tag', () => {
    expect(parseImageRef('localhost:5000/spoor-memory')).toEqual({ repo: 'localhost:5000/spoor-memory' })
    expect(parseImageRef('localhost:5000/spoor-memory:latest')).toEqual({
      repo: 'localhost:5000/spoor-memory',
      tag: 'latest',
    })
  })
})

describe('buildCreateBody (fixtures recorded from a compose-created container)', () => {
  it('drops everything the old image put into Config', () => {
    const body = build()
    const imageEnv = imageFixture().Config?.Env ?? []
    expect(imageEnv.length).toBeGreaterThan(3)
    // PATH, NODE_VERSION, NODE_ENV, SPOOR_PORT ... come back from the new image, with its values
    for (const e of imageEnv) expect(body.Env).not.toContain(e)
    expect(body.Env).toContain('DATABASE_URL=postgres://spoor_app:fixture-app-password@db:5432/spoor')
    expect(body.Env).toHaveLength((appFixture().Config.Env ?? []).length - imageEnv.length)
    // the image's CMD, ENTRYPOINT, WORKDIR, USER and EXPOSE are not repeated
    for (const k of ['Cmd', 'Entrypoint', 'WorkingDir', 'User', 'ExposedPorts', 'Volumes'])
      expect(body, k).not.toHaveProperty(k)
    // compose's healthcheck differs from the image's HEALTHCHECK, so it is the service's own
    expect(body.Healthcheck).toEqual(appFixture().Config.Healthcheck)
    expect(body.StopTimeout).toBe(40)
  })

  it('known limit: a compose value equal to the old image default is taken for that default', () => {
    // inspect cannot tell the two apart. The shipped files have such a pair (SPOOR_PG_BIN_DIR), so the new
    // container gets the NEW image's default for it, whatever the compose file says (operations.md section 7)
    const app = appFixture()
    const image = imageFixture()
    const imageDefault = (app.Config.Env ?? []).find((e) => e.startsWith('SPOOR_PG_BIN_DIR='))
    expect(imageDefault).toBe('SPOOR_PG_BIN_DIR=/usr/lib/postgresql/17/bin')
    // as the Dockerfile of 0.9 has it: `ENV SPOOR_PG_BIN_DIR=/usr/lib/postgresql/17/bin`
    if (image.Config) image.Config.Env = [...(image.Config.Env ?? []), imageDefault ?? '']
    const body = buildCreateBody(app, image, `${REPO}:latest`, 'sha256:new')
    expect(body.Env).not.toContain(imageDefault)
    // one that differs from the image default is an explicit setting and is kept
    app.Config.Env = [...(app.Config.Env ?? []), 'SPOOR_PG_BIN_DIR=/opt/pg/bin']
    expect(buildCreateBody(app, image, `${REPO}:latest`, 'sha256:new').Env).toContain(
      'SPOOR_PG_BIN_DIR=/opt/pg/bin',
    )
  })

  it('keeps a setting that only happens to carry the image key with another value', () => {
    const c = appFixture()
    c.Config.Env = [...(c.Config.Env ?? []), 'NODE_ENV=staging']
    c.Config.User = '1234'
    c.Config.Cmd = ['node', 'dist/index.js', '--flag']
    const body = build(c)
    expect(body.Env).toContain('NODE_ENV=staging')
    expect(body.User).toBe('1234')
    expect(body.Cmd).toEqual(['node', 'dist/index.js', '--flag'])
    expect(body).not.toHaveProperty('Entrypoint')
  })

  it('keeps the command of a container that overrides the entrypoint', () => {
    const c = appFixture()
    c.Config.Entrypoint = ['/bin/sh', '-c']
    const body = build(c)
    expect(body.Entrypoint).toEqual(['/bin/sh', '-c'])
    expect(body.Cmd).toEqual(['node', 'dist/index.js'])
  })

  it('drops the image healthcheck when the service has none of its own', () => {
    const c = appFixture()
    c.Config.Healthcheck = imageFixture().Config?.Healthcheck
    expect(build(c)).not.toHaveProperty('Healthcheck')
  })

  it('keeps the compose labels verbatim, points the image label at the new image, drops the image labels', () => {
    const old = appFixture().Config.Labels ?? {}
    const labels = build().Labels ?? {}
    const compose = Object.keys(old).filter((k) => k.startsWith('com.docker.compose.'))
    expect(compose.length).toBeGreaterThan(8)
    for (const k of compose) if (k !== COMPOSE_IMAGE) expect(labels[k], k).toBe(old[k])
    expect(old[COMPOSE_IMAGE]).toBe(imageFixture().Id)
    expect(labels[COMPOSE_IMAGE]).toBe(NEW_ID)
    expect(Object.keys(labels).filter((k) => k.startsWith('org.opencontainers.'))).toEqual([])
    expect(Object.keys(labels).sort()).toEqual(compose.sort())
  })

  it('clears the default hostname and never sends a MAC address', () => {
    const c = appFixture()
    expect(c.Config.Hostname).toBe(shortId(c.Id))
    expect(build(c)).not.toHaveProperty('Hostname')
    expect(JSON.stringify(build(c))).not.toMatch(/MacAddress/)
    c.Config.Hostname = 'spoor-host'
    expect(build(c).Hostname).toBe('spoor-host')
  })

  it('passes HostConfig verbatim', () => {
    const c = appFixture()
    expect(build(c).HostConfig).toEqual(c.HostConfig)
    expect(build(c).HostConfig.Binds).toEqual(['spoor_spoor-backups:/var/lib/spoor/backups:rw'])
    expect(build(c).HostConfig.RestartPolicy).toEqual({ Name: 'unless-stopped', MaximumRetryCount: 0 })
  })

  it('attaches every network with its aliases, minus the old short ID', () => {
    const c = appFixture()
    const short = shortId(c.Id)
    expect(c.NetworkSettings?.Networks?.spoor_default?.Aliases).toContain(short)
    expect(build(c).NetworkingConfig.EndpointsConfig).toEqual({
      spoor_default: { Aliases: ['spoor-app-1', 'app'] },
      spoor_updater: { Aliases: ['spoor-app-1', 'app'] },
    })
  })

  it('carries a static address and links', () => {
    const c = appFixture()
    const net = c.NetworkSettings?.Networks?.spoor_default
    if (!net) throw new Error('fixture')
    net.IPAMConfig = { IPv4Address: '172.20.0.50' }
    net.Links = ['db:database']
    expect(build(c).NetworkingConfig.EndpointsConfig.spoor_default).toEqual({
      IPAMConfig: { IPv4Address: '172.20.0.50' },
      Links: ['db:database'],
      Aliases: ['spoor-app-1', 'app'],
    })
  })

  it('names the service image, not an image ID', () => {
    expect(build().Image).toBe(`${REPO}:latest`)
  })

  it('rebuilds the updater service too: its command and disabled healthcheck are its own', () => {
    const body = build(updaterFixture())
    expect(body.Cmd).toEqual(['node', 'dist/updater.js'])
    expect(body.User).toBe('0:0')
    expect(body.Healthcheck?.Test).toEqual(['NONE'])
    expect(body.Env).toEqual(['SPOOR_UPDATER_SECRET=fixture-updater-secret-0123456789abcdef'])
    expect(body.HostConfig.ReadonlyRootfs).toBe(true)
    expect(body.HostConfig.CapDrop).toEqual(['ALL'])
    expect(Object.keys(body.NetworkingConfig.EndpointsConfig)).toEqual(['spoor_updater'])
  })

  it('is stable: a container created from the body gives the same body again', () => {
    // the Engine merges the new image's defaults back in; subtracting them must return what was sent
    const first = build()
    const next = release('0.9.0')
    const img = next.Config ?? {}
    const recreated = {
      ...appFixture(),
      Id: 'f'.repeat(64),
      Image: next.Id,
      Config: {
        ...img,
        ...first,
        Hostname: 'f'.repeat(12),
        Env: [...(first.Env ?? []), ...(img.Env ?? [])],
        Labels: { ...img.Labels, ...first.Labels },
      },
    }
    const second = buildCreateBody(recreated, next, `${REPO}:latest`, NEW_ID)
    expect(second.Env).toEqual(first.Env)
    expect(second.Labels).toEqual(first.Labels)
    expect(Object.keys(second).sort()).toEqual(Object.keys(first).sort())
  })
})
