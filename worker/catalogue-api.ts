import { displayOpportunityKinds, opportunityTypesForBrowseGroup } from '../src/domain/taxonomy.js'
import { validateCatalogueBundle, type CatalogueBundle } from '../src/domain/opportunity.js'
import { loadActiveTaxonomy } from './identity/taxonomy-registry.js'

export interface CatalogueApiEnv {
  CATALOGUE_DB?: D1Database
}

const upcomingDeadlineWindowDays = 30

type OpportunityRow = {
  opportunity_id: string
  title: string
  organizer: string
  opportunity_type: string
  summary: string
  location_mode: string
  location_label: string
  open_state: string
  editorial_state: string
  record_mode: string
  featured: number
  created_at: string
  updated_at: string
  checked_at: string | null
  admin_verified: number
  interest_count: number
}

type SourceRow = {
  opportunity_id: string
  source_id: string
  name: string
  homepage_url: string | null
  logo_url: string | null
  has_uploaded_logo: number
  trust_state: string
  added_by: string
  enabled: number
  created_at: string
  last_checked_at: string | null
}

type EvidenceRow = {
  evidence_id: string
  opportunity_id: string
  source_id: string
  field_path: string
  authority_role: 'primary' | 'discovery' | 'unknown'
  page_url: string
  excerpt: string
  observed_at: string
  extraction_method: string
  confidence: number
  review_state: string
}

type ClaimRow = {
  claim_id: string
  opportunity_id: string
  claim_kind: string
  state: string
  display_label: string
  starts_on: string | null
  ends_on: string | null
  amount: number | null
  currency: string | null
  summary: string | null
}

type ClaimEvidenceRow = { claim_id: string; evidence_id: string }
type VariantRow = { variant_id: string; claim_id: string; display_label: string }
type VariantEvidenceRow = { variant_id: string; evidence_id: string }
type SpecialtyRow = { opportunity_id: string; specialty_id: string }
type FormatRow = { opportunity_id: string; format_id: string }
type TopicRow = { opportunity_id: string; topic: string }
type DiscoverySection = 'deadlines' | 'support' | 'recentlyChecked' | 'newlyAdded'
type DiscoverySelectionRow = OpportunityRow & { section: DiscoverySection }

const allowedKinds = new Set<string>(displayOpportunityKinds)
const fundingStates = new Set(['confirmed', 'not_found', 'unclear', 'conflicting', 'not_applicable'])
const locationModes = new Set(['in_person', 'online', 'hybrid', 'unknown'])
const openStates = new Set(['open', 'closed', 'unknown'])

function json(data: unknown, status = 200, cache = false): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  })
  if (cache) headers.set('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300')
  else headers.set('Cache-Control', 'no-store')
  return new Response(JSON.stringify(data), { status, headers })
}

