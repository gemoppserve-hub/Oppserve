import { z } from 'zod'
import { fields, opportunityTypes, participationFormats } from './taxonomy'

const fieldIds = fields.map(field => field.id)
const slugSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use a lowercase, hyphenated stable ID')
const utcTimestampSchema = z.string().refine(value => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && `${date.toISOString().slice(0, 19)}Z` === value
}, 'Use a valid UTC timestamp ending in Z')
const dateOnlySchema = z.string().refine(value => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}, 'Use a valid ISO calendar date (YYYY-MM-DD)')
const httpsUrlSchema = z.string().url().refine(value => new URL(value).protocol === 'https:', 'Use an HTTPS source URL')

export const sourceRecordSchema = z.object({
  id: slugSchema,
  name: z.string().trim().min(2).max(180),
  homepageUrl: httpsUrlSchema.nullable(),
  trustState: z.enum(['suggested', 'pending', 'trusted', 'paused', 'rejected', 'illustrative']),
  addedBy: z.enum(['user_suggestion', 'editor', 'discovery_job', 'fixture']),
  enabled: z.boolean(),
  createdAt: utcTimestampSchema,
  lastCheckedAt: utcTimestampSchema.nullable(),
}).strict()

export const evidenceRecordSchema = z.object({
  id: slugSchema,
  sourceId: slugSchema,
  opportunityId: slugSchema,
  fieldPath: z.enum(['title', 'organizer', 'eventDate', 'deadline', 'eligibility', 'fee', 'funding', 'format', 'location', 'other']),
  authorityRole: z.enum(['primary', 'discovery', 'unknown']),
  pageUrl: httpsUrlSchema,
  excerpt: z.string().trim().min(1).max(2_000),
  observedAt: utcTimestampSchema,
  extractionMethod: z.enum(['editor', 'structured', 'heuristic', 'ai', 'synthetic']),
  confidence: z.number().min(0).max(1),
  reviewState: z.enum(['unreviewed', 'accepted', 'rejected', 'synthetic']),
}).strict()

const dateClaimSchema = z.object({
  state: z.enum(['confirmed', 'estimated', 'unclear', 'conflicting', 'not_announced', 'rolling']),
  displayLabel: z.string().trim().min(1).max(160),
  startsOn: dateOnlySchema.nullable(),
  endsOn: dateOnlySchema.nullable(),
  evidenceIds: z.array(slugSchema),
  competingClaims: z.array(z.object({ displayLabel: z.string().trim().min(1).max(160), evidenceIds: z.array(slugSchema).min(1) }).strict()),
}).strict().superRefine((claim, context) => {
  if (['confirmed', 'estimated'].includes(claim.state) && !claim.startsOn) context.addIssue({ code: 'custom', path: ['startsOn'], message: 'A confirmed or estimated date needs a start date' })
  if (claim.endsOn && claim.startsOn && claim.endsOn < claim.startsOn) context.addIssue({ code: 'custom', path: ['endsOn'], message: 'End date cannot precede start date' })
  if (claim.state === 'conflicting' && claim.competingClaims.length < 2) context.addIssue({ code: 'custom', path: ['competingClaims'], message: 'A conflicting date needs at least two source claims' })
  if (claim.state !== 'conflicting' && claim.competingClaims.length > 0) context.addIssue({ code: 'custom', path: ['competingClaims'], message: 'Competing claims require the conflicting state' })
})

