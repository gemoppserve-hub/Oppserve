import { checkSourceUrl, sourceCollectionPolicySchema } from '../../src/domain/source.js'
import { discoverSourceCollectionEndpoints } from './discover-source-policy.js'

export interface ScheduledSourceSetupEnv {
  CATALOGUE_DB?: D1Database
  SOURCE_COLLECTION_ENABLED?: string
}

const MAX_NEW_SOURCE_POLICIES_PER_RUN = 3
const SOURCE_SETUP_RETRY_COOLDOWN_DAYS = 7

/** Auto-configure only already-trusted sources; endpoint discovery stays same-origin and robots-aware. */
export async function configureTrustedSourceNetwork(env: ScheduledSourceSetupEnv, now = new Date()): Promise<{ configured: number; skipped: number }> {
  if (env.SOURCE_COLLECTION_ENABLED !== 'enabled' || !env.CATALOGUE_DB || !Number.isFinite(now.getTime())) return { configured: 0, skipped: 0 }
  const db = env.CATALOGUE_DB
  const retryBefore = new Date(now.getTime() - SOURCE_SETUP_RETRY_COOLDOWN_DAYS * 86_400_000)
    .toISOString().replace(/\.\d{3}Z$/, 'Z')
  try {
    const control = await db.prepare(`
      SELECT enabled FROM operational_feature_controls WHERE feature_key = 'source_collection' LIMIT 1
    `).first<{ enabled: number }>()
    if (control?.enabled !== 1) return { configured: 0, skipped: 0 }
  } catch {
    // A missing migration or database problem must never enable a source implicitly.
    return { configured: 0, skipped: 0 }
  }
  const sources = await db.prepare(`
    SELECT s.source_id, s.homepage_url FROM sources s
    LEFT JOIN source_collection_policies p ON p.source_id = s.source_id
    WHERE s.trust_state = 'trusted' AND s.homepage_url IS NOT NULL
      AND p.source_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM administrative_audit a
        WHERE a.target_type = 'source' AND a.target_id = s.source_id
          AND a.action = 'source_monitor_setup_failed'
          AND datetime(a.occurred_at) > datetime(?)
      )
    ORDER BY s.trust_rating DESC, s.created_at, s.source_id LIMIT ?
  `).bind(retryBefore, MAX_NEW_SOURCE_POLICIES_PER_RUN).all<{ source_id: string; homepage_url: string }>()
  let configured = 0
  let skipped = 0

  for (const source of sources.results ?? []) {
    const recordSetupFailure = async (reason: string) => {
      skipped++
      try {
        await db.prepare(`INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
          VALUES (?, NULL, 'source_monitor_setup_failed', 'source', ?, json_object('reason', ?), ?)`)
          .bind(crypto.randomUUID(), source.source_id, reason, now.toISOString().replace(/\.\d{3}Z$/, 'Z')).run()
      } catch { /* A failed diagnostic write must not stop other trusted source setup attempts. */ }
    }
    const discovery = await discoverSourceCollectionEndpoints(source.homepage_url)
    if (!discovery.ok) { await recordSetupFailure(discovery.reason); continue }
    const permitted = discovery.endpoints.filter(endpoint => endpoint.robotsAllowed === true)
    const endpoint = permitted.find(item => item.fetchKind === 'rss' || item.fetchKind === 'api')
      ?? permitted.find(item => item.discoveredFrom === 'robots_sitemap' || item.discoveredFrom === 'common_path_probe')
      ?? (discovery.homepageAllowed ? {
        url: source.homepage_url,
        fetchKind: 'html' as const,
        robotsAllowed: true,
      } : null)
    if (!endpoint) { await recordSetupFailure('no_permitted_source_page'); continue }

    const endpointUrl = new URL(endpoint.url)
    const at = now.toISOString().replace(/\.\d{3}Z$/, 'Z')
    const policy = sourceCollectionPolicySchema.safeParse({
      sourceId: source.source_id,
      collectionUrl: endpointUrl.toString(),
      approvedHosts: [endpointUrl.hostname.toLowerCase()],
      allowedPathPrefixes: ['/'],
      robotsAllowedPathPrefixes: ['/'],
      fetchKind: endpoint.fetchKind,
      cadenceMinutes: 1440,
      timeoutMs: 10_000,
      maxResponseBytes: 524_288,
      maxRedirects: 2,
      enabled: true,
      policyReviewedAt: at,
      robotsReviewedAt: at,
    })
    if (!policy.success || !checkSourceUrl(policy.data, policy.data.collectionUrl).allowed) {
      await recordSetupFailure('source_setup_invalid')
      continue
    }

    const eventId = crypto.randomUUID()
    try {
      const writes = await db.batch([
        db.prepare(`UPDATE sources SET enabled = 1 WHERE source_id = ? AND trust_state = 'trusted'`).bind(source.source_id),
        db.prepare(`INSERT INTO source_collection_policies (
          source_id, collection_url, fetch_kind, cadence_minutes, timeout_ms, max_response_bytes, max_redirects,
          enabled, robots_reviewed_at, policy_reviewed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        ON CONFLICT(source_id) DO UPDATE SET collection_url = excluded.collection_url, fetch_kind = excluded.fetch_kind,
          cadence_minutes = excluded.cadence_minutes, timeout_ms = excluded.timeout_ms,
          max_response_bytes = excluded.max_response_bytes, max_redirects = excluded.max_redirects,
          enabled = 0, robots_reviewed_at = excluded.robots_reviewed_at, policy_reviewed_at = excluded.policy_reviewed_at`)
          .bind(source.source_id, policy.data.collectionUrl, policy.data.fetchKind, policy.data.cadenceMinutes,
            policy.data.timeoutMs, policy.data.maxResponseBytes, policy.data.maxRedirects, at, at),
        db.prepare(`DELETE FROM source_allowed_hosts WHERE source_id = ?`).bind(source.source_id),
        db.prepare(`DELETE FROM source_allowed_paths WHERE source_id = ?`).bind(source.source_id),
        db.prepare(`DELETE FROM source_robots_allowed_paths WHERE source_id = ?`).bind(source.source_id),
        ...policy.data.approvedHosts.map(host => db.prepare(`INSERT INTO source_allowed_hosts (source_id, hostname) VALUES (?, ?)`).bind(source.source_id, host)),
        ...policy.data.allowedPathPrefixes.map(path => db.prepare(`INSERT INTO source_allowed_paths (source_id, path_prefix) VALUES (?, ?)`).bind(source.source_id, path)),
        ...policy.data.robotsAllowedPathPrefixes.map(path => db.prepare(`INSERT INTO source_robots_allowed_paths (source_id, path_prefix) VALUES (?, ?)`).bind(source.source_id, path)),
        db.prepare(`UPDATE source_collection_policies SET enabled = 1 WHERE source_id = ? AND EXISTS (
          SELECT 1 FROM sources WHERE source_id = ? AND trust_state = 'trusted' AND enabled = 1)`)
          .bind(source.source_id, source.source_id),
        db.prepare(`INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
          VALUES (?, NULL, 'trusted_source_auto_configured', 'source', ?, json_object('collection_url', ?, 'fetch_kind', ?), ?)`)
          .bind(eventId, source.source_id, policy.data.collectionUrl, policy.data.fetchKind, at),
      ])
      if (writes[0]?.meta.changes === 1 && writes[1]?.success && writes[8]?.meta.changes === 1 && writes.at(-1)?.success) configured++
      else await recordSetupFailure('source_setup_failed')
    } catch { await recordSetupFailure('source_setup_failed') }
  }
  return { configured, skipped }
}
