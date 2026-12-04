/**
 * `/admin/judge` (instance admin; project-links.md section 11): the AI judge's provider, its daily budget, a test call
 * and what it has used. The judge is optional and off until an admin saves an enabled provider; each project then
 * switches it on for itself (Settings, Links). The API key is write-only: the form never shows it, only whether one
 * is stored. Item text is sent to the provider only for pairs where both projects switched the judge on.
 */
import { judgeProviderPutRequest, judgeSettingsPutRequest } from '@spoor/shared'
import { type FormEvent, useState } from 'react'
import { isApiError } from '../../api/client'
import { useJudgeConfig, usePutJudgeProvider, usePutJudgeSettings, useTestJudge } from '../../api/hooks'
import {
  JUDGE_KIND_NEEDS_SECRET,
  JUDGE_KIND_NEEDS_URL,
  JUDGE_KINDS,
  type JudgeConfigResponse,
  type JudgeKind,
  type JudgeTestResponse,
} from '../../api/types'
import { dateTime } from '../../lib/format'
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  ErrorState,
  Input,
  issuesByField,
  PageHeader,
  Select,
  SkeletonRows,
  Table,
  TBody,
  Td,
  THead,
  Th,
  Tr,
  useToast,
} from '../../ui'

const KIND_LABELS: Record<JudgeKind, string> = {
  openai_compatible: 'OpenAI-compatible server',
  anthropic: 'Anthropic',
  ollama: 'Ollama',
}

const URL_HINTS: Record<JudgeKind, string> = {
  openai_compatible: 'The server root up to and including /v1, e.g. https://api.example.com/v1.',
  anthropic: '',
  ollama: 'e.g. http://ollama:11434. A local address keeps item text on this network.',
}

/** The sentence that says where item text goes, from the kind and host the server reports. */
export function destinationText(d: { kind: JudgeKind; host: string; local: boolean }): string {
  return d.local
    ? `Item text stays on your own network (${KIND_LABELS[d.kind]} at ${d.host}).`
    : `Item text is sent to ${KIND_LABELS[d.kind]} at ${d.host}, outside this instance.`
}