const fundingClaimSchema = z.object({
  state: z.enum(['confirmed', 'not_found', 'unclear', 'conflicting', 'not_applicable']),
  displayLabel: z.string().trim().min(1).max(160),
  summary: z.string().trim().min(1).max(1_000),
  amount: z.number().nonnegative().nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/).nullable(),
  evidenceIds: z.array(slugSchema),
  competingClaims: z.array(z.object({ displayLabel: z.string().trim().min(1).max(160), evidenceIds: z.array(slugSchema).min(1) }).strict()).optional(),
}).strict().superRefine((claim, context) => {
  if ((claim.state === 'confirmed' || claim.state === 'not_found') && claim.evidenceIds.length === 0) {
    context.addIssue({ code: 'custom', path: ['evidenceIds'], message: `${claim.state} needs supporting evidence` })
  }
  if (claim.amount !== null && claim.state !== 'confirmed') context.addIssue({ code: 'custom', path: ['amount'], message: 'An amount is only valid for confirmed funding' })
  if ((claim.amount === null) !== (claim.currency === null)) context.addIssue({ code: 'custom', path: ['currency'], message: 'Amount and currency must be supplied together' })
  if (claim.state === 'conflicting' && (claim.competingClaims?.length ?? 0) < 2) context.addIssue({ code: 'custom', path: ['competingClaims'], message: 'Conflicting funding needs at least two source claims' })
  if (claim.state !== 'conflicting' && (claim.competingClaims?.length ?? 0) > 0) context.addIssue({ code: 'custom', path: ['competingClaims'], message: 'Competing funding claims require the conflicting state' })
})

const eligibilityClaimSchema = z.object({
  state: z.enum(['stated', 'not_stated', 'unclear', 'conflicting']),
  displayLabel: z.string().trim().min(1).max(160),
  evidenceIds: z.array(slugSchema),
  competingClaims: z.array(z.object({ displayLabel: z.string().trim().min(1).max(160), evidenceIds: z.array(slugSchema).min(1) }).strict()),
}).strict().superRefine((claim, context) => {
  if (claim.state === 'conflicting' && claim.competingClaims.length < 2) context.addIssue({ code: 'custom', path: ['competingClaims'], message: 'A conflicting eligibility claim needs two sources' })
  if (claim.state !== 'conflicting' && claim.competingClaims.length > 0) context.addIssue({ code: 'custom', path: ['competingClaims'], message: 'Competing eligibility claims require the conflicting state' })
})

const costClaimSchema = z.object({
  state: z.enum(['confirmed', 'not_found', 'unclear', 'conflicting', 'not_applicable']),
  displayLabel: z.string().trim().min(1).max(160),
  summary: z.string().trim().min(1).max(1_000),
  amount: z.number().nonnegative().nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/).nullable(),
  evidenceIds: z.array(slugSchema),
  competingClaims: z.array(z.object({ displayLabel: z.string().trim().min(1).max(160), evidenceIds: z.array(slugSchema).min(1) }).strict()).optional(),
}).strict().superRefine((claim, context) => {
  if ((claim.state === 'confirmed' || claim.state === 'not_found') && claim.evidenceIds.length === 0) context.addIssue({ code: 'custom', path: ['evidenceIds'], message: `${claim.state} cost needs supporting evidence` })
  if (claim.amount !== null && claim.state !== 'confirmed') context.addIssue({ code: 'custom', path: ['amount'], message: 'An amount is only valid for a confirmed cost' })
  if ((claim.amount === null) !== (claim.currency === null)) context.addIssue({ code: 'custom', path: ['currency'], message: 'Amount and currency must be supplied together' })
  if (claim.state === 'conflicting' && (claim.competingClaims?.length ?? 0) < 2) context.addIssue({ code: 'custom', path: ['competingClaims'], message: 'Conflicting costs need at least two source claims' })
  if (claim.state !== 'conflicting' && (claim.competingClaims?.length ?? 0) > 0) context.addIssue({ code: 'custom', path: ['competingClaims'], message: 'Competing cost claims require the conflicting state' })
})

