import { describe, expect, it } from 'vitest'
import {
  dedupeDefaults,
  dedupeOrderIssue,
  defaultsKey,
  type EmbeddingDefaultsRow,
  embeddingModelKey,
  mergeSettings,
  projectSettings,
  projectSettingsPatch,
  recallMinCos,
  refuseThreshold,
  relatedMinCos,
  resolveProjectSettings,
  secretGuardMode,
  settingsPatchPaths,
  stricterSecretGuardMode,
} from './settings.js'

describe('project settings', () => {
  it('fills defaults on read and rejects unknown keys and out-of-range values', () => {
    const full = projectSettings.parse({})
    expect(full).toEqual({
      cleanup: { stale_days: 30, archive_days: 90, observation_days: 7 },
      digest: { default_budget: 1500, decision_window_days: 30 },
      dedupe: { threshold: 0.87, related_min_cos: 0.7, refuse_threshold: null },
      embedding: { provider: 'local' },
      memory: { exclusive: true },
      skills: { optional: [] },
      live: { enabled: true },
      links: { scan: { enabled: true, judge: false } },
      write_guard: {},
    })
    expect(projectSettings.safeParse({ cleanup: { nope: 1 } }).success).toBe(false)
    expect(projectSettings.safeParse({ write_guard: { secrets: 'loud' } }).success).toBe(false)
    expect(projectSettings.safeParse({ live: { enabled: 'no' } }).success).toBe(false)
    expect(projectSettings.safeParse({ live: { nope: true } }).success).toBe(false)
    expect(projectSettings.safeParse({ memory: { exclusive: 'yes' } }).success).toBe(false)
    expect(projectSettings.safeParse({ digest: { default_budget: 100 } }).success).toBe(false)
    expect(projectSettings.safeParse({ dedupe: { threshold: 0.995 } }).success).toBe(false)
  })

  it('patch schema: every key optional, ranges and strictness kept', () => {
    expect(projectSettingsPatch.parse({})).toEqual({})
    expect(projectSettingsPatch.parse({ cleanup: { stale_days: 5 } })).toEqual({ cleanup: { stale_days: 5 } })
    expect(projectSettingsPatch.safeParse({ cleanup: { stale_days: 0 } }).success).toBe(false)
    expect(projectSettingsPatch.safeParse({ cleanup: { stale_days: 1.5 } }).success).toBe(false)
    expect(projectSettingsPatch.safeParse({ other: {} }).success).toBe(false)
    expect(projectSettingsPatch.safeParse({ dedupe: { threshold: 0.59 } }).success).toBe(false)
    expect(projectSettingsPatch.safeParse({ dedupe: { threshold: 0.6 } }).success).toBe(true)
  })

  it('deep-merges a patch over stored keys without filling defaults', () => {
    const stored = { cleanup: { stale_days: 10 }, dedupe: { threshold: 0.9 } }
    const merged = mergeSettings(stored, { cleanup: { archive_days: 20 }, embedding: { provider: 'openai' } })
    expect(merged).toEqual({
      cleanup: { stale_days: 10, archive_days: 20 },
      dedupe: { threshold: 0.9 },
      embedding: { provider: 'openai' },
    })
    expect(stored.cleanup).toEqual({ stale_days: 10 }) // input untouched
    expect(mergeSettings(null, {})).toEqual({})
    expect(projectSettings.parse(merged).cleanup.observation_days).toBe(7)
  })

  it('related_min_cos: 0.40-0.90, default 0.70, read clamped below the duplicate threshold', () => {
    expect(projectSettings.safeParse({ dedupe: { related_min_cos: 0.39 } }).success).toBe(false)
    expect(projectSettings.safeParse({ dedupe: { related_min_cos: 0.91 } }).success).toBe(false)
    expect(projectSettingsPatch.parse({ dedupe: { related_min_cos: 0.8 } })).toEqual({
      dedupe: { related_min_cos: 0.8 },
    })
    expect(relatedMinCos(projectSettings.parse({}))).toBe(0.7)
    expect(relatedMinCos(projectSettings.parse({ dedupe: { threshold: 0.85, related_min_cos: 0.9 } }))).toBe(
      0.84,
    )
  })

  it('live.enabled: on by default, switched off by a patch', () => {
    expect(projectSettings.parse({ live: { enabled: false } }).live.enabled).toBe(false)
    expect(projectSettingsPatch.parse({ live: { enabled: false } })).toEqual({ live: { enabled: false } })
    expect(projectSettingsPatch.safeParse({ live: { enabled: 1 } }).success).toBe(false)
    expect(mergeSettings({}, { live: { enabled: false } })).toEqual({ live: { enabled: false } })
    expect(settingsPatchPaths({ live: { enabled: true } })).toEqual(['live.enabled'])
  })

  it('links.scan.enabled: on by default, switched off by a patch, unknown keys refused', () => {
    expect(projectSettings.parse({}).links.scan.enabled).toBe(true)
    expect(projectSettings.parse({ links: { scan: { enabled: false } } }).links.scan.enabled).toBe(false)
    expect(projectSettingsPatch.parse({ links: { scan: { enabled: false } } })).toEqual({
      links: { scan: { enabled: false } },
    })
    expect(projectSettingsPatch.safeParse({ links: { scan: { enabled: 'no' } } }).success).toBe(false)
    expect(projectSettingsPatch.safeParse({ links: { scan: { nope: true } } }).success).toBe(false)
    expect(projectSettingsPatch.safeParse({ links: { nope: {} } }).success).toBe(false)
    expect(mergeSettings({}, { links: { scan: { enabled: false } } })).toEqual({
      links: { scan: { enabled: false } },
    })
    expect(settingsPatchPaths({ links: { scan: { enabled: true } } })).toEqual(['links.scan'])
  })

  it('links.scan.judge: off by default, a patch merges with the other scan key and keeps it', () => {
    expect(projectSettings.parse({}).links.scan.judge).toBe(false)
    expect(projectSettings.parse({ links: { scan: { judge: true } } }).links.scan).toEqual({
      enabled: true,
      judge: true,
    })
    expect(projectSettingsPatch.safeParse({ links: { scan: { judge: 'yes' } } }).success).toBe(false)
    const stored = { links: { scan: { enabled: false } } }
    expect(mergeSettings(stored, { links: { scan: { judge: true } } })).toEqual({
      links: { scan: { enabled: false, judge: true } },
    })
    expect(mergeSettings(stored, { links: { scan: { enabled: true, judge: undefined } } })).toEqual({
      links: { scan: { enabled: true } },
    })
  })

  it('skills.optional: a list of shared skill names, replaced as a whole by a patch', () => {
    expect(projectSettings.parse({ skills: { optional: ['code-review'] } }).skills.optional).toEqual([
      'code-review',
    ])
    for (const bad of ['Code', 'a--b', '-a', 'a-', '', 'x'.repeat(65)])
      expect(projectSettingsPatch.safeParse({ skills: { optional: [bad] } }).success, bad).toBe(false)
    expect(projectSettingsPatch.safeParse({ skills: { optional: 'a' } }).success).toBe(false)
    expect(projectSettingsPatch.safeParse({ skills: { nope: [] } }).success).toBe(false)
    const merged = mergeSettings({ skills: { optional: ['a', 'b'] } }, { skills: { optional: ['c'] } })
    expect(merged).toEqual({ skills: { optional: ['c'] } })
    expect(settingsPatchPaths({ skills: { optional: [] } })).toEqual(['skills.optional'])
    // defaults are a fresh array per parse
    expect(projectSettings.parse({}).skills.optional).not.toBe(projectSettings.parse({}).skills.optional)
  })

  it('lists the dotted paths a patch sets', () => {
    expect(settingsPatchPaths({ embedding: { provider: 'local' }, cleanup: { stale_days: 3 } })).toEqual([
      'cleanup.stale_days',
      'embedding.provider',
    ])
  })

  it('reads the provider and model family out of a model tag', () => {
    expect(embeddingModelKey('ollama:embeddinggemma/768')).toBe('ollama:embeddinggemma')
    expect(embeddingModelKey('ollama:embeddinggemma:latest/768')).toBe('ollama:embeddinggemma')
    expect(embeddingModelKey('ollama:hf.co/org/EmbeddingGemma:300m/768')).toBe('ollama:embeddinggemma')
    expect(embeddingModelKey('local:Xenova/multilingual-e5-small@q8/384')).toBe('local:multilingual-e5-small')
    expect(embeddingModelKey('openai:text-embedding-3-small/1536')).toBe('openai:text-embedding-3-small')
    expect(embeddingModelKey('embeddinggemma')).toBeNull()
    expect(embeddingModelKey('')).toBeNull()
  })

  it('dedupe defaults are per embedding model; unknown models take the e5 defaults', () => {
    expect(dedupeDefaults('ollama:embeddinggemma/768')).toEqual({
      threshold: 0.75,
      related_min_cos: 0.5,
      refuse_threshold: 0.9,
    })
    const e5 = { threshold: 0.87, related_min_cos: 0.7, refuse_threshold: null }
    expect(dedupeDefaults('local:Xenova/multilingual-e5-small@q8/384')).toEqual(e5)
    expect(dedupeDefaults('ollama:nomic-embed-text/768')).toEqual(e5)
    expect(dedupeDefaults('openai:embeddinggemma/768')).toEqual(e5) // the scale was measured through Ollama only
    expect(dedupeDefaults(null)).toEqual(e5)
    expect(dedupeDefaults()).toEqual(e5)
  })

  it('resolves stored settings for a model: unset dedupe keys follow the model, set ones stay', () => {
    const gemma = 'ollama:embeddinggemma/768'
    const g = { threshold: 0.75, related_min_cos: 0.5, refuse_threshold: 0.9 }
    expect(resolveProjectSettings({}, gemma).dedupe).toEqual(g)
    expect(resolveProjectSettings(null, gemma).dedupe).toEqual(g)
    expect(resolveProjectSettings({ dedupe: { threshold: 0.9 } }, gemma).dedupe).toEqual({
      ...g,
      threshold: 0.9,
    })
    expect(resolveProjectSettings({ dedupe: { related_min_cos: 0.6 } }, gemma).dedupe).toEqual({
      ...g,
      related_min_cos: 0.6,
    })
    // a stored null (refusal off) wins over the model's 0.90
    expect(
      resolveProjectSettings({ dedupe: { refuse_threshold: null } }, gemma).dedupe.refuse_threshold,
    ).toBe(null)
    // without a tag, and for every other section, it is the plain schema
    expect(resolveProjectSettings({ cleanup: { stale_days: 5 } })).toEqual(
      projectSettings.parse({ cleanup: { stale_days: 5 } }),
    )
    expect(resolveProjectSettings({ cleanup: { stale_days: 5 } }, gemma).cleanup.stale_days).toBe(5)
    // a stored object the schema rejects falls back to the defaults of that model
    expect(resolveProjectSettings({ dedupe: { threshold: 2 } }, gemma).dedupe.threshold).toBe(0.75)
    expect(resolveProjectSettings({ nope: 1 }, gemma).dedupe.threshold).toBe(0.75)
    expect(resolveProjectSettings([], gemma).dedupe.threshold).toBe(0.75)
    expect(relatedMinCos(resolveProjectSettings({}, gemma))).toBe(0.5)
  })
})

