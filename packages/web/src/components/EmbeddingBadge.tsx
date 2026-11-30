/**
 * A project's embedding at a glance (embedding-providers.md sections 11.4 and 11.5): the model line of the
 * project cards and the admin projects list, the one state badge, and the fixed texts for error kinds and model
 * states that people without instance-admin rights see instead of the provider's message.
 *
 * Every provider-supplied string is rendered as text or a `title` only (section 11).
 */
import { dimsOfEmbeddingTag } from '@spoor/shared'
import { Cpu } from 'lucide-react'
import type { ModelState, ProjectListEmbeddingJson } from '../api/types'
import { Badge } from '../ui'

/** The 4 states of the project list, in the order of section 11.4: at most one is shown. */
export type EmbeddingListState =
  | { kind: 'reembedding'; left: number }
  | { kind: 'failing' }
  | { kind: 'parked'; n: number }
  | { kind: 'pending'; n: number }

export function embeddingListState(e: ProjectListEmbeddingJson): EmbeddingListState | null {
  if (e.target !== null) return { kind: 'reembedding', left: e.target_pending }
  if (e.error) return { kind: 'failing' }
  if (e.parked > 0) return { kind: 'parked', n: e.parked }
  if (e.pending > 0) return { kind: 'pending', n: e.pending }
  return null
}

/** The state badge of a project's embedding; nothing when all is well, unless `ok` is asked for. */
export function EmbeddingBadge({
  embedding,
  ok = false,
}: {
  embedding: ProjectListEmbeddingJson
  ok?: boolean
}) {
  const s = embeddingListState(embedding)
  if (s === null) return ok ? <Badge tone="success">ok</Badge> : null
  switch (s.kind) {
    case 'reembedding':
      return <Badge tone="accent">re-embedding · {s.left.toLocaleString('en')} left</Badge>
    case 'failing':
      return <Badge tone="danger">failing</Badge>
    case 'parked':
      return <Badge tone="warning">{s.n.toLocaleString('en')} parked</Badge>
    case 'pending':
      return <Badge>{s.n.toLocaleString('en')} pending</Badge>
  }
}

/** "label · provider · dims": the project card's model line, the full tag (and the target) as a tooltip. */
export function embeddingSummary(e: ProjectListEmbeddingJson): { text: string; title: string } {
  const dims = dimsOfEmbeddingTag(e.model)
  const text = [e.label, e.provider_label, dims === null ? null : String(dims)].filter(Boolean).join(' · ')
  const title = e.target ? `${e.model} → ${e.target}` : e.model
  return { text, title }
}

/** The model line of a project card (section 11.4): icon, model, provider, dims, and the state badge. */
export function EmbeddingLine({ embedding }: { embedding: ProjectListEmbeddingJson }) {
  const { text, title } = embeddingSummary(embedding)
  return (
    <p className="mt-3 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
      <span className="flex min-w-0 items-center gap-1" title={title}>
        <Cpu className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="sr-only">Embedding model: </span>
        <span className="truncate">{text}</span>
      </span>
      <EmbeddingBadge embedding={embedding} />
    </p>
  )
}

const ERROR_TEXT: Record<string, string> = {
  unreachable: 'The embedding provider cannot be reached.',
  auth: 'The embedding provider refused the API key.',
  secret_unavailable: 'The API key of the embedding provider is missing or cannot be read.',
  not_found: 'The embedding provider does not have this model.',
  rate_limited: 'The embedding provider is limiting requests; embedding continues later.',
  dims_mismatch: 'The model answered with vectors of the wrong width.',
  model_changed: 'The model changed on the provider; an instance admin has to accept it.',
  timeout: 'The embedding provider answered too slowly.',
  too_long: 'The model refused some text as too long.',
  bad_input: 'The model refused some text.',
  server: 'The embedding provider had an internal error.',
  bad_response: 'The embedding provider sent an answer Spoor cannot read.',
}

/** The fixed text of an embedding error kind (section 3.6), for people who do not get the message. */
export const embeddingErrorText = (kind: string): string => ERROR_TEXT[kind] ?? 'Embedding failed.'

const STATE_TEXT: Record<Exclude<ModelState, 'ok'>, string> = {
  pulling: 'The model is being downloaded to the Ollama server.',
  secret_unavailable: 'The API key of the embedding provider is missing or cannot be read.',
  provider_disabled: 'The embedding provider is disabled.',
  model_changed: 'The model changed on the provider; embedding waits until an instance admin accepts it.',
  error: 'The model cannot be used right now.',
}

/** Why a model cannot embed right now; null when it can. */
export const modelStateText = (state: ModelState | undefined): string | null =>
  state === undefined || state === 'ok' ? null : (STATE_TEXT[state] ?? 'The model cannot be used right now.')

/**
 * A provider-supplied string made safe to show as text (section 11): control characters dropped, the length
 * capped with an ellipsis. React escapes it; this keeps it to one readable line.
 */
export function providerText(s: string | null | undefined, max = 300): string {
  if (!s) return ''
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
  const clean = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}