export const opportunityRecordSchema = z.object({
  id: slugSchema,
  title: z.string().trim().min(4).max(240),
  organizer: z.string().trim().min(2).max(180),
  type: z.enum(opportunityTypes),
  formats: z.array(z.enum(participationFormats)).min(1).max(12),
  eventDate: dateClaimSchema,
  deadline: dateClaimSchema,
  location: z.object({ mode: z.enum(['in_person', 'online', 'hybrid', 'unknown']), label: z.string().trim().min(1).max(160) }).strict(),
  fields: z.array(z.enum(fieldIds)).min(1),
  topics: z.array(z.string().trim().min(2).max(70)).max(12),
  summary: z.string().trim().min(30).max(1_200),
  eligibility: eligibilityClaimSchema,
  cost: costClaimSchema,
  funding: fundingClaimSchema,
  openState: z.enum(['open', 'closed', 'unknown']),
  editorialState: z.enum(['candidate', 'draft', 'in_review', 'published', 'archived', 'rejected']),
  recordMode: z.enum(['illustrative', 'verified']),
  sourceIds: z.array(slugSchema).min(1),
  evidenceIds: z.array(slugSchema).min(1),
  featured: z.boolean(),
  adminVerified: z.boolean().default(false),
  interestCount: z.number().int().nonnegative().default(0),
  createdAt: utcTimestampSchema,
  updatedAt: utcTimestampSchema,
  checkedAt: utcTimestampSchema.nullable(),
}).strict().superRefine((record, context) => {
  if (new Set(record.fields).size !== record.fields.length) context.addIssue({ code: 'custom', path: ['fields'], message: 'Field IDs must be unique' })
  if (new Set(record.sourceIds).size !== record.sourceIds.length) context.addIssue({ code: 'custom', path: ['sourceIds'], message: 'Source IDs must be unique' })
  if (new Set(record.evidenceIds).size !== record.evidenceIds.length) context.addIssue({ code: 'custom', path: ['evidenceIds'], message: 'Evidence IDs must be unique' })
  if (record.recordMode === 'verified' && record.editorialState !== 'published') context.addIssue({ code: 'custom', path: ['editorialState'], message: 'Only reviewed, published records may be marked verified' })
})

export const catalogueBundleSchema = z.object({
  sources: z.array(sourceRecordSchema),
  evidence: z.array(evidenceRecordSchema),
  opportunities: z.array(opportunityRecordSchema),
}).strict()

export type SourceRecord = z.infer<typeof sourceRecordSchema>
export type EvidenceRecord = z.infer<typeof evidenceRecordSchema>
export type OpportunityRecord = z.infer<typeof opportunityRecordSchema>
export type CatalogueBundle = z.infer<typeof catalogueBundleSchema>
export type FundingState = OpportunityRecord['funding']['state']
export type EditorialState = OpportunityRecord['editorialState']

const transitions: Record<EditorialState, EditorialState[]> = {
  candidate: ['draft', 'rejected'],
  draft: ['in_review', 'rejected'],
  in_review: ['draft', 'published', 'rejected'],
  published: ['draft', 'archived'],
  archived: ['draft'],
  rejected: ['draft'],
}

export function canTransitionEditorialState(from: EditorialState, to: EditorialState): boolean {
  return transitions[from].includes(to)
}

