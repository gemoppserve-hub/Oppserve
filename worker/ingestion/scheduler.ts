import type { SourceCollectionEnv } from './collect-source.js'
import type { GeminiUrlBatchEnv } from './gemini-url-batch-service.js'
import { collectConfiguredSource, type SourceCollectionResult } from './collect-source.js'

export interface SourceSchedulerEnv extends SourceCollectionEnv, GeminiUrlBatchEnv {
  /** Must be explicitly set to "enabled" after source and retention gates are cleared. */
  SOURCE_COLLECTION_ENABLED?: string
}

export type SourceSweepResult =
  | { state: 'disabled' }
  | { state: 'completed'; selected: number; succeeded: number; failed: number }
  | { state: 'unavailable' }

/** Selects the next due trusted source. The durable source timestamps form the queue. */
export async function listDueTrustedFeedSourceIds(
  env: SourceSchedulerEnv,
  now = new Date(),
  limit = 1,
): Promise<string[] | null> {
  if (!env.CATALOGUE_DB) return null
  if (!Number.isFinite(now.getTime()) || !Number.isInteger(limit) || limit < 1) return []
  const nowIso = now.toISOString()
  try {
    const result = await env.CATALOGUE_DB.prepare(`
      SELECT s.source_id
      FROM sources s
      JOIN source_collection_policies p ON p.source_id = s.source_id
      WHERE s.enabled = 1 AND s.trust_state = 'trusted'
        AND p.enabled = 1 AND p.fetch_kind IN ('rss', 'api', 'html')
        AND (s.last_checked_at IS NULL OR
          datetime(s.last_checked_at, '+' || p.cadence_minutes || ' minutes') <= datetime(?))
        AND NOT EXISTS (
          SELECT 1 FROM source_fetch_runs r
          WHERE r.source_id = s.source_id AND r.state = 'running'
            AND datetime(r.started_at) > datetime(?, '-30 minutes')
        )
      ORDER BY CASE WHEN s.last_checked_at IS NULL THEN 0 ELSE 1 END,
        s.last_checked_at ASC, s.source_id ASC
      LIMIT ?
    `).bind(nowIso, nowIso, limit).all<{ source_id: string }>()
    return (result.results ?? []).map(row => row.source_id)
  } catch {
    return null
  }
}

/** Checks one due source per minute tick; overdue work stays due until it is checked. */
export async function runScheduledSourceSweep(
  env: SourceSchedulerEnv,
  now = new Date(),
  collect: typeof collectConfiguredSource = collectConfiguredSource,
): Promise<SourceSweepResult> {
  if (env.SOURCE_COLLECTION_ENABLED !== 'enabled') return { state: 'disabled' }
  if (!env.CATALOGUE_DB) return { state: 'unavailable' }
  try {
    const control = await env.CATALOGUE_DB.prepare(`
      SELECT enabled FROM operational_feature_controls WHERE feature_key = 'source_collection' LIMIT 1
    `).first<{ enabled: number }>()
    if (control?.enabled !== 1) return { state: 'disabled' }
  } catch {
    return { state: 'unavailable' }
  }
  const sourceIds = await listDueTrustedFeedSourceIds(env, now)
  if (sourceIds === null) return { state: 'unavailable' }
  let succeeded = 0
  let failed = 0
  for (const sourceId of sourceIds) {
    try {
      const result: SourceCollectionResult = await collect(env, sourceId)
      if (result.ok) succeeded += 1
      else failed += 1
    } catch {
      failed += 1
    }
  }
  return { state: 'completed', selected: sourceIds.length, succeeded, failed }
}
