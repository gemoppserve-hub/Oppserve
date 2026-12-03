import type { SourceCollectionPolicy } from '../../src/domain/source.js'
import { loadTrustedSourcePolicy, type SourcePolicyStoreEnv } from './source-policy-store.js'
import { fetchApprovedSourcePage, type SafeFetchFailure } from './safe-fetch.js'
import { parseJsonFeed, type JsonFeedParseResult } from './json-feed-parser.js'
import { parseXmlFeed, type FeedParseResult } from './xml-feed-parser.js'
import { getDiscoveredSourceHost, parseHtmlSource } from './html-source-parser.js'
import {
  finishSourceFetchRun,
  persistSourceCandidates,
  startSourceFetchRun,
  type SourceCandidateStoreEnv,
  type SourceRunFailure,
} from './candidate-store.js'

export type SourceCollectionEnv = SourcePolicyStoreEnv & SourceCandidateStoreEnv

export type SourceCollectionResult =
  | { ok: true; runId: string; discovered: number; added: number; duplicate: number; skipped: number }
  | { ok: false; reason: string; runId?: string }

function currentUtcSeconds(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function countBounded(value: number): number {
  return Math.max(0, Math.min(500, Math.trunc(value)))
}

function isBlockedFetch(reason: SafeFetchFailure): boolean {
  return ['policy_disabled', 'url_rejected', 'redirect_limit', 'robots_redirect_rejected', 'robots_disallowed', 'robots_invalid'].includes(reason)
}

type FeedParseFailureReason = Extract<FeedParseResult | JsonFeedParseResult, { ok: false }>['reason']

function feedParseFailure(reason: FeedParseFailureReason): SourceRunFailure {
  return reason
}

async function finishFailedRun(
  env: SourceCollectionEnv,
  runId: string,
  sourceId: string,
  reason: SourceRunFailure,
  state: 'blocked' | 'failed',
  counts: { itemsSeen?: number; itemsSkipped?: number; responseStatus?: number | null } = {},
): Promise<SourceCollectionResult> {
  const finished = await finishSourceFetchRun(env, {
    runId,
    sourceId,
    finishedAt: currentUtcSeconds(),
    state,
    itemsSeen: countBounded(counts.itemsSeen ?? 0),
    candidatesAdded: 0,
    itemsSkipped: countBounded(counts.itemsSkipped ?? 0),
    responseStatus: counts.responseStatus ?? null,
    failureCode: reason,
  })
  return finished.ok
    ? { ok: false, reason, runId }
    : { ok: false, reason: 'run_finalize_failed', runId }
}

/** Runs one reviewed source. It does not schedule scans or publish discovered candidates. */
export async function collectConfiguredSource(
  env: SourceCollectionEnv,
  sourceId: string,
  fetcher: typeof fetch = fetch,
  options: { allowEarlyRun?: boolean } = {},
): Promise<SourceCollectionResult> {
  const loaded = await loadTrustedSourcePolicy(env, sourceId)
  if (!loaded.ok) return { ok: false, reason: loaded.reason }
  const policy: SourceCollectionPolicy = loaded.policy
  const startedAt = currentUtcSeconds()
  const started = await startSourceFetchRun(env, sourceId, startedAt, options.allowEarlyRun === true)
  if (!started.ok) return { ok: false, reason: started.reason }
  const runId = started.runId

  if (policy.fetchKind !== 'rss' && policy.fetchKind !== 'api' && policy.fetchKind !== 'html') {
    return finishFailedRun(env, runId, sourceId, 'unsupported_fetch_kind', 'blocked')
  }

  const fetched = await fetchApprovedSourcePage(policy, policy.collectionUrl, fetcher)
  if (!fetched.ok) {
    return finishFailedRun(
      env,
      runId,
      sourceId,
      fetched.reason,
      isBlockedFetch(fetched.reason) ? 'blocked' : 'failed',
      { responseStatus: fetched.status ?? null },
    )
  }

  const observedAt = currentUtcSeconds()
  let parsed: FeedParseResult | JsonFeedParseResult | Awaited<ReturnType<typeof parseHtmlSource>>
  if (policy.fetchKind === 'api') {
    parsed = await parseJsonFeed({ body: fetched.body, sourceId, sourcePageUrl: fetched.finalUrl, observedAt })
  } else if (policy.fetchKind === 'rss') {
    parsed = await parseXmlFeed({
      body: fetched.body,
      format: 'rss',
      sourceId,
      sourcePageUrl: fetched.finalUrl,
      observedAt,
    })
  } else {
    parsed = await parseHtmlSource({
      body: fetched.body,
      contentType: fetched.contentType,
      sourceId,
      sourcePageUrl: fetched.finalUrl,
      policy,
      observedAt,
    })
  }
  if (policy.fetchKind === 'rss' && !parsed.ok && parsed.reason === 'wrong_feed_format') {
    parsed = await parseXmlFeed({
      body: fetched.body,
      format: 'atom',
      sourceId,
      sourcePageUrl: fetched.finalUrl,
      observedAt,
    })
  }
  if (!parsed.ok) {
    if (parsed.reason === 'source_too_large' || parsed.reason === 'invalid_sitemap' || parsed.reason === 'unsupported_xml') {
      return finishFailedRun(env, runId, sourceId, parsed.reason === 'source_too_large' ? 'feed_too_large' : 'wrong_feed_format', 'failed', { responseStatus: fetched.status })
    }
    return finishFailedRun(env, runId, sourceId, feedParseFailure(parsed.reason), 'failed', { responseStatus: fetched.status })
  }

  if ('sitemaps' in parsed && parsed.sitemaps.length > 0) {
    const indexed = parsed
    const nestedCandidates = [] as typeof indexed.candidates
    const nestedHosts = new Map(indexed.hosts.map(host => [host.hostname, host]))
    let nestedSkipped = indexed.skippedCount
    for (const sitemapUrl of indexed.sitemaps.slice(0, 3)) {
      const childPage = await fetchApprovedSourcePage(policy, sitemapUrl, fetcher)
      if (!childPage.ok) { nestedSkipped += 1; continue }
      const childParsed = await parseHtmlSource({
        body: childPage.body,
        contentType: childPage.contentType,
        sourceId,
        sourcePageUrl: childPage.finalUrl,
        policy,
        observedAt,
      })
      if (!childParsed.ok || childParsed.sitemaps.length > 0) { nestedSkipped += 1; continue }
      nestedCandidates.push(...childParsed.candidates.slice(0, Math.max(0, 50 - nestedCandidates.length)))
      for (const host of childParsed.hosts) nestedHosts.set(host.hostname, host)
      nestedSkipped += childParsed.skippedCount
    }
    parsed = {
      ok: true,
      parserKind: 'html',
      candidates: nestedCandidates,
      hosts: [...nestedHosts.values()],
      sitemaps: [],
      skippedCount: nestedSkipped,
      truncated: indexed.truncated || nestedCandidates.length >= 50,
    }
  }

  const persisted = await persistSourceCandidates(env, runId, policy, parsed.candidates, currentUtcSeconds())
  if (!persisted.ok) {
    return finishFailedRun(env, runId, sourceId, 'database_error', 'failed', {
      itemsSeen: parsed.candidates.length + parsed.skippedCount,
      itemsSkipped: parsed.skippedCount,
      responseStatus: fetched.status,
    })
  }

  const discoveredHosts = new Map<string, { hostname: string; homepageUrl: string }>()
  if ('hosts' in parsed) for (const host of parsed.hosts) discoveredHosts.set(host.hostname, host)
  for (const candidate of parsed.candidates) {
    if (candidate.itemUrl) {
      const host = getDiscoveredSourceHost(candidate.itemUrl, policy.approvedHosts)
      if (host) discoveredHosts.set(host.hostname, host)
    }
  }
  if (discoveredHosts.size) {
    await persistDiscoveredHosts(env, {
      referringSourceId: sourceId,
      referringPageUrl: fetched.finalUrl,
      hosts: [...discoveredHosts.values()],
      discoveredAt: observedAt,
    })
  }

  const finished = await finishSourceFetchRun(env, {
    runId,
    sourceId,
    finishedAt: currentUtcSeconds(),
    state: 'succeeded',
    itemsSeen: countBounded(parsed.candidates.length + parsed.skippedCount + persisted.ignored),
    candidatesAdded: persisted.added,
    itemsSkipped: countBounded(parsed.skippedCount + persisted.ignored),
    responseStatus: fetched.status,
    failureCode: null,
  })
  if (!finished.ok) return { ok: false, reason: 'run_finalize_failed', runId }

  return {
    ok: true,
    runId,
    discovered: parsed.candidates.length,
    added: persisted.added,
    duplicate: persisted.ignored,
    skipped: parsed.skippedCount,
  }
}

async function persistDiscoveredHosts(env: SourceCollectionEnv, input: {
  referringSourceId: string
  referringPageUrl: string
  hosts: Array<{ hostname: string; homepageUrl: string }>
  discoveredAt: string
}): Promise<void> {
  if (!env.CATALOGUE_DB) return
  for (const host of input.hosts.slice(0, 20)) {
    const sourceId = await discoverySourceId(host.hostname)
    const eventId = crypto.randomUUID()
    try {
      await env.CATALOGUE_DB.batch([
        env.CATALOGUE_DB.prepare(`
          INSERT OR IGNORE INTO sources (source_id, name, homepage_url, source_category, trust_state, added_by, enabled, created_at)
          VALUES (?, ?, ?, 'other', 'suggested', 'discovery_job', 0, ?)
        `).bind(sourceId, host.hostname, host.homepageUrl, input.discoveredAt),
        env.CATALOGUE_DB.prepare(`
          INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
          SELECT ?, NULL, 'source_domain_discovered', 'source', ?, json_object('hostname', ?, 'referring_source_id', ?, 'referring_page_url', ?), ?
          WHERE EXISTS (
            SELECT 1 FROM sources
            WHERE source_id = ? AND homepage_url = ? AND trust_state = 'suggested'
              AND added_by = 'discovery_job' AND created_at = ?
          )
            AND NOT EXISTS (
              SELECT 1 FROM administrative_audit
              WHERE action = 'source_domain_discovered' AND target_type = 'source'
                AND target_id = ? AND occurred_at = ?
            )
        `).bind(
          eventId, sourceId, host.hostname, input.referringSourceId, input.referringPageUrl, input.discoveredAt,
          sourceId, host.homepageUrl, input.discoveredAt, sourceId, input.discoveredAt,
        ),
      ])
    } catch {
      // Discovery is advisory; a source suggestion failure must not discard opportunity candidates.
    }
  }
}

async function discoverySourceId(hostname: string): Promise<string> {
  const bytes = new TextEncoder().encode(hostname.toLowerCase())
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const suffix = [...new Uint8Array(digest)].slice(0, 16).map(value => value.toString(16).padStart(2, '0')).join('')
  return `discovered-${suffix}`
}
