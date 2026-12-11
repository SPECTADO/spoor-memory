import { describe, expect, it } from 'vitest'
import { looksLikePlaceholder, scanSecrets, secretLabels } from './secrets.js'

// Token-shaped values are built at run time from a seeded generator: no real-looking credential is committed,
// so repo secret scanners stay quiet, and the values are random enough to pass the placeholder check.
let seed = 42
function rand(
  n: number,
  alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
): string {
  let out = ''
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) % 2147483648
    out += alphabet[(seed >>> 16) % alphabet.length]
  }
  return out
}
const UPPER_DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const DIGITS = '0123456789'
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const b64url = (s: string) => btoa(s).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')

const labels = (text: string) => secretLabels(text)

describe('scanSecrets: positives', () => {
  const cases: [string, string][] = [
    ['GitHub token', `ghp_${rand(36)}`],
    ['GitHub token', `gho_${rand(36)}`],
    ['GitHub token', `ghu_${rand(36)}`],
    ['GitHub token', `ghs_${rand(36)}`],
    ['GitHub token', `ghr_${rand(36)}`],
    ['GitHub token', `github_pat_${rand(22)}_${rand(59)}`],
    ['AWS access key id', `AKIA${rand(16, UPPER_DIGITS)}`],
    ['AWS access key id', `ASIA${rand(16, UPPER_DIGITS)}`],
    ['Slack token', `xoxb-${rand(12, DIGITS)}-${rand(13, DIGITS)}-${rand(24)}`],
    [
      'Slack token',
      `xoxp-${rand(12, DIGITS)}-${rand(12, DIGITS)}-${rand(13, DIGITS)}-${rand(32, '0123456789abcdef')}`,
    ],
    ['OpenAI API key', `sk-${rand(48)}`],
    ['OpenAI API key', `sk-proj-${rand(64, B64URL)}A1b`],
    ['Anthropic API key', `sk-ant-api03-${rand(93, B64URL)}A1b-AA`],
    ['Stripe live key', `sk_live_${rand(24)}`],
    ['Stripe live key', `rk_live_${rand(99)}`],
    ['Google API key', `AIza${rand(35, B64URL)}`],
    ['npm token', `npm_${rand(36)}`],
    ['Spoor token', `spr_${rand(43, B64URL)}`],
    ['Spoor token', `sprs_${rand(43, B64URL)}`],
    ['Spoor invite', `spi_${rand(43, B64URL)}`],
  ]
  for (const [label, value] of cases) {
    it(`finds a ${label} (${value.slice(0, 8)}…) in prose`, () => {
      const text = `The deploy uses ${value} for now.`
      const found = scanSecrets(text)
      expect(found).toHaveLength(1)
      expect(found[0]?.label).toBe(label)
      expect(text.slice(found[0]?.start, found[0]?.end)).toBe(value)
    })
  }

  it('finds a PEM private key block', () => {
    const body = rand(64 * 5, B64)
      .match(/.{1,64}/g)
      ?.join('\n')
    const pem = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`
    expect(labels(`key:\n${pem}\nend`)).toEqual(['private key'])
    expect(labels(`-----BEGIN OPENSSH PRIVATE KEY-----\n${body}`)).toEqual(['private key'])
    expect(labels(`-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`)).toEqual(['private key'])
  })

  it('finds a PEM private key pasted as a JSON string, an .env value or a blockquote', () => {
    const lines = rand(64 * 5, B64).match(/.{1,64}/g) ?? []
    // a GCP service-account file: the key is one JSON string with literal \n escapes
    const escaped = `-----BEGIN PRIVATE KEY-----\\n${lines.join('\\n')}\\n-----END PRIVATE KEY-----\\n`
    expect(labels(`{"type": "service_account", "private_key": "${escaped}", "client_id": "1"}`)).toEqual([
      'private key',
    ])
    expect(labels(`PRIVATE_KEY="${escaped}"`)).toEqual(['private key'])
    // some encoders also escape the slash
    expect(labels(`"${escaped.replace(/\//g, '\\/')}"`)).toEqual(['private key'])
    const quoted = ['-----BEGIN RSA PRIVATE KEY-----', ...lines, '-----END RSA PRIVATE KEY-----']
      .map((l) => `> ${l}`)
      .join('\n')
    expect(labels(`The key we found:\n\n${quoted}\n`)).toEqual(['private key'])
  })

  it('finds a JWT with a decodable header', () => {
    const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
    const payload = b64url(JSON.stringify({ sub: rand(10), iat: 1765000000 }))
    expect(labels(`Bearer ${header}.${payload}.${rand(43, B64URL)}`)).toEqual(['JWT'])
  })

  it('finds a URL with a password', () => {
    expect(labels(`DATABASE_URL=postgres://app:${rand(20)}@db.internal.acme.io:5432/app`)).toEqual([
      'URL with a password',
    ])
    expect(labels(`https://deploy:${rand(16)}@registry.acme.io/v2/`)).toEqual(['URL with a password'])
    // a password with no user name, the usual Redis shape
    expect(labels(`REDIS_URL=redis://:${rand(16)}@prod-cache.acme.io:6379`)).toEqual(['URL with a password'])
  })

  it('reports each secret once and several kinds in order', () => {
    const text = `a ghp_${rand(36)} b AKIA${rand(16, UPPER_DIGITS)} c ghp_${rand(36)}`
    expect(scanSecrets(text).map((m) => m.label)).toEqual([
      'GitHub token',
      'AWS access key id',
      'GitHub token',
    ])
    expect(secretLabels(text)).toEqual(['GitHub token', 'AWS access key id'])
  })
})

