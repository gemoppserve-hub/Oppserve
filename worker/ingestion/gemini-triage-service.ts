import { GeminiTriageAdapter, GeminiTriageError, OpenRouterFreeTriageAdapter, OpenRouterTriageError, type GeminiTriageItem, type GeminiTriageResult } from './gemini-triage.js'
import type { UrlInferenceResult } from './batch-url-inference.js'
import { publishHighConfidenceCandidate, type AutoPublishEnv } from './auto-publish-opportunity.js'
import { releaseInferenceReservation, reserveInferenceBudget, settleInferenceReservation, type InferenceBudgetStoreEnv } from './inference-budget-store.js'

export interface GeminiTriageServiceEnv extends InferenceBudgetStoreEnv, AutoPublishEnv {
  AI_EXTRACTION_ENABLED?: string
  GEMINI_URL_CONTEXT_ENABLED?: string
  GEMINI_API_KEY?: string
  GEMINI_URL_CONTEXT_MODEL?: string
  GEMINI_TRIAGE_MODEL?: string
  OPENROUTER_API_KEY?: string
  INFERENCE_DAILY_BUDGET_UNITS?: string
  INFERENCE_PROVIDER_HARD_LIMIT_UNITS?: string
}

export type GeminiTriageServiceResult =
  | { state: 'completed'; candidates: number; autoPublished: number; staffReview: number; suppressed: number; usageUnits: number }
  | { state: 'deferred' | 'unavailable' | 'failed'; candidates: number; reason: string }

