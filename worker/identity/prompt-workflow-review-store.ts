import { createManualEditorialDraft } from '../editorial/opportunity-draft-store.js'

export interface PromptWorkflowReviewEnv {
  CATALOGUE_DB?: D1Database
}

export type PromptWorkflowReviewItemInput = {
  title: string
  organizer: string
  opportunityType?: string
  summary: string
  locationMode?: string
  locationLabel?: string | null
  openState?: string
  leadStatus?: 'open_now' | 'opening_later' | 'status_unconfirmed'
  eventDate?: string | null
  deadline?: string | null
  fields?: string[]
  topics?: string[]
  formats?: string[]
  sourceUrl: string
  excerpt: string
  evidence?: Array<{ field: string; quote: string; url: string; authorityRole?: 'primary' | 'discovery' | 'unknown' }>
  sourceAuthority?: 'official' | 'aggregator' | 'unknown'
  reviewReason?: string
}

type StoredItem = {
  item_id: string
  run_id: string
  title: string
  organizer: string
  source_url: string
  item_json: string
  status: string
  opportunity_id: string | null
  reviewed_by: string | null
  reviewed_at: string | null
  created_at: string
  updated_at: string
}

function mapStoredItem(row: StoredItem) {
  let item: PromptWorkflowReviewItemInput | null = null
  try { item = JSON.parse(row.item_json) as PromptWorkflowReviewItemInput } catch { /* Skip malformed persisted data. */ }
  return item ? {
    itemId: row.item_id, runId: row.run_id, title: row.title, organizer: row.organizer,
    sourceUrl: row.source_url, status: row.status, opportunityId: row.opportunity_id,
    reviewedBy: row.reviewed_by, reviewedAt: row.reviewed_at, createdAt: row.created_at,
    updatedAt: row.updated_at, item,
  } : null
}

export async function listPromptWorkflowReviewItems(env: PromptWorkflowReviewEnv, limit = 100) {
  if (!env.CATALOGUE_DB) return { ok: false as const, reason: 'database_unavailable' }
  try {
    const rows = await env.CATALOGUE_DB.prepare(`
      SELECT item_id, run_id, title, organizer, source_url, item_json, status, opportunity_id,
        reviewed_by, reviewed_at, created_at, updated_at
      FROM prompt_workflow_review_items WHERE status = 'needs_review'
      ORDER BY created_at DESC, item_id LIMIT ?
    `).bind(Math.max(1, Math.min(100, Math.trunc(limit)))).all<StoredItem>()
    return { ok: true as const, items: (rows.results ?? []).map(mapStoredItem).filter(Boolean) }
  } catch { return { ok: false as const, reason: 'database_error' } }
}

export async function savePromptWorkflowReviewItems(
  env: PromptWorkflowReviewEnv,
  input: { runId: string; items: PromptWorkflowReviewItemInput[] },
) {
  if (!env.CATALOGUE_DB) return { ok: false as const, reason: 'database_unavailable' }
  const db = env.CATALOGUE_DB
  try {
    const run = await db.prepare('SELECT run_id FROM prompt_workflow_runs WHERE run_id = ?').bind(input.runId).first()
    if (!run) return { ok: false as const, reason: 'run_not_found' }
    const created: Array<{ itemId: string; title: string; sourceUrl: string }> = []
    const alreadyPresent: Array<{ itemId: string; title: string; sourceUrl: string; status: string }> = []
    const rejected: Array<{ title: string; reason: string }> = []
    const now = new Date().toISOString()
    for (const item of input.items) {
      const existing = await db.prepare(`
        SELECT item_id, title, source_url, status FROM prompt_workflow_review_items
        WHERE lower(trim(title)) = lower(trim(?)) AND lower(source_url) = lower(?)
          AND status IN ('needs_review', 'accepting', 'accepted') LIMIT 1
      `).bind(item.title, item.sourceUrl).first<{ item_id: string; title: string; source_url: string; status: string }>()
      if (existing) {
        alreadyPresent.push({ itemId: existing.item_id, title: existing.title, sourceUrl: existing.source_url, status: existing.status })
        continue
      }
      const duplicateOpportunity = await db.prepare(`
        SELECT o.opportunity_id FROM opportunities o JOIN evidence_observations e ON e.opportunity_id = o.opportunity_id
        WHERE lower(trim(o.title)) = lower(trim(?)) AND lower(e.page_url) = lower(?)
          AND o.editorial_state IN ('draft', 'in_review', 'published') LIMIT 1
      `).bind(item.title, item.sourceUrl).first<{ opportunity_id: string }>()
      if (duplicateOpportunity) {
        rejected.push({ title: item.title, reason: 'opportunity_already_exists' })
        continue
      }
      const itemId = `workflow-review-${crypto.randomUUID()}`
      const saved = await db.prepare(`
        INSERT INTO prompt_workflow_review_items
          (item_id, run_id, title, organizer, source_url, item_json, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'needs_review', ?, ?)
        ON CONFLICT(run_id, source_url) DO NOTHING
      `).bind(itemId, input.runId, item.title, item.organizer, item.sourceUrl, JSON.stringify(item), now, now).run()
      if (saved.meta.changes === 1) created.push({ itemId, title: item.title, sourceUrl: item.sourceUrl })
      else {
        const raced = await db.prepare(`SELECT item_id, title, source_url, status FROM prompt_workflow_review_items WHERE run_id = ? AND source_url = ?`)
          .bind(input.runId, item.sourceUrl).first<{ item_id: string; title: string; source_url: string; status: string }>()
        if (raced) alreadyPresent.push({ itemId: raced.item_id, title: raced.title, sourceUrl: raced.source_url, status: raced.status })
        else rejected.push({ title: item.title, reason: 'database_error' })
      }
    }
    return { ok: true as const, created, alreadyPresent, rejected }
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (/CHECK constraint failed|FOREIGN KEY constraint failed|NOT NULL constraint failed|datatype mismatch/i.test(message)) {
      return { ok: false as const, reason: 'review_item_storage_rejected' }
    }
    return { ok: false as const, reason: 'database_error' }
  }
}

