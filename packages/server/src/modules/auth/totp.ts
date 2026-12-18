/**
 * TOTP (RFC 6238 over RFC 4226) with `node:crypto` only: SHA-1, 6 digits, 30 s, a 20-byte secret, a window of one
 * step each way (docs/design/two-factor.md section 4). Pure functions; storage and the replay check are in factors.ts.
 *
 * SHA-1 is what every authenticator app implements; as the hash of an HMAC it is not affected by its collisions.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { TOTP_DIGITS, TOTP_PERIOD_S } from '@spoor/shared'

export const TOTP_SECRET_BYTES = 20
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/** RFC 4648 base32 without padding, the form authenticator apps take. */
export function base32Encode(bytes: Uint8Array): string {
  let out = ''
  let buffer = 0
  let bits = 0
  for (const b of bytes) {
    buffer = ((buffer << 8) | b) & 0xffff
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += BASE32[(buffer >> bits) & 31]
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31]
  return out
}

/** The bytes of an unpadded base32 text, or null when it is not base32. */
export function base32Decode(text: string): Buffer | null {
  const out: number[] = []
  let buffer = 0
  let bits = 0
  for (const c of text) {
    const v = BASE32.indexOf(c)
    if (v === -1) return null
    buffer = ((buffer << 5) | v) & 0xffff
    bits += 5
    if (bits >= 8) {
      bits -= 8
      out.push((buffer >> bits) & 255)
    }
  }
  return Buffer.from(out)
}

/** A fresh secret as base32: what is sealed, shown and put into the QR code. */
export const newTotpSecret = (): string => base32Encode(randomBytes(TOTP_SECRET_BYTES))

/** RFC 4226 HOTP. */
export function hotp(secret: Uint8Array, counter: number, digits = TOTP_DIGITS): string {
  const message = Buffer.alloc(8)
  message.writeBigUInt64BE(BigInt(counter))
  const mac = createHmac('sha1', secret).update(message).digest()
  const offset = mac.readUInt8(mac.length - 1) & 15
  const value = mac.readUInt32BE(offset) & 0x7fffffff
  return String(value % 10 ** digits).padStart(digits, '0')
}

/** The time step of a moment (unix time / 30). */
export const totpStep = (nowMs: number): number => Math.floor(nowMs / 1000 / TOTP_PERIOD_S)

/**
 * The step whose code this is (now - 1, now or now + 1), or null. All three are always compared, each in constant time,
 * so the answer's timing does not tell how close a guess was.
 */
export function matchTotp(secretBase32: string, code: string, nowMs: number): number | null {
  const secret = base32Decode(secretBase32)
  if (!secret || secret.length === 0) return null
  const given = Buffer.from(code, 'utf8')
  const now = totpStep(nowMs)
  let found: number | null = null
  for (const step of [now - 1, now, now + 1]) {
    const want = Buffer.from(hotp(secret, step), 'utf8')
    if (given.length === want.length && timingSafeEqual(given, want)) found = step
  }
  return found
}

/** The text of the QR code; the issuer names the host, so two Spoor instances are told apart in the app. */
export function otpauthUri(opts: { secret: string; email: string; publicOrigin: string }): string {
  const issuer = encodeURIComponent(`Spoor (${new URL(opts.publicOrigin).host})`)
  return (
    `otpauth://totp/${issuer}:${encodeURIComponent(opts.email)}?secret=${opts.secret}&issuer=${issuer}` +
    `&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD_S}`
  )
}
