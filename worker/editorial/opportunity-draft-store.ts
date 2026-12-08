import { evidenceRecordSchema, opportunityRecordSchema, validateCatalogueBundle, type CatalogueBundle, type EvidenceRecord, type OpportunityRecord, type SourceRecord } from '../../src/domain/opportunity.js'
import { fields, participationFormats } from '../../src/domain/taxonomy.js'
import type { SourceCategory } from '../../src/domain/source.js'
import { z } from 'zod'

export interface OpportunityDraftEnv { CATALOGUE_DB?: D1Database }

const evidenceEditSchema = evidenceRecordSchema.omit({ opportunityId: true, observedAt: true, extractionMethod: true, reviewState: true })
const draftEditSchema = z.object({
  expectedUpdatedAt: opportunityRecordSchema.shape.updatedAt,
  editorialState: z.enum(['draft', 'in_review', 'published']),
  title: opportunityRecordSchema.shape.title,
  organizer: opportunityRecordSchema.shape.organizer,
  type: opportunityRecordSchema.shape.type,
  formats: opportunityRecordSchema.shape.formats,
  eventDate: opportunityRecordSchema.shape.eventDate,
  deadline: opportunityRecordSchema.shape.deadline,
  location: opportunityRecordSchema.shape.location,
  fields: opportunityRecordSchema.shape.fields,
  topics: opportunityRecordSchema.shape.topics,
  summary: opportunityRecordSchema.shape.summary,
  eligibility: opportunityRecordSchema.shape.eligibility,
  cost: opportunityRecordSchema.shape.cost,
  funding: opportunityRecordSchema.shape.funding,
  openState: opportunityRecordSchema.shape.openState,
  featured: opportunityRecordSchema.shape.featured,
  evidence: z.array(evidenceEditSchema).max(100),
}).strict().superRefine((value, context) => {
  const ids = value.evidence.map(item => item.id)
  if (new Set(ids).size !== ids.length) context.addIssue({ code: 'custom', path: ['evidence'], message: 'Evidence IDs must be unique' })
})

export type DraftEditInput = z.infer<typeof draftEditSchema>
export type DraftEvidenceEdit = z.infer<typeof evidenceEditSchema> & { observedAt: string; extractionMethod: 'editor'; reviewState: 'unreviewed' }

export type EditorialDraftDetail = {
  opportunityId: string
  updatedAt: string
  createdAt: string
  candidateItemUrl: string | null
  editorialState: 'draft' | 'in_review' | 'published'
  sourceIds: string[]
  sources: Array<SourceRecord & { allowedHosts: string[] }>
  data: Omit<OpportunityRecord, 'id' | 'sourceIds' | 'evidenceIds' | 'recordMode' | 'editorialState' | 'createdAt' | 'updatedAt' | 'checkedAt' | 'adminVerified' | 'interestCount'> & {
    evidence: Array<z.infer<typeof evidenceEditSchema> & { sourceId: string }>
  }
}

export type DraftValidationDetail = { path: string; message: string }
export type DraftStoreResult<T> = { ok: true; value: T } | { ok: false; reason: 'database_unavailable' | 'not_found' | 'stale_draft' | 'invalid_record' | 'database_error'; details?: DraftValidationDetail[] }
export type PromptWorkflowLeadMergeInput = {
  sourceUrl: string
  sourceAuthority?: 'official' | 'aggregator' | 'unknown'
  costSupport?: { state: 'confirmed' | 'unknown' | 'not_found' | 'unclear' | 'conflicting' | 'not_applicable'; coverage: 'full' | 'partial' | 'unknown'; summary: string }
  openState?: 'open' | 'closed' | 'unknown'
  locationMode?: 'in_person' | 'online' | 'hybrid' | 'unknown'
  locationLabel?: string | null
  eventDate?: string | null
  deadline?: string | null
  evidence?: Array<{ field: string; quote: string; url: string; authorityRole?: 'primary' | 'discovery' | 'unknown' }>
}
export type ManualDraftCreationResult =
  | { ok: true; opportunityId: string }
  | { ok: false; reason: 'database_unavailable' | 'invalid_record' | 'source_not_trusted' | 'database_error' }
export type DraftSourceLinkResult =
  | { ok: true; linked: boolean }
  | { ok: false; reason: 'database_unavailable' | 'invalid_record' | 'source_not_trusted' | 'not_found' | 'stale_draft' | 'database_error' }
export type DraftSourceUnlinkResult =
  | { ok: true; unlinked: boolean }
  | { ok: false; reason: 'database_unavailable' | 'invalid_record' | 'source_in_use' | 'last_source' | 'not_found' | 'stale_draft' | 'database_error' }

export type PublishedOpportunitySummary = {
  opportunityId: string
  title: string
  organizer: string
  summary: string
  publishedAt: string | null
  updatedAt: string
  adminVerified: boolean
  adminVerifiedAt: string | null
}

type OpportunityRow = {
  opportunity_id: string; title: string; organizer: string; opportunity_type: OpportunityRecord['type']
  summary: string; location_mode: OpportunityRecord['location']['mode']; location_label: string
  open_state: OpportunityRecord['openState']; editorial_state: string; record_mode: string
  featured: number; created_at: string; updated_at: string; checked_at: string | null; published_at: string | null
}
type SourceRow = {
  source_id: string; name: string; homepage_url: string | null; trust_state: SourceRecord['trustState']
  added_by: SourceRecord['addedBy']; source_category: SourceCategory; enabled: number; created_at: string; last_checked_at: string | null
}
type EvidenceRow = {
  evidence_id: string; source_id: string; field_path: EvidenceRecord['fieldPath']; authority_role: EvidenceRecord['authorityRole']; page_url: string
  excerpt: string; confidence: number; review_state: EvidenceRecord['reviewState']; extraction_method: EvidenceRecord['extractionMethod']
}
type ClaimRow = {
  claim_id: string; claim_kind: 'event_date' | 'deadline' | 'eligibility' | 'fee' | 'funding';
  state: string; display_label: string; starts_on: string | null; ends_on: string | null
  amount: number | null; currency: string | null; summary: string | null
}
type VariantRow = { variant_id: string; claim_id: string; display_label: string }
type ClaimEvidenceRow = { claim_id: string; evidence_id: string }
type VariantEvidenceRow = { variant_id: string; evidence_id: string }

async function selectRows<T>(db: D1Database, sql: string, ids: string[]): Promise<T[]> {
  const result = await db.prepare(sql).bind(...ids).all<T>()
  return result.results ?? []
}

async function evidencePagesBelongToLinkedSources(
  db: D1Database,
  sources: SourceRecord[],
  evidence: Array<{ sourceId: string; pageUrl: string }>,
): Promise<boolean> {
  const sourceById = new Map(sources.map(source => [source.id, source]))
  const sourceIds = [...new Set(evidence.map(item => item.sourceId))]
  if (sourceIds.length > 12) return false

  const allowedHosts = new Map<string, Set<string>>()
  for (const sourceId of sourceIds) {
    const source = sourceById.get(sourceId)
    if (!source) return false
    const hosts = new Set<string>()
    if (source.homepageUrl) {
      try {
        const homepage = new URL(source.homepageUrl)
        if (homepage.protocol === 'https:' && !homepage.username && !homepage.password && (!homepage.port || homepage.port === '443')) {
          hosts.add(homepage.hostname.toLowerCase())
        }
      } catch { return false }
    }
    allowedHosts.set(sourceId, hosts)
  }

  if (sourceIds.length) {
    const placeholders = sourceIds.map(() => '?').join(', ')
    const rows = await db.prepare(`SELECT source_id, hostname FROM source_allowed_hosts WHERE source_id IN (${placeholders})`)
      .bind(...sourceIds).all<{ source_id: string; hostname: string }>()
    for (const row of rows.results ?? []) allowedHosts.get(row.source_id)?.add(row.hostname.toLowerCase())
  }

  return evidence.every(item => {
    try {
      const page = new URL(item.pageUrl)
      return page.protocol === 'https:' && !page.username && !page.password && (!page.port || page.port === '443') &&
        (allowedHosts.get(item.sourceId)?.has(page.hostname.toLowerCase()) ?? false)
    } catch { return false }
  })
}

/** Publication requires safe, usable evidence links, while source-host differences remain a visible checklist warning. */
function evidencePagesAreSafe(evidence: Array<{ pageUrl: string }>): boolean {
  return evidence.every(item => {
    try {
      const page = new URL(item.pageUrl)
      return page.protocol === 'https:' && !page.username && !page.password && (!page.port || page.port === '443')
    } catch { return false }
  })
}

