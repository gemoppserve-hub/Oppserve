import type { StaffIdentityVerifier } from './staff-access.js'
import type { JWTVerifyGetKey } from 'jose'
import { googleIdTokenStaffVerifier } from './google-id-token.js'

export interface AccessIdentityContext {
  getIdentity(): Promise<{ user_uuid?: string } | undefined>
}

export interface StaffIdentityConfiguration {
  GOOGLE_OAUTH_CLIENT_ID?: string
  STAFF_IDENTITY_HMAC_KEY?: string
}

/** Selects Google when configured; otherwise preserves the Access adapter for existing installations. */
export function configuredStaffIdentityVerifier(
  access: AccessIdentityContext | undefined,
  configuration: StaffIdentityConfiguration,
  googleKeyResolver?: JWTVerifyGetKey,
): StaffIdentityVerifier {
  if (configuration.GOOGLE_OAUTH_CLIENT_ID !== undefined) {
    return googleIdTokenStaffVerifier(
      configuration.GOOGLE_OAUTH_CLIENT_ID,
      configuration.STAFF_IDENTITY_HMAC_KEY,
      googleKeyResolver,
    )
  }
  return cloudflareAccessStaffVerifier(access)
}

/** Uses the Worker runtime's Access-authenticated context, never request-supplied identity headers. */
export function cloudflareAccessStaffVerifier(access: AccessIdentityContext | undefined): StaffIdentityVerifier {
  return {
    async verify() {
      if (!access) return { ok: false, reason: 'unauthenticated' }
      try {
        const identity = await access.getIdentity()
        if (!identity?.user_uuid || identity.user_uuid.length > 255) {
          return { ok: false, reason: 'unauthenticated' }
        }
        return {
          ok: true,
          identity: { providerKey: 'cloudflare.access', subject: identity.user_uuid },
        }
      } catch {
        return { ok: false, reason: 'provider_unavailable' }
      }
    },
  }
}
