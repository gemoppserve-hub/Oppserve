export type AiProviderId = 'gemini' | 'openrouter' | 'cloudflare_workers_ai'
export type AiProviderTask = 'url_extraction' | 'triage' | 'candidate_review'
export type AiProviderOutcome = 'succeeded' | 'rate_limited' | 'unavailable' | 'failed'

export interface AiProviderUsageEnv { CATALOGUE_DB?: D1Database }

/** Stores provider-reported metadata only: no prompts, source text, model output, or credentials. */
export async function recordAiProviderUsage(
  env: AiProviderUsageEnv,
  event: {
    providerId: AiProviderId
    task: AiProviderTask
    modelId: string
    outcome: AiProviderOutcome
    observedAt?: Date
    statusCode?: number | null
    providerStatus?: string | null
    quotaMetric?: string | null
    quotaId?: string | null
    retryAfterSeconds?: number | null
    inputTokens?: number | null
    outputTokens?: number | null
    totalTokens?: number | null
  },
): Promise<void> {
  if (!env.CATALOGUE_DB) return
  const safe = (value: string | null | undefined, max = 120) => value ? value.replace(/[^a-zA-Z0-9._:/-]/g, '').slice(0, max) || null : null
  try {
    await env.CATALOGUE_DB.prepare(`
      INSERT INTO ai_provider_usage_events (
        event_id, provider_id, task, model_id, outcome, observed_at, status_code, provider_status,
        quota_metric, quota_id, retry_after_seconds, input_tokens, output_tokens, total_tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      crypto.randomUUID(), event.providerId, event.task, safe(event.modelId, 160) ?? 'unknown', event.outcome,
      (event.observedAt ?? new Date()).toISOString(), event.statusCode ?? null,
      safe(event.providerStatus), safe(event.quotaMetric), safe(event.quotaId),
      event.retryAfterSeconds ?? null, event.inputTokens ?? null, event.outputTokens ?? null, event.totalTokens ?? null,
    ).run()
  } catch (error) {
    console.error('oppserve.ai.provider_usage_persistence_failed', { providerId: event.providerId, task: event.task, name: error instanceof Error ? error.name : 'unknown' })
  }
}
