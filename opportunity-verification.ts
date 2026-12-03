import { authorizeStaffRequest } from './staff-access.js'
import { configuredStaffIdentityVerifier, type AccessIdentityContext } from './cloudflare-access.js'

type VerificationEnv = {
  CATALOGUE_DB?: D1Database
  GOOGLE_OAUTH_CLIENT_ID?: string
  STAFF_IDENTITY_HMAC_KEY?: string
}

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
const idPattern = /^opp-[a-f0-9]{32}$/

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers })
}

export async function handleOpportunityVerificationRequest(
  request: Request,
  env: VerificationEnv,
  access: AccessIdentityContext | undefined,
): Promise<Response> {
  const match = new URL(request.url).pathname.match(/^\/api\/admin\/opportunities\/(opp-[a-f0-9]{32})\/verification$/)
  if (!match) return json({ error: 'not_found' }, 404)
  if (request.method !== 'PUT') return json({ error: 'method_not_allowed' }, 405)
  if (request.headers.get('origin') !== new URL(request.url).origin) return json({ error: 'invalid_request' }, 400)
  const auth = await authorizeStaffRequest(request, env, configuredStaffIdentityVerifier(access, env), 'opportunities.verify')
  if (!auth.ok) {
    const status = auth.reason === 'unauthenticated' ? 401 : auth.reason === 'forbidden' ? 403 : 503
    return json({ error: auth.reason === 'unauthenticated' ? 'authentication_required' : auth.reason === 'forbidden' ? 'forbidden' : 'service_unavailable' }, status)
  }
  if (!env.CATALOGUE_DB) return json({ error: 'service_unavailable' }, 503)

  let value: unknown
  try {
    const length = Number(request.headers.get('content-length'))
    if (Number.isFinite(length) && length > 128) return json({ error: 'invalid_request' }, 400)
    value = await request.json()
  } catch { return json({ error: 'invalid_request' }, 400) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return json({ error: 'invalid_request' }, 400)
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== 1 || typeof record.verified !== 'boolean' || !idPattern.test(match[1])) return json({ error: 'invalid_request' }, 400)

  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  const eventId = crypto.randomUUID()
  try {
    const results = await env.CATALOGUE_DB.batch([
      env.CATALOGUE_DB.prepare(`
        UPDATE opportunities SET admin_verified = ?, admin_verified_at = ?, admin_verified_by = ?
        WHERE opportunity_id = ? AND editorial_state = 'published' AND record_mode = 'verified'
          AND EXISTS (SELECT 1 FROM staff_access WHERE staff_principal_id = ? AND active = 1 AND role = 'administrator')
      `).bind(Number(record.verified), record.verified ? now : null, record.verified ? auth.principalId : null, match[1], auth.principalId),
      env.CATALOGUE_DB.prepare(`
        INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
        SELECT ?, ?, ?, 'opportunity', ?, json_object('admin_verified', ?), ?
        WHERE changes() = 1 AND EXISTS (
          SELECT 1 FROM opportunities WHERE opportunity_id = ? AND admin_verified = ? AND admin_verified_at IS ? AND admin_verified_by IS ?
        )
      `).bind(eventId, auth.principalId, record.verified ? 'opportunity_admin_verified' : 'opportunity_admin_verification_removed',
        match[1], Number(record.verified), now, match[1], Number(record.verified), record.verified ? now : null, record.verified ? auth.principalId : null),
    ])
    if (results[0].meta.changes !== 1) {
      const exists = await env.CATALOGUE_DB.prepare(`SELECT 1 FROM opportunities WHERE opportunity_id = ? AND editorial_state = 'published' AND record_mode = 'verified' LIMIT 1`)
        .bind(match[1]).first()
      return json({ error: exists ? 'forbidden' : 'opportunity_not_available' }, exists ? 403 : 404)
    }
    if (results[1].meta.changes !== 1) return json({ error: 'service_unavailable' }, 503)
    return json({ opportunityId: match[1], adminVerified: record.verified, verifiedAt: record.verified ? now : null })
  } catch { return json({ error: 'service_unavailable' }, 503) }
}
