import { z } from 'zod'

export const sourceCategories = [
  'aggregator_newsletter',
  'professional_association',
  'journal_publisher',
  'funding_organization',
  'museum_university_research',
  'research_metadata_service',
  'public_institution',
  'other',
] as const

export type SourceCategory = typeof sourceCategories[number]
export const sourceCategoryLabels: Record<SourceCategory, string> = {
  aggregator_newsletter: 'Aggregator or newsletter',
  professional_association: 'Professional association or network',
  journal_publisher: 'Journal or publisher',
  funding_organization: 'Funder or grantmaker',
  museum_university_research: 'Museum, university or research institute',
  research_metadata_service: 'Research metadata service',
  public_institution: 'Public institution',
  other: 'Other or not sure',
}

const sourceIdSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const hostnameSchema = z.string().trim().toLowerCase().min(4).max(253).regex(
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
  'Use an exact DNS hostname without a wildcard or IP address',
)
const pathPrefixSchema = z.string().min(1).max(512).refine(value => {
  if (!value.startsWith('/') || value.includes('\\') || value.includes('%') || value.includes('?') || value.includes('#') || value.includes('..')) return false
  return !value.split('/').some(segment => segment === '.')
}, 'Use a plain path prefix without encoded separators, queries, fragments, or dot segments')

export const sourceCollectionPolicyFieldsSchema = z.object({
  sourceId: sourceIdSchema,
  collectionUrl: z.string().url().max(2_048).refine(value => {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password
  }, 'Use an HTTPS collection URL without embedded credentials'),
  approvedHosts: z.array(hostnameSchema).min(1).max(10),
  allowedPathPrefixes: z.array(pathPrefixSchema).min(1).max(30),
  robotsAllowedPathPrefixes: z.array(pathPrefixSchema).max(30),
  fetchKind: z.enum(['html', 'rss', 'api', 'manual']),
  cadenceMinutes: z.number().int().min(60).max(43_200),
  timeoutMs: z.number().int().min(1_000).max(20_000),
  maxResponseBytes: z.number().int().min(1_024).max(2_000_000),
  maxRedirects: z.number().int().min(0).max(3),
  enabled: z.boolean(),
  robotsReviewedAt: z.string().datetime({ offset: true }).nullable(),
  policyReviewedAt: z.string().datetime({ offset: true }).nullable(),
}).strict()

export const sourceCollectionPolicySchema = sourceCollectionPolicyFieldsSchema.superRefine((policy, context) => {
  if (new Set(policy.approvedHosts).size !== policy.approvedHosts.length) {
    context.addIssue({ code: 'custom', path: ['approvedHosts'], message: 'Approved hosts must be unique' })
  }
  if (new Set(policy.allowedPathPrefixes).size !== policy.allowedPathPrefixes.length) {
    context.addIssue({ code: 'custom', path: ['allowedPathPrefixes'], message: 'Allowed path prefixes must be unique' })
  }
  if (policy.enabled && (!policy.policyReviewedAt || (policy.fetchKind !== 'manual' && (!policy.robotsReviewedAt || policy.robotsAllowedPathPrefixes.length === 0)))) {
    context.addIssue({ code: 'custom', path: ['enabled'], message: 'Automated collection requires a reviewed policy and robots check' })
  }
})

export type SourceCollectionPolicy = z.infer<typeof sourceCollectionPolicySchema>

export type SourceUrlDecision =
  | { allowed: true; url: URL }
  | { allowed: false; reason: 'invalid_url' | 'https_required' | 'credentials_forbidden' | 'port_forbidden' | 'host_not_approved' | 'path_not_approved' | 'unsafe_path' }

function pathIsWithinPrefix(pathname: string, prefix: string): boolean {
  if (prefix === '/') return true
  const normalizedPrefix = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
  return pathname === normalizedPrefix || pathname.startsWith(`${normalizedPrefix}/`)
}

export function checkSourceUrl(policyInput: SourceCollectionPolicy, candidate: string | URL): SourceUrlDecision {
  const policy = sourceCollectionPolicySchema.parse(policyInput)
  let url: URL
  try { url = new URL(candidate) } catch { return { allowed: false, reason: 'invalid_url' } }
  if (url.protocol !== 'https:') return { allowed: false, reason: 'https_required' }
  if (url.username || url.password) return { allowed: false, reason: 'credentials_forbidden' }
  if (url.port && url.port !== '443') return { allowed: false, reason: 'port_forbidden' }
  if (!policy.approvedHosts.includes(url.hostname.toLowerCase())) return { allowed: false, reason: 'host_not_approved' }
  if (/%(?:25|2f|5c|2e|00)/i.test(url.pathname) || url.pathname.includes('\\')) return { allowed: false, reason: 'unsafe_path' }

  let decodedPath: string
  try { decodedPath = decodeURIComponent(url.pathname) } catch { return { allowed: false, reason: 'unsafe_path' } }
  if (decodedPath.split('/').some(segment => segment === '.' || segment === '..')) return { allowed: false, reason: 'unsafe_path' }
  if (!policy.allowedPathPrefixes.some(prefix => pathIsWithinPrefix(decodedPath, prefix)) ||
    (policy.fetchKind !== 'manual' && !policy.robotsAllowedPathPrefixes.some(prefix => pathIsWithinPrefix(decodedPath, prefix)))) {
    return { allowed: false, reason: 'path_not_approved' }
  }

  url.hash = ''
  return { allowed: true, url }
}