async function loadDraftBundle(db: D1Database, opportunityId: string): Promise<{ row: OpportunityRow; bundle: CatalogueBundle } | null> {
  const row = await db.prepare(`
    SELECT * FROM opportunities WHERE opportunity_id = ? AND (
      (editorial_state IN ('draft', 'in_review') AND record_mode = 'illustrative') OR
      (editorial_state = 'published' AND record_mode = 'verified')) LIMIT 1
  `).bind(opportunityId).first<OpportunityRow>()
  if (!row) return null
  const [sourceRows, evidenceRows, claimRows] = await Promise.all([
    selectRows<SourceRow>(db, `SELECT s.* FROM source_opportunities so JOIN sources s ON s.source_id = so.source_id WHERE so.opportunity_id = ? ORDER BY s.source_id`, [opportunityId]),
    selectRows<EvidenceRow>(db, `SELECT evidence_id, source_id, field_path, authority_role, page_url, excerpt, confidence, review_state, extraction_method FROM evidence_observations WHERE opportunity_id = ? ORDER BY observed_at, evidence_id`, [opportunityId]),
    selectRows<ClaimRow>(db, `SELECT * FROM opportunity_claims WHERE opportunity_id = ? ORDER BY claim_kind`, [opportunityId]),
  ])
  if (!sourceRows.length) return null
  const [claimEvidenceRows, variantRows, specialtyRows, formatRows, topicRows] = await Promise.all([
    selectRows<ClaimEvidenceRow>(db, `SELECT ce.claim_id, ce.evidence_id FROM claim_evidence ce JOIN opportunity_claims c ON c.claim_id = ce.claim_id WHERE c.opportunity_id = ?`, [opportunityId]),
    selectRows<VariantRow>(db, `SELECT cv.variant_id, cv.claim_id, cv.display_label FROM claim_variants cv JOIN opportunity_claims c ON c.claim_id = cv.claim_id WHERE c.opportunity_id = ?`, [opportunityId]),
    selectRows<{ specialty_id: string }>(db, `SELECT specialty_id FROM opportunity_specialties WHERE opportunity_id = ?`, [opportunityId]),
    selectRows<{ format_id: OpportunityRecord['formats'][number] }>(db, `SELECT format_id FROM opportunity_formats WHERE opportunity_id = ?`, [opportunityId]),
    selectRows<{ topic: string }>(db, `SELECT topic FROM opportunity_topics WHERE opportunity_id = ?`, [opportunityId]),
  ])
  const variantEvidenceRows = variantRows.length ? await selectRows<VariantEvidenceRow>(db,
    `SELECT ve.variant_id, ve.evidence_id FROM variant_evidence ve JOIN claim_variants cv ON cv.variant_id = ve.variant_id JOIN opportunity_claims c ON c.claim_id = cv.claim_id WHERE c.opportunity_id = ?`, [opportunityId]) : []
  const claimEvidence = new Map<string, string[]>()
  for (const link of claimEvidenceRows) claimEvidence.set(link.claim_id, [...(claimEvidence.get(link.claim_id) ?? []), link.evidence_id])
  const variantEvidence = new Map<string, string[]>()
  for (const link of variantEvidenceRows) variantEvidence.set(link.variant_id, [...(variantEvidence.get(link.variant_id) ?? []), link.evidence_id])
  const variantsByClaim = new Map<string, VariantRow[]>()
  for (const variant of variantRows) variantsByClaim.set(variant.claim_id, [...(variantsByClaim.get(variant.claim_id) ?? []), variant])
  const claim = (kind: ClaimRow['claim_kind']) => claimRows.find(item => item.claim_kind === kind)
  const evidenceFieldsByClaim: Record<ClaimRow['claim_kind'], string[]> = {
    event_date: ['eventDate', 'event_date'], deadline: ['deadline'], eligibility: ['eligibility'],
    fee: ['fee'], funding: ['funding'],
  }
  const refs = (item: ClaimRow | undefined) => {
    if (!item) return []
    const linked = claimEvidence.get(item.claim_id) ?? []
    if (linked.length) return linked
    const matchingFields = evidenceFieldsByClaim[item.claim_kind]
    return evidenceRows.filter(evidence => matchingFields.includes(evidence.field_path)).map(evidence => evidence.evidence_id)
  }
  const competitors = (item: ClaimRow | undefined) => item ? (variantsByClaim.get(item.claim_id) ?? []).map(variant => ({
    displayLabel: variant.display_label,
    evidenceIds: variantEvidence.get(variant.variant_id) ?? [],
  })) : []
  const date = (kind: 'event_date' | 'deadline') => {
    const item = claim(kind)
    return {
      state: (item?.state ?? 'unclear') as OpportunityRecord['eventDate']['state'], displayLabel: item?.display_label ?? 'Needs editor review',
      startsOn: item?.starts_on ?? null, endsOn: item?.ends_on ?? null,
      evidenceIds: refs(item), competingClaims: competitors(item),
    }
  }
  const text = (kind: 'eligibility') => {
    const item = claim(kind)
    return { state: (item?.state ?? 'not_stated') as OpportunityRecord['eligibility']['state'], displayLabel: item?.display_label ?? 'Needs editor review', evidenceIds: refs(item), competingClaims: competitors(item) }
  }
  const financial = (kind: 'fee' | 'funding') => {
    const item = claim(kind)
    return {
      state: (item?.state ?? 'unclear') as OpportunityRecord['funding']['state'], displayLabel: item?.display_label ?? 'Needs editor review',
      summary: item?.summary ?? 'Not reviewed yet.', amount: item?.amount ?? null, currency: item?.currency ?? null,
      evidenceIds: refs(item), competingClaims: competitors(item),
    }
  }
  const sources: SourceRecord[] = sourceRows.map(source => ({
    id: source.source_id, name: source.name, homepageUrl: source.homepage_url,
    trustState: source.trust_state, addedBy: source.added_by, enabled: source.enabled === 1,
    createdAt: source.created_at, lastCheckedAt: source.last_checked_at,
  }))
  const evidence: EvidenceRecord[] = evidenceRows.map(item => ({
    id: item.evidence_id, opportunityId, sourceId: item.source_id, fieldPath: item.field_path, authorityRole: item.authority_role,
    pageUrl: item.page_url, excerpt: item.excerpt, observedAt: row.updated_at,
    extractionMethod: item.extraction_method, confidence: item.confidence, reviewState: item.review_state,
  }))
  const record: OpportunityRecord = {
    id: opportunityId, title: row.title, organizer: row.organizer, type: row.opportunity_type,
    formats: formatRows.map(item => item.format_id), eventDate: date('event_date'), deadline: date('deadline'),
    location: { mode: row.location_mode, label: row.location_label },
    fields: specialtyRows.map(item => item.specialty_id) as OpportunityRecord['fields'],
    topics: topicRows.map(item => item.topic), summary: row.summary, eligibility: text('eligibility'),
    cost: financial('fee'), funding: financial('funding'), openState: row.open_state,
    editorialState: row.editorial_state as 'draft' | 'in_review' | 'published', recordMode: row.record_mode as OpportunityRecord['recordMode'],
    sourceIds: sourceRows.map(item => item.source_id), evidenceIds: evidenceRows.map(item => item.evidence_id),
    featured: row.featured === 1, adminVerified: row.editorial_state === 'published', interestCount: 0,
    createdAt: row.created_at, updatedAt: row.updated_at, checkedAt: row.checked_at,
  }
  return { row, bundle: { sources, evidence, opportunities: [record] } }
}

function insertGuardedRows(db: D1Database, table: string, columns: string[], rows: unknown[][], opportunityId: string, updatedAt: string, state: string, recordMode = 'illustrative'): D1PreparedStatement | null {
  if (!rows.length) return null
  const aliases = columns.map((_, index) => `c${index}`)
  const values = rows.map(row => `(${row.map(() => '?').join(', ')})`).join(', ')
  const selected = aliases.join(', ')
  const sql = `WITH input (${selected}) AS (VALUES ${values})
    INSERT OR IGNORE INTO ${table} (${columns.join(', ')}) SELECT ${selected} FROM input
    WHERE EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND updated_at = ? AND editorial_state = '${state}' AND record_mode = '${recordMode}')`
  return db.prepare(sql).bind(...rows.flat(), opportunityId, updatedAt)
}

function allClaimRows(data: DraftEditInput, opportunityId: string) {
  const values: Array<{ kind: ClaimRow['claim_kind']; claim: OpportunityRecord['eventDate'] | OpportunityRecord['deadline'] | OpportunityRecord['eligibility'] | OpportunityRecord['cost'] | OpportunityRecord['funding'] }> = [
    { kind: 'event_date', claim: data.eventDate }, { kind: 'deadline', claim: data.deadline },
    { kind: 'eligibility', claim: data.eligibility }, { kind: 'fee', claim: data.cost }, { kind: 'funding', claim: data.funding },
  ]
  return values.map(({ kind, claim }) => ({
    id: `claim-${opportunityId}-${kind}`, kind, claim,
    startsOn: 'startsOn' in claim ? claim.startsOn : null,
    endsOn: 'endsOn' in claim ? claim.endsOn : null,
    amount: 'amount' in claim ? claim.amount : null,
    currency: 'currency' in claim ? claim.currency : null,
    summary: 'summary' in claim ? claim.summary : null,
  }))
}

function nowSeconds(): string { return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') }

function nextTimestampAfter(previous: string): string {
  const previousMs = Date.parse(previous)
  const currentMs = Math.floor(Date.now() / 1_000) * 1_000
  if (!Number.isFinite(previousMs)) return nowSeconds()
  return new Date(Math.max(currentMs, previousMs + 1_000)).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function safeCandidateItemUrl(value: string | null): string | null {
  if (!value || value.length > 2_048) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return null
    return url.toString()
  } catch { return null }
}

const manualDraftDate = z.string().refine(value => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
})
const manualDraftSchema = z.object({
  sourceId: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  title: opportunityRecordSchema.shape.title,
  organizer: opportunityRecordSchema.shape.organizer.optional(),
  type: opportunityRecordSchema.shape.type.optional(),
  summary: opportunityRecordSchema.shape.summary.optional(),
  locationMode: opportunityRecordSchema.shape.location.shape.mode.optional(),
  locationLabel: opportunityRecordSchema.shape.location.shape.label.optional(),
  openState: opportunityRecordSchema.shape.openState.optional(),
  eventDate: manualDraftDate.nullable().optional(),
  deadline: manualDraftDate.nullable().optional(),
  costSupport: z.object({
    state: z.enum(['confirmed', 'not_found', 'unclear', 'conflicting', 'not_applicable']),
    coverage: z.enum(['full', 'partial', 'unknown']),
    summary: z.string().trim().min(1).max(1_000),
  }).strict().optional(),
  fields: opportunityRecordSchema.shape.fields.optional().refine(ids => !ids || new Set(ids).size === ids.length),
  topics: opportunityRecordSchema.shape.topics.optional().refine(topics => !topics || new Set(topics).size === topics.length),
  formats: z.array(z.enum(participationFormats)).max(12).optional().refine(formats => !formats || new Set(formats).size === formats.length),
  pageUrl: evidenceRecordSchema.shape.pageUrl,
  excerpt: evidenceRecordSchema.shape.excerpt,
  evidence: z.array(evidenceEditSchema).max(100).optional(),
}).strict().superRefine((draft, context) => {
  if (draft.costSupport?.state === 'confirmed' && !draft.evidence?.some(item => item.fieldPath === 'funding' && item.excerpt.trim())) {
    context.addIssue({ code: 'custom', path: ['costSupport'], message: 'Confirmed participant cost support requires a linked funding evidence quote' })
  }
})

