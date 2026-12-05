import { z } from 'zod'
import { configuredStaffIdentityVerifier, type AccessIdentityContext } from './cloudflare-access.js'
import { authorizeStaffRequest } from './staff-access.js'
import type { StaffRole } from '../../src/domain/staffAccess.js'

export interface StaffAdminRouteEnv {
  CATALOGUE_DB?: D1Database
  GOOGLE_OAUTH_CLIENT_ID?: string
  STAFF_IDENTITY_HMAC_KEY?: string
}

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
const subjectSchema = z.string().trim().min(1).max(255).regex(/^[\x21-\x7e]+$/)
const roleSchema = z.enum(['editor', 'administrator'])
const principalIdSchema = z.string().uuid()

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers })
}

function failAuth(reason: 'unauthenticated' | 'forbidden' | 'unavailable'): Response {
  if (reason === 'unauthenticated') return json({ error: 'authentication_required' }, 401)
  if (reason === 'forbidden') return json({ error: 'forbidden' }, 403)
  return json({ error: 'service_unavailable' }, 503)
}

async function readJson(request: Request): Promise<unknown | null> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return null
  const length = Number(request.headers.get('content-length'))
  if (Number.isFinite(length) && length > 2_048) return null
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
      if (size > 2_048) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown
  } catch {
    return null
  }
}

function sameOrigin(request: Request): boolean {
  return request.headers.get('origin') === new URL(request.url).origin
}

function isLastAdminFailure(error: unknown): boolean {
  return error instanceof Error && error.message.includes('last_active_administrator')
}

