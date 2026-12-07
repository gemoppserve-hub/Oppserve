import { roleHasStaffCapability, type StaffCapability, type StaffRole } from '../../src/domain/staffAccess.js'

/** Identity data returned only after the selected provider verifies the request. */
export interface VerifiedStaffIdentity {
  providerKey: string
  subject: string
  email?: string
}

export type StaffIdentityVerification =
  | { ok: true; identity: VerifiedStaffIdentity }
  | { ok: false; reason: 'unauthenticated' | 'provider_unavailable' }

/** Adapter contract for a maintained identity provider; no provider is selected yet. */
export interface StaffIdentityVerifier {
  verify(request: Request): Promise<StaffIdentityVerification>
}

export interface StaffAccessEnv {
  CATALOGUE_DB?: D1Database
}

export type StaffAuthorizationResult =
  | { ok: true; principalId: string; role: StaffRole; capability: StaffCapability; identityProvider: string }
  | { ok: false; reason: 'unauthenticated' | 'forbidden' | 'unavailable'; identity?: VerifiedStaffIdentity }

type StaffAccessRow = {
  staff_principal_id: string
  role: StaffRole
}

/**
 * Verifies identity first, then resolves its minimal server-side role mapping.
 * Routes should call this for every protected request and fail closed on errors.
 */
export async function authorizeStaffRequest(
  request: Request,
  env: StaffAccessEnv,
  verifier: StaffIdentityVerifier,
  capability: StaffCapability,
): Promise<StaffAuthorizationResult> {
  let verification: StaffIdentityVerification
  try {
    verification = await verifier.verify(request)
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
  if (!verification.ok) {
    return { ok: false, reason: verification.reason === 'provider_unavailable' ? 'unavailable' : 'unauthenticated' }
  }

  const providerKey = verification.identity.providerKey
  const subject = verification.identity.subject
  if (!/^[a-z][a-z0-9._-]{1,99}$/.test(providerKey) ||
    subject.trim().length < 1 || subject.length > 255 ||
    // eslint-disable-next-line no-control-regex -- reject control characters in external identity subjects.
    /[\u0000-\u001f\u007f]/.test(subject)) {
    return { ok: false, reason: 'unauthenticated' }
  }
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'unavailable' }

  try {
    const row = await env.CATALOGUE_DB.prepare(`
      SELECT staff_principal_id, role
      FROM staff_access
      WHERE identity_provider = ? AND provider_subject = ? AND active = 1
      LIMIT 1
    `).bind(providerKey, subject).first<StaffAccessRow>()
    if (!row) return { ok: false, reason: 'forbidden', identity: verification.identity }
    if (!roleHasStaffCapability(row.role, capability)) return { ok: false, reason: 'forbidden' }
    if (verification.identity.email) {
      await env.CATALOGUE_DB.prepare(`
        UPDATE staff_access SET verified_email = ?
        WHERE staff_principal_id = ? AND verified_email IS NOT ?
      `).bind(verification.identity.email, row.staff_principal_id, verification.identity.email).run()
    }
    return { ok: true, principalId: row.staff_principal_id, role: row.role, capability, identityProvider: providerKey }
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
}
