import { validateCatalogueBundle, type CatalogueBundle, type EvidenceRecord, type OpportunityRecord } from '../domain/opportunity'
import type { FieldId } from '../domain/taxonomy'

const now = '2026-12-01T00:00:00Z'

const sources: CatalogueBundle['sources'] = [
  { id: 'fictional-source-a', name: 'Illustrative organizer source (fictional)', homepageUrl: 'https://example.org', trustState: 'illustrative', addedBy: 'fixture', enabled: false, createdAt: now, lastCheckedAt: null },
  { id: 'fictional-source-b', name: 'Illustrative second reference (fictional)', homepageUrl: 'https://example.org', trustState: 'illustrative', addedBy: 'fixture', enabled: false, createdAt: now, lastCheckedAt: null },
]

function evidence(id: string, opportunityId: string, fieldPath: EvidenceRecord['fieldPath'], sourceId = 'fictional-source-a'): EvidenceRecord {
  return {
    id, sourceId, opportunityId, fieldPath, authorityRole: 'unknown',
    pageUrl: `https://example.org/illustrations/${opportunityId}`,
    excerpt: 'Synthetic evidence placeholder for interface and data-model development. This is not a quotation from a real organizer.',
    observedAt: now, extractionMethod: 'synthetic', confidence: 0, reviewState: 'synthetic',
  }
}

function claim(state: OpportunityRecord['eventDate']['state'], displayLabel: string, startsOn: string | null = null, evidenceIds: string[] = [], competingClaims: OpportunityRecord['eventDate']['competingClaims'] = []): OpportunityRecord['eventDate'] {
  return { state, displayLabel, startsOn, endsOn: null, evidenceIds, competingClaims }
}

type OpportunityInput = Omit<OpportunityRecord, 'recordMode' | 'editorialState' | 'createdAt' | 'updatedAt' | 'checkedAt' | 'eligibility' | 'cost' | 'adminVerified' | 'interestCount'> & Partial<Pick<OpportunityRecord, 'eligibility' | 'cost'>>

function opportunity(input: OpportunityInput): OpportunityRecord {
  return {
    ...input,
    adminVerified: false,
    interestCount: 0,
    eligibility: input.eligibility ?? { state: 'not_stated', displayLabel: 'Eligibility not assessed in this example', evidenceIds: [], competingClaims: [] },
    cost: input.cost ?? { state: 'unclear', displayLabel: 'Cost not assessed', summary: 'No cost conclusion can be drawn from this synthetic record.', amount: null, currency: null, evidenceIds: [] },
    recordMode: 'illustrative', editorialState: 'draft', createdAt: now, updatedAt: now, checkedAt: null,
  }
}

