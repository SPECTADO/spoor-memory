import { describe, expect, it } from 'vitest'
import { findSecrets, secretDetected, secretMessage } from './secret-guard.js'

const token = () => `npm_${'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6'.slice(0, 36)}`
const base = { title: 'Release', body: 'Nothing secret.', extras: {} as Record<string, unknown> }

describe('findSecrets', () => {
  it('scans every field on a create, extras by dotted path', () => {
    const next = { title: `t ${token()}`, body: `b ${token()}`, extras: { links: ['x', `y ${token()}`] } }
    expect(findSecrets(next, null)).toEqual([
      { field: 'title', labels: ['npm token'] },
      { field: 'body', labels: ['npm token'] },
      { field: 'extra.links.1', labels: ['npm token'] },
    ])
  })

  it('scans only the fields an update changes', () => {
    const flagged = { ...base, body: `b ${token()}` }
    expect(findSecrets({ ...flagged, title: 'Release 2' }, flagged)).toEqual([])
    expect(findSecrets({ ...base, body: `new ${token()}` }, base)).toEqual([
      { field: 'body', labels: ['npm token'] },
    ])
  })
})

describe('secretMessage and secretDetected', () => {
  it('names fields and labels with the right article, never the value', () => {
    const findings = [
      { field: 'body', labels: ['AWS access key id', 'JWT'] },
      { field: 'title', labels: ['npm token'] },
    ]
    expect(secretMessage(findings)).toBe(
      'body looks like it holds an AWS access key id and a JWT; title looks like it holds an npm token',
    )
    const err = secretDetected(findings)
    expect(err.code).toBe('secret_detected')
    expect(err.hint).toBe('remove the secret (name where it lives instead) and retry')
    expect(err.details).toEqual({ findings })
  })
})