describe('dedupe.refuse_threshold', () => {
  it('is 0.80-1.0 or null, default off (null) for e5 and 0.90 for embeddinggemma', () => {
    expect(projectSettings.parse({}).dedupe.refuse_threshold).toBeNull()
    expect(
      resolveProjectSettings({}, 'local:Xenova/multilingual-e5-small@q8/384').dedupe.refuse_threshold,
    ).toBe(null)
    expect(resolveProjectSettings({}, 'ollama:embeddinggemma/768').dedupe.refuse_threshold).toBe(0.9)
    expect(projectSettingsPatch.safeParse({ dedupe: { refuse_threshold: 0.79 } }).success).toBe(false)
    expect(projectSettingsPatch.safeParse({ dedupe: { refuse_threshold: 1.01 } }).success).toBe(false)
    expect(projectSettingsPatch.safeParse({ dedupe: { refuse_threshold: 0.8 } }).success).toBe(true)
    expect(projectSettingsPatch.safeParse({ dedupe: { refuse_threshold: 1 } }).success).toBe(true)
    expect(projectSettingsPatch.parse({ dedupe: { refuse_threshold: null } })).toEqual({
      dedupe: { refuse_threshold: null },
    })
    // null is stored (it turns the model default off), unlike undefined
    expect(
      mergeSettings({ dedupe: { refuse_threshold: 0.95 } }, { dedupe: { refuse_threshold: null } }),
    ).toEqual({
      dedupe: { refuse_threshold: null },
    })
  })

  it('is read never below the threshold, and off stays off', () => {
    expect(refuseThreshold(projectSettings.parse({}))).toBeNull()
    expect(refuseThreshold(projectSettings.parse({ dedupe: { refuse_threshold: 0.9 } }))).toBe(0.9)
    expect(
      refuseThreshold(resolveProjectSettings({ dedupe: { threshold: 0.95 } }, 'ollama:embeddinggemma/768')),
    ).toBe(0.95)
  })

  it('must be at least the threshold when an admin stored both', () => {
    expect(dedupeOrderIssue({ dedupe: { threshold: 0.9, refuse_threshold: 0.85 } })).toEqual({
      path: 'dedupe.refuse_threshold',
      message: 'must be at least dedupe.threshold',
    })
    expect(dedupeOrderIssue({ dedupe: { threshold: 0.9, refuse_threshold: 0.9 } })).toBeNull()
    expect(dedupeOrderIssue({ dedupe: { threshold: 0.9, refuse_threshold: null } })).toBeNull()
    expect(dedupeOrderIssue({ dedupe: { refuse_threshold: 0.8 } })).toBeNull()
    expect(dedupeOrderIssue(null)).toBeNull()
  })
})

