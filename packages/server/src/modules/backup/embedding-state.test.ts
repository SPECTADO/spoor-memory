/**
 * 0.10 backup and restore of the embedding state (embedding-providers.md section 13): the ephemeral tables are
 * left out of the dump, backup.json names the secrets key id, and restore prepare warns about provider keys
 * sealed under another key.
 */
import { BACKUP_FORMAT, backupIdFor, backupManifestSchema } from '@spoor/shared'
import { describe, expect, it } from 'vitest'
import { DUMP_ARGS, DUMP_EXCLUDED_TABLE_DATA } from './bundle.js'
import { secretsKeyWarning } from './restore.js'

const keys = (current: string | null, previous: string | null = null) => ({
  keyId: () => current,
  previousKeyId: () => previous,
})

describe('dump exclusions', () => {
  it('leaves out the data of the ephemeral embedding tables, keeps the provider config', () => {
    for (const t of ['embedding_model_health', 'embedding_provider_status', 'ollama_pulls']) {
      expect(DUMP_EXCLUDED_TABLE_DATA).toContain(t)
      expect(DUMP_ARGS).toContain(`--exclude-table-data=public.${t}`)
    }
    expect(DUMP_EXCLUDED_TABLE_DATA).not.toContain('embedding_providers')
    expect(DUMP_EXCLUDED_TABLE_DATA).not.toContain('embedding_models')
    expect(DUMP_EXCLUDED_TABLE_DATA).not.toContain('chunks')
  })
})

describe('link scan exclusions (0.11)', () => {
  it('leaves out the data of the derived suggestions and cursors; a restore lets the scan find them again', () => {
    for (const t of ['link_suggestions', 'link_scan_cursors']) {
      expect(DUMP_EXCLUDED_TABLE_DATA).toContain(t)
      expect(DUMP_ARGS).toContain(`--exclude-table-data=public.${t}`)
    }
    // the links themselves are configuration and stay in the dump
    expect(DUMP_EXCLUDED_TABLE_DATA).not.toContain('project_links')
  })
})

describe('secretsKeyWarning', () => {
  it('is silent when the backup used the current key or named none', () => {
    expect(secretsKeyWarning('kidAAAAAAAA', keys('kidAAAAAAAA'))).toBeNull()
    expect(secretsKeyWarning(null, keys('kidAAAAAAAA'))).toBeNull()
    expect(secretsKeyWarning(null, keys(null))).toBeNull()
  })

  it('asks for a re-encrypt when the backup used the previous key', () => {
    const w = secretsKeyWarning('kidAAAAAAAA', keys('kidBBBBBBBB', 'kidAAAAAAAA'))
    expect(w?.code).toBe('secrets_key')
    expect(w?.message).toMatch(/previous secrets key; press Re-encrypt/)
  })

  it('asks for the keys again (or the previous key) when the backup used an unknown key', () => {
    for (const live of [keys('kidBBBBBBBB'), keys('kidBBBBBBBB', 'kidCCCCCCCC')]) {
      const w = secretsKeyWarning('kidAAAAAAAA', live)
      expect(w?.code).toBe('secrets_key')
      expect(w?.message).toMatch(/encrypted with another key/)
      expect(w?.message).toMatch(/SPOOR_SECRETS_KEY_PREVIOUS/)
    }
  })

  it('without a live key asks for SPOOR_SECRETS_KEY, never _PREVIOUS (config refuses it alone)', () => {
    const w = secretsKeyWarning('kidAAAAAAAA', keys(null))
    expect(w?.code).toBe('secrets_key')
    expect(w?.message).toMatch(/set SPOOR_SECRETS_KEY to the key used at backup time/)
    expect(w?.message).not.toMatch(/SPOOR_SECRETS_KEY_PREVIOUS/)
  })
})

describe('backup.json secrets_key_id', () => {
  const base = {
    format: BACKUP_FORMAT,
    id: backupIdFor(new Date('2026-11-30T03:00:00Z'), 'manual'),
    kind: 'manual',
    created_at: '2026-11-30T03:00:00.000Z',
    spoor_version: '0.10.0',
    migration: { count: 16, last_tag: '0015_embedding_providers' },
    pg_server_version: '17.6',
    pg_dump_version: 'pg_dump (PostgreSQL) 17.6',
    files: [],
    projects: [],
    pinned: false,
    verified_at: null,
  }

  it('is optional (0.9 bundles), nullable, and a kid when set', () => {
    expect(backupManifestSchema.safeParse(base).success).toBe(true)
    expect(backupManifestSchema.parse({ ...base, secrets_key_id: null }).secrets_key_id).toBeNull()
    expect(backupManifestSchema.parse({ ...base, secrets_key_id: 'kidAAAAAAAA' }).secrets_key_id).toBe(
      'kidAAAAAAAA',
    )
    expect(backupManifestSchema.safeParse({ ...base, secrets_key_id: 'not a kid' }).success).toBe(false)
  })
})