export function validateCatalogueBundle(input: unknown): CatalogueBundle {
  const bundle = catalogueBundleSchema.parse(input)
  const sourceIds = new Set<string>()
  const evidenceById = new Map<string, EvidenceRecord>()
  const opportunityIds = new Set<string>()

  for (const source of bundle.sources) {
    if (sourceIds.has(source.id)) throw new Error(`Duplicate source ID: ${source.id}`)
    sourceIds.add(source.id)
  }
  for (const evidence of bundle.evidence) {
    if (evidenceById.has(evidence.id)) throw new Error(`Duplicate evidence ID: ${evidence.id}`)
    if (!sourceIds.has(evidence.sourceId)) throw new Error(`Evidence ${evidence.id} references unknown source ${evidence.sourceId}`)
    evidenceById.set(evidence.id, evidence)
  }
  for (const opportunity of bundle.opportunities) {
    if (opportunityIds.has(opportunity.id)) throw new Error(`Duplicate opportunity ID: ${opportunity.id}`)
    opportunityIds.add(opportunity.id)
    for (const sourceId of opportunity.sourceIds) if (!sourceIds.has(sourceId)) throw new Error(`Opportunity ${opportunity.id} references unknown source ${sourceId}`)
    for (const evidenceId of opportunity.evidenceIds) {
      const evidence = evidenceById.get(evidenceId)
      if (!evidence) throw new Error(`Opportunity ${opportunity.id} references unknown evidence ${evidenceId}`)
      if (evidence.opportunityId !== opportunity.id) throw new Error(`Evidence ${evidenceId} belongs to a different opportunity`)
      if (!opportunity.sourceIds.includes(evidence.sourceId)) throw new Error(`Evidence ${evidenceId} is not from a linked source`)
    }
    for (const evidenceId of [...opportunity.eventDate.evidenceIds, ...opportunity.eventDate.competingClaims.flatMap(claim => claim.evidenceIds), ...opportunity.deadline.evidenceIds, ...opportunity.deadline.competingClaims.flatMap(claim => claim.evidenceIds), ...opportunity.eligibility.evidenceIds, ...opportunity.eligibility.competingClaims.flatMap(claim => claim.evidenceIds), ...opportunity.cost.evidenceIds, ...(opportunity.cost.competingClaims ?? []).flatMap(claim => claim.evidenceIds), ...opportunity.funding.evidenceIds, ...(opportunity.funding.competingClaims ?? []).flatMap(claim => claim.evidenceIds)]) {
      if (!opportunity.evidenceIds.includes(evidenceId)) throw new Error(`Claim in ${opportunity.id} references unattached evidence ${evidenceId}`)
    }
    if (['confirmed', 'not_found'].includes(opportunity.funding.state) && !opportunity.funding.evidenceIds.some(id => evidenceById.get(id)?.fieldPath === 'funding')) {
      throw new Error(`${opportunity.funding.state} funding for ${opportunity.id} needs funding-specific evidence`)
    }
    if (['confirmed', 'not_found'].includes(opportunity.cost.state) && !opportunity.cost.evidenceIds.some(id => evidenceById.get(id)?.fieldPath === 'fee')) {
      throw new Error(`${opportunity.cost.state} cost for ${opportunity.id} needs fee-specific evidence`)
    }
    if (opportunity.recordMode === 'verified') {
      if (opportunity.sourceIds.some(id => {
        const source = bundle.sources.find(item => item.id === id)
        return !source || (source.trustState !== 'trusted' && !(source.trustState === 'suggested' && !source.enabled))
      })) throw new Error(`Verified opportunity ${opportunity.id} uses a source that has not been approved for editorial publication`)
      if (opportunity.evidenceIds.some(id => evidenceById.get(id)?.reviewState !== 'accepted')) throw new Error(`Verified opportunity ${opportunity.id} contains unreviewed evidence`)
      if (!opportunity.checkedAt) throw new Error(`Verified opportunity ${opportunity.id} needs a source check timestamp`)
      const requiredEvidence: Array<[string, EvidenceRecord['fieldPath']]> = [
        ['title', 'title'], ['organizer', 'organizer'],
      ]
      if (['confirmed', 'estimated'].includes(opportunity.eventDate.state)) requiredEvidence.push(['eventDate', 'eventDate'])
      if (['confirmed', 'estimated'].includes(opportunity.deadline.state)) requiredEvidence.push(['deadline', 'deadline'])
      if (opportunity.eligibility.state === 'stated') requiredEvidence.push(['eligibility', 'eligibility'])
      for (const [label, fieldPath] of requiredEvidence) {
        if (!opportunity.evidenceIds.some(id => evidenceById.get(id)?.fieldPath === fieldPath)) throw new Error(`Verified opportunity ${opportunity.id} needs evidence for ${label}`)
      }
      if (opportunity.funding.state !== 'unclear' && opportunity.funding.state !== 'not_applicable' && opportunity.funding.evidenceIds.length === 0) throw new Error(`Verified opportunity ${opportunity.id} needs evidence for its funding status`)
      if (opportunity.cost.state !== 'unclear' && opportunity.cost.state !== 'not_applicable' && opportunity.cost.evidenceIds.length === 0) throw new Error(`Verified opportunity ${opportunity.id} needs evidence for its cost status`)
    }
  }
  return bundle
}