function parseInteger(value: string | null, fallback: number, max: number): number | null {
  if (value === null) return fallback
  if (!/^\d+$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed <= max ? parsed : null
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ')
}

async function selectRows<T>(db: D1Database, sql: string, bindings: unknown[] = []): Promise<T[]> {
  const result = await db.prepare(sql).bind(...bindings).all<T>()
  return result.results ?? []
}

function groupBy<T, K extends string>(rows: T[], key: (row: T) => K): Map<K, T[]> {
  const grouped = new Map<K, T[]>()
  for (const row of rows) {
    const value = key(row)
    const group = grouped.get(value)
    if (group) group.push(row)
    else grouped.set(value, [row])
  }
  return grouped
}

function buildBundle(
  opportunities: OpportunityRow[],
  sources: SourceRow[],
  evidence: EvidenceRow[],
  claims: ClaimRow[],
  claimEvidence: ClaimEvidenceRow[],
  variants: VariantRow[],
  variantEvidence: VariantEvidenceRow[],
  specialties: SpecialtyRow[],
  formats: FormatRow[],
  topics: TopicRow[],
): CatalogueBundle {
  const sourcesByOpportunity = groupBy(sources, row => row.opportunity_id)
  const evidenceByOpportunity = groupBy(evidence, row => row.opportunity_id)
  const claimsByOpportunity = groupBy(claims, row => row.opportunity_id)
  const evidenceByClaim = groupBy(claimEvidence, row => row.claim_id)
  const variantsByClaim = groupBy(variants, row => row.claim_id)
  const evidenceByVariant = groupBy(variantEvidence, row => row.variant_id)
  const specialtiesByOpportunity = groupBy(specialties, row => row.opportunity_id)
  const formatsByOpportunity = groupBy(formats, row => row.opportunity_id)
  const topicsByOpportunity = groupBy(topics, row => row.opportunity_id)
  const evidenceRecords = evidence.map(row => ({
    id: row.evidence_id,
    opportunityId: row.opportunity_id,
    sourceId: row.source_id,
    fieldPath: row.field_path,
    authorityRole: row.authority_role,
    pageUrl: row.page_url,
    excerpt: row.excerpt,
    observedAt: row.observed_at,
    extractionMethod: row.extraction_method,
    confidence: row.confidence,
    reviewState: row.review_state,
  }))

  function claimFor(row: OpportunityRow, kind: string) {
    const claim = claimsByOpportunity.get(row.opportunity_id)?.find(item => item.claim_kind === kind)
    const ids = claim ? (evidenceByClaim.get(claim.claim_id) ?? []).map(item => item.evidence_id) : []
    const competingClaims = claim ? (variantsByClaim.get(claim.claim_id) ?? []).map(variant => ({
      displayLabel: variant.display_label,
      evidenceIds: (evidenceByVariant.get(variant.variant_id) ?? []).map(item => item.evidence_id),
    })) : []
    return { claim, evidenceIds: ids, competingClaims }
  }

  const opportunityRecords = opportunities.map(row => {
    const eventDate = claimFor(row, 'event_date')
    const deadline = claimFor(row, 'deadline')
    const eligibility = claimFor(row, 'eligibility')
    const cost = claimFor(row, 'fee')
    const funding = claimFor(row, 'funding')
    const rowSources = sourcesByOpportunity.get(row.opportunity_id) ?? []
    const rowEvidence = evidenceByOpportunity.get(row.opportunity_id) ?? []
    const rowSpecialties = specialtiesByOpportunity.get(row.opportunity_id) ?? []
    const rowFormats = formatsByOpportunity.get(row.opportunity_id) ?? []
    const dateClaim = (entry: typeof eventDate) => ({
      state: entry.claim?.state ?? 'unclear',
      displayLabel: entry.claim?.display_label ?? 'Unclear',
      startsOn: entry.claim?.starts_on ?? null,
      endsOn: entry.claim?.ends_on ?? null,
      evidenceIds: entry.evidenceIds,
      competingClaims: entry.competingClaims,
    })
    const textClaim = (entry: typeof eligibility) => ({
      state: entry.claim?.state ?? 'unclear',
      displayLabel: entry.claim?.display_label ?? 'Unclear',
      evidenceIds: entry.evidenceIds,
      competingClaims: entry.competingClaims,
    })
    const financialClaim = (entry: typeof cost) => ({
      state: entry.claim?.state ?? 'unclear',
      displayLabel: entry.claim?.display_label ?? 'Unclear',
      summary: entry.claim?.summary ?? 'No additional details are available.',
      amount: entry.claim?.amount ?? null,
      currency: entry.claim?.currency ?? null,
      evidenceIds: entry.evidenceIds,
      competingClaims: entry.competingClaims,
    })

    return {
      id: row.opportunity_id,
      title: row.title,
      organizer: row.organizer,
      type: row.opportunity_type,
      formats: rowFormats.map(item => item.format_id),
      eventDate: dateClaim(eventDate),
      deadline: dateClaim(deadline),
      location: { mode: row.location_mode, label: row.location_label },
      fields: rowSpecialties.map(item => item.specialty_id),
      topics: (topicsByOpportunity.get(row.opportunity_id) ?? []).map(item => item.topic),
      summary: row.summary,
      eligibility: textClaim(eligibility),
      cost: financialClaim(cost),
      funding: financialClaim(funding),
      openState: row.open_state,
      editorialState: row.editorial_state,
      recordMode: row.record_mode,
      sourceIds: rowSources.map(item => item.source_id),
      evidenceIds: rowEvidence.map(item => item.evidence_id),
      featured: row.featured === 1,
      adminVerified: row.admin_verified === 1,
      interestCount: row.interest_count ?? 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      checkedAt: row.checked_at,
    }
  })

  return validateCatalogueBundle({
    sources: [...new Map(sources.map(row => [row.source_id, row])).values()].map(row => ({
      id: row.source_id,
      name: row.name,
      homepageUrl: row.homepage_url,
      logoUrl: row.trust_state === 'trusted' ? row.logo_url ?? (row.has_uploaded_logo === 1 ? `/api/source-logos/${row.source_id}` : null) : null,
      trustState: row.trust_state,
      addedBy: row.added_by,
      enabled: row.enabled === 1,
      createdAt: row.created_at,
      lastCheckedAt: row.last_checked_at,
    })),
    evidence: evidenceRecords,
    opportunities: opportunityRecords,
  })
}

async function hydrateCatalogueBundle(db: D1Database, page: OpportunityRow[]): Promise<CatalogueBundle> {
  if (page.length === 0) return { sources: [], evidence: [], opportunities: [] }
  const ids = page.map(row => row.opportunity_id)
  const inClause = placeholders(ids.length)
  const [sources, evidence, claims, claimEvidence, variants, variantEvidence, specialties, formats, topics] = await Promise.all([
    selectRows<SourceRow>(db,
      `SELECT so.opportunity_id, s.source_id, s.name, s.homepage_url, s.logo_url, s.logo_data IS NOT NULL AS has_uploaded_logo, s.trust_state, s.added_by, s.enabled, s.created_at, s.last_checked_at
       FROM source_opportunities so INNER JOIN sources s ON s.source_id = so.source_id
       WHERE so.opportunity_id IN (${inClause}) AND s.trust_state IN ('trusted', 'suggested', 'pending')`, ids),
    selectRows<EvidenceRow>(db,
      `SELECT e.evidence_id, e.opportunity_id, e.source_id, e.field_path, e.authority_role, e.page_url, e.excerpt, e.observed_at, e.extraction_method, e.confidence, e.review_state
       FROM evidence_observations e INNER JOIN sources s ON s.source_id = e.source_id
       WHERE e.opportunity_id IN (${inClause}) AND e.review_state = 'accepted' AND s.trust_state IN ('trusted', 'suggested', 'pending')`, ids),
    selectRows<ClaimRow>(db, `SELECT * FROM opportunity_claims WHERE opportunity_id IN (${inClause})`, ids),
    selectRows<ClaimEvidenceRow>(db,
      `SELECT ce.claim_id, ce.evidence_id FROM claim_evidence ce INNER JOIN opportunity_claims c ON c.claim_id = ce.claim_id
       INNER JOIN evidence_observations e ON e.evidence_id = ce.evidence_id INNER JOIN sources s ON s.source_id = e.source_id
       WHERE c.opportunity_id IN (${inClause}) AND e.review_state = 'accepted' AND s.trust_state IN ('trusted', 'suggested', 'pending')`, ids),
    selectRows<VariantRow>(db,
      `SELECT cv.variant_id, cv.claim_id, cv.display_label FROM claim_variants cv INNER JOIN opportunity_claims c ON c.claim_id = cv.claim_id
       WHERE c.opportunity_id IN (${inClause}) AND EXISTS (
         SELECT 1 FROM variant_evidence ve INNER JOIN evidence_observations e ON e.evidence_id = ve.evidence_id
         INNER JOIN sources s ON s.source_id = e.source_id WHERE ve.variant_id = cv.variant_id
         AND e.review_state = 'accepted' AND s.trust_state IN ('trusted', 'suggested', 'pending')
       )`, ids),
    selectRows<VariantEvidenceRow>(db,
      `SELECT ve.variant_id, ve.evidence_id FROM variant_evidence ve INNER JOIN claim_variants cv ON cv.variant_id = ve.variant_id INNER JOIN opportunity_claims c ON c.claim_id = cv.claim_id
       INNER JOIN evidence_observations e ON e.evidence_id = ve.evidence_id INNER JOIN sources s ON s.source_id = e.source_id
       WHERE c.opportunity_id IN (${inClause}) AND e.review_state = 'accepted' AND s.trust_state IN ('trusted', 'suggested', 'pending')`, ids),
    selectRows<SpecialtyRow>(db, `SELECT opportunity_id, specialty_id FROM opportunity_specialties WHERE opportunity_id IN (${inClause})`, ids),
    selectRows<FormatRow>(db, `SELECT opportunity_id, format_id FROM opportunity_formats WHERE opportunity_id IN (${inClause})`, ids),
    selectRows<TopicRow>(db, `SELECT opportunity_id, topic FROM opportunity_topics WHERE opportunity_id IN (${inClause})`, ids),
  ])
  return buildBundle(page, sources, evidence, claims, claimEvidence, variants, variantEvidence, specialties, formats, topics)
}

export async function handleCatalogueRequest(request: Request, env: CatalogueApiEnv): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405)
  if (!env.CATALOGUE_DB) return json({ error: 'catalogue_unavailable' }, 503)
  const taxonomy = await loadActiveTaxonomy(env.CATALOGUE_DB)
  const allowedTypes = new Set<string>(taxonomy.opportunityTypes)
  const allowedFields = new Set<string>(taxonomy.fields.map(field => field.id))

  const params = new URL(request.url).searchParams
  const limit = parseInteger(params.get('limit'), 20, 50)
  const offset = parseInteger(params.get('offset'), 0, 5_000)
  const opportunityId = params.get('id')
  const query = params.get('q')?.trim() ?? ''
  const kind = params.get('kind')
  const type = params.get('type')
  const field = params.get('field')
  const openState = params.get('open')
  const funding = params.get('funding')
  const locationMode = params.get('location')
  const deadlineAfter = params.get('deadline_after')
  const deadlineBefore = params.get('deadline_before')
  const includePastDeadlinesParam = params.get('include_past_deadlines')
  const includePastDeadlines = includePastDeadlinesParam === '1'
  const checkedAfter = params.get('checked_after')
  const createdAfter = params.get('created_after')
  const sort = params.get('sort') ?? 'deadline'
  const queryKeys = [...params.keys()]
  const acceptedParams = new Set(['limit', 'offset', 'id', 'q', 'kind', 'type', 'field', 'open', 'funding', 'location', 'deadline_after', 'deadline_before', 'include_past_deadlines', 'checked_after', 'created_after', 'sort'])
  const unknownParams = queryKeys.some(key => !acceptedParams.has(key))
  const duplicateParams = new Set(queryKeys).size !== queryKeys.length
  const isDateOnly = (value: string | null) => value !== null && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value
  const isUtcTimestamp = (value: string | null) => {
    if (value === null || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return false
    const canonical = new Date(value).toISOString()
    return canonical === (value.includes('.') ? value : value.replace('Z', '.000Z'))
  }
  const deadlineRangeValid = deadlineAfter === null && deadlineBefore === null ||
    isDateOnly(deadlineAfter) && isDateOnly(deadlineBefore) && (deadlineAfter ?? '') <= (deadlineBefore ?? '')

  if (unknownParams || duplicateParams || limit === null || limit < 1 || offset === null ||
    (opportunityId !== null && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(opportunityId)) ||
    (opportunityId !== null && (query.length > 0 || (kind && kind !== 'all') || (type && type !== 'all') || (field && field !== 'all') || (openState && openState !== 'all') || (funding && funding !== 'all') || (locationMode && locationMode !== 'all') || deadlineAfter !== null || deadlineBefore !== null || includePastDeadlines || checkedAfter !== null || createdAfter !== null)) ||
    query.length > 100 || (query.length === 1) ||
    (kind && kind !== 'all' && !allowedKinds.has(kind)) ||
    (type && type !== 'all' && !allowedTypes.has(type)) ||
    (kind && kind !== 'all' && type && type !== 'all') ||
    (field && field !== 'all' && !allowedFields.has(field)) ||
    (openState && openState !== 'all' && openState !== 'active' && !openStates.has(openState)) ||
    (funding && funding !== 'all' && !fundingStates.has(funding)) ||
    (locationMode && locationMode !== 'all' && !locationModes.has(locationMode)) ||
    !deadlineRangeValid || (includePastDeadlinesParam !== null && !includePastDeadlines) ||
    (includePastDeadlines && (!deadlineAfter || !deadlineBefore)) ||
    (checkedAfter !== null && !isUtcTimestamp(checkedAfter)) || (createdAfter !== null && !isUtcTimestamp(createdAfter)) ||
    !['deadline', 'freshness', 'newest', 'title'].includes(sort)) {
    return json({ error: 'invalid_catalogue_query' }, 400)
  }

  const conditions = [
    "o.editorial_state = 'published'",
    "o.record_mode = 'verified'",
    ...(includePastDeadlines ? [] : [`NOT EXISTS (
      SELECT 1 FROM opportunity_claims expired_deadline
      WHERE expired_deadline.opportunity_id = o.opportunity_id
        AND expired_deadline.claim_kind = 'deadline'
        AND expired_deadline.state IN ('confirmed', 'estimated')
        AND expired_deadline.starts_on < date('now')
    )`,
    `NOT EXISTS (
      SELECT 1 FROM opportunity_claims past_event
      WHERE past_event.opportunity_id = o.opportunity_id
        AND past_event.claim_kind = 'event_date'
        AND past_event.state IN ('confirmed', 'estimated')
        AND COALESCE(past_event.ends_on, past_event.starts_on) < date('now')
    )`]),
  ]
  const bindings: unknown[] = []
  if (opportunityId) { conditions.push('o.opportunity_id = ?'); bindings.push(opportunityId) }
  if (kind && kind !== 'all') {
    if (kind === 'Other') {
      const mappedTypes = displayOpportunityKinds.filter(group => group !== 'Other')
        .flatMap(group => opportunityTypesForBrowseGroup(group, taxonomy.opportunityTypes))
      conditions.push(mappedTypes.length
        ? `COALESCE(o.opportunity_type_custom, o.opportunity_type) NOT IN (${placeholders(mappedTypes.length)})`
        : '1 = 1')
      bindings.push(...mappedTypes)
    } else {
      const matchingTypes = opportunityTypesForBrowseGroup(kind as typeof displayOpportunityKinds[number], taxonomy.opportunityTypes)
      conditions.push(`COALESCE(o.opportunity_type_custom, o.opportunity_type) IN (${placeholders(matchingTypes.length)})`)
      bindings.push(...matchingTypes)
    }
  }
  if (type && type !== 'all') { conditions.push('COALESCE(o.opportunity_type_custom, o.opportunity_type) = ?'); bindings.push(type) }
  if (field && field !== 'all') {
    conditions.push('EXISTS (SELECT 1 FROM opportunity_specialties os WHERE os.opportunity_id = o.opportunity_id AND os.specialty_id = ?)')
    bindings.push(field)
  }
  if (openState === 'active') conditions.push("o.open_state IN ('open', 'unknown')")
  else if (openState && openState !== 'all') { conditions.push('o.open_state = ?'); bindings.push(openState) }
  if (locationMode && locationMode !== 'all') { conditions.push('o.location_mode = ?'); bindings.push(locationMode) }
  if (funding && funding !== 'all') {
    conditions.push("EXISTS (SELECT 1 FROM opportunity_claims fc WHERE fc.opportunity_id = o.opportunity_id AND fc.claim_kind = 'funding' AND fc.state = ?)")
    bindings.push(funding)
  }
  if (deadlineAfter && deadlineBefore) {
    conditions.push(`EXISTS (
      SELECT 1 FROM opportunity_claims dc
      WHERE dc.opportunity_id = o.opportunity_id AND dc.claim_kind = 'deadline'
        AND dc.state IN ('confirmed', 'estimated') AND dc.starts_on >= ? AND dc.starts_on <= ?
    )`)
    bindings.push(deadlineAfter, deadlineBefore)
    if (includePastDeadlines) {
      conditions.push('? < date(\'now\')')
      bindings.push(deadlineBefore)
    }
  }
  if (checkedAfter) { conditions.push('o.checked_at >= ?'); bindings.push(checkedAfter) }
  if (createdAfter) { conditions.push('o.created_at >= ?'); bindings.push(createdAfter) }
  if (query) {
    conditions.push(`(instr(lower(o.title), lower(?)) > 0 OR instr(lower(o.organizer), lower(?)) > 0 OR instr(lower(o.summary), lower(?)) > 0
      OR EXISTS (SELECT 1 FROM opportunity_topics t WHERE t.opportunity_id = o.opportunity_id AND instr(lower(t.topic), lower(?)) > 0))`)
    bindings.push(query, query, query, query)
  }

  const ordering = sort === 'title'
    ? 'o.title COLLATE NOCASE, o.opportunity_id'
    : sort === 'newest'
      ? 'o.created_at DESC, o.opportunity_id'
    : sort === 'freshness'
      ? 'o.checked_at DESC, o.opportunity_id'
      : `CASE WHEN o.open_state IN ('open', 'unknown') AND EXISTS (
          SELECT 1 FROM opportunity_claims urgent_deadline
          WHERE urgent_deadline.opportunity_id = o.opportunity_id
            AND urgent_deadline.claim_kind = 'deadline'
            AND urgent_deadline.state IN ('confirmed', 'estimated')
            AND urgent_deadline.starts_on >= date('now')
            AND urgent_deadline.starts_on <= date('now', '+30 days')
        ) THEN 0 ELSE 1 END,
        CASE WHEN o.open_state IN ('open', 'unknown') AND EXISTS (
          SELECT 1 FROM opportunity_claims urgent_deadline
          WHERE urgent_deadline.opportunity_id = o.opportunity_id
            AND urgent_deadline.claim_kind = 'deadline'
            AND urgent_deadline.state IN ('confirmed', 'estimated')
            AND urgent_deadline.starts_on >= date('now')
            AND urgent_deadline.starts_on <= date('now', '+30 days')
        ) THEN COALESCE((SELECT urgent_deadline.starts_on FROM opportunity_claims urgent_deadline
          WHERE urgent_deadline.opportunity_id = o.opportunity_id AND urgent_deadline.claim_kind = 'deadline'), '9999-12-31')
        ELSE '9999-12-31' END,
        CASE WHEN EXISTS (
          SELECT 1 FROM source_opportunities trusted_link JOIN sources trusted_source ON trusted_source.source_id = trusted_link.source_id
          WHERE trusted_link.opportunity_id = o.opportunity_id AND trusted_source.trust_state = 'trusted'
        ) AND NOT EXISTS (
          SELECT 1 FROM source_opportunities untrusted_link JOIN sources untrusted_source ON untrusted_source.source_id = untrusted_link.source_id
          WHERE untrusted_link.opportunity_id = o.opportunity_id AND untrusted_source.trust_state != 'trusted'
        ) THEN 0 ELSE 1 END,
        COALESCE((SELECT MAX(ts.trust_rating) FROM source_opportunities tso JOIN sources ts ON ts.source_id = tso.source_id WHERE tso.opportunity_id = o.opportunity_id), 0) DESC,
        COALESCE((SELECT dc.starts_on FROM opportunity_claims dc WHERE dc.opportunity_id = o.opportunity_id AND dc.claim_kind = 'deadline'), '9999-12-31'), o.opportunity_id`
  const sql = `SELECT o.opportunity_id, o.title, o.organizer, COALESCE(o.opportunity_type_custom, o.opportunity_type) AS opportunity_type, o.summary, o.location_mode, o.location_label, o.open_state, o.editorial_state, o.record_mode, o.featured, o.created_at, o.updated_at, o.checked_at,
      o.admin_verified, (SELECT COUNT(*) FROM opportunity_interest_marks im WHERE im.opportunity_id = o.opportunity_id) AS interest_count
    FROM opportunities o WHERE ${conditions.join(' AND ')} ORDER BY ${ordering} LIMIT ? OFFSET ?`

  try {
    const rows = await selectRows<OpportunityRow>(env.CATALOGUE_DB, sql, [...bindings, limit + 1, offset])
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    const data = await hydrateCatalogueBundle(env.CATALOGUE_DB, page)
    return json({ data, pagination: { limit, offset, hasMore } }, 200, true)
  } catch {
    // Keep SQL errors, row content, and any future sensitive bindings out of public responses and logs.
    return json({ error: 'catalogue_unavailable' }, 503)
  }
}

