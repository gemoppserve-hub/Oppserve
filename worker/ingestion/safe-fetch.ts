import { checkSourceUrl, sourceCollectionPolicySchema, type SourceCollectionPolicy } from '../../src/domain/source.js'
import { evaluateRobotsTxt } from './robots.js'

const ROBOTS_MAX_BYTES = 512 * 1024
const ROBOTS_MAX_REDIRECTS = 5

export type SafeFetchFailure = 'policy_disabled' | 'url_rejected' | 'redirect_limit' | 'redirect_location_missing' | 'http_error' | 'response_too_large' | 'body_read_failed' | 'content_type_rejected' | 'robots_unavailable' | 'robots_redirect_rejected' | 'robots_disallowed' | 'robots_invalid' | 'robots_body_read_failed'

export type SafeFetchResult =
  | { ok: true; finalUrl: string; status: number; contentType: string; body: string }
  | { ok: false; reason: SafeFetchFailure; status?: number }

function contentTypeAllowed(fetchKind: SourceCollectionPolicy['fetchKind'], contentType: string): boolean {
  const mediaType = contentType.split(';', 1)[0].trim().toLowerCase()
  if (fetchKind === 'manual') return false
  if (fetchKind === 'html') return mediaType === 'text/html' || mediaType === 'application/xhtml+xml' || mediaType === 'application/xml' || mediaType === 'text/xml'
  if (fetchKind === 'rss') return ['application/rss+xml', 'application/atom+xml', 'application/xml', 'text/xml'].includes(mediaType)
  return ['application/feed+json', 'application/json'].includes(mediaType)
}

async function readBoundedBody(response: Response, maximumBytes: number): Promise<string | null> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > maximumBytes) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
  } catch {
    await reader.cancel().catch(() => undefined)
    throw new Error('body_read_failed')
  }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  return new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(bytes)
}

function robotsRedirectAllowed(policy: SourceCollectionPolicy, url: URL): boolean {
  return url.protocol === 'https:' && !url.username && !url.password && (!url.port || url.port === '443') && policy.approvedHosts.includes(url.hostname.toLowerCase())
}

async function fetchRobotsBody(
  policy: SourceCollectionPolicy,
  sourceUrl: URL,
  fetcher: typeof fetch,
): Promise<{ ok: true; body: string } | { ok: false; reason: SafeFetchFailure }> {
  let currentUrl = new URL('/robots.txt', sourceUrl.origin)

  for (let redirects = 0; redirects <= ROBOTS_MAX_REDIRECTS; redirects += 1) {
    let response: Response
    try {
      response = await fetcher(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(policy.timeoutMs),
        headers: { Accept: 'text/plain' },
      })
    } catch {
      return { ok: false, reason: 'robots_unavailable' }
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('Location')
      await response.body?.cancel().catch(() => undefined)
      if (!location) return { ok: false, reason: 'redirect_location_missing' }
      if (redirects === ROBOTS_MAX_REDIRECTS) return { ok: false, reason: 'redirect_limit' }
      let target: URL
      try { target = new URL(location, currentUrl) } catch { return { ok: false, reason: 'robots_redirect_rejected' } }
      if (!robotsRedirectAllowed(policy, target)) return { ok: false, reason: 'robots_redirect_rejected' }
      target.hash = ''
      currentUrl = target
      continue
    }

    // RFC 9309 permits access when robots.txt is unavailable (4xx); this
    // collector only treats an explicit not-found response as no rules.
    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel().catch(() => undefined)
      return { ok: true, body: '' }
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return { ok: false, reason: 'robots_unavailable' }
    }

    const contentType = response.headers.get('Content-Type') ?? ''
    if (contentType.split(';', 1)[0].trim().toLowerCase() !== 'text/plain') {
      await response.body?.cancel().catch(() => undefined)
      return { ok: false, reason: 'content_type_rejected' }
    }
    const declaredLength = Number(response.headers.get('Content-Length'))
    if (Number.isFinite(declaredLength) && declaredLength > ROBOTS_MAX_BYTES) {
      await response.body?.cancel().catch(() => undefined)
      return { ok: false, reason: 'response_too_large' }
    }
    try {
      const body = await readBoundedBody(response, ROBOTS_MAX_BYTES)
      if (body === null) return { ok: false, reason: 'response_too_large' }
      return { ok: true, body }
    } catch {
      return { ok: false, reason: 'robots_body_read_failed' }
    }
  }

  return { ok: false, reason: 'redirect_limit' }
}

