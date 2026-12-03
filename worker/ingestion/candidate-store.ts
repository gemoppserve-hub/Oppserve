import { fingerprintSourceCandidate, sourceCandidateSchema, type SourceCandidate } from '../../src/domain/candidate.js'
import { checkSourceUrl, sourceCollectionPolicySchema, type SourceCollectionPolicy } from '../../src/domain/source.js'

export interface SourceCandidateStoreEnv {
  CATALOGUE_DB?: D1Database
}

export type SourceRunFailure =
  | 'policy_disabled' | 'source_not_collectable' | 'url_rejected' | 'redirect_limit'
  | 'redirect_location_missing' | 'http_error' | 'response_too_large' | 'body_read_failed'
  | 'content_type_rejected' | 'robots_unavailable' | 'robots_redirect_rejected'
  | 'robots_disallowed' | 'robots_invalid' | 'robots_body_read_failed'
  | 'invalid_source_url' | 'feed_too_large' | 'doctype_forbidden' | 'invalid_xml'
  | 'wrong_feed_format' | 'unsupported_fetch_kind' | 'database_error' | 'stale_run'

export type StartSourceRunResult =
  | { ok: true; runId: string }
  | { ok: false; reason: 'database_unavailable' | 'source_not_collectable' | 'source_not_due' | 'run_in_progress' | 'database_error' }

export type PersistCandidatesResult =
  | { ok: true; added: number; ignored: number }
  | { ok: false; reason: 'database_unavailable' | 'invalid_candidates' | 'run_not_active' | 'database_error' }

export type FinishSourceRunResult =
  | { ok: true }
  | { ok: false; reason: 'database_unavailable' | 'run_not_active' | 'invalid_summary' | 'database_error' }

export async function startSourceFetchRun(
  env: SourceCandidateStoreEnv,
  sourceId: string,
  startedAt: string,
  allowEarlyRun = false,
): Promise<StartSourceRunResult> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  const runId = crypto.randomUUID()
  try {
    const db = env.CATALOGUE_DB
    const results = await db.batch([
      db.prepare(`
        UPDATE source_fetch_runs
        SET state = 'failed', finished_at = ?, failure_code = 'stale_run'
        WHERE source_id = ? AND state = 'running'
          AND datetime(started_at) <= datetime(?, '-30 minutes')
      `).bind(startedAt, sourceId, startedAt),
      db.prepare(`
        INSERT INTO source_fetch_runs (run_id, source_id, started_at, state)
        SELECT ?, s.source_id, ?, 'running'
        FROM sources s
        JOIN source_collection_policies p ON p.source_id = s.source_id
        WHERE s.source_id = ? AND s.enabled = 1 AND s.trust_state = 'trusted'
          AND p.enabled = 1 AND p.fetch_kind != 'manual'
          AND (? = 1 OR s.last_checked_at IS NULL OR datetime(s.last_checked_at, '+' || p.cadence_minutes || ' minutes') <= datetime(?))
          AND NOT EXISTS (
            SELECT 1 FROM source_fetch_runs r WHERE r.source_id = s.source_id AND r.state = 'running'
          )
      `).bind(runId, startedAt, sourceId, Number(allowEarlyRun), startedAt),
    ])
    if (results[1].meta.changes !== 1) {
      const state = await db.prepare(`
        SELECT s.enabled AS source_enabled, s.trust_state, s.last_checked_at,
          p.enabled AS policy_enabled, p.fetch_kind, p.cadence_minutes,
          EXISTS (SELECT 1 FROM source_fetch_runs r WHERE r.source_id = s.source_id AND r.state = 'running') AS run_active
        FROM sources s
        JOIN source_collection_policies p ON p.source_id = s.source_id
        WHERE s.source_id = ?
        LIMIT 1
      `).bind(sourceId).first<{
        source_enabled: number
        trust_state: string
        last_checked_at: string | null
        policy_enabled: number
        fetch_kind: string
        cadence_minutes: number
        run_active: number
      }>()
      if (!state || state.source_enabled !== 1 || state.trust_state !== 'trusted' || state.policy_enabled !== 1 || state.fetch_kind === 'manual') {
        return { ok: false, reason: 'source_not_collectable' }
      }
      if (state.run_active === 1) return { ok: false, reason: 'run_in_progress' }
      if (!allowEarlyRun && state.last_checked_at && Date.parse(state.last_checked_at) + state.cadence_minutes * 60_000 > Date.parse(startedAt)) {
        return { ok: false, reason: 'source_not_due' }
      }
      return { ok: false, reason: 'database_error' }
    }
    return { ok: true, runId }
  } catch {
    return { ok: false, reason: 'database_error' }
  }
}

