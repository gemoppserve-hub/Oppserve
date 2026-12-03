import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { fingerprintSourceCandidate, sourceCandidateSchema, type SourceCandidate } from '../../src/domain/candidate.js'
import { checkSourceUrl, type SourceCollectionPolicy } from '../../src/domain/source.js'

const MAX_PAGE_BYTES = 2_000_000
const MAX_LINKS = 50
const MAX_SITEMAP_URLS = 50
const sitemapParser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: true,
  ignoreDeclaration: true,
  ignorePiTags: true,
  processEntities: false,
  maxNestedTags: 32,
  isArray: name => name === 'url' || name === 'sitemap',
})

export interface DiscoveredSourceHost {
  hostname: string
  homepageUrl: string
}

export type HtmlSourceParseResult =
  | { ok: true; parserKind: 'html'; candidates: SourceCandidate[]; hosts: DiscoveredSourceHost[]; sitemaps: string[]; skippedCount: number; truncated: boolean }
  | { ok: false; reason: 'invalid_source_url' | 'source_too_large' | 'invalid_sitemap' | 'unsupported_xml' }

interface AnchorRecord { href: string; text: string; title: string }

const GENERIC_PAGE_SEGMENTS = new Set([
  'about', 'about-us', 'who-we-are', 'our-story', 'our-mission', 'mission', 'team', 'our-team', 'people',
  'contact', 'contact-us', 'privacy', 'privacy-policy', 'terms', 'terms-of-use', 'cookies', 'accessibility',
  'careers', 'jobs', 'vacancies', 'login', 'sign-in', 'account', 'search', 'sitemap',
])
const GENERIC_NAVIGATION_LABELS = new Set([
  'about', 'about us', 'who we are', 'our story', 'our mission', 'our team', 'contact', 'contact us',
  'privacy', 'privacy policy', 'terms', 'terms of use', 'cookies', 'accessibility', 'careers', 'jobs', 'home', 'sitemap',
])

function isGenericSitePage(url: URL, label: string): boolean {
  const segments = url.pathname.split('/').filter(Boolean).map(segment => {
    try { return decodeURIComponent(segment).toLocaleLowerCase('en').replace(/\.(?:html?|php)$/i, '') }
    catch { return segment.toLocaleLowerCase('en') }
  })
  const normalizedLabel = label.toLocaleLowerCase('en').replace(/\s+/g, ' ').trim()
  return segments.length === 0 || segments.some(segment => GENERIC_PAGE_SEGMENTS.has(segment)) ||
    GENERIC_NAVIGATION_LABELS.has(normalizedLabel)
}

function cleanText(value: string, maximumLength: number): string {
  const withoutControls = Array.from(value, character => {
    const codePoint = character.codePointAt(0) ?? 0
    return codePoint < 32 || codePoint === 127 ? ' ' : character
  }).join('')
  return Array.from(withoutControls.replace(/\s+/g, ' ').trim()).slice(0, maximumLength).join('')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sitemapLocations(body: string): { ok: true; kind: 'urlset' | 'sitemapindex'; locations: string[] } | { ok: false; reason: 'invalid_sitemap' | 'unsupported_xml' } {
  try {
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(body) || XMLValidator.validate(body) !== true) return { ok: false, reason: 'invalid_sitemap' }
  } catch { return { ok: false, reason: 'invalid_sitemap' } }
  let parsed: unknown
  try { parsed = sitemapParser.parse(body) } catch { return { ok: false, reason: 'invalid_sitemap' } }
  if (!isRecord(parsed)) return { ok: false, reason: 'unsupported_xml' }
  const root = isRecord(parsed.urlset) ? parsed.urlset : isRecord(parsed.sitemapindex) ? parsed.sitemapindex : null
  if (!root) return { ok: false, reason: 'unsupported_xml' }
  const rows = Array.isArray(root.url) ? root.url : Array.isArray(root.sitemap) ? root.sitemap : []
  const locations = rows.flatMap(row => {
    if (!isRecord(row) || typeof row.loc !== 'string') return []
    return [row.loc.trim()]
  }).filter(Boolean)
  return { ok: true, kind: isRecord(parsed.urlset) ? 'urlset' : 'sitemapindex', locations }
}