/** Creates an unpublished editorial draft from a trusted or explicitly suggested source. */
export async function createManualEditorialDraft(
  env: OpportunityDraftEnv,
  input: { editorId: string; payload: unknown; allowEvidenceHostWarning?: boolean },
): Promise<ManualDraftCreationResult> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  const parsed = manualDraftSchema.safeParse(input.payload)
  const automatedWorkflow = input.editorId === 'system:prompt-workflow'
  if (!parsed.success || (!automatedWorkflow && !/^[\w:-]{1,128}$/.test(input.editorId))) return { ok: false, reason: 'invalid_record' }

  try {
    const db = env.CATALOGUE_DB
    const row = await db.prepare(`
      SELECT source_id, name, homepage_url, trust_state, added_by, source_category, enabled, created_at, last_checked_at
      FROM sources WHERE source_id = ? LIMIT 1
    `).bind(parsed.data.sourceId).first<SourceRow>()
    if (!row || !['trusted', 'suggested', 'pending'].includes(row.trust_state)) return { ok: false, reason: 'source_not_trusted' }
    const source: SourceRecord = {
      id: row.source_id, name: row.name, homepageUrl: row.homepage_url,
      trustState: row.trust_state, addedBy: row.added_by, enabled: row.enabled === 1,
      createdAt: row.created_at, lastCheckedAt: row.last_checked_at,
    }
    const preparedEvidence = parsed.data.evidence?.length ? parsed.data.evidence : [{
      id: `evidence-${crypto.randomUUID().replaceAll('-', '')}`, sourceId: source.id,
      fieldPath: row.trust_state === 'trusted' ? 'title' as const : 'other' as const,
      authorityRole: 'unknown' as const, pageUrl: parsed.data.pageUrl, excerpt: parsed.data.excerpt, confidence: 0.8,
    }]
    const evidenceSourceMismatch = preparedEvidence.some(item => item.sourceId !== source.id)
    const evidenceHostMismatch = !await evidencePagesBelongToLinkedSources(db, [source], preparedEvidence)
    if (evidenceSourceMismatch || (evidenceHostMismatch && !input.allowEvidenceHostWarning)) {
      return { ok: false, reason: 'invalid_record' }
    }

    const opportunityId = `opp-${crypto.randomUUID().replaceAll('-', '')}`
    const claimPrefix = `claim-${opportunityId}`
    const eventId = crypto.randomUUID()
    const now = nowSeconds()
    const summary = parsed.data.summary ?? 'Draft summary requires editorial completion. Verify the opportunity details against the cited source before publication.'
    const staffGuard = `(? = 'system:prompt-workflow' OR EXISTS (SELECT 1 FROM staff_access a WHERE a.staff_principal_id = ? AND a.active = 1 AND a.role IN ('editor', 'administrator')))`
    const opportunityGuard = `EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND editorial_state = 'draft' AND record_mode = 'illustrative')`
    const sourceGuard = `EXISTS (SELECT 1 FROM sources WHERE source_id = ? AND trust_state IN ('trusted', 'suggested', 'pending'))`
    const evidenceMethod = parsed.data.evidence?.length ? 'ai' : 'editor'
    const claimKindByFieldPath: Record<string, string> = {
      eventDate: 'event_date', event_date: 'event_date', deadline: 'deadline',
      eligibility: 'eligibility', fee: 'fee', funding: 'funding',
    }
    const claimEvidenceRows = preparedEvidence.flatMap(item => {
      const claimKind = claimKindByFieldPath[item.fieldPath]
      return claimKind ? [[`${claimPrefix}-${claimKind}`, opportunityId, item.id]] : []
    })
    const statements: D1PreparedStatement[] = [
      db.prepare(`INSERT INTO opportunities (
        opportunity_id, title, organizer, opportunity_type, summary, location_mode, location_label,
        open_state, editorial_state, record_mode, featured, created_at, updated_at, checked_at, published_at
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 'illustrative', 0, ?, ?, NULL, NULL
        WHERE ${sourceGuard} AND ${staffGuard}`)
        .bind(opportunityId, parsed.data.title, parsed.data.organizer ?? source.name, parsed.data.type ?? 'other', summary,
          parsed.data.locationMode ?? 'unknown', parsed.data.locationLabel ?? 'Needs editor review', parsed.data.openState ?? 'unknown', now, now, source.id, input.editorId, input.editorId),
      db.prepare(`INSERT INTO source_opportunities (source_id, opportunity_id)
        SELECT ?, ? WHERE ${opportunityGuard} AND ${sourceGuard} AND ${staffGuard}`)
        .bind(source.id, opportunityId, opportunityId, source.id, input.editorId, input.editorId),
      ...preparedEvidence.map(item => db.prepare(`INSERT INTO evidence_observations (
        evidence_id, opportunity_id, source_id, field_path, authority_role, page_url, excerpt, observed_at,
        extraction_method, confidence, review_state
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unreviewed'
        WHERE ${opportunityGuard} AND ${sourceGuard} AND ${staffGuard}`)
        .bind(item.id, opportunityId, source.id, item.fieldPath, item.authorityRole, item.pageUrl, item.excerpt, now, evidenceMethod, item.confidence, opportunityId, source.id, input.editorId, input.editorId)),
      ...(['event_date', 'deadline'] as const).map((kind, index) => {
        const date = index === 0 ? parsed.data.eventDate : parsed.data.deadline
        const state = date ? 'estimated' : 'unclear'
        const label = date ? `AI proposed ${date}; verify source` : 'Needs editor review'
        const claimSummary = date ? 'Date copied from an unverified research result. Confirm against the cited announcement.' : 'Not reviewed yet.'
        return db.prepare(`INSERT INTO opportunity_claims (
          claim_id, opportunity_id, claim_kind, state, display_label, summary, starts_on
        ) SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${opportunityGuard} AND ${staffGuard}`)
          .bind(`${claimPrefix}-${kind}`, opportunityId, kind, state, label, claimSummary, date ?? null, opportunityId, input.editorId, input.editorId)
      }),
      ...([
        ['eligibility', 'not_stated'], ['fee', 'unclear'],
      ] as const).map(([kind, state]) => db.prepare(`INSERT INTO opportunity_claims (
        claim_id, opportunity_id, claim_kind, state, display_label, summary
      ) SELECT ?, ?, ?, ?, 'Needs editor review', 'Not reviewed yet.' WHERE ${opportunityGuard} AND ${staffGuard}`)
        .bind(`${claimPrefix}-${kind}`, opportunityId, kind, state, opportunityId, input.editorId, input.editorId)),
      db.prepare(`INSERT INTO opportunity_claims (
        claim_id, opportunity_id, claim_kind, state, display_label, summary
      ) SELECT ?, ?, 'funding', ?, ?, ? WHERE ${opportunityGuard} AND ${staffGuard}`)
        .bind(`${claimPrefix}-funding`, opportunityId, parsed.data.costSupport?.state ?? 'unclear',
          parsed.data.costSupport?.state === 'confirmed' && parsed.data.costSupport.coverage === 'full' ? 'Cost supported'
            : parsed.data.costSupport?.state === 'confirmed' && parsed.data.costSupport.coverage === 'partial' ? 'Cost partially supported'
              : 'Participant cost support not established',
          parsed.data.costSupport?.summary ?? 'Participant cost support has not been established from the supplied evidence.', opportunityId, input.editorId, input.editorId),
      ...claimEvidenceRows.map(([claimId, evidenceOpportunityId, evidenceId]) => db.prepare(`INSERT OR IGNORE INTO claim_evidence (claim_id, opportunity_id, evidence_id)
        SELECT claim_id, ?, ? FROM opportunity_claims WHERE claim_id = ? AND opportunity_id = ? AND ${opportunityGuard} AND ${staffGuard}`)
        .bind(evidenceOpportunityId, evidenceId, claimId, evidenceOpportunityId, opportunityId, input.editorId, input.editorId)),
      ...(parsed.data.fields ?? []).map(fieldId => {
        const field = fields.find(item => item.id === fieldId)!
        return db.prepare(`INSERT INTO specialties (specialty_id, label, active) VALUES (?, ?, 1)
          ON CONFLICT(specialty_id) DO UPDATE SET label = excluded.label, active = excluded.active`).bind(field.id, field.label)
      }),
      ...(parsed.data.fields ?? []).map(fieldId => db.prepare(`INSERT INTO opportunity_specialties (opportunity_id, specialty_id)
        SELECT ?, ? WHERE ${opportunityGuard} AND ${staffGuard}`).bind(opportunityId, fieldId, opportunityId, input.editorId, input.editorId)),
      ...(parsed.data.formats ?? []).map(formatId => db.prepare(`INSERT INTO opportunity_formats (opportunity_id, format_id)
        SELECT ?, ? WHERE ${opportunityGuard} AND ${staffGuard}`).bind(opportunityId, formatId, opportunityId, input.editorId, input.editorId)),
      ...(parsed.data.topics ?? []).map(topic => db.prepare(`INSERT INTO opportunity_topics (opportunity_id, topic)
        SELECT ?, ? WHERE ${opportunityGuard} AND ${staffGuard}`).bind(opportunityId, topic, opportunityId, input.editorId, input.editorId)),
      db.prepare(`INSERT INTO administrative_audit (
        event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at
      ) SELECT ?, ?, 'manual_opportunity_draft_created', 'opportunity', ?, json_object('source_id', ?), ?
        WHERE ${opportunityGuard} AND ${staffGuard}`)
        .bind(eventId, automatedWorkflow ? null : input.editorId, opportunityId, source.id, now, opportunityId, input.editorId, input.editorId),
    ]
    const results = await db.batch(statements)
    if (results[0].meta.changes !== 1) return { ok: false, reason: 'source_not_trusted' }
    if (results.slice(1, -1).some(result => result.meta.changes !== 1) || results.at(-1)?.meta.changes !== 1) {
      return { ok: false, reason: 'database_error' }
    }
    return { ok: true, opportunityId }
  } catch { return { ok: false, reason: 'database_error' } }
}

/** Links an already-approved source to an editable draft so its evidence can be attributed correctly. */
export async function linkTrustedSourceToEditorialDraft(
  env: OpportunityDraftEnv,
  input: { editorId: string; opportunityId: string; sourceId: string },
): Promise<DraftSourceLinkResult> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  if (!/^opp-[a-f0-9]{32}$/.test(input.opportunityId) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.sourceId) || !/^[\w:-]{1,128}$/.test(input.editorId)) {
    return { ok: false, reason: 'invalid_record' }
  }

  const db = env.CATALOGUE_DB
  try {
    const [source, opportunity, existing] = await Promise.all([
      db.prepare(`SELECT source_id FROM sources WHERE source_id = ? AND trust_state IN ('trusted', 'suggested', 'pending') LIMIT 1`)
        .bind(input.sourceId).first<{ source_id: string }>(),
      db.prepare(`SELECT opportunity_id, updated_at FROM opportunities WHERE opportunity_id = ? AND editorial_state IN ('draft', 'in_review') AND record_mode = 'illustrative' LIMIT 1`)
        .bind(input.opportunityId).first<{ opportunity_id: string; updated_at: string }>(),
      db.prepare(`SELECT source_id FROM source_opportunities WHERE source_id = ? AND opportunity_id = ? LIMIT 1`)
        .bind(input.sourceId, input.opportunityId).first<{ source_id: string }>(),
    ])
    if (!source) return { ok: false, reason: 'source_not_trusted' }
    if (!opportunity) return { ok: false, reason: 'not_found' }
    if (existing) return { ok: true, linked: false }

    const eventId = crypto.randomUUID()
    const now = nextTimestampAfter(opportunity.updated_at)
    const results = await db.batch([
      db.prepare(`
        INSERT OR IGNORE INTO source_opportunities (source_id, opportunity_id)
        SELECT ?, ?
        WHERE EXISTS (SELECT 1 FROM sources WHERE source_id = ? AND trust_state IN ('trusted', 'suggested', 'pending'))
          AND EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND updated_at = ? AND editorial_state IN ('draft', 'in_review') AND record_mode = 'illustrative')
          AND EXISTS (SELECT 1 FROM staff_access WHERE staff_principal_id = ? AND active = 1 AND role IN ('editor', 'administrator'))
      `).bind(input.sourceId, input.opportunityId, input.sourceId, input.opportunityId, opportunity.updated_at, input.editorId),
      db.prepare(`
        UPDATE opportunities SET updated_at = ?
        WHERE changes() = 1 AND opportunity_id = ? AND updated_at = ?
          AND editorial_state IN ('draft', 'in_review') AND record_mode = 'illustrative'
          AND EXISTS (SELECT 1 FROM sources WHERE source_id = ? AND trust_state IN ('trusted', 'suggested', 'pending'))
          AND EXISTS (SELECT 1 FROM staff_access WHERE staff_principal_id = ? AND active = 1 AND role IN ('editor', 'administrator'))
      `).bind(now, input.opportunityId, opportunity.updated_at, input.sourceId, input.editorId),
      db.prepare(`
        INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
        SELECT ?, ?, 'source_linked_to_draft', 'opportunity', ?, json_object('source_id', ?), ?
        WHERE changes() = 1 AND EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND updated_at = ?)
          AND EXISTS (SELECT 1 FROM staff_access WHERE staff_principal_id = ? AND active = 1 AND role IN ('editor', 'administrator'))
      `).bind(eventId, input.editorId, input.opportunityId, input.sourceId, now, input.opportunityId, now, input.editorId),
    ])
    if (results.every(result => result.meta.changes === 1)) return { ok: true, linked: true }
    if (results.some(result => result.meta.changes !== 0)) return { ok: false, reason: 'database_error' }

    const [currentSource, currentOpportunity, currentLink] = await Promise.all([
      db.prepare(`SELECT source_id FROM sources WHERE source_id = ? AND trust_state IN ('trusted', 'suggested', 'pending') LIMIT 1`)
        .bind(input.sourceId).first<{ source_id: string }>(),
      db.prepare(`SELECT opportunity_id, updated_at FROM opportunities WHERE opportunity_id = ? AND editorial_state IN ('draft', 'in_review') AND record_mode = 'illustrative' LIMIT 1`)
        .bind(input.opportunityId).first<{ opportunity_id: string; updated_at: string }>(),
      db.prepare(`SELECT source_id FROM source_opportunities WHERE source_id = ? AND opportunity_id = ? LIMIT 1`)
        .bind(input.sourceId, input.opportunityId).first<{ source_id: string }>(),
    ])
    if (!currentSource) return { ok: false, reason: 'source_not_trusted' }
    if (!currentOpportunity) return { ok: false, reason: 'not_found' }
    if (currentLink) return { ok: true, linked: false }
    if (currentOpportunity.updated_at !== opportunity.updated_at) return { ok: false, reason: 'stale_draft' }
    return { ok: false, reason: 'database_error' }
  } catch { return { ok: false, reason: 'database_error' } }
}

