import { z } from 'zod'
import type { SourceCategory } from '../../src/domain/source.js'

export interface CandidateReviewEnv {
  CATALOGUE_DB?: D1Database
}

const candidateIdSchema = z.string().regex(/^candidate-[a-f0-9]{64}$/)
const reviewerIdSchema = z.string().trim().min(1).max(128)
const cursorSchema = z.object({ trustRating: z.number().int().min(1).max(5), observedAt: z.string().min(20).max(40), candidateId: candidateIdSchema }).strict()

export type CandidateReviewRow = {
  candidateId: string
  sourceId: string
  sourceName: string
  sourceCategory: SourceCategory
  sourcePageUrl: string
  itemUrl: string | null
  title: string
  summary: string | null
  excerpt: string
  parserKind: 'rss' | 'atom' | 'json_api' | 'html'
  publishedAt: string | null
  sourceTrustRating: number
  observedAt: string
  createdAt: string
  aiExtraction: {
    providerId: string
    modelId: string
    reportedTokens: number | null
    updatedAt: string
    result: Record<string, unknown>
  } | null
  aiProcessingState: 'queued' | 'processing' | 'ready_for_review' | 'failed' | null
  aiProcessingError: string | null
  possibleDuplicates: Array<{
    candidateId: string; sourceName: string; observedAt: string; matchReason: 'exact_title' | 'exact_item_url'
    existingOpportunity?: { opportunityId: string; title: string; editorialState: 'draft' | 'in_review' | 'published' }
  }>
  possibleOpportunityMatches: Array<{ opportunityId: string; title: string; organizer: string; editorialState: 'draft' | 'in_review' | 'published'; updatedAt: string }>
}

export type CandidateQueueResult =
  | { ok: true; items: CandidateReviewRow[]; nextCursor: { trustRating: number; observedAt: string; candidateId: string } | null; olderCount: number }
  | { ok: false; reason: 'database_unavailable' | 'invalid_cursor' | 'database_error' }

export type CandidateReviewResult =
  | { ok: true }
  | { ok: false; reason: 'database_unavailable' | 'invalid_review' | 'candidate_not_reviewable_or_unauthorized' | 'database_error' }

export type CandidatePromotionResult =
  | { ok: true; opportunityId: string }
  | { ok: false; reason: 'database_unavailable' | 'invalid_candidate' | 'candidate_not_promotable' | 'database_error' }

export type EditorialDraftRow = {
  opportunityId: string
  title: string
  organizer: string
  summary: string
  sourceId: string
  sourceName: string
  sourceUrl: string
  createdAt: string
}

export async function listEditorialDrafts(env: CandidateReviewEnv, limit = 50): Promise<{ ok: true; items: EditorialDraftRow[] } | { ok: false; reason: 'database_unavailable' | 'database_error' }> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  try {
    const result = await env.CATALOGUE_DB.prepare(`
      SELECT o.opportunity_id, o.title, o.organizer, o.summary, s.source_id, s.name AS source_name,
        s.homepage_url, o.created_at
      FROM opportunities o
      JOIN source_opportunities so ON so.opportunity_id = o.opportunity_id
      JOIN sources s ON s.source_id = so.source_id
      WHERE o.editorial_state IN ('draft', 'in_review')
      ORDER BY o.updated_at DESC, o.opportunity_id ASC
      LIMIT ?
    `).bind(Math.max(1, Math.min(100, Math.trunc(limit)))).all<{
      opportunity_id: string; title: string; organizer: string; summary: string
      source_id: string; source_name: string; homepage_url: string | null; created_at: string
    }>()
    return { ok: true, items: (result.results ?? []).map(row => ({
      opportunityId: row.opportunity_id,
      title: row.title,
      organizer: row.organizer,
      summary: row.summary,
      sourceId: row.source_id,
      sourceName: row.source_name,
      sourceUrl: row.homepage_url ?? '',
      createdAt: row.created_at,
    })) }
  } catch { return { ok: false, reason: 'database_error' } }
}