const records: OpportunityRecord[] = [
  opportunity({
    id: 'illustrative-egyptology-conference', title: 'Research pathways in Egyptology', organizer: 'Fictional heritage research network', type: 'conference', formats: ['paper', 'poster', 'panel'],
    eventDate: claim('not_announced', 'Event dates not announced (example)'), deadline: claim('unclear', 'No confirmed deadline (example)'),
    location: { mode: 'unknown', label: 'Location to be confirmed in a real call' }, fields: ['archaeology', 'history', 'collections', 'digital'] as FieldId[],
    topics: ['Egyptology', 'Research exchange', 'Poster'], summary: 'A fictional example of a cross-disciplinary meeting that could connect research on archaeology, objects, texts and landscapes.',
    funding: { state: 'unclear', displayLabel: 'Needs confirmation', summary: 'This fictional example does not establish whether travel support, fee waivers or other funding are available.', amount: null, currency: null, evidenceIds: [] },
    openState: 'unknown', sourceIds: ['fictional-source-a'], evidenceIds: ['eg-conference-overview'], featured: true,
  }),
  opportunity({
    id: 'illustrative-conservation-symposium', title: 'Conservation research symposium', organizer: 'Fictional conservation forum', type: 'conference', formats: ['paper', 'poster'],
    eventDate: claim('conflicting', 'Two example references give different seasons', null, ['conservation-date-a', 'conservation-date-b'], [
      { displayLabel: 'Autumn (example claim)', evidenceIds: ['conservation-date-a'] },
      { displayLabel: 'Spring (example claim)', evidenceIds: ['conservation-date-b'] },
    ]), deadline: claim('unclear', 'Call deadline not established (example)'),
    location: { mode: 'hybrid', label: 'In person or online (example only)' }, fields: ['conservation', 'collections', 'museum'],
    topics: ['Conservation', 'Heritage science', 'Collections care'], summary: 'A fictional example showing how a date disagreement should stay visible until an editor resolves it against authoritative sources.',
    funding: { state: 'unclear', displayLabel: 'Needs confirmation', summary: 'No funding conclusion can be drawn from these synthetic references.', amount: null, currency: null, evidenceIds: [] },
    openState: 'unknown', sourceIds: ['fictional-source-a', 'fictional-source-b'], evidenceIds: ['conservation-overview', 'conservation-date-a', 'conservation-date-b'], featured: true,
  }),
  opportunity({
    id: 'illustrative-journal-call', title: 'Heritage methods · journal call', organizer: 'Fictional heritage studies journal', type: 'journal_call', formats: ['article', 'review'],
    eventDate: claim('not_announced', 'Not applicable'), deadline: claim('rolling', 'Rolling submissions (example)'),
    location: { mode: 'online', label: 'Online publication' }, fields: ['publishing', 'conservation', 'archaeology', 'digital'],
    topics: ['Heritage science', 'Publishing', 'Research methods'], summary: 'A fictional journal-call example for testing publication records, rolling deadlines and fee-support disclosure.',
    cost: { state: 'not_found', displayLabel: 'No fee information found in reviewed example', summary: 'Synthetic search evidence found no fee statement. A real record would link the pages checked and the date of review.', amount: null, currency: null, evidenceIds: ['journal-fee-check'] },
    funding: { state: 'not_found', displayLabel: 'No support information found in reviewed example', summary: 'Synthetic search evidence found no fee-waiver statement. A real record would link the pages checked and the date of review.', amount: null, currency: null, evidenceIds: ['journal-funding-check'] },
    openState: 'open', sourceIds: ['fictional-source-a'], evidenceIds: ['journal-overview', 'journal-fee-check', 'journal-funding-check'], featured: false,
  }),
  opportunity({
    id: 'illustrative-heritage-fellowship', title: 'Early-career heritage research fellowship', organizer: 'Fictional research foundation', type: 'fellowship', formats: ['fellowship_application'],
    eventDate: claim('not_announced', 'Programme dates to be announced (example)'), deadline: claim('unclear', 'Approximate deadline not verified (example)'),
    location: { mode: 'unknown', label: 'Location and delivery to be confirmed' }, fields: ['archaeology', 'conservation', 'history', 'museum'],
    topics: ['Fellowship', 'Research support', 'Early career'], summary: 'A fictional funding scenario used to check that a support amount is always tied to explicit evidence and currency.',
    funding: { state: 'confirmed', displayLabel: 'Support reported in example evidence', summary: 'Fictional example: a stipend is shown only to exercise the amount and currency fields. It is not a real funding offer.', amount: 1500, currency: 'EUR', evidenceIds: ['fellowship-funding'] },
    openState: 'unknown', sourceIds: ['fictional-source-a'], evidenceIds: ['fellowship-overview', 'fellowship-funding'], featured: false,
  }),
  opportunity({
    id: 'illustrative-poster-forum', title: 'Practice-led heritage poster forum', organizer: 'Fictional professional association', type: 'poster_session', formats: ['poster', 'short_talk'],
    eventDate: claim('confirmed', 'April 2025 (synthetic past-date scenario)', '2025-04-12', ['poster-date']), deadline: claim('confirmed', 'January 2025 (synthetic past deadline)', '2025-01-15', ['poster-deadline']),
    location: { mode: 'in_person', label: 'Venue not specified in this example' }, fields: ['collections', 'conservation', 'learning', 'museum'],
    topics: ['Poster', 'Professional exchange', 'Interpretation'], summary: 'A fictional closed-opportunity example for testing expired-call states and preventing old calls from appearing current.',
    funding: { state: 'not_applicable', displayLabel: 'Not assessed', summary: 'Funding was not assessed in this synthetic expired-call scenario.', amount: null, currency: null, evidenceIds: [] },
    openState: 'closed', sourceIds: ['fictional-source-a'], evidenceIds: ['poster-overview', 'poster-date', 'poster-deadline'], featured: false,
  }),
  opportunity({
    id: 'illustrative-digital-heritage-workshop', title: 'Digital heritage documentation workshop', organizer: 'Fictional museum learning group', type: 'workshop', formats: ['workshop', 'training'],
    eventDate: claim('not_announced', 'Timing to be announced (example)'), deadline: claim('not_announced', 'Registration window not announced (example)'),
    location: { mode: 'online', label: 'Online (example only)' }, fields: ['digital', 'collections', 'learning', 'publishing'],
    topics: ['Digital collections', 'Documentation', 'Training'], summary: 'A fictional workshop record that demonstrates how online training can sit alongside larger conferences and publication calls.',
    funding: { state: 'unclear', displayLabel: 'Needs confirmation', summary: 'This example does not indicate whether a fee or waiver would apply.', amount: null, currency: null, evidenceIds: [] },
    openState: 'unknown', sourceIds: ['fictional-source-a'], evidenceIds: ['digital-workshop-overview'], featured: false,
  }),
]

const evidenceRecords: EvidenceRecord[] = [
  evidence('eg-conference-overview', 'illustrative-egyptology-conference', 'other'),
  evidence('conservation-overview', 'illustrative-conservation-symposium', 'other'),
  evidence('conservation-date-a', 'illustrative-conservation-symposium', 'eventDate', 'fictional-source-a'),
  evidence('conservation-date-b', 'illustrative-conservation-symposium', 'eventDate', 'fictional-source-b'),
  evidence('journal-overview', 'illustrative-journal-call', 'other'),
  evidence('journal-fee-check', 'illustrative-journal-call', 'fee'),
  evidence('journal-funding-check', 'illustrative-journal-call', 'funding'),
  evidence('fellowship-overview', 'illustrative-heritage-fellowship', 'other'),
  evidence('fellowship-funding', 'illustrative-heritage-fellowship', 'funding'),
  evidence('poster-overview', 'illustrative-poster-forum', 'other'),
  evidence('poster-date', 'illustrative-poster-forum', 'eventDate'),
  evidence('poster-deadline', 'illustrative-poster-forum', 'deadline'),
  evidence('digital-workshop-overview', 'illustrative-digital-heritage-workshop', 'other'),
]

export const illustrativeCatalogue = validateCatalogueBundle({ sources, evidence: evidenceRecords, opportunities: records })

export const requestedMonitoringTargets = [
  'ICE XIV', 'CRE Bonn Annual Meeting', 'CIPEG Annual Meeting', 'ICOM General Conference Rotterdam',
  'AIC Annual Meeting', 'CRE Annual Meeting', 'IIC Biennial Congress',
] as const