/** Removes an unused source from an editable draft while preserving optimistic versioning and audit history. */
export async function unlinkSourceFromEditorialDraft(
  env: OpportunityDraftEnv,
  input: { editorId: string; opportunityId: string; sourceId: string },
): Promise<DraftSourceUnlinkResult> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  if (!/^opp-[a-f0-9]{32}$/.test(input.opportunityId) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.sourceId) || !/^[\w:-]{1,128}$/.test(input.editorId)) {
    return { ok: false, reason: 'invalid_record' }
  }

  const db = env.CATALOGUE_DB
  try {
    const [opportunity, link, evidence, sourceCount] = await Promise.all([
      db.prepare(`SELECT opportunity_id, updated_at FROM opportunities WHERE opportunity_id = ? AND editorial_state IN ('draft', 'in_review') AND record_mode = 'illustrative' LIMIT 1`)
        .bind(input.opportunityId).first<{ opportunity_id: string; updated_at: string }>(),
      db.prepare(`SELECT source_id FROM source_opportunities WHERE source_id = ? AND opportunity_id = ? LIMIT 1`)
        .bind(input.sourceId, input.opportunityId).first<{ source_id: string }>(),
      db.prepare(`SELECT evidence_id FROM evidence_observations WHERE source_id = ? AND opportunity_id = ? LIMIT 1`)
        .bind(input.sourceId, input.opportunityId).first<{ evidence_id: string }>(),
      db.prepare(`SELECT COUNT(*) AS count FROM source_opportunities WHERE opportunity_id = ?`)
        .bind(input.opportunityId).first<{ count: number }>(),
    ])
    if (!opportunity) return { ok: false, reason: 'not_found' }
    if (!link) return { ok: true, unlinked: false }
    if (evidence) return { ok: false, reason: 'source_in_use' }
    if ((sourceCount?.count ?? 0) <= 1) return { ok: false, reason: 'last_source' }

    const now = nextTimestampAfter(opportunity.updated_at)
    const eventId = crypto.randomUUID()
    const results = await db.batch([
      db.prepare(`
        DELETE FROM source_opportunities
        WHERE source_id = ? AND opportunity_id = ? AND EXISTS (
          SELECT 1 FROM opportunities WHERE opportunity_id = ? AND updated_at = ?
            AND editorial_state IN ('draft', 'in_review') AND record_mode = 'illustrative'
        ) AND EXISTS (
          SELECT 1 FROM staff_access WHERE staff_principal_id = ? AND active = 1 AND role IN ('editor', 'administrator')
        ) AND NOT EXISTS (
          SELECT 1 FROM evidence_observations WHERE source_id = ? AND opportunity_id = ?
        ) AND (
          SELECT COUNT(*) FROM source_opportunities WHERE opportunity_id = ?
        ) > 1
      `).bind(input.sourceId, input.opportunityId, input.opportunityId, opportunity.updated_at, input.editorId, input.sourceId, input.opportunityId, input.opportunityId),
      db.prepare(`
        UPDATE opportunities SET updated_at = ?
        WHERE changes() = 1 AND opportunity_id = ? AND updated_at = ?
          AND editorial_state IN ('draft', 'in_review') AND record_mode = 'illustrative'
          AND EXISTS (SELECT 1 FROM staff_access WHERE staff_principal_id = ? AND active = 1 AND role IN ('editor', 'administrator'))
      `).bind(now, input.opportunityId, opportunity.updated_at, input.editorId),
      db.prepare(`
        INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
        SELECT ?, ?, 'trusted_source_unlinked_from_draft', 'opportunity', ?, json_object('source_id', ?), ?
        WHERE changes() = 1 AND EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND updated_at = ?)
          AND EXISTS (SELECT 1 FROM staff_access WHERE staff_principal_id = ? AND active = 1 AND role IN ('editor', 'administrator'))
      `).bind(eventId, input.editorId, input.opportunityId, input.sourceId, now, input.opportunityId, now, input.editorId),
    ])
    if (results.every(result => result.meta.changes === 1)) return { ok: true, unlinked: true }
    if (results.some(result => result.meta.changes !== 0)) return { ok: false, reason: 'database_error' }

    const [currentOpportunity, currentLink, currentEvidence, currentSourceCount] = await Promise.all([
      db.prepare(`SELECT opportunity_id, updated_at FROM opportunities WHERE opportunity_id = ? AND editorial_state IN ('draft', 'in_review') AND record_mode = 'illustrative' LIMIT 1`)
        .bind(input.opportunityId).first<{ opportunity_id: string; updated_at: string }>(),
      db.prepare(`SELECT source_id FROM source_opportunities WHERE source_id = ? AND opportunity_id = ? LIMIT 1`)
        .bind(input.sourceId, input.opportunityId).first<{ source_id: string }>(),
      db.prepare(`SELECT evidence_id FROM evidence_observations WHERE source_id = ? AND opportunity_id = ? LIMIT 1`)
        .bind(input.sourceId, input.opportunityId).first<{ evidence_id: string }>(),
      db.prepare(`SELECT COUNT(*) AS count FROM source_opportunities WHERE opportunity_id = ?`)
        .bind(input.opportunityId).first<{ count: number }>(),
    ])
    if (!currentOpportunity) return { ok: false, reason: 'not_found' }
    if (currentOpportunity.updated_at !== opportunity.updated_at) return { ok: false, reason: 'stale_draft' }
    if (currentEvidence) return { ok: false, reason: 'source_in_use' }
    if (currentLink && (currentSourceCount?.count ?? 0) <= 1) return { ok: false, reason: 'last_source' }
    if (!currentLink) return { ok: true, unlinked: false }
    return { ok: false, reason: 'database_error' }
  } catch { return { ok: false, reason: 'database_error' } }
}

export type ResearchFollowUpUpdate = {
  title: string
  sourceUrl: string
  field: 'eventDate' | 'deadline' | 'eligibility' | 'fee' | 'funding' | 'location' | 'openState'
  value: string | { mode: 'in_person' | 'online' | 'hybrid'; label: string }
  evidenceUrl: string
  quote: string
}

/** Applies follow-up findings only to matching private drafts, keeping every new detail unreviewed. */
export async function applyResearchFollowUpUpdates(
  env: OpportunityDraftEnv,
  input: { editorId: string; runId: string; updates: ResearchFollowUpUpdate[] },
): Promise<{ ok: true; applied: number; skipped: number; unmatched: number } | { ok: false; reason: 'database_unavailable' | 'database_error' }> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  const db = env.CATALOGUE_DB
  let applied = 0
  let skipped = 0
  let unmatched = 0
  const grouped = new Map<string, ResearchFollowUpUpdate[]>()
  for (const update of input.updates) {
    const key = JSON.stringify([update.title, update.sourceUrl])
    grouped.set(key, [...(grouped.get(key) ?? []), update])
  }

  try {
    for (const group of grouped.values()) {
      const lead = group[0]
      const found = await db.prepare(`
        SELECT DISTINCT o.opportunity_id, o.updated_at, o.location_mode, o.location_label, o.open_state
        FROM opportunities o JOIN evidence_observations e ON e.opportunity_id = o.opportunity_id
        WHERE o.title = ? AND lower(e.page_url) = lower(?)
          AND o.editorial_state = 'draft' AND o.record_mode = 'illustrative'
        LIMIT 2
      `).bind(lead.title, lead.sourceUrl).all<{ opportunity_id: string; updated_at: string; location_mode: string; location_label: string; open_state: string }>()
      const matches = found.results ?? []
      if (matches.length !== 1) { unmatched += group.length; continue }
      const opportunity = matches[0]
      const [sources, claims] = await Promise.all([
        db.prepare(`SELECT s.source_id, s.homepage_url FROM source_opportunities so JOIN sources s ON s.source_id = so.source_id WHERE so.opportunity_id = ?`)
          .bind(opportunity.opportunity_id).all<{ source_id: string; homepage_url: string }>(),
        db.prepare(`SELECT claim_kind, state, starts_on FROM opportunity_claims WHERE opportunity_id = ?`)
          .bind(opportunity.opportunity_id).all<{ claim_kind: string; state: string; starts_on: string | null }>(),
      ])
      const claimMap = new Map((claims.results ?? []).map(claim => [claim.claim_kind, claim]))
      const accepted: Array<{ update: ResearchFollowUpUpdate; sourceId: string; fieldPath: string; claimKind?: string; claimState?: string; claimValue?: string | null }> = []
      const seenFields = new Set<ResearchFollowUpUpdate['field']>()
      let nextLocationMode = opportunity.location_mode
      let nextLocationLabel = opportunity.location_label
      let nextOpenState = opportunity.open_state
      for (const update of group) {
        if (seenFields.has(update.field)) { skipped++; continue }
        seenFields.add(update.field)
        let cited: URL
        try {
          cited = new URL(update.evidenceUrl)
          if (cited.protocol !== 'https:' || cited.username || cited.password || (cited.port && cited.port !== '443')) { skipped++; continue }
        } catch { skipped++; continue }
        const source = (sources.results ?? []).find(item => {
          try {
            const host = new URL(item.homepage_url).hostname.toLowerCase().replace(/^www\./, '')
            return host === cited.hostname.toLowerCase().replace(/^www\./, '')
          } catch { return false }
        })
        if (!source) { skipped++; continue }
        const priorEvidence = await db.prepare(`SELECT 1 AS present FROM evidence_observations
          WHERE opportunity_id = ? AND field_path = ? AND lower(page_url) = lower(?) AND excerpt = ? AND extraction_method = 'ai' LIMIT 1`)
          .bind(opportunity.opportunity_id, update.field === 'openState' ? 'other' : update.field, update.evidenceUrl, update.quote).first()
        if (priorEvidence) { skipped++; continue }
        const claimKind = update.field === 'eventDate' ? 'event_date' : update.field === 'deadline' ? 'deadline' : update.field === 'eligibility' ? 'eligibility' : update.field === 'fee' ? 'fee' : update.field === 'funding' ? 'funding' : undefined
        if (claimKind) {
          const claim = claimMap.get(claimKind)
          if (!claim) { skipped++; continue }
          const canUpdate = claimKind === 'event_date' ? ['unclear', 'not_announced'].includes(claim.state) && !claim.starts_on
            : claimKind === 'deadline' ? ['unclear', 'not_announced'].includes(claim.state) && !claim.starts_on
              : claimKind === 'eligibility' ? ['not_stated', 'unclear'].includes(claim.state)
                : ['unclear', 'not_found'].includes(claim.state)
          if (!canUpdate) { skipped++; continue }
          if (update.field === 'eventDate' || update.field === 'deadline') {
            const isRolling = update.field === 'deadline' && update.value === 'rolling'
            if (!isRolling && (typeof update.value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(update.value) || new Date(`${update.value}T00:00:00.000Z`).toISOString().slice(0, 10) !== update.value)) { skipped++; continue }
            accepted.push({ update, sourceId: source.source_id, fieldPath: update.field, claimKind, claimState: isRolling ? 'rolling' : 'estimated', claimValue: isRolling ? null : update.value as string })
          } else {
            if (typeof update.value !== 'string' || !update.value.trim()) { skipped++; continue }
            accepted.push({ update, sourceId: source.source_id, fieldPath: update.field, claimKind, claimState: 'unclear', claimValue: update.value.trim() })
          }
          continue
        }
        if (update.field === 'location') {
          if (opportunity.location_mode !== 'unknown' || typeof update.value !== 'object' || !update.value.label.trim()) { skipped++; continue }
          nextLocationMode = update.value.mode
          nextLocationLabel = update.value.label.trim().slice(0, 160)
          accepted.push({ update, sourceId: source.source_id, fieldPath: 'location' })
          continue
        }
        if (update.field === 'openState') {
          if (opportunity.open_state !== 'unknown' || !['open', 'closed'].includes(String(update.value))) { skipped++; continue }
          nextOpenState = String(update.value)
          accepted.push({ update, sourceId: source.source_id, fieldPath: 'other' })
        }
      }
      if (!accepted.length) continue

      const updatedAt = nextTimestampAfter(opportunity.updated_at)
      const guard = `EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND updated_at = ? AND editorial_state = 'draft' AND record_mode = 'illustrative')`
      const staffGuard = `EXISTS (SELECT 1 FROM staff_access WHERE staff_principal_id = ? AND active = 1 AND role IN ('editor', 'administrator'))`
      const statements: D1PreparedStatement[] = [db.prepare(`UPDATE opportunities SET location_mode = ?, location_label = ?, open_state = ?, updated_at = ?
        WHERE opportunity_id = ? AND updated_at = ? AND editorial_state = 'draft' AND record_mode = 'illustrative' AND ${staffGuard}`)
        .bind(nextLocationMode, nextLocationLabel, nextOpenState, updatedAt, opportunity.opportunity_id, opportunity.updated_at, input.editorId)]
      for (const item of accepted) {
        const evidenceId = `ev-${crypto.randomUUID().replaceAll('-', '')}`
        const unverifiedLabel = typeof item.update.value === 'object' ? item.update.value.label : String(item.update.value)
        if (item.claimKind) {
          const displayLabel = item.claimKind === 'event_date' || item.claimKind === 'deadline'
            ? item.claimState === 'rolling' ? 'Rolling deadline (AI follow-up)' : `AI found ${item.claimValue}`
            : `AI found: ${unverifiedLabel}`.slice(0, 160)
          const summary = 'AI follow-up finding with a retained source quote. Available for optional staff spot-check; not staff-confirmed.'
          statements.push(db.prepare(`UPDATE opportunity_claims SET state = ?, display_label = ?, starts_on = ?, summary = ?
            WHERE opportunity_id = ? AND claim_kind = ? AND ${guard} AND ${staffGuard}`)
            .bind(item.claimState, displayLabel, item.claimValue?.match(/^\d{4}-\d{2}-\d{2}$/) ? item.claimValue : null, summary,
              opportunity.opportunity_id, item.claimKind, opportunity.opportunity_id, updatedAt, input.editorId))
        }
        statements.push(db.prepare(`INSERT INTO evidence_observations (
          evidence_id, opportunity_id, source_id, field_path, authority_role, page_url, excerpt, observed_at, extraction_method, confidence, review_state
        ) SELECT ?, ?, ?, ?, 'unknown', ?, ?, ?, 'ai', 0.35, 'unreviewed'
          WHERE ${guard} AND EXISTS (SELECT 1 FROM source_opportunities WHERE source_id = ? AND opportunity_id = ?) AND ${staffGuard}`)
          .bind(evidenceId, opportunity.opportunity_id, item.sourceId, item.fieldPath, item.update.evidenceUrl, item.update.quote, updatedAt,
            opportunity.opportunity_id, updatedAt, item.sourceId, opportunity.opportunity_id, input.editorId))
        if (item.claimKind) statements.push(db.prepare(`INSERT INTO claim_evidence (claim_id, opportunity_id, evidence_id)
          SELECT claim_id, ?, ? FROM opportunity_claims WHERE opportunity_id = ? AND claim_kind = ? AND ${guard} AND ${staffGuard}`)
          .bind(opportunity.opportunity_id, evidenceId, opportunity.opportunity_id, item.claimKind, opportunity.opportunity_id, updatedAt, input.editorId))
      }
      statements.push(db.prepare(`INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
        SELECT ?, ?, 'research_follow_up_applied', 'opportunity', ?, json_object('run_id', ?, 'unverified_updates', ?), ?
        WHERE ${guard} AND ${staffGuard}`)
        .bind(crypto.randomUUID(), input.editorId, opportunity.opportunity_id, input.runId, accepted.length, updatedAt,
          opportunity.opportunity_id, updatedAt, input.editorId))
      const results = await db.batch(statements)
      if (results[0]?.meta.changes !== 1 || results.slice(1, -1).some(result => result.meta.changes !== 1) || results.at(-1)?.meta.changes !== 1) {
        return { ok: false, reason: 'database_error' }
      }
      applied += accepted.length
    }
    return { ok: true, applied, skipped, unmatched }
  } catch { return { ok: false, reason: 'database_error' } }
}

