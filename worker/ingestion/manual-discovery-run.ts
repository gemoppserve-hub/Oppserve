import { collectConfiguredSource } from './collect-source.js'
import { releaseSourceScan, reserveSourceScan, settleSourceScan, sourceScanBudgetConfigSchema } from './source-scan-budget.js'
import { runScheduledGeminiExtraction, type ScheduledGeminiExtractionEnv } from './scheduled-gemini-extraction.js'
import type { Ai } from '@cloudflare/workers-types'

export interface ManualDiscoveryRunEnv extends ScheduledGeminiExtractionEnv {
  AI?: Ai
  SOURCE_COLLECTION_ENABLED?: string
  SOURCE_SCAN_DAILY_BUDGET?: string
  AI_EXTRACTION_ENABLED?: string
  GEMINI_URL_CONTEXT_ENABLED?: string
  GEMINI_API_KEY?: string
  GEMINI_URL_CONTEXT_MODEL?: string
  OPENROUTER_API_KEY?: string
  GOOGLE_OAUTH_CLIENT_ID?: string
  STAFF_IDENTITY_HMAC_KEY?: string
}

const LEASE_MINUTES = 10

/** Advances one durable run by one bounded source scan or one Gemini batch. */
export async function processManualDiscoveryRun(env: ManualDiscoveryRunEnv, now = new Date()): Promise<void> {
  const db = env.CATALOGUE_DB
  if (!db || !Number.isFinite(now.getTime())) return
  const nowIso = now.toISOString()
  const run = await db.prepare(`
    SELECT run_id, state FROM manual_discovery_runs
    WHERE state IN ('queued', 'collecting', 'extracting')
      AND (lease_until IS NULL OR lease_until <= ?)
    ORDER BY created_at ASC LIMIT 1
  `).bind(nowIso).first<{ run_id: string; state: 'queued' | 'collecting' | 'extracting' }>()
  if (!run) return

  const leaseToken = crypto.randomUUID()
  const leaseUntil = new Date(now.getTime() + LEASE_MINUTES * 60_000).toISOString()
  const claimed = await db.prepare(`
    UPDATE manual_discovery_runs SET lease_token = ?, lease_until = ?,
      state = CASE WHEN state = 'queued' THEN 'collecting' ELSE state END,
      started_at = COALESCE(started_at, ?), updated_at = ?
    WHERE run_id = ? AND state IN ('queued', 'collecting', 'extracting')
      AND (lease_until IS NULL OR lease_until <= ?)
  `).bind(leaseToken, leaseUntil, nowIso, nowIso, run.run_id, nowIso).run()
  if (claimed.meta.changes !== 1) return

  try {
    const current = await db.prepare(`SELECT state FROM manual_discovery_runs WHERE run_id = ? AND lease_token = ? LIMIT 1`)
      .bind(run.run_id, leaseToken).first<{ state: 'collecting' | 'extracting' }>()
    if (!current) return
    if (current.state === 'collecting') await advanceCollection(env, run.run_id, leaseToken, now)
    else await advanceExtraction(env, run.run_id, leaseToken, now)
  } catch {
    await finishRun(env, run.run_id, leaseToken, 'partial', 'run_step_failed', now)
  } finally {
    await db.prepare(`UPDATE manual_discovery_runs SET lease_token = NULL, lease_until = NULL
      WHERE run_id = ? AND lease_token = ? AND state IN ('queued', 'collecting', 'extracting')`)
      .bind(run.run_id, leaseToken).run()
  }
}

