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
  if (!env.CATALOGUE_DB || !quotes.length || quotes.some(quote => !quote.trim() || quote.length > 2_000)) return new Set()
  let page: URL
  try {
    page = new URL(pageUrl)
    if (page.protocol !== 'https:' || page.username || page.password || (page.port && page.port !== '443') || page.pathname.includes('%')) return new Set()
  } catch { return new Set() }
  try {
    const sources = await env.CATALOGUE_DB.prepare(`SELECT s.source_id, s.homepage_url FROM source_opportunities so
      JOIN sources s ON s.source_id = so.source_id WHERE so.opportunity_id = ?`)
      .bind(opportunityId).all<{ source_id: string; homepage_url: string | null }>()
    for (const source of sources.results ?? []) {
      const hosts = new Set<string>()
      if (source.homepage_url) {
        try { hosts.add(new URL(source.homepage_url).hostname.toLowerCase()) } catch { /* Ignore invalid saved homepage values. */ }
      }
      const allowedHosts = await env.CATALOGUE_DB.prepare('SELECT hostname FROM source_allowed_hosts WHERE source_id = ?')
        .bind(source.source_id).all<{ hostname: string }>()
      for (const item of allowedHosts.results ?? []) hosts.add(item.hostname.toLowerCase())
      if (!hosts.has(page.hostname.toLowerCase())) continue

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
      const text = await extractAnnouncementText(fetched.body)
      const normalize = (value: string) => value.replace(/\s+/g, ' ').trim()
      const matched = quotes.filter(quote => text.includes(normalize(quote)))
      if (matched.length) return new Set(matched)
    }
  } catch (error) {
    console.warn('scheduled_quote_source_verification_failed', { opportunityId, host: page.hostname, error: error instanceof Error ? error.message : 'unknown_error' })
    return new Set()
  }
  return new Set()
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
