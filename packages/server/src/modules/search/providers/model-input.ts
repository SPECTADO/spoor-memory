/**
 * The model-row input a provider object is built from (docs/design/embedding-providers.md sections 4.2 and 6.3):
 * the immutable identity of one `embedding_models` row. The field names are Drizzle's, so a selected row
 * (`typeof embeddingModels.$inferSelect`) can be passed as it is. The provider id is the tag prefix and comes
 * with the provider config; the secret comes decrypted and is kept in a `#private` field by the provider.
 */
import { catalogFor, type ProviderKind, UNKNOWN_MODEL_PROFILE } from '@spoor/shared'
import { envModelProfile } from './env.js'

export interface ModelRowInput {
  /** As sent to the API. */
  readonly model: string
  /** The tag's `@variant`; `''` for none. */
  readonly variant: string
  readonly dims: number
  readonly maxInputTokens: number
  readonly queryPrefix: string
  readonly passagePrefix: string
  /** `EmbeddingModelOptions` of @spoor/shared (`send_dimensions`, ...); read defensively, it is jsonb. */
  readonly options: Readonly<Record<string, unknown>>
}

/** `options.send_dimensions`: send the row's width to the API (Matryoshka models). */
export function sendsDimensions(row: Pick<ModelRowInput, 'options'>): boolean {
  return row.options.send_dimensions === true
}

/**
 * The model row a 0.9.1 env setting describes (`SPOOR_OLLAMA_EMBED_MODEL`, ...). For the env kinds (`ollama`,
 * `openai`, `voyage`) these are `envModelProfile`'s values, the ones the seed (section 7.3) writes and the registry
 * builds from (`envModelRow`): for Ollama the catalog's prompts and window only for the three families 0.9.1
 * profiled, every other name no prompt and 512 tokens, as 0.9.1. Other kinds take `catalogFor(kind, model)`, else
 * no prompt and 512 tokens.
 */
export function catalogModelRow(kind: ProviderKind, model: string, dims: number): ModelRowInput {
  if (kind === 'ollama' || kind === 'openai' || kind === 'voyage') {
    const p = envModelProfile(kind, model, dims)
    return {
      model,
      variant: '',
      dims,
      maxInputTokens: p.max_input_tokens,
      queryPrefix: p.query_prefix,
      passagePrefix: p.passage_prefix,
      options: { ...p.options },
    }
  }
  const entry = catalogFor(kind, model)
  if (!entry) {
    return {
      model,
      variant: '',
      dims,
      maxInputTokens: UNKNOWN_MODEL_PROFILE.max_input_tokens,
      queryPrefix: UNKNOWN_MODEL_PROFILE.query_prefix,
      passagePrefix: UNKNOWN_MODEL_PROFILE.passage_prefix,
      options: {},
    }
  }
  return {
    model,
    variant: '',
    dims,
    maxInputTokens: entry.max_input_tokens,
    queryPrefix: entry.query_prefix,
    passagePrefix: entry.passage_prefix,
    options: { ...(entry.options ?? {}) },
  }
}