export async function acceptPromptWorkflowReviewItem(
  env: PromptWorkflowReviewEnv,
  input: { itemId: string; editorId: string; automated?: boolean },
) {
  if (!env.CATALOGUE_DB) return { ok: false as const, reason: 'database_unavailable' }
  const db = env.CATALOGUE_DB
  const row = await db.prepare(`SELECT item_id, run_id, title, organizer, source_url, item_json, status, opportunity_id,
      reviewed_by, reviewed_at, created_at, updated_at
    FROM prompt_workflow_review_items WHERE item_id = ? LIMIT 1`).bind(input.itemId).first<StoredItem>()
  if (!row) return { ok: false as const, reason: 'not_found' }
  if (row.status === 'accepted' && row.opportunity_id) return { ok: true as const, opportunityId: row.opportunity_id, alreadyAccepted: true }
  if (row.status !== 'needs_review') return { ok: false as const, reason: row.status === 'accepting' ? 'acceptance_in_progress' : 'not_reviewable' }
  let item: PromptWorkflowReviewItemInput
  try { item = JSON.parse(row.item_json) as PromptWorkflowReviewItemInput }
  catch { return { ok: false as const, reason: 'invalid_saved_item' } }
  const now = new Date().toISOString()
  const claim = await db.prepare(`UPDATE prompt_workflow_review_items SET status = 'accepting', updated_at = ?
    WHERE item_id = ? AND status = 'needs_review'`).bind(now, input.itemId).run()
  if (claim.meta.changes !== 1) return { ok: false as const, reason: 'acceptance_in_progress' }

  try {
    const cited = new URL(item.sourceUrl)
    if (cited.protocol !== 'https:' || cited.username || cited.password || (cited.port && cited.port !== '443')) throw new Error('unsafe_url')
    const homepageUrl = `${cited.origin}/`
    let source = await db.prepare(`SELECT source_id, trust_state, enabled FROM sources
      WHERE lower(homepage_url) = lower(?) OR lower(homepage_url) LIKE lower(?) LIMIT 1`)
      .bind(homepageUrl, `${cited.origin}/%`).first<{ source_id: string; trust_state: string; enabled: number }>()
    if (source && !['trusted', 'suggested', 'pending'].includes(source.trust_state)) {
      await db.prepare(`UPDATE prompt_workflow_review_items SET status = 'needs_review', updated_at = ? WHERE item_id = ? AND status = 'accepting'`).bind(new Date().toISOString(), input.itemId).run()
      return { ok: false as const, reason: 'source_requires_admin_review' }
    }
    if (!source) {
      const sourceId = `suggested-${crypto.randomUUID().replaceAll('-', '')}`
      const inserted = await db.prepare(`INSERT OR IGNORE INTO sources (source_id, name, homepage_url, source_category, trust_state, added_by, enabled, created_at)
        VALUES (?, ?, ?, 'other', 'suggested', 'editor', 0, ?)`)
        .bind(sourceId, cited.hostname, homepageUrl, now).run()
      if (inserted.meta.changes === 1) {
        source = { source_id: sourceId, trust_state: 'suggested', enabled: 0 }
        await db.prepare(`INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
          SELECT ?, ?, 'source_suggested', 'source', ?, json_object('trust_state', 'suggested', 'reason', 'prompt_research'), ?
          WHERE EXISTS (SELECT 1 FROM sources WHERE source_id = ? AND trust_state = 'suggested')`)
          .bind(crypto.randomUUID(), input.automated ? null : input.editorId, sourceId, now, sourceId).run()
      } else {
        source = await db.prepare(`SELECT source_id, trust_state, enabled FROM sources WHERE lower(homepage_url) = lower(?) LIMIT 1`)
          .bind(homepageUrl).first<{ source_id: string; trust_state: string; enabled: number }>()
      }
    }
    if (!source) throw new Error('source_suggestion_failed')

    const evidenceFieldPath: Record<string, 'title' | 'organizer' | 'eventDate' | 'deadline' | 'eligibility' | 'fee' | 'funding' | 'format' | 'location' | 'other'> = {
      title: 'title', organizer: 'organizer', eventDate: 'eventDate', event_date: 'eventDate',
      deadline: 'deadline', applicationDeadline: 'deadline', application_deadline: 'deadline',
      eligibility: 'eligibility', fee: 'fee', fees: 'fee', funding: 'funding', fundingSupport: 'funding',
      travelSupport: 'funding', cost: 'fee', applicationRoute: 'other', application_route: 'other',
      applicationStatus: 'other', openStatus: 'other', submissionRoute: 'other',
      participationFormat: 'format', participation_format: 'format', opportunityType: 'format', location: 'location', summary: 'other',
    }
    const sourceAuthorityRole = item.sourceAuthority === 'official' ? 'primary' : item.sourceAuthority === 'aggregator' ? 'discovery' : 'unknown'
    const savedEvidence = (item.evidence ?? [])
      .filter(entry => typeof entry.quote === 'string' && entry.quote.trim() && entry.quote.length <= 2_000 && typeof entry.url === 'string' && evidenceFieldPath[entry.field])
      .map(entry => ({
        id: `evidence-${crypto.randomUUID().replaceAll('-', '')}`, sourceId: source!.source_id,
        fieldPath: evidenceFieldPath[entry.field], authorityRole: entry.authorityRole ?? (entry.url === item.sourceUrl ? sourceAuthorityRole : 'unknown'),
        pageUrl: entry.url, excerpt: entry.quote.trim(), confidence: 0.7,
      }))
    const leadEvidence = {
      id: `evidence-${crypto.randomUUID().replaceAll('-', '')}`, sourceId: source.source_id,
      fieldPath: 'title' as const, authorityRole: sourceAuthorityRole,
      pageUrl: item.sourceUrl, excerpt: item.excerpt.slice(0, 2_000), confidence: 0.7,
    }
    const evidence = [leadEvidence, ...savedEvidence.filter(entry => !(entry.pageUrl === leadEvidence.pageUrl && entry.excerpt === leadEvidence.excerpt))]

    const draft = await createManualEditorialDraft(env, {
      editorId: input.automated ? 'system:prompt-workflow' : input.editorId,
      payload: {
        sourceId: source.source_id, title: item.title, organizer: item.organizer, type: item.opportunityType,
        summary: item.summary, locationMode: item.locationMode ?? undefined, locationLabel: item.locationLabel ?? undefined,
        openState: item.openState, eventDate: item.eventDate, deadline: item.deadline,
        fields: item.fields, topics: item.topics, formats: item.formats,
        pageUrl: item.sourceUrl, excerpt: item.excerpt, evidence,
      },
      // Preserve safely cited cross-host evidence in the private draft so the editor can see and resolve it.
      allowEvidenceHostWarning: true,
    })
    if (!draft.ok) throw new Error(draft.reason)
    const finalizedAt = new Date().toISOString()
    const finalized = await db.batch([
      db.prepare(`UPDATE prompt_workflow_review_items SET status = 'accepted', opportunity_id = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
        WHERE item_id = ? AND status = 'accepting'`).bind(draft.opportunityId, input.automated ? null : input.editorId, finalizedAt, finalizedAt, input.itemId),
      db.prepare(`INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
        SELECT ?, ?, ?, 'opportunity', ?, json_object('review_item_id', ?, 'run_id', ?), ?
        WHERE EXISTS (SELECT 1 FROM prompt_workflow_review_items WHERE item_id = ? AND status = 'accepted' AND opportunity_id = ?)`)
        .bind(crypto.randomUUID(), input.automated ? null : input.editorId, input.automated ? 'prompt_workflow_item_drafted' : 'prompt_workflow_item_accepted', draft.opportunityId, input.itemId, row.run_id, finalizedAt, input.itemId, draft.opportunityId),
    ])
    if (finalized[0].meta.changes !== 1 || finalized[1].meta.changes !== 1) throw new Error('review_finalize_failed')
    return { ok: true as const, opportunityId: draft.opportunityId, alreadyAccepted: false }
  } catch (error) {
    await db.prepare(`UPDATE prompt_workflow_review_items SET status = 'needs_review', updated_at = ? WHERE item_id = ? AND status = 'accepting'`)
      .bind(new Date().toISOString(), input.itemId).run()
    return { ok: false as const, reason: error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'database_error' }
  }
}

