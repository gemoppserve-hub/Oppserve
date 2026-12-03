import { z } from 'zod'

const slugSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const httpsUrlSchema = z.string().url().max(2_048).refine(value => {
  const url = new URL(value)
  return url.protocol === 'https:' && !url.username && !url.password
}, 'Use an HTTPS URL without embedded credentials')
const utcTimestampSchema = z.string().refine(value => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && `${date.toISOString().slice(0, 19)}Z` === value
}, 'Use a valid UTC timestamp ending in Z')
const candidateIdentitySchema = z.object({
  sourceId: slugSchema,
  itemUrl: httpsUrlSchema.nullable(),
  externalIdentifier: z.string().trim().min(1).max(300).nullable(),
  title: z.string().trim().min(4).max(240),
}).strict()

export const sourceCandidateSchema = z.object({
  sourceId: slugSchema,
  sourcePageUrl: httpsUrlSchema,
  itemUrl: httpsUrlSchema.nullable(),
  externalIdentifier: z.string().trim().min(1).max(300).nullable(),
  title: z.string().trim().min(4).max(240),
  summary: z.string().trim().max(1_200).nullable(),
  excerpt: z.string().trim().min(1).max(2_000),
  parserKind: z.enum(['rss', 'atom', 'json_api', 'html']),
  publishedAt: utcTimestampSchema.nullable().optional().default(null),
  observedAt: utcTimestampSchema,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

export type SourceCandidate = z.infer<typeof sourceCandidateSchema>

function normalizedUrl(value: string): string {
  const url = new URL(value)
  url.hash = ''
  url.searchParams.sort()
  return url.toString()
}

/** Produces a stable, source-scoped key without storing raw feed identifiers as the dedupe key. */
export async function fingerprintSourceCandidate(input: {
  sourceId: string
  itemUrl: string | null
  externalIdentifier: string | null
  title: string
}): Promise<string> {
  const candidate = candidateIdentitySchema.parse(input)
  const { sourceId, itemUrl } = candidate
  const externalIdentifier = candidate.externalIdentifier
  const normalizedTitle = candidate.title.normalize('NFKC').toLocaleLowerCase('en').replace(/\s+/g, ' ').trim()
  const identity = itemUrl
    ? `url\u0000${normalizedUrl(itemUrl)}`
    : externalIdentifier
      ? `id\u0000${externalIdentifier}`
      : `title\u0000${normalizedTitle}`
  const bytes = new TextEncoder().encode(`${sourceId}\u0000${identity}`)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('')
}
