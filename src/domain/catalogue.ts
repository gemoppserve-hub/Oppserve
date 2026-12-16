import type { CatalogueBundle, OpportunityRecord } from './opportunity'
import type { FieldId } from './taxonomy'

export type Opportunity = {
  id: string
  title: string
  host: string
  kind: 'Conference' | 'Journal' | 'Grant' | 'Workshop'
  typeLabel: string
  format: string
  date: string
  deadline: string
  deadlineSort: string | null
  deadlineState: OpportunityRecord['deadline']['state']
  openState: OpportunityRecord['openState']
  checkedAt: string | null
  location: string
  tags: string[]
  fields: FieldId[]
  summary: string
  eligibility: string
  costState: OpportunityRecord['cost']['state']
  costLabel: string
  costSummary: string
  funding: 'Confirmed' | 'Not found' | 'Unclear'
  costSupportLabel: 'Cost supported' | 'Cost partially supported' | null
  support: string
  evidence: string
  source: string
  sources: Array<{ name: string; url: string | null; logoUrl: string | null }>
  evidenceLinks: Array<{ fieldPath: string; authorityRole: 'primary' | 'discovery' | 'unknown'; url: string; sourceName: string }>
  sourceTrust?: 'trusted' | 'community-shared'
  recordMode: OpportunityRecord['recordMode']
  featured: boolean
  adminVerified: boolean
  interestCount: number
}

function displayKind(type: OpportunityRecord['type']): Opportunity['kind'] {
  if (type === 'journal_call' || type === 'call_for_papers') return 'Journal'
  if (type === 'fellowship' || type === 'grant') return 'Grant'
  if (type === 'conference' || type === 'poster_session') return 'Conference'
  return 'Workshop'
}

const formatLabels: Record<OpportunityRecord['formats'][number], string> = {
  paper: 'Paper', poster: 'Poster', panel: 'Panel', article: 'Article', review: 'Review',
  fellowship_application: 'Fellowship application', grant_application: 'Grant application', workshop: 'Workshop',
  short_talk: 'Short presentation', training: 'Training', other: 'Other format',
}

export function toOpportunityView(record: OpportunityRecord, bundle: CatalogueBundle, typeLabels: Record<string, string> = {}): Opportunity {
  const sources = record.sourceIds.map(id => bundle.sources.find(source => source.id === id)).filter((value): value is CatalogueBundle['sources'][number] => Boolean(value))
  const linkedSources = sources.map(source => source.name)
  const funding = record.funding.state === 'confirmed' ? 'Confirmed' : record.funding.state === 'not_found' ? 'Not found' : 'Unclear'
  const summary = record.summary.split(/(?<=[.!?])\s+/).filter(sentence => !/\b(staff|editor|administrator|admin)\b/i.test(sentence)).join(' ').trim()
    .replace(/^Potential lead\s*[—–-]\s*application status unconfirmed as of \d{4}-\d{2}-\d{2}\.\s*/i, 'Application status is not confirmed. ')
  const availableDate = (claim: OpportunityRecord['eventDate']) => {
    if (['confirmed', 'rolling'].includes(claim.state)) return claim.displayLabel
    if (claim.state === 'estimated') return /^AI proposed .+; verify source$/.test(claim.displayLabel)
      ? claim.displayLabel
      : `AI proposed ${claim.displayLabel}; verify source`
    return 'Not available'
  }
  const availableEligibility = record.eligibility.state === 'stated' ? record.eligibility.displayLabel : 'Not available'
  const availableCost = ['confirmed', 'not_applicable'].includes(record.cost.state) ? record.cost.displayLabel : 'Not available'
  const availableFundingSummary = record.funding.state === 'confirmed' ? record.funding.summary : 'Not available'
  const fundingEvidence = record.funding.evidenceIds.map(id => bundle.evidence.find(item => item.id === id)?.excerpt ?? '').join(' ')
  const supportText = `${record.funding.displayLabel} ${record.funding.summary} ${fundingEvidence}`.toLocaleLowerCase('en')
  const explicitlyFullSupport = /\b(?:all|full) (?:eligible )?(?:participation|travel|registration|attendance|living|conference|event)? ?costs? (?:are )?(?:covered|funded|paid)\b|\bfully funded participation\b|\b(?:travel|accommodation|registration|fees?) and (?:all )?(?:other )?(?:participation )?costs (?:are )?(?:covered|funded|paid)\b/i.test(supportText)
  const supportedCostComponent = /\b(?:travel|accommodation|hotel|lodging|registration|attendance|participation|fee waiver|fees|meals|per diem|living expenses|local transport|visa|accessibility costs?)\b/i.test(supportText)
  const hasSupportSignal = /\b(?:support|fund(?:ed|ing)?|cover(?:s|ed)?|waiver|allowance|stipend|reimburse(?:ment|d)?|grant|award|paid)\b/i.test(supportText)
  const namesParticipantBenefit = /\b(?:applicant|participant|presenter|attendee|fellow|student|award recipient|travel bursary|travel grant|fee waiver|registration grant|accommodation support)\b/i.test(supportText)
  const declaredFullSupport = record.funding.displayLabel === 'Cost supported' && explicitlyFullSupport
  const coverageWasNotClassified = record.funding.displayLabel === 'Participant cost support confirmed'
  const costSupportLabel = record.funding.state === 'confirmed' && namesParticipantBenefit && supportedCostComponent && hasSupportSignal
    ? declaredFullSupport || explicitlyFullSupport ? 'Cost supported' : coverageWasNotClassified ? null : 'Cost partially supported'
    : null
  return {
    id: record.id,
    title: record.title,
    host: record.organizer,
    kind: displayKind(record.type),
    typeLabel: typeLabels[record.type] ?? record.type.replace(/[-_]+/g, ' ').replace(/\b\p{L}/gu, letter => letter.toLocaleUpperCase('en-US')),
    format: record.formats.map(format => formatLabels[format]).join(' · '),
    date: availableDate(record.eventDate),
    deadline: availableDate(record.deadline),
    deadlineSort: record.deadline.startsOn,
    deadlineState: record.deadline.state,
    openState: record.openState,
    checkedAt: record.checkedAt,
    location: record.location.mode === 'unknown' ? 'Not available' : record.location.label,
    tags: record.topics,
    fields: record.fields,
    summary: summary || 'Not available',
    eligibility: availableEligibility,
    costState: record.cost.state,
    costLabel: availableCost,
    costSummary: record.cost.state === 'confirmed' ? record.cost.summary : 'Not available',
    funding,
    costSupportLabel,
    support: availableFundingSummary,
    evidence: record.recordMode === 'illustrative'
      ? 'Example only. The source references are fictional; no live pages were reviewed.'
      : record.evidenceIds.length
        ? `${record.evidenceIds.length} source quote${record.evidenceIds.length === 1 ? '' : 's'} linked to specific details.`
        : 'No source quotes are attached yet.',
    source: linkedSources.join(' · ') || 'Source not assigned',
    sources: sources.map(source => ({ name: source.name, url: source.homepageUrl, logoUrl: source.logoUrl ?? null })),
    evidenceLinks: record.evidenceIds.map(id => bundle.evidence.find(item => item.id === id)).filter((item): item is CatalogueBundle['evidence'][number] => Boolean(item)).map(item => ({
      fieldPath: item.fieldPath,
      authorityRole: item.authorityRole,
      url: item.pageUrl,
      sourceName: bundle.sources.find(source => source.id === item.sourceId)?.name ?? 'Reviewed source',
    })),
    sourceTrust: sources.length > 0 && sources.every(source => source.trustState === 'trusted') ? 'trusted' : 'community-shared',
    recordMode: record.recordMode,
    featured: record.featured,
    adminVerified: record.adminVerified,
    interestCount: record.interestCount,
  }
}

