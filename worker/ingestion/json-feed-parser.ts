import { sourceCandidateSchema, fingerprintSourceCandidate, type SourceCandidate } from '../../src/domain/candidate.js'

const MAX_FEED_BYTES = 512 * 1024
const MAX_CANDIDATES = 50
const JSON_FEED_VERSIONS = new Set(['https://jsonfeed.org/version/1', 'https://jsonfeed.org/version/1.1'])

export type JsonFeedParseResult =
  | { ok: true; parserKind: 'json_api'; candidates: SourceCandidate[]; skippedCount: number; truncated: boolean }
  | { ok: false; reason: 'invalid_source_url' | 'feed_too_large' | 'wrong_feed_format' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanText(value: unknown, maximumLength: number): string {
  if (typeof value !== 'string') return ''
  return Array.from(value
    .replace(/<[^>]*>/g, ' ')
    // eslint-disable-next-line no-control-regex -- remove XML-illegal control characters found in HTML-bearing feed text.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()).slice(0, maximumLength).join('')
}

function safeItemUrl(value: unknown, feedUrl: URL): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const url = new URL(value, feedUrl)
    return url.protocol === 'https:' && !url.username && !url.password && url.toString().length <= 2_048
      ? url.toString()
      : null
  } catch { return null }
}

/** Parses JSON Feed 1.x into bounded, review-only candidates. It never follows item links. */
export async function parseJsonFeed(input: {
  body: string
  sourceId: string
  sourcePageUrl: string
  observedAt: string
}): Promise<JsonFeedParseResult> {
  let sourcePageUrl: URL
  try { sourcePageUrl = new URL(input.sourcePageUrl) } catch { return { ok: false, reason: 'invalid_source_url' } }
  if (sourcePageUrl.protocol !== 'https:' || sourcePageUrl.username || sourcePageUrl.password || sourcePageUrl.toString().length > 2_048) {
    return { ok: false, reason: 'invalid_source_url' }
  }
  if (new TextEncoder().encode(input.body).byteLength > MAX_FEED_BYTES) return { ok: false, reason: 'feed_too_large' }

  let parsed: unknown
  try { parsed = JSON.parse(input.body) } catch { return { ok: false, reason: 'wrong_feed_format' } }
  if (!isRecord(parsed) || typeof parsed.version !== 'string' || !JSON_FEED_VERSIONS.has(parsed.version) || !Array.isArray(parsed.items)) {
    return { ok: false, reason: 'wrong_feed_format' }
  }

  const candidates: SourceCandidate[] = []
  let skippedCount = 0
  for (const rawItem of parsed.items.slice(0, MAX_CANDIDATES)) {
    if (!isRecord(rawItem)) { skippedCount += 1; continue }
    const title = cleanText(rawItem.title, 240)
    if (title.length < 4) { skippedCount += 1; continue }

    // Ignore content_html and other markup fields; candidates store only short text excerpts.
    const summary = cleanText(rawItem.content_text, 1_200) || cleanText(rawItem.summary, 1_200) || null
    const itemUrl = safeItemUrl(rawItem.url ?? rawItem.external_url, sourcePageUrl)
    const rawIdentifier = cleanText(rawItem.id, 301)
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
      parserKind: 'json_api',
      publishedAt: typeof rawItem.date_published === 'string' ? normalizePublishedAt(rawItem.date_published) : null,
      observedAt: input.observedAt,
      fingerprint,
    })
    if (!candidate.success) { skippedCount += 1; continue }
    candidates.push(candidate.data)
  }

  return {
    ok: true,
    parserKind: 'json_api',
    candidates,
    skippedCount: skippedCount + Math.max(0, parsed.items.length - MAX_CANDIDATES),
    truncated: parsed.items.length > MAX_CANDIDATES,
  }
}

function normalizePublishedAt(value: string): string | null {
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString().replace(/\.\d{3}Z$/, 'Z') : null
}