describe('recallMinCos', () => {
  it('has a measured floor per model family, and none for other models', () => {
    expect(recallMinCos('local:Xenova/multilingual-e5-small@q8/384')).toBe(0.86)
    expect(recallMinCos('ollama:hf.co/org/EmbeddingGemma:300m/768')).toBe(0.45)
    expect(recallMinCos('voyage:voyage-3/1024')).toBeNull()
    expect(recallMinCos(null)).toBeNull()
    expect(recallMinCos('nonsense')).toBeNull()
  })
})

describe('settings.embedding.model (0.10.0, embedding-providers.md section 10.3)', () => {
  const pinned = 'ollama:embeddinggemma/768'

  it('is optional: 0.9.1 settings (provider only) still parse and resolve as before', () => {
    expect(projectSettings.parse({ embedding: { provider: 'ollama' } }).embedding).toEqual({
      provider: 'ollama',
    })
    expect(resolveProjectSettings({ embedding: { provider: 'ollama' } }).embedding).toEqual({
      provider: 'ollama',
    })
  })

  it('takes a model tag, and refuses anything that is not one', () => {
    expect(projectSettings.parse({ embedding: { provider: 'ollama', model: pinned } }).embedding.model).toBe(
      pinned,
    )
    for (const bad of ["x'; DROP", 'a b', '', 'x'.repeat(201), 42])
      expect(projectSettingsPatch.safeParse({ embedding: { model: bad } }).success, String(bad)).toBe(false)
    expect(projectSettingsPatch.parse({ embedding: { model: pinned } })).toEqual({
      embedding: { model: pinned },
    })
    expect(projectSettings.safeParse({ embedding: { model: null } }).success).toBe(false) // never stored as null
  })

  it('a patch pins with a tag and unpins with null (the key is removed, not stored as null)', () => {
    expect(mergeSettings({ embedding: { provider: 'ollama' } }, { embedding: { model: pinned } })).toEqual({
      embedding: { provider: 'ollama', model: pinned },
    })
    const unpinned = mergeSettings(
      { embedding: { provider: 'ollama', model: pinned } },
      { embedding: { model: null } },
    )
    expect(unpinned).toEqual({ embedding: { provider: 'ollama' } })
    expect(projectSettings.safeParse(unpinned).success).toBe(true)
    expect(mergeSettings({ embedding: { model: pinned } }, { embedding: { model: null } })).toEqual({})
    expect(mergeSettings({}, { embedding: { model: null } })).toEqual({})
    expect(settingsPatchPaths({ embedding: { model: null } })).toEqual(['embedding.model'])
  })
})

