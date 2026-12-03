import { configuredStaffIdentityVerifier, type AccessIdentityContext } from './cloudflare-access.js'
import type { StaffIdentityVerifier } from './staff-access.js'

export interface InitialAdminBootstrapEnv {
  CATALOGUE_DB?: D1Database
  INITIAL_ADMIN_BOOTSTRAP_TOKEN?: string
  GOOGLE_OAUTH_CLIENT_ID?: string
  STAFF_IDENTITY_HMAC_KEY?: string
}

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
const path = '/api/admin/bootstrap'

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers })
}

function sameOrigin(request: Request): boolean {
  return request.headers.get('origin') === new URL(request.url).origin
}

function tokenMatches(expected: string, supplied: string): boolean {
  if (expected.length < 43 || expected.length > 128 || supplied.length > 128) return false
  let difference = expected.length ^ supplied.length
  const count = Math.max(expected.length, supplied.length)
  for (let index = 0; index < count; index += 1) {
    difference |= (expected.charCodeAt(index) || 0) ^ (supplied.charCodeAt(index) || 0)
  }
  return difference === 0
}

/** Creates the first administrator only; Access identity and a one-time deployment secret are both required. */
export async function handleInitialAdminBootstrap(
  request: Request,
  env: InitialAdminBootstrapEnv,
  access: AccessIdentityContext | undefined,
  verifier: StaffIdentityVerifier = configuredStaffIdentityVerifier(access, env),
): Promise<Response> {
  if (new URL(request.url).pathname !== path) return json({ error: 'not_found' }, 404)
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
  if (!sameOrigin(request)) return json({ error: 'invalid_request' }, 400)

  let verification
  try {
    verification = await verifier.verify(request)
  } catch {
    return json({ error: 'service_unavailable' }, 503)
  }
  if (!verification.ok) {
    return verification.reason === 'provider_unavailable'
      ? json({ error: 'service_unavailable' }, 503)
      : json({ error: 'authentication_required' }, 401)
  }
  const { providerKey: identityProvider, subject } = verification.identity
  if (!/^[a-z][a-z0-9._-]{1,99}$/.test(identityProvider) || !/^[\x21-\x7e]{1,255}$/.test(subject)) return json({ error: 'authentication_required' }, 401)

  const configuredToken = env.INITIAL_ADMIN_BOOTSTRAP_TOKEN
  const suppliedToken = request.headers.get('x-initial-admin-token') ?? ''
  if (!configuredToken || !tokenMatches(configuredToken, suppliedToken)) return json({ error: 'forbidden' }, 403)
  if (!env.CATALOGUE_DB) return json({ error: 'service_unavailable' }, 503)

  const principalId = crypto.randomUUID()
  const eventId = crypto.randomUUID()
  const now = new Date().toISOString()
  try {
    const results = await env.CATALOGUE_DB.batch([
      env.CATALOGUE_DB.prepare(`
        INSERT INTO staff_access (
          staff_principal_id, identity_provider, provider_subject, role, active, created_at
        )
        SELECT ?, ?, ?, 'administrator', 1, ?
        WHERE NOT EXISTS (SELECT 1 FROM staff_access)
      `).bind(principalId, identityProvider, subject, now),
      env.CATALOGUE_DB.prepare(`
        INSERT INTO administrative_audit (
          event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at
        )
        SELECT ?, staff_principal_id, 'initial_administrator_bootstrapped', 'staff_principal',
          staff_principal_id, json_object('role', 'administrator', 'identity_provider', ?), ?
        FROM staff_access
        WHERE staff_principal_id = ? AND identity_provider = ? AND provider_subject = ?
      `).bind(eventId, identityProvider, now, principalId, identityProvider, subject),
    ])
    if (results[0].meta.changes !== 1) return json({ error: 'already_bootstrapped' }, 409)
    if (results[1].meta.changes !== 1) return json({ error: 'service_unavailable' }, 503)
    return json({ ok: true, role: 'administrator' }, 201)
  } catch {
    return json({ error: 'service_unavailable' }, 503)
  }
}