describe('scanSecrets: near misses and placeholders', () => {
  const negatives: [string, string][] = [
    ['a named prefix', 'GitHub tokens start with ghp_ and AWS key ids with AKIA.'],
    ['a short GitHub token', `ghp_${rand(20)}`],
    ['a GitHub token run into a word', `xghp_${rand(36)}`],
    ['the AWS docs example', 'AKIAIOSFODNN7EXAMPLE'],
    ['an AWS id too short', `AKIA${rand(12, UPPER_DIGITS)}`],
    [
      'xxxx placeholders',
      'ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx and npm_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    ],
    ['a <token> placeholder', 'export GITHUB_TOKEN=<token> and sk-<your-key>'],
    ['an ellipsis', 'sk-... or sk-ant-... or ghp_...'],
    ['a long hyphenated word', 'sk-this-is-a-very-long-hyphenated-identifier-without-digits-at-all'],
    ['a low-variety token', `ghp_${'ab'.repeat(18)}`],
    ['Stripe test keys', `sk_test_${rand(24)}`],
    ['a Slack prefix only', 'Slack bot tokens look like xoxb-…'],
    ['a Spoor display prefix', 'token spr_AbCdEfGh shown in the list'],
    ['a PEM header in prose', 'The file starts with -----BEGIN PRIVATE KEY----- and ends with the END line.'],
    ['a PEM block with dots', '-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----'],
    ['a dotted version', 'eyJhbGciOi.eyJzdWIiOi.notreally'],
    ['a JWT-shaped string with a bad header', `eyJ${rand(20)}.eyJ${rand(20)}.${rand(30)}`],
    ['a URL without a password', 'https://user@example.org/x and ssh://git@github.com/org/repo'],
    ['a URL whose password is the user', 'postgres://spoor:spoor@db.acme.io:55432/spoor_test'],
    ['a local URL', `postgres://app:${rand(12)}@localhost:5432/app`],
    ['a compose service host', `postgres://app:${rand(12)}@postgres:5432/app`],
    [
      'a placeholder password',
      `postgres://user:password@db.acme.io/app and https://u:${'$'}{PASSWORD}@h.acme.io`,
    ],
    ['an example host', `https://u:${rand(12)}@api.example.com/`],
    ['a local URL with no user', 'redis://:password@localhost:6379'],
    [
      'a placeholder password with no user',
      `redis://:password@cache.acme.io and redis://:${'$'}{REDIS_PASSWORD}@cache.acme.io`,
    ],
    [
      'a PEM block in a JSON string with dots',
      '"-----BEGIN PRIVATE KEY-----\\n...\\n-----END PRIVATE KEY-----\\n"',
    ],
    ['an e-mail address', 'write to ops@acme.io'],
    ['a card-like number', '4111 1111 1111 1111'],
  ]
  for (const [name, text] of negatives) {
    it(`ignores ${name}`, () => {
      expect(scanSecrets(text)).toEqual([])
    })
  }
})

describe('looksLikePlaceholder', () => {
  it('spots stand-ins and passes random text', () => {
    expect(looksLikePlaceholder('EXAMPLEKEY1234')).toBe(true)
    expect(looksLikePlaceholder('aaaaaaaaaaaaaaaaaaaa')).toBe(true)
    expect(looksLikePlaceholder(rand(36))).toBe(false)
  })
})
