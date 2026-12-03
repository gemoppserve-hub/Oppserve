import { evaluateRobotsTxt } from './robots.js'

const MAX_ROBOTS_BYTES = 64 * 1024
const MAX_HOME_BYTES = 256 * 1024
const TIMEOUT_MS = 8_000

export type DiscoveredCollectionEndpoint = {
  url: string
  fetchKind: 'rss' | 'api' | 'html'
  discoveredFrom: 'robots_sitemap' | 'html_alternate' | 'common_path_probe'
  robotsAllowed: boolean | null
}

export type PolicyDiscoveryResult =
  | { ok: true; endpoints: DiscoveredCollectionEndpoint[]; notice: string | null; homepageAllowed: boolean }
  | { ok: false; reason: 'invalid_homepage' | 'robots_unavailable' | 'robots_disallowed' | 'homepage_unavailable' | 'redirect_rejected' | 'response_too_large' }

function safeUrl(value: string, origin: string): URL | null {
  try {
    const url = new URL(value, origin)
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || url.origin !== origin) return null
    url.hash = ''
    return url
  } catch { return null }
}

async function readLimited(response: Response, maximum: number): Promise<string | null> {
  const declaredLength = Number(response.headers.get('Content-Length'))
  if (Number.isFinite(declaredLength) && declaredLength > maximum) {
    await response.body?.cancel().catch(() => undefined)
    return null
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maximum) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
  } catch {
    await reader.cancel().catch(() => undefined)
    return null
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  return new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(bytes)
}

async function getSameHost(url: URL, expectedOrigin: string, maximum: number): Promise<{ status: number; contentType: string; body: string } | 'redirect_rejected' | 'unavailable' | 'too_large'> {
  let current = url
  for (let redirect = 0; redirect <= 2; redirect += 1) {
    let response: Response
    try {
      response = await fetch(current, {
        method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Accept: 'text/plain, text/html, application/xhtml+xml, application/rss+xml, application/atom+xml, application/feed+json, application/xml;q=0.9' },
      })
    } catch { return 'unavailable' }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('Location')
      await response.body?.cancel().catch(() => undefined)
      if (!location || redirect === 2) return 'redirect_rejected'
      const target = safeUrl(location, current.origin)
      if (!target || target.origin !== expectedOrigin) return 'redirect_rejected'
      current = target
      continue
    }
    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel().catch(() => undefined)
      return { status: response.status, contentType: response.headers.get('Content-Type') ?? '', body: '' }
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return 'unavailable'
    }
    const body = await readLimited(response, maximum)
    if (body === null) return 'too_large'
    return { status: response.status, contentType: response.headers.get('Content-Type') ?? '', body }
  }
  return 'redirect_rejected'
}

