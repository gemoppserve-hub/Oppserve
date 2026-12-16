import { createManualEditorialDraft, mergePromptWorkflowLeadIntoExisting } from '../editorial/opportunity-draft-store.js'
import { likelySameOpportunity } from './opportunity-identity.js'

export interface PromptWorkflowReviewEnv {
  CATALOGUE_DB?: D1Database
}

export type PromptWorkflowReviewItemInput = {
  title: string
  organizer: string
  opportunityType?: string
  summary: string
  locationMode?: 'in_person' | 'online' | 'hybrid' | 'unknown'
  locationLabel?: string | null
  openState?: 'open' | 'closed' | 'unknown'
  leadStatus?: 'open_now' | 'opening_later' | 'status_unconfirmed'
  eventDate?: string | null
  deadline?: string | null
  costSupport?: { state: 'confirmed' | 'unknown' | 'not_found' | 'unclear' | 'conflicting' | 'not_applicable'; coverage: 'full' | 'partial' | 'unknown'; summary: string }
  fields?: string[]
  topics?: string[]
  formats?: string[]
  sourceUrl: string
  excerpt: string
  evidence?: Array<{ field: string; quote: string; url: string; authorityRole?: 'primary' | 'discovery' | 'unknown' }>
  followUps?: Array<{ field: 'eventDate' | 'deadline' | 'eligibility' | 'fee' | 'funding' | 'location' | 'applicationStatus' | 'other'; expectedDate: string | null; sourceUrl: string; quote: string }>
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

function mergeReviewPayload(saved: PromptWorkflowReviewItemInput, incoming: PromptWorkflowReviewItemInput): PromptWorkflowReviewItemInput {
  const evidence = [...(saved.evidence ?? [])]
  const evidenceKeys = new Set(evidence.map(entry => JSON.stringify([entry.field, entry.url, entry.quote])))
  for (const entry of incoming.evidence ?? []) if (!evidenceKeys.has(JSON.stringify([entry.field, entry.url, entry.quote]))) evidence.push(entry)
  const summaries = [...new Set([saved.summary?.trim(), incoming.summary?.trim()].filter((value): value is string => Boolean(value)))]
  return {
    ...saved,
    title: incoming.title.length > saved.title.length ? incoming.title : saved.title,
    summary: summaries.join(' ').slice(0, 1_200),
    eventDate: saved.eventDate ?? incoming.eventDate,
    deadline: saved.deadline ?? incoming.deadline,
    openState: saved.openState && saved.openState !== 'unknown' ? saved.openState : incoming.openState,
    locationMode: saved.locationMode && saved.locationMode !== 'unknown' ? saved.locationMode : incoming.locationMode,
    locationLabel: saved.locationLabel ?? incoming.locationLabel,
    costSupport: saved.costSupport && !['unknown', 'unclear'].includes(saved.costSupport.state) ? saved.costSupport : incoming.costSupport ?? saved.costSupport,
    fields: [...new Set([...(saved.fields ?? []), ...(incoming.fields ?? [])])],
    topics: [...new Set([...(saved.topics ?? []), ...(incoming.topics ?? [])])],
    formats: [...new Set([...(saved.formats ?? []), ...(incoming.formats ?? [])])],
    evidence,
  }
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
    const merged: Array<{ title: string; sourceUrl: string; opportunityId: string; updatedFields: string[] }> = []
    const now = new Date().toISOString()
    for (const item of input.items) {
      const existingRows = await db.prepare(`
        SELECT item_id, title, organizer, source_url, status, opportunity_id, item_json FROM prompt_workflow_review_items
        WHERE status IN ('needs_review', 'accepting', 'accepted') ORDER BY updated_at DESC LIMIT 500
      `).all<{ item_id: string; title: string; organizer: string; source_url: string; status: string; opportunity_id: string | null; item_json: string }>()
      const existing = (existingRows.results ?? []).find(row => {
        let savedItem: PromptWorkflowReviewItemInput | null = null
        try { savedItem = JSON.parse(row.item_json) as PromptWorkflowReviewItemInput } catch { /* Ignore malformed legacy payloads. */ }
        const candidate = savedItem ?? { title: row.title, organizer: row.organizer, sourceUrl: row.source_url }
        return likelySameOpportunity(candidate, item)
      })
      if (existing) {
        if (existing.status === 'accepted' && existing.opportunity_id) {
          const result = await mergePromptWorkflowLeadIntoExisting(env, { opportunityId: existing.opportunity_id, runId: input.runId, lead: item })
          if (result.ok) merged.push({ title: existing.title, sourceUrl: existing.source_url, opportunityId: existing.opportunity_id, updatedFields: result.updatedFields })
          else rejected.push({ title: item.title, reason: `duplicate_merge_${result.reason}` })
        } else if (existing.status === 'needs_review') {
          let savedItem: PromptWorkflowReviewItemInput | null = null
          try { savedItem = JSON.parse(existing.item_json) as PromptWorkflowReviewItemInput } catch { /* Leave malformed legacy data for its existing recovery path. */ }
          if (savedItem) {
            const enriched = mergeReviewPayload(savedItem, item)
            await db.prepare(`UPDATE prompt_workflow_review_items SET title = ?, item_json = ?, updated_at = ? WHERE item_id = ? AND status = 'needs_review'`)
              .bind(enriched.title, JSON.stringify(enriched), now, existing.item_id).run()
          }
        }
        alreadyPresent.push({ itemId: existing.item_id, title: existing.title, sourceUrl: existing.source_url, status: existing.status })
        continue
      }
      const duplicateOpportunities = await db.prepare(`
        SELECT o.opportunity_id, o.title, o.organizer, COALESCE(o.opportunity_type_custom, o.opportunity_type) AS opportunity_type,
          COALESCE((SELECT starts_on FROM opportunity_claims c WHERE c.opportunity_id = o.opportunity_id AND c.claim_kind = 'deadline' LIMIT 1), '') AS deadline,
          COALESCE((SELECT starts_on FROM opportunity_claims c WHERE c.opportunity_id = o.opportunity_id AND c.claim_kind = 'event_date' LIMIT 1), '') AS event_date,
          COALESCE((SELECT page_url FROM evidence_observations e WHERE e.opportunity_id = o.opportunity_id ORDER BY e.observed_at DESC LIMIT 1), '') AS source_url
        FROM opportunities o WHERE o.editorial_state IN ('draft', 'in_review', 'published', 'archived')
      `).all<{ opportunity_id: string; title: string; organizer: string; opportunity_type: string; deadline: string; event_date: string; source_url: string }>()
      const matches = (duplicateOpportunities.results ?? []).filter(row => likelySameOpportunity({
        title: row.title, organizer: row.organizer, sourceUrl: row.source_url, opportunityType: row.opportunity_type,
        deadline: row.deadline || null, eventDate: row.event_date || null,
      }, item))
      if (matches.length === 1) {
        const result = await mergePromptWorkflowLeadIntoExisting(env, { opportunityId: matches[0].opportunity_id, runId: input.runId, lead: item })
        if (result.ok) merged.push({ title: item.title, sourceUrl: item.sourceUrl, opportunityId: matches[0].opportunity_id, updatedFields: result.updatedFields })
        else rejected.push({ title: item.title, reason: `duplicate_merge_${result.reason}` })
        continue
      }
      if (matches.length > 1) {
        rejected.push({ title: item.title, reason: 'ambiguous_existing_opportunity' })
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
    return { ok: true as const, created, alreadyPresent, rejected, merged }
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
    const suppliedCostSupport = item.costSupport?.state === 'unknown'
      ? { ...item.costSupport, state: 'unclear' as const }
      : item.costSupport
    const costSupport = suppliedCostSupport?.state === 'confirmed' && !evidence.some(entry => entry.fieldPath === 'funding')
      ? { state: 'unclear' as const, coverage: 'unknown' as const, summary: 'Participant cost support was not saved because no matching source quote was provided.' }
      : suppliedCostSupport

    const draft = await createManualEditorialDraft(env, {
      editorId: input.automated ? 'system:prompt-workflow' : input.editorId,
      payload: {
        sourceId: source.source_id, title: item.title, organizer: item.organizer, type: item.opportunityType, costSupport,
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
  const toDraft = [...new Map([...saved.created, ...saved.alreadyPresent].map(item => [item.itemId, item])).values()]
  for (const item of toDraft) {
    const result = await acceptPromptWorkflowReviewItem(env, { itemId: item.itemId, editorId: 'system:prompt-workflow', automated: true })
    if (!result.ok || !result.opportunityId) {
      failed.push({ itemId: item.itemId, title: item.title, reason: result.ok ? 'draft_not_created' : result.reason })
      continue
    }
    drafts.push({ itemId: item.itemId, title: item.title, sourceUrl: item.sourceUrl, opportunityId: result.opportunityId })
  }
  const opportunityByIdentity = new Map([
    ...drafts.map(item => [JSON.stringify([item.title, item.sourceUrl]), item.opportunityId] as const),
    ...saved.merged.map(item => [JSON.stringify([item.title, item.sourceUrl]), item.opportunityId] as const),
  ])
  const now = new Date().toISOString()
  const nextWeek = new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())}T00:00:00Z`)
  nextWeek.setUTCDate(nextWeek.getUTCDate() + 7)
  const defaultCheck = nextWeek.toISOString().slice(0, 10)
  const followUpStatements = input.items.flatMap(item => {
    const opportunityId = opportunityByIdentity.get(JSON.stringify([item.title, item.sourceUrl]))
    if (!opportunityId) return []
    return (item.followUps ?? []).flatMap(followUp => {
      const exactEvidence = item.evidence?.some(entry => entry.url === followUp.sourceUrl && entry.quote === followUp.quote)
      const promisedLater = /\b(will|to be|expected to|scheduled to)\b.{0,100}\b(announc|publish|confirm|release|open|available|disclos)/i.test(followUp.quote)
      const validExpectedDate = !followUp.expectedDate || (() => {
        const parsedDate = new Date(`${followUp.expectedDate}T00:00:00Z`)
        return Number.isFinite(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === followUp.expectedDate
      })()
      if (!exactEvidence || !promisedLater || !validExpectedDate) return []
      return [env.CATALOGUE_DB!.prepare(`INSERT OR IGNORE INTO opportunity_rechecks
        (recheck_id, opportunity_id, field_name, source_url, source_quote, expected_on, next_check_on, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`)
        .bind(crypto.randomUUID(), opportunityId, followUp.field, followUp.sourceUrl, followUp.quote,
          followUp.expectedDate, followUp.expectedDate ?? defaultCheck, now, now)]
    })
  })
  let followUpQueueWarning = false
  if (followUpStatements.length) {
    try { await env.CATALOGUE_DB!.batch(followUpStatements) }
    catch { followUpQueueWarning = true }
  }
  return { ok: true as const, drafts, rejected: saved.rejected, failed, merged: saved.merged,
    followUpsQueued: followUpStatements.length, ...(followUpQueueWarning ? { followUpQueueWarning: true } : {}) }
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
