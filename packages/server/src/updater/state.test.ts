import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { inSwap, isOpen, type RunState, STATE_FORMAT, StateStore } from './state.js'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const base: RunState = {
  update_id: '6f1c1d0e-6a53-4a0e-9d0f-3f6f6f0f8a11',
  from: '0.9.0',
  to: '0.9.1',
  phase: 'waiting',
  started_at: '2026-12-01T10:00:00.000Z',
  project: 'spoor',
  service: 'app',
  container_id: 'a'.repeat(64),
  container_name: 'spoor-app-1',
  image_ref: 'ghcr.io/spectado/spoor-memory:latest',
  old_image_id: 'sha256:old',
  resumes: 0,
}

function store() {
  const dir = mkdtempSync(join(tmpdir(), 'spoor-state-'))
  dirs.push(dir)
  return new StateStore(dir)
}
const raw = (s: StateStore) => JSON.parse(readFileSync(s.path, 'utf8')) as Record<string, unknown>

describe('update state file: two versions write it', () => {
  it('writes its format and reads back what it wrote', () => {
    const s = store()
    s.write(base)
    expect(raw(s).format).toBe(STATE_FORMAT)
    expect(s.read()).toEqual({ ...base, format: STATE_FORMAT })
    expect(s.peek().kind).toBe('ok')
  })

  it('no file is no run', () => {
    expect(store().peek()).toEqual({ kind: 'none' })
    expect(store().read()).toBeNull()
  })

  it('reads a file with fields and a phase of a later version, and keeps them on the next write', () => {
    const s = store()
    writeFileSync(
      s.path,
      JSON.stringify({ ...base, format: 3, phase: 'verifying', pull_percent: 40, notes: ['a', 'b'] }),
    )
    const read = s.read()
    expect(read).toMatchObject({ phase: 'verifying', format: 3 })
    s.update((x) => ({ ...x, resumes: x.resumes + 1 }))
    expect(raw(s)).toMatchObject({
      phase: 'verifying',
      format: 3,
      pull_percent: 40,
      notes: ['a', 'b'],
      resumes: 1,
    })
  })

  it('a phase it does not know is an open one, in the swap; the four outcomes are closed', () => {
    for (const p of ['verifying', 'stopping', 'starting', 'waiting']) {
      expect(isOpen(p)).toBe(true)
      expect(inSwap(p)).toBe(true)
    }
    for (const p of ['pulling', 'pulled', 'launching']) {
      expect(isOpen(p)).toBe(true)
      expect(inSwap(p)).toBe(false)
    }
    for (const p of ['succeeded', 'rolled_back', 'failed', 'stuck']) expect(isOpen(p)).toBe(false)
  })

  it('never carries an object, a long text or an odd key over: nothing shaped like a create body', () => {
    const s = store()
    const env = ['DATABASE_URL=postgres://u:secret@db/x']
    s.write({
      ...base,
      Env: env,
      create_body: { Env: env },
      long: 'x'.repeat(301),
      'odd key': 'v',
      list: ['x'.repeat(65)],
      fine: 'short',
    } as RunState)
    const file = raw(s)
    expect(Object.keys(file).sort()).toEqual([...Object.keys(base), 'fine', 'format'].sort())
    expect(readFileSync(s.path, 'utf8')).not.toContain('secret')
  })

  it('still refuses to write a known field of the wrong shape', () => {
    const s = store()
    expect(() => s.write({ ...base, resumes: 99 })).toThrow()
    expect(() => s.write({ ...base, message: 'x'.repeat(301) })).toThrow()
    expect(() => s.write({ ...base, phase: 'Not A Code' })).toThrow()
    expect(s.peek()).toEqual({ kind: 'none' })
  })

  it('a present file it cannot use is "unreadable", with what identifies the run when that much parses', () => {
    const s = store()
    writeFileSync(s.path, JSON.stringify({ ...base, resumes: 'two' }))
    expect(s.read()).toBeNull()
    expect(s.peek()).toEqual({
      kind: 'unreadable',
      run: {
        update_id: base.update_id,
        from: base.from,
        to: base.to,
        phase: 'waiting',
        started_at: base.started_at,
      },
    })
    writeFileSync(s.path, '{"update_id": 1}')
    expect(s.peek()).toEqual({ kind: 'unreadable', run: null })
    writeFileSync(s.path, 'not json')
    expect(s.peek()).toEqual({ kind: 'unreadable', run: null })
  })
})
