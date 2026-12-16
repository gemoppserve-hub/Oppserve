import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import './StaffConsole.css'
import './SourceLogos.css'
import SourceProfileEditor from './SourceProfileEditor.js'
import SourcePolicyEditor from './SourcePolicyEditor.js'
import EditorialDraftEditor from './EditorialDraftEditor.js'
import PromptPlayground from './PromptPlayground.js'
import TaxonomySuggestionsPanel from './TaxonomySuggestionsPanel.js'
import { fields, type FieldId } from '../domain/taxonomy.js'
import { sourceCategories, sourceCategoryLabels, type SourceCategory } from '../domain/source.js'
import { Glyph } from '../ui/Glyph.js'
import { BrandMark } from '../ui/BrandMark.js'
import { SourceLogo } from '../ui/SourceLogo.js'

type StaffRole = 'editor' | 'administrator'
type StaffSession = { staffPrincipalId: string; role: StaffRole; identityProvider: string }
type GoogleAuthConfiguration = { provider: 'google' | null; googleClientId: string | null }
type Candidate = {
  candidateId: string
  sourceId: string
  sourceName: string
  sourceCategory: SourceCategory
  sourcePageUrl: string
  itemUrl: string | null
  title: string
  summary: string | null
  excerpt: string
  parserKind: string
  publishedAt: string | null
  sourceTrustRating: number
  observedAt: string
  createdAt: string
  aiExtraction: {
    providerId: string
    modelId: string
    updatedAt: string
    result: {
      retrievedUrl: string | null
      retrievalStatus: string
      evidenceCheck: string
      dates: { eventDate: string; deadline: string }
      suggestion: Record<string, { state: string; values: Array<{ text: string; quote: string }> }>
      triage?: {
        disposition: 'auto_publish' | 'staff_review' | 'suppress'
        relevanceScore: number
        confidence: number
        reasonCode: string
        appliedOutcome: string
        appliedReason: string
      }
    }
  } | null
  aiProcessingState: 'queued' | 'processing' | 'ready_for_review' | 'failed' | null
  aiProcessingError: string | null
  possibleDuplicates: Array<{
    candidateId: string; sourceName: string; observedAt: string; matchReason: 'exact_title' | 'exact_item_url'
    existingOpportunity?: { opportunityId: string; title: string; editorialState: 'draft' | 'in_review' | 'published' }
  }>
  possibleOpportunityMatches: Array<{ opportunityId: string; title: string; organizer: string; editorialState: 'draft' | 'in_review' | 'published'; updatedAt: string }>
}
type StaffMember = {
  staffPrincipalId: string
  providerSubject: string
  verifiedEmail: string | null
  role: StaffRole
  active: boolean
  createdAt: string
}
type CandidateCursor = { trustRating: number; observedAt: string; candidateId: string }
type StaffSectionHeading = { title: string; description: string }
const staffSectionHeadings: Record<string, StaffSectionHeading> = {
  'staff-signin': { title: 'Staff workspace', description: 'Restricted tools for source review, publication, and administration.' },
  'staff-drafts': { title: 'Review & publish', description: 'Review each prepared opportunity once, then publish it when it is ready.' },
  'staff-sources': { title: 'Sources', description: 'Review source details and choose which sources to monitor.' },
  'staff-published': { title: 'Published opportunities', description: 'Review public records and correct details when needed.' },
  'staff-archived': { title: 'Archived opportunities', description: 'Reopen records that need another round of review.' },
  'staff-operations': { title: 'System health', description: 'See what needs attention first, then open the resource and service details you need.' },
  'staff-weekly-tasks': { title: 'Weekly AI tasks', description: 'Review scheduled research, progress, and retries.' },
  'staff-playground': { title: 'AI playground', description: 'Run prompt-led research, review prepared leads, and use pasted AI results when needed.' },
  'staff-access': { title: 'Staff access', description: 'Manage administrator and editor permissions.' },
  'staff-taxonomy': { title: 'Taxonomy suggestions', description: 'Review new classification terms before they become part of Oppserve.' },
}
type AiExtractionResult = {
  state: 'ready_for_review' | 'deferred' | 'failed'
  model: string
  reason?: string
  extraction?: { sourceId: string; sourcePageUrl: string; observedAt: string; evidenceCheck: string; claims: Record<string, { state: string; values: Array<{ text: string; quote: string }> }> }
}
type GeminiBatchExtraction = {
  state: 'ready_for_review' | 'deferred' | 'failed'
  provider?: string
  reason?: string
  results?: Array<{
    candidateId: string
    retrievedUrl: string | null
    retrievalStatus: string
    evidenceCheck: string
    dates: { eventDate: string; deadline: string }
    suggestion: Record<string, { state: string; values: Array<{ text: string; quote: string }> }>
  }>
}
type ReviewClaim = { state: string; values: Array<{ text: string; quote: string }> }

function claimFieldLabel(field: string): string {
  if (field === 'actionability') return 'Opportunity assessment'
  if (field === 'fields') return 'Research fields'
  if (field === 'interestTags') return 'Interest tags'
  if (field === 'eventScope') return 'Event reach'
  if (field === 'participationCosts') return 'Participation costs'
  return field.replace(/[A-Z]/g, letter => ` ${letter.toLowerCase()}`)
}

function claimValueLabel(field: string, value: string): string {
  if (field === 'actionability') return value === 'actionable_opportunity' ? 'Actionable opportunity' : 'Not an opportunity'
  if (field === 'fields') return fields.find(item => item.id === value)?.label ?? value
  return value
}

function renderExtractionClaims(claims: Record<string, ReviewClaim>) {
  return <div>{Object.entries(claims).map(([field, claim]) => <article key={field}>
    <b>{claimFieldLabel(field)} · {claim.state}</b>
    {claim.values.map((value, index) => <p key={`${field}-${index}`}>{claimValueLabel(field, value.text)}<q>{value.quote}</q></p>)}
  </article>)}</div>
}

declare global {
  interface Window {
    google?: {
      accounts: {
        id: {
          initialize(options: { client_id: string; callback: (response: { credential: string }) => void }): void
          renderButton(parent: HTMLElement, options: { theme: 'outline'; size: 'large'; text: 'signin_with'; shape: 'pill'; width: number }): void
          disableAutoSelect(): void
        }
      }
    }
  }
}

let googleStaffIdToken: string | null = null
let googleScriptLoad: Promise<void> | null = null

function loadGoogleIdentityServices(): Promise<void> {
  if (window.google?.accounts.id) return Promise.resolve()
  if (googleScriptLoad) return googleScriptLoad
  googleScriptLoad = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-oppserve-google-identity]')
    const script = existing ?? document.createElement('script')
    script.src = 'https://accounts.google.com/gsi/client'
    script.async = true
    script.dataset.oppserveGoogleIdentity = 'true'
    script.onload = () => window.google?.accounts.id ? resolve() : reject(new Error('google_identity_unavailable'))
    script.onerror = () => reject(new Error('google_identity_unavailable'))
    if (!existing) document.head.append(script)
  }).catch(error => {
    googleScriptLoad = null
    throw error
  })
  return googleScriptLoad!
}

function ExternalLinkIcon() {
  return <svg className="staff-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9"/><path d="M18 13v6H5V6h6"/></svg>
}

function CheckIcon() {
  return <svg className="staff-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4L19 7"/></svg>
}

function LockIcon() {
  return <svg className="staff-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="4.5" y="10" width="15" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3M12 14.5v2"/></svg>
}

function EditSectionsIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m14.5 5.5 4 4M4 20l4.2-.8L19 7.4a2.1 2.1 0 0 0-3-3L5.2 15.2 4 20Z"/><path d="M13 20h7"/></svg>
}

function AdminSectionsIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="m19.4 15 .1.1 1.1.9-1.5 2.6-1.4-.5a7.6 7.6 0 0 1-1.5.9l-.3 1.5h-3l-.3-1.5a7.6 7.6 0 0 1-1.5-.9l-1.4.5-1.5-2.6 1.1-.9a7.4 7.4 0 0 1 0-1.8l-1.1-.9 1.5-2.6 1.4.5a7.6 7.6 0 0 1 1.5-.9l.3-1.5h3l.3 1.5a7.6 7.6 0 0 1 1.5.9l1.4-.5 1.5 2.6-1.1.9a7.4 7.4 0 0 1-.1 1.7Z" transform="translate(-1 -1) scale(1.08)"/></svg>
}

function ChevronSectionIcon({ direction }: { direction: 'left' | 'right' }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={direction === 'left' ? 'm14.5 5-7 7 7 7' : 'm9.5 5 7 7-7 7'} /></svg>
}

function GoogleSignInButton({ clientId, onCredential }: { clientId: string; onCredential: (token: string) => void }) {
  const container = useRef<HTMLDivElement>(null)
  const [loadError, setLoadError] = useState(false)
  useEffect(() => {
    let active = true
    void loadGoogleIdentityServices().then(() => {
      if (!active || !container.current || !window.google) return
      window.google.accounts.id.initialize({
        client_id: clientId,
        callback: response => { if (response.credential) onCredential(response.credential) },
      })
      window.google.accounts.id.renderButton(container.current, {
        theme: 'outline', size: 'large', text: 'signin_with', shape: 'pill', width: 320,
      })
    }).catch(() => { if (active) setLoadError(true) })
    return () => { active = false }
  }, [clientId, onCredential])
  return <div className="staff-google-signin">
    <div ref={container} />
    {loadError && <p className="staff-google-signin-error" role="alert">Google sign-in could not load. Check your connection and try again.</p>}
  </div>
}

function extractionOutcomeCopy(result: AiExtractionResult): string {
  if (result.state === 'deferred') {
    switch (result.reason) {
      case 'administrator_paused': return 'AI suggestions are paused by an administrator. The candidate is still available for manual review.'
      case 'database_unavailable':
      case 'database_error': return 'Usage limits could not be checked, so the AI review was deferred. Try again later.'
      default: return 'The AI review was deferred. The candidate is still available for manual review.'
    }
  }

  switch (result.reason) {
    case 'provider_error': return 'The model could not complete this suggestion. The candidate is still available for manual review.'
    case 'invalid_provider_usage':
    case 'invalid_model_output': return 'The model response did not fit the review format. No fields were accepted.'
    default: return 'The suggestion could not be used. The candidate is still available for manual review.'
  }
}

function aiDateReviewLabel(
  status: string,
  claim: { state: string; values: Array<{ text: string; quote: string }> },
  kind: 'eventDate' | 'deadline',
): string {
  if (status !== 'iso_date' || claim.state !== 'supported' || claim.values.length !== 1) return status.replaceAll('_', ' ')
  const value = claim.values[0].text
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(`${value}T00:00:00.000Z`))) return 'needs review'
  const today = new Date().toISOString().slice(0, 10)
  if (value >= today) return 'verified date'
  return kind === 'deadline' ? 'deadline passed · verify no extension' : 'event date passed'
}

type DraftSuggestions = { model: string; extraction: NonNullable<AiExtractionResult['extraction']> }
type EditorialDraft = {
  opportunityId: string
  title: string
  organizer: string
  summary: string
  sourceId: string
  sourceName: string
  sourceUrl: string
  createdAt: string
}
type DraftPublishError = { opportunityId: string; message: string }
type PublishedOpportunity = {
  opportunityId: string
  title: string
  organizer: string
  summary: string
  publishedAt: string
  updatedAt: string
  adminVerified: boolean
  adminVerifiedAt: string | null
}
type ArchivedOpportunity = Omit<PublishedOpportunity, 'publishedAt'> & { publishedAt: string | null }
type SourceTrustState = 'suggested' | 'pending' | 'trusted' | 'paused' | 'rejected'
type SourceRecord = {
  sourceId: string
  name: string
  homepageUrl: string | null
  logoUrl: string | null
  sourceCategory: SourceCategory
  sourceSpecialties: FieldId[]
  sourceProfileVersion: number
  trustRating: number
  trustState: SourceTrustState
  sourceEnabled: boolean
  addedBy: string
  createdAt: string
  lastCheckedAt: string | null
  collectionConfigured: boolean
  policyEnabled: boolean
  collectionEnabled: boolean
  latestRunState: string | null
  latestFailureCode: string | null
  latestRunAt: string | null
}
type ResourceUse = { used: number; reserved: number; total: number; budget: number; percent: number; mode: string; projectedTotal: number; projectedPercent: number; projectedMode: string }
type AiProviderStatus = {
  configured: boolean
  requestsToday: number
  reportedTokensToday: number | null
  rateLimitResponsesToday: number
  lastRateLimit: null | { at: string; statusCode: number | null; quotaMetric: string | null; quotaId: string | null; retryAfterSeconds: number | null }
  limitState: 'provider_reported_rate_limit' | 'provider_reported_unavailable' | 'no_provider_limit_response_recorded'
  lastObserved: null | { outcome: string; statusCode: number | null; providerStatus: string | null; quotaMetric: string | null; quotaId: string | null; retryAfterSeconds: number | null; model: string; at: string; inputTokens: number | null; outputTokens: number | null; totalTokens: number | null }
}
type ProviderConnectivityResult = {
  provider: 'gemini' | 'openrouter' | 'groq'
  state: 'not_configured' | 'connection_failure' | 'authentication_failure' | 'quota_or_rate_limit' | 'model_or_request_failure' | 'invalid_response' | 'success'
  configuration: 'ready' | 'missing_key' | 'missing_model' | 'invalid_model'
  requestedModel: string | null
  httpStatus: number | null
  checkedAt: string
}
type OperationsData = {
  asOf: string
  windowStartUtc: string
  sourceCollectionConfiguredEnabled: boolean
  sourceCollectionEnabled: boolean
  telegramLinkingConfiguredEnabled: boolean
  telegramLinkingEnabled: boolean
  telegramDeliveryConfiguredEnabled: boolean
  telegramDeliveryEnabled: boolean
  aiExtractionConfiguredEnabled: boolean
  aiExtractionEnabled: boolean
  openRouterFallbackConfigured: boolean
  telegramDelivery: {
    queue: { pendingEvents: number; queuedDigests: number; retryDigests: number; uncertainDigests: number; blockedDigests: number; sentToday: number }
    budget: ResourceUse
    budgetWindowInitialized: boolean
  }
  telegramLinkSetup: {
    budget: ResourceUse
    activeChallenges: number
    activeChallengeCap: number
    budgetWindowInitialized: boolean
    resetsAt: string
  }
  catalogue: {
    trackedSources: number
    trustedEnabledSources: number
    overdueSources: number
    pendingCandidates: number
    publishedOpportunities: number
    unpublishedOpportunities: number
  }
  activity: { since: string; total: number; published: number; archived: number; reopenedForReview: number; draftsSaved: number; candidateReviews: number; sourceChanges: number; manualSourceChecks: number; staffChanges: number; controlChanges: number }
  sharedInterestMarks: ResourceUse
  sharedInterestMarkWindowInitialized: boolean
  aiProviders: {
    gemini: AiProviderStatus
    openrouter: AiProviderStatus & { account: { state: string; usageUsd?: number | null; limitUsd?: number | null; remainingUsd?: number | null; resetsAt?: string | null; freeTierKey?: boolean | null; httpStatus?: number; reason?: string } }
    cloudflareWorkersAi: AiProviderStatus
  }
  sourceRunsToday: { total: number; succeeded: number; blocked: number; failed: number; running: number }
  sources: Array<{
    sourceId: string
    name: string
    trustState: string
    sourceEnabled: boolean
    collectionEnabled: boolean
    cadenceMinutes: number | null
    lastCheckedAt: string | null
    latestRunState: string | null
    latestFailureCode: string | null
    latestRunAt: string | null
  }>
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers)
  if (init?.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  if (googleStaffIdToken) headers.set('Authorization', `Bearer ${googleStaffIdToken}`)
  const response = await fetch(path, {
    ...init,
    headers,
    cache: 'no-store',
  })
  if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    throw Object.assign(new Error('bad_response'), { status: response.status, code: 'bad_response' })
  }
  const body = await response.json() as Record<string, unknown>
  if (!response.ok) {
    const code = typeof body.error === 'string' ? body.error : 'request_failed'
    throw Object.assign(new Error(code), { status: response.status, code, details: body })
  }
  return body as T
}

