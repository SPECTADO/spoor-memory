/**
 * "Add model" (embedding-providers.md section 11.1): from the catalog (this kind's entries that are not deprecated,
 * with their dims options and the Ollama download size) or custom (name, variant, dims or "detect", window,
 * prefixes, the kind's options). The server test-embeds before it stores the model (422 `test_failed`), or
 * answers `state: 'pulling'` for an Ollama model it does not have yet.
 */
import { type FormEvent, useState } from 'react'
import { useCreateEmbeddingModel } from '../../../api/hooks'
import type {
  CatalogModel,
  EmbeddingModelOptions,
  ModelCreateRequest,
  ModelJson,
  ProviderJson,
} from '../../../api/types'
import { Alert, Button, Checkbox, Dialog, Input, Select } from '../../../ui'
import { ActionError } from './common'

type Mode = 'catalog' | 'custom'

/** Options a custom model of the kind can set (section 4.3). */
const SENDS_DIMENSIONS = new Set<ProviderJson['kind']>(['openai', 'openai_compatible', 'ollama'])

export function AddModelDialog({
  provider,
  catalog,
  open,
  onClose,
}: {
  provider: ProviderJson
  catalog: readonly CatalogModel[]
  open: boolean
  onClose: () => void
}) {
  const create = useCreateEmbeddingModel()
  const close = () => {
    create.reset()
    onClose()
  }
  return (
    <Dialog
      open={open}
      onClose={close}
      title={`Add a model to ${provider.label}`}
      description="Spoor embeds a test text with the model before it is saved."
      size="lg"
    >
      {create.data ? (
        <Result model={create.data} onClose={close} />
      ) : (
        <AddModelForm provider={provider} catalog={catalog} create={create} onCancel={close} />
      )}
    </Dialog>
  )
}

function Result({ model, onClose }: { model: ModelJson; onClose: () => void }) {
  return (
    <div className="space-y-4">
      {model.state === 'pulling' ? (
        <Alert tone="info" title={`${model.label} is being pulled`}>
          The Ollama server does not have the model yet, so Spoor started a pull. The models table shows the
          progress; embedding starts when the pull ends.
        </Alert>
      ) : (
        <Alert tone="success" title={`${model.label} added`}>
          The test embed passed: {model.dims} dims
          {model.health?.last_latency_ms ? `, ${model.health.last_latency_ms} ms` : ''}. Projects can choose
          it now.
        </Alert>
      )}
      <div className="flex justify-end">
        <Button variant="primary" onClick={onClose} autoFocus>
          Close
        </Button>
      </div>
    </div>
  )
}

const intOrUndefined = (s: string): number | undefined => {
  const t = s.trim()
  if (!t) return undefined
  const n = Number(t)
  return Number.isInteger(n) ? n : Number.NaN
}

