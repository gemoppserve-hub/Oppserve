import { GeminiTriageAdapter, GeminiTriageError, OpenRouterFreeTriageAdapter, OpenRouterTriageError, type GeminiTriageItem, type GeminiTriageResult } from './gemini-triage.js'
import type { UrlInferenceResult } from './batch-url-inference.js'
import { prepareHighConfidenceCandidateDraft, type AutoPublishEnv } from './auto-publish-opportunity.js'
import { recordAiProviderUsage } from './provider-usage.js'
import { loadActiveTaxonomy } from '../identity/taxonomy-registry.js'
import { captureTaxonomySuggestions } from '../identity/taxonomy-route.js'

export interface GeminiTriageServiceEnv extends AutoPublishEnv {
  AI_EXTRACTION_ENABLED?: string
  GEMINI_URL_CONTEXT_ENABLED?: string
  GEMINI_API_KEY?: string
  GEMINI_URL_CONTEXT_MODEL?: string
  GEMINI_TRIAGE_MODEL?: string
  OPENROUTER_API_KEY?: string
}

export type GeminiTriageServiceResult =
  | { state: 'completed'; candidates: number; draftCreated: number; autoPublished: number; staffReview: number; suppressed: number; reportedTokens: number }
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

  const taxonomy = await loadActiveTaxonomy(env.CATALOGUE_DB)
  const adapter = new GeminiTriageAdapter(env.GEMINI_API_KEY, env.GEMINI_TRIAGE_MODEL ?? env.GEMINI_URL_CONTEXT_MODEL!, taxonomy)
  try {
    let response: Awaited<ReturnType<GeminiTriageAdapter['triage']>>
    try { response = await adapter.triage(items) }
    catch (error) {
      const geminiStatus = error instanceof GeminiTriageError ? error.status ?? null : null
      await recordAiProviderUsage(env, { providerId: 'gemini', task: 'triage', modelId: env.GEMINI_TRIAGE_MODEL ?? env.GEMINI_URL_CONTEXT_MODEL!,
        outcome: geminiStatus === 429 ? 'rate_limited' : geminiStatus === 503 || geminiStatus === null ? 'unavailable' : 'failed', statusCode: geminiStatus, observedAt: now })
      if (!(error instanceof GeminiTriageError) || error.status !== 429 || !env.OPENROUTER_API_KEY) {
        return { state: 'failed', candidates: items.length, reason: error instanceof GeminiTriageError && error.status
          ? `triage_provider_http_${error.status}` : 'triage_provider_error' }
      }

      const fallback = new OpenRouterFreeTriageAdapter(env.OPENROUTER_API_KEY, taxonomy)
      let fallbackResponse: Awaited<ReturnType<OpenRouterFreeTriageAdapter['triage']>>
      try { fallbackResponse = await fallback.triage(items) }
      catch (fallbackError) {
        const status = fallbackError instanceof OpenRouterTriageError ? fallbackError.status : null
        await recordAiProviderUsage(env, { providerId: 'openrouter', task: 'triage', modelId: 'openrouter/free',
          outcome: status === 429 ? 'rate_limited' : status === 503 || status === null ? 'unavailable' : 'failed', statusCode: status, observedAt: now })
        if (fallbackError instanceof OpenRouterTriageError && fallbackError.status === 429) {
          return { state: 'deferred', candidates: items.length, reason: 'openrouter_free_rate_limit' }
        }
        const reason = fallbackError instanceof OpenRouterTriageError
          ? fallbackError.status === null ? 'openrouter_fallback_unavailable' : `openrouter_fallback_http_${fallbackError.status}`
          : 'openrouter_fallback_response_invalid'
        return { state: 'failed', candidates: items.length, reason }
      }
      response = fallbackResponse
    }
    await recordAiProviderUsage(env, { providerId: response.providerId, task: 'triage', modelId: response.model ?? env.GEMINI_TRIAGE_MODEL ?? env.GEMINI_URL_CONTEXT_MODEL!,
      outcome: 'succeeded', observedAt: now, ...response.reportedUsage })

    const decisions = new Map(response.results.map(item => [item.candidateId, item]))
    const taxonomyItems = results.flatMap(result => {
      const decision = decisions.get(result.candidateId)
      if (!decision || decision.disposition === 'suppress' || !result.retrievedUrl) return []
      const suggestion = result.suggestion
      const title = suggestion.title.values[0]?.text ?? result.candidateId
      const organizer = suggestion.organizer.values[0]?.text
      const summary = suggestion.summary.values[0]
      const selectedFields = suggestion.fields.values.flatMap(value => {
        const found = taxonomy.fields.find(field => field.id === value.text || field.label.toLocaleLowerCase() === value.text.toLocaleLowerCase())
        return found ? [found.id] : []
      })
      const taxonomySuggestions: Array<{ kind: 'field' | 'interest' | 'opportunity_type' | 'participation_format'; label: string; parentFieldId?: string; quote?: string }> = []
      for (const value of suggestion.fields.values) {
        if (!taxonomy.fields.some(field => field.id === value.text || field.label.toLocaleLowerCase() === value.text.toLocaleLowerCase())) taxonomySuggestions.push({ kind: 'field', label: value.text, quote: value.quote })
      }
      for (const value of suggestion.interestTags.values) {
        if (!taxonomy.fields.some(field => field.interests.some(interest => interest.toLocaleLowerCase() === value.text.toLocaleLowerCase()))) taxonomySuggestions.push({ kind: 'interest', label: value.text, parentFieldId: selectedFields[0], quote: value.quote })
      }
      for (const value of suggestion.opportunityType.values) {
        if (!taxonomy.opportunityTypes.some(type => type.toLocaleLowerCase() === value.text.toLocaleLowerCase() || type.replaceAll('_', ' ').toLocaleLowerCase() === value.text.toLocaleLowerCase())) taxonomySuggestions.push({ kind: 'opportunity_type', label: value.text, quote: value.quote })
      }
      for (const value of suggestion.participationFormat.values) {
        if (!taxonomy.participationFormats.some(format => format.toLocaleLowerCase() === value.text.toLocaleLowerCase() || format.replaceAll('_', ' ').toLocaleLowerCase() === value.text.toLocaleLowerCase())) taxonomySuggestions.push({ kind: 'participation_format', label: value.text, quote: value.quote })
      }
      return taxonomySuggestions.length ? [{ title, organizer, sourceUrl: result.retrievedUrl, excerpt: summary?.quote,
        taxonomySuggestions, classificationReason: decision.reasonCode }] : []
    })
    if (taxonomyItems.length) await captureTaxonomySuggestions(env.CATALOGUE_DB, { sourceWorkflow: 'monitored_source_triage', items: taxonomyItems })
    const writes: Array<{ candidateId: string; outcome: 'draft_created' | 'auto_published' | 'staff_review' | 'suppressed'; opportunityId: string | null; decision: GeminiTriageResult & { appliedOutcome: string; appliedReason: string } }> = []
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
          : await prepareHighConfidenceCandidateDraft({ env, candidateId: item.candidateId, sourceTrustRating: item.sourceTrustRating, result: extraction, decision, now })
      writes.push({
        candidateId: item.candidateId,
        outcome: applied.outcome,
        opportunityId: applied.outcome === 'auto_published' || applied.outcome === 'draft_created' ? applied.opportunityId : null,
        decision: { ...decision, appliedOutcome: applied.outcome,
          appliedReason: applied.outcome === 'auto_published' || applied.outcome === 'draft_created' ? 'evidence_gates_passed' : applied.reason },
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
      draftCreated: writes.filter(item => item.outcome === 'draft_created').length,
      autoPublished: writes.filter(item => item.outcome === 'auto_published').length,
      staffReview: writes.filter(item => item.outcome === 'staff_review').length,
      suppressed: writes.filter(item => item.outcome === 'suppressed').length,
      reportedTokens: response.reportedTokens,
    }
  } catch {
    return { state: 'unavailable', candidates: results.length, reason: 'triage_unavailable' }
  }
}