/** Creates an internal incomplete draft and marks its source candidate as promoted atomically. */
export async function promoteSourceCandidateToDraft(
  env: CandidateReviewEnv,
  input: { candidateId: string; reviewerStaffPrincipalId: string; opportunityId: string; evidenceId: string; claimPrefix: string; createdAt: string },
): Promise<CandidatePromotionResult> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  const candidateId = candidateIdSchema.safeParse(input.candidateId)
  const reviewerId = reviewerIdSchema.safeParse(input.reviewerStaffPrincipalId)
  if (!candidateId.success || !reviewerId.success ||
    !/^opp-[a-f0-9]{32}$/.test(input.opportunityId) || !/^evidence-[a-f0-9]{32}$/.test(input.evidenceId) ||
    !/^claim-opp-[a-f0-9]{32}$/.test(input.claimPrefix) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(input.createdAt)) {
    return { ok: false, reason: 'invalid_candidate' }
  }

  const db = env.CATALOGUE_DB
  const id = input.opportunityId
  const prefix = input.claimPrefix
  const eventId = crypto.randomUUID()
  const now = input.createdAt
  const summaryFallback = 'Draft summary requires editorial completion. Verify the opportunity details against the official source before publication.'
  try {
    const results = await db.batch([
      db.prepare(`
        INSERT INTO opportunities (
          opportunity_id, title, organizer, opportunity_type, summary, location_mode, location_label,
          open_state, editorial_state, record_mode, featured, created_at, updated_at, checked_at, published_at
        )
        SELECT ?, c.title, s.name, 'other',
          CASE WHEN length(trim(COALESCE(c.summary, ''))) >= 30 THEN substr(trim(c.summary), 1, 1200)
            ELSE ? END,
          'unknown', 'Needs editorial review', 'unknown', 'draft', 'illustrative', 0, ?, ?, NULL, NULL
        FROM source_candidates c JOIN sources s ON s.source_id = c.source_id
        WHERE c.candidate_id = ? AND c.review_state = 'needs_review' AND s.trust_state = 'trusted'
      `).bind(id, summaryFallback, now, now, candidateId.data),
      db.prepare(`
        INSERT INTO evidence_observations (
          evidence_id, opportunity_id, source_id, field_path, authority_role, page_url, excerpt, observed_at,
          extraction_method, confidence, review_state
        )
        SELECT ?, ?, c.source_id, 'other',
          CASE WHEN s.source_category = 'aggregator_newsletter' THEN 'discovery' ELSE 'unknown' END,
          c.source_page_url, c.excerpt,
          c.observed_at, CASE WHEN c.parser_kind IN ('rss', 'atom', 'json_api') THEN 'structured' ELSE 'heuristic' END,
          0.4, 'unreviewed'
        FROM source_candidates c JOIN sources s ON s.source_id = c.source_id
        WHERE c.candidate_id = ? AND c.review_state = 'needs_review'
          AND EXISTS (SELECT 1 FROM opportunities o WHERE o.opportunity_id = ? AND o.editorial_state = 'draft')
      `).bind(input.evidenceId, id, candidateId.data, id),
      db.prepare(`
        INSERT INTO source_opportunities (source_id, opportunity_id)
        SELECT c.source_id, ? FROM source_candidates c
        WHERE c.candidate_id = ? AND c.review_state = 'needs_review'
          AND EXISTS (SELECT 1 FROM opportunities o WHERE o.opportunity_id = ? AND o.editorial_state = 'draft')
      `).bind(id, candidateId.data, id),
      ...([
        ['event_date', 'unclear'], ['deadline', 'unclear'], ['eligibility', 'not_stated'], ['fee', 'unclear'], ['funding', 'unclear'],
      ] as const).map(([kind, state]) => db.prepare(`
        INSERT INTO opportunity_claims (claim_id, opportunity_id, claim_kind, state, display_label, summary)
        SELECT ?, ?, ?, ?, 'Needs editor review', 'Not reviewed yet.'
        WHERE EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND editorial_state = 'draft')
      `).bind(`${prefix}-${kind}`, id, kind, state, id)),
      db.prepare(`
        UPDATE source_candidates SET review_state = 'promoted', reviewed_by = ?, reviewed_at = ?, promoted_opportunity_id = ?
        WHERE candidate_id = ? AND review_state = 'needs_review'
          AND EXISTS (SELECT 1 FROM staff_access a WHERE a.staff_principal_id = ? AND a.active = 1 AND a.role IN ('editor', 'administrator'))
      `).bind(reviewerId.data, now, id, candidateId.data, reviewerId.data),
      db.prepare(`
        INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
        SELECT ?, ?, 'candidate_promoted_to_draft', 'opportunity', ?, json_object('source_candidate_id', ?), ?
        WHERE changes() = 1
      `).bind(eventId, reviewerId.data, id, candidateId.data, now),
    ])
    const updateIndex = results.length - 2
    const auditIndex = results.length - 1
    if (results[0].meta.changes !== 1 || results[1].meta.changes !== 1 || results[2].meta.changes !== 1 ||
      results.slice(3, updateIndex).some(result => result.meta.changes !== 1)) {
      return { ok: false, reason: 'candidate_not_promotable' }
    }
    if (results[updateIndex]?.meta.changes !== 1) return { ok: false, reason: 'candidate_not_promotable' }
    if (results[auditIndex]?.meta.changes !== 1) return { ok: false, reason: 'database_error' }
    return { ok: true, opportunityId: id }
  } catch { return { ok: false, reason: 'database_error' } }
}

