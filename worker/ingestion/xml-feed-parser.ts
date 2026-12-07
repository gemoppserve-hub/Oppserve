import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { sourceCandidateSchema, fingerprintSourceCandidate, type SourceCandidate } from '../../src/domain/candidate.js'

const MAX_FEED_BYTES = 512 * 1024
const MAX_CANDIDATES = 50

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  ignoreDeclaration: true,
  ignorePiTags: true,
  processEntities: false,
  maxNestedTags: 64,
  isArray: tagName => tagName === 'item' || tagName === 'entry',
})

export type FeedParseResult =
  | { ok: true; parserKind: 'rss' | 'atom'; candidates: SourceCandidate[]; skippedCount: number; truncated: boolean }
  | { ok: false; reason: 'invalid_source_url' | 'feed_too_large' | 'doctype_forbidden' | 'invalid_xml' | 'wrong_feed_format' }

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function own(value: unknown, key: string): unknown {
  return isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined
}

function decodeBuiltInXmlEntities(value: string): string {
  return value
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[name] ?? _)
    .replace(/&#(x[\da-f]+|\d+);/gi, (entity, code: string) => {
      const numeric = code[0].toLowerCase() === 'x' ? Number.parseInt(code.slice(1), 16) : Number.parseInt(code, 10)
      if (!Number.isInteger(numeric) || numeric < 0 || numeric > 0x10ffff || (numeric >= 0xd800 && numeric <= 0xdfff)) return entity
      return String.fromCodePoint(numeric)
    })
}

function flattenText(value: unknown, depth = 0): string {
  if (depth > 64 || value === null || value === undefined) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map(item => flattenText(item, depth + 1)).join(' ')
  if (!isRecord(value)) return ''
  const directText = own(value, '#text')
  if (directText !== undefined) return flattenText(directText, depth + 1)
  return Object.entries(value)
    .filter(([key]) => !key.startsWith('@_') && key !== '?xml')
    .map(([, child]) => flattenText(child, depth + 1))
    .filter(Boolean)
    .join(' ')
}

function cleanText(value: unknown, maximumLength: number): string {
  const decoded = decodeBuiltInXmlEntities(flattenText(value))
  // eslint-disable-next-line no-control-regex -- remove XML-illegal control characters from feed text.
  const plain = decoded.replace(/<[^>]*>/g, ' ').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ').replace(/\s+/g, ' ').trim()
  return Array.from(plain).slice(0, maximumLength).join('')
}

function asItems(value: unknown): UnknownRecord[] {
  const values = Array.isArray(value) ? value : [value]
  return values.filter(isRecord)
}

function atomAlternateLink(value: unknown, feedUrl: URL): string | null {
  const links = Array.isArray(value) ? value : [value]
  for (const link of links) {
    const href = own(link, '@_href')
    const rel = own(link, '@_rel')
    if (typeof href !== 'string' || (typeof rel === 'string' && rel !== 'alternate')) continue
    try {
      const resolved = new URL(href, feedUrl)
      if (resolved.protocol === 'https:' && !resolved.username && !resolved.password && resolved.toString().length <= 2_048) return resolved.toString()
    } catch { /* Ignore malformed links; the candidate can still be reviewed. */ }
  }
  return null
}

function rssLink(value: unknown, feedUrl: URL): string | null {
  const raw = cleanText(value, 2_048)
  if (!raw) return null
  try {
    const resolved = new URL(raw, feedUrl)
    return resolved.protocol === 'https:' && !resolved.username && !resolved.password && resolved.toString().length <= 2_048
      ? resolved.toString()
      : null
  } catch { return null }
}

function feedTimestamp(value: unknown): string | null {
  const raw = cleanText(value, 120)
  if (!raw) return null
  const timestamp = Date.parse(raw)
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString().replace(/\.\d{3}Z$/, 'Z') : null
}