function safePublicHttpsUrl(raw: string, base: URL): URL | null {
  try {
    const url = new URL(raw, base)
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') ||
      url.hostname === 'localhost' || url.hostname.endsWith('.local') || /^\d+(?:\.\d+){3}$/.test(url.hostname) || url.hostname.includes(':')) return null
    url.hash = ''
    return url.toString().length <= 2_048 ? url : null
  } catch { return null }
}

function titleFromUrl(url: URL): string {
  const segment = url.pathname.split('/').filter(Boolean).at(-1)?.replace(/\.[a-z0-9]{1,8}$/i, '') ?? ''
  let decoded = segment.replace(/[-_]+/g, ' ')
  try { decoded = decodeURIComponent(decoded) } catch { /* Keep the safe encoded segment. */ }
  const readable = cleanText(decoded, 180)
  return readable.length >= 4 ? readable : `Source page at ${url.hostname}`
}

async function buildCandidate(input: {
  sourceId: string
  sourcePageUrl: string
  itemUrl: string
  title: string
  summary: string | null
  observedAt: string
}): Promise<SourceCandidate | null> {
  const title = cleanText(input.title, 240)
  if (title.length < 4) return null
  let fingerprint: string
  try {
    fingerprint = await fingerprintSourceCandidate({ sourceId: input.sourceId, itemUrl: input.itemUrl, externalIdentifier: null, title })
  } catch { return null }
  const parsed = sourceCandidateSchema.safeParse({
    sourceId: input.sourceId,
    sourcePageUrl: input.sourcePageUrl,
    itemUrl: input.itemUrl,
    externalIdentifier: null,
    title,
    summary: input.summary,
    excerpt: input.summary ?? title,
    parserKind: 'html',
    publishedAt: null,
    observedAt: input.observedAt,
    fingerprint,
  })
  return parsed.success ? parsed.data : null
}

function isSitemap(body: string, contentType: string): boolean {
  return /(?:application|text)\/(?:xml|sitemap\+xml)/i.test(contentType) || /^\s*<\?xml\b/i.test(body) || /<\s*(?:urlset|sitemapindex)\b/i.test(body)
}

