import { bindExtractionEvidence, type ReviewOnlyExtraction } from './extraction-contract.js'
import { recordAiProviderUsage, type AiProviderUsageEnv } from './provider-usage.js'

export interface ExtractionModelAdapter {
  /** The adapter receives source text only; it has no crawl, tool, or publish interface. */
  providerId: 'cloudflare_workers_ai'
  modelId: string
  extract(input: { sourceText: string }): Promise<{ suggestion: unknown; usage: { inputTokens: number; outputTokens: number; totalTokens: number } }>
}

export type ExtractionRunResult =
  | { state: 'ready_for_review'; extraction: ReviewOnlyExtraction; candidateMustBeRetained: true; usage: { inputTokens: number; outputTokens: number; totalTokens: number } }
  | { state: 'deferred'; reason: 'administrator_paused'; candidateMustBeRetained: true }
  | { state: 'failed'; reason: 'provider_error' | 'invalid_provider_usage' | 'invalid_model_output'; candidateMustBeRetained: true }

/** Uses the provider's native allowance; it never persists or publishes model output. */
export async function runReviewExtraction(input: {
  env: AiProviderUsageEnv
  provider: ExtractionModelAdapter
  administratorEnabled: boolean
  sourceId: string
  sourcePageUrl: string
  observedAt: string
  sourceText: string
  now?: Date
}): Promise<ExtractionRunResult> {
  if (new TextEncoder().encode(input.sourceText).byteLength > 24_000) {
    return { state: 'failed', reason: 'invalid_model_output', candidateMustBeRetained: true }
  }
  if (!input.administratorEnabled) return { state: 'deferred', reason: 'administrator_paused', candidateMustBeRetained: true }

  let response: Awaited<ReturnType<ExtractionModelAdapter['extract']>>
  try {
    response = await input.provider.extract({ sourceText: input.sourceText })
  } catch (error) {
    const details = error && typeof error === 'object' ? error as Record<string, unknown> : {}
    const statusCode = typeof details.statusCode === 'number' ? details.statusCode : null
    await recordAiProviderUsage(input.env, { providerId: input.provider.providerId, task: 'candidate_review', modelId: input.provider.modelId,
      outcome: statusCode === 429 ? 'rate_limited' : statusCode === 503 ? 'unavailable' : 'failed', statusCode,
      providerStatus: typeof details.code === 'string' ? details.code : null, observedAt: input.now })
    return { state: 'failed', reason: 'provider_error', candidateMustBeRetained: true }
  }

  const { usage } = response
  const validUsage = Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0 &&
    Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0 &&
    Number.isSafeInteger(usage.totalTokens) && usage.totalTokens >= 0
  if (!validUsage) return { state: 'failed', reason: 'invalid_provider_usage', candidateMustBeRetained: true }
  await recordAiProviderUsage(input.env, { providerId: input.provider.providerId, task: 'candidate_review', modelId: input.provider.modelId,
    outcome: 'succeeded', observedAt: input.now, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens })

  let extraction: ReviewOnlyExtraction
  try {
    extraction = bindExtractionEvidence({
      suggestion: response.suggestion,
      sourceText: input.sourceText,
      sourceContext: { sourceId: input.sourceId, sourcePageUrl: input.sourcePageUrl, observedAt: input.observedAt },
    })
  } catch {
    return { state: 'failed', reason: 'invalid_model_output', candidateMustBeRetained: true }
  }

  return { state: 'ready_for_review', extraction, candidateMustBeRetained: true, usage }
}