function ProviderForm({ config }: { config: JudgeConfigResponse }) {
  const cur = config.provider
  const [kind, setKind] = useState<JudgeKind>(cur?.kind ?? 'anthropic')
  const [baseUrl, setBaseUrl] = useState(cur?.base_url ?? '')
  const [model, setModel] = useState(cur?.model ?? '')
  const [secret, setSecret] = useState('')
  const [removeKey, setRemoveKey] = useState(false)
  const [enabled, setEnabled] = useState(cur?.enabled ?? false)
  const [result, setResult] = useState<JudgeTestResponse | null>(null)
  const save = usePutJudgeProvider()
  const test = useTestJudge()
  const toast = useToast()

  const needsUrl = JUDGE_KIND_NEEDS_URL[kind]
  const keyStored = (cur?.secret_set ?? false) && !removeKey
  const body = {
    kind,
    ...(needsUrl ? { base_url: baseUrl.trim() } : {}),
    model,
    enabled,
    ...(removeKey ? { secret: null } : secret.trim() ? { secret: secret.trim() } : {}),
  }
  const parsed = judgeProviderPutRequest.safeParse(body)
  const clientIssues = issuesByField(
    parsed.success ? [] : parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
  )
  const serverIssues = isApiError(save.error) ? issuesByField(save.error.issues) : {}
  const fieldError = (p: string) => (touched ? clientIssues[p] : undefined) ?? serverIssues[p]
  const [touched, setTouched] = useState(false)
  const missingKey = enabled && JUDGE_KIND_NEEDS_SECRET[kind] && !keyStored && !secret.trim()

  const submit = (e: FormEvent) => {
    e.preventDefault()
    setTouched(true)
    if (!parsed.success || missingKey) return
    save.mutate(parsed.data, {
      onSuccess: () => {
        setSecret('')
        setRemoveKey(false)
        toast.success('AI judge provider saved.')
      },
    })
  }

  const runTest = () => {
    setResult(null)
    test.mutate(
      {
        kind,
        ...(needsUrl ? { base_url: baseUrl.trim() } : {}),
        model,
        ...(removeKey ? { secret: null } : secret.trim() ? { secret: secret.trim() } : {}),
      },
      { onSuccess: (r) => setResult(r) },
    )
  }

  return (
    <form onSubmit={submit} aria-label="AI judge provider" className="max-w-2xl space-y-4">
      <Select
        label="Provider type"
        value={kind}
        onChange={(e) => {
          setKind(e.target.value as JudgeKind)
          setResult(null)
        }}
        options={JUDGE_KINDS.map((k) => ({ value: k, label: KIND_LABELS[k] }))}
      />
      {needsUrl && (
        <Input
          label="Base URL"
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
          hint={URL_HINTS[kind]}
          error={fieldError('base_url')}
          spellCheck={false}
        />
      )}
      <Input
        label="Model"
        value={model}
        onChange={(e) => setModel(e.target.value)}
        hint="The provider's own model id, as you would pass it to its API. Spoor keeps no list of models."
        error={fieldError('model')}
        spellCheck={false}
      />
      <div className="space-y-1">
        <Input
          label="API key"
          type="password"
          autoComplete="off"
          value={secret}
          onChange={(e) => {
            setSecret(e.target.value)
            setRemoveKey(false)
          }}
          placeholder={keyStored ? 'A key is stored; type one to replace it' : ''}
          hint={
            JUDGE_KIND_NEEDS_SECRET[kind]
              ? 'Required. Stored encrypted; it is never shown again.'
              : 'Optional. Stored encrypted; it is never shown again.'
          }
          error={
            fieldError('secret') ??
            (touched && missingKey ? 'An API key is needed to enable this provider.' : undefined)
          }
        />
        {cur?.secret_set && (
          <div className="flex flex-wrap items-center gap-3 text-xs text-muted">
            <span>
              {cur.secret_readable
                ? `Key stored ${cur.secret_updated_at ? dateTime(cur.secret_updated_at) : ''}.`
                : "A key is stored but cannot be decrypted with this instance's secrets key: enter it again."}
            </span>
            <Checkbox
              label="Remove the stored key"
              checked={removeKey}
              onChange={(e) => {
                setRemoveKey(e.target.checked)
                if (e.target.checked) setSecret('')
              }}
            />
          </div>
        )}
        {!config.secrets_key_set && (
          <Alert tone="warning">
            SPOOR_SECRETS_KEY is not set, so a key cannot be stored. Set it, or use a provider that needs
            none.
          </Alert>
        )}
      </div>
      <Checkbox
        role="switch"
        label="Enable the AI judge"
        hint="Projects can then switch it on for themselves. Nothing is sent until a project does."
        checked={enabled}
        onChange={(e) => setEnabled(e.target.checked)}
      />
      {parsed.success && (
        <p className="text-sm" aria-live="polite">
          {destinationText({
            kind,
            host: kind === 'anthropic' ? 'api.anthropic.com' : hostOf(baseUrl),
            local: kind !== 'anthropic' && isLocal(baseUrl),
          })}
        </p>
      )}
      {save.error && (
        <Alert tone="danger" title={save.error.message}>
          {isApiError(save.error) && save.error.hint && <p>{save.error.hint}</p>}
        </Alert>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" loading={save.isPending}>
          Save provider
        </Button>
        <Button
          onClick={runTest}
          loading={test.isPending}
          disabled={!model.trim() || (needsUrl && !baseUrl.trim())}
        >
          Test
        </Button>
      </div>
      {test.error && <Alert tone="danger">{test.error.message}</Alert>}
      {result && <TestResult result={result} />}
    </form>
  )
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** The same rule as the server's (loopback, RFC 1918, a single-label name); the server's answer wins once saved. */
function isLocal(url: string): boolean {
  try {
    const h = new URL(url).hostname
    return (
      h === 'localhost' ||
      h.endsWith('.localhost') ||
      /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) ||
      h === '[::1]' ||
      !h.includes('.')
    )
  } catch {
    return false
  }
}

function TestResult({ result }: { result: JudgeTestResponse }) {
  if (!result.ok) {
    return (
      <Alert tone="danger" title="The test call failed">
        <p>{result.error.message}</p>
      </Alert>
    )
  }
  const v = result.verdict
  return (
    <Alert tone="success" title={`The test call worked (${result.duration_ms} ms)`}>
      <p>
        Verdict: <strong>{v.verdict}</strong>
        {v.kind ? ` (${v.kind})` : ''}. {v.reason}
      </p>
    </Alert>
  )
}

function BudgetForm({ config }: { config: JudgeConfigResponse }) {
  const s = config.settings
  const [calls, setCalls] = useState(String(s.max_calls_per_day))
  const [chars, setChars] = useState(String(s.max_input_chars))
  const [topK, setTopK] = useState(String(s.top_k_per_item))
  const [minCos, setMinCos] = useState(String(s.min_cos))
  const save = usePutJudgeSettings()
  const toast = useToast()
  const num = (v: string) => (v.trim() === '' ? Number.NaN : Number(v))
  const parsed = judgeSettingsPutRequest.safeParse({
    max_calls_per_day: num(calls),
    max_input_chars: num(chars),
    top_k_per_item: num(topK),
    min_cos: num(minCos),
  })
  const problems = issuesByField(
    parsed.success ? [] : parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
  )
  const serverIssues = isApiError(save.error) ? issuesByField(save.error.issues) : {}
  const err = (p: string) => problems[p] ?? serverIssues[p]
  return (
    <form
      aria-label="AI judge budget"
      className="max-w-2xl space-y-4"
      onSubmit={(e) => {
        e.preventDefault()
        if (parsed.success)
          save.mutate(parsed.data, { onSuccess: () => toast.success('AI judge budget saved.') })
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Input
          label="Calls per day"
          type="number"
          min={0}
          step={1}
          value={calls}
          onChange={(e) => setCalls(e.target.value)}
          hint="A hard cap for the whole instance per UTC day. 0 stops the judge."
          error={err('max_calls_per_day')}
        />
        <Input
          label="Characters per item"
          type="number"
          min={200}
          step={50}
          value={chars}
          onChange={(e) => setChars(e.target.value)}
          hint="Item text is cut to this length before it is sent."
          error={err('max_input_chars')}
        />
        <Input
          label="Candidates per item"
          type="number"
          min={1}
          max={10}
          step={1}
          value={topK}
          onChange={(e) => setTopK(e.target.value)}
          hint="At most this many pairs are judged per item."
          error={err('top_k_per_item')}
        />
        <Input
          label="Minimum cosine"
          type="number"
          min={0.4}
          max={0.99}
          step={0.01}
          value={minCos}
          onChange={(e) => setMinCos(e.target.value)}
          hint="Pairs below this similarity are not judged, on top of each project's related floor."
          error={err('min_cos')}
        />
      </div>
      {save.error && <Alert tone="danger">{save.error.message}</Alert>}
      <Button type="submit" variant="primary" loading={save.isPending} disabled={!parsed.success}>
        Save budget
      </Button>
    </form>
  )
}

function Usage({ config }: { config: JudgeConfigResponse }) {
  const u = config.usage
  return (
    <div className="space-y-4">
      <p className="text-sm" aria-live="polite">
        Today: {u.today.calls} of {config.settings.max_calls_per_day} calls used, {u.remaining_today} left.{' '}
        {u.today.input_tokens.toLocaleString()} input and {u.today.output_tokens.toLocaleString()} output
        tokens reported by the provider.
      </p>
      {u.days.length === 0 ? (
        <p className="text-sm text-muted">The judge has not been used yet.</p>
      ) : (
        <Table caption="Judge usage by day">
          <THead>
            <tr>
              <Th>Day (UTC)</Th>
              <Th>Calls</Th>
              <Th>Input tokens</Th>
              <Th>Output tokens</Th>
            </tr>
          </THead>
          <TBody>
            {u.days.map((d) => (
              <Tr key={d.day}>
                <Td>{d.day}</Td>
                <Td>{d.calls}</Td>
                <Td>{d.input_tokens.toLocaleString()}</Td>
                <Td>{d.output_tokens.toLocaleString()}</Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      )}
      {u.projects_today.length > 0 && (
        <Table caption="Judge usage today by project">
          <THead>
            <tr>
              <Th>Project</Th>
              <Th>Calls today</Th>
              <Th>Input tokens</Th>
              <Th>Output tokens</Th>
            </tr>
          </THead>
          <TBody>
            {u.projects_today.map((p) => (
              <Tr key={p.slug}>
                <Td>{p.slug}</Td>
                <Td>{p.calls}</Td>
                <Td>{p.input_tokens.toLocaleString()}</Td>
                <Td>{p.output_tokens.toLocaleString()}</Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      )}
    </div>
  )
}

export function JudgeAdminPage() {
  const config = useJudgeConfig()
  const cur = config.data?.provider ?? null
  return (
    <section>
      <PageHeader
        title="AI judge"
        description="An optional model that judges candidate links between linked projects. A person still accepts every link."
        actions={
          <Button onClick={() => config.refetch()} loading={config.isFetching && !config.isPending}>
            Refresh
          </Button>
        }
      />
      {config.isPending ? (
        <SkeletonRows rows={5} />
      ) : config.isError ? (
        <ErrorState error={config.error} onRetry={() => config.refetch()} />
      ) : (
        <div className="space-y-8">
          <Alert tone="info" title="What leaves this server">
            When a project has switched the judge on, text of its items and of the items it links to is sent
            to the provider below, cut to the length set under Budget. Nothing is sent for a project that has
            not switched it on, for library or skills items, or for the shared space. The model has no tools
            and answers in a fixed format; its reply is checked and dropped if it does not match.
          </Alert>
          <section aria-label="Provider" className="space-y-3">
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-semibold">Provider</h2>
              {cur && (
                <Badge tone={cur.enabled ? 'success' : 'neutral'}>{cur.enabled ? 'enabled' : 'off'}</Badge>
              )}
            </div>
            {cur && <p className="text-sm text-muted">{destinationText(cur.destination)}</p>}
            {cur?.last_error && (
              <Alert tone="danger" title="Last error">
                <p>{cur.last_error}</p>
                {cur.last_error_at && <p className="text-xs">{dateTime(cur.last_error_at)}</p>}
              </Alert>
            )}
            {cur?.last_ok_at && !cur.last_error && (
              <p className="text-xs text-muted">Last successful call {dateTime(cur.last_ok_at)}.</p>
            )}
            <ProviderForm key={cur?.updated_at ?? 'new'} config={config.data} />
          </section>
          <section aria-label="Budget" className="space-y-3">
            <h2 className="text-lg font-semibold">Budget</h2>
            <BudgetForm key={JSON.stringify(config.data.settings)} config={config.data} />
          </section>
          <section aria-label="Usage" className="space-y-3">
            <h2 className="text-lg font-semibold">Usage</h2>
            <Usage config={config.data} />
          </section>
        </div>
      )}
    </section>
  )
}
