import { checkSourceUrl, sourceCollectionPolicySchema, type SourceCollectionPolicy } from '../../src/domain/source.js'

export interface SourcePolicyStoreEnv {
  CATALOGUE_DB?: D1Database
}

export type SourcePolicyLoadResult =
  | { ok: true; policy: SourceCollectionPolicy }
  | { ok: false; reason: 'database_unavailable' | 'source_not_collectable' | 'invalid_policy' | 'database_error' }

type PolicyRow = {
  source_id: string
  collection_url: string
  fetch_kind: string
  cadence_minutes: number
  timeout_ms: number
  max_response_bytes: number
  max_redirects: number
  enabled: number
  robots_reviewed_at: string | null
  policy_reviewed_at: string | null
}

/** Loads only an enabled policy belonging to a trusted and enabled source. */
export async function loadTrustedSourcePolicy(
  env: SourcePolicyStoreEnv,
  sourceId: string,
): Promise<SourcePolicyLoadResult> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(sourceId)) return { ok: false, reason: 'source_not_collectable' }

  try {
    const db = env.CATALOGUE_DB
    const row = await db.prepare(`
      SELECT p.source_id, p.collection_url, p.fetch_kind, p.cadence_minutes, p.timeout_ms,
        p.max_response_bytes, p.max_redirects, p.enabled,
        p.robots_reviewed_at, p.policy_reviewed_at
      FROM source_collection_policies p
      JOIN sources s ON s.source_id = p.source_id
      WHERE p.source_id = ? AND p.enabled = 1
        AND s.enabled = 1 AND s.trust_state = 'trusted'
      LIMIT 1
    `).bind(sourceId).first<PolicyRow>()
    if (!row) return { ok: false, reason: 'source_not_collectable' }

    const [hosts, allowedPaths, robotsAllowedPaths] = await Promise.all([
      db.prepare('SELECT hostname FROM source_allowed_hosts WHERE source_id = ? ORDER BY hostname').bind(sourceId).all<{ hostname: string }>(),
      db.prepare('SELECT path_prefix FROM source_allowed_paths WHERE source_id = ? ORDER BY path_prefix').bind(sourceId).all<{ path_prefix: string }>(),
      db.prepare('SELECT path_prefix FROM source_robots_allowed_paths WHERE source_id = ? ORDER BY path_prefix').bind(sourceId).all<{ path_prefix: string }>(),
    ])

    const parsed = sourceCollectionPolicySchema.safeParse({
      sourceId: row.source_id,
      collectionUrl: row.collection_url,
      approvedHosts: (hosts.results ?? []).map(item => item.hostname),
      allowedPathPrefixes: (allowedPaths.results ?? []).map(item => item.path_prefix),
      robotsAllowedPathPrefixes: (robotsAllowedPaths.results ?? []).map(item => item.path_prefix),
      fetchKind: row.fetch_kind,
      cadenceMinutes: row.cadence_minutes,
      timeoutMs: row.timeout_ms,
      maxResponseBytes: row.max_response_bytes,
      maxRedirects: row.max_redirects,
      enabled: row.enabled === 1,
      robotsReviewedAt: row.robots_reviewed_at,
      policyReviewedAt: row.policy_reviewed_at,
    })
    if (!parsed.success) return { ok: false, reason: 'invalid_policy' }
    if (!checkSourceUrl(parsed.data, parsed.data.collectionUrl).allowed) return { ok: false, reason: 'invalid_policy' }
    return { ok: true, policy: parsed.data }
  } catch {
    return { ok: false, reason: 'database_error' }
  }
}