/** Parses RSS 2.x or Atom into bounded, review-only candidates. It never follows item links. */
export async function parseXmlFeed(input: {
  body: string
  format: 'rss' | 'atom'
  sourceId: string
  sourcePageUrl: string
  observedAt: string
}): Promise<FeedParseResult> {
  let sourcePageUrl: URL
  try { sourcePageUrl = new URL(input.sourcePageUrl) } catch { return { ok: false, reason: 'invalid_source_url' } }
  if (sourcePageUrl.protocol !== 'https:' || sourcePageUrl.username || sourcePageUrl.password || sourcePageUrl.toString().length > 2_048) {
    return { ok: false, reason: 'invalid_source_url' }
  }
  if (new TextEncoder().encode(input.body).byteLength > MAX_FEED_BYTES) return { ok: false, reason: 'feed_too_large' }
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(input.body)) return { ok: false, reason: 'doctype_forbidden' }
  try {
    if (XMLValidator.validate(input.body) !== true) return { ok: false, reason: 'invalid_xml' }
  } catch { return { ok: false, reason: 'invalid_xml' } }

  let parsed: unknown
  try { parsed = parser.parse(input.body) } catch { return { ok: false, reason: 'invalid_xml' } }
  if (!isRecord(parsed)) return { ok: false, reason: 'wrong_feed_format' }

  let entries: UnknownRecord[]
  if (input.format === 'rss') {
    const rssRoot = own(parsed, 'rss') ?? own(parsed, 'RDF')
    if (!isRecord(rssRoot)) return { ok: false, reason: 'wrong_feed_format' }
    const channel = own(rssRoot, 'channel')
    entries = asItems(own(channel, 'item') ?? own(rssRoot, 'item'))
  } else {
    const atomRoot = own(parsed, 'feed')
    if (!isRecord(atomRoot)) return { ok: false, reason: 'wrong_feed_format' }
    entries = asItems(own(atomRoot, 'entry'))
  }

  const candidates: SourceCandidate[] = []
  let skippedCount = 0
  for (const entry of entries.slice(0, MAX_CANDIDATES)) {
    const title = cleanText(own(entry, 'title'), 240)
    if (title.length < 4) { skippedCount += 1; continue }

    const summary = cleanText(
      own(entry, 'description') ?? own(entry, 'summary') ?? own(entry, 'content') ?? own(entry, 'encoded'),
      1_200,
    ) || null
    const itemUrl = input.format === 'atom'
      ? atomAlternateLink(own(entry, 'link'), sourcePageUrl)
      : rssLink(own(entry, 'link'), sourcePageUrl)
    const rawIdentifier = cleanText(own(entry, 'guid') ?? own(entry, 'id'), 301)
    const publishedAt = feedTimestamp(input.format === 'atom'
      ? own(entry, 'published') ?? own(entry, 'updated')
      : own(entry, 'pubDate') ?? own(entry, 'date'))
    const externalIdentifier = rawIdentifier.length <= 300 ? rawIdentifier || null : null
    let fingerprint: string
    try { fingerprint = await fingerprintSourceCandidate({ sourceId: input.sourceId, itemUrl, externalIdentifier, title }) }
    catch { skippedCount += 1; continue }
    const candidate = sourceCandidateSchema.safeParse({
      sourceId: input.sourceId,
      sourcePageUrl: sourcePageUrl.toString(),
      itemUrl,
      externalIdentifier,
      title,
      summary,
      excerpt: summary ?? title,
      parserKind: input.format,
      publishedAt,
      observedAt: input.observedAt,
      fingerprint,
    })
    if (!candidate.success) { skippedCount += 1; continue }
    candidates.push(candidate.data)
  }

  return {
    ok: true,
    parserKind: input.format,
    candidates,
    skippedCount: skippedCount + Math.max(0, entries.length - MAX_CANDIDATES),
    truncated: entries.length > MAX_CANDIDATES,
  }
}