function SourceLogoControl({ sourceId, sourceName, logoUrl, onSaved }: { sourceId: string; sourceName: string; logoUrl: string | null; onSaved: () => void }) {
  const [open, setOpen] = useState(false)
  const [url, setUrl] = useState(logoUrl?.startsWith('/api/source-logos/') ? '' : logoUrl ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function upload(file: File) {
    setBusy(true)
    setError('')
    try {
      const headers = new Headers()
      if (googleStaffIdToken) headers.set('Authorization', `Bearer ${googleStaffIdToken}`)
      const response = await fetch(`/api/editorial/sources/${sourceId}/logo`, { method: 'POST', headers, body: (() => { const data = new FormData(); data.set('file', file); return data })(), cache: 'no-store' })
      const body = await response.json() as { error?: string }
      if (!response.ok) throw new Error(body.error ?? 'request_failed')
      setOpen(false)
      onSaved()
    } catch (cause) {
      setError(cause instanceof Error && cause.message === 'unsupported_logo_type' ? 'Use a PNG, JPEG, or WebP logo.' : cause instanceof Error && cause.message === 'logo_too_large' ? 'Choose an image that is 64 KB or smaller.' : 'The logo could not be saved. Try again.')
    } finally { setBusy(false) }
  }

  async function saveUrl(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      await api(`/api/editorial/sources/${sourceId}/logo`, { method: 'PUT', body: JSON.stringify({ logoUrl: url.trim() }) })
      setOpen(false)
      onSaved()
    } catch { setError('Enter a direct HTTPS link to the logo from the source’s official site.') }
    finally { setBusy(false) }
  }

  async function remove() {
    setBusy(true)
    setError('')
    try {
      await api(`/api/editorial/sources/${sourceId}/logo`, { method: 'DELETE' })
      setOpen(false)
      onSaved()
    } catch { setError('The logo could not be removed. Try again.') }
    finally { setBusy(false) }
  }

  return <div className="staff-source-logo-control">
    <button className={`staff-source-logo-slot ${logoUrl ? 'has-logo' : ''}`} type="button" aria-label={`${logoUrl ? 'Change' : 'Add'} logo for ${sourceName}`} aria-expanded={open} onClick={() => { setError(''); setOpen(value => !value) }}>
      {logoUrl ? <SourceLogo src={logoUrl} alt={`${sourceName} logo`} loading="lazy" referrerPolicy="no-referrer" onError={event => { event.currentTarget.hidden = true; event.currentTarget.closest('.staff-source-logo-slot')?.classList.add('is-broken') }} /> : <><span aria-hidden="true">＋</span><small>Add logo</small></>}
    </button>
    {open && <div className="staff-source-logo-editor">
      <form onSubmit={saveUrl}>
        <label>Logo image link<input type="url" inputMode="url" placeholder="https://…" value={url} onChange={event => setUrl(event.target.value)} /></label>
        <button type="submit" disabled={busy || !url.trim()}>{busy ? 'Saving…' : 'Save link'}</button>
      </form>
      <label className="staff-source-logo-upload">Upload image<input type="file" accept="image/png,image/jpeg,image/webp" disabled={busy} onChange={event => { const file = event.currentTarget.files?.[0]; if (file) void upload(file); event.currentTarget.value = '' }} /></label>
      {logoUrl && <button type="button" className="staff-source-logo-remove" onClick={() => void remove()} disabled={busy}>Remove logo</button>}
      <small>PNG, JPEG, or WebP · up to 64 KB</small>
      {error && <span role="alert">{error}</span>}
    </div>}
  </div>
}

function describeError(error: unknown): string {
  const status = typeof error === 'object' && error !== null && 'status' in error ? Number(error.status) : 0
  if (status === 401) return 'Sign in with an approved Google account to continue.'
  if (status === 503) return 'Google staff identity and the catalogue database must be configured before the staff workspace can open.'
  if (status === 403) return 'Your account does not have the staff permission needed for this view.'
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'bad_response') return 'The staff API is not available in this frontend-only preview. Connect the Worker and staff database before using staff actions.'
  if (error instanceof Error && error.message === 'source_already_exists') return 'That official homepage is already in the source registry.'
  if (error instanceof Error && error.message === 'invalid_homepage_url') return 'Use an official HTTPS homepage with a public domain and no custom port.'
  if (error instanceof Error && error.message === 'no_permitted_source_page') return 'No feed or sitemap could be monitored for this source. It remains off until a permitted source page is available.'
  if (error instanceof Error && error.message === 'robots_unavailable') return 'The source’s robots.txt could not be checked, so monitoring remains off. Try again later.'
  if (error instanceof Error && error.message === 'robots_disallowed') return 'The source’s published crawl rules disallow monitoring, so it remains off.'
  if (error instanceof Error && error.message === 'redirect_rejected') return 'The source redirected to another website. Update its official homepage before monitoring it.'
  if (error instanceof Error && error.message === 'homepage_unavailable') return 'The source homepage could not be reached. Monitoring remains off.'
  if (error instanceof Error && error.message === 'response_too_large') return 'The source page is too large to check safely. Monitoring remains off.'
  if (error instanceof Error && error.message === 'source_setup_invalid') return 'The source details could not be checked safely. Monitoring remains off.'
  if (error instanceof Error && error.message === 'source_setup_failed') return 'The source could not be added to monitoring. No collection was enabled.'
  if (error instanceof Error && error.message === 'source_not_reviewable') return 'The source could not be changed. Refresh the registry and try again.'
  if (error instanceof Error && error.message === 'candidate_not_promotable') return 'This source lead is no longer available. Refresh Drafts.'
  if (error instanceof Error && error.message === 'candidate_not_reviewable_or_unauthorized') return 'This source lead is no longer available. Refresh Drafts.'
  if (error instanceof Error && error.message === 'last_active_administrator_required') return 'Keep at least one active administrator. Add another administrator before changing this role.'
  return 'The request could not be completed. Please try again later.'
}

function when(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}