export type CatalogueFilters = {
  fields?: string[]
  kind?: string
  openState?: OpportunityRecord['openState'] | 'all'
  funding?: OpportunityRecord['funding']['state'] | 'all'
  locationMode?: OpportunityRecord['location']['mode'] | 'all'
  query?: string
  sort?: 'deadline' | 'freshness' | 'newest' | 'title'
}

export function filterAndSortCatalogue(records: OpportunityRecord[], filters: CatalogueFilters = {}): OpportunityRecord[] {
  const query = filters.query?.trim().toLocaleLowerCase('en')
  const result = records.filter(record => {
    if (filters.fields?.length && !record.fields.some(field => filters.fields?.includes(field))) return false
    if (filters.kind && filters.kind !== 'all' && displayKind(record.type).toLocaleLowerCase('en') !== filters.kind.toLocaleLowerCase('en')) return false
    if (filters.openState && filters.openState !== 'all' && record.openState !== filters.openState) return false
    if (filters.funding && filters.funding !== 'all' && record.funding.state !== filters.funding) return false
    if (filters.locationMode && filters.locationMode !== 'all' && record.location.mode !== filters.locationMode) return false
    if (query && ![record.title, record.organizer, record.summary, ...record.topics].join(' ').toLocaleLowerCase('en').includes(query)) return false
    return true
  })
  const sort = filters.sort ?? 'deadline'
  return result.sort((a, b) => {
    if (sort === 'freshness') return (b.checkedAt ?? '').localeCompare(a.checkedAt ?? '') || a.id.localeCompare(b.id)
    if (sort === 'newest') return b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)
    if (sort === 'title') return a.title.localeCompare(b.title, 'en') || a.id.localeCompare(b.id)
    const aDate = a.deadline.startsOn ?? '9999-12-31'
    const bDate = b.deadline.startsOn ?? '9999-12-31'
    return aDate.localeCompare(bDate) || a.id.localeCompare(b.id)
  })
}

export function duplicateCandidates(records: OpportunityRecord[]): Array<[string, string]> {
  const normalize = (value: string) => value.toLocaleLowerCase('en').normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim()
  const firstByKey = new Map<string, string>()
  const matches: Array<[string, string]> = []
  for (const record of records) {
    const key = `${normalize(record.organizer)}|${normalize(record.title)}`
    const match = firstByKey.get(key)
    if (match) matches.push([match, record.id])
    else firstByKey.set(key, record.id)
  }
  return matches
}