/** Internal editor query. A public route must authenticate and authorize before calling this store. */
export async function listSourceCandidatesForReview(
  env: CandidateReviewEnv,
  input: { limit?: number; cursor?: { trustRating: number; observedAt: string; candidateId: string } | null; includeOlder?: boolean; now?: string } = {},
): Promise<CandidateQueueResult> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  const limit = input.limit ?? 25
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) return { ok: false, reason: 'invalid_cursor' }
  const cursor = input.cursor == null ? null : cursorSchema.safeParse(input.cursor)
  if (cursor && !cursor.success) return { ok: false, reason: 'invalid_cursor' }

  try {
    const value = cursor && cursor.success ? cursor.data : null
    const now = input.now ?? new Date().toISOString()
    const olderCutoff = new Date(Date.parse(now) - 180 * 86_400_000).toISOString().slice(0, 10)
    const futureYears = Array.from({ length: 6 }, (_, index) => String(Number(now.slice(0, 4)) + index + 1))
    const futureYearSql = futureYears.map(() => "instr(COALESCE(c.title, '') || ' ' || COALESCE(c.summary, '') || ' ' || c.excerpt, ?) > 0").join(' OR ')
    const futureDeadlineSql = "COALESCE(json_extract(ai.result_json, '$.dates.deadline') = 'iso_date' AND date(json_extract(ai.result_json, '$.suggestion.deadline.values[0].text')) >= date(?), 0)"
    const futureEventSql = "COALESCE(json_extract(ai.result_json, '$.dates.eventDate') = 'iso_date' AND date(json_extract(ai.result_json, '$.suggestion.eventDate.values[0].text')) >= date(?), 0)"
    const pastDeadlineSql = "COALESCE(json_extract(ai.result_json, '$.dates.deadline') = 'iso_date' AND date(json_extract(ai.result_json, '$.suggestion.deadline.values[0].text')) < date(?), 0)"
    const pastEventSql = "COALESCE(json_extract(ai.result_json, '$.dates.eventDate') = 'iso_date' AND date(json_extract(ai.result_json, '$.suggestion.eventDate.values[0].text')) < date(?), 0)"
    const staleDateSql = `(${pastDeadlineSql} OR (${pastEventSql} AND NOT ${futureDeadlineSql}))`
    const freshCandidateSql = `(date(COALESCE(c.published_at, c.observed_at)) >= date(?) OR (${futureYearSql}) OR ${futureDeadlineSql} OR ${futureEventSql}) AND NOT ${staleDateSql}`
    const freshnessBindings = [olderCutoff, ...futureYears, now.slice(0, 10), now.slice(0, 10), now.slice(0, 10), now.slice(0, 10), now.slice(0, 10)]
    const olderCount = input.includeOlder ? 0 : (await env.CATALOGUE_DB.prepare(`
      SELECT count(*) AS count FROM source_candidates c
      JOIN sources s ON s.source_id = c.source_id
      LEFT JOIN source_candidate_ai_jobs ai ON ai.candidate_id = c.candidate_id
      WHERE c.review_state = 'needs_review' AND NOT (${freshCandidateSql})
        AND NOT EXISTS (SELECT 1 FROM source_candidate_ai_triage hidden WHERE hidden.candidate_id = c.candidate_id AND hidden.outcome IN ('auto_published', 'draft_created', 'suppressed'))
    `).bind(...freshnessBindings).first<{ count: number }>())?.count ?? 0
    const freshnessClause = input.includeOlder ? '' : `AND (${freshCandidateSql})`
    const queueFreshnessBindings = input.includeOlder ? [] : freshnessBindings
    const result = await env.CATALOGUE_DB.prepare(`
      SELECT c.candidate_id, c.source_id, s.name AS source_name, s.source_category, s.trust_rating,
        c.source_page_url, c.item_url, c.title, c.summary, c.excerpt,
        c.parser_kind, c.published_at, c.observed_at, c.created_at,
        ai.state AS ai_state, ai.provider_id AS ai_provider_id, ai.model_id AS ai_model_id,
        ai.result_json AS ai_result_json, ai.usage_units AS ai_usage_units,
        ai.updated_at AS ai_updated_at, ai.last_error AS ai_last_error,
        triage.decision_json AS ai_decision_json
      FROM source_candidates c
      JOIN sources s ON s.source_id = c.source_id
      LEFT JOIN source_candidate_ai_jobs ai ON ai.candidate_id = c.candidate_id
      LEFT JOIN source_candidate_ai_triage triage ON triage.candidate_id = c.candidate_id
      WHERE c.review_state = 'needs_review'
        AND NOT EXISTS (SELECT 1 FROM source_candidate_ai_triage hidden WHERE hidden.candidate_id = c.candidate_id AND hidden.outcome IN ('auto_published', 'draft_created', 'suppressed'))
        ${freshnessClause}
        AND (? IS NULL OR s.trust_rating < ? OR (s.trust_rating = ? AND (c.observed_at < ? OR (c.observed_at = ? AND c.candidate_id < ?))))
      ORDER BY s.trust_rating DESC, c.observed_at DESC, c.candidate_id DESC
      LIMIT ?
    `).bind(...queueFreshnessBindings, value?.trustRating ?? null, value?.trustRating ?? null, value?.trustRating ?? null,
      value?.observedAt ?? null, value?.observedAt ?? null, value?.candidateId ?? null, limit + 1)
      .all<{
        candidate_id: string
        source_id: string
        source_name: string
        source_category: SourceCategory
        trust_rating: number
        source_page_url: string
        item_url: string | null
        title: string
        summary: string | null
        excerpt: string
        parser_kind: CandidateReviewRow['parserKind']
        published_at: string | null
        observed_at: string
        created_at: string
        ai_state: CandidateReviewRow['aiProcessingState']
        ai_provider_id: string | null
        ai_model_id: string | null
        ai_result_json: string | null
        ai_usage_units: number | null
        ai_updated_at: string | null
        ai_last_error: string | null
        ai_decision_json: string | null
      }>()
    const rows = result.results ?? []
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit).map(row => ({
      candidateId: row.candidate_id,
      sourceId: row.source_id,
      sourceName: row.source_name,
      sourceCategory: row.source_category,
      sourceTrustRating: row.trust_rating,
      sourcePageUrl: row.source_page_url,
      itemUrl: row.item_url,
      title: row.title,
      summary: row.summary,
      excerpt: row.excerpt,
      parserKind: row.parser_kind,
      publishedAt: row.published_at,
      observedAt: row.observed_at,
      createdAt: row.created_at,
      aiExtraction: parseCandidateAiExtraction(row),
      aiProcessingState: row.ai_state,
      aiProcessingError: row.ai_last_error,
      possibleDuplicates: [] as CandidateReviewRow['possibleDuplicates'],
      possibleOpportunityMatches: [] as CandidateReviewRow['possibleOpportunityMatches'],
    }))
    const duplicateHints = new Map<string, Map<string, CandidateReviewRow['possibleDuplicates'][number]>>()
    const addHint = (candidateId: string, match: CandidateReviewRow['possibleDuplicates'][number]) => {
      const matches = duplicateHints.get(candidateId) ?? new Map<string, CandidateReviewRow['possibleDuplicates'][number]>()
      const existing = matches.get(match.candidateId)
      if (!existing || match.matchReason === 'exact_item_url') matches.set(match.candidateId, match)
      duplicateHints.set(candidateId, matches)
    }
    const titleKeys = [...new Set(page.map(item => item.title.trim().toLowerCase()))]
    if (titleKeys.length) {
      const matches = await env.CATALOGUE_DB.prepare(`
        SELECT c.candidate_id, c.source_id, s.name AS source_name, c.title, c.observed_at
        FROM source_candidates c JOIN sources s ON s.source_id = c.source_id
        WHERE c.review_state = 'needs_review' AND lower(trim(c.title)) IN (${titleKeys.map(() => '?').join(', ')})
        ORDER BY c.observed_at DESC, c.candidate_id DESC
        LIMIT 200
      `).bind(...titleKeys).all<{
        candidate_id: string; source_id: string; source_name: string; title: string; observed_at: string
      }>()
      const byTitle = new Map<string, NonNullable<typeof matches.results>>()
      for (const match of matches.results ?? []) {
        const key = match.title.trim().toLowerCase()
        byTitle.set(key, [...(byTitle.get(key) ?? []), match])
      }
      for (const item of page) {
        for (const match of (byTitle.get(item.title.trim().toLowerCase()) ?? [])
          .filter(match => match.candidate_id !== item.candidateId && match.source_id !== item.sourceId)
        ) addHint(item.candidateId, { candidateId: match.candidate_id, sourceName: match.source_name, observedAt: match.observed_at, matchReason: 'exact_title' })
      }
      const opportunityMatches = await env.CATALOGUE_DB.prepare(`
        SELECT opportunity_id, title, organizer, editorial_state, updated_at
        FROM opportunities
        WHERE editorial_state IN ('draft', 'in_review', 'published')
          AND lower(trim(title)) IN (${titleKeys.map(() => '?').join(', ')})
        ORDER BY updated_at DESC, opportunity_id ASC
        LIMIT 200
      `).bind(...titleKeys).all<{
        opportunity_id: string; title: string; organizer: string
        editorial_state: 'draft' | 'in_review' | 'published'; updated_at: string
      }>()
      const opportunitiesByTitle = new Map<string, NonNullable<typeof opportunityMatches.results>>()
      for (const match of opportunityMatches.results ?? []) {
        const key = match.title.trim().toLowerCase()
        opportunitiesByTitle.set(key, [...(opportunitiesByTitle.get(key) ?? []), match])
      }
      for (const item of page) {
        item.possibleOpportunityMatches = (opportunitiesByTitle.get(item.title.trim().toLowerCase()) ?? [])
          .slice(0, 3)
          .map(match => ({
            opportunityId: match.opportunity_id, title: match.title, organizer: match.organizer,
            editorialState: match.editorial_state, updatedAt: match.updated_at,
          }))
      }
    }
    const itemUrls = [...new Set(page.flatMap(item => item.itemUrl ? [item.itemUrl] : []))]
    if (itemUrls.length) {
      const urlMatches = await env.CATALOGUE_DB.prepare(`
        SELECT c.candidate_id, c.item_url, s.name AS source_name, c.observed_at,
          o.opportunity_id, o.title AS opportunity_title, o.editorial_state AS opportunity_state
        FROM source_candidates c JOIN sources s ON s.source_id = c.source_id
        LEFT JOIN opportunities o ON o.opportunity_id = c.promoted_opportunity_id
        WHERE (c.review_state = 'needs_review' OR
          (c.review_state = 'promoted' AND o.editorial_state IN ('draft', 'in_review', 'published')))
          AND c.item_url IN (${itemUrls.map(() => '?').join(', ')})
        ORDER BY c.observed_at DESC, c.candidate_id DESC
        LIMIT 200
      `).bind(...itemUrls).all<{
        candidate_id: string; item_url: string | null; source_name: string; observed_at: string
        opportunity_id: string | null; opportunity_title: string | null; opportunity_state: string | null
      }>()
      const byUrl = new Map<string, typeof urlMatches.results>()
      for (const match of urlMatches.results ?? []) {
        if (!match.item_url) continue
        byUrl.set(match.item_url, [...(byUrl.get(match.item_url) ?? []), match])
      }
      for (const item of page) {
        if (!item.itemUrl) continue
        for (const match of byUrl.get(item.itemUrl) ?? []) {
          if (match.candidate_id === item.candidateId) continue
          const existingOpportunity: CandidateReviewRow['possibleDuplicates'][number]['existingOpportunity'] = match.opportunity_id && match.opportunity_title &&
            (match.opportunity_state === 'draft' || match.opportunity_state === 'in_review' || match.opportunity_state === 'published')
            ? { opportunityId: match.opportunity_id, title: match.opportunity_title, editorialState: match.opportunity_state }
            : undefined
          addHint(item.candidateId, {
            candidateId: match.candidate_id, sourceName: match.source_name, observedAt: match.observed_at,
            matchReason: 'exact_item_url', ...(existingOpportunity ? { existingOpportunity } : {}),
          })
        }
      }
    }
    for (const item of page) {
      item.possibleDuplicates = [...(duplicateHints.get(item.candidateId)?.values() ?? [])]
        .sort((a, b) => Number(b.matchReason === 'exact_item_url') - Number(a.matchReason === 'exact_item_url') || b.observedAt.localeCompare(a.observedAt))
        .slice(0, 3)
    }
    const last = page.at(-1)
    return {
      ok: true,
      items: page,
      nextCursor: hasMore && last ? { trustRating: last.sourceTrustRating, observedAt: last.observedAt, candidateId: last.candidateId } : null,
      olderCount,
    }
  } catch {
    return { ok: false, reason: 'database_error' }
  }
}

