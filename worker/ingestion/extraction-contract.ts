import { z } from 'zod'
import { crossDisciplinaryInterests, fields, type FieldId } from '../../src/domain/taxonomy.js'

/** Provider-neutral suggestions only: a model cannot make editorial decisions. */
const claimValueSchema = z.object({
  text: z.string().trim().min(1).max(500),
  quote: z.string().trim().min(1).max(500),
}).strict()

const claimSchema = z.object({
  state: z.enum(['supported', 'unknown', 'conflicting']),
  values: z.array(claimValueSchema).max(4),
}).strict().superRefine((claim, context) => {
  if (claim.state === 'supported' && claim.values.length !== 1) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'A supported claim needs exactly one quoted value' })
  }
  if (claim.state === 'unknown' && claim.values.length !== 0) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'An unknown claim cannot contain an inferred value' })
  }
  if (claim.state === 'conflicting' && claim.values.length < 2) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'A conflict needs at least two quoted alternatives' })
  }
  if (new Set(claim.values.map(value => value.quote)).size !== claim.values.length) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'Evidence quotes must be unique' })
  }
})

const fieldIds = fields.map(field => field.id) as [FieldId, ...FieldId[]]
const fieldTagSchema = z.object({
  text: z.enum(fieldIds),
  quote: z.string().trim().min(1).max(500),
}).strict()
const interestLabels = [...new Set([...fields.flatMap(field => field.interests), ...crossDisciplinaryInterests])]
const interestIds = interestLabels as [string, ...string[]]
const interestTagSchema = z.object({
  text: z.enum(interestIds),
  quote: z.string().trim().min(1).max(500),
}).strict()
const researchFieldsClaimSchema = z.object({
  state: z.enum(['supported', 'unknown']),
  values: z.array(fieldTagSchema).max(fields.length),
}).strict().superRefine((claim, context) => {
  if (claim.state === 'supported' && claim.values.length === 0) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'A supported field classification needs at least one field' })
  }
  if (claim.state === 'unknown' && claim.values.length !== 0) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'An unknown field classification cannot contain a field' })
  }
  if (new Set(claim.values.map(value => value.text)).size !== claim.values.length) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'Research fields must be unique' })
  }
})
const interestTagsClaimSchema = z.object({
  state: z.enum(['supported', 'unknown']),
  values: z.array(interestTagSchema).max(interestLabels.length),
}).strict().superRefine((claim, context) => {
  if (claim.state === 'supported' && claim.values.length === 0) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'A supported interest classification needs at least one interest' })
  }
  if (claim.state === 'unknown' && claim.values.length !== 0) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'An unknown interest classification cannot contain an interest' })
  }
  if (new Set(claim.values.map(value => value.text)).size !== claim.values.length) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'Interest tags must be unique' })
  }
})

const eventScopeClaimSchema = z.object({
  state: z.enum(['supported', 'unknown']),
  values: z.array(z.object({
    text: z.enum(['international', 'regional', 'national', 'local']),
    quote: z.string().trim().min(1).max(500),
  }).strict()).max(1),
}).strict().superRefine((claim, context) => {
  if (claim.state === 'supported' && claim.values.length !== 1) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'A supported event scope needs one quoted value' })
  }
  if (claim.state === 'unknown' && claim.values.length !== 0) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'An unknown event scope cannot contain a value' })
  }
})

const unknownClaim = { state: 'unknown' as const, values: [] as [] }

const actionabilityClaimSchema = z.object({
  state: z.enum(['supported', 'unknown']),
  values: z.array(z.object({
    text: z.enum(['actionable_opportunity', 'not_an_opportunity']),
    quote: z.string().trim().min(1).max(500),
  }).strict()).max(1),
}).strict().superRefine((claim, context) => {
  if (claim.state === 'supported' && claim.values.length !== 1) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'A supported actionability assessment needs one quoted value' })
  }
  if (claim.state === 'unknown' && claim.values.length !== 0) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'An unknown actionability assessment cannot contain a value' })
  }
})

