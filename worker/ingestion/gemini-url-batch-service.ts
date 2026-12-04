import { checkSourceUrl } from '../../src/domain/source.js'
import { loadTrustedSourcePolicy } from './source-policy-store.js'
import { fetchApprovedSourcePage } from './safe-fetch.js'
import { extractAnnouncementText } from './announcement-text.js'
import { GeminiResponseError, GeminiUrlContextAdapter, GeminiUrlContextError, OpenRouterFreeUrlAdapter, OpenRouterInferenceError, quotaDiagnosticCode, type UrlInferenceItem } from './batch-url-inference.js'
import { releaseInferenceReservation, reserveInferenceBudget, settleInferenceReservation } from './inference-budget-store.js'

export interface GeminiUrlBatchEnv {
  CATALOGUE_DB?: D1Database
  AI_EXTRACTION_ENABLED?: string
  GEMINI_URL_CONTEXT_ENABLED?: string
  GEMINI_API_KEY?: string
  GEMINI_URL_CONTEXT_MODEL?: string
  OPENROUTER_API_KEY?: string
  INFERENCE_DAILY_BUDGET_UNITS?: string
  INFERENCE_PROVIDER_HARD_LIMIT_UNITS?: string
}

export type GeminiUrlBatchResult =
  | { ok: true; provider: string; model: string; usageUnits: number; results: Awaited<ReturnType<GeminiUrlContextAdapter['extract']>>['results']; skippedCandidates?: Array<{ candidateId: string; reason: string }>; deferredCandidates?: string[] }
  | { ok: false; status: number; error: string; state?: 'deferred'; reason?: string }