async function robotsAllows(
  policy: SourceCollectionPolicy,
  url: URL,
  fetcher: typeof fetch,
  cache: Map<string, string>,
): Promise<{ ok: true } | { ok: false; reason: SafeFetchFailure }> {
  let body = cache.get(url.hostname)
  if (body === undefined) {
    const loaded = await fetchRobotsBody(policy, url, fetcher)
    if (!loaded.ok) return loaded
    body = loaded.body
    cache.set(url.hostname, body)
  }
  const decision = evaluateRobotsTxt(body, url, 'OppserveBot')
  if (!decision.ok) return { ok: false, reason: 'robots_invalid' }
  return decision.allowed ? { ok: true } : { ok: false, reason: 'robots_disallowed' }
}

export async function fetchApprovedSourcePage(
  policyInput: SourceCollectionPolicy,
  startUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<SafeFetchResult> {
  const policy = sourceCollectionPolicySchema.parse(policyInput)
  if (!policy.enabled || policy.fetchKind === 'manual') return { ok: false, reason: 'policy_disabled' }

  const initialDecision = checkSourceUrl(policy, startUrl)
  if (!initialDecision.allowed) return { ok: false, reason: 'url_rejected' }
  let currentUrl = initialDecision.url
  const robotsCache = new Map<string, string>()

  const initialRobots = await robotsAllows(policy, currentUrl, fetcher, robotsCache)
  if (!initialRobots.ok) return initialRobots

  for (let redirects = 0; redirects <= policy.maxRedirects; redirects += 1) {
    let response: Response
    try {
      response = await fetcher(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(policy.timeoutMs),
        headers: { Accept: 'text/html, application/xhtml+xml, application/rss+xml, application/atom+xml, application/feed+json, application/json, application/xml;q=0.9, */*;q=0.1' },
      })
    } catch {
      return { ok: false, reason: 'http_error' }
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('Location')
      await response.body?.cancel().catch(() => undefined)
      if (!location) return { ok: false, reason: 'redirect_location_missing', status: response.status }
      if (redirects === policy.maxRedirects) return { ok: false, reason: 'redirect_limit', status: response.status }
      let target: URL
      try { target = new URL(location, currentUrl) } catch { return { ok: false, reason: 'url_rejected', status: response.status } }
      const decision = checkSourceUrl(policy, target)
      if (!decision.allowed) return { ok: false, reason: 'url_rejected', status: response.status }
      const targetRobots = await robotsAllows(policy, decision.url, fetcher, robotsCache)
      if (!targetRobots.ok) return targetRobots
      currentUrl = decision.url
      continue
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return { ok: false, reason: 'http_error', status: response.status }
    }
    const contentType = response.headers.get('Content-Type') ?? ''
    if (!contentTypeAllowed(policy.fetchKind, contentType)) {
      await response.body?.cancel().catch(() => undefined)
      return { ok: false, reason: 'content_type_rejected', status: response.status }
    }
    const declaredLength = Number(response.headers.get('Content-Length'))
    if (Number.isFinite(declaredLength) && declaredLength > policy.maxResponseBytes) {
      await response.body?.cancel().catch(() => undefined)
      return { ok: false, reason: 'response_too_large', status: response.status }
    }
    try {
      const body = await readBoundedBody(response, policy.maxResponseBytes)
      if (body === null) return { ok: false, reason: 'response_too_large', status: response.status }
      return { ok: true, finalUrl: currentUrl.toString(), status: response.status, contentType, body }
    } catch {
      return { ok: false, reason: 'body_read_failed', status: response.status }
    }
  }

  return { ok: false, reason: 'redirect_limit' }
}