export async function persistSourceCandidates(
  env: SourceCandidateStoreEnv,
  runId: string,
  policyInput: SourceCollectionPolicy,
  candidateInputs: unknown[],
  createdAt: string,
): Promise<PersistCandidatesResult> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  const parsedPolicy = sourceCollectionPolicySchema.safeParse(policyInput)
  if (!parsedPolicy.success || candidateInputs.length > 50) return { ok: false, reason: 'invalid_candidates' }
  const policy = parsedPolicy.data
  const candidates: SourceCandidate[] = []
  for (const input of candidateInputs) {
    const candidate = sourceCandidateSchema.safeParse(input)
    if (!candidate.success || candidate.data.sourceId !== policy.sourceId || !checkSourceUrl(policy, candidate.data.sourcePageUrl).allowed) {
      return { ok: false, reason: 'invalid_candidates' }
    }
    const parserMatchesPolicy = policy.fetchKind === 'rss'
      ? candidate.data.parserKind === 'rss' || candidate.data.parserKind === 'atom'
      : policy.fetchKind === 'html'
        ? candidate.data.parserKind === 'html'
        : policy.fetchKind === 'api' && candidate.data.parserKind === 'json_api'
    if (!parserMatchesPolicy) return { ok: false, reason: 'invalid_candidates' }
    let expectedFingerprint: string
    try {
      expectedFingerprint = await fingerprintSourceCandidate({
        sourceId: candidate.data.sourceId,
        itemUrl: candidate.data.itemUrl,
        externalIdentifier: candidate.data.externalIdentifier,
        title: candidate.data.title,
      })
    } catch { return { ok: false, reason: 'invalid_candidates' } }
    if (candidate.data.fingerprint !== expectedFingerprint) return { ok: false, reason: 'invalid_candidates' }
    candidates.push(candidate.data)
  }

  try {
    const db = env.CATALOGUE_DB
    const activeRun = await db.prepare(`
      SELECT r.run_id
      FROM source_fetch_runs r
      JOIN sources s ON s.source_id = r.source_id
      JOIN source_collection_policies p ON p.source_id = s.source_id
      WHERE r.run_id = ? AND r.source_id = ? AND r.state = 'running'
        AND s.enabled = 1 AND s.trust_state = 'trusted' AND p.enabled = 1
      LIMIT 1
    `).bind(runId, policy.sourceId).first<{ run_id: string }>()
    if (!activeRun) return { ok: false, reason: 'run_not_active' }
    if (candidates.length === 0) return { ok: true, added: 0, ignored: 0 }

    const statements = candidates.flatMap(candidate => [db.prepare(`
      INSERT OR IGNORE INTO source_candidates (
        candidate_id, fingerprint, source_id, run_id, source_page_url, item_url,
        external_identifier, title, summary, excerpt, parser_kind, published_at, observed_at, created_at
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM source_fetch_runs r
        JOIN sources s ON s.source_id = r.source_id
        JOIN source_collection_policies p ON p.source_id = s.source_id
        WHERE r.run_id = ? AND r.source_id = ? AND r.state = 'running'
          AND s.enabled = 1 AND s.trust_state = 'trusted' AND p.enabled = 1
      )
    `).bind(
      `candidate-${candidate.fingerprint}`,
      candidate.fingerprint,
      candidate.sourceId,
      runId,
      candidate.sourcePageUrl,
      candidate.itemUrl,
      candidate.externalIdentifier,
      candidate.title,
      candidate.summary,
      candidate.excerpt,
      candidate.parserKind,
      candidate.publishedAt ?? null,
      candidate.observedAt,
      createdAt,
      runId,
      policy.sourceId,
    ), db.prepare(`
      UPDATE source_candidates SET published_at = ?
      WHERE fingerprint = ? AND published_at IS NULL AND ? IS NOT NULL
        AND EXISTS (SELECT 1 FROM source_fetch_runs WHERE run_id = ? AND source_id = ? AND state = 'running')
    `).bind(candidate.publishedAt ?? null, candidate.fingerprint, candidate.publishedAt ?? null, runId, policy.sourceId)])
    const results = await db.batch(statements)
    const added = results.reduce((total, result, index) => total + (index % 2 === 0 ? result.meta.changes : 0), 0)
    return { ok: true, added, ignored: candidates.length - added }
  } catch {
    return { ok: false, reason: 'database_error' }
  }
}

export async function finishSourceFetchRun(
  env: SourceCandidateStoreEnv,
  input: {
    runId: string
    sourceId: string
    finishedAt: string
    state: 'succeeded' | 'blocked' | 'failed'
    itemsSeen: number
    candidatesAdded: number
    itemsSkipped: number
    responseStatus?: number | null
    failureCode?: SourceRunFailure | null
  },
): Promise<FinishSourceRunResult> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  const { itemsSeen, candidatesAdded, itemsSkipped, responseStatus = null, failureCode = null } = input
  if (!Number.isInteger(itemsSeen) || itemsSeen < 0 || itemsSeen > 500 ||
    !Number.isInteger(candidatesAdded) || candidatesAdded < 0 || candidatesAdded > 50 ||
    !Number.isInteger(itemsSkipped) || itemsSkipped < 0 || itemsSkipped > 500 ||
    (responseStatus !== null && (!Number.isInteger(responseStatus) || responseStatus < 100 || responseStatus > 599)) ||
    (input.state !== 'succeeded' && !failureCode) || (input.state === 'succeeded' && failureCode)) {
    return { ok: false, reason: 'invalid_summary' }
  }

  try {
    const db = env.CATALOGUE_DB
    const results = await db.batch([
      db.prepare(`
        UPDATE source_fetch_runs
        SET finished_at = ?, state = ?, items_seen = ?, candidates_added = ?,
          items_skipped = ?, response_status = ?, failure_code = ?
        WHERE run_id = ? AND source_id = ? AND state = 'running'
      `).bind(input.finishedAt, input.state, itemsSeen, candidatesAdded, itemsSkipped, responseStatus, failureCode, input.runId, input.sourceId),
      db.prepare(`
        UPDATE sources SET last_checked_at = ?
        WHERE source_id = ? AND EXISTS (
          SELECT 1 FROM source_fetch_runs WHERE run_id = ? AND source_id = ? AND state != 'running'
        )
      `).bind(input.finishedAt, input.sourceId, input.runId, input.sourceId),
    ])
    if (results[0].meta.changes !== 1) return { ok: false, reason: 'run_not_active' }
    return { ok: true }
  } catch {
    return { ok: false, reason: 'database_error' }
  }
}