async function advanceCollection(env: ManualDiscoveryRunEnv, runId: string, leaseToken: string, now: Date): Promise<void> {
  const db = env.CATALOGUE_DB!
  const nowIso = now.toISOString()
  const staleBefore = new Date(now.getTime() - LEASE_MINUTES * 60_000).toISOString()
  await db.prepare(`UPDATE manual_discovery_run_sources SET state = 'queued', started_at = NULL
    WHERE run_id = ? AND state = 'running' AND started_at <= ?`).bind(runId, staleBefore).run()
  await db.prepare(`
    UPDATE manual_discovery_run_sources
    SET state = 'not_run', failure_code = 'source_not_due', finished_at = ?
    WHERE run_id = ? AND state = 'queued' AND EXISTS (
      SELECT 1 FROM sources s
      JOIN source_collection_policies p ON p.source_id = s.source_id
      WHERE s.source_id = manual_discovery_run_sources.source_id
        AND s.last_checked_at IS NOT NULL
        AND datetime(s.last_checked_at, '+' || p.cadence_minutes || ' minutes') > datetime(?)
    )
  `).bind(nowIso, runId, nowIso).run()
  const next = await db.prepare(`
    SELECT r.source_id FROM manual_discovery_run_sources r
    JOIN sources s ON s.source_id = r.source_id
    WHERE r.run_id = ? AND r.state = 'queued'
    ORDER BY CASE WHEN s.last_checked_at IS NULL THEN 0 ELSE 1 END,
      s.trust_rating DESC, s.last_checked_at ASC, r.source_id ASC LIMIT 1
  `).bind(runId).first<{ source_id: string }>()

  if (!next) {
    await db.prepare(`UPDATE manual_discovery_runs SET state = 'extracting', updated_at = ? WHERE run_id = ? AND lease_token = ?`)
      .bind(nowIso, runId, leaseToken).run()
    return
  }
  const control = await db.prepare(`SELECT enabled FROM operational_feature_controls WHERE feature_key = 'source_collection' LIMIT 1`)
    .first<{ enabled: number }>()
  if (env.SOURCE_COLLECTION_ENABLED !== 'enabled' || control?.enabled !== 1) {
    await db.prepare(`UPDATE manual_discovery_run_sources SET state = 'budget_skipped', failure_code = 'collection_paused', finished_at = ? WHERE run_id = ? AND state = 'queued'`)
      .bind(nowIso, runId).run()
    await db.prepare(`UPDATE manual_discovery_runs SET state = 'extracting', last_error = 'collection_paused', updated_at = ? WHERE run_id = ? AND lease_token = ?`)
      .bind(nowIso, runId, leaseToken).run()
    return
  }

  const started = await db.prepare(`UPDATE manual_discovery_run_sources SET state = 'running', started_at = ? WHERE run_id = ? AND source_id = ? AND state = 'queued'`)
    .bind(nowIso, runId, next.source_id).run()
  if (started.meta.changes !== 1) return

  const rawBudget = env.SOURCE_SCAN_DAILY_BUDGET === undefined ? 12 : Number(env.SOURCE_SCAN_DAILY_BUDGET)
  const config = sourceScanBudgetConfigSchema.safeParse({ dailyBudgetScans: rawBudget })
  if (!config.success) {
    await finishRun(env, runId, leaseToken, 'partial', 'scan_budget_configuration_invalid', now)
    return
  }
  const reservation = await reserveSourceScan(env, { config: config.data, now })
  if (!reservation.ok) {
    if (reservation.reason === 'budget_protect') {
      await db.prepare(`UPDATE manual_discovery_run_sources SET state = 'budget_skipped', failure_code = 'daily_scan_limit', finished_at = ? WHERE run_id = ? AND state = 'queued'`)
        .bind(nowIso, runId).run()
      await db.prepare(`UPDATE manual_discovery_run_sources SET state = 'budget_skipped', failure_code = 'daily_scan_limit', finished_at = ? WHERE run_id = ? AND source_id = ? AND state = 'running'`)
        .bind(nowIso, runId, next.source_id).run()
      await db.prepare(`UPDATE manual_discovery_runs SET state = 'extracting', last_error = 'daily_scan_limit', updated_at = ? WHERE run_id = ? AND lease_token = ?`)
        .bind(nowIso, runId, leaseToken).run()
      return
    }
    await db.prepare(`UPDATE manual_discovery_run_sources SET state = 'failed', failure_code = 'scan_budget_unavailable', finished_at = ? WHERE run_id = ? AND source_id = ?`)
      .bind(nowIso, runId, next.source_id).run()
    await finishRun(env, runId, leaseToken, 'partial', 'scan_budget_unavailable', now)
    return
  }

  let result: Awaited<ReturnType<typeof collectConfiguredSource>>
  try { result = await collectConfiguredSource(env, next.source_id) }
  catch { result = { ok: false, reason: 'collection_failed' } }
  if (!result.ok && result.reason === 'source_not_due') {
    await releaseSourceScan(env, reservation.reservationId)
    await db.prepare(`UPDATE manual_discovery_run_sources
      SET state = 'not_run', failure_code = 'source_not_due', finished_at = ?
      WHERE run_id = ? AND source_id = ? AND state = 'running'`)
      .bind(new Date().toISOString(), runId, next.source_id).run()
    return
  }
  if (!result.ok && result.reason === 'run_in_progress') {
    await releaseSourceScan(env, reservation.reservationId)
    await db.prepare(`UPDATE manual_discovery_run_sources SET state = 'queued', started_at = NULL
      WHERE run_id = ? AND source_id = ? AND state = 'running'`).bind(runId, next.source_id).run()
    return
  }
  const settled = await settleSourceScan(env, reservation.reservationId)
  const completedAt = new Date().toISOString()
  const status = result.ok ? 'succeeded' : result.reason.includes('robots') || result.reason.includes('policy') || result.reason.includes('url_rejected') ? 'blocked' : 'failed'
  await db.prepare(`
    UPDATE manual_discovery_run_sources SET state = ?, fetch_run_id = ?, candidates_added = ?, items_skipped = ?,
      failure_code = ?, finished_at = ? WHERE run_id = ? AND source_id = ? AND state = 'running'
  `).bind(status, result.ok ? result.runId : result.runId ?? null, result.ok ? result.added : 0,
    result.ok ? result.skipped : 0, result.ok ? (settled ? null : 'scan_settlement_failed') : result.reason, completedAt, runId, next.source_id).run()
  if (!settled) {
    await finishRun(env, runId, leaseToken, 'partial', 'scan_settlement_failed', new Date(completedAt))
    return
  }
  await db.prepare(`UPDATE manual_discovery_runs SET updated_at = ? WHERE run_id = ? AND lease_token = ?`)
    .bind(completedAt, runId, leaseToken).run()
}

