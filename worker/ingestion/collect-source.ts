import type { SourceCollectionPolicy } from '../../src/domain/source.js'
import { loadTrustedSourcePolicy, type SourcePolicyStoreEnv } from './source-policy-store.js'
import { fetchApprovedSourcePage, type SafeFetchFailure } from './safe-fetch.js'
import { parseJsonFeed, type JsonFeedParseResult } from './json-feed-parser.js'
import { parseXmlFeed, type FeedParseResult } from './xml-feed-parser.js'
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

  if (policy.fetchKind !== 'rss' && policy.fetchKind !== 'api') {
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
  let parsed: FeedParseResult | JsonFeedParseResult
  if (policy.fetchKind === 'api') {
    parsed = await parseJsonFeed({ body: fetched.body, sourceId, sourcePageUrl: fetched.finalUrl, observedAt })
  } else {
    parsed = await parseXmlFeed({
      body: fetched.body,
      format: 'rss',
      sourceId,
      sourcePageUrl: fetched.finalUrl,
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
    return finishFailedRun(env, runId, sourceId, feedParseFailure(parsed.reason), 'failed', { responseStatus: fetched.status })
  }

  const persisted = await persistSourceCandidates(env, runId, policy, parsed.candidates, currentUtcSeconds())
  if (!persisted.ok) {
    return finishFailedRun(env, runId, sourceId, 'database_error', 'failed', {
      itemsSeen: parsed.candidates.length + parsed.skippedCount,
      itemsSkipped: parsed.skippedCount,
      responseStatus: fetched.status,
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
