import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigError, DEFAULT_UPDATE_URL, DEFAULT_UPDATER_URL, loadConfig, SECRET_VARS } from './config.js'

const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/spoor' }

describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig(base)
    expect(c.SPOOR_PORT).toBe(3000)
    expect(c.SPOOR_JOBS).toBe('on')
    // no default since 0.10.0: unset means the database decides, else `local` (embedding-providers.md 7.2)
    expect(c.SPOOR_EMBEDDING_DEFAULT).toBeUndefined()
    expect(c.SPOOR_OLLAMA_AUTO_PULL).toBeUndefined()
    expect(c.publicOrigin).toBe('http://localhost:3000')
    expect(c.cookieSecure).toBe(false)
    expect(c.trustedProxies).toBeNull()
  })

  it('SPOOR_TRUST_PROXY: off by default, parsed when set, an invalid entry is a config problem', () => {
    expect(loadConfig({ ...base, SPOOR_TRUST_PROXY: '' }).trustedProxies).toBeNull()
    expect(loadConfig({ ...base, SPOOR_TRUST_PROXY: 'private' }).trustedProxies?.has('172.18.0.2')).toBe(true)
    expect(() => loadConfig({ ...base, SPOOR_TRUST_PROXY: 'everyone' })).toThrow(/SPOOR_TRUST_PROXY/)
  })

  it('treats empty strings as unset (compose passes empty defaults)', () => {
    const c = loadConfig({
      ...base,
      SPOOR_OPENAI_API_KEY: '',
      SPOOR_OPENAI_EMBED_DIMS: '',
      SPOOR_ADMIN_EMAIL: '',
    })
    expect(c.SPOOR_OPENAI_API_KEY).toBeUndefined()
    expect(c.SPOOR_OPENAI_EMBED_DIMS).toBe(1536)
  })

  it('reads secrets from _FILE and trims the newline', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spoor-cfg-'))
    const f = join(dir, 'db')
    writeFileSync(f, 'postgres://a:b@db:5432/spoor\n')
    expect(loadConfig({ DATABASE_URL_FILE: f }).DATABASE_URL).toBe('postgres://a:b@db:5432/spoor')
  })

  it('rejects both NAME and NAME_FILE, and lists all problems without secret values', () => {
    try {
      loadConfig({
        ...base,
        DATABASE_URL_FILE: '/nonexistent',
        SPOOR_PORT: 'abc',
        SPOOR_ADMIN_PASSWORD: 'short',
      })
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError)
      const msg = (e as ConfigError).message
      expect(msg).toContain('DATABASE_URL and DATABASE_URL_FILE are both set')
      expect(msg).toContain('SPOOR_PORT')
      expect(msg).toContain('SPOOR_ADMIN_PASSWORD')
      expect(msg).not.toContain('short')
    }
  })

  it('requires voyage model and dims when the key is set', () => {
    expect(() => loadConfig({ ...base, SPOOR_VOYAGE_API_KEY: 'k' })).toThrow(/SPOOR_VOYAGE_EMBED_MODEL/)
  })

  it('ollama is off without a URL, defaults to embeddinggemma/768, and cannot be the default without one', () => {
    expect(loadConfig(base).SPOOR_OLLAMA_URL).toBeUndefined()
    const c = loadConfig({
      ...base,
      SPOOR_OLLAMA_URL: 'http://ollama:11434',
      SPOOR_EMBEDDING_DEFAULT: 'ollama',
    })
    expect(c).toMatchObject({ SPOOR_OLLAMA_EMBED_MODEL: 'embeddinggemma', SPOOR_OLLAMA_EMBED_DIMS: 768 })
    expect(() => loadConfig({ ...base, SPOOR_EMBEDDING_DEFAULT: 'ollama' })).toThrow(
      /ollama needs SPOOR_OLLAMA_URL/,
    )
    expect(() => loadConfig({ ...base, SPOOR_OLLAMA_URL: 'ollama:11434' })).toThrow(/SPOOR_OLLAMA_URL/)
    // compose passes `${VAR:-}`: empty is unset
    expect(loadConfig({ ...base, SPOOR_EMBEDDING_DEFAULT: '' }).SPOOR_EMBEDDING_DEFAULT).toBeUndefined()
    expect(() =>
      loadConfig({ ...base, SPOOR_OLLAMA_URL: 'http://o', SPOOR_OLLAMA_EMBED_MODEL: "x'; drop" }),
    ).toThrow(/SPOOR_OLLAMA_EMBED_MODEL/)
  })

  it('SPOOR_PUSH_CONCURRENCY: 3 by default, 1..64, an empty string is unset', () => {
    expect(loadConfig(base).SPOOR_PUSH_CONCURRENCY).toBe(3)
    expect(loadConfig({ ...base, SPOOR_PUSH_CONCURRENCY: '1' }).SPOOR_PUSH_CONCURRENCY).toBe(1)
    expect(loadConfig({ ...base, SPOOR_PUSH_CONCURRENCY: '' }).SPOOR_PUSH_CONCURRENCY).toBe(3)
    expect(() => loadConfig({ ...base, SPOOR_PUSH_CONCURRENCY: '0' })).toThrow(/SPOOR_PUSH_CONCURRENCY/)
    expect(() => loadConfig({ ...base, SPOOR_PUSH_CONCURRENCY: '65' })).toThrow(/SPOOR_PUSH_CONCURRENCY/)
  })

  it('SPOOR_UPDATE_CHECK: on by default with the GitHub file, off switches it off, a bad URL is a problem', () => {
    const c = loadConfig(base)
    expect(c.SPOOR_UPDATE_CHECK).toBe('on')
    expect(c.SPOOR_UPDATE_URL).toBe(DEFAULT_UPDATE_URL)
    expect(DEFAULT_UPDATE_URL).toBe(
      'https://raw.githubusercontent.com/SPECTADO/spoor-memory/main/deploy/latest-release.json',
    )
    expect(loadConfig({ ...base, SPOOR_UPDATE_CHECK: 'off' }).SPOOR_UPDATE_CHECK).toBe('off')
    expect(loadConfig({ ...base, SPOOR_UPDATE_CHECK: '', SPOOR_UPDATE_URL: '' }).SPOOR_UPDATE_CHECK).toBe(
      'on',
    )
    const mirror = 'https://mirror.example/latest-release.json'
    expect(loadConfig({ ...base, SPOOR_UPDATE_URL: mirror }).SPOOR_UPDATE_URL).toBe(mirror)
    expect(() => loadConfig({ ...base, SPOOR_UPDATE_CHECK: 'yes' })).toThrow(/SPOOR_UPDATE_CHECK/)
    expect(() => loadConfig({ ...base, SPOOR_UPDATE_URL: 'ftp://x/y' })).toThrow(/SPOOR_UPDATE_URL/)
  })

  it('one-click update: off without SPOOR_UPDATER_SECRET; the secret is 32 characters or more, also from a file', () => {
    const off = loadConfig({ ...base, SPOOR_UPDATER_SECRET: '' })
    expect(off.SPOOR_UPDATER_SECRET).toBeUndefined()
    expect(off.SPOOR_UPDATER_URL).toBe(DEFAULT_UPDATER_URL)
    expect(DEFAULT_UPDATER_URL).toBe('http://updater:8765')
    const secret = 'x'.repeat(32)
    const on = loadConfig({
      ...base,
      SPOOR_UPDATER_SECRET: secret,
      SPOOR_UPDATER_URL: 'http://10.0.0.5:9000',
    })
    expect(on.SPOOR_UPDATER_SECRET).toBe(secret)
    expect(on.SPOOR_UPDATER_URL).toBe('http://10.0.0.5:9000')
    const dir = mkdtempSync(join(tmpdir(), 'spoor-cfg-'))
    writeFileSync(join(dir, 'updater'), `${secret}\n`)
    expect(
      loadConfig({ ...base, SPOOR_UPDATER_SECRET_FILE: join(dir, 'updater') }).SPOOR_UPDATER_SECRET,
    ).toBe(secret)
    try {
      loadConfig({ ...base, SPOOR_UPDATER_SECRET: 'too-short-secret', SPOOR_UPDATER_URL: 'ftp://updater' })
      expect.unreachable()
    } catch (err) {
      const problems = (err as ConfigError).problems.join('\n')
      expect(problems).toContain('SPOOR_UPDATER_SECRET: must be at least 32 characters')
      expect(problems).toContain('SPOOR_UPDATER_URL: must be http or https')
      expect(problems).not.toContain('too-short-secret')
    }
  })

  it('rejects a public URL with a path', () => {
    expect(() => loadConfig({ ...base, SPOOR_PUBLIC_URL: 'https://x.example/app' })).toThrow(
      /SPOOR_PUBLIC_URL/,
    )
    expect(loadConfig({ ...base, SPOOR_PUBLIC_URL: 'https://x.example' }).cookieSecure).toBe(true)
  })

  it('backups: SPOOR_BACKUP_DIR and SPOOR_PG_BIN_DIR are optional absolute paths', () => {
    const c = loadConfig(base)
    expect(c.SPOOR_BACKUP_DIR).toBeUndefined()
    expect(c.SPOOR_PG_BIN_DIR).toBeUndefined()
    expect(
      loadConfig({ ...base, SPOOR_BACKUP_DIR: '', SPOOR_PG_BIN_DIR: '' }).SPOOR_BACKUP_DIR,
    ).toBeUndefined()
    const set = loadConfig({
      ...base,
      SPOOR_BACKUP_DIR: '/var/lib/spoor/backups',
      SPOOR_PG_BIN_DIR: '/usr/lib/postgresql/17/bin',
    })
    expect(set).toMatchObject({
      SPOOR_BACKUP_DIR: '/var/lib/spoor/backups',
      SPOOR_PG_BIN_DIR: '/usr/lib/postgresql/17/bin',
    })
    expect(() => loadConfig({ ...base, SPOOR_BACKUP_DIR: 'backups' })).toThrow(/SPOOR_BACKUP_DIR/)
    expect(() => loadConfig({ ...base, SPOOR_PG_BIN_DIR: './bin' })).toThrow(/SPOOR_PG_BIN_DIR/)
  })
  describe('SPOOR_SECRETS_KEY (embedding-providers.md section 9.1)', () => {
    const raw = Buffer.alloc(32, 7)
    const other = Buffer.alloc(32, 9).toString('base64')

    it('is optional; base64, base64url and hex of 32+ bytes are accepted', () => {
      expect(loadConfig(base).SPOOR_SECRETS_KEY).toBeUndefined()
      expect(loadConfig({ ...base, SPOOR_SECRETS_KEY: '' }).SPOOR_SECRETS_KEY).toBeUndefined()
      for (const key of [raw.toString('base64'), raw.toString('base64url'), raw.toString('hex')]) {
        expect(loadConfig({ ...base, SPOOR_SECRETS_KEY: key }).SPOOR_SECRETS_KEY).toBe(key)
      }
    })

    it('refuses a passphrase or a short key, without echoing it', () => {
      for (const key of ['my secret passphrase is long enough', Buffer.alloc(16, 1).toString('base64')]) {
        try {
          loadConfig({ ...base, SPOOR_SECRETS_KEY: key })
          expect.unreachable()
        } catch (err) {
          const problems = (err as ConfigError).problems.join('\n')
          expect(problems).toContain('SPOOR_SECRETS_KEY: must be base64, base64url or hex of at least 32')
          expect(problems).not.toContain(key)
        }
      }
      expect(() =>
        loadConfig({ ...base, SPOOR_SECRETS_KEY: other, SPOOR_SECRETS_KEY_PREVIOUS: 'short' }),
      ).toThrow(/SPOOR_SECRETS_KEY_PREVIOUS: must be base64/)
    })

    it('reads both keys from _FILE; a variable and its _FILE together are refused', () => {
      const dir = mkdtempSync(join(tmpdir(), 'spoor-cfg-'))
      writeFileSync(join(dir, 'key'), `${raw.toString('base64')}\n`)
      writeFileSync(join(dir, 'prev'), `${other}\n`)
      const c = loadConfig({
        ...base,
        SPOOR_SECRETS_KEY_FILE: join(dir, 'key'),
        SPOOR_SECRETS_KEY_PREVIOUS_FILE: join(dir, 'prev'),
      })
      expect(c.SPOOR_SECRETS_KEY).toBe(raw.toString('base64'))
      expect(c.SPOOR_SECRETS_KEY_PREVIOUS).toBe(other)
      expect(() =>
        loadConfig({ ...base, SPOOR_SECRETS_KEY: other, SPOOR_SECRETS_KEY_FILE: join(dir, 'key') }),
      ).toThrow(/SPOOR_SECRETS_KEY and SPOOR_SECRETS_KEY_FILE are both set/)
      expect(() =>
        loadConfig({
          ...base,
          SPOOR_SECRETS_KEY: raw.toString('hex'),
          SPOOR_SECRETS_KEY_PREVIOUS: other,
          SPOOR_SECRETS_KEY_PREVIOUS_FILE: join(dir, 'prev'),
        }),
      ).toThrow(/SPOOR_SECRETS_KEY_PREVIOUS and SPOOR_SECRETS_KEY_PREVIOUS_FILE are both set/)
    })

    it('_PREVIOUS needs the current key and must differ from it (also in another encoding)', () => {
      expect(() => loadConfig({ ...base, SPOOR_SECRETS_KEY_PREVIOUS: other })).toThrow(
        /SPOOR_SECRETS_KEY_PREVIOUS: set without SPOOR_SECRETS_KEY/,
      )
      expect(() =>
        loadConfig({
          ...base,
          SPOOR_SECRETS_KEY: raw.toString('base64'),
          SPOOR_SECRETS_KEY_PREVIOUS: raw.toString('hex'),
        }),
      ).toThrow(/SPOOR_SECRETS_KEY_PREVIOUS: is the same key as SPOOR_SECRETS_KEY/)
      const ok = loadConfig({
        ...base,
        SPOOR_SECRETS_KEY: raw.toString('hex'),
        SPOOR_SECRETS_KEY_PREVIOUS: other,
      })
      expect(ok.SPOOR_SECRETS_KEY_PREVIOUS).toBe(other)
    })

    // Compose hands over only what its file names: a key that stays in .env makes a rotation look finished while
    // the stored secrets cannot be read any more
    it.each(['docker-compose.yml', 'deploy/docker-compose.yml'])('%s passes both keys to the app', (file) => {
      const compose = readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8')
      const app = compose.split(/^ {2}(?=\w+:)/m).find((service) => service.startsWith('app:'))
      for (const name of ['SPOOR_SECRETS_KEY', 'SPOOR_SECRETS_KEY_PREVIOUS']) {
        expect(app).toContain(`      ${name}: \${${name}:-}`)
      }
    })

    it('all four variables are secrets (SECRET_VARS plus the _FILE form)', () => {
      expect(SECRET_VARS).toContain('SPOOR_SECRETS_KEY')
      expect(SECRET_VARS).toContain('SPOOR_SECRETS_KEY_PREVIOUS')
    })
  })
})

