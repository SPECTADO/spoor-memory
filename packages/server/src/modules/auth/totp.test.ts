// TOTP against the vectors of RFC 4226 (appendix D) and RFC 6238 (appendix B), the window, and base32.
import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { base32Decode, base32Encode, hotp, matchTotp, newTotpSecret, otpauthUri, totpStep } from './totp.js'

const RFC_SECRET = Buffer.from('12345678901234567890', 'ascii')

describe('HOTP and TOTP vectors', () => {
  it('RFC 4226 appendix D', () => {
    const want = '755224 287082 359152 969429 338314 254676 287922 162583 399871 520489'.split(' ')
    expect(want.map((_, i) => hotp(RFC_SECRET, i))).toEqual(want)
  })

  it('RFC 6238 appendix B, SHA-1, 8 digits', () => {
    const vectors: [number, string][] = [
      [59, '94287082'],
      [1111111109, '07081804'],
      [1111111111, '14050471'],
      [1234567890, '89005924'],
      [2000000000, '69279037'],
      [20000000000, '65353130'],
    ]
    for (const [t, want] of vectors) expect(hotp(RFC_SECRET, totpStep(t * 1000), 8), String(t)).toBe(want)
  })
})

describe('matchTotp', () => {
  const secret = base32Encode(RFC_SECRET)
  const now = 1_234_567_890_000
  const step = totpStep(now)

  it('takes the codes of now and one step each way, and names the step', () => {
    for (const d of [-1, 0, 1]) expect(matchTotp(secret, hotp(RFC_SECRET, step + d), now)).toBe(step + d)
  })

  it('refuses two steps away, another secret, and anything that is not six digits', () => {
    for (const d of [-2, 2]) expect(matchTotp(secret, hotp(RFC_SECRET, step + d), now)).toBeNull()
    expect(matchTotp(base32Encode(randomBytes(20)), hotp(RFC_SECRET, step), now)).toBeNull()
    for (const code of ['', '12345', `${hotp(RFC_SECRET, step)}0`, 'abcdef', '１２３４５６']) {
      expect(matchTotp(secret, code, now)).toBeNull()
    }
  })

  it('an unreadable or empty secret matches nothing', () => {
    expect(matchTotp('not base32!', '000000', now)).toBeNull()
    expect(matchTotp('', hotp(Buffer.alloc(0), step), now)).toBeNull()
  })
})

describe('base32 and the otpauth text', () => {
  it('RFC 4648 vectors without padding, and a round trip', () => {
    const vectors = {
      f: 'MY',
      fo: 'MZXQ',
      foo: 'MZXW6',
      foob: 'MZXW6YQ',
      fooba: 'MZXW6YTB',
      foobar: 'MZXW6YTBOI',
    }
    for (const [plain, want] of Object.entries(vectors)) {
      expect(base32Encode(Buffer.from(plain))).toBe(want)
      expect(base32Decode(want)?.toString()).toBe(plain)
    }
    for (let n = 1; n < 40; n++) {
      const raw = randomBytes(n)
      expect(base32Decode(base32Encode(raw))?.equals(raw)).toBe(true)
    }
    expect(base32Decode('mzxw6')).toBeNull()
  })

  it('a new secret is 20 random bytes', () => {
    const s = newTotpSecret()
    expect(s).toMatch(/^[A-Z2-7]{32}$/)
    expect(base32Decode(s)).toHaveLength(20)
    expect(newTotpSecret()).not.toBe(s)
  })

  it('encodes issuer and email, and names the host', () => {
    const uri = otpauthUri({
      secret: 'ABC',
      email: 'a+b@example.com',
      publicOrigin: 'https://spoor.example.com:8443',
    })
    expect(uri).toBe(
      'otpauth://totp/Spoor%20(spoor.example.com%3A8443):a%2Bb%40example.com?secret=ABC' +
        '&issuer=Spoor%20(spoor.example.com%3A8443)&algorithm=SHA1&digits=6&period=30',
    )
  })
})