/** Adds only evidence-backed missing details to an existing draft or published opportunity. */
export async function mergePromptWorkflowLeadIntoExisting(
  env: OpportunityDraftEnv,
  input: { opportunityId: string; runId: string; lead: PromptWorkflowLeadMergeInput },
): Promise<{ ok: true; updatedFields: string[] } | { ok: false; reason: 'database_unavailable' | 'not_found' | 'stale_draft' | 'invalid_record' | 'database_error' }> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  const db = env.CATALOGUE_DB
  try {
    const loaded = await loadDraftBundle(db, input.opportunityId)
    if (!loaded || !['draft', 'published'].includes(loaded.row.editorial_state)) return { ok: false, reason: 'not_found' }
    const current = loaded.bundle.opportunities[0]
    const sourceAuthorityRole = input.lead.sourceAuthority === 'official' ? 'primary' : input.lead.sourceAuthority === 'aggregator' ? 'discovery' : 'unknown'
    const fieldPathByInput: Record<string, EvidenceRecord['fieldPath']> = {
      eventdate: 'eventDate', event_date: 'eventDate', deadline: 'deadline', applicationdeadline: 'deadline', application_deadline: 'deadline',
      funding: 'funding', fundingsupport: 'funding', travelsupport: 'funding',
      location: 'location', applicationstatus: 'other', application_status: 'other', openstatus: 'other', open_status: 'other',
    }
    const neededEvidenceFields = new Set<string>()
    const locationLabel = input.lead.locationLabel?.trim()
    if (!current.eventDate.startsOn && ['unclear', 'not_announced'].includes(current.eventDate.state) && input.lead.eventDate) neededEvidenceFields.add('eventDate')
    if (!current.deadline.startsOn && ['unclear', 'not_announced'].includes(current.deadline.state) && input.lead.deadline) neededEvidenceFields.add('deadline')
    if (current.location.mode === 'unknown' && input.lead.locationMode && input.lead.locationMode !== 'unknown' && locationLabel && !['unknown', 'not found', 'not available'].includes(locationLabel.toLowerCase())) neededEvidenceFields.add('location')
    if (current.openState === 'unknown' && ['open', 'closed'].includes(input.lead.openState ?? 'unknown')) neededEvidenceFields.add('openState')
    if (current.funding.state !== 'confirmed' && input.lead.costSupport?.state === 'confirmed') neededEvidenceFields.add('costSupport')

    const availableSources = loaded.bundle.sources
    const allowedHostRows = availableSources.length
      ? await db.prepare(`SELECT source_id, hostname FROM source_allowed_hosts WHERE source_id IN (${availableSources.map(() => '?').join(', ')})`)
        .bind(...availableSources.map(source => source.id)).all<{ source_id: string; hostname: string }>()
      : { results: [] as Array<{ source_id: string; hostname: string }> }
    const allowedHostsBySource = new Map(availableSources.map(source => [source.id, new Set<string>()]))
    for (const source of availableSources) {
      if (!source.homepageUrl) continue
      try { allowedHostsBySource.get(source.id)?.add(new URL(source.homepageUrl).hostname.toLowerCase()) }
      catch { /* Invalid source homepages are excluded from matching. */ }
    }
    for (const row of allowedHostRows.results ?? []) allowedHostsBySource.get(row.source_id)?.add(row.hostname.toLowerCase())
    const evidenceByField = new Map<string, EvidenceRecord>()
    const evidenceToInsert: EvidenceRecord[] = []
    for (const entry of input.lead.evidence ?? []) {
      const fieldPath = fieldPathByInput[entry.field.trim().toLowerCase()]
      const targetField = fieldPath === 'eventDate' ? 'eventDate' : fieldPath === 'deadline' ? 'deadline' : fieldPath === 'location' ? 'location' : fieldPath === 'funding' ? 'costSupport' : fieldPath === 'other' ? 'openState' : ''
      if (!targetField || !neededEvidenceFields.has(targetField) || evidenceByField.has(targetField) || !entry.quote.trim() || entry.quote.trim().length > 2_000) continue
      let cited: URL
      try {
        cited = new URL(entry.url)
        if (cited.protocol !== 'https:' || cited.username || cited.password || (cited.port && cited.port !== '443')) continue
      } catch { continue }
      const linkedSource = availableSources.find(source => {
        if (loaded.bundle.evidence.some(existing => existing.sourceId === source.id && existing.pageUrl.toLowerCase() === cited.href.toLowerCase())) return true
        const hosts = allowedHostsBySource.get(source.id) ?? new Set<string>()
        const citedHost = cited.hostname.toLowerCase().replace(/^www\./, '')
        return [...hosts].some(host => host.toLowerCase().replace(/^www\./, '') === citedHost)
      })
      if (!linkedSource) continue
      const existingEvidence = loaded.bundle.evidence.find(item => item.sourceId === linkedSource.id && item.fieldPath === fieldPath &&
        item.pageUrl.toLowerCase() === cited.href.toLowerCase() && item.excerpt === entry.quote.trim())
      if (existingEvidence) { evidenceByField.set(targetField, existingEvidence); continue }
      const evidence: EvidenceRecord = {
        id: `ev-${crypto.randomUUID().replaceAll('-', '')}`, opportunityId: input.opportunityId, sourceId: linkedSource.id,
        fieldPath, authorityRole: entry.authorityRole ?? sourceAuthorityRole, pageUrl: entry.url,
        excerpt: entry.quote.trim(), observedAt: nowSeconds(), extractionMethod: 'ai', confidence: 0.7,
        reviewState: loaded.row.editorial_state === 'published' ? 'accepted' : 'unreviewed',
      }
      evidenceByField.set(targetField, evidence)
      evidenceToInsert.push(evidence)
    }

    const updatedFields: string[] = []
    let eventDate = current.eventDate
    let deadline = current.deadline
    let location = current.location
    let funding = current.funding
    let openState = current.openState
    const eventEvidence = evidenceByField.get('eventDate')
    if (eventEvidence && input.lead.eventDate) {
      eventDate = { ...eventDate, state: 'estimated', displayLabel: `AI found ${input.lead.eventDate}`, startsOn: input.lead.eventDate, endsOn: null, evidenceIds: [...new Set([...eventDate.evidenceIds, eventEvidence.id])], competingClaims: [] }
      updatedFields.push('event date')
    }
    const deadlineEvidence = evidenceByField.get('deadline')
    if (deadlineEvidence && input.lead.deadline) {
      deadline = { ...deadline, state: 'estimated', displayLabel: `AI found ${input.lead.deadline}`, startsOn: input.lead.deadline, endsOn: null, evidenceIds: [...new Set([...deadline.evidenceIds, deadlineEvidence.id])], competingClaims: [] }
      updatedFields.push('deadline')
    }
    const locationEvidence = evidenceByField.get('location')
    if (locationEvidence && location.mode === 'unknown' && input.lead.locationMode && input.lead.locationMode !== 'unknown' && locationLabel && !['unknown', 'not found', 'not available'].includes(locationLabel.toLowerCase())) {
      location = { mode: input.lead.locationMode, label: locationLabel.slice(0, 160) }
      updatedFields.push('location')
    }
    const statusEvidence = evidenceByField.get('openState')
    if (statusEvidence && openState === 'unknown' && ['open', 'closed'].includes(input.lead.openState ?? 'unknown')) {
      openState = input.lead.openState!
      updatedFields.push('application status')
    }
    const fundingEvidence = evidenceByField.get('costSupport')
    if (fundingEvidence && input.lead.costSupport?.state === 'confirmed' && funding.state !== 'confirmed') {
      funding = {
        ...funding, state: 'confirmed',
        displayLabel: input.lead.costSupport.coverage === 'full' ? 'Cost supported' : input.lead.costSupport.coverage === 'partial' ? 'Cost partially supported' : 'Participant cost support confirmed',
        summary: input.lead.costSupport.summary.slice(0, 1_000),
        evidenceIds: [...new Set([...funding.evidenceIds, fundingEvidence.id])], competingClaims: [],
      }
      updatedFields.push('participant cost support')
    }
    if (!updatedFields.length) return { ok: true, updatedFields }

    const updatedAt = nextTimestampAfter(loaded.row.updated_at)
    const finalizedEvidence = evidenceToInsert.map(item => ({ ...item, observedAt: updatedAt }))
    const record: OpportunityRecord = { ...current, eventDate, deadline, location, funding, openState, updatedAt, evidenceIds: [...new Set([...current.evidenceIds, ...finalizedEvidence.map(item => item.id)])] }
    const allEvidence = [...loaded.bundle.evidence, ...finalizedEvidence]
    try { validateCatalogueBundle({ ...loaded.bundle, evidence: allEvidence, opportunities: [record] }) }
    catch { return { ok: false, reason: 'invalid_record' } }

    const dateClaims = [
      eventEvidence && eventDate.startsOn ? { kind: 'event_date', claim: eventDate } : null,
      deadlineEvidence && deadline.startsOn ? { kind: 'deadline', claim: deadline } : null,
    ].filter((item): item is { kind: 'event_date' | 'deadline'; claim: OpportunityRecord['eventDate'] | OpportunityRecord['deadline'] } => item !== null)
    const guardState = loaded.row.editorial_state
    const guardMode = loaded.row.record_mode
    const statements: D1PreparedStatement[] = [db.prepare(`UPDATE opportunities SET location_mode = ?, location_label = ?, open_state = ?, updated_at = ?
      WHERE opportunity_id = ? AND updated_at = ? AND editorial_state = ? AND record_mode = ?`)
      .bind(location.mode, location.label, openState, updatedAt, input.opportunityId, loaded.row.updated_at, guardState, guardMode)]
    const requiredChanges = [0]
    for (const item of dateClaims) {
      requiredChanges.push(statements.length)
      statements.push(db.prepare(`UPDATE opportunity_claims SET state = ?, display_label = ?, starts_on = ?, ends_on = NULL
        WHERE opportunity_id = ? AND claim_kind = ? AND EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND updated_at = ? AND editorial_state = ? AND record_mode = ?)`)
        .bind(item.claim.state, item.claim.displayLabel, item.claim.startsOn, input.opportunityId, item.kind, input.opportunityId, updatedAt, guardState, guardMode))
      const evidenceId = item.kind === 'event_date' ? eventEvidence!.id : deadlineEvidence!.id
      statements.push(db.prepare(`INSERT OR IGNORE INTO claim_evidence (claim_id, opportunity_id, evidence_id)
        SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND updated_at = ? AND editorial_state = ? AND record_mode = ?)`)
        .bind(`claim-${input.opportunityId}-${item.kind}`, input.opportunityId, evidenceId, input.opportunityId, updatedAt, guardState, guardMode))
    }
    if (fundingEvidence && funding.state === 'confirmed' && current.funding.state !== 'confirmed') {
      requiredChanges.push(statements.length)
      statements.push(db.prepare(`UPDATE opportunity_claims SET state = 'confirmed', display_label = ?, summary = ?
        WHERE opportunity_id = ? AND claim_kind = 'funding' AND EXISTS (
          SELECT 1 FROM opportunities WHERE opportunity_id = ? AND updated_at = ? AND editorial_state = ? AND record_mode = ?
        )`)
        .bind(funding.displayLabel, funding.summary, input.opportunityId, input.opportunityId, updatedAt, guardState, guardMode))
      statements.push(db.prepare(`INSERT OR IGNORE INTO claim_evidence (claim_id, opportunity_id, evidence_id)
        SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND updated_at = ? AND editorial_state = ? AND record_mode = ?)`)
        .bind(`claim-${input.opportunityId}-funding`, input.opportunityId, fundingEvidence.id, input.opportunityId, updatedAt, guardState, guardMode))
    }
    for (const evidence of evidenceToInsert) {
      requiredChanges.push(statements.length)
      statements.push(db.prepare(`INSERT INTO evidence_observations (
        evidence_id, opportunity_id, source_id, field_path, authority_role, page_url, excerpt, observed_at, extraction_method, confidence, review_state
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'ai', ?, ? WHERE EXISTS (
        SELECT 1 FROM opportunities WHERE opportunity_id = ? AND updated_at = ? AND editorial_state = ? AND record_mode = ?
      ) AND EXISTS (SELECT 1 FROM source_opportunities WHERE source_id = ? AND opportunity_id = ?)`)
        .bind(evidence.id, evidence.opportunityId, evidence.sourceId, evidence.fieldPath, evidence.authorityRole, evidence.pageUrl, evidence.excerpt,
          updatedAt, evidence.confidence, evidence.reviewState, input.opportunityId, updatedAt, guardState, guardMode, evidence.sourceId, input.opportunityId))
    }
    statements.push(db.prepare(`INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
      SELECT ?, NULL, 'prompt_workflow_duplicate_enriched', 'opportunity', ?, json_object('run_id', ?, 'fields', ?), ?
      WHERE EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND updated_at = ?)`)
      .bind(crypto.randomUUID(), input.opportunityId, input.runId, JSON.stringify(updatedFields), updatedAt, input.opportunityId, updatedAt))
    const results = await db.batch(statements)
    if (results[0]?.meta.changes !== 1) return { ok: false, reason: 'stale_draft' }
    if (requiredChanges.slice(1).some(index => results[index]?.meta.changes !== 1) || results.at(-1)?.meta.changes !== 1) return { ok: false, reason: 'database_error' }
    return { ok: true, updatedFields }
  } catch { return { ok: false, reason: 'database_error' } }
}