describe('embedding env of 0.10.0', () => {
  const env = { DATABASE_URL: 'postgres://u:p@h/db' }

  it('SPOOR_EMBEDDING_DEFAULT takes any provider id; another shape is a config problem', () => {
    expect(loadConfig({ ...env, SPOOR_EMBEDDING_DEFAULT: 'lmstudio' }).SPOOR_EMBEDDING_DEFAULT).toBe(
      'lmstudio',
    )
    expect(loadConfig({ ...env, SPOOR_EMBEDDING_DEFAULT: 'local' }).SPOOR_EMBEDDING_DEFAULT).toBe('local')
    expect(() => loadConfig({ ...env, SPOOR_EMBEDDING_DEFAULT: 'LM Studio' })).toThrow(
      /SPOOR_EMBEDDING_DEFAULT/,
    )
    expect(() => loadConfig({ ...env, SPOOR_EMBEDDING_DEFAULT: 'openai' })).toThrow(
      /openai needs SPOOR_OPENAI_API_KEY/,
    )
  })

  it('SPOOR_OLLAMA_AUTO_PULL is true, false or unset', () => {
    expect(loadConfig({ ...env, SPOOR_OLLAMA_AUTO_PULL: 'false' }).SPOOR_OLLAMA_AUTO_PULL).toBe(false)
    expect(loadConfig({ ...env, SPOOR_OLLAMA_AUTO_PULL: 'true' }).SPOOR_OLLAMA_AUTO_PULL).toBe(true)
    expect(loadConfig({ ...env, SPOOR_OLLAMA_AUTO_PULL: '' }).SPOOR_OLLAMA_AUTO_PULL).toBeUndefined()
    expect(() => loadConfig({ ...env, SPOOR_OLLAMA_AUTO_PULL: 'yes' })).toThrow(/SPOOR_OLLAMA_AUTO_PULL/)
  })
})