/** Admin-only staff allowlist operations. No self-service role escalation is exposed. */
export async function handleStaffAdminRequest(
  request: Request,
  env: StaffAdminRouteEnv,
  access: AccessIdentityContext | undefined,
): Promise<Response> {
  const url = new URL(request.url)
  const auth = await authorizeStaffRequest(request, env, configuredStaffIdentityVerifier(access, env), 'staff.manage')
  if (!auth.ok) return failAuth(auth.reason)
  if (!env.CATALOGUE_DB) return json({ error: 'service_unavailable' }, 503)

  if (request.method === 'GET' && url.pathname === '/api/admin/staff') {
    try {
      const result = await env.CATALOGUE_DB.prepare(`
        SELECT staff_principal_id, provider_subject, verified_email, role, active, created_at
        FROM staff_access
        WHERE identity_provider = ?
        ORDER BY active DESC, role, created_at
        LIMIT 100
      `).bind(auth.identityProvider).all<{
        staff_principal_id: string
        provider_subject: string
        verified_email: string | null
        role: StaffRole
        active: number
        created_at: string
      }>()
      return json({ staff: (result.results ?? []).map(row => ({
        staffPrincipalId: row.staff_principal_id,
        providerSubject: row.provider_subject,
        verifiedEmail: row.verified_email,
        role: row.role,
        active: row.active === 1,
        createdAt: row.created_at,
      })) })
    } catch {
      return json({ error: 'database_error' }, 500)
    }
  }

  if (request.method === 'PUT' && url.pathname === '/api/admin/staff') {
    if (!sameOrigin(request)) return json({ error: 'invalid_request' }, 400)
    const body = await readJson(request)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'invalid_request' }, 400)
    const payload = body as Record<string, unknown>
    if (Object.keys(payload).length !== 2 || !('providerSubject' in payload) || !('role' in payload)) return json({ error: 'invalid_request' }, 400)
    const providerSubject = subjectSchema.safeParse(payload.providerSubject)
    const role = roleSchema.safeParse(payload.role)
    if (!providerSubject.success || !role.success) return json({ error: 'invalid_request' }, 400)

    const candidatePrincipalId = crypto.randomUUID()
    const eventId = crypto.randomUUID()
    const now = new Date().toISOString()
    try {
      const results = await env.CATALOGUE_DB.batch([
        env.CATALOGUE_DB.prepare(`
          INSERT INTO staff_access (
            staff_principal_id, identity_provider, provider_subject, role, active, created_at
          ) VALUES (?, ?, ?, ?, 1, ?)
          ON CONFLICT(identity_provider, provider_subject) DO UPDATE SET
            role = excluded.role,
            active = 1
        `).bind(candidatePrincipalId, auth.identityProvider, providerSubject.data, role.data, now),
        env.CATALOGUE_DB.prepare(`
          INSERT INTO administrative_audit (
            event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at
          )
          SELECT ?, ?, 'staff_access_upserted', 'staff_principal', staff_principal_id,
            json_object('role', ?, 'active', 1), ?
          FROM staff_access
          WHERE identity_provider = ? AND provider_subject = ? AND changes() = 1
        `).bind(eventId, auth.principalId, role.data, now, auth.identityProvider, providerSubject.data),
        env.CATALOGUE_DB.prepare(`
          SELECT staff_principal_id, role, active
          FROM staff_access WHERE identity_provider = ? AND provider_subject = ?
        `).bind(auth.identityProvider, providerSubject.data),
      ])
      if (results[0].meta.changes !== 1 || results[1].meta.changes !== 1) return json({ error: 'database_error' }, 500)
      const row = results[2].results?.[0] as { staff_principal_id: string; role: StaffRole; active: number } | undefined
      if (!row) return json({ error: 'database_error' }, 500)
      return json({ staffPrincipalId: row.staff_principal_id, role: row.role, active: row.active === 1 }, 200)
    } catch (error) {
      if (isLastAdminFailure(error)) return json({ error: 'last_active_administrator_required' }, 409)
      return json({ error: 'database_error' }, 500)
    }
  }

  const principalMatch = url.pathname.match(/^\/api\/admin\/staff\/([0-9a-f-]{36})$/i)
  if (request.method === 'PATCH' && principalMatch) {
    if (!sameOrigin(request) || !principalIdSchema.safeParse(principalMatch[1]).success) return json({ error: 'invalid_request' }, 400)
    const body = await readJson(request)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'invalid_request' }, 400)
    const payload = body as Record<string, unknown>
    if (Object.keys(payload).length !== 1) return json({ error: 'invalid_request' }, 400)
    const hasRole = Object.hasOwn(payload, 'role')
    const hasActive = Object.hasOwn(payload, 'active')
    if (hasRole === hasActive) return json({ error: 'invalid_request' }, 400)
    const role = hasRole ? roleSchema.safeParse(payload.role) : null
    if (role && !role.success) return json({ error: 'invalid_request' }, 400)
    if (hasActive && typeof payload.active !== 'boolean') return json({ error: 'invalid_request' }, 400)

    const eventId = crypto.randomUUID()
    const now = new Date().toISOString()
    const active = hasActive ? Number(payload.active) : null
    const nextRole = role?.success ? role.data : null
    try {
      const results = await env.CATALOGUE_DB.batch([
        env.CATALOGUE_DB.prepare(`
          UPDATE staff_access
          SET role = COALESCE(?, role), active = COALESCE(?, active)
          WHERE staff_principal_id = ? AND identity_provider = ?
        `).bind(nextRole, active, principalMatch[1], auth.identityProvider),
        env.CATALOGUE_DB.prepare(`
          INSERT INTO administrative_audit (
            event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at
          )
          SELECT ?, ?, 'staff_access_updated', 'staff_principal', staff_principal_id,
            json_object('role', role, 'active', active), ?
          FROM staff_access
          WHERE staff_principal_id = ? AND identity_provider = ? AND changes() = 1
        `).bind(eventId, auth.principalId, now, principalMatch[1], auth.identityProvider),
      ])
      if (results[0].meta.changes !== 1) return json({ error: 'staff_not_found' }, 404)
      if (results[1].meta.changes !== 1) return json({ error: 'database_error' }, 500)
      return json({ ok: true })
    } catch (error) {
      if (isLastAdminFailure(error)) return json({ error: 'last_active_administrator_required' }, 409)
      return json({ error: 'database_error' }, 500)
    }
  }

  return json({ error: 'not_found' }, 404)
}