export async function getEditorialDraft(env: OpportunityDraftEnv, opportunityId: string): Promise<DraftStoreResult<EditorialDraftDetail>> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  try {
    const loaded = await loadDraftBundle(env.CATALOGUE_DB, opportunityId)
    if (!loaded) return { ok: false, reason: 'not_found' }
    const candidate = await env.CATALOGUE_DB.prepare(`
      SELECT item_url FROM source_candidates
      WHERE promoted_opportunity_id = ? AND review_state = 'promoted'
      ORDER BY created_at DESC LIMIT 1
    `).bind(opportunityId).first<{ item_url: string | null }>()
    const sourceIds = loaded.bundle.sources.map(source => source.id)
    const allowedHostRows = sourceIds.length
      ? await env.CATALOGUE_DB.prepare(`SELECT source_id, hostname FROM source_allowed_hosts WHERE source_id IN (${sourceIds.map(() => '?').join(', ')})`)
        .bind(...sourceIds).all<{ source_id: string; hostname: string }>()
      : { results: [] as Array<{ source_id: string; hostname: string }> }
    const allowedHostsBySource = new Map(sourceIds.map(sourceId => [sourceId, new Set<string>()]))
    for (const source of loaded.bundle.sources) {
      if (source.homepageUrl) {
        try {
          const homepage = new URL(source.homepageUrl)
          if (homepage.protocol === 'https:') allowedHostsBySource.get(source.id)?.add(homepage.hostname.toLowerCase())
        } catch { /* Invalid source URLs are surfaced as evidence warnings in the editor. */ }
      }
    }
    for (const row of allowedHostRows.results ?? []) allowedHostsBySource.get(row.source_id)?.add(row.hostname.toLowerCase())
    const record = loaded.bundle.opportunities[0]
    const data = {
      title: record.title, organizer: record.organizer, type: record.type, formats: record.formats,
      eventDate: record.eventDate, deadline: record.deadline, location: record.location,
      fields: record.fields, topics: record.topics, summary: record.summary, eligibility: record.eligibility,
      cost: record.cost, funding: record.funding, openState: record.openState, featured: record.featured,
      evidence: loaded.bundle.evidence.map(item => ({
        id: item.id, sourceId: item.sourceId, fieldPath: item.fieldPath, authorityRole: item.authorityRole, pageUrl: item.pageUrl,
        excerpt: item.excerpt, confidence: item.confidence,
      })),
    }
    return { ok: true, value: {
      opportunityId, updatedAt: loaded.row.updated_at, createdAt: loaded.row.created_at,
      candidateItemUrl: safeCandidateItemUrl(candidate?.item_url ?? null),
      editorialState: record.editorialState as 'draft' | 'in_review' | 'published', sourceIds: record.sourceIds,
      sources: loaded.bundle.sources.map(source => ({
        ...source,
        allowedHosts: [...(allowedHostsBySource.get(source.id) ?? new Set<string>())],
      })), data,
    } }
  } catch { return { ok: false, reason: 'database_error' } }
}

