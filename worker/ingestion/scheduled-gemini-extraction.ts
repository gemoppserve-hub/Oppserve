import { runGeminiUrlBatch, storeGeminiUrlBatchResults, type GeminiUrlBatchEnv } from './gemini-url-batch-service.js'
import { checkSourceUrl } from '../../src/domain/source.js'
import { loadTrustedSourcePolicy } from './source-policy-store.js'
import { triageGeminiResults } from './gemini-triage-service.js'
import type { UrlInferenceResult } from './batch-url-inference.js'

export interface ScheduledGeminiExtractionEnv extends GeminiUrlBatchEnv { GEMINI_TRIAGE_MODEL?: string }

export type ScheduledGeminiExtractionResult =
  | { state: 'disabled' | 'unavailable' | 'idle' }
  | { state: 'completed'; candidates: number; usageUnits: number; autoPublished?: number; staffReview?: number; suppressed?: number }
  | { state: 'deferred'; candidates: number; reason: string }
  | { state: 'retry_scheduled' | 'failed'; candidates: number; reason: string }

const MAX_QUEUED_PER_SWEEP = 50
const MAX_ACTIVE_QUEUE = 100
// Seven candidates leave room for the separate triage inference while keeping two full daily batches below the app ceiling.
const MAX_ITEMS_PER_BATCH = 7
const MAX_ATTEMPTS = 3
const LEASE_MINUTES = 5

