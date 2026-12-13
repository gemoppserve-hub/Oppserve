import { configuredStaffIdentityVerifier, type AccessIdentityContext } from '../identity/cloudflare-access.js'
import { authorizeStaffRequest } from '../identity/staff-access.js'
import type { StaffAuthorizationResult } from '../identity/staff-access.js'
import { isAiExtractionProviderConfigured } from '../ingestion/ai-provider-config.js'
import type { ManualDiscoveryRunEnv } from '../ingestion/manual-discovery-run.js'

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
const activeStates = ['queued', 'collecting', 'extracting'] as const

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers })
}

function sameOrigin(request: Request): boolean {
  return request.headers.get('origin') === new URL(request.url).origin
}

async function authorizeAdministrator(request: Request, env: ManualDiscoveryRunEnv, access: AccessIdentityContext | undefined): Promise<
  { response: Response } | { auth: Extract<StaffAuthorizationResult, { ok: true }> }
> {
  const auth = await authorizeStaffRequest(request, env, configuredStaffIdentityVerifier(access, env), 'operations.view')
  if (!auth.ok) return { response: json({ error: auth.reason }, auth.reason === 'unauthenticated' ? 401 : auth.reason === 'forbidden' ? 403 : 503) }
  if (auth.role !== 'administrator') return { response: json({ error: 'forbidden' }, 403) }
  return { auth }
}

