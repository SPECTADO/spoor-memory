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
})