function cursorParam(cursor: CandidateCursor): string {
  return btoa(JSON.stringify(cursor)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

type WeeklyTask = { taskId: string; day: string; date?: string; taskOrder?: number; taskType: string; status: string; runId: string | null; leadTitle: string | null; lastError: string | null; attempts: number; stage?: string; manualRequired?: boolean; scope?: string; prompt?: string | null; result?: string | null; citations?: unknown[]; nextRetryDate?: string | null }
const weeklyDays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const weeklyTaskLabels: Record<string, string> = {
  discover: 'Find new opportunities', verify: 'Verify current details', refine: 'Fill important gaps',
  classify: 'Review classification', update: 'Recheck older details and duplicates', publish: 'Review eligible cards for publication',
}
const weeklyTaskStatuses: Record<string, string> = {
  queued: 'Queued', running: 'In progress', complete: 'Complete', completed: 'Complete',
  waiting_quota: 'Waiting for quota', manual_required: 'Needs a manual step', failed: 'Failed',
}
const defaultWeeklyCore: Record<string, string> = {
  Sunday: 'discover', Monday: 'refine', Tuesday: 'verify', Wednesday: 'update',
  Thursday: 'discover', Friday: 'refine', Saturday: 'publish',
}
function WeeklyTaskMonitor({ apiCall, onOpenPlayground }: { apiCall: typeof api; onOpenPlayground: (task: WeeklyTask) => void }) {
  const [tasks, setTasks] = useState<WeeklyTask[]>([])
  const [schedule, setSchedule] = useState<Record<string, string>>({})
  const [secondarySchedule, setSecondarySchedule] = useState<Record<string, string>>({})
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  type WeeklyTaskResponse = { schedule: Array<{ weekday: number; taskType: string; secondaryTaskType: string | null }>; tasks: Array<Omit<WeeklyTask, 'day'> & { day: number }> }
  const loadData = useCallback(() => apiCall<WeeklyTaskResponse>('/api/admin/research-workflow/schedule'), [apiCall])
  const applyLoadResult = useCallback((result: WeeklyTaskResponse) => {
    setSchedule(Object.fromEntries((result.schedule ?? []).map(item => [weeklyDays[item.weekday], item.taskType])))
    setSecondarySchedule(Object.fromEntries((result.schedule ?? []).flatMap(item => item.secondaryTaskType ? [[weeklyDays[item.weekday], item.secondaryTaskType]] : [])))
    setTasks((result.tasks ?? []).map(item => ({ ...item, day: weeklyDays[item.day] ?? String(item.day) })))
  }, [])
  const load = useCallback(async () => {
    try { applyLoadResult(await loadData()); setError('') }
    catch (reason) {
      setError(reason instanceof Error && /404|not found/i.test(reason.message)
        ? 'Weekly task controls will appear when the scheduler API is available.'
        : 'Weekly task status is temporarily unavailable.')
    } finally { setLoading(false) }
  }, [applyLoadResult, loadData])
  useEffect(() => {
    let active = true
    void loadData().then(result => {
      if (active) { applyLoadResult(result); setError('') }
    }).catch(reason => {
      if (active) setError(reason instanceof Error && /404|not found/i.test(reason.message)
        ? 'Weekly task controls will appear when the scheduler API is available.'
        : 'Weekly task status is temporarily unavailable.')
    }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [applyLoadResult, loadData])
  const updateDay = async (day: string, taskType: string, secondaryTaskType = secondarySchedule[day] ?? 'classify') => {
    const next = { ...schedule, [day]: taskType }
    const nextSecondary = { ...secondarySchedule, [day]: secondaryTaskType }
    setSchedule(next); setSecondarySchedule(nextSecondary); setSaving(true)
    try {
      const schedulePayload = weeklyDays.map((weekday, index) => ({ weekday: index, taskType: next[weekday] ?? 'verify', secondaryTaskType: nextSecondary[weekday] || null }))
      await apiCall('/api/admin/research-workflow/schedule', { method: 'PATCH', body: JSON.stringify({ schedule: schedulePayload }) })
      setError('')
    } catch { setError('The schedule could not be saved. Refresh to restore the saved schedule.') }
    finally { setSaving(false) }
  }
  return <section id="staff-weekly-tasks" className="staff-section staff-admin-section" aria-labelledby="weekly-tasks-title">
    <div className="staff-section-head"><div><div className="staff-eyebrow">AUTOMATED RESEARCH</div><h2 id="weekly-tasks-title" tabIndex={-1}>Weekly tasks</h2></div></div>
    <p className="staff-section-intro">Set a core task and an optional follow-up for each day. If a search task reaches a free-provider limit, the scheduler can continue with the follow-up while the core task waits for its next-day retry.</p>
    {error && <div className="staff-inline-error" role="status">{error}</div>}
    <div className="weekly-task-schedule">
      <div className="weekly-task-schedule-head"><div><div className="staff-eyebrow">EDITABLE CALENDAR</div><h3>Daily focus</h3><p>Choose the main task for each day and an optional task to use if capacity remains.</p></div><div className="weekly-task-schedule-tools"><span className={`weekly-task-save-state${saving ? ' is-saving' : ''}`} role="status"><i aria-hidden="true" />{saving ? 'Saving changes…' : 'Schedule saves automatically'}</span><button className="staff-refresh" type="button" onClick={() => { setLoading(true); void load() }} disabled={loading}><span aria-hidden="true">↻</span>{loading ? 'Refreshing…' : 'Refresh'}</button></div></div>
      <div className="weekly-task-days">{weeklyDays.map((day, index) => {
        const coreTask = schedule[day] ?? defaultWeeklyCore[day]
        const followUp = secondarySchedule[day] ?? ''
        return <details className="weekly-task-day" key={day}>
          <summary className="weekly-task-day-head"><span className="weekly-task-day-number">{String(index + 1).padStart(2, '0')}</span><span className="weekly-task-day-overview"><strong>{day}</strong><small>{weeklyTaskLabels[coreTask] ?? coreTask}<i aria-hidden="true">·</i>{followUp ? weeklyTaskLabels[followUp] ?? followUp : 'No follow-up'}</small></span></summary>
          <div className="weekly-task-day-fields">
            <label><span>Core task</span><select value={coreTask} onChange={event => void updateDay(day, event.target.value)} disabled={saving}><option value="discover">Find new opportunities</option><option value="verify">Verify current details</option><option value="refine">Fill important gaps</option><option value="classify">Review classification</option><option value="update">Recheck older details and duplicates</option><option value="publish">Review eligible cards for publication</option></select></label>
            <label><span>Optional follow-up</span><select value={followUp} onChange={event => void updateDay(day, coreTask, event.target.value)} disabled={saving}><option value="">No follow-up</option><option value="discover">Find new opportunities</option><option value="verify">Verify current details</option><option value="refine">Fill important gaps</option><option value="classify">Review classification</option><option value="update">Recheck older details and duplicates</option><option value="publish">Review eligible cards for publication</option></select></label>
          </div>
        </details>
      })}</div>
    </div>
    <div className="weekly-task-history-head"><div><div className="staff-eyebrow">RECENT ACTIVITY</div><h3>Task history</h3></div>{!loading && <span>{tasks.length} {tasks.length === 1 ? 'task' : 'tasks'}</span>}</div>
    {loading ? <div className="staff-empty"><b>Loading task history</b><p>Fetching recent scheduled work.</p></div> : tasks.length ? <div className="weekly-task-list">{tasks.map(task => {
      const status = weeklyTaskStatuses[task.status] ?? task.status.replaceAll('_', ' ')
      const statusClass = task.status.replace(/[^a-z0-9_-]/gi, '')
      const taskDate = task.date && /^\d{4}-\d{2}-\d{2}$/.test(task.date)
        ? new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${task.date}T00:00:00Z`))
        : task.date
      return <article key={task.taskId} className="weekly-task-row">
        <div className="weekly-task-row-content"><div className="weekly-task-row-heading"><strong>{task.day}{taskDate ? ` · ${taskDate}` : ''}</strong><span className={`weekly-task-status is-${statusClass}`}>{status}</span></div>
          <p>{task.leadTitle || weeklyTaskLabels[task.taskType] || 'Daily workflow task'}</p>
          <div className="weekly-task-row-meta"><span>{task.taskOrder === 1 ? 'Optional follow-up' : 'Core task'}</span><span>{task.attempts ? `${task.attempts} ${task.attempts === 1 ? 'retry' : 'retries'}` : 'No retries'}</span>{task.nextRetryDate && <span>Next retry {task.nextRetryDate}</span>}{task.leadTitle && <span>{weeklyTaskLabels[task.taskType] ?? task.taskType}</span>}</div>
          {task.lastError && <small className="weekly-task-error">{task.lastError}</small>}
        </div><button type="button" className="weekly-task-open" onClick={() => onOpenPlayground(task)}>{task.status === 'manual_required' ? 'Review saved task' : 'Open in AI playground'}<span aria-hidden="true">→</span></button>
      </article>
    })}</div> : !error && <div className="staff-empty"><span aria-hidden="true">✓</span><b>No scheduled tasks yet</b><p>Completed and pending work will appear here.</p></div>}
  </section>
}

export default function StaffConsole() {
  const [session, setSession] = useState<StaffSession | null>(null)
  const [authConfig, setAuthConfig] = useState<GoogleAuthConfiguration | null>(null)
  const [, setAuthRevision] = useState(0)
  const [activeSection, setActiveSection] = useState(() => {
    const requested = window.location.hash.slice(1)
    return ['staff-drafts', 'staff-sources', 'staff-published', 'staff-archived', 'staff-operations', 'staff-playground', 'staff-weekly-tasks', 'staff-access', 'staff-taxonomy'].includes(requested)
      ? requested
      : 'staff-drafts'
  })
  const [openOrganizer, setOpenOrganizer] = useState<'edit' | 'admin' | null>(() =>
    ['staff-operations', 'staff-playground', 'staff-access', 'staff-taxonomy'].includes(activeSection) ? 'admin' : 'edit')
  const navTabsRef = useRef<HTMLDivElement>(null)
  const [navScrollState, setNavScrollState] = useState({ canScrollLeft: false, canScrollRight: false })
  const focusSectionHeading = useRef(false)
  const role = session?.role
  const [candidates, setCandidates] = useState<Candidate[]>([])
  const [drafts, setDrafts] = useState<EditorialDraft[]>([])
  const [published, setPublished] = useState<PublishedOpportunity[]>([])
  const [publishedSearch, setPublishedSearch] = useState('')
  const [publishedError, setPublishedError] = useState('')
  const [archived, setArchived] = useState<ArchivedOpportunity[]>([])
  const [archivedError, setArchivedError] = useState('')
  const [activeDraftId, setActiveDraftId] = useState('')
  const [activePublishedId, setActivePublishedId] = useState('')
  const [draftSuggestions, setDraftSuggestions] = useState<DraftSuggestions | null>(null)
  const [draftsError, setDraftsError] = useState('')
  const [draftPublishError, setDraftPublishError] = useState<DraftPublishError | null>(null)
  const [sources, setSources] = useState<SourceRecord[]>([])
  const [sourceError, setSourceError] = useState('')
  const [trustedSourcesOpen, setTrustedSourcesOpen] = useState(false)
  const [nextCursor, setNextCursor] = useState<CandidateCursor | null>(null)
  const [olderCandidateCount, setOlderCandidateCount] = useState(0)
  const [showOlderCandidates, setShowOlderCandidates] = useState(false)
  const [staff, setStaff] = useState<StaffMember[]>([])
  const [operations, setOperations] = useState<OperationsData | null>(null)
  const [operationsError, setOperationsError] = useState('')
  const [staffAdminError, setStaffAdminError] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [errorHeading, setErrorHeading] = useState('Could not load the staff workspace')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState('')
  const [connectivityResults, setConnectivityResults] = useState<Partial<Record<'gemini' | 'openrouter' | 'groq', ProviderConnectivityResult>>>({})
  const [connectivityError, setConnectivityError] = useState('')
  const [newProviderSubject, setNewProviderSubject] = useState('')
  const [newRole, setNewRole] = useState<StaffRole>('editor')
  const [duplicateTargets, setDuplicateTargets] = useState<Record<string, string>>({})
  const [extractionModels, setExtractionModels] = useState<Record<string, string>>({})
  const [extractionResults, setExtractionResults] = useState<Record<string, AiExtractionResult>>({})
  const [extractionErrors, setExtractionErrors] = useState<Record<string, string>>({})
  const [selectedGeminiCandidates, setSelectedGeminiCandidates] = useState<string[]>([])
  const [geminiBatch, setGeminiBatch] = useState<GeminiBatchExtraction | null>(null)
  const [geminiBatchError, setGeminiBatchError] = useState('')
  const [roleEdits, setRoleEdits] = useState<Record<string, StaffRole>>({})
  const [sourceName, setSourceName] = useState('')
  const [sourceHomepage, setSourceHomepage] = useState('')
  const [sourceSuggestionHint, setSourceSuggestionHint] = useState('')
  const [sourceCategory, setSourceCategory] = useState<SourceCategory>('other')
  const [sourceSpecialties, setSourceSpecialties] = useState<FieldId[]>([])
  const [manualSourceId, setManualSourceId] = useState('')
  const [manualTitle, setManualTitle] = useState('')
  const [manualPageUrl, setManualPageUrl] = useState('')
  const [manualExcerpt, setManualExcerpt] = useState('')
  const [manualDraftError, setManualDraftError] = useState('')

  const refreshCandidateQueue = useCallback(async () => {
    const queue = await api<{ items: Candidate[]; nextCursor: CandidateCursor | null; olderCount: number }>(`/api/editorial/candidates?limit=25${showOlderCandidates ? '&include_older=1' : ''}`)
    if (!Array.isArray(queue.items)) throw new Error('invalid_candidate_queue')
    setCandidates(queue.items)
    setNextCursor(queue.nextCursor ?? null)
    setOlderCandidateCount(queue.olderCount ?? 0)
  }, [showOlderCandidates])

  const load = useCallback(async (showLoading = true) => {
    if (showLoading) setLoading(true)
    try {
      const identity = await api<StaffSession>('/api/editorial/session')
      if (!identity.staffPrincipalId || (identity.role !== 'editor' && identity.role !== 'administrator')) throw new Error('invalid_staff_session')
      setError('')
      setErrorHeading('Could not load the staff workspace')
      setSession(identity)
      let legacyWorkflowError = ''
      try {
        const migrated = await api<{ failed: Array<{ title: string; reason: string }> }>('/api/admin/research-workflow/review-items/draft-pending', { method: 'POST', body: '{}' })
        if (migrated.failed.length) {
          const reasonLabel = (reason: string) => reason === 'invalid_record' ? 'A saved field or evidence link needs attention.'
            : reason === 'source_requires_admin_review' ? 'The source needs administrator review.'
              : reason === 'source_not_trusted' ? 'The source cannot be attached yet.'
                : reason === 'database_error' ? 'The draft could not be saved because of a storage error.'
                  : `The draft could not be saved (${reason.replaceAll('_', ' ')}).`
          const details = migrated.failed.map(item => `${item.title}: ${reasonLabel(item.reason)}`).join(' ')
          legacyWorkflowError = `${migrated.failed.length} earlier research lead${migrated.failed.length === 1 ? '' : 's'} could not yet be moved to Drafts. ${details}`
        }
      } catch { legacyWorkflowError = 'Earlier research leads could not be moved to Drafts. Refresh to retry.' }
      await refreshCandidateQueue()
      try {
        const draftQueue = await api<{ items: EditorialDraft[] }>('/api/editorial/drafts')
        if (!Array.isArray(draftQueue.items)) throw new Error('invalid_editorial_drafts')
        setDrafts(draftQueue.items)
        setDraftsError(legacyWorkflowError)
      } catch (reason) {
        setDrafts([])
        setDraftsError(describeError(reason))
      }
      try {
        const publishedQueue = await api<{ items: PublishedOpportunity[] }>('/api/editorial/published')
        if (!Array.isArray(publishedQueue.items)) throw new Error('invalid_published_catalogue')
        setPublished(publishedQueue.items)
        setPublishedError('')
      } catch (reason) {
        setPublished([])
        setPublishedError(describeError(reason))
      }
      try {
        const archiveQueue = await api<{ items: ArchivedOpportunity[] }>('/api/editorial/archived')
        if (!Array.isArray(archiveQueue.items)) throw new Error('invalid_archived_catalogue')
        setArchived(archiveQueue.items)
        setArchivedError('')
      } catch (reason) {
        setArchived([])
        setArchivedError(describeError(reason))
      }
      try {
        const sourceQueue = await api<{ items: SourceRecord[] }>('/api/editorial/sources')
        if (!Array.isArray(sourceQueue.items)) throw new Error('invalid_source_registry')
        setSources(sourceQueue.items)
        const availableSource = sourceQueue.items.find(source => source.trustState === 'trusted' && source.sourceEnabled)
        setManualSourceId(current => sourceQueue.items.some(source => source.sourceId === current && source.trustState === 'trusted' && source.sourceEnabled)
          ? current
          : availableSource?.sourceId ?? '')
        setSourceError('')
      } catch (reason) {
        setSources([])
        setSourceError(describeError(reason))
      }
      if (identity.role === 'administrator') {
        const [rosterResult, operationsResult] = await Promise.allSettled([
          api<{ staff: StaffMember[] }>('/api/admin/staff'),
          api<OperationsData>('/api/admin/operations'),
        ])
        if (rosterResult.status === 'fulfilled' && Array.isArray(rosterResult.value.staff)) {
          setStaff(rosterResult.value.staff)
          setStaffAdminError('')
        } else {
          setStaff([])
          setStaffAdminError(describeError(rosterResult.status === 'rejected' ? rosterResult.reason : new Error('invalid_staff_roster')))
        }
        if (operationsResult.status === 'fulfilled' && operationsResult.value.catalogue && Array.isArray(operationsResult.value.sources)) {
          setOperations(operationsResult.value)
          setOperationsError('')
        } else {
          setOperations(null)
          setOperationsError(describeError(operationsResult.status === 'rejected' ? operationsResult.reason : new Error('invalid_operations_data')))
        }
      } else {
        setStaff([])
        setOperations(null)
      }
    } catch (reason) {
      setSession(null)
      setSources([])
      const failure = reason as { code?: string }
      if (failure.code === 'staff_access_not_provisioned') {
        setError('This Google account does not have staff access. Ask an Oppserve administrator to add it.')
      } else {
        setError(describeError(reason))
      }
    } finally {
      setLoading(false)
    }
  }, [refreshCandidateQueue])

  useEffect(() => {
    void api<GoogleAuthConfiguration>('/api/auth/config').then(setAuthConfig).catch(() => setAuthConfig({ provider: null, googleClientId: null }))
  }, [])

  // eslint-disable-next-line react/set-state-in-effect -- start initial async staff/session loading; the callback updates state after network requests.
  useEffect(() => { void load(false) }, [load])

  const onGoogleCredential = useCallback((token: string) => {
    googleStaffIdToken = token
    setAuthRevision(revision => revision + 1)
    void load()
  }, [load])

  function signOut() {
    googleStaffIdToken = null
    window.google?.accounts.id.disableAutoSelect()
    setSession(null)
    setError('')
    setAuthRevision(revision => revision + 1)
  }

  async function review(candidate: Candidate, decision: 'dismissed' | 'duplicate') {
    const duplicateOf = duplicateTargets[candidate.candidateId]?.trim()
    if (decision === 'duplicate' && !duplicateOf) {
      setNotice(`Enter the candidate ID this item duplicates before continuing.`)
      return
    }
    setBusy(candidate.candidateId)
    setError('')
    setNotice('')
    try {
      await api(`/api/editorial/candidates/${candidate.candidateId}/review`, {
        method: 'POST',
        body: JSON.stringify(decision === 'duplicate' ? { decision, duplicateOf } : { decision }),
      })
    } catch (reason) {
      setErrorHeading(decision === 'dismissed' ? 'Could not dismiss this candidate' : 'Could not mark this candidate as a duplicate')
      setError(describeError(reason))
      setBusy('')
      return
    }
    setNotice(decision === 'dismissed' ? 'Candidate dismissed and recorded.' : 'Duplicate recorded.')
    setCandidates(current => current.filter(item => item.candidateId !== candidate.candidateId))
    try {
      await refreshCandidateQueue()
    } catch {
      setErrorHeading('Review saved; candidate list did not refresh')
      setError('The review action was recorded. Refresh the staff workspace to update the candidate list.')
    } finally {
      setBusy('')
    }
  }

  async function promoteCandidate(candidate: Candidate) {
    setBusy(candidate.candidateId)
    setError('')
    setNotice('')
    try {
      const promoted = await api<{ opportunityId: string }>(`/api/editorial/candidates/${candidate.candidateId}/promote`, { method: 'POST' })
      const selectedModel = extractionModels[candidate.candidateId]
      const resultKey = `${candidate.candidateId}:${selectedModel ?? ''}`
      const extraction = extractionResults[resultKey]
      setDraftSuggestions(extraction?.state === 'ready_for_review' && extraction.extraction ? { model: extraction.model, extraction: extraction.extraction } : null)
      setActiveDraftId(promoted.opportunityId)
      setNotice('Internal draft created. It is not public and still needs field, date, eligibility, cost, funding, and evidence review.')
      await load()
    } catch (reason) { setError(describeError(reason)) }
    finally { setBusy('') }
  }

  async function archiveOpportunity(opportunity: PublishedOpportunity) {
    const confirmed = window.confirm(`Archive “${opportunity.title}” from the public catalogue? Its record and evidence will be retained in the editorial database, but it will disappear from public browsing and future alert checks.`)
    if (!confirmed) return
    setBusy(`archive:${opportunity.opportunityId}`)
    setError('')
    setNotice('')
    try {
      await api(`/api/editorial/published/${opportunity.opportunityId}/archive`, {
        method: 'POST',
        body: JSON.stringify({ expectedUpdatedAt: opportunity.updatedAt }),
      })
      setNotice('Opportunity archived from the public catalogue. The record and evidence remain in the editorial database.')
      await load()
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : ''
      setError(code === 'stale_draft' ? 'This opportunity changed after the list loaded. Refresh the staff workspace before archiving.' : describeError(reason))
    } finally {
      setBusy('')
    }
  }

  async function setOpportunityVerification(opportunity: PublishedOpportunity, verified: boolean) {
    const explanation = verified
      ? `Mark “${opportunity.title}” as admin verified? This marks it as checked by an Oppserve administrator against the linked source. It is not an endorsement of the opportunity.`
      : `Remove the admin-verified mark from “${opportunity.title}”?`
    if (!window.confirm(explanation)) return
    setBusy(`verification:${opportunity.opportunityId}`)
    setError('')
    setNotice('')
    try {
      await api(`/api/admin/opportunities/${opportunity.opportunityId}/verification`, {
        method: 'PUT', body: JSON.stringify({ verified }),
      })
      setNotice(verified ? 'Admin verification added to the public listing.' : 'Admin verification removed from the public listing.')
      await load()
    } catch (reason) { setError(describeError(reason)) }
    finally { setBusy('') }
  }

  async function reopenOpportunity(opportunity: ArchivedOpportunity) {
    const confirmed = window.confirm(`Reopen “${opportunity.title}” for editorial review? It will remain private. Previous evidence approvals will be reset, and publication will require the usual source and evidence checks again.`)
    if (!confirmed) return
    setBusy(`reopen:${opportunity.opportunityId}`)
    setError('')
    setNotice('')
    try {
      await api(`/api/editorial/archived/${opportunity.opportunityId}/reopen`, {
        method: 'POST',
        body: JSON.stringify({ expectedUpdatedAt: opportunity.updatedAt }),
      })
      setNotice('Opportunity reopened as a private draft. Review its details and evidence before publishing again.')
      await load()
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : ''
      setError(code === 'stale_draft' ? 'This archived record changed after the list loaded. Refresh the staff workspace before reopening it.' : describeError(reason))
    } finally {
      setBusy('')
    }
  }

  async function loadMore() {
    if (!nextCursor) return
    setBusy('load-more')
    setError('')
    try {
      const page = await api<{ items: Candidate[]; nextCursor: CandidateCursor | null; olderCount: number }>(
        `/api/editorial/candidates?limit=25${showOlderCandidates ? '&include_older=1' : ''}&cursor=${encodeURIComponent(cursorParam(nextCursor))}`,
      )
      if (!Array.isArray(page.items)) throw new Error('invalid_candidate_queue')
      setCandidates(current => [...current, ...page.items])
      setNextCursor(page.nextCursor ?? null)
      setOlderCandidateCount(page.olderCount ?? 0)
    } catch (reason) {
      setError(describeError(reason))
    } finally {
      setBusy('')
    }
  }

  function toggleOlderCandidates() { setShowOlderCandidates(value => !value) }

  async function addStaff(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy('staff-form')
    setError('')
    setNotice('')
    try {
      await api('/api/admin/staff', { method: 'PUT', body: JSON.stringify({ providerSubject: newProviderSubject.trim(), role: newRole }) })
      setNewProviderSubject('')
      setNotice('Staff access saved.')
      await load()
    } catch (reason) {
      setError(describeError(reason))
    } finally {
      setBusy('')
    }
  }

  async function updateStaff(member: StaffMember, update: { role: StaffRole } | { active: boolean }) {
    setBusy(member.staffPrincipalId)
    setError('')
    setNotice('')
    try {
      await api(`/api/admin/staff/${member.staffPrincipalId}`, { method: 'PATCH', body: JSON.stringify(update) })
      setNotice('Staff access updated.')
      await load()
    } catch (reason) {
      setError(describeError(reason))
    } finally {
      setBusy('')
    }
  }

  async function restoreStaff(member: StaffMember) {
    setBusy(member.staffPrincipalId)
    setError('')
    setNotice('')
    try {
      await api('/api/admin/staff', {
        method: 'PUT',
        body: JSON.stringify({ providerSubject: member.providerSubject, role: roleEdits[member.staffPrincipalId] ?? member.role }),
      })
      setNotice('Staff access restored.')
      await load()
    } catch (reason) {
      setError(describeError(reason))
    } finally {
      setBusy('')
    }
  }

  async function setSourceCollection(enabled: boolean) {
    setBusy('source-collection')
    setError('')
    setNotice('')
    try {
      await api('/api/admin/operations/source-collection', { method: 'PUT', body: JSON.stringify({ enabled }) })
      setNotice(enabled ? 'Source collection resumed, subject to the deployment safety setting.' : 'Source collection paused.')
      await load()
    } catch (reason) {
      setError(describeError(reason))
    } finally { setBusy('') }
  }

  async function runSourceCheck(source: SourceRecord) {
    setBusy(`source-check:${source.sourceId}`)
    setError('')
    setNotice('')
    try {
      const result = await api<{ discovered: number; added: number; duplicate: number; skipped: number }>(`/api/editorial/sources/${source.sourceId}/collect`, { method: 'POST', body: '{}' })
      setNotice(`Source check complete for ${source.name}: ${result.added} new candidates, ${result.duplicate} already seen, ${result.skipped} skipped.`)
      await load()
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : ''
      setError(code === 'collection_disabled' ? 'Source collection is paused by an administrator or deployment setting.' : code === 'source_not_collectable' || code === 'policy_disabled' ? 'This source no longer has an enabled, reviewed feed policy.' : code === 'scan_budget_protected' ? 'This older deployment paused source scans at its daily limit. Refresh the page and try again.' : code === 'robots_disallowed' || code === 'robots_unavailable' ? 'The source check was blocked by its robots policy.' : 'The source check did not complete. Review the latest run status before trying again.')
      await load()
    } finally { setBusy('') }
  }

  async function setTelegramLinking(enabled: boolean) {
    setBusy('telegram-linking')
    setError('')
    setNotice('')
    try {
      await api('/api/admin/operations/telegram-linking', { method: 'PUT', body: JSON.stringify({ enabled }) })
      setNotice(enabled ? 'Telegram opt-in setup enabled, subject to service and retention gates.' : 'New Telegram opt-ins paused. Existing subscribers can still use /stop.')
      await load()
    } catch (reason) {
      setError(describeError(reason))
    } finally { setBusy('') }
  }

  async function setTelegramDelivery(enabled: boolean) {
    setBusy('telegram-delivery')
    setError('')
    setNotice('')
    try {
      await api('/api/admin/operations/telegram-delivery', { method: 'PUT', body: JSON.stringify({ enabled }) })
      setNotice(enabled ? 'Telegram digest delivery enabled, subject to all deployment and retention gates.' : 'Telegram digest delivery paused. Pending items are retained for later review or resumption.')
      await load()
    } catch (reason) {
      setError(describeError(reason))
    } finally { setBusy('') }
  }

  async function setAiExtraction(enabled: boolean) {
    setBusy('ai-extraction'); setError(''); setNotice('')
    try {
      await api('/api/admin/operations/ai-extraction', { method: 'PUT', body: JSON.stringify({ enabled }) })
      setNotice(enabled ? 'AI extraction enabled subject to the deployment switch and provider limits.' : 'AI extraction paused. Existing candidates remain available for manual review.')
      await load()
    } catch (reason) { setError(describeError(reason)) }
    finally { setBusy('') }
  }

  async function checkProvider(provider: 'gemini' | 'openrouter' | 'groq') {
    setBusy(`provider-check:${provider}`)
    setConnectivityError('')
    setConnectivityResults(current => ({ ...current, [provider]: undefined }))
    try {
      const response = await api<{ result: ProviderConnectivityResult }>('/api/admin/operations/provider-connectivity', {
        method: 'POST', body: JSON.stringify({ provider }),
      })
      setConnectivityResults(current => ({ ...current, [provider]: response.result }))
    } catch (reason) {
      setConnectivityError(reason instanceof Error ? reason.message.replaceAll('_', ' ') : 'Provider check failed')
    } finally { setBusy('') }
  }

  async function extractCandidate(candidate: Candidate) {
    const model = extractionModels[candidate.candidateId]
    if (model !== 'glm47Flash' && model !== 'gemma4') {
      setExtractionErrors(current => ({ ...current, [`${candidate.candidateId}:`]: 'Choose a model to run a one-off review suggestion.' }))
      return
    }
    const resultKey = `${candidate.candidateId}:${model}`
    setBusy(`extract-${candidate.candidateId}`)
    setExtractionErrors(current => ({ ...current, [resultKey]: '' }))
    try {
      const result = await api<AiExtractionResult>(`/api/editorial/candidates/${candidate.candidateId}/extract`, { method: 'POST', body: JSON.stringify({ model }) })
      setExtractionResults(current => ({ ...current, [resultKey]: result }))
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : ''
      setExtractionErrors(current => ({ ...current, [resultKey]: code === 'ai_paused' ? 'AI suggestions are paused by an administrator.' : code === 'ai_unavailable' ? 'AI suggestions are unavailable until a provider is configured and enabled for this deployment.' : code === 'candidate_not_reviewable' ? 'This candidate or its source is no longer available for extraction.' : 'The extraction could not run. The candidate remains available for manual review.' }))
    } finally { setBusy('') }
  }

  async function extractSelectedUrlsWithGemini() {
    if (!selectedGeminiCandidates.length || selectedGeminiCandidates.length > 10) return
    setBusy('gemini-url-batch'); setGeminiBatchError(''); setGeminiBatch(null)
    try {
      setGeminiBatch(await api<GeminiBatchExtraction>('/api/editorial/extract-url-batch', {
        method: 'POST', body: JSON.stringify({ candidateIds: selectedGeminiCandidates }),
      }))
      await load()
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : ''
      setGeminiBatchError(code === 'ai_paused'
        ? 'AI suggestions are paused by an administrator.'
        : code === 'ai_unavailable'
          ? 'Gemini URL extraction is not configured for this deployment.'
          : code === 'candidate_not_reviewable'
            ? 'One or more selected candidates are no longer reviewable.'
          : code === 'candidate_url_not_approved'
              ? 'One or more item URLs are outside their approved source domains.'
              : code === 'candidate_page_unavailable'
                ? 'An item page could not be fetched under its approved policy, is not HTML, or exceeds the 128 KB review limit.'
              : code === 'candidate_already_queued_or_processing'
                ? 'An automatic or staff extraction is already queued or running for one of these items.'
              : 'The batch could not be processed. Candidates remain available for manual review.')
    } finally { setBusy('') }
  }

  function renderGeminiBatch() {
    if (!geminiBatch && !geminiBatchError) return null
    return <section className="staff-ai-suggestions staff-gemini-batch" aria-label="Gemini URL extraction results">
      <h3>URL review suggestions</h3>
      <p>These suggestions are not verified. Open each source and check every quote and date before creating a draft.</p>
      {geminiBatchError && <div className="staff-inline-error" role="status">{geminiBatchError}</div>}
      {geminiBatch?.results?.map(result => {
        const candidate = candidates.find(item => item.candidateId === result.candidateId)
        return <details key={result.candidateId}>
          <summary>{candidate?.title ?? result.candidateId} · {result.retrievalStatus.replaceAll('_', ' ').toLowerCase()}</summary>
          {result.retrievedUrl && <a href={result.retrievedUrl} target="_blank" rel="noopener noreferrer">Open retrieved page <ExternalLinkIcon /></a>}
          <p>Evidence: {result.evidenceCheck.replaceAll('_', ' ')}. Event date: {aiDateReviewLabel(result.dates.eventDate, result.suggestion.eventDate, 'eventDate')}. Deadline: {aiDateReviewLabel(result.dates.deadline, result.suggestion.deadline, 'deadline')}.</p>
          {renderExtractionClaims(result.suggestion)}
        </details>
      })}
    </section>
  }

  function renderExtractionResults(candidateId: string) {
    const matches = Object.entries(extractionResults).filter(([key]) => key.startsWith(`${candidateId}:`))
    if (!matches.length) return null
    return matches.map(([key, result]) => <details className="staff-ai-suggestions" open key={key}><summary>AI suggestions · not verified · {result.model}</summary>{result.state === 'ready_for_review' && result.extraction ? <><p>Evidence quote check: {result.extraction.evidenceCheck.replaceAll('_', ' ')}</p>{renderExtractionClaims(result.extraction.claims)}</> : <p role="status">{extractionOutcomeCopy(result)}</p>}</details>)
  }

  function renderStoredGeminiExtraction(candidate: Candidate) {
    const analysis = candidate.aiExtraction
    if (analysis) return <details className="staff-ai-suggestions" open>
      <summary>AI evidence review · {analysis.providerId} / {analysis.modelId}</summary>
      <p>{analysis.result.triage
        ? `AI disposition: ${analysis.result.triage.appliedOutcome.replaceAll('_', ' ')} · relevance ${Math.round(analysis.result.triage.relevanceScore * 100)}% · confidence ${Math.round(analysis.result.triage.confidence * 100)}% · ${analysis.result.triage.appliedReason.replaceAll('_', ' ')}.`
        : 'AI triage is pending; this candidate remains in staff review.'} Evidence: {analysis.result.evidenceCheck.replaceAll('_', ' ')}. Event date: {aiDateReviewLabel(analysis.result.dates.eventDate, analysis.result.suggestion.eventDate, 'eventDate')}. Deadline: {aiDateReviewLabel(analysis.result.dates.deadline, analysis.result.suggestion.deadline, 'deadline')}.</p>
      {analysis.result.retrievedUrl && <a href={analysis.result.retrievedUrl} target="_blank" rel="noopener noreferrer">Open retrieved page <ExternalLinkIcon /></a>}
      {renderExtractionClaims(analysis.result.suggestion)}
    </details>
    if (candidate.aiProcessingError === 'stale_candidate') return <p className="staff-ai-queue-state" role="status">Automatic review skipped: this announcement is over 180 days old. You can still select it for a manual review.</p>
    if (candidate.aiProcessingState === 'queued' || candidate.aiProcessingState === 'processing') return <p className="staff-ai-queue-state" role="status">AI review {candidate.aiProcessingState}. The source text will be checked before suggestions are shown.</p>
    if (candidate.aiProcessingState === 'failed') return <p className="staff-ai-queue-state" role="status">Automatic AI review needs attention{candidate.aiProcessingError ? `: ${candidate.aiProcessingError.replaceAll('_', ' ')}` : '.'}</p>
    return null
  }

  async function suggestSource(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy('source-form')
    setSourceError('')
    setNotice('')
    try {
      await api('/api/editorial/sources', { method: 'POST', body: JSON.stringify({ name: sourceName.trim(), homepageUrl: sourceHomepage.trim(), sourceCategory, sourceSpecialties }) })
      setSourceName('')
      setSourceHomepage('')
      setSourceSuggestionHint('')
      setSourceCategory('other')
      setSourceSpecialties([])
      setNotice('Source submitted for administrator review. Collection is still off.')
      await load()
    } catch (reason) { setSourceError(describeError(reason)) }
    finally { setBusy('') }
  }

  function prepareLinkedSiteSuggestion(candidate: Candidate) {
    if (!candidate.itemUrl) return
    try {
      const itemUrl = new URL(candidate.itemUrl)
      const currentSourceUrl = new URL(candidate.sourcePageUrl)
      if (itemUrl.protocol !== 'https:' || itemUrl.username || itemUrl.password || itemUrl.hostname === currentSourceUrl.hostname) return
      setSourceName('')
      setSourceHomepage(`${itemUrl.origin}/`)
      setSourceCategory('other')
      setSourceSpecialties([])
      setSourceSuggestionHint('The linked website is only prefilled as a suggestion. Confirm the organization and official homepage; nothing is fetched or trusted automatically.')
      const behavior: ScrollBehavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
      document.getElementById('source-suggestion-form')?.scrollIntoView({ behavior, block: 'center' })
      window.requestAnimationFrame(() => document.getElementById('source-suggestion-name')?.focus())
    } catch { setSourceSuggestionHint('This item link could not be prepared as a source suggestion.') }
  }

  async function createManualDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!manualSourceId || !manualTitle.trim() || !manualPageUrl.trim() || !manualExcerpt.trim()) return
    setBusy('manual-draft')
    setManualDraftError('')
    setNotice('')
    try {
      const result = await api<{ opportunityId: string }>('/api/editorial/drafts', {
        method: 'POST',
        body: JSON.stringify({ sourceId: manualSourceId, title: manualTitle.trim(), pageUrl: manualPageUrl.trim(), excerpt: manualExcerpt.trim() }),
      })
      setManualTitle(''); setManualPageUrl(''); setManualExcerpt('')
      setNotice('Private draft created from the trusted source. Complete and review its details before publication.')
      setActiveDraftId(result.opportunityId)
      setDraftSuggestions(null)
      await load()
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : ''
      setManualDraftError(code === 'source_not_trusted' ? 'That source is no longer trusted or enabled. Refresh the workspace and choose another source.' : code === 'invalid_record' ? 'Check the page URL and excerpt. The URL must use the source’s official or administrator-approved host.' : describeError(reason))
    } finally { setBusy('') }
  }

  async function publishDraftFromCard(draft: EditorialDraft) {
    setBusy(`publish-draft:${draft.opportunityId}`)
    setDraftPublishError(null)
    try {
      const current = await api<{ updatedAt: string }>(`/api/editorial/drafts/${draft.opportunityId}`)
      await api(`/api/editorial/drafts/${draft.opportunityId}/publish`, {
        method: 'POST',
        body: JSON.stringify({ expectedUpdatedAt: current.updatedAt }),
      })
      await load()
      setNotice(`${draft.title} was published to the public catalogue.`)
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : ''
      const message = code === 'invalid_record'
        ? 'This card still has publication blockers. Open the card editor to see what needs attention.'
        : code === 'stale_draft'
          ? 'This card changed while the list was open. Refresh the list and try again.'
          : code === 'not_found'
            ? 'This draft is no longer available. Refresh the list.'
            : describeError(reason)
      setDraftPublishError({ opportunityId: draft.opportunityId, message })
    } finally {
      setBusy('')
    }
  }

  async function archiveDraftFromCard(draft: EditorialDraft) {
    setBusy(`archive-draft:${draft.opportunityId}`)
    setDraftPublishError(null)
    try {
      const current = await api<{ updatedAt: string }>(`/api/editorial/drafts/${draft.opportunityId}`)
      await api(`/api/editorial/drafts/${draft.opportunityId}/archive`, {
        method: 'POST',
        body: JSON.stringify({ expectedUpdatedAt: current.updatedAt }),
      })
      await load()
      setNotice(`${draft.title} was moved to the private archive. You can restore it from Archived.`)
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : ''
      const message = code === 'stale_draft'
        ? 'This draft changed while the list was open. Refresh the list and try again.'
        : code === 'not_found'
          ? 'This draft is no longer available. Refresh the list.'
          : describeError(reason)
      setDraftPublishError({ opportunityId: draft.opportunityId, message })
    } finally {
      setBusy('')
    }
  }

  async function changeSourceTrust(source: SourceRecord, trustState: SourceTrustState) {
    setBusy(`source:${source.sourceId}`)
    setSourceError('')
    setNotice('')
    try {
      await api(`/api/editorial/sources/${source.sourceId}/trust`, { method: 'PUT', body: JSON.stringify({ trustState }) })
      setNotice(`Source marked ${trustState}. Automated collection remains off.`)
      await load()
    } catch (reason) { setSourceError(describeError(reason)) }
    finally { setBusy('') }
  }

  async function setSourceMonitoring(source: SourceRecord, enabled: boolean) {
    setBusy(`source-monitor:${source.sourceId}`)
    setSourceError('')
    setNotice('')
    try {
      const result = await api<{ ok: true; collectionEnabled: boolean; notice?: string | null }>(`/api/editorial/sources/${source.sourceId}/monitor`, {
        method: 'POST',
        body: JSON.stringify({ enabled }),
      })
      setNotice(result.notice?.trim() || `${source.name} ${result.collectionEnabled ? 'is now monitored.' : 'monitoring is off.'}`)
      await load()
    } catch (reason) { setSourceError(describeError(reason)) }
    finally { setBusy('') }
  }

  async function changeSourceTrustRating(source: SourceRecord, trustRating: number) {
    setBusy(`source-rating:${source.sourceId}`)
    setSourceError('')
    setNotice('')
    try {
      await api(`/api/editorial/sources/${source.sourceId}/trust-rating`, { method: 'PUT', body: JSON.stringify({ trustRating }) })
      setNotice(`Source priority set to ${trustRating} of 5.`)
      await load()
    } catch (reason) { setSourceError(describeError(reason)) }
    finally { setBusy('') }
  }

  useEffect(() => {
    const allowedSections = new Set([
      'staff-drafts', 'staff-sources', 'staff-published', 'staff-archived',
      ...(role === 'administrator' ? ['staff-operations', 'staff-weekly-tasks', 'staff-playground', 'staff-access', 'staff-taxonomy'] : []),
    ])
    const syncFromLocation = () => {
      const requested = window.location.hash.slice(1)
      const destination = requested === 'staff-review' ? 'staff-drafts' : allowedSections.has(requested) ? requested : 'staff-drafts'
      if (requested === 'staff-review' || !requested) window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${destination}`)
      if (destination !== activeSection) {
        focusSectionHeading.current = true
        window.scrollTo({ top: 0, behavior: 'auto' })
      }
      setActiveSection(destination)
      setOpenOrganizer(['staff-operations', 'staff-playground', 'staff-access', 'staff-taxonomy'].includes(destination) ? 'admin' : 'edit')
    }
    syncFromLocation()
    window.addEventListener('popstate', syncFromLocation)
    window.addEventListener('hashchange', syncFromLocation)
    return () => {
      window.removeEventListener('popstate', syncFromLocation)
      window.removeEventListener('hashchange', syncFromLocation)
    }
  }, [role, activeSection])

  useEffect(() => {
    if (!focusSectionHeading.current) return
    focusSectionHeading.current = false
    document.getElementById(activeSection)?.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true })
    document.querySelector<HTMLAnchorElement>('.staff-workspace-nav a[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' })
  }, [activeSection])

  useEffect(() => {
    const tabs = navTabsRef.current
    if (!tabs) {
      setNavScrollState({ canScrollLeft: false, canScrollRight: false })
      return
    }
    const updateScrollState = () => {
      const maxScroll = tabs.scrollWidth - tabs.clientWidth
      setNavScrollState(current => {
        const next = { canScrollLeft: tabs.scrollLeft > 2, canScrollRight: maxScroll - tabs.scrollLeft > 2 }
        return current.canScrollLeft === next.canScrollLeft && current.canScrollRight === next.canScrollRight ? current : next
      })
    }
    const observer = new ResizeObserver(updateScrollState)
    observer.observe(tabs)
    tabs.querySelectorAll('a').forEach(link => observer.observe(link))
    tabs.addEventListener('scroll', updateScrollState, { passive: true })
    updateScrollState()
    return () => {
      observer.disconnect()
      tabs.removeEventListener('scroll', updateScrollState)
    }
  }, [openOrganizer, session?.role])

  const trustedManualSources = sources.filter(source => source.trustState === 'trusted' && source.sourceEnabled)
  const sourcesToEvaluate = sources.filter(source => source.trustState !== 'trusted')
  const trustedSources = sources.filter(source => source.trustState === 'trusted')
  const publishedQuery = publishedSearch.trim().toLowerCase()
  const filteredPublished = publishedQuery
    ? published.filter(opportunity => [opportunity.title, opportunity.organizer, opportunity.summary].some(value => value.toLowerCase().includes(publishedQuery)))
    : published
  const renderSourceCards = (items: SourceRecord[]) => <div className="staff-source-registry-list">{items.map(source => <article key={source.sourceId}>
    <div className="staff-source-registry-main"><div className="staff-source-registry-copy"><b>{source.name}</b><small>{sourceCategoryLabels[source.sourceCategory]} · {source.sourceSpecialties.length ? source.sourceSpecialties.map(id => fields.find(field => field.id === id)?.label ?? id).join(', ') : 'No field tags'} · trust rating {source.trustRating}/5 · {source.trustState} · suggested by {source.addedBy.replace('_', ' ')} · added {when(source.createdAt)}</small>{source.homepageUrl && <a href={source.homepageUrl} target="_blank" rel="noopener noreferrer">Official homepage <ExternalLinkIcon /></a>}</div>{source.trustState === 'trusted' && session && <SourceLogoControl key={`${source.sourceId}:${source.logoUrl ?? ''}`} sourceId={source.sourceId} sourceName={source.name} logoUrl={source.logoUrl} onSaved={() => void load()} />}</div>
    <div className="staff-source-registry-state"><span>{source.trustState === 'paused' ? 'Paused' : source.collectionEnabled ? 'Monitored' : 'Not monitored'}</span><span>{source.latestRunState ? `Latest run: ${source.latestRunState}` : source.lastCheckedAt ? `Last checked ${when(source.lastCheckedAt)}` : 'Not collected'}</span></div>
    {session?.role === 'administrator' && <div className="staff-source-registry-actions">
      <div className="staff-source-rating"><span>Source trust rating</span><div className="staff-source-rating-stars" role="group" aria-label={`Source trust rating for ${source.name}`}>{[1, 2, 3, 4, 5].map(rating => <button key={rating} type="button" className={rating <= source.trustRating ? 'is-filled' : undefined} aria-label={`Set trust rating to ${rating} of 5 for ${source.name}`} aria-pressed={rating === source.trustRating} onClick={() => { if (rating !== source.trustRating) void changeSourceTrustRating(source, rating) }} disabled={Boolean(busy)}>{rating <= source.trustRating ? '★' : '☆'}</button>)}</div><span className="staff-source-rating-value">{source.trustRating}/5</span></div>
      {(source.trustState === 'suggested' || source.trustState === 'pending' || source.trustState === 'paused') && <button type="button" onClick={() => void changeSourceTrust(source, 'trusted')} disabled={Boolean(busy)}>Trust source</button>}
      {(source.trustState === 'suggested' || source.trustState === 'pending' || source.trustState === 'trusted') && <button type="button" onClick={() => void changeSourceTrust(source, source.trustState === 'trusted' ? 'paused' : 'rejected')} disabled={Boolean(busy)}>{source.trustState === 'trusted' ? 'Pause trust' : 'Reject'}</button>}
      {source.trustState === 'rejected' && <button type="button" onClick={() => void changeSourceTrust(source, 'pending')} disabled={Boolean(busy)}>Restore to review</button>}
      {source.trustState === 'trusted' && <button type="button" onClick={() => void setSourceMonitoring(source, !source.collectionEnabled)} disabled={Boolean(busy)}>{busy === `source-monitor:${source.sourceId}` ? 'Saving…' : source.collectionEnabled ? 'Stop monitoring' : 'Monitor source'}</button>}
      {source.collectionEnabled && <button type="button" onClick={() => void runSourceCheck(source)} disabled={Boolean(busy) || !operations?.sourceCollectionEnabled} title={!operations?.sourceCollectionEnabled ? 'Resume source collection in Operations first.' : 'Runs one safe, budgeted check of this approved source.'}>{busy === `source-check:${source.sourceId}` ? 'Checking…' : 'Check source now'}</button>}
    </div>}
    {session?.role === 'administrator' && <details className="staff-source-policy"><summary>Edit source classification</summary><SourceProfileEditor key={`${source.sourceId}:${source.sourceProfileVersion}`} sourceId={source.sourceId} sourceCategory={source.sourceCategory} sourceSpecialties={source.sourceSpecialties} profileVersion={source.sourceProfileVersion} onSaved={() => void load()} /></details>}
    {session?.role === 'administrator' && <details className="staff-source-policy"><summary>Collection settings</summary><SourcePolicyEditor sourceId={source.sourceId} homepageUrl={source.homepageUrl} authorizationToken={googleStaffIdToken} onSaved={() => void load()} /></details>}
  </article>)}</div>
  const currentSectionHeading = staffSectionHeadings[session ? activeSection : 'staff-signin'] ?? staffSectionHeadings['staff-signin']
  const editorialDestinations = [
    { id: 'staff-drafts', label: 'Drafts' },
    { id: 'staff-sources', label: 'Sources' },
    { id: 'staff-published', label: 'Published' },
    { id: 'staff-archived', label: 'Archived' },
  ]
  const adminDestinations = [
    { id: 'staff-operations', label: 'System health' },
    { id: 'staff-weekly-tasks', label: 'Weekly tasks' },
    { id: 'staff-playground', label: 'AI playground' },
    { id: 'staff-taxonomy', label: 'Taxonomy' },
    { id: 'staff-access', label: 'Staff access' },
  ]
  const navigateToSection = (destination: string) => {
    if (activeSection === destination) return
    window.history.pushState(null, '', `${window.location.pathname}${window.location.search}#${destination}`)
    focusSectionHeading.current = true
    setActiveSection(destination)
    setOpenOrganizer(['staff-operations', 'staff-weekly-tasks', 'staff-playground', 'staff-access', 'staff-taxonomy'].includes(destination) ? 'admin' : 'edit')
    const behavior: ScrollBehavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
    window.scrollTo({ top: 0, behavior })
  }
  const renderDestinationLinks = (items: typeof editorialDestinations) => items.map(item => <a
    key={item.id}
    href={`#${item.id}`}
    className={activeSection === item.id ? 'active' : undefined}
    aria-current={activeSection === item.id ? 'page' : undefined}
    onClick={event => {
      event.preventDefault()
      navigateToSection(item.id)
    }}
  >{item.label}</a>)
  const scrollSectionTabs = (direction: -1 | 1) => {
    const tabs = navTabsRef.current
    if (!tabs) return
    const behavior: ScrollBehavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
    tabs.scrollBy({ left: direction * Math.max(180, tabs.clientWidth * 0.7), behavior })
  }

  return <main className="staff-console">
    <a className="staff-skip-link" href="#staff-main">Skip to staff workspace</a>
    <header className="staff-topbar">
      <a className="staff-brand" href="/" aria-label="Back to Discover"><span className="staff-brand-mark"><BrandMark className="brand-mark" /></span><span>OPPSERVE <b>STAFF</b></span></a>
      <div className="staff-top-actions">{session && <><span className="staff-role-badge">{session.role === 'administrator' ? 'Administrator' : 'Editor'}</span><button className="staff-signout" type="button" onClick={signOut}>Sign out</button></>}<a href="/">Back to Discover</a></div>
    </header>

    <div className="staff-content" id="staff-main" tabIndex={-1}>
      <div className={`staff-heading-row ${session ? '' : 'staff-heading-compact'}`}><div><h1>{currentSectionHeading.title}</h1>{session && <p>{currentSectionHeading.description}</p>}</div>
        <button className="staff-refresh" type="button" onClick={() => void load()} disabled={loading || Boolean(busy)}><Glyph>↻</Glyph> Refresh</button></div>

      {error && session && <div className="staff-alert staff-alert-error" role="alert"><span aria-hidden="true">!</span><div><b>{errorHeading}</b><p>{error}</p></div><button type="button" onClick={() => void load()}>Try again</button></div>}
      {notice && <div className="staff-alert staff-alert-success" role="status"><span aria-hidden="true">✓</span>{notice}<button type="button" aria-label="Dismiss message" onClick={() => setNotice('')}>×</button></div>}

      {!session && !loading && <section className="staff-signin-card" aria-labelledby="staff-signin-title">
        <div className="staff-signin-icon"><LockIcon /></div>
        <h2 id="staff-signin-title">Sign in to Oppserve</h2>
        <p>Use an approved Google account. Your Google profile details are not retained.</p>
        {authConfig === null
          ? <div className="staff-signin-unavailable" role="status">Checking sign-in configuration…</div>
          : authConfig.googleClientId
            ? <GoogleSignInButton clientId={authConfig.googleClientId} onCredential={onGoogleCredential} />
            : <div className="staff-signin-unavailable" role="status">Sign-in is not available in this preview.</div>}
        {error && (session || authConfig?.googleClientId) && <p className="staff-signin-error" role="status">{error}</p>}
      </section>}

      {session && <>
        <nav className="staff-workspace-nav" aria-label="Staff workspace sections">
          <div className="staff-nav-layout">
            <div className="staff-nav-organizers" role="group" aria-label="Section organizers">
              {openOrganizer !== 'edit' && <button type="button" aria-label="Open Edit sections" aria-controls="staff-nav-edit" aria-expanded="false" title="Edit sections" onClick={() => setOpenOrganizer('edit')}><EditSectionsIcon /><span>Edit</span></button>}
              {session.role === 'administrator' && openOrganizer !== 'admin' && <button type="button" aria-label="Open Admin sections" aria-controls="staff-nav-admin" aria-expanded="false" title="Admin sections" onClick={() => setOpenOrganizer('admin')}><AdminSectionsIcon /><span>Admin</span></button>}
            </div>
            {openOrganizer && <>
              <button type="button" className="staff-nav-active-organizer" aria-controls={`staff-nav-${openOrganizer}`} aria-expanded="true" aria-label={`Close ${openOrganizer === 'edit' ? 'Edit' : 'Admin'} sections`} title="Close this section menu" onClick={() => setOpenOrganizer(null)}>
                {openOrganizer === 'edit' ? <EditSectionsIcon /> : <AdminSectionsIcon />}
                <span>{openOrganizer === 'edit' ? 'Edit' : 'Admin'}</span>
                <span className="staff-nav-collapse-mark" aria-hidden="true"><ChevronSectionIcon direction="left" /></span>
              </button>
              <div id={`staff-nav-${openOrganizer}`} className="staff-nav-organizer-panel">
                <div className="staff-nav-tabs" ref={navTabsRef} role="group" aria-label={openOrganizer === 'edit' ? 'Editorial work sections' : 'Administration sections'}>
                  {renderDestinationLinks(openOrganizer === 'edit' ? editorialDestinations : adminDestinations)}
                </div>
                {(navScrollState.canScrollLeft || navScrollState.canScrollRight) && <div className="staff-nav-scroll-controls" aria-label="Slide through sections">
                  <button type="button" aria-label="Show earlier sections" title="Show earlier sections" disabled={!navScrollState.canScrollLeft} onClick={() => scrollSectionTabs(-1)}><ChevronSectionIcon direction="left" /></button>
                  <button type="button" aria-label="Show more sections" title="Show more sections" disabled={!navScrollState.canScrollRight} onClick={() => scrollSectionTabs(1)}><ChevronSectionIcon direction="right" /></button>
                </div>}
              </div>
            </>}
          </div>
        </nav>
        {activeSection === 'staff-review-legacy' && <section id="staff-review-legacy" className="staff-section" aria-labelledby="review-title">
          <div className="staff-section-head"><div><div className="staff-eyebrow">RESEARCH LEADS</div><h2 id="review-title" tabIndex={-1}>Research leads</h2></div><span className="staff-count">{loading ? 'Loading…' : `${candidates.length}${nextCursor ? '+' : ''} shown`}</span></div>
          <p className="staff-section-intro">Explore discovered leads here. Prepared opportunities move to Review &amp; publish for one final staff decision.</p>
          <div className="staff-url-batch-actions"><span>{selectedGeminiCandidates.length} of 10 selected</span><button type="button" className="staff-secondary-action" onClick={() => void extractSelectedUrlsWithGemini()} disabled={Boolean(busy) || selectedGeminiCandidates.length === 0}>{busy === 'gemini-url-batch' ? 'Reading approved URLs…' : 'Review selected URLs with AI'}</button><button type="button" className="staff-text-action" onClick={() => setSelectedGeminiCandidates([])} disabled={Boolean(busy) || !selectedGeminiCandidates.length}>Clear selection</button></div>
          {renderGeminiBatch()}
          {olderCandidateCount > 0 && <button className="staff-load-more" type="button" onClick={() => void toggleOlderCandidates()} disabled={Boolean(busy)}>{showOlderCandidates ? 'Hide older announcements' : `Show ${olderCandidateCount} older announcements`}</button>}
          {loading ? <div className="staff-empty" role="status">Loading the review queue…</div> : candidates.length === 0 ? <div className="staff-empty"><span className="staff-empty-icon"><CheckIcon /></span><b>The review queue is clear</b><p>New source candidates will appear here after collection is configured.</p></div> : <div className="staff-candidate-list">{candidates.map(candidate => <article className="staff-candidate" key={candidate.candidateId}>
            <div className="staff-candidate-meta"><span className="staff-tag">{candidate.parserKind.toUpperCase()} · NEEDS REVIEW · SOURCE TRUST {candidate.sourceTrustRating}/5</span><time dateTime={candidate.publishedAt ?? candidate.observedAt}>{candidate.publishedAt ? `Published ${when(candidate.publishedAt)}` : `Collected ${when(candidate.observedAt)}`}</time></div>
            <label className="staff-batch-select"><input type="checkbox" aria-label={`Select ${candidate.title} for AI review`} checked={selectedGeminiCandidates.includes(candidate.candidateId)} disabled={!candidate.itemUrl || Boolean(candidate.aiExtraction) || candidate.aiProcessingState === 'processing' || candidate.aiProcessingState === 'ready_for_review' || candidate.aiProcessingError === 'item_url_outside_reviewed_paths' || Boolean(busy) || (!selectedGeminiCandidates.includes(candidate.candidateId) && selectedGeminiCandidates.length >= 10)} onChange={event => setSelectedGeminiCandidates(current => event.target.checked ? [...current, candidate.candidateId] : current.filter(id => id !== candidate.candidateId))} /> Select for batch</label>
            <h3>{candidate.title}</h3><div className="staff-source-name">{candidate.sourceName}<span className="staff-source-category">{sourceCategoryLabels[candidate.sourceCategory]}</span></div>
            {candidate.sourceCategory === 'aggregator_newsletter' && <p className="staff-discovery-note">Discovery lead. Verify decision-critical details against the original organizer, publisher or funder page when available.</p>}
            {candidate.summary && <p className="staff-summary">{candidate.summary}</p>}
            <blockquote>{candidate.excerpt}</blockquote>
            <div className="staff-evidence-links"><a href={candidate.sourcePageUrl} target="_blank" rel="noopener noreferrer">Open source page <ExternalLinkIcon /></a>{candidate.itemUrl && <a href={candidate.itemUrl} target="_blank" rel="noopener noreferrer">Open item <ExternalLinkIcon /></a>}</div>
            {candidate.itemUrl && (() => {
              try { return new URL(candidate.itemUrl).protocol === 'https:' && new URL(candidate.itemUrl).hostname !== new URL(candidate.sourcePageUrl).hostname }
              catch { return false }
            })() && <button type="button" className="staff-source-suggestion-action" onClick={() => prepareLinkedSiteSuggestion(candidate)} disabled={Boolean(busy)}>Suggest linked website for source review</button>}
            {candidate.possibleDuplicates.length > 0 && <aside className="staff-duplicate-hints" aria-label="Possible duplicate matches"><strong>Possible duplicate matches</strong><p>Hints use an exact title from another pending source item or an exact item URL. Existing opportunity matches can be drafts, in review, or published. Compare the edition and dates before marking a duplicate.</p>{candidate.possibleDuplicates.map(match => <button type="button" key={match.candidateId} onClick={() => setDuplicateTargets(current => ({ ...current, [candidate.candidateId]: match.candidateId }))}>{match.existingOpportunity ? <>Use existing {match.existingOpportunity.editorialState.replace('_', ' ')} opportunity “{match.existingOpportunity.title}” · {match.sourceName}</> : <>Use {match.matchReason === 'exact_item_url' ? 'exact item URL' : 'exact title'} match from {match.sourceName} · {when(match.observedAt)}</>} as duplicate target</button>)}</aside>}
            {candidate.possibleOpportunityMatches.length > 0 && <aside className="staff-duplicate-hints" aria-label="Existing opportunities with the same title"><strong>Same-title catalogue records</strong><p>Exact title matches can be different editions. Check the year and source before promoting this candidate.</p>{candidate.possibleOpportunityMatches.map(match => <div className="staff-existing-match" key={match.opportunityId}><span>{match.title} · {match.organizer} · {match.editorialState.replace('_', ' ')} · updated {when(match.updatedAt)}</span>{match.editorialState === 'published' ? <a href={`/#view=browse&opportunity=${encodeURIComponent(match.opportunityId)}`} target="_blank" rel="noopener noreferrer">Open public listing <ExternalLinkIcon /></a> : <button type="button" onClick={() => { setDraftSuggestions(null); setActiveDraftId(match.opportunityId) }}>Inspect existing draft</button>}</div>)}</aside>}
            <details className="staff-candidate-id"><summary>Candidate reference</summary><code>{candidate.candidateId}</code></details>
            <div className="staff-review-actions"><label>Model<select value={extractionModels[candidate.candidateId] ?? ''} onChange={event => setExtractionModels(current => ({ ...current, [candidate.candidateId]: event.target.value }))}><option value="">Choose for comparison</option><option value="glm47Flash">GLM 4.7 Flash</option><option value="gemma4">Gemma 4 26B A4B</option></select></label><button className="staff-secondary-action" type="button" onClick={() => void extractCandidate(candidate)} disabled={Boolean(busy)}>{busy === `extract-${candidate.candidateId}` ? 'Reviewing…' : 'Suggest with AI'}</button><button type="button" onClick={() => void promoteCandidate(candidate)} disabled={Boolean(busy)}>{busy === candidate.candidateId ? 'Preparing…' : 'Prepare for publication review'}</button><button className="staff-secondary-action" type="button" onClick={() => void review(candidate, 'dismissed')} disabled={Boolean(busy)}>Dismiss</button><label>Duplicate of ID<input value={duplicateTargets[candidate.candidateId] ?? ''} onChange={event => setDuplicateTargets(current => ({ ...current, [candidate.candidateId]: event.target.value }))} placeholder="candidate-…" /></label><button className="staff-secondary-action" type="button" onClick={() => void review(candidate, 'duplicate')} disabled={Boolean(busy)}>Mark duplicate</button></div>
            {extractionErrors[`${candidate.candidateId}:${extractionModels[candidate.candidateId] ?? ''}`] && <div className="staff-inline-error" role="status">{extractionErrors[`${candidate.candidateId}:${extractionModels[candidate.candidateId] ?? ''}`]}</div>}
            {renderExtractionResults(candidate.candidateId)}
            {renderStoredGeminiExtraction(candidate)}
          </article>)}</div>}
          {!loading && nextCursor && <button className="staff-load-more" type="button" onClick={() => void loadMore()} disabled={Boolean(busy)}>{busy === 'load-more' ? 'Loading…' : 'Load more candidates'}</button>}
        </section>}

        {activeSection === 'staff-drafts' && <section id="staff-drafts" className="staff-section staff-drafts-section" aria-labelledby="editorial-drafts-title">
          <div className="staff-section-head"><div><div className="staff-eyebrow">STAFF PUBLICATION REVIEW</div><h2 id="editorial-drafts-title" tabIndex={-1}>Review &amp; publish</h2></div><span className="staff-count">{drafts.length}{drafts.length >= 50 ? '+' : ''} waiting</span></div>
          <p className="staff-section-intro">Open a prepared opportunity, check the main details once, then publish it directly. Keep a private draft only when more work is needed.</p>
          <details className="staff-disclosure staff-manual-intake">
            <summary>Add opportunity from a trusted source</summary>
            <div className="staff-manual-intake-content"><p>For sources without a feed. This copies a short excerpt into a private draft and does not fetch the page.</p>
            {manualDraftError && <div className="staff-inline-error" role="alert">{manualDraftError}</div>}
            {trustedManualSources.length ? <form className="staff-manual-intake-form" onSubmit={event => void createManualDraft(event)}>
              <label>Trusted source<select required value={manualSourceId} onChange={event => setManualSourceId(event.target.value)}>{trustedManualSources.map(source => <option key={source.sourceId} value={source.sourceId}>{source.name}</option>)}</select></label>
              <label>Opportunity title<input required minLength={4} maxLength={240} value={manualTitle} onChange={event => setManualTitle(event.target.value)} /></label>
              <label>Official page URL<input required type="url" maxLength={2048} placeholder="https://…" value={manualPageUrl} onChange={event => setManualPageUrl(event.target.value)} /></label>
              <label>Short source excerpt<textarea required rows={3} maxLength={2000} value={manualExcerpt} onChange={event => setManualExcerpt(event.target.value)} /></label>
              <button type="submit" disabled={Boolean(busy)}>{busy === 'manual-draft' ? 'Creating private draft…' : 'Create private draft'}</button>
            </form> : <p className="staff-admin-note">An administrator must approve and enable a source before it can be used here.</p>}
            </div>
          </details>
          {draftsError && <div className="staff-inline-error" role="status">{draftsError}</div>}
          {drafts.length ? <div className="staff-draft-list">{drafts.map(draft => <article className={activeDraftId === draft.opportunityId ? 'staff-draft-card is-editing' : 'staff-draft-card'} key={draft.opportunityId}>
            <div className="staff-draft-title"><div><span className="staff-tag">DRAFT · NOT PUBLIC</span><h3>{draft.title}</h3></div><time>{when(draft.createdAt)}</time></div>
            <div className="staff-source-name">{draft.organizer} · from {draft.sourceName}</div>
            <p>{draft.summary}</p>
            {draft.sourceUrl && <a href={draft.sourceUrl} target="_blank" rel="noopener noreferrer">Open source homepage <ExternalLinkIcon /></a>}
            {activeDraftId === draft.opportunityId
              ? <div className="staff-draft-editor-open" role="status"><span>Editing this card</span><small>Use the pinned “Collapse editor” control to close these details.</small></div>
              : <>
                <div className="staff-draft-edit-prompt">
                  <span>Ready to publish, or need to adjust details?</span>
                  <div className="staff-draft-card-actions">
                    <button type="button" className="staff-draft-publish-quick" onClick={() => void publishDraftFromCard(draft)} disabled={Boolean(busy)}>{busy === `publish-draft:${draft.opportunityId}` ? 'Publishing…' : 'Publish publicly'}</button>
                    <button type="button" className="staff-draft-edit-toggle" aria-expanded="false" aria-controls={`draft-editor-${draft.opportunityId}`} onClick={() => { setDraftPublishError(null); setDraftSuggestions(null); setActiveDraftId(draft.opportunityId) }}><span className="staff-draft-edit-label">Edit</span><span className="staff-draft-edit-arrow" aria-hidden="true">→</span></button>
                    <button type="button" className="staff-draft-archive-button" onClick={() => void archiveDraftFromCard(draft)} disabled={Boolean(busy)}>{busy === `archive-draft:${draft.opportunityId}` ? 'Archiving…' : 'Archive draft'}</button>
                  </div>
                </div>
                {draftPublishError?.opportunityId === draft.opportunityId && <div className="staff-inline-error" role="alert">{draftPublishError.message}</div>}
              </>}
            {activeDraftId === draft.opportunityId && <EditorialDraftEditor opportunityId={draft.opportunityId} suggestions={draftSuggestions ?? undefined} availableSources={sources.filter(source => source.trustState === 'trusted' && source.sourceEnabled).map(({ sourceId, name, homepageUrl, sourceCategory }) => ({ sourceId, name, homepageUrl, sourceCategory }))} apiCall={api} onClose={() => { setActiveDraftId(''); setDraftSuggestions(null) }} onChanged={() => void load()} />}
          </article>)}</div> : !draftsError && <div className="staff-empty staff-draft-empty">No editorial drafts yet. Create one from the research workflow or add an opportunity from a trusted source.</div>}
        </section>}

        {activeSection === 'staff-sources' && <section id="staff-sources" className="staff-section staff-source-registry" aria-labelledby="source-registry-title">
          <div className="staff-section-head"><div><div className="staff-eyebrow">TRUSTED SOURCE WORKSPACE</div><h2 id="source-registry-title" tabIndex={-1}>Source registry</h2></div><span className="staff-count">{sources.length}{sources.length >= 100 ? '+' : ''} shown · up to 100</span></div>
          <p className="staff-section-intro">Source ratings reflect reliability, not opportunity quality. Monitoring follows robots.txt; unreachable or disallowed sources stay off.</p>
          {sourceError && <div className="staff-inline-error" role="status">{sourceError}</div>}
          {sourceSuggestionHint && <p className="staff-admin-note" role="status">{sourceSuggestionHint}</p>}
          <details className="staff-disclosure staff-source-suggestion">
            <summary>Suggest a source</summary>
          <form id="source-suggestion-form" className="staff-source-form" onSubmit={event => void suggestSource(event)}>
            <label>Organization or publication<input id="source-suggestion-name" required minLength={2} maxLength={180} value={sourceName} onChange={event => setSourceName(event.target.value)} /></label>
            <label>Official HTTPS homepage<input required type="url" maxLength={2048} placeholder="https://example.org" value={sourceHomepage} onChange={event => setSourceHomepage(event.target.value)} /></label>
            <label>Source type<select value={sourceCategory} onChange={event => setSourceCategory(event.target.value as SourceCategory)}>{sourceCategories.map(category => <option key={category} value={category}>{sourceCategoryLabels[category]}</option>)}</select></label>
            <button type="submit" disabled={busy === 'source-form'}>{busy === 'source-form' ? 'Submitting…' : 'Suggest source'}</button>
            <details className="staff-disclosure staff-source-fields-disclosure">
              <summary>Relevant fields <span className="staff-disclosure-meta">Optional</span></summary>
              <fieldset className="staff-source-specialties"><legend>Choose one or more fields</legend><div>{fields.map(field => <label key={field.id}><input type="checkbox" checked={sourceSpecialties.includes(field.id)} onChange={() => setSourceSpecialties(current => current.includes(field.id) ? current.filter(id => id !== field.id) : [...current, field.id])} />{field.label}</label>)}</div></fieldset>
            </details>
          </form>
          </details>
          <section className="staff-source-group staff-trusted-source-group" aria-labelledby="trusted-sources-title">
            <button type="button" id="trusted-sources-title" className="staff-source-group-toggle" aria-expanded={trustedSourcesOpen} aria-controls="trusted-source-list" onClick={() => setTrustedSourcesOpen(open => !open)}><span><b>Trusted sources</b><small>{trustedSources.length} {trustedSources.length === 1 ? 'source' : 'sources'}</small></span><span className="staff-source-toggle-label">{trustedSourcesOpen ? 'Hide' : 'Show'}</span><span className={`staff-source-toggle-chevron ${trustedSourcesOpen ? 'is-open' : ''}`} aria-hidden="true" /></button>
            {trustedSourcesOpen && <div id="trusted-source-list">{trustedSources.length ? renderSourceCards(trustedSources) : <div className="staff-empty staff-source-empty">No trusted sources yet.</div>}</div>}
          </section>
          <section className="staff-source-group" aria-labelledby="sources-to-evaluate-title">
            <div className="staff-source-group-heading"><h3 id="sources-to-evaluate-title">Sources to evaluate</h3><span className="staff-count">{sourcesToEvaluate.length}</span></div>
            {sourcesToEvaluate.length ? renderSourceCards(sourcesToEvaluate) : <div className="staff-empty staff-source-empty">No sources are waiting for evaluation.</div>}
          </section>
          {session.role !== 'administrator' && <p className="staff-admin-note">Editors can suggest sources. An administrator must decide whether a source is trusted.</p>}
        </section>}

        {activeSection === 'staff-published' && <section id="staff-published" className="staff-section staff-published-section" aria-labelledby="published-title">
          <div className="staff-section-head staff-published-head"><div><div className="staff-eyebrow">PUBLIC CATALOGUE</div><h2 id="published-title" tabIndex={-1}>Current public listings</h2></div><div className="staff-published-tools"><label className="staff-published-search"><Glyph>⌕</Glyph><input type="search" aria-label="Search published cards" placeholder="Search title, organizer, or details" value={publishedSearch} onChange={event => setPublishedSearch(event.target.value)} /></label><span className="staff-count">{publishedQuery ? `${filteredPublished.length} matches` : `${published.length}${published.length >= 100 ? '+' : ''} shown · up to 100`}</span></div></div>
          <p className="staff-section-intro">These listings are public. Archiving removes them from browsing while retaining the record and evidence.</p>
          {publishedError && <div className="staff-inline-error" role="status">{publishedError}</div>}
          {published.length > 0 ? filteredPublished.length > 0 ? <div className="staff-published-list">{filteredPublished.map(opportunity => <article key={opportunity.opportunityId}>
            <div className="staff-draft-title"><div><span className="staff-tag">PUBLISHED · PUBLIC</span><h3>{opportunity.title}</h3></div><time>Published {when(opportunity.publishedAt)}</time></div>
            <div className="staff-source-name">{opportunity.organizer}</div>
            <p>{opportunity.summary}</p>
             <div className="staff-published-actions"><small>{opportunity.adminVerified ? `Admin verified${opportunity.adminVerifiedAt ? ` · ${when(opportunity.adminVerifiedAt)}` : ''}` : 'Not admin verified'}</small><div className="staff-opportunity-actions"><button type="button" onClick={() => setActivePublishedId(opportunity.opportunityId)}>Edit public card</button>{session?.role === 'administrator' && <button type="button" className={opportunity.adminVerified ? 'staff-verify-button is-verified' : 'staff-verify-button'} onClick={() => void setOpportunityVerification(opportunity, !opportunity.adminVerified)} disabled={Boolean(busy)}>{busy === `verification:${opportunity.opportunityId}` ? 'Saving…' : opportunity.adminVerified ? 'Remove verification' : 'Mark admin verified'}</button>}<button type="button" className="staff-archive-button" onClick={() => void archiveOpportunity(opportunity)} disabled={Boolean(busy)}><Glyph>trash</Glyph>{busy === `archive:${opportunity.opportunityId}` ? 'Archiving…' : 'Archive'}</button></div></div>
          </article>)}</div> : !publishedError && <div className="staff-empty staff-draft-empty">No published cards match “{publishedSearch.trim()}”.</div> : !publishedError && <div className="staff-empty staff-draft-empty">No published opportunities are currently listed.</div>}
           {activePublishedId && <EditorialDraftEditor opportunityId={activePublishedId} availableSources={sources.filter(source => source.trustState === 'trusted' && source.sourceEnabled).map(({ sourceId, name, homepageUrl, sourceCategory }) => ({ sourceId, name, homepageUrl, sourceCategory }))} apiCall={api} onClose={() => setActivePublishedId('')} onChanged={() => void load()} />}
        </section>}

        {activeSection === 'staff-archived' && <section id="staff-archived" className="staff-section staff-published-section" aria-labelledby="archived-title">
          <div className="staff-section-head"><div><div className="staff-eyebrow">RETAINED EDITORIAL RECORDS</div><h2 id="archived-title" tabIndex={-1}>Retained archive</h2></div><span className="staff-count">{archived.length}{archived.length >= 100 ? '+' : ''} shown · up to 100</span></div>
          <p className="staff-section-intro">Archived records stay private. Reopening returns them to drafts and clears prior evidence approvals.</p>
          {archivedError && <div className="staff-inline-error" role="status">{archivedError}</div>}
          {archived.length ? <div className="staff-published-list">{archived.map(opportunity => <article key={opportunity.opportunityId}>
            <div className="staff-draft-title"><div><span className="staff-tag">ARCHIVED · PRIVATE</span><h3>{opportunity.title}</h3></div><time>{opportunity.publishedAt ? `Previously published ${when(opportunity.publishedAt)}` : `Draft archived ${when(opportunity.updatedAt)}`}</time></div>
            <div className="staff-source-name">{opportunity.organizer}</div>
            <p>{opportunity.summary}</p>
            <div className="staff-published-actions"><small>Last changed {when(opportunity.updatedAt)}</small><button type="button" onClick={() => void reopenOpportunity(opportunity)} disabled={Boolean(busy)}>{busy === `reopen:${opportunity.opportunityId}` ? 'Reopening…' : 'Reopen for review'}</button></div>
          </article>)}</div> : !archivedError && <div className="staff-empty staff-draft-empty">No archived opportunities are retained.</div>}
        </section>}

        {session.role === 'administrator' && activeSection === 'staff-operations' && <section id="staff-operations" className="staff-section staff-operations-section" aria-labelledby="operations-title">
          <div className="staff-section-head"><div><div className="staff-eyebrow">ADMINISTRATION</div><h2 id="operations-title" tabIndex={-1}>Operational overview</h2></div><span className="staff-count">{operations ? `Updated ${when(operations.asOf)}` : loading ? 'Loading…' : 'Unavailable'}</span></div>
          <p className="staff-section-intro">Start with the areas that may need attention. Detailed service status, activity, and source checks are grouped below.</p>
          {operationsError && <div className="staff-inline-error" role="status">{operationsError}</div>}
          {operations && <>
            <div className="staff-ops-overview" role="group" aria-label="Operational areas that may need attention">
              <article className="staff-ops-overview-card">
                <div><span className="staff-eyebrow">DRAFTS</span><strong>{operations.catalogue.unpublishedOpportunities}</strong><p>private {operations.catalogue.unpublishedOpportunities === 1 ? 'draft' : 'drafts'} to review and publish</p></div>
                <button className="staff-ops-link" type="button" onClick={() => navigateToSection('staff-drafts')}>Open Drafts</button>
              </article>
              <article className={`staff-ops-overview-card${operations.catalogue.overdueSources ? ' needs-attention' : ''}`}>
                <div><span className="staff-eyebrow">SOURCE CHECKS</span><strong>{operations.catalogue.overdueSources}</strong><p>overdue of {operations.catalogue.trustedEnabledSources} active trusted sources</p></div>
                <button className="staff-ops-link" type="button" onClick={() => navigateToSection('staff-sources')}>Review sources</button>
              </article>
              <article className={`staff-ops-overview-card${operations.sourceRunsToday.failed + operations.sourceRunsToday.blocked ? ' needs-attention' : ''}`}>
                <div><span className="staff-eyebrow">SOURCE RUNS · TODAY UTC</span><strong>{operations.sourceRunsToday.total}</strong><p>{operations.sourceRunsToday.succeeded} succeeded · {operations.sourceRunsToday.failed} failed · {operations.sourceRunsToday.blocked} blocked</p></div>
                <span className="staff-ops-card-note">{operations.catalogue.publishedOpportunities} public listings</span>
              </article>
            </div>
            <details className="staff-disclosure staff-activity-disclosure">
              <summary><span>Activity and audit summary</span><span className="staff-disclosure-meta">{operations.activity.total} actions · 7 days</span></summary>
            <section className="staff-ops-panel staff-activity-panel" aria-label="Aggregate administrative activity for the last seven days">
              <div className="staff-ops-panel-title"><div><span className="staff-eyebrow">ADMIN ACTIVITY · LAST 7 DAYS</span><h3>Editorial and system changes</h3></div><span>Since {new Date(operations.activity.since).toLocaleDateString()}</span></div>
              <div className="staff-activity-grid">
                <article><span>Published</span><strong>{operations.activity.published}</strong></article>
                <article><span>Archived</span><strong>{operations.activity.archived}</strong></article>
                <article><span>Reopened for review</span><strong>{operations.activity.reopenedForReview}</strong></article>
                <article><span>Draft updates</span><strong>{operations.activity.draftsSaved}</strong></article>
                <article><span>Candidate reviews</span><strong>{operations.activity.candidateReviews}</strong></article>
                <article><span>Source changes</span><strong>{operations.activity.sourceChanges}</strong></article>
                <article><span>Manual source checks</span><strong>{operations.activity.manualSourceChecks}</strong></article>
                <article><span>Staff access</span><strong>{operations.activity.staffChanges}</strong></article>
                <article><span>Safety controls</span><strong>{operations.activity.controlChanges}</strong></article>
              </div>
              <p className="staff-activity-note">{operations.activity.total} audited actions in total. Counts contain no staff names or individual event details.</p>
            </section>
            </details>
            <div className="staff-ops-secondary">
              <details className="staff-disclosure staff-budget-disclosure">
              <summary><span>Resource controls and forecasts</span><span className="staff-disclosure-meta">Messaging and shared saves</span></summary>
              <div className="staff-ops-grid">
              <section className="staff-ops-panel" aria-label="Daily application budgets">
                <div className="staff-ops-panel-title"><div><span className="staff-eyebrow">APP CONTROLS</span><h3>Messaging and shared saves</h3></div><span>{operations.windowStartUtc} UTC</span></div>
                <ResourceMeter label="Anonymous shared saves" item={operations.sharedInterestMarks} note={operations.sharedInterestMarkWindowInitialized ? 'Opt-in mark counter · pauses new marks at 70%; removals stay available' : 'No shared mark today · project ceiling is configured'} />
                <ResourceMeter label="Telegram setup links" item={operations.telegramLinkSetup.budget} note={`${operations.telegramLinkSetup.activeChallenges} of ${operations.telegramLinkSetup.activeChallengeCap} short-lived links active · pauses at 70% · resets ${new Date(operations.telegramLinkSetup.resetsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} local time`} />
                <ResourceMeter label="Telegram messages" item={operations.telegramDelivery.budget} note={operations.telegramDelivery.budgetWindowInitialized ? 'Project message cap · standard sends stop at 70%; deadlines may use reserve to 85%' : 'No message sent today · project ceiling is configured'} />
                <div className="staff-ops-thresholds"><span>Normal &lt; 50%</span><span>Notice 50%</span><span>Protect 70%</span><span>Cooldown 85%</span><span>Core-only 95%</span></div>
              </section>
              <section className="staff-ops-panel" aria-label="Independent AI provider status">
                <div className="staff-ops-panel-title"><div><span className="staff-eyebrow">PROVIDER REPORTED DATA</span><h3>AI services · independent readings</h3></div></div>
                {([
                  ['Google Gemini', operations.aiProviders.gemini],
                  ['OpenRouter', operations.aiProviders.openrouter],
                  ['Cloudflare Workers AI', operations.aiProviders.cloudflareWorkersAi],
                ] as Array<[string, AiProviderStatus]>).map(([label, provider]) => {
                  const account = 'account' in provider ? (provider as OperationsData['aiProviders']['openrouter']).account : undefined
                  return <article className="staff-provider-status" key={label}>
                  <div><b>{label}</b><span>{provider.configured ? 'Configured' : 'Not configured'}</span></div>
                  <p>{provider.limitState === 'provider_reported_rate_limit'
                    ? `Most recent provider response was HTTP ${provider.lastObserved?.statusCode ?? 429} rate limit${provider.lastObserved?.retryAfterSeconds ? `; retry after ${provider.lastObserved.retryAfterSeconds}s` : ''}. Recorded ${provider.lastObserved ? when(provider.lastObserved.at) : '—'}; this is not a live quota balance.`
                    : provider.limitState === 'provider_reported_unavailable'
                      ? `Most recent provider call was unavailable${provider.lastObserved?.statusCode ? ` (HTTP ${provider.lastObserved.statusCode})` : ''}. Recorded ${provider.lastObserved ? when(provider.lastObserved.at) : '—'}.`
                      : provider.lastObserved?.outcome === 'succeeded'
                        ? `Most recent call succeeded at ${when(provider.lastObserved.at)}. No live remaining-quota value was returned.`
                        : provider.lastObserved?.outcome === 'failed'
                          ? `Most recent call failed${provider.lastObserved.statusCode ? ` (HTTP ${provider.lastObserved.statusCode})` : ''} at ${when(provider.lastObserved.at)}; Oppserve does not classify this as quota exhaustion.`
                          : provider.configured ? 'No provider call has been recorded yet; current quota state is unknown.' : 'Provider is not configured.'}</p>
                  <small>{provider.requestsToday} recorded calls today · {provider.reportedTokensToday === null ? 'token usage not reported' : `${provider.reportedTokensToday.toLocaleString()} provider-reported tokens today`}</small>
                  {provider.lastRateLimit && <small>Last HTTP {provider.lastRateLimit.statusCode ?? 429} rate-limit response: {when(provider.lastRateLimit.at)}{provider.lastRateLimit.quotaMetric ? ` · ${provider.lastRateLimit.quotaMetric}` : ''}{provider.lastRateLimit.quotaId ? ` · ${provider.lastRateLimit.quotaId}` : ''}{provider.lastRateLimit.retryAfterSeconds ? ` · retry after ${provider.lastRateLimit.retryAfterSeconds}s` : ''} · {provider.rateLimitResponsesToday} today</small>}
                  {provider.lastObserved?.quotaMetric && <small>Provider quota metric: {provider.lastObserved.quotaMetric}{provider.lastObserved.quotaId ? ` · ${provider.lastObserved.quotaId}` : ''}</small>}
                  {label === 'OpenRouter' && account && <small>{account.state === 'reported'
                    ? `Key spend status: usage $${account.usageUsd ?? '—'} · remaining $${account.remainingUsd ?? '—'}${account.freeTierKey === null || account.freeTierKey === undefined ? '' : account.freeTierKey ? ' · free-tier key' : ' · paid-tier key'}`
                    : account.state === 'not_configured' ? 'OpenRouter key is not configured.' : `OpenRouter account status unavailable${account.httpStatus ? ` (HTTP ${account.httpStatus})` : ''}.`}</small>}
                  {label === 'Google Gemini' && <div className="staff-provider-check">
                    <button type="button" onClick={() => void checkProvider('gemini')} disabled={Boolean(busy)}>{busy === 'provider-check:gemini' ? 'Checking…' : 'Check Gemini connectivity'}</button>
                    {connectivityResults.gemini && <ProviderCheckResult result={connectivityResults.gemini} />}
                  </div>}
                  {label === 'OpenRouter' && <div className="staff-provider-check">
                    <button type="button" onClick={() => void checkProvider('openrouter')} disabled={Boolean(busy)}>{busy === 'provider-check:openrouter' ? 'Checking…' : 'Check OpenRouter connectivity'}</button>
                    {connectivityResults.openrouter && <ProviderCheckResult result={connectivityResults.openrouter} />}
                  </div>}
                </article>})}
                  <article className="staff-provider-status" key="Groq prompt playground">
                    <div><b>Groq · prompt playground</b><span>Not used by discovery runs</span></div>
                    <p>Groq is available for administrator prompt experiments with a fixed search-capable model. The connectivity check sends one tiny fixed prompt without web search.</p>
                    <div className="staff-provider-check">
                      <button type="button" onClick={() => void checkProvider('groq')} disabled={Boolean(busy)}>{busy === 'provider-check:groq' ? 'Checking…' : 'Check Groq connectivity'}</button>
                      {connectivityResults.groq && <ProviderCheckResult result={connectivityResults.groq} />}
                    </div>
                  </article>
                {connectivityError && <p className="staff-inline-error" role="status">{connectivityError}</p>}
                <p className="staff-ops-caveat">Each check sends one tiny fixed prompt directly to that provider. It uses no candidate, source, catalogue, preference, or staff identity data. Groq’s connectivity check does not enable browser search. A marker match confirms connectivity only; it does not validate extraction or publishing.</p>
                <p className="staff-ops-caveat">Each provider is reported separately. Gemini quota is shown only after Gemini returns quota details. Workers AI neurons are not estimated here; check Cloudflare for its account allocation and current consumption.</p>
              </section>
              </div>
              </details>
              <details className="staff-disclosure staff-automation-disclosure">
              <summary><span>Automation controls</span><span className="staff-disclosure-meta">{[operations.sourceCollectionEnabled, operations.telegramLinkingEnabled, operations.telegramDeliveryEnabled, operations.aiExtractionEnabled].filter(Boolean).length} of 4 active</span></summary>
              <section className="staff-ops-panel" aria-label="Feature availability">
                <div className="staff-ops-panel-title"><div><span className="staff-eyebrow">AUTOMATION STATE</span><h3>Current safeguards</h3></div></div>
                <div className="staff-feature-control"><FeatureStatus label="Source collection" enabled={operations.sourceCollectionEnabled} detail={!operations.sourceCollectionEnabled && operations.sourceCollectionConfiguredEnabled ? 'Deployment safety setting is off' : undefined} /><button type="button" onClick={() => void setSourceCollection(!operations.sourceCollectionConfiguredEnabled)} disabled={Boolean(busy)}>{operations.sourceCollectionConfiguredEnabled ? 'Pause' : 'Resume'}</button></div>
                <div className="staff-feature-control"><FeatureStatus label="Telegram opt-ins" enabled={operations.telegramLinkingEnabled} detail={!operations.telegramLinkingEnabled && operations.telegramLinkingConfiguredEnabled ? 'Service or retention gate is off' : 'Controls new private-chat setup; /stop remains available'} /><button type="button" onClick={() => void setTelegramLinking(!operations.telegramLinkingConfiguredEnabled)} disabled={Boolean(busy)}>{operations.telegramLinkingConfiguredEnabled ? 'Pause' : 'Resume'}</button></div>
                <div className="staff-feature-control"><FeatureStatus label="Telegram digest delivery" enabled={operations.telegramDeliveryEnabled} detail={!operations.telegramDeliveryEnabled && operations.telegramDeliveryConfiguredEnabled ? 'Deployment, credentials, URL or retention gate is off' : `${operations.telegramDelivery.queue.queuedDigests} queued · ${operations.telegramDelivery.queue.retryDigests} retry · ${operations.telegramDelivery.queue.uncertainDigests} uncertain`} /><button type="button" onClick={() => void setTelegramDelivery(!operations.telegramDeliveryConfiguredEnabled)} disabled={Boolean(busy)}>{operations.telegramDeliveryConfiguredEnabled ? 'Pause' : 'Resume'}</button></div>
                <div className="staff-feature-status"><div><b>Telegram queue</b><small>{operations.telegramDelivery.queue.pendingEvents} pending items · {operations.telegramDelivery.queue.blockedDigests} blocked · {operations.telegramDelivery.queue.sentToday} sent today</small></div></div>
                <div className="staff-feature-control"><FeatureStatus label="AI extraction" enabled={operations.aiExtractionEnabled} detail={!operations.aiExtractionEnabled && operations.aiExtractionConfiguredEnabled ? 'Deployment safety setting or provider configuration is off' : `Evidence-checked suggestions; OpenRouter free fallback ${operations.openRouterFallbackConfigured ? 'configured' : 'not configured'}`} /><button type="button" onClick={() => void setAiExtraction(!operations.aiExtractionConfiguredEnabled)} disabled={Boolean(busy)}>{operations.aiExtractionConfiguredEnabled ? 'Pause' : 'Resume'}</button></div>
                <FeatureStatus label="Cloudflare account metrics" enabled={false} detail="Check the Cloudflare dashboard for authoritative account usage" />
                <p className="staff-ops-caveat">Administrators can pause or resume optional automation here. Resume also requires its deployment safety setting. Provider limits are enforced by each provider.</p>
              </section>
              </details>
            </div>
            <details className="staff-disclosure staff-source-health">
              <summary><span>Source freshness</span><span className="staff-disclosure-meta">{operations.sources.length} sources</span></summary>
            <section className="staff-source-health-content" aria-labelledby="source-health-title">
              <div className="staff-ops-panel-title"><div><span className="staff-eyebrow">SOURCE REVIEW</span><h3 id="source-health-title">Latest checks by source</h3></div><span>{operations.sources.length} shown · up to 50</span></div>
              {operations.sources.length ? <div className="staff-source-health-list">{operations.sources.map(source => <article key={source.sourceId}>
                <div><b>{source.name}</b><small>{source.trustState} · {source.collectionEnabled ? `scheduled every ${source.cadenceMinutes ?? '—'} min` : 'collection disabled'}</small></div>
                <div><span className={`staff-health-dot ${source.latestRunState === 'succeeded' ? 'good' : source.latestRunState === 'failed' || source.latestRunState === 'blocked' ? 'warning' : ''}`} />{source.latestRunState ?? 'Not checked'}</div>
                <div><small>Last checked</small><span>{source.lastCheckedAt ? when(source.lastCheckedAt) : 'Never'}</span></div>
                <div>{source.latestFailureCode && <span className="staff-failure-code">{source.latestFailureCode}</span>}</div>
              </article>)}</div> : <div className="staff-empty staff-source-empty">No source records are configured.</div>}
            </section>
            </details>
          </>}
        </section>}

        {session.role === 'administrator' && activeSection === 'staff-playground' && <section id="staff-playground" className="staff-section staff-admin-section" aria-labelledby="playground-title">
          <div className="staff-section-head"><div><div className="staff-eyebrow">ADMINISTRATION</div><h2 id="playground-title" tabIndex={-1}>AI playground</h2></div></div>
          <PromptPlayground apiCall={api} />
        </section>}

        {session.role === 'administrator' && activeSection === 'staff-taxonomy' && <section id="staff-taxonomy" className="staff-section staff-admin-section" aria-labelledby="taxonomy-title">
          <div className="staff-section-head"><div><div className="staff-eyebrow">ADMINISTRATION</div><h2 id="taxonomy-title" tabIndex={-1}>Taxonomy</h2></div></div>
          <p className="staff-section-intro">AI may surface useful research terms that are not yet registered. Review each suggestion here; approved values become available across future research prompts, classification, filters, and staff editing.</p>
          <TaxonomySuggestionsPanel apiCall={api} onChanged={() => void load()} />
        </section>}

        {session.role === 'administrator' && activeSection === 'staff-weekly-tasks' && <WeeklyTaskMonitor apiCall={api} onOpenPlayground={(task) => {
          sessionStorage.setItem('oppserve-weekly-playground-task', JSON.stringify(task))
          navigateToSection('staff-playground')
        }} />}

        {session.role === 'administrator' && activeSection === 'staff-access' && <section id="staff-access" className="staff-section staff-admin-section" aria-labelledby="staff-title">
          <div className="staff-section-head"><div><div className="staff-eyebrow">ADMINISTRATION</div><h2 id="staff-title" tabIndex={-1}>Account roster</h2></div><span className="staff-count">{staff.length} accounts</span></div>
          <p className="staff-section-intro">Verified sign-in email appears here after each staff member signs in. Email is used only to identify staff accounts and is never sent to AI providers.</p>
          {staffAdminError && <div className="staff-inline-error" role="status">{staffAdminError}</div>}
          <form className="staff-add-form" onSubmit={event => void addStaff(event)}>
            <h3>Add a staff account</h3>
            <label>Oppserve account reference<input required value={newProviderSubject} onChange={event => setNewProviderSubject(event.target.value)} maxLength={255} autoComplete="off" /></label>
            <label>Role<select value={newRole} onChange={event => setNewRole(event.target.value as StaffRole)}><option value="editor">Editor</option><option value="administrator">Administrator</option></select></label>
            <button type="submit" disabled={busy === 'staff-form'}>{busy === 'staff-form' ? 'Saving…' : 'Add or restore access'}</button>
          </form>
          <div className="staff-roster" role="table" aria-label="Staff access list">
            <div className="staff-roster-head" role="row"><span role="columnheader">STAFF EMAIL</span><span role="columnheader">ROLE</span><span role="columnheader">STATUS</span><span role="columnheader">ACTION</span></div>
            {staff.map(member => <div className="staff-roster-row" role="row" key={member.staffPrincipalId}>
              <div role="cell"><span className="staff-roster-mobile-label">Staff email</span><strong className="staff-roster-email">{member.verifiedEmail ?? 'Not recorded yet'}</strong><details className="staff-roster-reference"><summary>Account reference</summary><code>{member.providerSubject}</code></details></div>
              <span role="cell"><span className="staff-roster-mobile-label">Role</span><span className="staff-roster-value">{member.active ? member.role : <em>{member.role}</em>}</span></span>
              <span role="cell"><span className="staff-roster-mobile-label">Status</span><span className="staff-roster-value"><i className={member.active ? 'staff-status-active' : 'staff-status-inactive'} />{member.active ? 'Active' : 'Inactive'}</span></span>
              <div role="cell" className="staff-row-actions">
                <span className="staff-roster-mobile-label">Actions</span>
                {member.active ? <><select aria-label={`Role for ${member.verifiedEmail ?? member.providerSubject}`} value={roleEdits[member.staffPrincipalId] ?? member.role} onChange={event => setRoleEdits(current => ({ ...current, [member.staffPrincipalId]: event.target.value as StaffRole }))}><option value="editor">Editor</option><option value="administrator">Administrator</option></select><button type="button" onClick={() => void updateStaff(member, { role: roleEdits[member.staffPrincipalId] ?? member.role })} disabled={busy === member.staffPrincipalId}>Save</button><button className="staff-revoke" type="button" onClick={() => void updateStaff(member, { active: false })} disabled={busy === member.staffPrincipalId}>Deactivate</button></> : <button type="button" onClick={() => void restoreStaff(member)} disabled={Boolean(busy)}>Restore</button>}
              </div>
            </div>)}
            {!staff.length && <div className="staff-empty staff-roster-empty">No staff accounts are provisioned yet.</div>}
          </div>
          <p className="staff-admin-note">At least one active administrator must always remain.</p>
        </section>}














      </>}

    </div>
  </main>
}

function ResourceMeter({ label, item, note }: { label: string; item: ResourceUse; note: string }) {
  return <div className="staff-resource-meter">
    <div className="staff-resource-label"><b>{label}</b><strong>{item.total.toLocaleString()} / {item.budget.toLocaleString()} · {item.percent}%</strong></div>
    <div className="staff-resource-track" role="img" aria-label={`${label}: ${item.percent}% used; straight-line pace projects ${item.projectedPercent}% by midnight UTC`}><span style={{ width: `${Math.min(100, item.percent)}%` }} /></div>
    <div className="staff-resource-note"><small>{note}</small><span className={`staff-mode staff-mode-${item.mode}`}>{item.mode.replace('_', ' ')}</span></div>
    <small className="staff-resource-reserve">{item.used.toLocaleString()} used · {item.reserved.toLocaleString()} reserved</small>
    <small className={`staff-resource-forecast${item.projectedPercent >= 85 ? ' staff-resource-forecast-risk' : item.projectedPercent >= 50 ? ' staff-resource-forecast-notice' : ''}`}>Straight-line pace estimate: {item.projectedTotal.toLocaleString()} by midnight UTC ({item.projectedPercent}% · {item.projectedMode.replace('_', ' ')})</small>
  </div>
}

function FeatureStatus({ label, enabled, detail }: { label: string; enabled: boolean; detail?: string }) {
  return <div className="staff-feature-status"><div><b>{label}</b>{detail && <small>{detail}</small>}</div><span className={enabled ? 'enabled' : 'disabled'}><i />{enabled ? 'On' : 'Off'}</span></div>
}

function ProviderCheckResult({ result }: { result: ProviderConnectivityResult }) {
  const stateCopy: Record<ProviderConnectivityResult['state'], string> = {
    not_configured: 'Not configured',
    connection_failure: 'Connection failure',
    authentication_failure: 'Authentication or permission failure',
    quota_or_rate_limit: 'Provider quota or rate limit',
    model_or_request_failure: 'Model or request failure',
    invalid_response: 'Invalid response; marker did not match',
    success: 'Success; fixed marker matched',
  }
  const configCopy: Record<ProviderConnectivityResult['configuration'], string> = {
    ready: 'Configuration ready',
    missing_key: 'API key not configured',
    missing_model: 'Model not configured',
    invalid_model: 'Configured model name is invalid',
  }
  return <small className={`staff-provider-check-result ${result.state === 'success' ? 'success' : result.state === 'not_configured' ? '' : 'warning'}`} role="status">
    Connectivity: {stateCopy[result.state]} · {configCopy[result.configuration]}
    {result.requestedModel ? ` · model ${result.requestedModel}` : ''}
    {result.httpStatus ? ` · HTTP ${result.httpStatus}` : ''}
    {` · ${when(result.checkedAt)}`}
  </small>
}