/** Admin-only API for creating and reading durable discovery runs. */
export async function handleManualDiscoveryRunRequest(request: Request, env: ManualDiscoveryRunEnv, access: AccessIdentityContext | undefined): Promise<Response> {
  const path = new URL(request.url).pathname
  if (path !== '/api/admin/discovery-run' && !/^\/api\/admin\/discovery-run\/[0-9a-f-]{36}$/i.test(path)) return json({ error: 'not_found' }, 404)
  if (request.method !== 'GET' && request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
  if (request.method === 'POST' && !sameOrigin(request)) return json({ error: 'invalid_request' }, 400)
  const authResult = await authorizeAdministrator(request, env, access)
  if ('response' in authResult) return authResult.response
  if (!env.CATALOGUE_DB) return json({ error: 'service_unavailable' }, 503)
  const db = env.CATALOGUE_DB

  if (request.method === 'GET') {
    const requestedId = path === '/api/admin/discovery-run' ? null : path.slice('/api/admin/discovery-run/'.length)
    const run = requestedId
      ? await db.prepare(`SELECT run_id, state, sources_total, ai_batches, ai_candidates, ai_draft_created, ai_auto_published, ai_staff_review, ai_suppressed,
          last_error, created_at, started_at, updated_at, finished_at FROM manual_discovery_runs WHERE run_id = ? LIMIT 1`).bind(requestedId).first<ManualRunRow>()
      : await db.prepare(`SELECT run_id, state, sources_total, ai_batches, ai_candidates, ai_draft_created, ai_auto_published, ai_staff_review, ai_suppressed,
          last_error, created_at, started_at, updated_at, finished_at FROM manual_discovery_runs ORDER BY created_at DESC LIMIT 1`).first<ManualRunRow>()
    if (!run) return json({ run: null })
    const sources = await db.prepare(`SELECT state, COUNT(*) AS total FROM manual_discovery_run_sources WHERE run_id = ? GROUP BY state`)
      .bind(run.run_id).all<{ state: string; total: number }>()
    const sourceCounts = Object.fromEntries((sources.results ?? []).map(item => [item.state, item.total]))
    const added = await db.prepare(`SELECT COALESCE(SUM(candidates_added), 0) AS total FROM manual_discovery_run_sources WHERE run_id = ?`)
      .bind(run.run_id).first<{ total: number }>()
    return json({ run: { ...run, sources: sourceCounts, candidatesAdded: added?.total ?? 0 } })
  }

  const controls = await db.prepare(`SELECT feature_key, enabled FROM operational_feature_controls WHERE feature_key IN ('source_collection', 'ai_extraction')`)
    .all<{ feature_key: string; enabled: number }>()
  const enabled = new Map((controls.results ?? []).map(row => [row.feature_key, row.enabled === 1]))
  if (env.SOURCE_COLLECTION_ENABLED !== 'enabled' || !enabled.get('source_collection')) return json({ error: 'collection_disabled' }, 409)
  if (env.AI_EXTRACTION_ENABLED !== 'enabled' || env.GEMINI_URL_CONTEXT_ENABLED !== 'enabled' ||
    !env.GEMINI_API_KEY || !env.GEMINI_URL_CONTEXT_MODEL || !isAiExtractionProviderConfigured({
      masterEnabled: env.AI_EXTRACTION_ENABLED,
      geminiEnabled: env.GEMINI_URL_CONTEXT_ENABLED,
      geminiApiKey: env.GEMINI_API_KEY,
      geminiModel: env.GEMINI_URL_CONTEXT_MODEL,
      workersAiBinding: env.AI,
    }) || !enabled.get('ai_extraction')) return json({ error: 'ai_extraction_unavailable' }, 409)

  const monitoredSourceCount = await db.prepare(`
    SELECT COUNT(*) AS total FROM sources s JOIN source_collection_policies p ON p.source_id = s.source_id
    WHERE s.enabled = 1 AND s.trust_state = 'trusted' AND p.enabled = 1
      AND p.fetch_kind IN ('rss', 'api', 'html')
  `).first<{ total: number }>()
  if (!monitoredSourceCount?.total) return json({ error: 'no_monitored_sources' }, 409)
  const runId = crypto.randomUUID()
  const now = new Date().toISOString()
  const statements = [
    db.prepare(`INSERT INTO manual_discovery_runs (run_id, requested_by, state, sources_total, created_at, updated_at)
      SELECT ?, ?, 'queued', COUNT(*), ?, ? FROM sources s JOIN source_collection_policies p ON p.source_id = s.source_id
      WHERE s.enabled = 1 AND s.trust_state = 'trusted' AND p.enabled = 1 AND p.fetch_kind IN ('rss', 'api', 'html')`)
      .bind(runId, authResult.auth.principalId, now, now),
    db.prepare(`INSERT INTO manual_discovery_run_sources (run_id, source_id)
      SELECT ?, s.source_id FROM sources s JOIN source_collection_policies p ON p.source_id = s.source_id
      WHERE s.enabled = 1 AND s.trust_state = 'trusted' AND p.enabled = 1 AND p.fetch_kind IN ('rss', 'api', 'html')
      ORDER BY s.trust_rating DESC, s.last_checked_at ASC, s.source_id ASC`).bind(runId),
    db.prepare(`INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
      VALUES (?, ?, 'manual_discovery_run_started', 'discovery_run', ?,
        json_object('sources', (SELECT COUNT(*) FROM manual_discovery_run_sources WHERE run_id = ?)), ?)`)
      .bind(crypto.randomUUID(), authResult.auth.principalId, runId, runId, now),
  ]
  try {
    await db.batch(statements)
    return json({ runId, state: 'queued', sourceCount: monitoredSourceCount.total }, 202)
  } catch {
    const active = await db.prepare(`SELECT run_id FROM manual_discovery_runs WHERE state IN ('queued', 'collecting', 'extracting') LIMIT 1`)
      .first<{ run_id: string }>()
    return active ? json({ error: 'discovery_already_running', runId: active.run_id }, 409) : json({ error: 'database_error' }, 500)
  }
}

interface ManualRunRow {
  run_id: string
  state: typeof activeStates[number] | 'completed' | 'partial' | 'failed'
  sources_total: number
  ai_batches: number
  ai_candidates: number
  ai_draft_created: number
  ai_auto_published: number
  ai_staff_review: number
  ai_suppressed: number
  last_error: string | null
  created_at: string
  started_at: string | null
  updated_at: string
  finished_at: string | null
}