export async function claimManualGeminiBatch(
  env: GeminiUrlBatchEnv,
  candidateIds: string[],
  now = new Date(),
): Promise<{ ok: true; leaseToken: string } | { ok: false }> {
  if (!env.CATALOGUE_DB || !candidateIds.length || candidateIds.length > 10 || !Number.isFinite(now.getTime())) return { ok: false }
  const leaseToken = crypto.randomUUID()
  const at = now.toISOString().replace(/\.\d{3}Z$/, 'Z')
  const leaseUntil = new Date(now.getTime() + 5 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const statements: D1PreparedStatement[] = []
  for (const id of candidateIds) {
    statements.push(env.CATALOGUE_DB.prepare(`
      INSERT OR IGNORE INTO source_candidate_ai_jobs (candidate_id, state, attempt_count, next_attempt_at, created_at, updated_at)
      SELECT candidate_id, 'queued', 0, ?, ?, ? FROM source_candidates
      WHERE candidate_id = ? AND review_state = 'needs_review' AND item_url IS NOT NULL
    `).bind(at, at, at, id))
    statements.push(env.CATALOGUE_DB.prepare(`
      UPDATE source_candidate_ai_jobs SET state = 'processing', lease_token = ?, lease_expires_at = ?,
        attempt_count = CASE WHEN state = 'failed' THEN 1 ELSE attempt_count + 1 END, updated_at = ?
      WHERE candidate_id = ? AND (
        -- An explicit staff request may retry a queued item before automatic backoff expires.
        -- The inference budget reservation still gates every provider call below.
        state = 'queued'
        OR (state = 'failed' AND last_error != 'item_url_outside_reviewed_paths')
      )
    `).bind(leaseToken, leaseUntil, at, id))
  }
  try {
    const results = await env.CATALOGUE_DB.batch(statements)
    if (candidateIds.some((_id, index) => results[index * 2 + 1]?.meta.changes !== 1)) {
      await env.CATALOGUE_DB.prepare(`UPDATE source_candidate_ai_jobs SET state = 'queued', lease_token = NULL, lease_expires_at = NULL, attempt_count = MAX(0, attempt_count - 1), updated_at = ? WHERE lease_token = ?`).bind(at, leaseToken).run()
      return { ok: false }
    }
    return { ok: true, leaseToken }
  } catch { return { ok: false } }
}

export async function releaseManualGeminiBatch(
  env: GeminiUrlBatchEnv,
  leaseToken: string,
  error: string,
  now = new Date(),
  cooldownUntil?: string,
): Promise<void> {
  if (!env.CATALOGUE_DB) return
  const at = now.toISOString().replace(/\.\d{3}Z$/, 'Z')
  const retryAt = cooldownUntil ?? new Date(now.getTime() + 6 * 60 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  await env.CATALOGUE_DB.prepare(`
    UPDATE source_candidate_ai_jobs
    SET state = CASE WHEN ? = 1 THEN 'queued' WHEN attempt_count >= 3 THEN 'failed' ELSE 'queued' END,
        next_attempt_at = ?, lease_token = NULL, lease_expires_at = NULL,
        attempt_count = CASE WHEN ? = 1 THEN MAX(0, attempt_count - 1) ELSE attempt_count END,
        last_error = ?, updated_at = ?
    WHERE lease_token = ?
  `).bind(Number(Boolean(cooldownUntil)), retryAt, Number(Boolean(cooldownUntil)), error.slice(0, 80), at, leaseToken).run()
}

function readUnits(value: string | undefined, fallback: number): number {
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : fallback
}

/** Runs one provider call for an explicit or scheduled candidate batch. Source text is transient. */
export async function runGeminiUrlBatch(
  env: GeminiUrlBatchEnv,
  candidateIds: string[],
  fetcher: typeof fetch = fetch,
  now = new Date(),
): Promise<GeminiUrlBatchResult> {
  if (!env.CATALOGUE_DB || env.AI_EXTRACTION_ENABLED !== 'enabled' || env.GEMINI_URL_CONTEXT_ENABLED !== 'enabled' || !env.GEMINI_API_KEY || !env.GEMINI_URL_CONTEXT_MODEL) {
    return { ok: false, status: 503, error: 'ai_unavailable' }
  }
  if (!candidateIds.length || candidateIds.length > 10 || new Set(candidateIds).size !== candidateIds.length ||
    candidateIds.some(id => !/^candidate-[a-f0-9]{64}$/.test(id))) return { ok: false, status: 400, error: 'invalid_request' }

  let reservedInferenceId: string | null = null
  try {
    const placeholders = candidateIds.map(() => '?').join(',')
    const [control, rows] = await Promise.all([
      env.CATALOGUE_DB.prepare(`SELECT enabled FROM operational_feature_controls WHERE feature_key = 'ai_extraction' LIMIT 1`).first<{ enabled: number }>(),
      env.CATALOGUE_DB.prepare(`
        SELECT c.candidate_id, c.item_url, c.source_id, c.observed_at,
          c.title, c.summary, c.excerpt, c.published_at,
          COALESCE((SELECT GROUP_CONCAT(h.hostname, ',') FROM source_allowed_hosts h WHERE h.source_id = s.source_id), '') AS approved_hosts
        FROM source_candidates c
        JOIN sources s ON s.source_id = c.source_id
        JOIN source_collection_policies p ON p.source_id = s.source_id
        WHERE c.candidate_id IN (${placeholders}) AND c.review_state = 'needs_review'
          AND s.trust_state = 'trusted' AND s.enabled = 1 AND p.enabled = 1
      `).bind(...candidateIds).all<{
        candidate_id: string; item_url: string | null; source_id: string; observed_at: string
        title: string; summary: string | null; excerpt: string; published_at: string | null; approved_hosts: string
      }>(),
    ])
    if (control?.enabled !== 1) return { ok: false, status: 409, error: 'ai_paused' }
    const rowsById = new Map((rows.results ?? []).map(row => [row.candidate_id, row]))
    if (rowsById.size !== candidateIds.length) return { ok: false, status: 409, error: 'candidate_not_reviewable' }

    const provider = new GeminiUrlContextAdapter(env.GEMINI_API_KEY, env.GEMINI_URL_CONTEXT_MODEL)
    const config = {
      dailyBudgetUnits: readUnits(env.INFERENCE_DAILY_BUDGET_UNITS, 8_500),
      providerHardLimitUnits: readUnits(env.INFERENCE_PROVIDER_HARD_LIMIT_UNITS, 10_000),
    }
    const fetched: Array<{ candidateId: string; item: UrlInferenceItem } | { candidateId: string; reason: string }> = await Promise.all(candidateIds.map(async candidateId => {
      const row = rowsById.get(candidateId)!
      try {
        if (!row.item_url) return { candidateId, reason: 'candidate_url_missing' } as const
        const itemUrl = new URL(row.item_url)
        const approvedHosts = row.approved_hosts.split(',').filter(Boolean)
        if (itemUrl.protocol !== 'https:' || itemUrl.username || itemUrl.password || (itemUrl.port && itemUrl.port !== '443') || !approvedHosts.includes(itemUrl.hostname.toLowerCase())) {
          return { candidateId, reason: 'candidate_url_not_approved' } as const
        }
        const loadedPolicy = await loadTrustedSourcePolicy(env, row.source_id)
        if (!loadedPolicy.ok) return { candidateId, reason: 'candidate_source_policy_unavailable' } as const
        if (!checkSourceUrl(loadedPolicy.policy, itemUrl).allowed) return { candidateId, reason: 'candidate_url_not_approved' } as const
        const page = await fetchApprovedSourcePage({ ...loadedPolicy.policy, fetchKind: 'html' }, itemUrl.toString(), fetcher)
        if (!page.ok || !/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(page.contentType) || new TextEncoder().encode(page.body).byteLength > 128_000) {
          return { candidateId, reason: 'candidate_page_unavailable' } as const
        }
        const evidenceText = await extractAnnouncementText(page.body)
        if (!evidenceText) return { candidateId, reason: 'candidate_page_unavailable' } as const
        return {
          candidateId,
          item: {
            candidateId: row.candidate_id,
            url: page.finalUrl,
            sourceId: row.source_id,
            observedAt: row.observed_at,
            evaluatedAt: now.toISOString(),
            evidenceText,
            discoveryMetadata: {
              title: row.title,
              summary: row.summary ?? '',
              excerpt: row.excerpt,
              publishedAt: row.published_at,
            },
          } satisfies UrlInferenceItem,
        } as const
      } catch {
        return { candidateId, reason: 'candidate_page_unavailable' } as const
      }
    }))
    const items: UrlInferenceItem[] = fetched.flatMap(result => 'item' in result ? [result.item] : [])
    const skippedCandidates = fetched.flatMap(result => 'reason' in result ? [{ candidateId: result.candidateId, reason: result.reason }] : [])
    if (!await markCandidatesUnavailable(env, skippedCandidates, now)) return { ok: false, status: 503, error: 'candidate_status_persistence_failed' }
    if (!items.length) {
      return { ok: true, provider: 'none', model: 'none', usageUnits: 0, results: [], skippedCandidates }
    }

    let inferenceItems = items
    let estimate = provider.estimateMaximumUnits(inferenceItems)
    let reservation = await reserveInferenceBudget(env, { config, estimatedUnits: estimate, administratorEnabled: true, now })
    while (!reservation.ok && reservation.reason === 'budget_cooldown' && inferenceItems.length > 1) {
      inferenceItems = inferenceItems.slice(0, Math.floor(inferenceItems.length / 2))
      estimate = provider.estimateMaximumUnits(inferenceItems)
      reservation = await reserveInferenceBudget(env, { config, estimatedUnits: estimate, administratorEnabled: true, now })
    }
    if (!reservation.ok) return { ok: false, status: 200, error: 'inference_deferred', state: 'deferred', reason: reservation.reason }
    reservedInferenceId = reservation.reservationId
    const deferredCandidates = items.slice(inferenceItems.length).map(item => item.candidateId)
    let result: Awaited<ReturnType<typeof provider.extract>>
    try { result = await provider.extract(inferenceItems) }
    catch (error) {
      const settled = await settleInferenceReservation(env, { reservationId: reservation.reservationId, actualUnits: estimate })
      if (settled) reservedInferenceId = null
      const shouldUseOpenRouter = error instanceof GeminiResponseError || (error instanceof GeminiUrlContextError &&
        (error.status === 429 || [500, 502, 503, 504].includes(error.status) || error.providerStatus === 'unavailable' ||
          (error.status === 400 && error.providerStatus === 'failed_precondition')))
      if (settled && shouldUseOpenRouter) {
        if (!env.OPENROUTER_API_KEY) {
          const reason = error instanceof GeminiUrlContextError
            ? error.status === 429 ? quotaDiagnosticCode(error) : `provider_unavailable_http_${error.status}`
            : 'gemini_response_invalid'
          return { ok: false, status: 200, error: 'inference_deferred', state: 'deferred', reason }
        }
        const fallback = new OpenRouterFreeUrlAdapter(env.OPENROUTER_API_KEY)
        const fallbackEstimate = fallback.estimateMaximumUnits(inferenceItems)
        const fallbackReservation = await reserveInferenceBudget(env, { config, estimatedUnits: fallbackEstimate, administratorEnabled: true, now })
        if (!fallbackReservation.ok) {
          return { ok: false, status: 200, error: 'inference_deferred', state: 'deferred', reason: `openrouter_fallback_budget_${fallbackReservation.reason}` }
        }
        let fallbackResult: Awaited<ReturnType<typeof fallback.extract>>
        try { fallbackResult = await fallback.extract(inferenceItems) }
        catch (fallbackError) {
          const fallbackSettled = await settleInferenceReservation(env, { reservationId: fallbackReservation.reservationId, actualUnits: fallbackEstimate, now })
          if (!fallbackSettled) return { ok: false, status: 503, error: 'usage_settlement_failed' }
          if (fallbackError instanceof OpenRouterInferenceError && fallbackError.status === 429) {
            return { ok: false, status: 200, error: 'inference_deferred', state: 'deferred', reason: 'openrouter_free_rate_limit' }
          }
          const fallbackCode = fallbackError instanceof OpenRouterInferenceError
            ? fallbackError.status === null ? 'openrouter_fallback_unavailable' : `openrouter_fallback_http_${fallbackError.status}`
            : 'openrouter_fallback_response_invalid'
          return { ok: false, status: 502, error: fallbackCode }
        }
        if (!await settleInferenceReservation(env, { reservationId: fallbackReservation.reservationId, actualUnits: fallbackResult.usageUnits, now })) {
          return { ok: false, status: 503, error: 'usage_settlement_failed' }
        }
        return {
          ok: true,
          provider: fallback.providerId,
          model: fallbackResult.model ?? fallback.model,
          usageUnits: estimate + fallbackResult.usageUnits,
          results: fallbackResult.results,
          skippedCandidates,
          deferredCandidates,
        }
      }
      const providerError = error instanceof GeminiUrlContextError
        ? error.status === 429 ? quotaDiagnosticCode(error) : `provider_http_${error.status}_${error.providerStatus ?? 'unknown'}`
        : 'provider_response_invalid'
      return { ok: false, status: settled ? 502 : 503, error: settled ? providerError : 'usage_settlement_failed' }
    }
    if (!await settleInferenceReservation(env, { reservationId: reservation.reservationId, actualUnits: result.usageUnits })) {
      return { ok: false, status: 503, error: 'usage_settlement_failed' }
    }
    reservedInferenceId = null
    return { ok: true, provider: provider.providerId, model: env.GEMINI_URL_CONTEXT_MODEL, usageUnits: result.usageUnits, results: result.results, skippedCandidates, deferredCandidates }
  } catch (error) {
    if (reservedInferenceId) await releaseInferenceReservation(env, reservedInferenceId)
    const reason = error instanceof Error ? error.message : ''
    if (reason === 'candidate_url_not_approved') return { ok: false, status: 409, error: reason }
    if (reason === 'candidate_source_policy_unavailable') return { ok: false, status: 409, error: reason }
    if (reason === 'candidate_page_unavailable') return { ok: false, status: 409, error: reason }
    return { ok: false, status: 503, error: 'ai_processing_failed' }
  }
}

async function markCandidatesUnavailable(
  env: GeminiUrlBatchEnv,
  candidates: Array<{ candidateId: string; reason: string }>,
  now: Date,
): Promise<boolean> {
  if (!candidates.length) return true
  if (!env.CATALOGUE_DB) return false
  const at = now.toISOString().replace(/\.\d{3}Z$/, 'Z')
  try {
    const outcomes = await env.CATALOGUE_DB.batch(candidates.map(candidate => env.CATALOGUE_DB!.prepare(`
      UPDATE source_candidate_ai_jobs SET state = 'failed', lease_token = NULL, lease_expires_at = NULL,
        last_error = ?, updated_at = ? WHERE candidate_id = ? AND state = 'processing'
    `).bind(candidate.reason, at, candidate.candidateId)))
    return outcomes.every(outcome => outcome.success)
  } catch { return false }
}
/** Persist only structured extraction output and short source quotes, never fetched page text. */
export async function storeGeminiUrlBatchResults(
  env: GeminiUrlBatchEnv,
  result: Extract<GeminiUrlBatchResult, { ok: true }>,
  now = new Date(),
): Promise<boolean> {
  if (!env.CATALOGUE_DB || !Number.isFinite(now.getTime())) return false
  const at = now.toISOString().replace(/\.\d{3}Z$/, 'Z')
  try {
    const statements = result.results.map(item => env.CATALOGUE_DB!.prepare(`
      INSERT INTO source_candidate_ai_jobs (
        candidate_id, state, provider_id, model_id, result_json, usage_units,
        attempt_count, next_attempt_at, lease_token, lease_expires_at, last_error, created_at, updated_at
      ) VALUES (?, 'ready_for_review', ?, ?, ?, ?, 0, ?, NULL, NULL, NULL, ?, ?)
      ON CONFLICT(candidate_id) DO UPDATE SET
        state = 'ready_for_review', provider_id = excluded.provider_id, model_id = excluded.model_id,
        result_json = excluded.result_json, usage_units = excluded.usage_units,
        lease_token = NULL, lease_expires_at = NULL, last_error = NULL, updated_at = excluded.updated_at
    `).bind(item.candidateId, result.provider, result.model, JSON.stringify(item), result.usageUnits, at, at, at))
    const outcomes = await env.CATALOGUE_DB.batch(statements)
    return outcomes.every(outcome => outcome.success)
  } catch { return false }
}
