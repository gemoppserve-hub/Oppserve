import { sourceCollectionPolicySchema, type SourceCollectionPolicy } from '../../src/domain/source.js'
import type { OpportunityDraftEnv } from '../editorial/opportunity-draft-store.js'
import { extractAnnouncementText } from './announcement-text.js'
import { fetchApprovedSourcePage } from './safe-fetch.js'

/** Transiently fetches one exact page on a source host linked to this card and checks the quote. */
export async function quotesAppearOnLinkedOfficialPage(
  env: OpportunityDraftEnv,
  opportunityId: string,
  pageUrl: string,
  quotes: string[],
  fetcher: typeof fetch = fetch,
): Promise<Set<string>> {
  return (await explainOfficialPageQuoteCheck(env, opportunityId, pageUrl, quotes, fetcher)).verifiedQuotes
}

/** Reports the first verification gate that prevents an external result from being applied. */
export async function explainOfficialPageQuoteCheck(
  env: OpportunityDraftEnv,
  opportunityId: string,
  pageUrl: string,
  quotes: string[],
  fetcher: typeof fetch = fetch,
): Promise<{ verifiedQuotes: Set<string>; reason: 'invalid_url' | 'source_not_linked' | 'unsupported_pdf' | 'source_unavailable' | 'quote_not_found' | null }> {
  let page: URL
  try {
    page = new URL(pageUrl)
    if (page.protocol !== 'https:' || page.username || page.password || (page.port && page.port !== '443') || page.pathname.includes('%')) {
      return { verifiedQuotes: new Set(), reason: 'invalid_url' }
    }
  } catch { return { verifiedQuotes: new Set(), reason: 'invalid_url' } }
  if (!env.CATALOGUE_DB || !quotes.length || quotes.some(quote => !quote.trim() || quote.length > 2_000)) return { verifiedQuotes: new Set(), reason: 'invalid_url' }
  if (!await isOfficialPageLinkedToOpportunity(env, opportunityId, page.toString())) return { verifiedQuotes: new Set(), reason: 'source_not_linked' }
  if (/\.pdf$/i.test(page.pathname)) return { verifiedQuotes: new Set(), reason: 'unsupported_pdf' }
  let hasLinkedHost = false
  let fetchedReadablePage = false
  try {
    const sources = await env.CATALOGUE_DB.prepare(`SELECT s.source_id, s.homepage_url FROM source_opportunities so
      JOIN sources s ON s.source_id = so.source_id WHERE so.opportunity_id = ?`)
      .bind(opportunityId).all<{ source_id: string; homepage_url: string | null }>()
    for (const source of sources.results ?? []) {
      const hosts = new Set<string>()
      if (source.homepage_url) {
        try { hosts.add(new URL(source.homepage_url).hostname.toLowerCase().replace(/^www\./, '')) } catch { /* Ignore invalid saved homepage values. */ }
      }
      const allowedHosts = await env.CATALOGUE_DB.prepare('SELECT hostname FROM source_allowed_hosts WHERE source_id = ?')
        .bind(source.source_id).all<{ hostname: string }>()
      for (const item of allowedHosts.results ?? []) hosts.add(item.hostname.toLowerCase().replace(/^www\./, ''))
      if (!hosts.has(page.hostname.toLowerCase().replace(/^www\./, ''))) continue
      hasLinkedHost = true

      const policy: SourceCollectionPolicy = sourceCollectionPolicySchema.parse({
        sourceId: source.source_id,
        collectionUrl: page.toString(),
        approvedHosts: [page.hostname.toLowerCase()],
        allowedPathPrefixes: [decodeURIComponent(page.pathname) || '/'],
        robotsAllowedPathPrefixes: [decodeURIComponent(page.pathname) || '/'],
        fetchKind: 'html', cadenceMinutes: 60, timeoutMs: 8_000, maxResponseBytes: 1_000_000,
        maxRedirects: 2, enabled: true, robotsReviewedAt: new Date().toISOString(), policyReviewedAt: new Date().toISOString(),
      })
      const fetched = await fetchApprovedSourcePage(policy, page.toString(), fetcher)
      if (!fetched.ok) {
        console.warn('scheduled_quote_source_fetch_rejected', { opportunityId, host: page.hostname, reason: fetched.reason })
        continue
      }
      fetchedReadablePage = true
      const text = await extractAnnouncementText(fetched.body)
      const normalize = (value: string) => value.replace(/\s+/g, ' ').trim()
      const matched = quotes.filter(quote => text.includes(normalize(quote)))
      if (matched.length) return { verifiedQuotes: new Set(matched), reason: null }
    }
  } catch (error) {
    console.warn('scheduled_quote_source_verification_failed', { opportunityId, host: page.hostname, error: error instanceof Error ? error.message : 'unknown_error' })
    return { verifiedQuotes: new Set(), reason: hasLinkedHost ? 'source_unavailable' : 'source_not_linked' }
  }
  return { verifiedQuotes: new Set(), reason: !hasLinkedHost ? 'source_not_linked' : fetchedReadablePage ? 'quote_not_found' : 'source_unavailable' }
}

/** True only when the exact HTTPS page uses a host registered for this card or is already attached as evidence. */
export async function isOfficialPageLinkedToOpportunity(
  env: OpportunityDraftEnv,
  opportunityId: string,
  pageUrl: string,
): Promise<boolean> {
  if (!env.CATALOGUE_DB) return false
  let page: URL
  try {
    page = new URL(pageUrl)
    if (page.protocol !== 'https:' || page.username || page.password || (page.port && page.port !== '443')) return false
  } catch { return false }
  try {
    const sources = await env.CATALOGUE_DB.prepare(`SELECT s.source_id, s.homepage_url FROM source_opportunities so
      JOIN sources s ON s.source_id = so.source_id WHERE so.opportunity_id = ?`)
      .bind(opportunityId).all<{ source_id: string; homepage_url: string | null }>()
    for (const source of sources.results ?? []) {
      if (await env.CATALOGUE_DB.prepare(`SELECT 1 AS linked FROM evidence_observations
        WHERE opportunity_id = ? AND source_id = ? AND lower(page_url) = lower(?) LIMIT 1`)
        .bind(opportunityId, source.source_id, page.toString()).first()) return true
      const hosts = new Set<string>()
      if (source.homepage_url) {
        try { hosts.add(new URL(source.homepage_url).hostname.toLowerCase().replace(/^www\./, '')) } catch { /* Ignore invalid saved homepage values. */ }
      }
      const allowedHosts = await env.CATALOGUE_DB.prepare('SELECT hostname FROM source_allowed_hosts WHERE source_id = ?')
        .bind(source.source_id).all<{ hostname: string }>()
      for (const item of allowedHosts.results ?? []) hosts.add(item.hostname.toLowerCase().replace(/^www\./, ''))
      if (hosts.has(page.hostname.toLowerCase().replace(/^www\./, ''))) return true
    }
  } catch { return false }
  return false
}

export async function quoteAppearsOnLinkedOfficialPage(
  env: OpportunityDraftEnv,
  opportunityId: string,
  pageUrl: string,
  quote: string,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  return (await quotesAppearOnLinkedOfficialPage(env, opportunityId, pageUrl, [quote], fetcher)).has(quote)
}