/** Queues a small backlog and processes one compound request. Every step stays opt-in and budgeted. */
export async function runScheduledGeminiExtraction(
  env: ScheduledGeminiExtractionEnv,
  now = new Date(),
): Promise<ScheduledGeminiExtractionResult> {
  if (env.AI_EXTRACTION_ENABLED !== 'enabled' || env.GEMINI_URL_CONTEXT_ENABLED !== 'enabled' ||
    !env.GEMINI_API_KEY || !env.GEMINI_URL_CONTEXT_MODEL) return { state: 'disabled' }
  if (!env.CATALOGUE_DB || !Number.isFinite(now.getTime())) return { state: 'unavailable' }
  const nowIso = now.toISOString().replace(/\.\d{3}Z$/, 'Z')
  const nextDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 15)).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const leaseToken = crypto.randomUUID()
  const leaseUntil = new Date(now.getTime() + LEASE_MINUTES * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')

  try {
    const control = await env.CATALOGUE_DB.prepare(`SELECT enabled FROM operational_feature_controls WHERE feature_key = 'ai_extraction' LIMIT 1`).first<{ enabled: number }>()
    if (control?.enabled !== 1) return { state: 'disabled' }

    // Editorial decisions make queued work ineligible. Retire it before the active-queue
    // cap is calculated so dismissed items neither run again nor block new candidates.
    await env.CATALOGUE_DB.prepare(`
      UPDATE source_candidate_ai_jobs
      SET state = 'failed', lease_token = NULL, lease_expires_at = NULL,
          last_error = 'candidate_not_reviewable', updated_at = ?
      WHERE state = 'queued'
        AND candidate_id IN (
          SELECT candidate_id FROM source_candidates WHERE review_state != 'needs_review'
        )
    `).bind(nowIso).run()

    const triageSource = await env.CATALOGUE_DB.prepare(`
      SELECT c.source_id
      FROM source_candidate_ai_jobs j
      JOIN source_candidates c ON c.candidate_id = j.candidate_id
      JOIN sources s ON s.source_id = c.source_id
      WHERE j.state = 'ready_for_review' AND j.result_json IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM source_candidate_ai_triage t WHERE t.candidate_id = j.candidate_id)
      GROUP BY c.source_id, s.trust_rating
      ORDER BY s.trust_rating DESC, MAX(COALESCE(c.published_at, c.observed_at)) DESC, c.source_id
      LIMIT 1
    `).first<{ source_id: string }>()
    const pendingTriage = triageSource
      ? await env.CATALOGUE_DB.prepare(`
          SELECT j.result_json FROM source_candidate_ai_jobs j
          JOIN source_candidates c ON c.candidate_id = j.candidate_id
          WHERE j.state = 'ready_for_review' AND j.result_json IS NOT NULL
            AND c.source_id = ?
            AND NOT EXISTS (SELECT 1 FROM source_candidate_ai_triage t WHERE t.candidate_id = j.candidate_id)
          ORDER BY j.updated_at, j.candidate_id LIMIT ?
        `).bind(triageSource.source_id, MAX_ITEMS_PER_BATCH).all<{ result_json: string }>()
      : { results: [] as Array<{ result_json: string }> }
    const pendingResults = (pendingTriage.results ?? []).flatMap(row => {
      try {
        const parsed = JSON.parse(row.result_json) as UrlInferenceResult
        return parsed && typeof parsed.candidateId === 'string' && parsed.suggestion && parsed.dates ? [parsed] : []
      } catch { return [] }
    })
    if (pendingResults.length) {
      const triage = await triageGeminiResults(env, pendingResults, now)
      if (triage.state === 'completed') return {
        state: 'completed', candidates: pendingResults.length, usageUnits: triage.usageUnits,
        autoPublished: triage.autoPublished, staffReview: triage.staffReview, suppressed: triage.suppressed,
      }
      return { state: 'deferred', candidates: pendingResults.length, reason: `triage_${triage.reason}` }
    }

    const enqueued = await env.CATALOGUE_DB.prepare(`
      INSERT OR IGNORE INTO source_candidate_ai_jobs (candidate_id, state, attempt_count, next_attempt_at, created_at, updated_at)
      SELECT candidate_id, 'queued', 0, ?, ?, ? FROM (
        SELECT c.candidate_id
        FROM source_candidates c JOIN sources s ON s.source_id = c.source_id
        JOIN source_collection_policies p ON p.source_id = s.source_id
        WHERE c.review_state = 'needs_review' AND c.item_url IS NOT NULL
          AND s.enabled = 1 AND s.trust_state = 'trusted' AND p.enabled = 1 AND p.fetch_kind != 'manual'
          AND EXISTS (
            SELECT 1 FROM source_allowed_hosts h WHERE h.source_id = s.source_id
              AND h.hostname = lower(substr(c.item_url, 9, instr(substr(c.item_url, 9) || '/', '/') - 1))
          )
          AND NOT EXISTS (SELECT 1 FROM source_candidate_ai_jobs j WHERE j.candidate_id = c.candidate_id)
        ORDER BY s.trust_rating DESC, c.published_at DESC, c.observed_at DESC
        LIMIT MIN(?, MAX(0, ? - (
          SELECT COUNT(*) FROM source_candidate_ai_jobs j
          JOIN source_candidates c ON c.candidate_id = j.candidate_id
          JOIN sources s ON s.source_id = c.source_id
          JOIN source_collection_policies p ON p.source_id = s.source_id
          WHERE j.state IN ('queued', 'processing') AND c.review_state = 'needs_review'
            AND s.enabled = 1 AND s.trust_state = 'trusted' AND p.enabled = 1 AND p.fetch_kind != 'manual'
        )))
      )
    `).bind(nowIso, nowIso, nowIso, MAX_QUEUED_PER_SWEEP, MAX_ACTIVE_QUEUE).run()
    if (!enqueued.success) return { state: 'unavailable' }

    await env.CATALOGUE_DB.prepare(`
      UPDATE source_candidate_ai_jobs
      SET state = CASE WHEN attempt_count >= ? THEN 'failed' ELSE 'queued' END,
          lease_token = NULL, lease_expires_at = NULL,
          last_error = CASE WHEN attempt_count >= ? THEN 'worker_lease_expired' ELSE last_error END,
          updated_at = ?
      WHERE state = 'processing' AND lease_expires_at <= ?
    `).bind(MAX_ATTEMPTS, MAX_ATTEMPTS, nowIso, nowIso).run()

    // Older queued feed items remain eligible: Gemini judges opportunity freshness
    // from the linked source page against the current evaluation date.
    await env.CATALOGUE_DB.prepare(`
      UPDATE source_candidate_ai_jobs
      SET state = 'queued', attempt_count = 0, next_attempt_at = ?, lease_token = NULL,
          lease_expires_at = NULL, last_error = NULL, updated_at = ?
      WHERE state = 'failed' AND last_error = 'stale_candidate'
        AND candidate_id IN (SELECT candidate_id FROM source_candidates WHERE review_state = 'needs_review')
    `).bind(nowIso, nowIso).run()

    const queuedSource = await env.CATALOGUE_DB.prepare(`
      SELECT c.source_id
      FROM source_candidate_ai_jobs j
      JOIN source_candidates c ON c.candidate_id = j.candidate_id
      JOIN sources s ON s.source_id = c.source_id
      JOIN source_collection_policies p ON p.source_id = s.source_id
      WHERE j.state = 'queued' AND j.next_attempt_at <= ?
        AND c.review_state = 'needs_review' AND s.enabled = 1 AND s.trust_state = 'trusted'
        AND p.enabled = 1 AND p.fetch_kind != 'manual'
      GROUP BY c.source_id, s.trust_rating
      ORDER BY s.trust_rating DESC, MAX(COALESCE(c.published_at, c.observed_at)) DESC, c.source_id
      LIMIT 1
    `).bind(nowIso).first<{ source_id: string }>()
    if (!queuedSource) return { state: 'idle' }

    const claimed = await env.CATALOGUE_DB.prepare(`
      UPDATE source_candidate_ai_jobs
      SET state = 'processing', lease_token = ?, lease_expires_at = ?,
          attempt_count = attempt_count + 1, updated_at = ?
      WHERE candidate_id IN (
        SELECT j.candidate_id FROM source_candidate_ai_jobs j
        JOIN source_candidates c ON c.candidate_id = j.candidate_id
        JOIN sources s ON s.source_id = c.source_id
        JOIN source_collection_policies p ON p.source_id = s.source_id
        WHERE j.state = 'queued' AND j.next_attempt_at <= ?
          AND c.review_state = 'needs_review' AND s.enabled = 1 AND s.trust_state = 'trusted'
          AND p.enabled = 1 AND p.fetch_kind != 'manual'
          AND c.source_id = ?
        ORDER BY s.trust_rating DESC, c.published_at DESC, c.observed_at DESC
        LIMIT ?
      ) AND state = 'queued'
    `).bind(leaseToken, leaseUntil, nowIso, nowIso, queuedSource.source_id, MAX_ITEMS_PER_BATCH).run()
    if (!claimed.success) return { state: 'unavailable' }
    if (claimed.meta.changes < 1) return { state: 'idle' }

    const selected = await env.CATALOGUE_DB.prepare(`
      SELECT j.candidate_id, c.source_id, c.item_url FROM source_candidate_ai_jobs j
      JOIN source_candidates c ON c.candidate_id = j.candidate_id
      WHERE j.state = 'processing' AND j.lease_token = ?
      ORDER BY c.published_at DESC, c.observed_at DESC, j.candidate_id
    `).bind(leaseToken).all<{ candidate_id: string; source_id: string; item_url: string | null }>()
    const rows = selected.results ?? []
    if (!rows.length) return { state: 'idle' }
    const eligible: string[] = []
    const ineligible: string[] = []
    for (const row of rows) {
      const policy = await loadTrustedSourcePolicy(env, row.source_id)
      let allowed = false
      if (policy.ok && row.item_url) {
        try { allowed = checkSourceUrl(policy.policy, row.item_url).allowed }
        catch { allowed = false }
      }
      ;(allowed ? eligible : ineligible).push(row.candidate_id)
    }
    if (ineligible.length) {
      await env.CATALOGUE_DB.prepare(`
        UPDATE source_candidate_ai_jobs SET state = 'failed', lease_token = NULL, lease_expires_at = NULL,
          last_error = 'item_url_outside_reviewed_paths', updated_at = ? WHERE candidate_id IN (${ineligible.map(() => '?').join(',')}) AND lease_token = ?
      `).bind(nowIso, ...ineligible, leaseToken).run()
    }
    if (!eligible.length) return { state: 'failed', candidates: ineligible.length, reason: 'item_url_outside_reviewed_paths' }

    const result = await runGeminiUrlBatch(env, eligible, fetch, now)
    if (result.ok) {
      const deferredIds = result.deferredCandidates ?? []
      if (deferredIds.length) {
        const released = await env.CATALOGUE_DB.prepare(`
          UPDATE source_candidate_ai_jobs SET state = 'queued', next_attempt_at = ?,
            lease_token = NULL, lease_expires_at = NULL,
            attempt_count = MAX(0, attempt_count - 1), last_error = 'budget_batch_split', updated_at = ?
          WHERE candidate_id IN (${deferredIds.map(() => '?').join(',')}) AND lease_token = ?
        `).bind(nowIso, nowIso, ...deferredIds, leaseToken).run()
        if (!released.success || released.meta.changes < deferredIds.length) {
          await reschedule(env, eligible, nowIso, leaseToken, 'candidate_reschedule_failed', MAX_ATTEMPTS)
          return { state: 'retry_scheduled', candidates: eligible.length, reason: 'candidate_reschedule_failed' }
        }
      }
      if (result.results.length === 0) {
        return { state: 'completed', candidates: 0, usageUnits: 0 }
      }
      if (!await storeGeminiUrlBatchResults(env, result, now)) {
        await reschedule(env, eligible, nowIso, leaseToken, 'result_persistence_failed', MAX_ATTEMPTS)
        return { state: 'retry_scheduled', candidates: eligible.length, reason: 'result_persistence_failed' }
      }
      const triage = await triageGeminiResults(env, result.results, now)
      if (triage.state === 'completed') {
        return {
          state: 'completed', candidates: result.results.length, usageUnits: result.usageUnits + triage.usageUnits,
          autoPublished: triage.autoPublished, staffReview: triage.staffReview, suppressed: triage.suppressed,
        }
      }
      return { state: 'deferred', candidates: result.results.length, reason: `triage_${triage.reason}` }
    }
    if (result.state === 'deferred') {
      await env.CATALOGUE_DB.prepare(`
        UPDATE source_candidate_ai_jobs SET state = 'queued', next_attempt_at = ?, lease_token = NULL,
          lease_expires_at = NULL, attempt_count = MAX(0, attempt_count - 1), last_error = ?, updated_at = ?
        WHERE lease_token = ?
      `).bind(nextDay, result.reason ?? 'budget_cooldown', nowIso, leaseToken).run()
      return { state: 'deferred', candidates: eligible.length, reason: result.reason ?? 'budget_cooldown' }
    }
    await reschedule(env, eligible, nowIso, leaseToken, result.error, MAX_ATTEMPTS)
    const failed = await env.CATALOGUE_DB.prepare(`
      SELECT EXISTS(SELECT 1 FROM source_candidate_ai_jobs WHERE candidate_id IN (${eligible.map(() => '?').join(',')}) AND state = 'failed') AS any_failed
    `).bind(...eligible).first<{ any_failed: number }>()
    return { state: failed?.any_failed === 1 ? 'failed' : 'retry_scheduled', candidates: eligible.length, reason: result.error }
  } catch {
    return { state: 'unavailable' }
  }
}

async function reschedule(
  env: ScheduledGeminiExtractionEnv,
  candidateIds: string[],
  nowIso: string,
  leaseToken: string,
  error: string,
  maxAttempts: number,
): Promise<void> {
  if (!env.CATALOGUE_DB || !candidateIds.length) return
  const nextAttempt = new Date(Date.parse(nowIso) + 6 * 60 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  await env.CATALOGUE_DB.prepare(`
    UPDATE source_candidate_ai_jobs
    SET state = CASE WHEN attempt_count >= ? THEN 'failed' ELSE 'queued' END,
        next_attempt_at = ?, lease_token = NULL, lease_expires_at = NULL,
        last_error = ?, updated_at = ?
    WHERE lease_token = ?
  `).bind(maxAttempts, nextAttempt, error.slice(0, 80), nowIso, leaseToken).run()
}
