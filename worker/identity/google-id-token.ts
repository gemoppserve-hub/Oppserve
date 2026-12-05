import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'
import type { StaffIdentityVerifier } from './staff-access.js'

const googleJwks = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'), {
  timeoutDuration: 5_000,
  cooldownDuration: 30_000,
  cacheMaxAge: 10 * 60_000,
})

const googleClientIdPattern = /^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/i
const invalidTokenErrorCodes = new Set([
  'ERR_JOSE_ALG_NOT_ALLOWED',
  'ERR_JWS_INVALID',
  'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
  'ERR_JWT_CLAIM_VALIDATION_FAILED',
  'ERR_JWT_EXPIRED',
  'ERR_JWT_INVALID',
  'ERR_JWKS_NO_MATCHING_KEY',
])

export function isConfiguredGoogleClientId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 255 && googleClientIdPattern.test(value)
}

export function isConfiguredStaffIdentityKey(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 43 && value.length <= 256
}

async function fingerprintGoogleSubject(subject: string, key: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(`oppserve:google:${subject}`))
  const hex = Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, '0')).join('')
  return `hmac-sha256:v1:${hex}`
}

/** Verifies Google's signed ID token on every request and returns its stable subject and verified email. */
export function googleIdTokenStaffVerifier(
  clientId: string | undefined,
  subjectKey: string | undefined,
  keyResolver: JWTVerifyGetKey = googleJwks,
): StaffIdentityVerifier {
  return {
    async verify(request) {
      const authorization = request.headers.get('authorization')
      const match = authorization?.match(/^Bearer ([A-Za-z0-9._~-]{1,8192})$/)
      if (!match) return { ok: false, reason: 'unauthenticated' }
      if (!isConfiguredGoogleClientId(clientId) || !isConfiguredStaffIdentityKey(subjectKey)) {
        return { ok: false, reason: 'provider_unavailable' }
      }

      try {
        const { payload } = await jwtVerify(match[1], keyResolver, {
          algorithms: ['RS256'],
          issuer: ['https://accounts.google.com', 'accounts.google.com'],
          audience: clientId,
          requiredClaims: ['sub', 'iat', 'exp'],
          maxTokenAge: '1h',
          clockTolerance: 5,
        })
        if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 255) {
          return { ok: false, reason: 'unauthenticated' }
        }
        const email = typeof payload.email === 'string' && payload.email_verified === true &&
          payload.email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email)
          ? payload.email.trim().toLowerCase()
          : undefined
        return {
          ok: true,
          identity: {
            providerKey: 'google',
            subject: await fingerprintGoogleSubject(payload.sub, subjectKey),
            ...(email ? { email } : {}),
          },
        }
      } catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error
          ? (error as { code?: unknown }).code
          : undefined
        if (typeof code === 'string' && invalidTokenErrorCodes.has(code)) {
          return { ok: false, reason: 'unauthenticated' }
        }
        return { ok: false, reason: 'provider_unavailable' }
      }
    },
  }
}