export async function saveEditorialDraft(
  env: OpportunityDraftEnv,
  input: { opportunityId: string; editorId: string; payload: unknown },
): Promise<DraftStoreResult<{ opportunityId: string; updatedAt: string; editorialState: 'draft' | 'in_review' | 'published' }>> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  const parsed = draftEditSchema.safeParse(input.payload)
  if (!parsed.success) return { ok: false, reason: 'invalid_record', details: parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })) }
  try {
    const db = env.CATALOGUE_DB
    const loaded = await loadDraftBundle(db, input.opportunityId)
    if (!loaded) return { ok: false, reason: 'not_found' }
    if (loaded.row.updated_at !== parsed.data.expectedUpdatedAt) return { ok: false, reason: 'stale_draft' }
    const isPublishedEdit = loaded.row.editorial_state === 'published' && parsed.data.editorialState === 'published'
    if ((loaded.row.editorial_state === 'published') !== (parsed.data.editorialState === 'published')) return { ok: false, reason: 'invalid_record', details: [{ path: 'editorialState', message: 'The saved card state changed. Reload the card before publishing.' }] }
    const recordMode: OpportunityRecord['recordMode'] = isPublishedEdit ? 'verified' : 'illustrative'
    const sourceIds = loaded.bundle.opportunities[0].sourceIds
    if (parsed.data.evidence.some(item => !sourceIds.includes(item.sourceId))) return { ok: false, reason: 'invalid_record', details: [{ path: 'evidence.sourceId', message: 'Every evidence item must belong to a source attached to this card.' }] }
    if (isPublishedEdit && !evidencePagesAreSafe(parsed.data.evidence)) return { ok: false, reason: 'invalid_record', details: [{ path: 'evidence.pageUrl', message: 'Evidence links must use a secure HTTPS page without embedded credentials or a nonstandard port.' }] }
    const updatedAt = nextTimestampAfter(loaded.row.updated_at)
    const previousEvidence = new Map(loaded.bundle.evidence.map(item => [item.id, item]))
    const evidence: EvidenceRecord[] = parsed.data.evidence.map(item => {
      const previous = previousEvidence.get(item.id)
      const unchanged = previous && previous.sourceId === item.sourceId && previous.fieldPath === item.fieldPath &&
        previous.authorityRole === item.authorityRole && previous.pageUrl === item.pageUrl && previous.excerpt === item.excerpt && previous.confidence === item.confidence
      return {
        ...item, opportunityId: input.opportunityId, observedAt: updatedAt,
        extractionMethod: unchanged ? previous.extractionMethod : 'editor', reviewState: unchanged ? previous.reviewState : 'unreviewed',
      }
    })
    const { expectedUpdatedAt: _expectedUpdatedAt, editorialState: _editorialState, evidence: _evidence, ...recordFields } = parsed.data
    const record: OpportunityRecord = {
      id: input.opportunityId, ...recordFields, editorialState: parsed.data.editorialState,
      sourceIds, evidenceIds: evidence.map(item => item.id), recordMode,
      adminVerified: isPublishedEdit, interestCount: 0,
      createdAt: loaded.row.created_at, updatedAt, checkedAt: isPublishedEdit ? loaded.row.checked_at : null,
    } as unknown as OpportunityRecord
    const bundle: CatalogueBundle = { sources: loaded.bundle.sources, evidence, opportunities: [record] }
    try { validateCatalogueBundle(bundle) } catch (error) {
      const message = error instanceof Error ? error.message : 'The card details do not match the catalogue format.'
      return { ok: false, reason: 'invalid_record', details: [{ path: 'card', message }] }
    }

    const claimRows = allClaimRows(parsed.data, input.opportunityId)
    const claimEvidenceRows = claimRows.flatMap(item => item.claim.evidenceIds.map(evidenceId => [item.id, input.opportunityId, evidenceId]))
    const variantRows = claimRows.flatMap(item => (item.claim.competingClaims ?? []).map(variant => ({
      id: `variant-${crypto.randomUUID().replaceAll('-', '')}`, claimId: item.id,
      displayLabel: variant.displayLabel, evidenceIds: variant.evidenceIds,
    })))
    const variantEvidenceRows = variantRows.flatMap(item => item.evidenceIds.map(evidenceId => [item.id, input.opportunityId, evidenceId]))
    const guard = `EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND updated_at = ? AND editorial_state = '${parsed.data.editorialState}' AND record_mode = '${recordMode}')`
    const actorGuard = `EXISTS (SELECT 1 FROM staff_access WHERE staff_principal_id = ? AND active = 1 AND role IN ('editor', 'administrator'))`
    const specialtyRows = fields.map(field => [field.id, field.label, 1])
    const statements: D1PreparedStatement[] = [
      db.prepare(`UPDATE opportunities SET title = ?, organizer = ?, opportunity_type = ?, summary = ?, location_mode = ?, location_label = ?, open_state = ?, editorial_state = ?, record_mode = ?, featured = ?, updated_at = ?, checked_at = CASE WHEN ? = 'published' THEN checked_at ELSE NULL END, published_at = CASE WHEN ? = 'published' THEN published_at ELSE NULL END
        WHERE opportunity_id = ? AND updated_at = ? AND ((editorial_state IN ('draft', 'in_review') AND record_mode = 'illustrative') OR (editorial_state = 'published' AND record_mode = 'verified' AND ? = 'published')) AND ${actorGuard}`)
        .bind(record.title, record.organizer, record.type, record.summary, record.location.mode, record.location.label, record.openState, parsed.data.editorialState, recordMode, Number(record.featured), updatedAt, parsed.data.editorialState, parsed.data.editorialState, input.opportunityId, parsed.data.expectedUpdatedAt, parsed.data.editorialState, input.editorId),
       db.prepare(`DELETE FROM opportunity_claims WHERE opportunity_id = ? AND ${guard}`).bind(input.opportunityId, input.opportunityId, updatedAt),
       db.prepare(`DELETE FROM evidence_observations WHERE opportunity_id = ? AND ${guard}`).bind(input.opportunityId, input.opportunityId, updatedAt),
       db.prepare(`DELETE FROM opportunity_specialties WHERE opportunity_id = ? AND ${guard}`).bind(input.opportunityId, input.opportunityId, updatedAt),
       db.prepare(`DELETE FROM opportunity_formats WHERE opportunity_id = ? AND ${guard}`).bind(input.opportunityId, input.opportunityId, updatedAt),
       db.prepare(`DELETE FROM opportunity_topics WHERE opportunity_id = ? AND ${guard}`).bind(input.opportunityId, input.opportunityId, updatedAt),
    ]
    for (const [specialtyId, label, active] of specialtyRows) {
      statements.push(db.prepare(`INSERT INTO specialties (specialty_id, label, active) VALUES (?, ?, ?) ON CONFLICT(specialty_id) DO UPDATE SET label = excluded.label, active = excluded.active`).bind(specialtyId, label, active))
    }
    const evidenceInsert = insertGuardedRows(db, 'evidence_observations', ['evidence_id', 'opportunity_id', 'source_id', 'field_path', 'authority_role', 'page_url', 'excerpt', 'observed_at', 'extraction_method', 'confidence', 'review_state'],
      evidence.map(item => [item.id, item.opportunityId, item.sourceId, item.fieldPath, item.authorityRole, item.pageUrl, item.excerpt, item.observedAt, item.extractionMethod, item.confidence, item.reviewState]), input.opportunityId, updatedAt, parsed.data.editorialState, recordMode)
    if (evidenceInsert) statements.push(evidenceInsert)
    const addGuard = (statement: D1PreparedStatement | null) => { if (statement) statements.push(statement) }
    addGuard(insertGuardedRows(db, 'opportunity_specialties', ['opportunity_id', 'specialty_id'], record.fields.map(id => [input.opportunityId, id]), input.opportunityId, updatedAt, parsed.data.editorialState, recordMode))
    addGuard(insertGuardedRows(db, 'opportunity_formats', ['opportunity_id', 'format_id'], record.formats.map(id => [input.opportunityId, id]), input.opportunityId, updatedAt, parsed.data.editorialState, recordMode))
    addGuard(insertGuardedRows(db, 'opportunity_topics', ['opportunity_id', 'topic'], record.topics.map(topic => [input.opportunityId, topic]), input.opportunityId, updatedAt, parsed.data.editorialState, recordMode))
    addGuard(insertGuardedRows(db, 'opportunity_claims', ['claim_id', 'opportunity_id', 'claim_kind', 'state', 'display_label', 'starts_on', 'ends_on', 'amount', 'currency', 'summary'],
      claimRows.map(item => [item.id, input.opportunityId, item.kind, item.claim.state, item.claim.displayLabel, item.startsOn, item.endsOn, item.amount, item.currency, item.summary]), input.opportunityId, updatedAt, parsed.data.editorialState, recordMode))
    addGuard(insertGuardedRows(db, 'claim_evidence', ['claim_id', 'opportunity_id', 'evidence_id'], claimEvidenceRows, input.opportunityId, updatedAt, parsed.data.editorialState, recordMode))
    addGuard(insertGuardedRows(db, 'claim_variants', ['variant_id', 'claim_id', 'opportunity_id', 'display_label'],
      variantRows.map(item => [item.id, item.claimId, input.opportunityId, item.displayLabel]), input.opportunityId, updatedAt, parsed.data.editorialState, recordMode))
    addGuard(insertGuardedRows(db, 'variant_evidence', ['variant_id', 'opportunity_id', 'evidence_id'], variantEvidenceRows, input.opportunityId, updatedAt, parsed.data.editorialState, recordMode))
    statements.push(db.prepare(`INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
      SELECT ?, ?, ?, 'opportunity', ?, json_object('editorial_state', ?), ? WHERE EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND updated_at = ?)`)
      .bind(crypto.randomUUID(), input.editorId, isPublishedEdit ? 'published_opportunity_edited' : 'editorial_draft_saved', input.opportunityId, parsed.data.editorialState, updatedAt, input.opportunityId, updatedAt))
    const results = await db.batch(statements)
    if (results[0].meta.changes !== 1) return { ok: false, reason: 'stale_draft' }
    if (results.at(-1)?.meta.changes !== 1) return { ok: false, reason: 'database_error' }
    return { ok: true, value: { opportunityId: input.opportunityId, updatedAt, editorialState: parsed.data.editorialState } }
  } catch { return { ok: false, reason: 'database_error' } }
}

export async function publishEditorialDraft(
  env: OpportunityDraftEnv,
  input: { opportunityId: string; editorId: string; expectedUpdatedAt: string },
): Promise<DraftStoreResult<{ opportunityId: string; publishedAt: string }>> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  try {
    const db = env.CATALOGUE_DB
    const loaded = await loadDraftBundle(db, input.opportunityId)
    if (!loaded || !['draft', 'in_review'].includes(loaded.row.editorial_state)) return { ok: false, reason: 'not_found' }
    if (loaded.row.updated_at !== input.expectedUpdatedAt) return { ok: false, reason: 'stale_draft' }
    if (loaded.bundle.sources.some(source => !['trusted', 'suggested', 'pending'].includes(source.trustState))) return { ok: false, reason: 'invalid_record', details: [{ path: 'source', message: 'A source attached to this card is paused or rejected. Replace it with an available source to publish.' }] }
    if (!evidencePagesAreSafe(loaded.bundle.evidence)) return { ok: false, reason: 'invalid_record', details: [{ path: 'evidence.pageUrl', message: 'Evidence links must use a secure HTTPS page without embedded credentials or a nonstandard port.' }] }
    const current = loaded.bundle.opportunities[0]
    const publishedAt = nextTimestampAfter(input.expectedUpdatedAt)
    const published: OpportunityRecord = { ...current, editorialState: 'published', recordMode: 'verified', checkedAt: publishedAt, updatedAt: publishedAt }
    const acceptedEvidence = loaded.bundle.evidence.map(item => ({ ...item, reviewState: 'accepted' as const, observedAt: publishedAt }))
    try { validateCatalogueBundle({ sources: loaded.bundle.sources, evidence: acceptedEvidence, opportunities: [published] }) }
    catch (error) {
      const message = error instanceof Error ? error.message : 'The card details do not match the catalogue format.'
      return { ok: false, reason: 'invalid_record', details: [{ path: 'card', message }] }
    }
    const results = await db.batch([
      db.prepare(`UPDATE opportunities SET editorial_state = 'published', record_mode = 'verified', checked_at = ?, published_at = ?, updated_at = ?
        WHERE opportunity_id = ? AND editorial_state IN ('draft', 'in_review') AND record_mode = 'illustrative' AND updated_at = ?
          AND EXISTS (SELECT 1 FROM source_opportunities so WHERE so.opportunity_id = opportunities.opportunity_id)
          AND NOT EXISTS (SELECT 1 FROM source_opportunities so JOIN sources s ON s.source_id = so.source_id
            WHERE so.opportunity_id = opportunities.opportunity_id AND s.trust_state NOT IN ('trusted', 'suggested', 'pending'))
          AND EXISTS (SELECT 1 FROM staff_access a WHERE a.staff_principal_id = ? AND a.active = 1 AND a.role IN ('editor', 'administrator'))`)
        .bind(publishedAt, publishedAt, publishedAt, input.opportunityId, input.expectedUpdatedAt, input.editorId),
      db.prepare(`UPDATE evidence_observations SET review_state = 'accepted', observed_at = ? WHERE opportunity_id = ?
        AND EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND editorial_state = 'published' AND updated_at = ?)`)
        .bind(publishedAt, input.opportunityId, input.opportunityId, publishedAt),
      db.prepare(`INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
        SELECT ?, ?, 'opportunity_published', 'opportunity', ?, json_object('evidence_count', ?), ?
        WHERE EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND editorial_state = 'published' AND updated_at = ?)`)
        .bind(crypto.randomUUID(), input.editorId, input.opportunityId, acceptedEvidence.length, publishedAt, input.opportunityId, publishedAt),
    ])
    if (results[0].meta.changes !== 1) return { ok: false, reason: 'stale_draft' }
    if (results[1].meta.changes !== acceptedEvidence.length || results[2].meta.changes !== 1) return { ok: false, reason: 'database_error' }
    return { ok: true, value: { opportunityId: input.opportunityId, publishedAt } }
  } catch { return { ok: false, reason: 'database_error' } }
}