const fundingStatusSchema = z.object({
  state: z.enum(['supported', 'unknown', 'conflicting']),
  values: z.array(z.object({
    text: z.enum(['confirmed_support', 'explicitly_unavailable']),
    quote: z.string().trim().min(1).max(500),
  }).strict()).max(2),
}).strict().superRefine((claim, context) => {
  if (claim.state === 'supported' && claim.values.length !== 1) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'A funding status needs one quoted value' })
  }
  if (claim.state === 'unknown' && claim.values.length !== 0) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'Unknown funding status cannot contain a value' })
  }
  if (claim.state === 'conflicting' && claim.values.length < 2) {
    context.addIssue({ code: 'custom', path: ['values'], message: 'Conflicting funding status needs two quoted alternatives' })
  }
})

/** Exact keys keep provider output bounded and exclude model-supplied metadata. */
export const extractionSuggestionSchema = z.object({
  title: claimSchema.default(unknownClaim),
  organizer: claimSchema.default(unknownClaim),
  opportunityType: claimSchema.default(unknownClaim),
  actionability: actionabilityClaimSchema.default(unknownClaim),
  fundingStatus: fundingStatusSchema.default(unknownClaim),
  fields: researchFieldsClaimSchema.default(unknownClaim),
  interestTags: interestTagsClaimSchema.default(unknownClaim),
  eventScope: eventScopeClaimSchema.default(unknownClaim),
  summary: claimSchema.default(unknownClaim),
  participationFormat: claimSchema.default(unknownClaim),
  location: claimSchema.default(unknownClaim),
  eventDate: claimSchema.default(unknownClaim),
  deadline: claimSchema.default(unknownClaim),
  eligibility: claimSchema.default(unknownClaim),
  fee: claimSchema.default(unknownClaim),
  participationCosts: claimSchema.default(unknownClaim),
  funding: claimSchema.default(unknownClaim),
}).strict()

export type ExtractionSuggestion = z.infer<typeof extractionSuggestionSchema>

const sourceContextSchema = z.object({
  sourceId: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  sourcePageUrl: z.string().url().max(2_048).refine(value => {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password
  }, 'Evidence must refer to an HTTPS source page without embedded credentials'),
  observedAt: z.string().datetime({ offset: false }),
}).strict()

export interface VerifiedExtractionClaim {
  state: 'supported' | 'unknown' | 'conflicting'
  values: Array<{ text: string; quote: string }>
}

export interface ReviewOnlyExtraction {
  sourceId: string
  sourcePageUrl: string
  observedAt: string
  claims: Record<keyof ExtractionSuggestion, VerifiedExtractionClaim>
  needsHumanReview: true
  evidenceCheck: 'all_quotes_matched' | 'one_or_more_quotes_missing'
}

/** Bind quoted evidence to transient fetched text; an unmatched field becomes unknown. */
export function bindExtractionEvidence(input: {
  suggestion: unknown
  sourceText: string
  sourceContext: unknown
}): ReviewOnlyExtraction {
  if (new TextEncoder().encode(input.sourceText).byteLength > 24_000) throw new Error('Source text exceeds the extraction contract limit')
  const suggestion = extractionSuggestionSchema.parse(input.suggestion)
  const sourceContext = sourceContextSchema.parse(input.sourceContext)
  const normalizedSource = normalizeEvidenceText(input.sourceText)
  let missingQuote = false
  const claims = {} as Record<keyof ExtractionSuggestion, VerifiedExtractionClaim>

  for (const field of Object.keys(suggestion) as Array<keyof ExtractionSuggestion>) {
    const claim = suggestion[field]
    const matchedValues = claim.values.filter(value => normalizedSource.includes(normalizeEvidenceText(value.quote)))
    if (field === 'fields' && claim.state === 'supported') {
      if (matchedValues.length !== claim.values.length) missingQuote = true
      claims[field] = matchedValues.length
        ? { state: 'supported', values: matchedValues.map(value => ({ text: value.text, quote: value.quote.trim() })) }
        : { state: 'unknown', values: [] }
      continue
    }
    if (matchedValues.length !== claim.values.length) {
      missingQuote = true
      claims[field] = { state: 'unknown', values: [] }
      continue
    }
    claims[field] = {
      state: claim.state,
      values: claim.values.map(value => ({ text: value.text, quote: value.quote.trim() })),
    }
  }

  return {
    ...sourceContext,
    claims,
    needsHumanReview: true,
    evidenceCheck: missingQuote ? 'one_or_more_quotes_missing' : 'all_quotes_matched',
  }
}

function normalizeEvidenceText(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim()
}
