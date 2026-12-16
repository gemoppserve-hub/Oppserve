import { opportunityTypes } from '../../src/domain/taxonomy.js'
import type { UrlInferenceResult } from './batch-url-inference.js'
import type { GeminiTriageResult } from './gemini-triage.js'
import { likelySameOpportunity } from '../identity/opportunity-identity.js'
import { canonicalizeTaxonomyValue, loadActiveTaxonomy } from '../identity/taxonomy-registry.js'
import { captureTaxonomySuggestions } from '../identity/taxonomy-route.js'

export interface AutoPublishEnv {
  CATALOGUE_DB?: D1Database
}

export type AutoPublishResult =
  | { outcome: 'draft_created'; opportunityId: string }
  | { outcome: 'auto_published'; opportunityId: string }
  | { outcome: 'staff_review'; reason: string }
  | { outcome: 'suppressed'; reason: string }

const MIN_RELEVANCE = 0.9
const MIN_CONFIDENCE = 0.9

/** Prepare high-confidence monitored-source candidates as drafts for the shared publication schedule. */
export async function prepareHighConfidenceCandidateDraft(input: {
  env: AutoPublishEnv
  candidateId: string
  sourceTrustRating: number
  result: UrlInferenceResult
  decision: GeminiTriageResult
  now?: Date
}): Promise<AutoPublishResult> {
  const { env, candidateId, result, decision } = input
  if (!env.CATALOGUE_DB) return { outcome: 'staff_review', reason: 'database_unavailable' }
  if (decision.disposition === 'suppress') return { outcome: 'suppressed', reason: decision.reasonCode }
  if (decision.disposition !== 'auto_publish') return { outcome: 'staff_review', reason: decision.reasonCode }
  if (decision.relevanceScore < MIN_RELEVANCE || decision.confidence < MIN_CONFIDENCE || input.sourceTrustRating < 4) {
    return { outcome: 'staff_review', reason: 'below_auto_publish_threshold' }
  }

  const suggestion = result.suggestion
  const title = supportedValue(suggestion.title)
  const organizer = supportedValue(suggestion.organizer)
  const summary = supportedValue(suggestion.summary)
  const typeText = supportedValue(suggestion.opportunityType)
  const actionability = supportedValue(suggestion.actionability)
  const type = typeText?.text ?? null
  const fields = suggestion.fields.state === 'supported' ? uniqueValues(suggestion.fields.values.map(value => value.text)) : []
  const date = supportedValue(suggestion.eventDate)
  const deadline = supportedValue(suggestion.deadline)
  const eventDate = result.dates.eventDate === 'iso_date' ? date : null
  const submissionDeadline = result.dates.deadline === 'iso_date' ? deadline : null
  if (result.retrievalStatus !== 'URL_RETRIEVAL_STATUS_SUCCESS' || result.evidenceCheck !== 'all_quotes_matched' || !result.retrievedUrl) {
    return { outcome: 'staff_review', reason: 'source_evidence_not_fully_confirmed' }
  }
  if (Object.values(suggestion).some(claim => claim.state === 'conflicting')) {
    return { outcome: 'staff_review', reason: 'conflicting_source_claims' }
  }
  if (!title || title.text.length > 240 || !organizer || organizer.text.length > 180 || !summary || summary.text.length < 30 ||
    !type ||
    actionability?.text !== 'actionable_opportunity' || !fields.length) {
    return { outcome: 'staff_review', reason: 'required_opportunity_facts_missing' }
  }

  const db = env.CATALOGUE_DB
  const taxonomy = await loadActiveTaxonomy(db)
  const normalizedType = await canonicalizeTaxonomyValue(db, taxonomy, 'opportunity_type', type)
  const normalizedFields = await Promise.all(fields.map(value => canonicalizeTaxonomyValue(db, taxonomy, 'field', value)))
  const sourceUrlForSuggestion = result.retrievedUrl
  const unknownFields = fields.filter((_value, index) => !normalizedFields[index])
  const interestValues = suggestion.interestTags.state === 'supported' ? uniqueValues(suggestion.interestTags.values.map(value => value.text)) : []
  const knownFieldIds = new Set(normalizedFields.filter((value): value is string => Boolean(value)))
  const unknownInterests = interestValues.filter(value => !taxonomy.fields.some(field => knownFieldIds.has(field.id) && field.interests.includes(value)))
  const formatValues = suggestion.participationFormat.state === 'supported' ? uniqueValues(suggestion.participationFormat.values.map(value => value.text)) : []
  const normalizedFormats = await Promise.all(formatValues.map(value => canonicalizeTaxonomyValue(db, taxonomy, 'participation_format', value)))
  const unknownFormats = formatValues.filter((_value, index) => !normalizedFormats[index])
  if (!normalizedType || unknownFields.length || unknownInterests.length || unknownFormats.length) {
    const taxonomySuggestions: Array<{ kind: 'field' | 'interest' | 'opportunity_type' | 'participation_format'; label: string; quote: string }> = []
    for (const value of suggestion.fields.state === 'supported' ? suggestion.fields.values : []) {
      if (!await canonicalizeTaxonomyValue(db, taxonomy, 'field', value.text)) taxonomySuggestions.push({ kind: 'field', label: value.text, quote: value.quote })
    }
    for (const value of suggestion.interestTags.state === 'supported' ? suggestion.interestTags.values : []) {
      if (unknownInterests.includes(value.text)) taxonomySuggestions.push({ kind: 'interest', label: value.text, quote: value.quote })
    }
    for (const value of suggestion.participationFormat.state === 'supported' ? suggestion.participationFormat.values : []) {
      if (!await canonicalizeTaxonomyValue(db, taxonomy, 'participation_format', value.text)) taxonomySuggestions.push({ kind: 'participation_format', label: value.text, quote: value.quote })
    }
    if (!normalizedType) {
      const value = suggestion.opportunityType.values[0]
      if (value) taxonomySuggestions.push({ kind: 'opportunity_type', label: type, quote: value.quote })
    }
    await captureTaxonomySuggestions(db, { sourceWorkflow: 'monitored_source_extraction', items: [{ title: title.text, organizer: organizer.text,
      sourceUrl: sourceUrlForSuggestion, excerpt: summary.text, fields: normalizedFields.filter((value): value is string => Boolean(value)),
      taxonomySuggestions, classificationReason: decision.reasonCode }] })
    return { outcome: 'staff_review', reason: 'taxonomy_suggestion_pending' }
  }
  const canonicalType = normalizedType
  const acceptedFields = normalizedFields.filter((value): value is string => Boolean(value))
  const itemUrl = canonicalHttpsUrl(result.retrievedUrl)
  if (!itemUrl) return { outcome: 'staff_review', reason: 'invalid_source_url' }
  const hash = candidateId.slice('candidate-'.length)
  const opportunityId = `opp-${hash.slice(0, 32)}`
  const existingRecord = await db.prepare(`SELECT opportunity_id, editorial_state FROM opportunities WHERE opportunity_id = ? AND publication_origin = 'ai'`)
    .bind(opportunityId).first<{ opportunity_id: string; editorial_state: string }>()
  if (existingRecord) return existingRecord.editorial_state === 'published'
    ? { outcome: 'auto_published', opportunityId: existingRecord.opportunity_id }
    : { outcome: 'draft_created', opportunityId: existingRecord.opportunity_id }
  const source = await db.prepare(`
    SELECT s.source_category, s.trust_state, s.enabled, c.title, c.item_url
    FROM source_candidates c JOIN sources s ON s.source_id = c.source_id
    WHERE c.candidate_id = ? AND c.review_state = 'needs_review' LIMIT 1
  `).bind(candidateId).first<{ source_category: string; trust_state: string; enabled: number; title: string; item_url: string | null }>()
  if (!source || source.trust_state !== 'trusted' || source.enabled !== 1 || !source.item_url || canonicalHttpsUrl(source.item_url) !== itemUrl) {
    return { outcome: 'staff_review', reason: 'candidate_source_changed' }
  }

  const existingOpportunities = await db.prepare(`
    SELECT o.opportunity_id, o.title, o.organizer, COALESCE(o.opportunity_type_custom, o.opportunity_type) AS opportunity_type,
      COALESCE((SELECT starts_on FROM opportunity_claims c WHERE c.opportunity_id = o.opportunity_id AND c.claim_kind = 'deadline' LIMIT 1), '') AS deadline,
      COALESCE((SELECT starts_on FROM opportunity_claims c WHERE c.opportunity_id = o.opportunity_id AND c.claim_kind = 'event_date' LIMIT 1), '') AS event_date,
      COALESCE((SELECT page_url FROM evidence_observations e WHERE e.opportunity_id = o.opportunity_id ORDER BY e.observed_at DESC LIMIT 1), '') AS source_url
    FROM opportunities o WHERE o.editorial_state IN ('published', 'in_review', 'draft', 'archived')
  `).all<{ opportunity_id: string; title: string; organizer: string; opportunity_type: string; deadline: string; event_date: string; source_url: string }>()
  const duplicate = (existingOpportunities.results ?? []).some(existing => likelySameOpportunity({
    title: existing.title, organizer: existing.organizer, sourceUrl: existing.source_url,
      opportunityType: existing.opportunity_type, deadline: existing.deadline || null, eventDate: existing.event_date || null,
  }, {
    title: title.text, organizer: organizer.text, sourceUrl: itemUrl, opportunityType: canonicalType,
    deadline: submissionDeadline?.text ?? null, eventDate: eventDate?.text ?? null,
  }))
  if (duplicate) return { outcome: 'staff_review', reason: 'possible_existing_opportunity' }

  const now = (input.now ?? new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const evidenceByField = new Map<string, string>()
  const evidenceRows: Array<{ id: string; field: string; excerpt: string; confidence: number }> = []
  const evidenceClaims: Array<{ field: string; claimKind: string }> = []
  const claimFields: Array<[string, string]> = [
    ['title', 'title'], ['organizer', 'organizer'], ['opportunityType', 'other'], ['summary', 'other'],
    ['actionability', 'other'], ['fundingStatus', 'funding'], ['fields', 'other'], ['interestTags', 'other'], ['eventScope', 'other'],
    ['participationFormat', 'format'], ['location', 'location'], ['eventDate', 'eventDate'], ['deadline', 'deadline'],
    ['eligibility', 'eligibility'], ['fee', 'fee'], ['participationCosts', 'other'], ['funding', 'funding'],
  ]
  const evidenceClaimsByField: Record<string, string> = {}
  for (const [claimField, evidenceField] of claimFields) {
    const claim = suggestion[claimField as keyof typeof suggestion]
    if (claim.state !== 'supported') continue
    for (const value of claim.values) {
      const key = `${evidenceField}:${value.quote}`
      let evidenceId = evidenceByField.get(key)
      if (!evidenceId) {
        evidenceId = `evidence-${hash.slice(0, 24)}-${evidenceRows.length.toString(36)}`
        evidenceByField.set(key, evidenceId)
        evidenceRows.push({ id: evidenceId, field: evidenceField, excerpt: value.quote, confidence: decision.confidence })
      }
      const claimKind = claimField === 'eventDate' ? 'event_date' : claimField === 'deadline' ? 'deadline'
        : claimField === 'eligibility' ? 'eligibility' : claimField === 'fee' ? 'fee'
          : claimField === 'funding' || claimField === 'fundingStatus' ? 'funding' : ''
      if (claimKind) evidenceClaims.push({ field: evidenceId, claimKind })
      evidenceClaimsByField[claimField] = evidenceId
    }
  }
  if (!evidenceRows.some(item => item.field === 'title') || !evidenceRows.some(item => item.field === 'organizer')) {
    return { outcome: 'staff_review', reason: 'required_evidence_missing' }
  }

  const eventDateClaim = makeDateClaim(eventDate, evidenceClaimsByField.eventDate, 'Event date not confirmed')
  const deadlineClaim = makeDateClaim(submissionDeadline, evidenceClaimsByField.deadline, 'Deadline not confirmed')
  const eligibility = supportedValue(suggestion.eligibility)
  const fee = supportedValue(suggestion.fee)
  const funding = supportedValue(suggestion.funding)
  const fundingStatus = supportedValue(suggestion.fundingStatus)
  const costs = supportedValue(suggestion.participationCosts)
  const formats = normalizedFormats.filter((value): value is string => Boolean(value))
  const locationText = supportedValue(suggestion.location)?.text ?? ''
  const locationMode = /\b(hybrid|online|virtual|remote)\b/i.test(locationText)
    ? (/\b(in person|in-person|hybrid)\b/i.test(locationText) ? 'hybrid' : 'online')
    : locationText ? 'in_person' : 'unknown'
  const locationLabel = locationText.slice(0, 160) || 'Location not stated'
  const openingStatusQuote = evidenceRows.find(item => explicitlySignalsOpenRoute(item.excerpt))?.excerpt
  if (openingStatusQuote && !evidenceRows.some(item => item.field === 'other' && item.excerpt === openingStatusQuote)) {
    evidenceRows.push({ id: `evidence-${hash.slice(0, 24)}-${evidenceRows.length.toString(36)}`, field: 'other', excerpt: openingStatusQuote, confidence: decision.confidence })
  }
  const openState = openingStatusQuote ? 'open' : 'unknown'
  const topics = interestValues.slice(0, 12)

  const statements: D1PreparedStatement[] = [
    db.prepare(`INSERT OR IGNORE INTO opportunities (
    opportunity_id, title, organizer, opportunity_type, opportunity_type_custom, summary, location_mode, location_label,
      open_state, editorial_state, record_mode, featured, created_at, updated_at, checked_at, published_at, publication_origin
    ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 'illustrative', 0, ?, ?, NULL, NULL, 'ai'
      WHERE EXISTS (SELECT 1 FROM source_candidates c JOIN sources s ON s.source_id = c.source_id
        WHERE c.candidate_id = ? AND c.review_state = 'needs_review' AND s.trust_state = 'trusted' AND s.enabled = 1)`)
      .bind(opportunityId, title.text, organizer.text, new Set<string>(opportunityTypes).has(canonicalType) ? canonicalType : 'other', new Set<string>(opportunityTypes).has(canonicalType) ? null : canonicalType, summary.text.slice(0, 1200), locationMode, locationLabel,
        openState, now, now, candidateId),
    ...evidenceRows.map(row => db.prepare(`INSERT OR IGNORE INTO evidence_observations (
      evidence_id, opportunity_id, source_id, field_path, authority_role, page_url, excerpt, observed_at,
      extraction_method, confidence, review_state
    ) SELECT ?, ?, c.source_id, ?, ?, ?, ?, ?, 'ai', ?, 'unreviewed'
      FROM source_candidates c JOIN sources s ON s.source_id = c.source_id
      WHERE c.candidate_id = ? AND c.review_state = 'needs_review' AND s.trust_state = 'trusted' AND s.enabled = 1
        AND EXISTS (SELECT 1 FROM opportunities o WHERE o.opportunity_id = ? AND o.publication_origin = 'ai' AND o.editorial_state = 'draft')`)
      .bind(row.id, opportunityId, row.field, source.source_category === 'aggregator_newsletter' ? 'discovery' : 'primary',
        itemUrl, row.excerpt.slice(0, 500), now, row.confidence, candidateId, opportunityId)),
    db.prepare(`INSERT OR IGNORE INTO source_opportunities (source_id, opportunity_id)
        SELECT c.source_id, ? FROM source_candidates c WHERE c.candidate_id = ?
        AND EXISTS (SELECT 1 FROM opportunities o WHERE o.opportunity_id = ? AND o.publication_origin = 'ai' AND o.editorial_state = 'draft')`)
      .bind(opportunityId, candidateId, opportunityId),
    ...(['event_date', 'deadline', 'eligibility', 'fee', 'funding'] as const).map(kind => {
      const claimId = `claim-opp-${hash.slice(0, 32)}-${kind.replace('_', '-')}`
      const value = kind === 'event_date' ? eventDate : kind === 'deadline' ? submissionDeadline
        : kind === 'eligibility' ? eligibility : kind === 'fee' ? fee : funding
      const state = kind === 'event_date' ? eventDateClaim.state : kind === 'deadline' ? deadlineClaim.state
        : kind === 'eligibility' ? (value ? 'stated' : 'not_stated')
          : kind === 'funding'
            ? (fundingStatus?.text === 'confirmed_support' ? 'confirmed' : fundingStatus?.text === 'explicitly_unavailable' ? 'not_found' : 'unclear')
            : value ? 'confirmed' : 'unclear'
      const displayLabel = kind === 'event_date' ? eventDateClaim.displayLabel : kind === 'deadline' ? deadlineClaim.displayLabel
        : kind === 'funding' && fundingStatus?.text === 'explicitly_unavailable' ? 'Participant support explicitly unavailable'
          : value?.text.slice(0, 160) ?? (kind === 'eligibility' ? 'Eligibility not stated' : kind === 'funding' ? 'Funding information unclear' : 'Fee information unclear')
      const feeSummary = [
        fee?.text ? `Registration/submission fees: ${fee.text}` : null,
        costs?.text ? `Other participation costs: ${costs.text}` : null,
      ].filter((part): part is string => Boolean(part)).join('\n')
      const claimSummary = kind === 'funding' ? (value?.text ?? (fundingStatus?.text === 'explicitly_unavailable'
        ? 'The source explicitly states participant support is unavailable.'
        : 'The source did not provide confirmed participant funding information.'))
        : kind === 'fee' ? (feeSummary || 'The source did not provide confirmed participation fee or other participation cost information.')
          : kind === 'eligibility' ? (value?.text ?? 'Eligibility is not stated in the reviewed announcement.')
            : value?.text ?? null
      const startsOn = kind === 'event_date' ? eventDateClaim.startsOn : kind === 'deadline' ? deadlineClaim.startsOn : null
      return db.prepare(`INSERT OR IGNORE INTO opportunity_claims (
        claim_id, opportunity_id, claim_kind, state, display_label, starts_on, ends_on, amount, currency, summary
      ) SELECT ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?
        WHERE EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND publication_origin = 'ai' AND editorial_state = 'draft')`)
        .bind(claimId, opportunityId, kind, state, displayLabel, startsOn, claimSummary, opportunityId)
    }),
    ...evidenceClaims.map(item => {
      const claimId = `claim-opp-${hash.slice(0, 32)}-${item.claimKind.replace('_', '-')}`
      return db.prepare(`INSERT OR IGNORE INTO claim_evidence (claim_id, opportunity_id, evidence_id)
        SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM opportunity_claims c WHERE c.claim_id = ? AND c.opportunity_id = ?)
          AND EXISTS (SELECT 1 FROM evidence_observations e WHERE e.evidence_id = ? AND e.opportunity_id = ?)`)
        .bind(claimId, opportunityId, item.field, claimId, opportunityId, item.field, opportunityId)
    }),
    ...uniqueValues(acceptedFields).map(field => db.prepare(`INSERT OR IGNORE INTO opportunity_specialties (opportunity_id, specialty_id)
      SELECT ?, ? WHERE EXISTS (SELECT 1 FROM specialties WHERE specialty_id = ? AND active = 1)
        AND EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND publication_origin = 'ai' AND editorial_state = 'draft')`)
      .bind(opportunityId, field, field, opportunityId)),
    ...topics.map(topic => db.prepare(`INSERT OR IGNORE INTO opportunity_topics (opportunity_id, topic)
      SELECT ?, ? WHERE EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND publication_origin = 'ai' AND editorial_state = 'draft')`)
      .bind(opportunityId, topic, opportunityId)),
    ...formats.map(format => db.prepare(`INSERT OR IGNORE INTO opportunity_formats (opportunity_id, format_id)
      SELECT ?, ? WHERE EXISTS (SELECT 1 FROM opportunities WHERE opportunity_id = ? AND publication_origin = 'ai' AND editorial_state = 'draft')`)
      .bind(opportunityId, format, opportunityId)),
  ]

  try {
    const writes = await db.batch(statements)
    if (writes[0]?.meta.changes !== 1 || writes.slice(1).some(write => !write.success)) {
      return { outcome: 'staff_review', reason: 'publication_write_incomplete' }
    }
    return { outcome: 'draft_created', opportunityId }
  } catch {
    return { outcome: 'staff_review', reason: 'publication_write_failed' }
  }
}

function supportedValue(claim: { state: string; values: Array<{ text: string; quote: string }> } | undefined) {
  return claim?.state === 'supported' && claim.values.length === 1 ? claim.values[0] : null
}

function uniqueValues<T extends string>(values: T[]): T[] {
  return [...new Set(values)]
}

function canonicalHttpsUrl(raw: string): string | null {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password) return null
    url.hash = ''
    return url.toString()
  } catch { return null }
}

function makeDateClaim(value: { text: string; quote: string } | null, evidenceId: string | undefined, fallback: string) {
  if (value && evidenceId && /^\d{4}-\d{2}-\d{2}$/.test(value.text)) {
    return { state: 'confirmed', displayLabel: value.text, startsOn: value.text, evidenceId }
  }
  return { state: 'unclear', displayLabel: value?.text.slice(0, 160) ?? fallback, startsOn: null, evidenceId: evidenceId ?? null }
}

function explicitlySignalsOpenRoute(quote: string): boolean {
  return /\b(?:now\s+open|is\s+open|are\s+open|applications?\s+(?:are\s+)?(?:open|being accepted)|accepting\s+(?:applications?|submissions?|abstracts?|registrations?)|rolling\s+applications?|registration\s+(?:is\s+)?open|submissions?\s+(?:are\s+)?open)\b/i.test(quote)
}
