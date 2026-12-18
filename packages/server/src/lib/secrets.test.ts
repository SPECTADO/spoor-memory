import { hkdfSync, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  createSecrets,
  decodeSecretsKey,
  kidOf,
  type RekeyStore,
  rekeySecrets,
  SEALED_RE,
  type SealedRow,
  type SecretBinding,
  SecretsKeyMissingError,
  SecretUnavailable,
  secretOrigin,
} from './secrets.js'

const KEY_A = Buffer.alloc(32, 1).toString('base64')
const KEY_B = Buffer.alloc(32, 2).toString('hex')
const binding: SecretBinding = { providerId: 'lmstudio', kind: 'openai_compatible', origin: 'http://lm:1234' }

describe('decodeSecretsKey', () => {
  it('accepts base64, base64url (padded or not) and hex of at least 32 bytes', () => {
    const raw = randomBytes(32)
    expect(decodeSecretsKey(raw.toString('base64'))?.equals(raw)).toBe(true)
    expect(decodeSecretsKey(raw.toString('base64url'))?.equals(raw)).toBe(true)
    expect(decodeSecretsKey(raw.toString('hex'))?.equals(raw)).toBe(true)
    expect(decodeSecretsKey(` ${raw.toString('base64')}\n`)?.equals(raw)).toBe(true)
    expect(decodeSecretsKey(randomBytes(48).toString('base64'))?.length).toBe(48)
  })

  it('refuses passphrases, short keys and broken encodings', () => {
    expect(decodeSecretsKey('correct horse battery staple and more words')).toBeNull()
    expect(decodeSecretsKey('hunter2')).toBeNull()
    expect(decodeSecretsKey(randomBytes(31).toString('base64'))).toBeNull()
    expect(decodeSecretsKey(randomBytes(31).toString('hex'))).toBeNull()
    expect(decodeSecretsKey('')).toBeNull()
    expect(decodeSecretsKey(`${randomBytes(32).toString('base64')}x`)).toBeNull()
    expect(decodeSecretsKey('a+b-'.repeat(12))).toBeNull() // mixed alphabets
  })
})

describe('secretOrigin', () => {
  it('normalises scheme, host and port', () => {
    expect(secretOrigin('https://API.OpenAI.com/v1')).toBe('https://api.openai.com:443')
    expect(secretOrigin('https://api.openai.com:443')).toBe('https://api.openai.com:443')
    expect(secretOrigin('http://ollama:11434/')).toBe('http://ollama:11434')
    expect(secretOrigin('http://lm')).toBe('http://lm:80')
  })
})