/** Lists only public verified records for the staff archive control. */
export async function listPublishedOpportunities(env: OpportunityDraftEnv, limit = 100): Promise<{ ok: true; items: PublishedOpportunitySummary[] } | { ok: false; reason: 'database_unavailable' | 'database_error' }> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  try {
    const result = await env.CATALOGUE_DB.prepare(`
      SELECT opportunity_id, title, organizer, summary, published_at, updated_at, admin_verified, admin_verified_at
      FROM opportunities
      WHERE editorial_state = 'published' AND record_mode = 'verified'
      ORDER BY published_at DESC, opportunity_id ASC
      LIMIT ?
    `).bind(Math.max(1, Math.min(100, Math.trunc(limit)))).all<{
      opportunity_id: string; title: string; organizer: string; summary: string; published_at: string; updated_at: string; admin_verified: number; admin_verified_at: string | null
    }>()
    return { ok: true, items: (result.results ?? []).map(row => ({
      opportunityId: row.opportunity_id,
      title: row.title,
      organizer: row.organizer,
      summary: row.summary,
      publishedAt: row.published_at,
      updatedAt: row.updated_at,
      adminVerified: row.admin_verified === 1,
      adminVerifiedAt: row.admin_verified_at,
    })) }
  } catch { return { ok: false, reason: 'database_error' } }
}

export async function listArchivedOpportunities(env: OpportunityDraftEnv, limit = 100): Promise<{ ok: true; items: PublishedOpportunitySummary[] } | { ok: false; reason: 'database_unavailable' | 'database_error' }> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  try {
    const result = await env.CATALOGUE_DB.prepare(`
      SELECT opportunity_id, title, organizer, summary, published_at, updated_at
      FROM opportunities
      WHERE editorial_state = 'archived' AND record_mode = 'illustrative'
      ORDER BY updated_at DESC, opportunity_id ASC
      LIMIT ?
    `).bind(Math.max(1, Math.min(100, Math.trunc(limit)))).all<{
      opportunity_id: string; title: string; organizer: string; summary: string; published_at: string | null; updated_at: string
    }>()
    return { ok: true, items: (result.results ?? []).map(row => ({
      opportunityId: row.opportunity_id,
      title: row.title,
      organizer: row.organizer,
      summary: row.summary,
      publishedAt: row.published_at,
      updatedAt: row.updated_at,
      adminVerified: false,
      adminVerifiedAt: null,
    })) }
  } catch { return { ok: false, reason: 'database_error' } }
}

/** Moves a private draft out of the active editing list while retaining it in the staff archive. */
export async function archiveEditorialDraft(
  env: OpportunityDraftEnv,
  input: { opportunityId: string; editorId: string; expectedUpdatedAt: string },
): Promise<DraftStoreResult<{ opportunityId: string; archivedAt: string }>> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  if (!/^opp-[a-f0-9]{32}$/.test(input.opportunityId) || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.editorId) ||
    !opportunityRecordSchema.shape.updatedAt.safeParse(input.expectedUpdatedAt).success) return { ok: false, reason: 'invalid_record' }
  const archivedAt = nextTimestampAfter(input.expectedUpdatedAt)
  try {
    const results = await env.CATALOGUE_DB.batch([
      env.CATALOGUE_DB.prepare(`UPDATE opportunities
        SET editorial_state = 'archived', featured = 0, checked_at = NULL, updated_at = ?
        WHERE opportunity_id = ? AND editorial_state IN ('draft', 'in_review') AND record_mode = 'illustrative' AND updated_at = ?
          AND EXISTS (SELECT 1 FROM staff_access a WHERE a.staff_principal_id = ? AND a.active = 1 AND a.role IN ('editor', 'administrator'))`)
        .bind(archivedAt, input.opportunityId, input.expectedUpdatedAt, input.editorId),
      env.CATALOGUE_DB.prepare(`INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
        SELECT ?, ?, 'opportunity_archived', 'opportunity', ?, json_object('archive_kind', 'private_draft'), ?
        FROM opportunities WHERE opportunity_id = ? AND editorial_state = 'archived' AND published_at IS NULL AND updated_at = ?`)
        .bind(crypto.randomUUID(), input.editorId, input.opportunityId, archivedAt, input.opportunityId, archivedAt),
    ])
    if (results[0].meta.changes !== 1) {
      const existing = await env.CATALOGUE_DB.prepare(`SELECT editorial_state FROM opportunities WHERE opportunity_id = ? LIMIT 1`)
        .bind(input.opportunityId).first<{ editorial_state: string }>()
      if (!existing || !['draft', 'in_review'].includes(existing.editorial_state)) return { ok: false, reason: 'not_found' }
      return { ok: false, reason: 'stale_draft' }
    }
    if (results[1].meta.changes !== 1) return { ok: false, reason: 'database_error' }
    return { ok: true, value: { opportunityId: input.opportunityId, archivedAt } }
  } catch { return { ok: false, reason: 'database_error' } }
}

/** Removes a verified record from all public feeds while retaining its record and audit history. */
export async function archivePublishedOpportunity(
  env: OpportunityDraftEnv,
  input: { opportunityId: string; editorId: string; expectedUpdatedAt: string },
): Promise<DraftStoreResult<{ opportunityId: string; archivedAt: string }>> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  if (!/^opp-[a-f0-9]{32}$/.test(input.opportunityId) || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.editorId) ||
    !opportunityRecordSchema.shape.updatedAt.safeParse(input.expectedUpdatedAt).success) return { ok: false, reason: 'invalid_record' }
  const archivedAt = nextTimestampAfter(input.expectedUpdatedAt)
  try {
    const results = await env.CATALOGUE_DB.batch([
      env.CATALOGUE_DB.prepare(`UPDATE opportunities
        SET editorial_state = 'archived', record_mode = 'illustrative', featured = 0, updated_at = ?
        WHERE opportunity_id = ? AND editorial_state = 'published' AND record_mode = 'verified' AND updated_at = ?
          AND EXISTS (SELECT 1 FROM staff_access a WHERE a.staff_principal_id = ? AND a.active = 1 AND a.role IN ('editor', 'administrator'))`)
        .bind(archivedAt, input.opportunityId, input.expectedUpdatedAt, input.editorId),
      env.CATALOGUE_DB.prepare(`INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
        SELECT ?, ?, 'opportunity_archived', 'opportunity', ?, json_object('previous_published_at', published_at), ?
        FROM opportunities WHERE opportunity_id = ? AND editorial_state = 'archived' AND updated_at = ?`)
        .bind(crypto.randomUUID(), input.editorId, input.opportunityId, archivedAt, input.opportunityId, archivedAt),
    ])
    if (results[0].meta.changes !== 1) {
      const existing = await env.CATALOGUE_DB.prepare(`SELECT editorial_state, updated_at FROM opportunities WHERE opportunity_id = ? LIMIT 1`)
        .bind(input.opportunityId).first<{ editorial_state: string; updated_at: string }>()
      if (!existing || existing.editorial_state !== 'published') return { ok: false, reason: 'not_found' }
      return { ok: false, reason: 'stale_draft' }
    }
    if (results[1].meta.changes !== 1) return { ok: false, reason: 'database_error' }
    return { ok: true, value: { opportunityId: input.opportunityId, archivedAt } }
  } catch { return { ok: false, reason: 'database_error' } }
}

/** Reopens an archived record as an unreviewed private draft; publishing still needs fresh review. */
export async function reopenArchivedOpportunity(
  env: OpportunityDraftEnv,
  input: { opportunityId: string; editorId: string; expectedUpdatedAt: string },
): Promise<DraftStoreResult<{ opportunityId: string; reopenedAt: string }>> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  if (!/^opp-[a-f0-9]{32}$/.test(input.opportunityId) || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.editorId) ||
    !opportunityRecordSchema.shape.updatedAt.safeParse(input.expectedUpdatedAt).success) return { ok: false, reason: 'invalid_record' }
  const reopenedAt = nextTimestampAfter(input.expectedUpdatedAt)
  try {
    const results = await env.CATALOGUE_DB.batch([
      env.CATALOGUE_DB.prepare(`UPDATE opportunities
        SET editorial_state = CASE WHEN published_at IS NULL THEN 'draft' ELSE 'in_review' END, record_mode = 'illustrative', featured = 0, checked_at = NULL, updated_at = ?
        WHERE opportunity_id = ? AND editorial_state = 'archived' AND record_mode = 'illustrative' AND updated_at = ?
          AND EXISTS (SELECT 1 FROM staff_access a WHERE a.staff_principal_id = ? AND a.active = 1 AND a.role IN ('editor', 'administrator'))`)
        .bind(reopenedAt, input.opportunityId, input.expectedUpdatedAt, input.editorId),
      env.CATALOGUE_DB.prepare(`UPDATE evidence_observations SET review_state = 'unreviewed' WHERE opportunity_id = ?
        AND EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND editorial_state IN ('draft', 'in_review') AND updated_at = ?)`)
        .bind(input.opportunityId, input.opportunityId, reopenedAt),
      env.CATALOGUE_DB.prepare(`INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
        SELECT ?, ?, CASE WHEN published_at IS NULL THEN 'opportunity_reopened_as_draft' ELSE 'opportunity_reopened_for_review' END, 'opportunity', ?, json_object('previous_published_at', published_at), ?
        FROM opportunities WHERE opportunity_id = ? AND editorial_state IN ('draft', 'in_review') AND updated_at = ?`)
        .bind(crypto.randomUUID(), input.editorId, input.opportunityId, reopenedAt, input.opportunityId, reopenedAt),
    ])
    if (results[0].meta.changes !== 1) {
      const existing = await env.CATALOGUE_DB.prepare(`SELECT editorial_state FROM opportunities WHERE opportunity_id = ? LIMIT 1`)
        .bind(input.opportunityId).first<{ editorial_state: string }>()
      if (!existing || existing.editorial_state !== 'archived') return { ok: false, reason: 'not_found' }
      return { ok: false, reason: 'stale_draft' }
    }
    if (results[1].meta.changes < 1 || results[2].meta.changes !== 1) return { ok: false, reason: 'database_error' }
    return { ok: true, value: { opportunityId: input.opportunityId, reopenedAt } }
  } catch { return { ok: false, reason: 'database_error' } }
}

export function parseDraftEdit(input: unknown): { success: true; data: DraftEditInput } | { success: false } {
  const parsed = draftEditSchema.safeParse(input)
  return parsed.success ? { success: true, data: parsed.data } : { success: false }
}