function parseLinkAttributes(tag: string): Record<string, string> {
  const attributes: Record<string, string> = {}
  const pattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g
  for (const match of tag.matchAll(pattern)) attributes[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? ''
  return attributes
}

function parseAlternateFeeds(html: string, homepage: URL): DiscoveredCollectionEndpoint[] {
  const endpoints: DiscoveredCollectionEndpoint[] = []
  for (const match of html.matchAll(/<link\b[^>]{0,2048}>/gi)) {
    const attributes = parseLinkAttributes(match[0])
    const rel = (attributes.rel ?? '').toLowerCase().split(/\s+/)
    if (!rel.includes('alternate') || !attributes.href) continue
    const mediaType = (attributes.type ?? '').split(';', 1)[0].trim().toLowerCase()
    const fetchKind = mediaType === 'application/rss+xml' || mediaType === 'application/atom+xml' ? 'rss'
      : mediaType === 'application/feed+json' ? 'api' : null
    if (!fetchKind) continue
    const url = safeUrl(attributes.href, homepage.origin)
    if (!url) continue
    endpoints.push({ url: url.toString(), fetchKind, discoveredFrom: 'html_alternate', robotsAllowed: null })
  }
  return endpoints
}

/**
 * Suggests exact feed and sitemap URLs from an already registered source.
 * Suggestions are transient and never approve a path or turn collection on.
 */
export async function discoverSourceCollectionEndpoints(homepageUrl: string): Promise<PolicyDiscoveryResult> {
  let homepage: URL
  try {
    homepage = new URL(homepageUrl)
    if (homepage.protocol !== 'https:' || homepage.username || homepage.password ||
      (homepage.port && homepage.port !== '443') || homepage.hostname === 'localhost' || homepage.hostname.endsWith('.local')) {
      return { ok: false, reason: 'invalid_homepage' }
    }
  } catch { return { ok: false, reason: 'invalid_homepage' } }
  const origin = homepage.origin
  const robotsUrl = new URL('/robots.txt', origin)
  const robotsResponse = await getSameHost(robotsUrl, origin, MAX_ROBOTS_BYTES)
  if (robotsResponse === 'redirect_rejected') return { ok: false, reason: 'redirect_rejected' }
  if (robotsResponse === 'too_large') return { ok: false, reason: 'response_too_large' }
  if (robotsResponse === 'unavailable' || (robotsResponse.status !== 404 && robotsResponse.status !== 410 && !robotsResponse.contentType.toLowerCase().startsWith('text/plain'))) {
    return { ok: false, reason: 'robots_unavailable' }
  }
  const robots = robotsResponse.status === 404 || robotsResponse.status === 410 ? '' : robotsResponse.body
  const homepageDecision = evaluateRobotsTxt(robots, homepage, 'OppserveBot')
  if (!homepageDecision.ok) return { ok: false, reason: 'robots_unavailable' }

  const endpoints = new Map<string, DiscoveredCollectionEndpoint>()
  for (const line of robots.split(/\r?\n/)) {
    const match = line.match(/^\s*sitemap\s*:\s*(\S+)\s*$/i)
    if (!match) continue
    const url = safeUrl(match[1], origin)
    if (!url) continue
    const decision = evaluateRobotsTxt(robots, url, 'OppserveBot')
    if (!decision.ok) continue
    endpoints.set(url.toString(), {
      url: url.toString(), fetchKind: 'html', discoveredFrom: 'robots_sitemap', robotsAllowed: decision.allowed,
    })
  }

  if (![...endpoints.values()].some(endpoint => endpoint.discoveredFrom === 'robots_sitemap' && endpoint.robotsAllowed)) {
    for (const path of ['/sitemap.xml', '/sitemap_index.xml']) {
      const url = safeUrl(path, origin)
      if (!url) continue
      const decision = evaluateRobotsTxt(robots, url, 'OppserveBot')
      if (!decision.ok || !decision.allowed) continue
      const response = await getSameHost(url, origin, MAX_ROBOTS_BYTES)
      if (response === 'redirect_rejected' || response === 'unavailable' || response === 'too_large' ||
        response.status === 404 || response.status === 410) continue
      const looksLikeSitemap = /(?:application|text)\/(?:xml|sitemap\+xml)/i.test(response.contentType) ||
        /<\s*(?:urlset|sitemapindex)\b/i.test(response.body)
      if (!looksLikeSitemap) continue
      endpoints.set(url.toString(), {
        url: url.toString(), fetchKind: 'html', discoveredFrom: 'common_path_probe', robotsAllowed: true,
      })
      break
    }
  }

  if (!homepageDecision.allowed) {
    const allowedSitemaps = [...endpoints.values()].filter(endpoint => endpoint.robotsAllowed)
    return {
      ok: true,
      endpoints: allowedSitemaps,
      homepageAllowed: false,
      notice: allowedSitemaps.length
        ? 'The homepage path is disallowed, so only sitemap endpoints with permitted paths are shown.'
        : 'robots.txt disallows the homepage and no permitted sitemap was declared.',
    }
  }

  const homepageResponse = await getSameHost(homepage, origin, MAX_HOME_BYTES)
  if (homepageResponse === 'redirect_rejected') return { ok: false, reason: 'redirect_rejected' }
  if (homepageResponse === 'too_large') return { ok: false, reason: 'response_too_large' }
  if (homepageResponse === 'unavailable' || homepageResponse.status === 404 || homepageResponse.status === 410) return { ok: false, reason: 'homepage_unavailable' }
  if (!/^(text\/html|application\/xhtml\+xml)(?:;|$)/i.test(homepageResponse.contentType.trim())) {
    return { ok: true, endpoints: [...endpoints.values()], notice: 'The homepage is not HTML; only robots.txt sitemap declarations were checked.', homepageAllowed: true }
  }
  for (const candidate of parseAlternateFeeds(homepageResponse.body, homepage)) {
    const decision = evaluateRobotsTxt(robots, new URL(candidate.url), 'OppserveBot')
    candidate.robotsAllowed = decision.ok ? decision.allowed : null
    endpoints.set(candidate.url, candidate)
  }
  return {
    ok: true,
    endpoints: [...endpoints.values()].slice(0, 12),
    notice: endpoints.size ? null : 'No feed or sitemap declaration was found on this homepage or in robots.txt.',
    homepageAllowed: true,
  }
}