/** Save formatted leads and place each one directly into private Drafts. */
export async function draftPromptWorkflowItems(
  env: PromptWorkflowReviewEnv,
  input: { runId: string; items: PromptWorkflowReviewItemInput[] },
) {
  const saved = await savePromptWorkflowReviewItems(env, input)
  if (!saved.ok) return saved
  const drafts: Array<{ itemId: string; title: string; sourceUrl: string; opportunityId: string }> = []
  const failed: Array<{ itemId: string; title: string; reason: string }> = []
  const toDraft = [...saved.created, ...saved.alreadyPresent]
  for (const item of toDraft) {
    const result = await acceptPromptWorkflowReviewItem(env, { itemId: item.itemId, editorId: 'system:prompt-workflow', automated: true })
    if (!result.ok || !result.opportunityId) {
      failed.push({ itemId: item.itemId, title: item.title, reason: result.ok ? 'draft_not_created' : result.reason })
      continue
    }
    drafts.push({ itemId: item.itemId, title: item.title, sourceUrl: item.sourceUrl, opportunityId: result.opportunityId })
  }
  return { ok: true as const, drafts, rejected: saved.rejected, failed }
}

/** Move legacy waiting items into private Drafts during the review-queue retirement. */
export async function draftPendingPromptWorkflowItems(env: PromptWorkflowReviewEnv) {
  if (!env.CATALOGUE_DB) return { ok: false as const, reason: 'database_unavailable' }
  try {
    const rows = await env.CATALOGUE_DB.prepare(`SELECT item_id, title, source_url FROM prompt_workflow_review_items
      WHERE status = 'needs_review' ORDER BY created_at, item_id LIMIT 100`).all<{ item_id: string; title: string; source_url: string }>()
    const drafts: Array<{ itemId: string; title: string; sourceUrl: string; opportunityId: string }> = []
    const failed: Array<{ itemId: string; title: string; reason: string }> = []
    for (const row of rows.results ?? []) {
      const result = await acceptPromptWorkflowReviewItem(env, { itemId: row.item_id, editorId: 'system:prompt-workflow', automated: true })
      if (!result.ok || !result.opportunityId) failed.push({ itemId: row.item_id, title: row.title, reason: result.ok ? 'draft_not_created' : result.reason })
      else drafts.push({ itemId: row.item_id, title: row.title, sourceUrl: row.source_url, opportunityId: result.opportunityId })
    }
    return { ok: true as const, drafts, failed }
  } catch { return { ok: false as const, reason: 'database_error' } }
}

