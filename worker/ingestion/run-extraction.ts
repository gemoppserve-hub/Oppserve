import { bindExtractionEvidence, type ReviewOnlyExtraction } from './extraction-contract.js'
import { reserveInferenceBudget, settleInferenceReservation, type InferenceBudgetStoreEnv } from './inference-budget-store.js'

export interface ExtractionModelAdapter {
  /** The adapter receives source text only; it has no crawl, tool, or publish interface. */
  estimateMaximumUnits(sourceText: string): number
  extract(input: { sourceText: string }): Promise<{ suggestion: unknown; usageUnits: unknown }>
}

export type ExtractionRunResult =
  | { state: 'ready_for_review'; extraction: ReviewOnlyExtraction; candidateMustBeRetained: true; usageUnits: number }
  | { state: 'deferred'; reason: 'database_unavailable' | 'administrator_paused' | 'budget_cooldown' | 'database_error'; candidateMustBeRetained: true }
  | { state: 'failed'; reason: 'budget_configuration_invalid' | 'provider_error' | 'invalid_provider_usage' | 'usage_settlement_failed' | 'invalid_model_output'; candidateMustBeRetained: true }

/** Reserves before calling the provider and never persists or publishes model output. */
export async function runReviewExtraction(input: {
  env: InferenceBudgetStoreEnv
  provider: ExtractionModelAdapter
  config: unknown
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
  const now = input.now ?? new Date()
  let reservation
  let estimatedMaximumUnits: number
  try {
    estimatedMaximumUnits = input.provider.estimateMaximumUnits(input.sourceText)
    reservation = await reserveInferenceBudget(input.env, {
      config: input.config,
      estimatedUnits: estimatedMaximumUnits,
      now,
      administratorEnabled: input.administratorEnabled,
    })
  } catch {
    return { state: 'failed', reason: 'budget_configuration_invalid', candidateMustBeRetained: true }
  }
  if (!reservation.ok) {
    return { state: 'deferred', reason: reservation.reason, candidateMustBeRetained: true }
  }

  let response: { suggestion: unknown; usageUnits: unknown }
  try {
    response = await input.provider.extract({ sourceText: input.sourceText })
  } catch {
    const settled = await settleInferenceReservation(input.env, {
      reservationId: reservation.reservationId,
      actualUnits: estimatedMaximumUnits,
      now: new Date(),
    })
    return {
      state: 'failed',
      reason: settled ? 'provider_error' : 'usage_settlement_failed',
      candidateMustBeRetained: true,
    }
  }

  const validUsage = Number.isSafeInteger(response.usageUnits) && Number(response.usageUnits) >= 0 && Number(response.usageUnits) <= 1_000_000_000
  const usageUnits = validUsage ? Number(response.usageUnits) : estimatedMaximumUnits
  const settled = await settleInferenceReservation(input.env, {
    reservationId: reservation.reservationId,
    actualUnits: usageUnits,
    now: new Date(),
  })
  if (!settled) return { state: 'failed', reason: 'usage_settlement_failed', candidateMustBeRetained: true }
  if (!validUsage) return { state: 'failed', reason: 'invalid_provider_usage', candidateMustBeRetained: true }

  let extraction: ReviewOnlyExtraction
  try {
    extraction = bindExtractionEvidence({
      suggestion: response.suggestion,
      sourceText: input.sourceText,
      sourceContext: {
        sourceId: input.sourceId,
        sourcePageUrl: input.sourcePageUrl,
        observedAt: input.observedAt,
      },
    })
  } catch {
    return { state: 'failed', reason: 'invalid_model_output', candidateMustBeRetained: true }
  }

  return { state: 'ready_for_review', extraction, candidateMustBeRetained: true, usageUnits }
}
