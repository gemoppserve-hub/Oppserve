import { configuredStaffIdentityVerifier, type AccessIdentityContext } from '../identity/cloudflare-access.js'
import { authorizeStaffRequest } from '../identity/staff-access.js'
import { collectConfiguredSource, type SourceCollectionEnv } from '../ingestion/collect-source.js'
import { reserveSourceScan, settleSourceScan, sourceScanBudgetConfigSchema } from '../ingestion/source-scan-budget.js'

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }

export interface ManualSourceCollectionEnv extends SourceCollectionEnv {
  SOURCE_COLLECTION_ENABLED?: string
  SOURCE_SCAN_DAILY_BUDGET?: string
  GOOGLE_OAUTH_CLIENT_ID?: string
  STAFF_IDENTITY_HMAC_KEY?: string
}

function json(body: unknown, status = 200, additionalHeaders: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...headers, ...additionalHeaders } })
}

function sameOrigin(request: Request): boolean {
  return request.headers.get('origin') === new URL(request.url).origin
}

/** Runs one administrator-requested source check through the same policy and scan budget as scheduled work. */
export async function handleManualSourceCollectionRequest(
  request: Request,
  env: ManualSourceCollectionEnv,
  access: AccessIdentityContext | undefined,
  now = new Date(),
): Promise<Response> {
  const match = new URL(request.url).pathname.match(/^\/api\/editorial\/sources\/([a-z0-9]+(?:-[a-z0-9]+)*)\/collect$/)
  if (!match) return json({ error: 'not_found' }, 404)
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
  if (!sameOrigin(request)) return json({ error: 'invalid_request' }, 400)

  const auth = await authorizeStaffRequest(request, env, configuredStaffIdentityVerifier(access, env), 'sources.manage')
  if (!auth.ok) return json({ error: auth.reason }, auth.reason === 'unauthenticated' ? 401 : auth.reason === 'forbidden' ? 403 : 503)
  if (auth.role !== 'administrator') return json({ error: 'forbidden' }, 403)
  if (!env.CATALOGUE_DB) return json({ error: 'service_unavailable' }, 503)
  if (env.SOURCE_COLLECTION_ENABLED !== 'enabled') return json({ error: 'collection_disabled' }, 503)
  if (!Number.isFinite(now.getTime())) return json({ error: 'service_unavailable' }, 503)

  const db = env.CATALOGUE_DB
  try {
    const [control, policy] = await Promise.all([
      db.prepare(`SELECT enabled FROM operational_feature_controls WHERE feature_key = 'source_collection' LIMIT 1`)
        .first<{ enabled: number }>(),
      db.prepare(`
        SELECT s.source_id FROM sources s
        JOIN source_collection_policies p ON p.source_id = s.source_id
        WHERE s.source_id = ? AND s.trust_state = 'trusted' AND s.enabled = 1
          AND p.enabled = 1 AND p.fetch_kind IN ('rss', 'api')
        LIMIT 1
      `).bind(match[1]).first<{ source_id: string }>(),
    ])
    if (control?.enabled !== 1) return json({ error: 'collection_disabled' }, 503)
    if (!policy) return json({ error: 'source_not_collectable' }, 409)

    const rawDailyBudget = env.SOURCE_SCAN_DAILY_BUDGET === undefined ? 12 : Number(env.SOURCE_SCAN_DAILY_BUDGET)
    const parsedConfig = sourceScanBudgetConfigSchema.safeParse({ dailyBudgetScans: rawDailyBudget })
    if (!parsedConfig.success) return json({ error: 'service_unavailable' }, 503)
    const reservation = await reserveSourceScan(env, { config: parsedConfig.data, now })
    if (!reservation.ok) {
      if (reservation.reason === 'budget_protect') {
        const retryAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
        const retryAfter = Math.max(1, Math.ceil((retryAt.getTime() - now.getTime()) / 1_000))
        return json({ error: 'scan_budget_protected', retryAt: retryAt.toISOString() }, 429, { 'Retry-After': String(retryAfter) })
      }
      return json({ error: 'service_unavailable' }, 503)
    }

    let result: Awaited<ReturnType<typeof collectConfiguredSource>>
    try { result = await collectConfiguredSource(env, match[1], fetch, { allowEarlyRun: true }) }
    catch { result = { ok: false, reason: 'collection_failed' } }
    const settled = await settleSourceScan(env, reservation.reservationId)

    const nowIso = now.toISOString()
    const eventId = crypto.randomUUID()
    const audit = await db.prepare(`
      INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
      VALUES (?, ?, 'source_collection_manually_triggered', 'source', ?, json_object('state', ?, 'added', ?, 'skipped', ?, 'budget_settled', ?), ?)
    `).bind(eventId, auth.principalId, match[1], !settled ? 'budget_unsettled' : result.ok ? 'succeeded' : 'failed', result.ok ? result.added : 0, result.ok ? result.skipped : 0, Number(settled), nowIso).run()
    if (audit.meta.changes !== 1) return json({ error: 'audit_record_failed' }, 500)
    if (!settled) return json({ error: 'scan_settlement_failed' }, 503)
    if (!result.ok) return json({ error: result.reason }, 502)
    return json(result)
  } catch { return json({ error: 'database_error' }, 500) }
}
