import { describe, expect, it } from 'vitest'
import { PgToolError } from './pgtools.js'
import { shortError } from './quiet.js'

const psql = (stderr: string) => shortError(new PgToolError('psql', 3, stderr))

describe('shortError', () => {
  it("keeps the server's ERROR line of psql, not the lines around it", () => {
    expect(psql('psql:/f.sql:3: ERROR:  relation "x" does not exist\nCONTEXT: y')).toBe(
      'psql: relation "x" does not exist',
    )
    expect(psql('WARNING: w\nERROR: boom')).toBe('psql: boom')
    expect(psql('psql:x ERROR:ERROR: late')).toBe('psql: late')
    expect(psql('ERROR:\nERROR:   ')).toBe('psql: ERROR:   ')
    expect(psql('psql: no error')).toBe('psql exited with code 3: psql: no error')
  })

  it('finds the ERROR line in linear time', () => {
    const t = performance.now()
    expect(psql(`${'psql:\r'.repeat(16_000)}ERROR:${'\n'.repeat(4_000)}`)).toMatch(/^psql exited/)
    expect(psql(`psql:${'ERROR:x'.repeat(14_000)}`)).toMatch(/^psql exited/)
    expect(psql(`psql:${'ERROR:x'.repeat(14_000)}ERROR: y`)).toBe('psql: y')
    expect(performance.now() - t).toBeLessThan(1000)
  })
})