/** Runs the separate semantic triage stage and persists its disposition after deterministic gates. */
export async function triageGeminiResults(
  env: GeminiTriageServiceEnv,
  results: UrlInferenceResult[],
  now = new Date(),
): Promise<GeminiTriageServiceResult> {
  if (!env.CATALOGUE_DB || !env.GEMINI_API_KEY || !env.GEMINI_TRIAGE_MODEL && !env.GEMINI_URL_CONTEXT_MODEL) {
    return { state: 'unavailable', candidates: results.length, reason: 'triage_not_configured' }
  }
  if (!results.length || results.length > 10) return { state: 'failed', candidates: results.length, reason: 'invalid_batch' }
  if (!Number.isFinite(now.getTime())) return { state: 'failed', candidates: results.length, reason: 'invalid_time' }
  const resultMap = new Map(results.map(result => [result.candidateId, result]))

  const placeholders = results.map(() => '?').join(',')
  const candidates = await env.CATALOGUE_DB.prepare(`
    SELECT c.candidate_id, s.trust_rating FROM source_candidates c JOIN sources s ON s.source_id = c.source_id
    WHERE c.candidate_id IN (${placeholders}) AND c.review_state = 'needs_review' AND s.trust_state = 'trusted' AND s.enabled = 1
  `).bind(...results.map(result => result.candidateId)).all<{ candidate_id: string; trust_rating: number }>()
  const trustById = new Map((candidates.results ?? []).map(row => [row.candidate_id, row.trust_rating]))
  const items: GeminiTriageItem[] = results.flatMap(result => {
    const trust = trustById.get(result.candidateId)
    if (!trust) return []
    const evidence = result.suggestion
    return [{
      candidateId: result.candidateId,
      sourceTrustRating: trust,
      evidence: {
        title: evidence.title,
        organizer: evidence.organizer,
        opportunityType: evidence.opportunityType,
        actionability: evidence.actionability,
        fundingStatus: evidence.fundingStatus,
        fields: evidence.fields,
        interestTags: evidence.interestTags,
        eventScope: evidence.eventScope,
        summary: evidence.summary,
        eventDate: evidence.eventDate,
        deadline: evidence.deadline,
        eligibility: evidence.eligibility,
        funding: evidence.funding,
      },
    }]
  })
  if (items.length !== results.length) return { state: 'failed', candidates: results.length, reason: 'candidate_unavailable' }

  const adapter = new GeminiTriageAdapter(env.GEMINI_API_KEY, env.GEMINI_TRIAGE_MODEL ?? env.GEMINI_URL_CONTEXT_MODEL!)
  const config = {
    dailyBudgetUnits: readUnits(env.INFERENCE_DAILY_BUDGET_UNITS, 8_500),
    providerHardLimitUnits: readUnits(env.INFERENCE_PROVIDER_HARD_LIMIT_UNITS, 10_000),
  }
  let reservationId: string | null = null
  try {
    const reservation = await reserveInferenceBudget(env, {
      config,
      estimatedUnits: adapter.estimateMaximumUnits(items),
      now,
      administratorEnabled: true,
    })
    if (!reservation.ok) return { state: 'deferred', candidates: items.length, reason: reservation.reason }
    reservationId = reservation.reservationId

    let response: Awaited<ReturnType<GeminiTriageAdapter['triage']>>
    let responseAlreadySettled = false
    try { response = await adapter.triage(items) }
    catch (error) {
      const geminiEstimate = adapter.estimateMaximumUnits(items)
      const geminiSettled = await settleInferenceReservation(env, { reservationId, actualUnits: geminiEstimate, now: new Date() })
      if (geminiSettled) reservationId = null
      if (!geminiSettled) return { state: 'unavailable', candidates: items.length, reason: 'usage_settlement_failed' }
      if (!(error instanceof GeminiTriageError) || error.status !== 429 || !env.OPENROUTER_API_KEY) {
        return { state: 'failed', candidates: items.length, reason: error instanceof GeminiTriageError && error.status
          ? `triage_provider_http_${error.status}` : 'triage_provider_error' }
      }

      const fallback = new OpenRouterFreeTriageAdapter(env.OPENROUTER_API_KEY)
      const fallbackEstimate = fallback.estimateMaximumUnits(items)
      const fallbackReservation = await reserveInferenceBudget(env, {
        config, estimatedUnits: fallbackEstimate, now: new Date(), administratorEnabled: true,
      })
      if (!fallbackReservation.ok) {
        return { state: 'deferred', candidates: items.length, reason: `openrouter_fallback_budget_${fallbackReservation.reason}` }
      }
      let fallbackResponse: Awaited<ReturnType<OpenRouterFreeTriageAdapter['triage']>>
      try { fallbackResponse = await fallback.triage(items) }
      catch (fallbackError) {
        const fallbackSettled = await settleInferenceReservation(env, { reservationId: fallbackReservation.reservationId, actualUnits: fallbackEstimate, now: new Date() })
        if (!fallbackSettled) return { state: 'unavailable', candidates: items.length, reason: 'usage_settlement_failed' }
        if (fallbackError instanceof OpenRouterTriageError && fallbackError.status === 429) {
          return { state: 'deferred', candidates: items.length, reason: 'openrouter_free_rate_limit' }
        }
        const reason = fallbackError instanceof OpenRouterTriageError
          ? fallbackError.status === null ? 'openrouter_fallback_unavailable' : `openrouter_fallback_http_${fallbackError.status}`
          : 'openrouter_fallback_response_invalid'
        return { state: 'failed', candidates: items.length, reason }
      }
      if (!await settleInferenceReservation(env, { reservationId: fallbackReservation.reservationId, actualUnits: fallbackResponse.usageUnits, now: new Date() })) {
        return { state: 'unavailable', candidates: items.length, reason: 'usage_settlement_failed' }
      }
      response = { ...fallbackResponse, usageUnits: geminiEstimate + fallbackResponse.usageUnits }
      responseAlreadySettled = true
    }
    if (!responseAlreadySettled) {
      if (!reservationId || !await settleInferenceReservation(env, { reservationId, actualUnits: response.usageUnits, now: new Date() })) {
        reservationId = null
        return { state: 'unavailable', candidates: items.length, reason: 'usage_settlement_failed' }
      }
      reservationId = null
    }

    const decisions = new Map(response.results.map(item => [item.candidateId, item]))
    const writes: Array<{ candidateId: string; outcome: 'auto_published' | 'staff_review' | 'suppressed'; opportunityId: string | null; decision: GeminiTriageResult & { appliedOutcome: string; appliedReason: string } }> = []
    for (const item of items) {
      const decision = decisions.get(item.candidateId)
      const extraction = resultMap.get(item.candidateId)
      if (!decision || !extraction) continue
      const explicitNegativeActionability = extraction.retrievalStatus === 'URL_RETRIEVAL_STATUS_SUCCESS' &&
        extraction.evidenceCheck === 'all_quotes_matched' && extraction.suggestion.actionability.state === 'supported' &&
        extraction.suggestion.actionability.values[0]?.text === 'not_an_opportunity'
      let applied = decision.disposition === 'suppress' && explicitNegativeActionability
        ? { outcome: 'suppressed' as const, reason: decision.reasonCode }
        : decision.disposition === 'suppress'
          ? { outcome: 'staff_review' as const, reason: 'suppression_not_evidence_backed' }
          : await publishHighConfidenceCandidate({ env, candidateId: item.candidateId, sourceTrustRating: item.sourceTrustRating, result: extraction, decision, now })
      writes.push({
        candidateId: item.candidateId,
        outcome: applied.outcome,
        opportunityId: applied.outcome === 'auto_published' ? applied.opportunityId : null,
        decision: { ...decision, appliedOutcome: applied.outcome, appliedReason: applied.outcome === 'auto_published' ? 'evidence_gates_passed' : applied.reason },
      })
    }
    if (writes.length !== items.length) return { state: 'failed', candidates: items.length, reason: 'triage_result_incomplete' }

    const at = now.toISOString().replace(/\.\d{3}Z$/, 'Z')
    const modelId = response.model ?? env.GEMINI_TRIAGE_MODEL ?? env.GEMINI_URL_CONTEXT_MODEL!
    const persisted = await env.CATALOGUE_DB.batch(writes.map(item => env.CATALOGUE_DB!.prepare(`
      INSERT INTO source_candidate_ai_triage (candidate_id, outcome, decision_json, opportunity_id, model_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(candidate_id) DO UPDATE SET outcome = excluded.outcome, decision_json = excluded.decision_json,
        opportunity_id = excluded.opportunity_id, model_id = excluded.model_id, updated_at = excluded.updated_at
    `).bind(item.candidateId, item.outcome, JSON.stringify(item.decision), item.opportunityId, modelId, at, at)))
    if (persisted.some(item => !item.success)) return { state: 'unavailable', candidates: writes.length, reason: 'triage_persistence_failed' }
    return {
      state: 'completed', candidates: writes.length,
      autoPublished: writes.filter(item => item.outcome === 'auto_published').length,
      staffReview: writes.filter(item => item.outcome === 'staff_review').length,
      suppressed: writes.filter(item => item.outcome === 'suppressed').length,
      usageUnits: response.usageUnits,
    }
  } catch {
    if (reservationId) await releaseInferenceReservation(env, reservationId)
    return { state: 'unavailable', candidates: results.length, reason: 'triage_unavailable' }
  }
}

function readUnits(raw: string | undefined, fallback: number): number {
  if (!raw || !/^\d+$/.test(raw)) return fallback
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 && value <= 1_000_000_000 ? value : fallback
}
