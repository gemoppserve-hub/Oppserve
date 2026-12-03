import { checkSourceUrl, sourceCollectionPolicyFieldsSchema, sourceCollectionPolicySchema } from '../../src/domain/source.js'
import { configuredStaffIdentityVerifier, type AccessIdentityContext } from '../identity/cloudflare-access.js'
import { authorizeStaffRequest } from '../identity/staff-access.js'
import { discoverSourceCollectionEndpoints } from '../ingestion/discover-source-policy.js'
import { z } from 'zod'

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
const fieldsSchema = sourceCollectionPolicyFieldsSchema.omit({ sourceId: true, policyReviewedAt: true, robotsReviewedAt: true }).extend({
  confirmPolicyReview: z.boolean(),
  confirmRobotsReview: z.boolean(),
}).strict()

export interface SourcePolicyRouteEnv {
  CATALOGUE_DB?: D1Database
  GOOGLE_OAUTH_CLIENT_ID?: string
  STAFF_IDENTITY_HMAC_KEY?: string
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers })
}

async function readJson(request: Request): Promise<unknown | null> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return null
  const contentLength = Number(request.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > 8_192) return null
  if (!request.body) return null
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      size += value.byteLength
      if (size > 8_192) { await reader.cancel(); return null }
      chunks.push(value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown
  } catch { return null }
}

function sameOrigin(request: Request): boolean {
  return request.headers.get('origin') === new URL(request.url).origin
}