/** Extracts short page metadata and exact URLs from a reviewed listing page or sitemap. */
export async function parseHtmlSource(input: {
  body: string
  contentType: string
  sourceId: string
  sourcePageUrl: string
  policy: SourceCollectionPolicy
  observedAt: string
}): Promise<HtmlSourceParseResult> {
  let sourceUrl: URL
  try { sourceUrl = new URL(input.sourcePageUrl) } catch { return { ok: false, reason: 'invalid_source_url' } }
  if (sourceUrl.protocol !== 'https:' || sourceUrl.username || sourceUrl.password || !checkSourceUrl(input.policy, sourceUrl).allowed) {
    return { ok: false, reason: 'invalid_source_url' }
  }
  if (new TextEncoder().encode(input.body).byteLength > MAX_PAGE_BYTES) return { ok: false, reason: 'source_too_large' }

  const links: AnchorRecord[] = []
  const hosts = new Map<string, DiscoveredSourceHost>()
  let description = ''
  const activeAnchors: AnchorRecord[] = []

  if (isSitemap(input.body, input.contentType)) {
    const parsed = sitemapLocations(input.body)
    if (!parsed.ok) return parsed
    if (parsed.kind === 'sitemapindex') {
      const sitemaps = parsed.locations.slice(0, 3).flatMap(raw => {
        const target = safePublicHttpsUrl(raw, sourceUrl)
        return target && checkSourceUrl(input.policy, target).allowed ? [target.toString()] : []
      })
      return { ok: true, parserKind: 'html', candidates: [], hosts: [], sitemaps, skippedCount: parsed.locations.length - sitemaps.length, truncated: parsed.locations.length > 3 }
    }
    for (const raw of parsed.locations.slice(0, MAX_SITEMAP_URLS)) {
      const target = safePublicHttpsUrl(raw, sourceUrl)
      if (!target) continue
      if (!checkSourceUrl(input.policy, target).allowed) {
        if (!input.policy.approvedHosts.includes(target.hostname.toLowerCase())) registerDiscoveredHost(hosts, target)
        continue
      }
      if (isGenericSitePage(target, '')) continue
      links.push({ href: target.toString(), text: titleFromUrl(target), title: '' })
    }
    const candidates: SourceCandidate[] = []
    for (const link of links.slice(0, MAX_LINKS)) {
      const target = new URL(link.href)
      const candidate = await buildCandidate({
        sourceId: input.sourceId, sourcePageUrl: sourceUrl.toString(), itemUrl: target.toString(),
        title: link.text, summary: null, observedAt: input.observedAt,
      })
      if (candidate) candidates.push(candidate)
    }
    return {
      ok: true,
      parserKind: 'html',
      candidates,
      hosts: [...hosts.values()],
      sitemaps: [],
      skippedCount: Math.max(0, parsed.locations.length - links.length) + links.slice(0, MAX_LINKS).length - candidates.length,
      truncated: parsed.locations.length > MAX_SITEMAP_URLS || links.length > MAX_LINKS,
    }
  }

  const rewriter = new HTMLRewriter()
    .on('meta[name="description"]', { element(element) { description ||= element.getAttribute('content') ?? '' } })
    .on('meta[property="og:description"]', { element(element) { description ||= element.getAttribute('content') ?? '' } })
    .on('a[href]', {
      element(element) {
        const anchor: AnchorRecord = { href: element.getAttribute('href') ?? '', text: '', title: element.getAttribute('title') ?? '' }
        activeAnchors.push(anchor)
        element.onEndTag(() => {
          const index = activeAnchors.lastIndexOf(anchor)
          if (index >= 0) activeAnchors.splice(index, 1)
          if (links.length < MAX_LINKS + 1) links.push(anchor)
        })
      },
      text(chunk) {
        for (const anchor of activeAnchors) if (anchor.text.length < 500) anchor.text += chunk.text
      },
    })
  try { await rewriter.transform(new Response(input.body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })).text() }
  catch { return { ok: false, reason: 'unsupported_xml' } }
  description = cleanText(description, 1_200)

  const candidates: SourceCandidate[] = []
  let skippedCount = 0
  const uniqueUrls = new Set<string>()
  for (const link of links.slice(0, MAX_LINKS)) {
    const target = safePublicHttpsUrl(link.href, sourceUrl)
    const anchorText = cleanText(link.text || link.title, 240)
    if (!target || uniqueUrls.has(target.toString())) { skippedCount += 1; continue }
    uniqueUrls.add(target.toString())
    if (isGenericSitePage(target, anchorText)) { skippedCount += 1; continue }
    if (!checkSourceUrl(input.policy, target).allowed) {
      if (!input.policy.approvedHosts.includes(target.hostname.toLowerCase())) registerDiscoveredHost(hosts, target)
      // Keep the externally linked opportunity reviewable; its domain remains only a suggestion.
      if (!anchorText || /^(read more|learn more|more|here|details?)$/i.test(anchorText)) { skippedCount += 1; continue }
    }
    const candidate = await buildCandidate({
      sourceId: input.sourceId,
      sourcePageUrl: sourceUrl.toString(),
      itemUrl: target.toString(),
      title: anchorText.length >= 4 ? anchorText : titleFromUrl(target),
      summary: description || null,
      observedAt: input.observedAt,
    })
    if (!candidate) { skippedCount += 1; continue }
    candidates.push(candidate)
  }
  return {
    ok: true,
    parserKind: 'html',
    candidates,
    hosts: [...hosts.values()],
    sitemaps: [],
    skippedCount,
    truncated: links.length > MAX_LINKS,
  }
}

export function getDiscoveredSourceHost(rawUrl: string, approvedHosts: string[]): DiscoveredSourceHost | null {
  let target: URL
  try { target = new URL(rawUrl) } catch { return null }
  const hostname = target.hostname.toLowerCase()
  if (approvedHosts.includes(hostname) || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(hostname) ||
    /(?:facebook|instagram|linkedin|twitter|x|youtube|youtu\.be|tiktok|wikipedia|google|apple)\./i.test(hostname)) return null
  return { hostname, homepageUrl: `https://${hostname}/` }
}

function registerDiscoveredHost(hosts: Map<string, DiscoveredSourceHost>, target: URL): void {
  const discovered = getDiscoveredSourceHost(target.toString(), [])
  if (discovered) hosts.set(discovered.hostname, discovered)
}