/** A bounded, anonymous feed for the Explore sections. No reader preferences are accepted. */
export async function handleDiscoveryRequest(request: Request, env: CatalogueApiEnv, now = new Date()): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405)
  if (!env.CATALOGUE_DB) return json({ error: 'catalogue_unavailable' }, 503)
  if (!Number.isFinite(now.getTime())) return json({ error: 'catalogue_unavailable' }, 503)

  const today = now.toISOString().slice(0, 10)
  const deadlineEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + upcomingDeadlineWindowDays)).toISOString().slice(0, 10)
  const checkedAfter = new Date(now.getTime() - 30 * 86_400_000).toISOString()
  const createdAfter = checkedAfter

  try {
    const rows = await selectRows<DiscoverySelectionRow>(env.CATALOGUE_DB, `
      WITH section_candidates AS (
        SELECT 'deadlines' AS section, candidate.opportunity_id, candidate.sort_value FROM (
          SELECT o.opportunity_id, c.starts_on AS sort_value
          FROM opportunities o INNER JOIN opportunity_claims c ON c.opportunity_id = o.opportunity_id
          WHERE o.editorial_state = 'published' AND o.record_mode = 'verified'
            AND o.open_state IN ('open', 'unknown') AND c.claim_kind = 'deadline'
            AND c.state IN ('confirmed', 'estimated') AND c.starts_on >= ? AND c.starts_on <= ?
          ORDER BY c.starts_on, o.opportunity_id LIMIT 3
        ) candidate
        UNION ALL
        SELECT 'support', candidate.opportunity_id, candidate.sort_value FROM (
          SELECT o.opportunity_id, o.checked_at AS sort_value
          FROM opportunities o INNER JOIN opportunity_claims c ON c.opportunity_id = o.opportunity_id
          WHERE o.editorial_state = 'published' AND o.record_mode = 'verified'
            AND o.open_state IN ('open', 'unknown') AND c.claim_kind = 'funding' AND c.state = 'confirmed'
          ORDER BY CASE WHEN EXISTS (
              SELECT 1 FROM source_opportunities trusted_link JOIN sources trusted_source ON trusted_source.source_id = trusted_link.source_id
              WHERE trusted_link.opportunity_id = o.opportunity_id AND trusted_source.trust_state = 'trusted'
            ) AND NOT EXISTS (
              SELECT 1 FROM source_opportunities untrusted_link JOIN sources untrusted_source ON untrusted_source.source_id = untrusted_link.source_id
              WHERE untrusted_link.opportunity_id = o.opportunity_id AND untrusted_source.trust_state != 'trusted'
            ) THEN 0 ELSE 1 END,
            o.checked_at DESC, o.opportunity_id LIMIT 3
        ) candidate
        UNION ALL
        SELECT 'recentlyChecked', candidate.opportunity_id, candidate.sort_value FROM (
          SELECT o.opportunity_id, o.checked_at AS sort_value
          FROM opportunities o
          WHERE o.editorial_state = 'published' AND o.record_mode = 'verified' AND o.checked_at >= ?
          ORDER BY CASE WHEN EXISTS (
              SELECT 1 FROM source_opportunities trusted_link JOIN sources trusted_source ON trusted_source.source_id = trusted_link.source_id
              WHERE trusted_link.opportunity_id = o.opportunity_id AND trusted_source.trust_state = 'trusted'
            ) AND NOT EXISTS (
              SELECT 1 FROM source_opportunities untrusted_link JOIN sources untrusted_source ON untrusted_source.source_id = untrusted_link.source_id
              WHERE untrusted_link.opportunity_id = o.opportunity_id AND untrusted_source.trust_state != 'trusted'
            ) THEN 0 ELSE 1 END,
            o.checked_at DESC, o.opportunity_id LIMIT 3
        ) candidate
        UNION ALL
        SELECT 'newlyAdded', candidate.opportunity_id, candidate.sort_value FROM (
          SELECT o.opportunity_id, o.created_at AS sort_value
          FROM opportunities o
          WHERE o.editorial_state = 'published' AND o.record_mode = 'verified' AND o.created_at >= ?
          ORDER BY CASE WHEN EXISTS (
              SELECT 1 FROM source_opportunities trusted_link JOIN sources trusted_source ON trusted_source.source_id = trusted_link.source_id
              WHERE trusted_link.opportunity_id = o.opportunity_id AND trusted_source.trust_state = 'trusted'
            ) AND NOT EXISTS (
              SELECT 1 FROM source_opportunities untrusted_link JOIN sources untrusted_source ON untrusted_source.source_id = untrusted_link.source_id
              WHERE untrusted_link.opportunity_id = o.opportunity_id AND untrusted_source.trust_state != 'trusted'
            ) THEN 0 ELSE 1 END,
            o.created_at DESC, o.opportunity_id LIMIT 3
        ) candidate
      )
      SELECT o.opportunity_id, o.title, o.organizer, COALESCE(o.opportunity_type_custom, o.opportunity_type) AS opportunity_type, o.summary, o.location_mode, o.location_label,
        o.open_state, o.editorial_state, o.record_mode, o.featured, o.created_at, o.updated_at, o.checked_at, sc.section,
        o.admin_verified, (SELECT COUNT(*) FROM opportunity_interest_marks im WHERE im.opportunity_id = o.opportunity_id) AS interest_count
      FROM section_candidates sc INNER JOIN opportunities o ON o.opportunity_id = sc.opportunity_id
      ORDER BY CASE sc.section WHEN 'deadlines' THEN 0 WHEN 'support' THEN 1 WHEN 'recentlyChecked' THEN 2 ELSE 3 END,
        CASE WHEN sc.section = 'deadlines' THEN sc.sort_value END ASC,
        CASE WHEN sc.section != 'deadlines' THEN sc.sort_value END DESC,
        sc.opportunity_id
    `, [today, deadlineEnd, checkedAfter, createdAfter])
    const uniqueRows = [...new Map(rows.map(row => [row.opportunity_id, row])).values()]
    const data = await hydrateCatalogueBundle(env.CATALOGUE_DB, uniqueRows)
    return json({
      data,
      sections: {
        deadlines: rows.filter(row => row.section === 'deadlines').map(item => item.opportunity_id),
        support: rows.filter(row => row.section === 'support').map(item => item.opportunity_id),
        recentlyChecked: rows.filter(row => row.section === 'recentlyChecked').map(item => item.opportunity_id),
        newlyAdded: rows.filter(row => row.section === 'newlyAdded').map(item => item.opportunity_id),
      },
    }, 200, true)
  } catch {
    return json({ error: 'catalogue_unavailable' }, 503)
  }
}