describe('defaultsKey (ADR-0072)', () => {
  const gemmaRow: EmbeddingDefaultsRow = {
    kind: 'ollama',
    family: 'embeddinggemma',
    dims: 768,
    query_prefix: 'task: search result | query: ',
    passage_prefix: 'title: none | text: ',
  }
  const e5 = { threshold: 0.87, related_min_cos: 0.7, refuse_threshold: null }
  const gemma = { threshold: 0.75, related_min_cos: 0.5, refuse_threshold: 0.9 }

  it('with a row: measured values only for the measured kind, family, width and prompts', () => {
    expect(defaultsKey('ollama:embeddinggemma/768', gemmaRow)).toBe('ollama:embeddinggemma@768')
    // the provider id does not matter, the kind does: a second Ollama provider gets the values
    expect(defaultsKey('ollama-gpu:embeddinggemma/768', gemmaRow)).toBe('ollama:embeddinggemma@768')
    expect(dedupeDefaults('ollama-gpu:embeddinggemma/768', gemmaRow)).toEqual(gemma)
    expect(recallMinCos('ollama-gpu:embeddinggemma/768', gemmaRow)).toBe(0.45)
    // another width (Matryoshka 512)
    expect(defaultsKey('ollama:embeddinggemma/512', { ...gemmaRow, dims: 512 })).toBeNull()
    // the same family without prompts (an LM Studio server)
    const lm = { ...gemmaRow, kind: 'openai_compatible', query_prefix: '', passage_prefix: '' }
    expect(defaultsKey('lmstudio:embeddinggemma/768', lm)).toBeNull()
    expect(dedupeDefaults('lmstudio:embeddinggemma/768', lm)).toEqual(e5)
    // Ollama with other prompts (a variant)
    expect(defaultsKey('ollama:embeddinggemma@v2/768', { ...gemmaRow, query_prefix: 'q: ' })).toBeNull()
    // Cloudflare's embeddinggemma-2 is another family
    expect(
      defaultsKey('cf:@cf/google/embeddinggemma-2/768', {
        ...gemmaRow,
        kind: 'cloudflare',
        family: 'embeddinggemma-2',
      }),
    ).toBeNull()
    // a custom model without a family is never calibrated
    expect(defaultsKey('lmstudio:x/768', { ...gemmaRow, family: null })).toBeNull()
    expect(recallMinCos('lmstudio:x/768', { ...gemmaRow, family: null })).toBeNull()
  })

  it('the row wins over the name: a tag that looks like embeddinggemma but whose row says otherwise', () => {
    expect(dedupeDefaults('ollama:embeddinggemma/768', { ...gemmaRow, passage_prefix: '' })).toEqual(e5)
  })

  it('without a row: the 0.9.1 name-based derivation, for the ollama and local providers only', () => {
    expect(defaultsKey('ollama:embeddinggemma/768')).toBe('ollama:embeddinggemma@768')
    expect(defaultsKey('ollama:hf.co/org/EmbeddingGemma:300m/768')).toBe('ollama:embeddinggemma@768')
    expect(defaultsKey('local:Xenova/multilingual-e5-small@q8/384')).toBe('local:multilingual-e5-small@384')
    expect(defaultsKey('openai:embeddinggemma/768')).toBeNull()
    expect(defaultsKey('ollama-gpu:embeddinggemma/768')).toBeNull()
    expect(defaultsKey('ollama:embeddinggemma/512')).toBe('ollama:embeddinggemma@768') // the name decides, as 0.9.1
    expect(defaultsKey('ollama:nomic-embed-text/768')).toBeNull()
    expect(defaultsKey('nonsense')).toBeNull()
    expect(defaultsKey(null)).toBeNull()
    expect(defaultsKey()).toBeNull()
  })

  it('resolveProjectSettings takes the row too', () => {
    expect(resolveProjectSettings({}, 'ollama-gpu:embeddinggemma/768', gemmaRow).dedupe).toEqual(gemma)
    expect(resolveProjectSettings({}, 'ollama-gpu:embeddinggemma/768').dedupe).toEqual(e5)
  })
})