describe('createSecrets', () => {
  it('seal and open round trip; every seal uses a fresh IV', () => {
    const s = createSecrets({ current: KEY_A })
    const a = s.seal(binding, 'sk-test-123')
    const b = s.seal(binding, 'sk-test-123')
    expect(a).toMatch(SEALED_RE)
    expect(a.startsWith(`v1.${s.keyId()}.`)).toBe(true)
    expect(a).not.toBe(b)
    expect(a).not.toContain('sk-test')
    expect(s.open(binding, a)).toBe('sk-test-123')
    expect(s.open(binding, b)).toBe('sk-test-123')
  })

  it('the kid is HKDF-SHA256 of the key (salt spoor-secrets, info "v1 kid", 8 bytes) and stable', () => {
    const ikm = Buffer.from(KEY_A, 'base64')
    const expected = Buffer.from(hkdfSync('sha256', ikm, 'spoor-secrets', 'v1 kid', 8)).toString('base64url')
    const s = createSecrets({ current: KEY_A })
    expect(s.keyId()).toBe(expected)
    expect(s.keyId()).toHaveLength(11)
    expect(createSecrets({ current: Buffer.alloc(32, 1).toString('base64url') }).keyId()).toBe(expected)
    expect(createSecrets({ current: Buffer.alloc(32, 1).toString('hex') }).keyId()).toBe(expected)
    expect(createSecrets({ current: KEY_B }).keyId()).not.toBe(expected)
  })

  it('a wrong AAD (other provider id, kind or origin) does not decrypt', () => {
    const s = createSecrets({ current: KEY_A })
    const sealed = s.seal(binding, 'k')
    for (const other of [
      { ...binding, providerId: 'other' },
      { ...binding, kind: 'openai' },
      { ...binding, origin: 'http://evil.example:1234' },
    ]) {
      const r = s.open(other, sealed)
      expect(r).toBeInstanceOf(SecretUnavailable)
      expect((r as SecretUnavailable).reason).toBe('decrypt_failed')
    }
  })

  it('a judge ciphertext is bound to its table: it does not open as an embedding provider secret, nor the reverse', () => {
    const s = createSecrets({ current: KEY_A })
    const judge: SecretBinding = {
      providerId: 'default',
      kind: 'ollama',
      origin: 'http://gpu:11434',
      table: 'judge_providers',
    }
    const sealed = s.seal(judge, 'judge-key-text')
    expect(s.open(judge, sealed)).toBe('judge-key-text')
    expect(s.open({ ...judge, table: undefined }, sealed)).toBeInstanceOf(SecretUnavailable)
    expect(s.open({ ...judge, table: 'embedding_providers' }, sealed)).toBeInstanceOf(SecretUnavailable)
    const emb = s.seal({ ...judge, table: undefined }, 'emb')
    expect(s.open(judge, emb)).toBeInstanceOf(SecretUnavailable)
  })

  it('a TOTP ciphertext is bound to its user and table', () => {
    const s = createSecrets({ current: '11'.repeat(32) })
    const binding = { table: 'user_totp', providerId: 'user-1', kind: 'totp', origin: 'login' } as const
    const sealed = s.seal(binding, 'JBSWY3DPEHPK3PXP')
    expect(s.open(binding, sealed)).toBe('JBSWY3DPEHPK3PXP')
    for (const other of [
      { ...binding, providerId: 'user-2' },
      { ...binding, table: 'judge_providers' as const },
      { ...binding, table: undefined },
    ]) {
      expect(s.open(other, sealed)).toBeInstanceOf(SecretUnavailable)
    }
  })

  it('a wrong key is secret_unavailable (unknown kid)', () => {
    const sealed = createSecrets({ current: KEY_A }).seal(binding, 'k')
    const r = createSecrets({ current: KEY_B }).open(binding, sealed)
    expect(r).toBeInstanceOf(SecretUnavailable)
    expect(r).toMatchObject({ kind: 'secret_unavailable', reason: 'unknown_kid', kid: kidOf(sealed) })
    expect(createSecrets({}).open(binding, sealed)).toMatchObject({ reason: 'unknown_kid' })
  })

  it('the previous key still opens its ciphertexts', () => {
    const old = createSecrets({ current: KEY_A })
    const sealed = old.seal(binding, 'old-key-text')
    const rotated = createSecrets({ current: KEY_B, previous: KEY_A })
    expect(rotated.previousKeyId()).toBe(old.keyId())
    expect(rotated.open(binding, sealed)).toBe('old-key-text')
    // new seals use the current key
    expect(kidOf(rotated.seal(binding, 'x'))).toBe(rotated.keyId())
  })

  it('a tampered tag, ciphertext or header fails', () => {
    const s = createSecrets({ current: KEY_A })
    const sealed = s.seal(binding, 'secret-value')
    const [v, kid, iv, body] = sealed.split('.') as [string, string, string, string]
    const flip = (text: string, at: number) => {
      const buf = Buffer.from(text, 'base64url')
      buf[at] = (buf[at] ?? 0) ^ 1
      return buf.toString('base64url')
    }
    const bodyBytes = Buffer.from(body, 'base64url').length
    expect(s.open(binding, [v, kid, iv, flip(body, bodyBytes - 1)].join('.'))).toMatchObject({
      reason: 'decrypt_failed',
    })
    expect(s.open(binding, [v, kid, iv, flip(body, 0)].join('.'))).toMatchObject({ reason: 'decrypt_failed' })
    expect(s.open(binding, [v, kid, flip(iv, 0), body].join('.'))).toMatchObject({ reason: 'decrypt_failed' })
    // the kid is part of the AAD: a forged header naming the key differently does not pass
    expect(s.open(binding, ['v1', 'A'.repeat(11), iv, body].join('.'))).toMatchObject({
      reason: 'unknown_kid',
    })
  })

  it('open refuses a malformed value before decrypting', () => {
    const s = createSecrets({ current: KEY_A })
    const sealed = s.seal(binding, 'x')
    for (const bad of [
      '',
      'plaintext-api-key',
      sealed.replace(/^v1/, 'v2'),
      sealed.replace(`.${s.keyId()}.`, '.short.'),
      `${sealed}.extra`,
      sealed.replace(/\.[^.]+$/, '.'),
    ]) {
      expect(s.open(binding, bad)).toMatchObject({ reason: 'malformed' })
    }
    // a body shorter than the GCM tag is malformed too
    expect(s.open(binding, sealed.replace(/\.[^.]+$/, '.AAAA'))).toMatchObject({ reason: 'malformed' })
  })

  it('without a key nothing can be sealed', () => {
    const s = createSecrets({ current: '' })
    expect(s.keySet).toBe(false)
    expect(s.keyId()).toBeNull()
    expect(() => s.seal(binding, 'x')).toThrow(SecretsKeyMissingError)
    expect(s.describe()).toEqual({ secrets_key_set: false, key_id: null, previous_key_set: false })
  })

  it('describe() names the keys without revealing them', () => {
    const s = createSecrets({ current: KEY_B, previous: KEY_A })
    const d = s.describe()
    expect(d).toEqual({ secrets_key_set: true, key_id: s.keyId(), previous_key_set: true })
    expect(JSON.stringify(d)).not.toContain(KEY_A)
    expect(JSON.stringify(d)).not.toContain(KEY_B)
    expect(JSON.stringify(s)).not.toContain(KEY_B)
  })

  it('refuses keys that config would refuse', () => {
    expect(() => createSecrets({ current: 'passphrase' })).toThrow(/SPOOR_SECRETS_KEY/)
    expect(() => createSecrets({ previous: KEY_A })).toThrow(/without SPOOR_SECRETS_KEY/)
  })
})