/** Admin-only exact-host/path collection policy editor. Deployment controls still gate execution. */
export async function handleSourcePolicyRequest(
  request: Request,
  env: SourcePolicyRouteEnv,
  access: AccessIdentityContext | undefined,
): Promise<Response> {
  const url = new URL(request.url)
  const discoveryMatch = url.pathname.match(/^\/api\/editorial\/sources\/([a-z0-9]+(?:-[a-z0-9]+)*)\/discover-policy$/)
  if (discoveryMatch) {
    const auth = await authorizeStaffRequest(request, env, configuredStaffIdentityVerifier(access, env), 'sources.manage')
    if (!auth.ok) return json({ error: auth.reason }, auth.reason === 'unauthenticated' ? 401 : auth.reason === 'forbidden' ? 403 : 503)
    if (auth.role !== 'administrator') return json({ error: 'forbidden' }, 403)
    if (!env.CATALOGUE_DB) return json({ error: 'service_unavailable' }, 503)
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
    if (!sameOrigin(request)) return json({ error: 'invalid_request' }, 400)
    try {
      const source = await env.CATALOGUE_DB.prepare(`
        SELECT homepage_url FROM sources WHERE source_id = ? AND trust_state = 'trusted' LIMIT 1
      `).bind(discoveryMatch[1]).first<{ homepage_url: string | null }>()
      if (!source?.homepage_url) return json({ error: 'trusted_source_homepage_required' }, 409)
      const result = await discoverSourceCollectionEndpoints(source.homepage_url)
      return result.ok ? json({ discovery: result }) : json({ error: result.reason }, 422)
    } catch { return json({ error: 'policy_discovery_failed' }, 502) }
  }
  const match = url.pathname.match(/^\/api\/editorial\/sources\/([a-z0-9]+(?:-[a-z0-9]+)*)\/policy$/)
  if (!match) return json({ error: 'not_found' }, 404)
  const auth = await authorizeStaffRequest(request, env, configuredStaffIdentityVerifier(access, env), 'sources.manage')
  if (!auth.ok) return json({ error: auth.reason }, auth.reason === 'unauthenticated' ? 401 : auth.reason === 'forbidden' ? 403 : 503)
  if (!env.CATALOGUE_DB) return json({ error: 'service_unavailable' }, 503)

  if (request.method === 'GET') {
    try {
      const policy = await env.CATALOGUE_DB.prepare(`
        SELECT source_id, collection_url, fetch_kind, cadence_minutes, timeout_ms, max_response_bytes,
          max_redirects, enabled, robots_reviewed_at, policy_reviewed_at
        FROM source_collection_policies WHERE source_id = ? LIMIT 1
      `).bind(match[1]).first<{
        source_id: string; collection_url: string; fetch_kind: string; cadence_minutes: number; timeout_ms: number
        max_response_bytes: number; max_redirects: number; enabled: number; robots_reviewed_at: string | null; policy_reviewed_at: string | null
      }>()
      if (!policy) return json({ policy: null })
      const [hosts, paths, robotsPaths] = await Promise.all([
        env.CATALOGUE_DB.prepare(`SELECT hostname FROM source_allowed_hosts WHERE source_id = ? ORDER BY hostname`).bind(match[1]).all<{ hostname: string }>(),
        env.CATALOGUE_DB.prepare(`SELECT path_prefix FROM source_allowed_paths WHERE source_id = ? ORDER BY path_prefix`).bind(match[1]).all<{ path_prefix: string }>(),
        env.CATALOGUE_DB.prepare(`SELECT path_prefix FROM source_robots_allowed_paths WHERE source_id = ? ORDER BY path_prefix`).bind(match[1]).all<{ path_prefix: string }>(),
      ])
      return json({ policy: {
        sourceId: policy.source_id,
        collectionUrl: policy.collection_url,
        fetchKind: policy.fetch_kind,
        cadenceMinutes: policy.cadence_minutes,
        timeoutMs: policy.timeout_ms,
        maxResponseBytes: policy.max_response_bytes,
        maxRedirects: policy.max_redirects,
        enabled: policy.enabled === 1,
        approvedHosts: (hosts.results ?? []).map(row => row.hostname),
        allowedPathPrefixes: (paths.results ?? []).map(row => row.path_prefix),
        robotsAllowedPathPrefixes: (robotsPaths.results ?? []).map(row => row.path_prefix),
        policyReviewedAt: policy.policy_reviewed_at,
        robotsReviewedAt: policy.robots_reviewed_at,
      } })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  if (request.method !== 'PUT') return json({ error: 'method_not_allowed' }, 405)
  if (auth.role !== 'administrator') return json({ error: 'forbidden' }, 403)
  if (!sameOrigin(request)) return json({ error: 'invalid_request' }, 400)
  const parsed = fieldsSchema.safeParse(await readJson(request))
  if (!parsed.success) return json({ error: 'invalid_request', issues: parsed.error.issues.map(issue => ({ path: issue.path, message: issue.message })) }, 400)

  const now = new Date().toISOString()
  const value = parsed.data
  const policy = sourceCollectionPolicySchema.safeParse({
    sourceId: match[1],
    collectionUrl: value.collectionUrl,
    approvedHosts: value.approvedHosts,
    allowedPathPrefixes: value.allowedPathPrefixes,
    robotsAllowedPathPrefixes: value.robotsAllowedPathPrefixes,
    fetchKind: value.fetchKind,
    cadenceMinutes: value.cadenceMinutes,
    timeoutMs: value.timeoutMs,
    maxResponseBytes: value.maxResponseBytes,
    maxRedirects: value.maxRedirects,
    enabled: value.enabled,
    policyReviewedAt: value.confirmPolicyReview ? now : null,
    robotsReviewedAt: value.confirmRobotsReview ? now : null,
  })
  if (!policy.success) return json({ error: 'invalid_policy', issues: policy.error.issues.map(issue => ({ path: issue.path, message: issue.message })) }, 400)
  if (!checkSourceUrl(policy.data, policy.data.collectionUrl).allowed) return json({ error: 'collection_url_outside_allowlist' }, 400)
  if (policy.data.enabled && policy.data.fetchKind !== 'rss' && policy.data.fetchKind !== 'api' && policy.data.fetchKind !== 'html') return json({ error: 'fetch_kind_not_connected' }, 400)

  const db = env.CATALOGUE_DB
  const eventId = crypto.randomUUID()
  try {
    const source = await db.prepare(`SELECT trust_state FROM sources WHERE source_id = ? LIMIT 1`)
      .bind(match[1]).first<{ trust_state: string }>()
    if (!source || source.trust_state !== 'trusted') return json({ error: 'source_must_be_trusted' }, 409)

    const statements: D1PreparedStatement[] = [
      db.prepare(`UPDATE sources SET enabled = 1 WHERE source_id = ? AND trust_state = 'trusted'`).bind(match[1]),
      db.prepare(`
        INSERT INTO source_collection_policies (
          source_id, collection_url, fetch_kind, cadence_minutes, timeout_ms,
          max_response_bytes, max_redirects, enabled, robots_reviewed_at, policy_reviewed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        ON CONFLICT(source_id) DO UPDATE SET collection_url = excluded.collection_url,
          fetch_kind = excluded.fetch_kind, cadence_minutes = excluded.cadence_minutes,
          timeout_ms = excluded.timeout_ms, max_response_bytes = excluded.max_response_bytes,
          max_redirects = excluded.max_redirects, enabled = 0,
          robots_reviewed_at = excluded.robots_reviewed_at, policy_reviewed_at = excluded.policy_reviewed_at
      `).bind(match[1], policy.data.collectionUrl, policy.data.fetchKind, policy.data.cadenceMinutes,
        policy.data.timeoutMs, policy.data.maxResponseBytes, policy.data.maxRedirects,
        policy.data.robotsReviewedAt, policy.data.policyReviewedAt),
      db.prepare(`DELETE FROM source_allowed_hosts WHERE source_id = ?`).bind(match[1]),
      db.prepare(`DELETE FROM source_allowed_paths WHERE source_id = ?`).bind(match[1]),
      db.prepare(`DELETE FROM source_robots_allowed_paths WHERE source_id = ?`).bind(match[1]),
      ...policy.data.approvedHosts.map(host => db.prepare(`INSERT INTO source_allowed_hosts (source_id, hostname) VALUES (?, ?)`).bind(match[1], host)),
      ...policy.data.allowedPathPrefixes.map(path => db.prepare(`INSERT INTO source_allowed_paths (source_id, path_prefix) VALUES (?, ?)`).bind(match[1], path)),
      ...policy.data.robotsAllowedPathPrefixes.map(path => db.prepare(`INSERT INTO source_robots_allowed_paths (source_id, path_prefix) VALUES (?, ?)`).bind(match[1], path)),
      db.prepare(`UPDATE source_collection_policies SET enabled = ? WHERE source_id = ?
        AND EXISTS (SELECT 1 FROM sources WHERE source_id = ? AND trust_state = 'trusted')`)
        .bind(Number(policy.data.enabled), match[1], match[1]),
      db.prepare(`
        UPDATE source_candidate_ai_jobs SET state = 'queued', attempt_count = 0, next_attempt_at = ?,
          lease_token = NULL, lease_expires_at = NULL, last_error = NULL, updated_at = ?
        WHERE last_error = 'item_url_outside_reviewed_paths'
          AND candidate_id IN (SELECT candidate_id FROM source_candidates WHERE source_id = ? AND review_state = 'needs_review')
      `).bind(now, now, match[1]),
      db.prepare(`
        INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
        VALUES (?, ?, 'source_collection_policy_changed', 'source', ?, json_object('enabled', ?, 'fetch_kind', ?), ?)
      `).bind(eventId, auth.principalId, match[1], Number(policy.data.enabled), policy.data.fetchKind, now),
    ]
    const results = await db.batch(statements)
    if (results[0].meta.changes !== 1 || results[1].meta.changes !== 1 || results.at(-3)?.meta.changes !== 1 || results.at(-1)?.meta.changes !== 1) {
      return json({ error: 'source_policy_save_failed' }, 500)
    }
    return json({ ok: true, sourceId: match[1], configuredEnabled: policy.data.enabled })
  } catch { return json({ error: 'database_error' }, 500) }
}