export async function dismissPromptWorkflowReviewItem(
  env: PromptWorkflowReviewEnv,
  input: { itemId: string; editorId: string },
) {
  if (!env.CATALOGUE_DB) return { ok: false as const, reason: 'database_unavailable' }
  const now = new Date().toISOString()
  try {
    const results = await env.CATALOGUE_DB.batch([
      env.CATALOGUE_DB.prepare(`UPDATE prompt_workflow_review_items SET status = 'dismissed', reviewed_by = ?, reviewed_at = ?, updated_at = ?
        WHERE item_id = ? AND status = 'needs_review'
          AND EXISTS (SELECT 1 FROM staff_access WHERE staff_principal_id = ? AND active = 1 AND role IN ('editor', 'administrator'))`)
        .bind(input.editorId, now, now, input.itemId, input.editorId),
      env.CATALOGUE_DB.prepare(`INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
        SELECT ?, ?, 'prompt_workflow_item_dismissed', 'prompt_workflow_review_item', ?, json_object('review_state', 'dismissed'), ?
        WHERE EXISTS (SELECT 1 FROM prompt_workflow_review_items WHERE item_id = ? AND status = 'dismissed' AND reviewed_by = ? AND reviewed_at = ?)`)
        .bind(crypto.randomUUID(), input.editorId, input.itemId, now, input.itemId, input.editorId, now),
    ])
    if (results[0].meta.changes !== 1) return { ok: false as const, reason: 'not_reviewable' }
    if (results[1].meta.changes !== 1) return { ok: false as const, reason: 'database_error' }
    return { ok: true as const }
  } catch { return { ok: false as const, reason: 'database_error' } }
}