describe('rekeySecrets', () => {
  function memoryStore(rows: SealedRow[]): RekeyStore & { rows: SealedRow[] } {
    return {
      rows,
      list: async () => rows.map((r) => ({ ...r })),
      swap: async (id, prev, next) => {
        const row = rows.find((r) => r.id === id && r.sealed === prev)
        if (!row) return false
        row.sealed = next
        return true
      },
    }
  }

  it('re-encrypts rows on the previous kid only, and they still open', async () => {
    const old = createSecrets({ current: KEY_A })
    const other = createSecrets({ current: Buffer.alloc(32, 3).toString('base64') })
    const rotated = createSecrets({ current: KEY_B, previous: KEY_A })
    const b2 = { ...binding, providerId: 'p2' }
    const b3 = { ...binding, providerId: 'p3' }
    const store = memoryStore([
      { id: 'p1', binding, sealed: old.seal(binding, 'one') },
      { id: 'p2', binding: b2, sealed: rotated.seal(b2, 'two') },
      { id: 'p3', binding: b3, sealed: other.seal(b3, 'three') },
    ])
    const before = store.rows.map((r) => r.sealed)
    expect(await rekeySecrets(rotated, store)).toEqual({ rekeyed: 1 })
    expect(kidOf(store.rows[0]?.sealed ?? '')).toBe(rotated.keyId())
    expect(rotated.open(binding, store.rows[0]?.sealed ?? '')).toBe('one')
    expect(store.rows[1]?.sealed).toBe(before[1])
    expect(store.rows[2]?.sealed).toBe(before[2])
    // a second run has nothing to do
    expect(await rekeySecrets(rotated, store)).toEqual({ rekeyed: 0 })
  })

  it('skips a row on the previous kid that no longer decrypts (e.g. its URL changed)', async () => {
    const old = createSecrets({ current: KEY_A })
    const rotated = createSecrets({ current: KEY_B, previous: KEY_A })
    const sealed = old.seal(binding, 'x')
    const store = memoryStore([{ id: 'p1', binding: { ...binding, origin: 'http://moved:1' }, sealed }])
    expect(await rekeySecrets(rotated, store)).toEqual({ rekeyed: 0 })
    expect(store.rows[0]?.sealed).toBe(sealed)
  })

  it('compare-and-swap: a row changed meanwhile is not overwritten or counted', async () => {
    const old = createSecrets({ current: KEY_A })
    const rotated = createSecrets({ current: KEY_B, previous: KEY_A })
    const store = memoryStore([{ id: 'p1', binding, sealed: old.seal(binding, 'x') }])
    const replaced = rotated.seal(binding, 'set by an admin meanwhile')
    const racing: RekeyStore = {
      list: store.list,
      swap: async (id, prev, next) => {
        if (store.rows[0]) store.rows[0].sealed = replaced
        return store.swap(id, prev, next)
      },
    }
    expect(await rekeySecrets(rotated, racing)).toEqual({ rekeyed: 0 })
    expect(store.rows[0]?.sealed).toBe(replaced)
  })

  it('needs a current key; without a previous key there is nothing to do', async () => {
    const store = memoryStore([])
    await expect(rekeySecrets(createSecrets({}), store)).rejects.toBeInstanceOf(SecretsKeyMissingError)
    expect(await rekeySecrets(createSecrets({ current: KEY_A }), store)).toEqual({ rekeyed: 0 })
  })
})