function AddModelForm({
  provider,
  catalog,
  create,
  onCancel,
}: {
  provider: ProviderJson
  catalog: readonly CatalogModel[]
  create: ReturnType<typeof useCreateEmbeddingModel>
  onCancel: () => void
}) {
  const entries = catalog.filter((c) => c.kind === provider.kind && !c.deprecated)
  const [mode, setMode] = useState<Mode>(entries.length > 0 ? 'catalog' : 'custom')
  const [key, setKey] = useState(entries[0]?.key ?? '')
  const entry = entries.find((c) => c.key === key)
  const [dimsOption, setDimsOption] = useState('')
  const [label, setLabel] = useState('')
  const [model, setModel] = useState('')
  const [variant, setVariant] = useState('')
  const [dims, setDims] = useState('')
  const [tokens, setTokens] = useState('')
  const [queryPrefix, setQueryPrefix] = useState('')
  const [passagePrefix, setPassagePrefix] = useState('')
  const [sendDimensions, setSendDimensions] = useState(false)
  const [pooling, setPooling] = useState('')
  const [taskQuery, setTaskQuery] = useState('')
  const [taskPassage, setTaskPassage] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  const submit = (e: FormEvent) => {
    e.preventDefault()
    setFormError(null)
    let body: ModelCreateRequest
    if (mode === 'catalog') {
      if (!entry) return setFormError('Choose a model.')
      const d = dimsOption ? Number(dimsOption) : undefined
      body = {
        provider: provider.id,
        catalog_key: entry.key,
        ...(d !== undefined && d !== entry.dims ? { dims: d } : {}),
        ...(label.trim() ? { label: label.trim() } : {}),
      }
    } else {
      if (!model.trim()) return setFormError('Enter the model name.')
      const d = intOrUndefined(dims)
      const w = intOrUndefined(tokens)
      if (Number.isNaN(d) || Number.isNaN(w)) return setFormError('Dims and window are whole numbers.')
      const options: EmbeddingModelOptions = {}
      if (sendDimensions) options.send_dimensions = true
      if (pooling === 'cls' || pooling === 'mean') options.pooling = pooling
      if (taskQuery.trim()) options.task_type_query = taskQuery.trim()
      if (taskPassage.trim()) options.task_type_passage = taskPassage.trim()
      body = {
        provider: provider.id,
        model: model.trim(),
        ...(variant.trim() ? { variant: variant.trim() } : {}),
        ...(d !== undefined ? { dims: d } : {}),
        ...(w !== undefined ? { max_input_tokens: w } : {}),
        ...(queryPrefix ? { query_prefix: queryPrefix } : {}),
        ...(passagePrefix ? { passage_prefix: passagePrefix } : {}),
        ...(Object.keys(options).length > 0 ? { options } : {}),
        ...(label.trim() ? { label: label.trim() } : {}),
      }
    }
    create.mutate(body)
  }

  return (
    <form onSubmit={submit} className="space-y-4" aria-busy={create.isPending || undefined}>
      <fieldset className="flex gap-4">
        <legend className="sr-only">Where the model comes from</legend>
        <label className="flex items-center gap-1.5 text-sm">
          <input
            type="radio"
            name="mode"
            checked={mode === 'catalog'}
            disabled={entries.length === 0}
            onChange={() => setMode('catalog')}
          />
          From catalog
        </label>
        <label className="flex items-center gap-1.5 text-sm">
          <input type="radio" name="mode" checked={mode === 'custom'} onChange={() => setMode('custom')} />
          Custom
        </label>
      </fieldset>

      {mode === 'catalog' ? (
        <div className="space-y-3">
          <Select
            label="Model"
            value={key}
            onChange={(e) => {
              setKey(e.target.value)
              setDimsOption('')
            }}
            options={entries.map((c) => ({
              value: c.key,
              label: `${c.label} · ${c.dims} dims${c.multilingual ? ' · multilingual' : ''}${
                c.download_mb ? ` · about ${c.download_mb} MB download` : ''
              }`,
            }))}
          />
          {entry?.notes && <p className="text-xs text-muted">{entry.notes}</p>}
          {entry?.dims_options && entry.dims_options.length > 1 && (
            <Select
              label="Dims"
              hint="A smaller width stores less and searches faster, with a little less recall."
              value={dimsOption || String(entry.dims)}
              onChange={(e) => setDimsOption(e.target.value)}
              options={entry.dims_options.map((d) => ({
                value: String(d),
                label: d === entry.dims ? `${d} (default)` : String(d),
              }))}
            />
          )}
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          <Input
            label="Model name"
            hint="As the API expects it."
            value={model}
            onChange={(e) => setModel(e.target.value)}
            required
            spellCheck={false}
            autoComplete="off"
          />
          <Input
            label="Variant"
            hint="Optional; makes a separate tag for the same model with other settings."
            value={variant}
            onChange={(e) => setVariant(e.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
          <Input
            label="Dims"
            hint="Leave empty to detect the width with the test embed."
            inputMode="numeric"
            value={dims}
            onChange={(e) => setDims(e.target.value)}
          />
          <Input
            label="Window (tokens)"
            hint="Default 512."
            inputMode="numeric"
            value={tokens}
            onChange={(e) => setTokens(e.target.value)}
          />
          <Input
            label="Query prefix"
            value={queryPrefix}
            onChange={(e) => setQueryPrefix(e.target.value)}
            spellCheck={false}
          />
          <Input
            label="Passage prefix"
            value={passagePrefix}
            onChange={(e) => setPassagePrefix(e.target.value)}
            spellCheck={false}
          />
          {SENDS_DIMENSIONS.has(provider.kind) && (
            <Checkbox
              className="sm:col-span-2"
              label="Send the width as dimensions"
              hint="Only for models that can shorten their vectors."
              checked={sendDimensions}
              onChange={(e) => setSendDimensions(e.target.checked)}
            />
          )}
          {provider.kind === 'cloudflare' && (
            <Select
              label="Pooling"
              value={pooling}
              onChange={(e) => setPooling(e.target.value)}
              options={[
                { value: '', label: 'The model default' },
                { value: 'mean', label: 'mean' },
                { value: 'cls', label: 'cls' },
              ]}
            />
          )}
          {provider.kind === 'gemini' && (
            <>
              <Input
                label="Task type for queries"
                hint="Such as RETRIEVAL_QUERY."
                value={taskQuery}
                onChange={(e) => setTaskQuery(e.target.value)}
              />
              <Input
                label="Task type for passages"
                hint="Such as RETRIEVAL_DOCUMENT."
                value={taskPassage}
                onChange={(e) => setTaskPassage(e.target.value)}
              />
            </>
          )}
        </div>
      )}

      <Input
        label="Label"
        hint="Optional; what project admins see in the picker."
        value={label}
        onChange={(e) => setLabel(e.target.value)}
      />

      {create.isPending && (
        <Alert tone="info">Loading the model can take a minute. Spoor is running the test embed.</Alert>
      )}
      {formError && (
        <p role="alert" className="text-sm text-danger">
          {formError}
        </p>
      )}
      {create.error && <ActionError error={create.error} />}
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel}>Cancel</Button>
        <Button type="submit" variant="primary" loading={create.isPending}>
          Add and test
        </Button>
      </div>
    </form>
  )
}