async function advanceExtraction(env: ManualDiscoveryRunEnv, runId: string, leaseToken: string, now: Date): Promise<void> {
  const db = env.CATALOGUE_DB!
  const control = await db.prepare(`SELECT enabled FROM operational_feature_controls WHERE feature_key = 'ai_extraction' LIMIT 1`)
    .first<{ enabled: number }>()
  if (env.AI_EXTRACTION_ENABLED !== 'enabled' || env.GEMINI_URL_CONTEXT_ENABLED !== 'enabled' ||
    !env.GEMINI_API_KEY || !env.GEMINI_URL_CONTEXT_MODEL || control?.enabled !== 1) {
    await finishRun(env, runId, leaseToken, 'partial', 'ai_extraction_unavailable', now)
    return
  }

  const result = await runScheduledGeminiExtraction(env, now)
  if (result.state === 'completed') {
    await db.prepare(`UPDATE manual_discovery_runs SET ai_batches = ai_batches + 1, ai_candidates = ai_candidates + ?,
      ai_auto_published = ai_auto_published + ?, ai_staff_review = ai_staff_review + ?, ai_suppressed = ai_suppressed + ?, updated_at = ?
      WHERE run_id = ? AND lease_token = ?`)
      .bind(result.candidates, result.autoPublished ?? 0, result.staffReview ?? 0, result.suppressed ?? 0, now.toISOString(), runId, leaseToken).run()
    return
  }
  if (result.state === 'idle') {
    const pending = await db.prepare(`
      SELECT COUNT(*) AS total FROM source_candidate_ai_jobs j
      WHERE (j.state = 'queued' AND j.next_attempt_at <= ?) OR (j.state = 'processing' AND j.lease_expires_at > ?)
        OR (j.state = 'ready_for_review' AND j.result_json IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM source_candidate_ai_triage t WHERE t.candidate_id = j.candidate_id))
    `).bind(now.toISOString(), now.toISOString()).first<{ total: number }>()
    if ((pending?.total ?? 0) > 0) return
    const incompleteSources = await db.prepare(`SELECT COUNT(*) AS total FROM manual_discovery_run_sources
      WHERE run_id = ? AND state NOT IN ('succeeded', 'not_run')`)
      .bind(runId).first<{ total: number }>()
    await finishRun(env, runId, leaseToken, (incompleteSources?.total ?? 0) > 0 ? 'partial' : 'completed',
      (incompleteSources?.total ?? 0) > 0 ? 'some_source_checks_incomplete' : null, now)
    return
  }
  const reason = result.state === 'disabled' ? 'ai_extraction_unavailable'
    : result.state === 'unavailable' ? 'ai_service_unavailable'
      : result.state === 'deferred' || result.state === 'failed' || result.state === 'retry_scheduled' ? result.reason
        : 'ai_extraction_unavailable'
  await finishRun(env, runId, leaseToken, 'partial', reason, now)
}

async function finishRun(env: ManualDiscoveryRunEnv, runId: string, leaseToken: string, state: 'completed' | 'partial' | 'failed', reason: string | null, now: Date): Promise<void> {
  if (!env.CATALOGUE_DB) return
  const nowIso = now.toISOString()
  const finished = await env.CATALOGUE_DB.prepare(`UPDATE manual_discovery_runs SET state = ?, last_error = ?, lease_token = NULL, lease_until = NULL,
    updated_at = ?, finished_at = ? WHERE run_id = ? AND lease_token = ?`)
    .bind(state, reason?.slice(0, 120) ?? null, nowIso, nowIso, runId, leaseToken).run()
  if (finished.meta.changes !== 1) return
  await env.CATALOGUE_DB.batch([
    env.CATALOGUE_DB.prepare(`UPDATE manual_discovery_run_sources SET state = 'failed', failure_code = ?, finished_at = ?
      WHERE run_id = ? AND state = 'running'`).bind(reason ?? 'run_stopped', nowIso, runId),
    env.CATALOGUE_DB.prepare(`UPDATE manual_discovery_run_sources SET state = 'not_run', failure_code = ?, finished_at = ?
      WHERE run_id = ? AND state = 'queued'`).bind(reason ?? 'run_stopped', nowIso, runId),
  ])
}