describe('write_guard.secrets', () => {
  const at = (secrets?: 'off' | 'warn' | 'block') =>
    projectSettings.parse(secrets === undefined ? {} : { write_guard: { secrets } })

  it('unset: block for MCP, warn for the web, push and import', () => {
    expect(secretGuardMode(at(), 'mcp')).toBe('block')
    expect(secretGuardMode(at(), 'web')).toBe('warn')
    expect(secretGuardMode(at(), 'cli')).toBe('warn')
    expect(secretGuardMode(at(), 'import')).toBe('warn')
  })

  it('block refuses MCP and web writes; push and import still only warn', () => {
    expect(secretGuardMode(at('block'), 'mcp')).toBe('block')
    expect(secretGuardMode(at('block'), 'web')).toBe('block')
    expect(secretGuardMode(at('block'), 'cli')).toBe('warn')
    expect(secretGuardMode(at('block'), 'import')).toBe('warn')
  })

  it('warn and off hold for every path', () => {
    for (const via of ['mcp', 'web', 'cli', 'import'] as const) {
      expect(secretGuardMode(at('warn'), via)).toBe('warn')
      expect(secretGuardMode(at('off'), via)).toBe('off')
    }
  })

  it('a patch sets a mode, and null goes back to the default', () => {
    const stored = mergeSettings({}, projectSettingsPatch.parse({ write_guard: { secrets: 'off' } }))
    expect(stored).toEqual({ write_guard: { secrets: 'off' } })
    expect(mergeSettings(stored, projectSettingsPatch.parse({ write_guard: { secrets: null } }))).toEqual({})
    expect(projectSettingsPatch.safeParse({ write_guard: { secrets: 'loud' } }).success).toBe(false)
  })
})

describe('stricterSecretGuardMode', () => {
  const modes = ['off', 'warn', 'block'] as const
  const expected = {
    off: { off: 'off', warn: 'warn', block: 'block' },
    warn: { off: 'warn', warn: 'warn', block: 'block' },
    block: { off: 'block', warn: 'block', block: 'block' },
  } as const
  for (const a of modes) {
    for (const b of modes) {
      it(`${a} and ${b} give ${expected[a][b]}`, () => {
        expect(stricterSecretGuardMode(a, b)).toBe(expected[a][b])
      })
    }
  }
})