function parseCandidateAiExtraction(row: {
  ai_provider_id: string | null
  ai_model_id: string | null
  ai_usage_units: number | null
  ai_updated_at: string | null
  ai_result_json: string | null
  ai_decision_json?: string | null
}): CandidateReviewRow['aiExtraction'] {
  if (!row.ai_provider_id || !row.ai_model_id || !row.ai_updated_at || !row.ai_result_json) return null
  try {
    const parsed = JSON.parse(row.ai_result_json) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const result = row.ai_decision_json
      ? { ...parsed, triage: JSON.parse(row.ai_decision_json) as unknown }
      : parsed
    if (typeof result !== 'object' || result === null || Array.isArray(result)) return null
    return { providerId: row.ai_provider_id, modelId: row.ai_model_id, reportedTokens: row.ai_usage_units, updatedAt: row.ai_updated_at, result: result as Record<string, unknown> }
  } catch { return null }
}

/** Review actions require an active editor/admin principal and leave a minimal audit event. */
export async function reviewSourceCandidate(
  env: CandidateReviewEnv,
  input: {
    candidateId: string
    reviewerStaffPrincipalId: string
    decision: 'dismissed' | 'duplicate'
    duplicateOf?: string | null
    reviewedAt: string
  },
): Promise<CandidateReviewResult> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  const candidateId = candidateIdSchema.safeParse(input.candidateId)
  const reviewerId = reviewerIdSchema.safeParse(input.reviewerStaffPrincipalId)
  const duplicateOf = input.duplicateOf == null ? null : candidateIdSchema.safeParse(input.duplicateOf)
  if (!candidateId.success || !reviewerId.success ||
    (input.decision === 'duplicate' && (!duplicateOf || !duplicateOf.success || duplicateOf.data === candidateId.data)) ||
    (input.decision === 'dismissed' && input.duplicateOf != null)) {
    return { ok: false, reason: 'invalid_review' }
  }

  const duplicateId = duplicateOf && duplicateOf.success ? duplicateOf.data : null
  const eventId = crypto.randomUUID()
  try {
    const results = await env.CATALOGUE_DB.batch([
      env.CATALOGUE_DB.prepare(`
        UPDATE source_candidates
        SET review_state = ?, reviewed_by = ?, reviewed_at = ?, duplicate_of = ?
        WHERE candidate_id = ? AND review_state = 'needs_review'
          AND EXISTS (
            SELECT 1 FROM staff_access a
            WHERE a.staff_principal_id = ? AND a.active = 1 AND a.role IN ('editor', 'administrator')
          )
          AND ((? = 'dismissed' AND ? IS NULL) OR
            (? = 'duplicate' AND ? IS NOT NULL AND ? != candidate_id
              AND EXISTS (SELECT 1 FROM source_candidates d WHERE d.candidate_id = ? AND
                (d.review_state = 'needs_review' OR (d.review_state = 'promoted' AND EXISTS (
                  SELECT 1 FROM opportunities o WHERE o.opportunity_id = d.promoted_opportunity_id
                    AND o.editorial_state IN ('draft', 'in_review', 'published')
                ))))))
      `).bind(
        input.decision, reviewerId.data, input.reviewedAt, duplicateId, candidateId.data,
        reviewerId.data, input.decision, duplicateId, input.decision, duplicateId, duplicateId, duplicateId,
      ),
      env.CATALOGUE_DB.prepare(`
        INSERT INTO administrative_audit (
          event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at
        )
        SELECT ?, ?, ?, 'source_candidate', ?, json_object('review_state', ?, 'duplicate_of', ?), ?
        WHERE EXISTS (
          SELECT 1 FROM source_candidates
          WHERE candidate_id = ? AND review_state = ? AND reviewed_by = ?
            AND reviewed_at = ? AND duplicate_of IS ?
        )
      `).bind(
        eventId,
        reviewerId.data,
        input.decision === 'duplicate' ? 'candidate_marked_duplicate' : 'candidate_dismissed',
        candidateId.data,
        input.decision,
        duplicateId,
        input.reviewedAt,
        candidateId.data,
        input.decision,
        reviewerId.data,
        input.reviewedAt,
        duplicateId,
      ),
    ])
    if (results[0].meta.changes !== 1) return { ok: false, reason: 'candidate_not_reviewable_or_unauthorized' }
    if (results[1].meta.changes !== 1) return { ok: false, reason: 'database_error' }
    return { ok: true }
  } catch {
    return { ok: false, reason: 'database_error' }
  }
}
