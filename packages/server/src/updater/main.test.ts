import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_REPO, jsonLogger, readSecret, readTarget, UpdaterConfigError } from './main.js'

const GOOD = 'a'.repeat(32)

describe('updater configuration', () => {
  it('needs a secret of at least 32 characters, and says what is wrong without echoing it', () => {
    expect(readSecret({ SPOOR_UPDATER_SECRET: GOOD })).toBe(GOOD)
    expect(() => readSecret({})).toThrow(/SPOOR_UPDATER_SECRET is not set/)
    // compose passes an empty string when .env has no secret
    expect(() => readSecret({ SPOOR_UPDATER_SECRET: '' })).toThrow(UpdaterConfigError)
    const short = 'short-secret-value'
    expect(() => readSecret({ SPOOR_UPDATER_SECRET: short })).toThrow(/at least 32 characters/)
    try {
      readSecret({ SPOOR_UPDATER_SECRET: short })
    } catch (err) {
      expect((err as Error).message).not.toContain(short)
    }
  })

  it('reads the secret from a file, and refuses both at once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spoor-upd-secret-'))
    try {
      const file = join(dir, 'secret')
      writeFileSync(file, `${GOOD}\n`)
      expect(readSecret({ SPOOR_UPDATER_SECRET_FILE: file })).toBe(GOOD)
      expect(() => readSecret({ SPOOR_UPDATER_SECRET: GOOD, SPOOR_UPDATER_SECRET_FILE: file })).toThrow(
        /both set/,
      )
      expect(() => readSecret({ SPOOR_UPDATER_SECRET_FILE: join(dir, 'missing') })).toThrow(
        /cannot read file/,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('defaults to the app service and the official repository', () => {
    expect(readTarget({})).toEqual({ service: 'app', repo: DEFAULT_REPO })
    expect(readTarget({ SPOOR_UPDATER_SERVICE: '', SPOOR_UPDATER_IMAGE_REPO: '' })).toEqual({
      service: 'app',
      repo: 'ghcr.io/spectado/spoor-memory',
    })
    expect(
      readTarget({ SPOOR_UPDATER_SERVICE: 'spoor', SPOOR_UPDATER_IMAGE_REPO: 'localhost:5000/spoor-memory' }),
    ).toEqual({ service: 'spoor', repo: 'localhost:5000/spoor-memory' })
  })

  it('refuses a repository with a tag or a digest, and a service that is not a name', () => {
    for (const repo of [
      'ghcr.io/spectado/spoor-memory:latest',
      'ghcr.io/spectado/spoor-memory@sha256:abc',
      'a b',
      '/x',
    ])
      expect(() => readTarget({ SPOOR_UPDATER_IMAGE_REPO: repo }), repo).toThrow(UpdaterConfigError)
    expect(() => readTarget({ SPOOR_UPDATER_SERVICE: 'app db' })).toThrow(UpdaterConfigError)
    expect(() => readTarget({ SPOOR_UPDATER_SERVICE: 'app=x' })).toThrow(UpdaterConfigError)
  })

  it('logs JSON lines', () => {
    const lines: string[] = []
    jsonLogger((l) => lines.push(l))('info', 'pulled', { to: '0.9.0' })
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ level: 'info', msg: 'pulled', to: '0.9.0' })
    expect(lines[0]?.endsWith('\n')).toBe(true)
  })
})
