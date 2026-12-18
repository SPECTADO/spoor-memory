import { Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { createLogger } from './logger.js'

function capture() {
  const lines: string[] = []
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk))
      cb()
    },
  })
  return { lines, logger: createLogger('info', stream) }
}

describe('createLogger redaction', () => {
  it('redacts provider secrets (embedding-providers.md section 9.4)', () => {
    const { lines, logger } = capture()
    logger.info(
      {
        provider: {
          secret: 'sk-one',
          api_key: 'sk-two',
          apiKey: 'sk-three',
          secret_enc: 'v1.aaaaaaaaaaa.bbbbbbbbbbbbbbbb.cccc',
          config: { secret: 'sk-four', base_url: 'http://lm:1234' },
        },
        body: { password: 'pw' },
      },
      'x',
    )
    const line = lines.join('')
    for (const value of ['sk-one', 'sk-two', 'sk-three', 'v1.aaaaaaaaaaa', 'sk-four', '"pw"']) {
      expect(line).not.toContain(value)
    }
    expect(line).toContain('http://lm:1234')
    expect(JSON.parse(line).provider).toMatchObject({
      secret: '[redacted]',
      config: { secret: '[redacted]' },
    })
  })

  it('redacts codes, TOTP secrets and WebAuthn answers, but not error codes (two-factor.md section 10)', () => {
    const { lines, logger } = capture()
    const hidden = {
      setup: { secret: 'TOTPSECRET', otpauth_uri: 'otpauth://hidden', recovery_codes: ['AAAA-hidden'] },
      row: { secret_enc: 'v1.hidden', pending_secret_enc: 'v1.hidden', webauthn_challenge: 'hidden' },
      response: {
        clientDataJSON: 'hidden',
        authenticatorData: 'hidden',
        attestationObject: 'hidden',
        signature: 'hidden',
        userHandle: 'hidden',
        challenge: 'hidden',
      },
      body: { code: 'hidden', second_factor: { code: 'hidden' } },
    }
    logger.info({ ...hidden, err: { code: 'ECONNREFUSED' } }, 'x')
    const line = lines.join('')
    expect(line).not.toMatch(/hidden|TOTPSECRET/)
    expect(line).toContain('ECONNREFUSED')
  })
})
