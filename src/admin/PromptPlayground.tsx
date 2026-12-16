import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { researchAgentWorkflowPrompt, researchWorkflowPrompt } from '../domain/research-workflow-prompts.js'
import type { ActiveTaxonomy } from '../../worker/identity/taxonomy-registry.js'
import './PromptPlayground.css'

type PromptWorkflowResult = {
  provider: 'openrouter' | 'groq' | 'gemini' | 'cloudflare_workers_ai' | 'manual'
  requestedModel: string
  servedModel: string | null
  webSearchRequested: boolean
  response: string
  citations: Array<{ url: string; title: string | null; excerpt: string | null }>
  usage: { promptTokens: number | null; completionTokens: number | null; totalTokens: number | null; costUsd: number | null } | null
}

type ApiCall = <T>(path: string, init?: RequestInit) => Promise<T>
type InteractiveProvider = 'groq' | 'openrouter' | 'gemini' | 'cloudflare_workers_ai'
type StageId = 'discover' | 'qualify' | 'classify' | 'format' | 'enrich'
type Stage = { id: StageId; title: string; description: string; searches: boolean }
type ReviewItem = Record<string, unknown> & { title: string; organizer: string; sourceUrl: string }
type SavedReviewItem = { itemId: string; title: string; sourceUrl: string; status: string; opportunityId: string | null }
type WeeklyPlaygroundTask = { taskId: string; taskType: string; status?: string; leadTitle: string | null; stage: string; manualRequired: boolean; scope: string | null; prompt: string | null; result: string | null; citations: unknown[]; providerId?: string | null; requestedModelId?: string | null }
const workflowSessionKey = 'oppserve:research-workflow:v1'
const maxSavedStageTextChars = 1_000_000
const stages: Stage[] = [
  { id: 'discover', title: '1. Find leads', description: 'Search current and upcoming opportunities. Trusted sources guide the search but never limit it.', searches: true },
  { id: 'qualify', title: '2. Verify opportunities', description: 'Separate open now, opening later, and status unconfirmed. Remove only expired, closed, completed, or unverifiable leads.', searches: true },
  { id: 'classify', title: '3. Classify', description: 'Classify retained leads from evidence and preserve their application status.', searches: false },
  { id: 'format', title: '4. Create private drafts', description: 'Prepare each retained lead as a private draft. Nothing is published automatically.', searches: false },
]
const stageOrder = stages.map(stage => stage.id)

function asOfDate(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date())
}

function initialPrompt(id: StageId, previous: string, approved: string, date = asOfDate(), taxonomy?: Pick<ActiveTaxonomy, 'fields' | 'opportunityTypes' | 'opportunityTypeLabels' | 'participationFormats' | 'participationFormatLabels'>): string {
  return researchWorkflowPrompt(id, previous, approved, date, taxonomy)
}

function parseReviewItems(response: string | undefined): ReviewItem[] {
  if (!response) return []
  const source = response.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  try {
    const value: unknown = JSON.parse(source)
    if (!Array.isArray(value)) return []
    return value.flatMap((item): ReviewItem[] => {
      if (typeof item !== 'object' || item === null) return []
      const record = item as Record<string, unknown>
      if (typeof record.title !== 'string' || typeof record.organizer !== 'string' || typeof record.sourceUrl !== 'string') return []
      try { if (new URL(record.sourceUrl).protocol !== 'https:') return [] } catch { return [] }
      const normalized = { ...record }
      if (Array.isArray(record.evidence)) {
        const evidence = record.evidence.map(entry => {
          if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return entry
          const citation = entry as Record<string, unknown>
          if (!Object.prototype.hasOwnProperty.call(citation, 'URL')) return citation
          if (Object.prototype.hasOwnProperty.call(citation, 'url') && citation.url !== citation.URL) return null
          const { URL: uppercaseUrl, ...canonical } = citation
          return { ...canonical, url: canonical.url ?? uppercaseUrl }
        })
        if (evidence.some(entry => entry === null)) return []
        normalized.evidence = evidence
      }
      return [{ ...normalized, title: record.title, organizer: record.organizer, sourceUrl: record.sourceUrl }]
    }).slice(0, 30)
  } catch { return [] }
}

function safeTaskCitations(value: unknown): PromptWorkflowResult['citations'] {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    if (typeof item !== 'object' || item === null) return []
    const citation = item as Record<string, unknown>
    if (typeof citation.url !== 'string') return []
    try { if (new URL(citation.url).protocol !== 'https:') return [] } catch { return [] }
    return [{ url: citation.url, title: typeof citation.title === 'string' ? citation.title : null, excerpt: typeof citation.excerpt === 'string' ? citation.excerpt : null }]
  }).slice(0, 40)
}

function hasLegacyUppercaseEvidenceUrl(response: string | undefined): boolean {
  if (!response) return false
  try {
    const value: unknown = JSON.parse(response.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''))
    return Array.isArray(value) && value.some(item => typeof item === 'object' && item !== null &&
      Array.isArray((item as Record<string, unknown>).evidence) &&
      ((item as Record<string, unknown>).evidence as unknown[]).some(entry => typeof entry === 'object' && entry !== null &&
        Object.prototype.hasOwnProperty.call(entry, 'URL') && !Object.prototype.hasOwnProperty.call(entry, 'url')))
  } catch { return false }
}

function parseReviewItemsOutput(response: string): ReviewItem[] {
  const source = response.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  let value: unknown
  try { value = JSON.parse(source) } catch { throw new Error('invalid_review_items_output') }
  if (!Array.isArray(value)) throw new Error('invalid_review_items_output')
  const items = parseReviewItems(response)
  if (items.length !== value.length) throw new Error('invalid_review_items_output')
  return items
}

const externalFullWorkflowImportMarker = 'OPPSERVE_EXTERNAL_FULL_WORKFLOW_IMPORT\n'

function isFullAgentWorkflowPrompt(prompt: string): boolean {
  const asOfDate = prompt.match(/^Complete the Oppserve research workflow as of (\d{4}-\d{2}-\d{2})\./)?.[1]
  return Boolean(asOfDate && /^\d{4}-\d{2}-\d{2}$/.test(asOfDate) &&
    prompt.includes('## Stage 1 — Discover') && prompt.includes('## Stage 2 — Verify') &&
    prompt.includes('## Stage 3 — Classify') && prompt.includes('## Stage 4 — Prepare private drafts'))
}

function isFullWorkflowImportPrompt(prompt: string): boolean {
  return prompt.startsWith(externalFullWorkflowImportMarker) || isFullAgentWorkflowPrompt(prompt)
}

function parseApprovedItems(value: string): ReviewItem[] {
  try {
    const items: unknown = JSON.parse(value)
    if (!Array.isArray(items)) return []
    return items.filter((item): item is ReviewItem => typeof item === 'object' && item !== null &&
      typeof (item as Record<string, unknown>).title === 'string' && typeof (item as Record<string, unknown>).sourceUrl === 'string')
  } catch { return [] }
}

function compactApprovedItems(items: ReviewItem[]): ReviewItem[] {
  return items.map(item => ({
    title: item.title.slice(0, 240), organizer: item.organizer.slice(0, 180), sourceUrl: item.sourceUrl.slice(0, 2_048),
    eventDate: typeof item.eventDate === 'string' ? item.eventDate.slice(0, 80) : null,
    deadline: typeof item.deadline === 'string' ? item.deadline.slice(0, 80) : null,
    eligibility: typeof item.eligibility === 'string' ? item.eligibility.slice(0, 240) : null,
    fee: typeof item.fee === 'string' ? item.fee.slice(0, 160) : null,
    funding: typeof item.funding === 'string' ? item.funding.slice(0, 240) : null,
    locationMode: typeof item.locationMode === 'string' ? item.locationMode.slice(0, 24) : null,
    locationLabel: typeof item.locationLabel === 'string' ? item.locationLabel.slice(0, 160) : null,
    openState: typeof item.openState === 'string' ? item.openState.slice(0, 24) : null,
  }))
}

function readWorkflowSession(): { activeStage: StageId; runId: string | null; provider: InteractiveProvider; asOfDate: string; prompts: Partial<Record<StageId, string>>; results: Partial<Record<StageId, PromptWorkflowResult>>; approvedItems: string; knownOpportunities?: string; manualOutput: string; manualSourceLabel: string; fullWorkflowPrompt?: string; fullWorkflowPromptRunId?: string; taskContext?: WeeklyPlaygroundTask } | null {
  if (typeof window === 'undefined') return null
  try {
    const stored = window.sessionStorage.getItem(workflowSessionKey)
    const value = stored ? JSON.parse(stored) as Record<string, unknown> : {}
    const validStages: StageId[] = ['discover', 'qualify', 'classify', 'format', 'enrich']
    if (!validStages.includes(value.activeStage as StageId) && !window.sessionStorage.getItem('oppserve-weekly-playground-task')) return null
    const prompts = typeof value.prompts === 'object' && value.prompts !== null ? value.prompts as Partial<Record<StageId, string>> : {}
    const results = typeof value.results === 'object' && value.results !== null ? value.results as Partial<Record<StageId, PromptWorkflowResult>> : {}
    let taskContext: WeeklyPlaygroundTask | undefined
    let taskRunId: string | null = null
    try {
      const pending = window.sessionStorage.getItem('oppserve-weekly-playground-task')
      if (pending) {
        const task = JSON.parse(pending) as Record<string, unknown>
        const taskType = typeof task.taskType === 'string' ? task.taskType : ''
        const validStage = validStages.includes(task.stage as StageId) ? task.stage as StageId : null
        const inferredStage: StageId = validStage ?? (taskType === 'discover' ? 'discover' : taskType === 'verify' ? 'qualify' : taskType === 'classify' ? 'classify' : taskType === 'enrich' ? 'enrich' : 'format')
        if (typeof task.taskId === 'string') {
          taskRunId = typeof task.runId === 'string' ? task.runId : null
          taskContext = { taskId: task.taskId, taskType, status: typeof task.status === 'string' ? task.status : undefined, leadTitle: typeof task.leadTitle === 'string' ? task.leadTitle : null, stage: typeof task.stage === 'string' ? task.stage : inferredStage, manualRequired: task.manualRequired === true, scope: typeof task.scope === 'string' ? task.scope : null,
            prompt: typeof task.prompt === 'string' ? task.prompt : null, result: typeof task.result === 'string' ? task.result : null,
            citations: Array.isArray(task.citations) ? task.citations : [], providerId: typeof task.providerId === 'string' ? task.providerId : null,
            requestedModelId: typeof task.requestedModelId === 'string' ? task.requestedModelId : null }
        }
        window.sessionStorage.removeItem('oppserve-weekly-playground-task')
      }
    } catch { /* Ignore an invalid pending weekly task and restore the saved session. */ }
    return {
      activeStage: taskContext?.taskType === 'discover' ? taskContext.stage as StageId : value.activeStage as StageId,
      runId: taskRunId ?? (typeof value.runId === 'string' ? value.runId : null),
      provider: value.provider === 'gemini' || value.provider === 'openrouter' || value.provider === 'cloudflare_workers_ai' ? value.provider : 'groq',
      asOfDate: typeof value.asOfDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.asOfDate) ? value.asOfDate : asOfDate(),
      prompts: Object.fromEntries(validStages.flatMap(id => typeof prompts[id] === 'string' ? [[id, prompts[id]!]] : [])),
      results,
      approvedItems: typeof value.approvedItems === 'string' ? value.approvedItems : '',
      knownOpportunities: typeof value.knownOpportunities === 'string' ? value.knownOpportunities : '',
      manualOutput: typeof value.manualOutput === 'string' ? value.manualOutput : '',
      manualSourceLabel: typeof value.manualSourceLabel === 'string' ? value.manualSourceLabel.slice(0, 160) : '',
      fullWorkflowPrompt: typeof value.fullWorkflowPrompt === 'string' ? value.fullWorkflowPrompt : '',
      fullWorkflowPromptRunId: typeof value.fullWorkflowPromptRunId === 'string' ? value.fullWorkflowPromptRunId : '',
      taskContext,
    }
  } catch { return null }
}

function describePromptError(error: unknown): string {
  const code = error instanceof Error ? error.message : ''
  const details = error instanceof Error && typeof error === 'object' && 'details' in error
    ? (error as Error & { details?: { diagnostics?: Record<string, unknown> } }).details?.diagnostics
    : undefined
  if (code === 'search_requires_groq') return 'Oppserve rejected this stage result while saving it because live search was restricted to Groq. The provider may already have completed its request.'
  if (code === 'provider_output_truncated') return 'The model reached its output limit before completing the response. Oppserve did not save a partial result; split the work into smaller groups or try another model.'
  if (code === 'provider_prompt_too_large') return 'The complete prompt is over Oppserve’s 1,000,000-character request limit. Oppserve did not shorten it; split the work deliberately before sending it.'
  if (code === 'cloudflare_workers_ai_not_configured') return 'Cloudflare Workers AI is not available in this deployment.'
  if (code === 'cloudflare_web_search_not_enabled') return 'Cloudflare Web Search is not enabled. Its searches run through AI Gateway and are billed separately from the free daily Workers AI inference allocation.'
  if (code === 'cloudflare_web_search_pages_unavailable') return 'Cloudflare search returned results, but Oppserve could not open any source pages. Try another search provider or paste a complete result manually.'
  if (code === 'cloudflare_web_search_no_results') return 'Cloudflare Web Search did not find usable result pages for this task.'
  if (code === 'cloudflare_search_query_invalid') return 'Cloudflare Workers AI could not prepare a usable search query for this task.'
  if (code === 'cloudflare_web_search_failed') return 'Cloudflare Web Search could not complete the search. Check the AI Gateway search provider and its billing configuration.'
  if (code === 'cloudflare_prompt_too_large') return 'This prompt is larger than Cloudflare Workers AI accepts. Nothing was shortened; choose another provider or split the work deliberately.'
  if (code === 'invalid_request') {
    const details = error instanceof Error && typeof error === 'object' && 'details' in error
      ? (error as Error & { details?: { issues?: Array<{ path?: string; code?: string; keys?: string[] }> } }).details
      : undefined
    const issue = details?.issues?.[0]
    return issue?.path
      ? issue.keys?.length
        ? `Stage 4 could not be added to Drafts because “${issue.path}” contains unsupported key${issue.keys.length === 1 ? '' : 's'}: ${issue.keys.map(key => `“${key}”`).join(', ')}. The saved result is unchanged.`
        : `Stage 4 could not be added to Drafts because “${issue.path}” does not match the review format (${issue.code ?? 'invalid value'}). The saved result is unchanged.`
      : 'Stage 4 could not be added to Drafts because its data does not match the saved format. The saved result is unchanged.'
  }
  if (code === 'invalid_taxonomy') return 'Stage 4 used a field, interest, or participation format that Oppserve does not recognize. The saved result is unchanged.'
  if (code === 'invalid_lead_status') return 'Stage 4 paired an application status with a conflicting availability value. Correct the saved item and save it to Drafts again.'
  if (code === 'source_evidence_required') return 'Stage 4 needs an exact source quote matching each item’s excerpt before it can be saved to Drafts. The saved result is unchanged.'
  if (code === 'invalid_source_url') return 'Stage 4 included a source address that cannot be used safely. The saved result is unchanged.'
  if (code === 'item_not_in_saved_format_output') return 'A draft item did not match the saved Stage 4 result. The saved result is unchanged.'
  if (code === 'organizer_too_long') return 'A lead has an organizer label longer than the saved record allows. Oppserve could not shorten it without removing an organization name, so no lead was omitted silently.'
  if (code === 'workflow_stage_too_large') return 'This stage prompt or response is over Oppserve’s 1,000,000-character saved-text limit. Nothing was shortened; reduce the material deliberately or split it across stages before saving.'
  if (code === 'review_item_storage_rejected') return 'Oppserve could not create one of the Drafts because it exceeded a saved-data rule. The full Stage 4 response remains saved; correct the item before saving again.'
  if (code === 'database_unavailable' || code === 'database_error' || code === 'review_items_unavailable') return 'Drafts could not be reached after automatic retries. The Stage 4 result remains saved and Oppserve will retry the handoff when this run is opened again.'
  if (code === 'provider_request_failure' && details?.provider === 'groq') {
    const status = typeof details.httpStatus === 'number' ? `HTTP ${details.httpStatus}` : 'request error'
    const providerCode = typeof details.providerErrorCode === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(details.providerErrorCode) ? details.providerErrorCode : ''
    const parameter = typeof details.providerErrorParam === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(details.providerErrorParam) ? details.providerErrorParam : ''
    return `Groq rejected this request (${[status, providerCode, parameter ? `field ${parameter}` : ''].filter(Boolean).join(' · ')}). Check the request format and try again.`
  }
  if (code === 'groq_not_configured') return 'Groq is not configured in this deployment.'
  if (code === 'gemini_not_configured') return 'Gemini is not configured in this deployment.'
  if (code === 'openrouter_not_configured') return 'Groq failed and OpenRouter’s free fallback is not configured.'
  if (code === 'provider_timeout') return 'The provider did not return a response before the request timed out.'
  if (code === 'provider_connection_failure') return 'Oppserve received no HTTP response from the provider.'
  if (code === 'provider_authentication_failure') return 'The provider rejected its configured API key.'
  if (code === 'provider_rate_limited') {
    const provider = typeof details?.provider === 'string' ? details.provider : ''
    const providerName = provider === 'openrouter' ? 'OpenRouter' : provider === 'groq' ? 'Groq' : provider === 'gemini' ? 'Gemini' : provider === 'cloudflare_workers_ai' ? 'Cloudflare Workers AI' : 'The provider'
    const status = typeof details?.httpStatus === 'number' ? `HTTP ${details.httpStatus}` : ''
    const providerCode = typeof details?.providerErrorCode === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(details.providerErrorCode) ? details.providerErrorCode : ''
    const parameter = typeof details?.providerErrorParam === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(details.providerErrorParam) ? `field ${details.providerErrorParam}` : ''
    const providerMessage = typeof details?.providerErrorMessage === 'string' ? details.providerErrorMessage : ''
    const context = [status, providerCode, parameter].filter(Boolean).join(' · ')
    return `${providerName} blocked the request under its quota or rate limit${context ? ` (${context})` : ''}.${providerMessage ? ` Provider detail: ${providerMessage}` : ''} Wait for the provider limit to reset, then retry. Repeated failures require checking that provider account’s quota and rate limits.`
  }
  if (code === 'provider_payment_required') return 'The provider rejected this request because the account or selected route requires available credits.'
  if (code === 'provider_no_text') {
    const provider = typeof details?.provider === 'string' ? details.provider : ''
    const providerName = provider === 'openrouter' ? 'OpenRouter' : provider === 'groq' ? 'Groq' : provider === 'gemini' ? 'Gemini' : provider === 'cloudflare_workers_ai' ? 'Cloudflare Workers AI' : 'The provider'
    const model = typeof details?.servedModel === 'string' ? details.servedModel : ''
    const status = typeof details?.httpStatus === 'number' ? `HTTP ${details.httpStatus}` : ''
    const finishReason = typeof details?.finishReason === 'string' ? details.finishReason : ''
    const toolCallCount = typeof details?.toolCallCount === 'number' ? details.toolCallCount : 0
    const citationCount = typeof details?.citationCount === 'number' ? details.citationCount : 0
    const responseId = typeof details?.responseId === 'string' ? details.responseId : ''
    const reasons: string[] = []
    if (finishReason === 'length') reasons.push('The model hit its output-token limit before returning answer text.')
    else if (finishReason === 'tool_calls' || toolCallCount > 0) reasons.push('The response contains a tool call but no final answer text.')
    else if (details?.refusalPresent === true) reasons.push('The model marked the response as a refusal.')
    else reasons.push('The provider returned an empty or non-text answer.')
    if (citationCount > 0) reasons.push(`${citationCount} search citation${citationCount === 1 ? '' : 's'} arrived without answer text.`)
    const context = [provider, model, status, finishReason ? `finish reason ${finishReason}` : '', responseId ? `response ${responseId}` : ''].filter(Boolean).join(' · ')
    return `${providerName} completed the request, but Oppserve received no usable answer text. ${reasons.join(' ')}${context ? ` Details: ${context}.` : ''} Try the request again; if it repeats, share the response ID with support.`
  }
  if (code === 'provider_invalid_response') return 'The provider returned a response Oppserve could not read.'
  if (code === 'provider_request_failure') return 'The provider rejected or could not complete this request.'
  return 'The prompt request could not be completed.'
}

export default function PromptPlayground({ apiCall }: { apiCall: ApiCall }) {
  const [savedSession] = useState(readWorkflowSession)
  const [activeStage, setActiveStage] = useState<StageId>(savedSession?.activeStage ?? 'discover')
  const [selectedProvider, setSelectedProvider] = useState<InteractiveProvider>(savedSession?.provider ?? 'groq')
  const [runId, setRunId] = useState<string | null>(savedSession?.runId ?? null)
  const [taskContext, setTaskContext] = useState(savedSession?.taskContext ?? null)
  const [taskCompletion, setTaskCompletion] = useState('')
  const [taskPromptCopyStatus, setTaskPromptCopyStatus] = useState('')
  const [taskPromptCopyBusy, setTaskPromptCopyBusy] = useState(false)
  const [taskComplete, setTaskComplete] = useState(savedSession?.taskContext?.status === 'complete')
  const [taskManualResult, setTaskManualResult] = useState(savedSession?.taskContext?.result ?? '')
  const [taskCitations, setTaskCitations] = useState(() => safeTaskCitations(savedSession?.taskContext?.citations))
  const [taskResultProvider, setTaskResultProvider] = useState<'groq' | 'openrouter' | 'gemini' | 'cloudflare_workers_ai' | 'manual' | 'system'>(() => {
    const provider = savedSession?.taskContext?.providerId
    return provider === 'groq' || provider === 'openrouter' || provider === 'gemini' || provider === 'cloudflare_workers_ai' || provider === 'system' || provider === 'manual'
      ? provider : savedSession?.taskContext?.result ? 'manual' : 'groq'
  })
  const [taskResultModel, setTaskResultModel] = useState(savedSession?.taskContext?.requestedModelId ?? '')
  const [runAsOfDate, setRunAsOfDate] = useState(savedSession?.asOfDate ?? asOfDate())
  const [workflowRuns, setWorkflowRuns] = useState<Array<{ runId: string; asOfDate: string; createdAt: string; updatedAt: string; completedStages: StageId[]; trigger_type?: 'manual' | 'scheduled'; workflow_status?: string; last_error_code?: string | null }>>([])
  const [prompts, setPrompts] = useState<Record<StageId, string>>(() => ({
    discover: initialPrompt('discover', '', '', savedSession?.asOfDate), qualify: initialPrompt('qualify', '', '', savedSession?.asOfDate),
    classify: initialPrompt('classify', '', '', savedSession?.asOfDate), format: initialPrompt('format', '', '', savedSession?.asOfDate), enrich: initialPrompt('enrich', '', '', savedSession?.asOfDate),
    ...savedSession?.prompts,
  }))
  const [results, setResults] = useState<Partial<Record<StageId, PromptWorkflowResult>>>(savedSession?.results ?? {})
  const [approvedItems, setApprovedItems] = useState(savedSession?.approvedItems ?? '')
  const [knownOpportunities, setKnownOpportunities] = useState(savedSession?.knownOpportunities ?? '')
  const [activeTaxonomy, setActiveTaxonomy] = useState<Pick<ActiveTaxonomy, 'fields' | 'opportunityTypes' | 'opportunityTypeLabels' | 'participationFormats' | 'participationFormatLabels'> | undefined>()
  const [manualOutput, setManualOutput] = useState(savedSession?.manualOutput ?? '')
  const [manualSourceLabel, setManualSourceLabel] = useState(savedSession?.manualSourceLabel ?? '')
  const [fullWorkflowPrompt, setFullWorkflowPrompt] = useState(savedSession?.fullWorkflowPrompt ?? '')
  const [fullWorkflowPromptRunId, setFullWorkflowPromptRunId] = useState(savedSession?.fullWorkflowPromptRunId ?? '')
  const [copyStatus, setCopyStatus] = useState('')
  const [agentPromptCopyStatus, setAgentPromptCopyStatus] = useState('')
  const [agentPromptBusy, setAgentPromptBusy] = useState(false)
  const [enrichmentStatus, setEnrichmentStatus] = useState('')
  const [approvalPersisted, setApprovalPersisted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [autoRunning, setAutoRunning] = useState(false)
  const [workflowProgress, setWorkflowProgress] = useState('')
  const stopWorkflowRef = useRef(false)
  const [stopRequested, setStopRequested] = useState(false)
  const [reviewItems, setReviewItems] = useState<SavedReviewItem[]>([])
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/taxonomy', { signal: controller.signal, cache: 'no-store' }).then(async response => {
      if (!response.ok) return
      const payload = await response.json() as { fields?: ActiveTaxonomy['fields']; opportunityTypes?: string[]; opportunityTypeLabels?: Record<string, string>; participationFormats?: string[]; participationFormatLabels?: Record<string, string> }
      if (!Array.isArray(payload.fields) || !Array.isArray(payload.opportunityTypes) || !Array.isArray(payload.participationFormats)) return
      const taxonomy = { fields: payload.fields, opportunityTypes: payload.opportunityTypes, opportunityTypeLabels: payload.opportunityTypeLabels ?? {}, participationFormats: payload.participationFormats, participationFormatLabels: payload.participationFormatLabels ?? {} }
      setActiveTaxonomy(taxonomy)
      if (!savedSession?.prompts && Object.keys(savedSession?.results ?? {}).length === 0) {
        setPrompts({
          discover: initialPrompt('discover', '', knownOpportunities, runAsOfDate, taxonomy),
          qualify: initialPrompt('qualify', '', '', runAsOfDate, taxonomy),
          classify: initialPrompt('classify', '', '', runAsOfDate, taxonomy),
          format: initialPrompt('format', '', '', runAsOfDate, taxonomy),
          enrich: initialPrompt('enrich', '', '', runAsOfDate, taxonomy),
        })
      }
    }).catch(() => undefined)
    return () => controller.abort()
  }, [savedSession?.prompts, savedSession?.results, knownOpportunities, runAsOfDate])

  const persistReviewItems = useCallback(async (selectedRunId: string, response: string): Promise<SavedReviewItem[]> => {
    setApprovedItems('')
    setApprovalPersisted(false)
    setReviewItems([])
    const items = parseReviewItemsOutput(response)
    let reviewItems: SavedReviewItem[] | undefined
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const result = await apiCall<{ drafts?: Array<{ itemId: string; title: string; sourceUrl: string; opportunityId: string }>; failed?: Array<{ itemId: string; title: string; reason: string }>; rejected?: Array<{ title: string; reason: string }>; merged?: Array<{ title: string; sourceUrl: string; opportunityId: string; updatedFields: string[] }>; followUpsQueued?: number; followUpQueueWarning?: boolean; taxonomyWarnings?: Array<{ title: string; suggestedFields: string[]; suggestedTopics: string[]; suggestedFormats: string[]; suggestedOpportunityType?: string; captureFailed?: boolean }>; organizerWarnings?: Array<{ title: string; originalOrganizer: string; savedOrganizer: string }> }>(
          `/api/admin/research-workflow/runs/${selectedRunId}/review-items`,
          { method: 'POST', body: JSON.stringify({ items }) },
        )
        reviewItems = (result.drafts ?? []).map(item => ({ ...item, status: 'drafted' }))
        const messages = [
          result.merged?.length ? `${result.merged.length} matching card${result.merged.length === 1 ? '' : 's'} updated in place${result.merged.some(item => item.updatedFields.length) ? ` with ${[...new Set(result.merged.flatMap(item => item.updatedFields))].join(', ')}` : '; no supported missing details were found'}.` : '',
          result.failed?.length ? `${result.failed.length} lead${result.failed.length === 1 ? '' : 's'} could not be added to Drafts (${result.failed.map(item => item.reason).join(', ')}).` : '',
          result.rejected?.length ? `${result.rejected.length} lead${result.rejected.length === 1 ? '' : 's'} already exist and were not duplicated (${result.rejected.map(item => item.reason).join(', ')}).` : '',
          result.followUpsQueued ? `${result.followUpsQueued} promised future detail${result.followUpsQueued === 1 ? '' : 's'} queued for a later recheck.` : '',
          result.followUpQueueWarning ? 'Drafts were saved, but some promised future details could not be scheduled for rechecking; retry the task when service is available.' : '',
          result.taxonomyWarnings?.length ? `${result.taxonomyWarnings.some(item => item.captureFailed) ? 'Some taxonomy suggestions could not be saved; the drafts were retained, but retry taxonomy capture after the service is available. ' : 'Source-supported taxonomy terms that are not active were saved for staff review and will not activate automatically. '}${result.taxonomyWarnings.map(item => `${item.title}: ${[...item.suggestedFields, ...item.suggestedTopics, ...item.suggestedFormats, ...(item.suggestedOpportunityType ? [item.suggestedOpportunityType] : [])].join(', ')}`).join('; ')}.` : '',
          result.organizerWarnings?.length ? `Long organizer labels were compacted to fit saved records while keeping all organization names: ${result.organizerWarnings.map(item => `${item.title}: ${item.originalOrganizer} → ${item.savedOrganizer}`).join('; ')}.` : '',
        ].filter(Boolean)
        setEnrichmentStatus(messages.length
          ? `${result.drafts?.length ?? 0} private draft card${result.drafts?.length === 1 ? '' : 's'} ready. ${messages.join(' ')}`
          : `${result.drafts?.length ?? 0} private draft card${result.drafts?.length === 1 ? '' : 's'} ready. Open Drafts to investigate missing details with AI or publish when ready.`)
        break
      } catch (reason) {
        const status = typeof reason === 'object' && reason !== null && 'status' in reason ? Number(reason.status) : 0
        const retryable = status === 0 || status === 408 || status === 425 || status === 429 || status >= 500
        if (!retryable || attempt === 2) throw reason
        await new Promise(resolve => window.setTimeout(resolve, 350 * (attempt + 1)))
      }
    }
    if (!reviewItems) throw new Error('review_items_unavailable')
    setReviewItems(reviewItems)
    return reviewItems
  }, [apiCall])

  useEffect(() => {
    try { window.sessionStorage.setItem(workflowSessionKey, JSON.stringify({ activeStage, runId, provider: selectedProvider, asOfDate: runAsOfDate, prompts, results, approvedItems, knownOpportunities, manualOutput, manualSourceLabel, fullWorkflowPrompt, fullWorkflowPromptRunId })) } catch { /* Session storage may be disabled or full. */ }
  }, [activeStage, runId, selectedProvider, runAsOfDate, prompts, results, approvedItems, knownOpportunities, manualOutput, manualSourceLabel, fullWorkflowPrompt, fullWorkflowPromptRunId])

  useEffect(() => {
    let cancelled = false
    void apiCall<{ runs: Array<{ run_id: string; as_of_date: string; created_at: string; updated_at: string; completedStages: StageId[]; trigger_type?: 'manual' | 'scheduled'; workflow_status?: string; last_error_code?: string | null }> }>('/api/admin/research-workflow/runs')
      .then(({ runs }) => {
        if (cancelled) return
        setWorkflowRuns(runs.map(run => ({ runId: run.run_id, asOfDate: run.as_of_date, createdAt: run.created_at, updatedAt: run.updated_at, completedStages: run.completedStages, trigger_type: run.trigger_type, workflow_status: run.workflow_status, last_error_code: run.last_error_code })))
        if (!savedSession?.runId) return
        return apiCall<{ run: { run_id: string; as_of_date: string; last_error_code?: string | null }; approvedItems: Array<{ title: string; sourceUrl: string }>; approvedItemsInitialized: boolean; knownOpportunities: string; reviewItems: SavedReviewItem[]; stages: Array<{ stageId: StageId } & PromptWorkflowResult & { prompt: string }> }>(`/api/admin/research-workflow/runs/${savedSession.runId}`)
          .then(async ({ run, approvedItems: savedApprovals, approvedItemsInitialized, knownOpportunities: known, reviewItems: savedReviewItems, stages: savedStages }) => {
            if (cancelled) return
            const nextResults: Partial<Record<StageId, PromptWorkflowResult>> = {}
            const nextPrompts: Partial<Record<StageId, string>> = {}
            for (const saved of savedStages) {
              nextResults[saved.stageId] = {
                provider: saved.provider, requestedModel: saved.requestedModel, servedModel: saved.servedModel,
                webSearchRequested: saved.webSearchRequested, response: saved.response, citations: saved.citations, usage: saved.usage,
              }
              nextPrompts[saved.stageId] = saved.prompt
            }
            setRunId(savedSession.runId)
            setRunAsOfDate(run.as_of_date)
            setKnownOpportunities(known)
            setResults(nextResults)
            const savedFullWorkflowPrompt = savedStages.find(saved => saved.stageId === 'format' && saved.provider === 'manual' && isFullWorkflowImportPrompt(saved.prompt))?.prompt ?? ''
            setFullWorkflowPrompt(savedFullWorkflowPrompt)
            setFullWorkflowPromptRunId(savedFullWorkflowPrompt ? savedSession.runId! : '')
            let effectiveReviewItems = savedReviewItems
            const savedQueueError = run.last_error_code
            if (nextResults.format?.response) {
              const recoverLegacyEvidenceKey = savedQueueError === 'invalid_request' && hasLegacyUppercaseEvidenceUrl(nextResults.format.response)
              if (savedQueueError && !['database_error', 'database_unavailable', 'invalid_taxonomy'].includes(savedQueueError) && !recoverLegacyEvidenceKey) {
                setActiveStage('format'); setError(describePromptError(new Error(savedQueueError)))
              } else {
                try { effectiveReviewItems = await persistReviewItems(savedSession.runId!, nextResults.format.response) }
                catch (reason) { if (!cancelled) { setActiveStage('format'); setError(describePromptError(reason)) } }
              }
            }
            const formatted = parseReviewItems(nextResults.format?.response ?? '')
            const hydratedApprovals = compactApprovedItems(savedApprovals.flatMap(approved => {
              const reviewItem = effectiveReviewItems.find(candidate => candidate.status === 'accepted' && candidate.title === approved.title && candidate.sourceUrl === approved.sourceUrl)
              const item = formatted.find(candidate => candidate.title === approved.title && candidate.sourceUrl === approved.sourceUrl)
              return reviewItem && item ? [item] : []
            }))
            setReviewItems(effectiveReviewItems)
            setApprovedItems(JSON.stringify(hydratedApprovals, null, 2))
            setApprovalPersisted(approvedItemsInitialized && hydratedApprovals.length === savedApprovals.length)
            setPrompts({ discover: initialPrompt('discover', '', known, run.as_of_date), qualify: initialPrompt('qualify', '', '', run.as_of_date), classify: initialPrompt('classify', '', '', run.as_of_date), format: initialPrompt('format', '', '', run.as_of_date), enrich: initialPrompt('enrich', '', '', run.as_of_date), ...nextPrompts })
            if (savedSession.taskContext?.taskType === 'discover' && savedSession.taskContext.prompt && stageOrder.includes(savedSession.taskContext.stage as StageId)) {
              setPrompts(current => ({ ...current, [savedSession.taskContext!.stage as StageId]: savedSession.taskContext!.prompt! }))
            }
            setPrompts(current => ({ ...current, enrich: initialPrompt('enrich', '', JSON.stringify(hydratedApprovals), run.as_of_date) }))
          })
      })
      .catch(() => { if (!cancelled) setError('Saved research runs are temporarily unavailable.') })
    return () => { cancelled = true }
  }, [apiCall, persistReviewItems, savedSession])

  const stage = stages.find(item => item.id === activeStage) ?? stages[0]
  const dedicatedTaskMode = Boolean(taskContext && taskContext.taskType !== 'discover')
  const priorStage: Partial<Record<StageId, StageId>> = { qualify: 'discover', classify: 'qualify', format: 'classify' }
  const needed = priorStage[activeStage]
  const priorReady = !needed || Boolean(results[needed])
  const fullWorkflowImportAvailable = activeStage === 'format' && Boolean(runId)
  const selectedApprovedItems = parseApprovedItems(approvedItems)
  const enrichmentReady = activeStage !== 'enrich' || selectedApprovedItems.length > 0 && approvalPersisted
  const activeResult = results[activeStage]
  const activeResultProviderLabel = activeResult?.provider === 'manual' ? 'Entered manually' : activeResult?.provider === 'groq' ? 'Completed by Groq' : activeResult?.provider === 'gemini' ? 'Completed by Gemini' : activeResult?.provider === 'cloudflare_workers_ai' ? 'Completed by Cloudflare Workers AI' : 'Completed by OpenRouter'
  const activeResultModelLabel = activeResult?.servedModel ?? (activeResult?.provider === 'manual' ? 'External AI' : 'model not reported')

  function selectStage(id: StageId) {
    setActiveStage(id)
    const prior = id === 'qualify' ? results.discover?.response : id === 'classify' ? results.qualify?.response : id === 'format' ? results.classify?.response : ''
    setPrompts(current => ({ ...current, [id]: initialPrompt(id, prior ?? '', id === 'discover' ? knownOpportunities : approvedItems, runAsOfDate, activeTaxonomy) }))
    setError('')
  }

  function autoStagePrompt(id: StageId, previous: string) {
    const prompt = prompts[id]
    const marker: Partial<Record<StageId, string>> = {
      qualify: 'Discovery leads to verify:\n', classify: 'Verification results:\n', format: 'Classified candidates:\n',
    }
    const boundary = marker[id]
    if (boundary) {
      const index = prompt.lastIndexOf(boundary)
      if (index >= 0) return `${prompt.slice(0, index + boundary.length)}${previous.trim() || '[Complete the prior stage first.]'}`
    }
    return initialPrompt(id, previous, '', runAsOfDate, activeTaxonomy)
  }

  async function callProvider(provider: InteractiveProvider, prompt: string, webSearch: boolean) {
    return apiCall<PromptWorkflowResult>('/api/admin/operations/prompt-test', {
      method: 'POST', body: JSON.stringify({ provider, prompt, webSearch }),
    })
  }

  async function copyCurrentPrompt() {
    try {
      await navigator.clipboard.writeText(prompts[activeStage])
      setCopyStatus('Prompt copied.')
    } catch {
      setCopyStatus('Could not access the clipboard. Select and copy the prompt text above.')
    }
  }

  async function copyFullAgentPrompt() {
    if (!runId) {
      setAgentPromptCopyStatus('Start or choose a saved run before copying the full workflow prompt, so its external result can be saved back to that run.')
      return
    }
    setAgentPromptBusy(true)
    setAgentPromptCopyStatus('')
    try {
      const context = await apiCall<{ asOfDate: string; knownOpportunities: string; taxonomy?: Pick<ActiveTaxonomy, 'fields' | 'opportunityTypes' | 'opportunityTypeLabels' | 'participationFormats' | 'participationFormatLabels'> }>('/api/admin/research-workflow/agent-prompt-context')
      const prompt = researchAgentWorkflowPrompt(context.knownOpportunities, context.asOfDate, context.taxonomy)
      await navigator.clipboard.writeText(prompt)
      setRunAsOfDate(context.asOfDate)
      setKnownOpportunities(context.knownOpportunities)
      setFullWorkflowPrompt(prompt)
      setFullWorkflowPromptRunId(runId ?? '')
      setAgentPromptCopyStatus('Full agent workflow prompt copied with today’s date and current catalogue records.')
    } catch {
      setAgentPromptCopyStatus('Could not prepare or copy the full agent prompt. Check your connection and clipboard access, then try again.')
    } finally {
      setAgentPromptBusy(false)
    }
  }

  async function refreshWeeklyTaskContext() {
    if (!taskContext) throw new Error('weekly_task_context_missing')
    const result = await apiCall<{ tasks?: Array<WeeklyPlaygroundTask & { taskId: string }> }>('/api/admin/research-workflow/schedule')
    const freshTask = result.tasks?.find(task => task.taskId === taskContext.taskId)
    if (!freshTask?.prompt) throw new Error('weekly_task_prompt_unavailable')
    setTaskContext(freshTask)
    return freshTask
  }

  async function copyWeeklyTaskPrompt() {
    if (!taskContext) return
    setTaskPromptCopyBusy(true)
    setTaskPromptCopyStatus('')
    try {
      const freshTask = await refreshWeeklyTaskContext()
      await navigator.clipboard.writeText(freshTask.prompt!)
      setTaskPromptCopyStatus('Latest task prompt copied with the current records and JSON rules. Paste it into your external agent.')
    } catch {
      setTaskPromptCopyStatus('Could not refresh or copy the task prompt. Check your connection and clipboard access, then try again.')
    } finally {
      setTaskPromptCopyBusy(false)
    }
  }

  async function saveManualResult(importFullWorkflow = false) {
    const responseText = manualOutput.trim()
    const fullWorkflowImportReady = importFullWorkflow && activeStage === 'format' && Boolean(runId)
    const copiedFullPromptMatchesRun = Boolean(fullWorkflowPrompt && fullWorkflowPromptRunId === runId && isFullAgentWorkflowPrompt(fullWorkflowPrompt))
    const promptText = fullWorkflowImportReady
      ? copiedFullPromptMatchesRun ? fullWorkflowPrompt : `${externalFullWorkflowImportMarker}${prompts.format}`
      : prompts[activeStage]
    if (!runId || !responseText || busy || !promptText.trim() || (!priorReady && !fullWorkflowImportReady) || !enrichmentReady) return
    if (responseText.length > maxSavedStageTextChars || promptText.length > maxSavedStageTextChars) { setError(describePromptError(new Error('workflow_stage_too_large'))); return }
    if (fullWorkflowImportReady) {
      try { parseReviewItemsOutput(responseText) }
      catch { setError('Paste the complete JSON array returned by the full workflow prompt. The result has not been saved.'); return }
    }
    setBusy(true); setError(''); setWorkflowProgress('')
    const response: PromptWorkflowResult = {
      provider: 'manual', requestedModel: 'manual', servedModel: manualSourceLabel.trim() || 'External AI (manual)',
      webSearchRequested: false, response: responseText, citations: [], usage: null,
    }
    const currentIndex = stageOrder.indexOf(activeStage)
    let stageSaved = false
    try {
      await apiCall(`/api/admin/research-workflow/runs/${runId}/stages/${activeStage}`, {
        method: 'POST', body: JSON.stringify({ ...response, prompt: promptText }),
      })
      stageSaved = true
      if (fullWorkflowImportReady) setPrompts(current => ({ ...current, format: copiedFullPromptMatchesRun ? promptText : prompts.format }))
      setResults(current => {
        const next = { ...current, [activeStage]: response }
        for (const later of stageOrder.slice(currentIndex + 1)) delete next[later]
        return next
      })
      if (activeStage === 'format') {
        await persistReviewItems(runId, responseText)
        if (taskContext?.taskType === 'discover') await completeWeeklyTask(true)
      }
      else if (currentIndex < stageOrder.indexOf('format')) {
        setApprovedItems(''); setApprovalPersisted(false)
        setReviewItems([])
        setPrompts(current => ({ ...current, enrich: initialPrompt('enrich', '', '', runAsOfDate, activeTaxonomy) }))
      }
      setManualOutput('')
      setWorkflowRuns(current => current.map(run => run.runId === runId
        ? { ...run, updatedAt: new Date().toISOString(), completedStages: stageOrder.slice(0, currentIndex + 1).filter(id => id === activeStage || run.completedStages.includes(id)) }
        : run))
      if (activeStage === 'enrich') await applySavedEnrichment(runId)
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : ''
      const details = reason instanceof Error && 'details' in reason ? (reason as Error & { details?: { issues?: Array<{ path?: string; code?: string; keys?: string[] }> } }).details : undefined
      const issue = details?.issues?.[0]
      setError(code === 'invalid_review_items_output'
        ? 'Stage 4 must be a valid JSON array of review items. Your pasted text is still in the manual field.'
        : stageSaved && code === 'invalid_request'
          ? issue?.path
            ? issue.keys?.length
              ? `Stage 4 is saved, but Drafts rejected unsupported key${issue.keys.length === 1 ? '' : 's'} at “${issue.path}”: ${issue.keys.map(key => `“${key}”`).join(', ')}. Your pasted text is still here; correct the JSON and save again.`
              : `Stage 4 is saved, but Drafts rejected “${issue.path}” (${issue.code ?? 'invalid value'}). Your pasted text is still here; correct that field and save again.`
            : 'Stage 4 is saved, but Drafts rejected a field in the pasted JSON. Your text is still here; correct the JSON and save again.'
          : reason instanceof Error ? `Oppserve could not save the pasted result (${code}). Your text is still in the manual field; retry saving it.`
            : 'Oppserve could not save the pasted result. Your text is still in the manual field; retry saving it.')
    } finally { setBusy(false) }
  }

  async function applySavedEnrichment(selectedRunId: string, approvals = selectedApprovedItems) {
    setEnrichmentStatus('')
    try {
      if (!approvals.length) {
        setEnrichmentStatus('Select accepted review items before applying follow-up updates.')
        return
      }
      const result = await apiCall<{ applied: number; skipped: number; unmatched: number }>(
        `/api/admin/research-workflow/runs/${selectedRunId}/enrichment/apply`, { method: 'POST', body: '{}' },
      )
      if (!result.applied && result.unmatched) {
        setEnrichmentStatus(`${result.unmatched} accepted item${result.unmatched === 1 ? '' : 's'} could not be matched to an existing editorial draft. No draft was changed.`)
      } else if (!result.applied) {
        setEnrichmentStatus(`No supported missing details were found to add. ${result.skipped ? `${result.skipped} proposed update${result.skipped === 1 ? ' was' : 's were'} left unchanged. ` : ''}Drafts remain unchanged.`)
      } else {
        setEnrichmentStatus(`${result.applied} unverified update${result.applied === 1 ? '' : 's'} applied to draft details${result.skipped ? `; ${result.skipped} left unchanged` : ''}${result.unmatched ? `; ${result.unmatched} could not be matched to an editorial draft` : ''}. Review them in Editorial drafts before publication.`)
      }
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : ''
      setEnrichmentStatus(code === 'invalid_enrichment_output'
        ? 'Stage 5 is saved, but its response is not in the required JSON update format. Edit the prompt or paste a JSON response, then apply again.'
        : 'Stage 5 is saved, but Oppserve could not apply its updates. The draft remains unchanged; retry applying the saved response.')
    }
  }

  async function saveStageResult(stageId: StageId, prompt: string, response: PromptWorkflowResult, selectedRunId: string) {
    if (prompt.length > maxSavedStageTextChars || response.response.length > maxSavedStageTextChars) throw new Error('workflow_stage_too_large')
    const currentIndex = stageOrder.indexOf(stageId)
    await apiCall(`/api/admin/research-workflow/runs/${selectedRunId}/stages/${stageId}`, {
      method: 'POST', body: JSON.stringify({ ...response, prompt }),
    })
    setResults(current => {
      const next = { ...current, [stageId]: response }
      for (const later of stageOrder.slice(currentIndex + 1)) delete next[later]
      return next
    })
    if (stageId === 'format') {
      await persistReviewItems(selectedRunId, response.response)
      if (taskContext?.taskType === 'discover') await completeWeeklyTask(true)
    }
    else if (currentIndex < stageOrder.indexOf('format')) {
      setApprovedItems(''); setApprovalPersisted(false); setReviewItems([])
      setPrompts(current => ({ ...current, enrich: initialPrompt('enrich', '', '', runAsOfDate, activeTaxonomy) }))
    }
    setWorkflowRuns(current => current.map(run => run.runId === selectedRunId
      ? { ...run, updatedAt: new Date().toISOString(), completedStages: stageOrder.slice(0, currentIndex + 1).filter(id => id === stageId || run.completedStages.includes(id)) }
      : run))
  }

  async function requestStage(stageId: StageId, prompt: string) {
    const stageInfo = stages.find(item => item.id === stageId)!
    if (prompt.length > maxSavedStageTextChars) throw new Error('workflow_stage_too_large')
    try {
      return await callProvider(selectedProvider, prompt, stageInfo.searches)
    } catch (providerFailure) {
      if (!stageInfo.searches && selectedProvider === 'groq') {
        try { return await callProvider('openrouter', prompt, false) } catch { /* Continue to Cloudflare's free-quota inference fallback. */ }
      }
      if (selectedProvider !== 'cloudflare_workers_ai') {
        try { return await callProvider('cloudflare_workers_ai', prompt, stageInfo.searches) }
        catch (cloudflareFailure) {
          if (cloudflareFailure instanceof Error && cloudflareFailure.message === 'cloudflare_web_search_not_enabled') throw cloudflareFailure
        }
      }
      throw providerFailure
    }
  }

  async function runAllPromptStages() {
    if (!runId || busy || !prompts.discover.trim()) return
    setBusy(true); setAutoRunning(true); setError(''); setWorkflowProgress('')
    stopWorkflowRef.current = false
    setStopRequested(false)
    const firstIncomplete = stageOrder.slice(0, 4).findIndex(id => !results[id])
    const startAt = taskContext?.taskType === 'discover' ? firstIncomplete < 0 ? 3 : firstIncomplete : 0
    let previous = startAt > 0 ? results[stageOrder[startAt - 1]]?.response ?? '' : ''
    let completed = 0
    let runningStage = startAt + 1
    try {
      for (const stageId of stageOrder.slice(startAt, 4)) {
        if (stopWorkflowRef.current) break
        runningStage = stageOrder.indexOf(stageId) + 1
        setActiveStage(stageId)
        setWorkflowProgress(`Running stage ${runningStage} of 4…`)
        const prompt = stageId === stageOrder[startAt] ? prompts[stageId] : autoStagePrompt(stageId, previous)
        setPrompts(current => ({ ...current, [stageId]: prompt }))
        const response = await requestStage(stageId, prompt)
        await saveStageResult(stageId, prompt, response, runId)
        previous = response.response
        completed = runningStage
      }
      if (stopWorkflowRef.current) setWorkflowProgress(completed ? `Stopped after stage ${completed} of 4. Completed stages are saved.` : 'Stopped before the first stage.')
      else setWorkflowProgress('All four prompt stages are saved. Prepared items are in Drafts.')
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : ''
      setError(code === 'invalid_review_items_output'
        ? 'Stage 4 returned invalid JSON for Drafts. The response is saved; correct it manually before continuing.'
        : code ? `${describePromptError(reason)} (${code})` : describePromptError(reason))
      setWorkflowProgress(`Stopped during stage ${runningStage} of 4. Stages saved before the failure remain saved.`)
    } finally {
      setBusy(false); setAutoRunning(false); stopWorkflowRef.current = false; setStopRequested(false)
    }
  }

  function stopAfterCurrentStage() {
    stopWorkflowRef.current = true
    setStopRequested(true)
    setWorkflowProgress('Stopping after the current provider request…')
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!runId || !prompts[activeStage].trim() || busy || !priorReady || !enrichmentReady) return
    setBusy(true); setError(''); setWorkflowProgress('')
    try {
      const response = await requestStage(activeStage, prompts[activeStage])
      await saveStageResult(activeStage, prompts[activeStage], response, runId)
      if (activeStage === 'enrich') await applySavedEnrichment(runId)
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : ''
      setError(code === 'invalid_review_items_output'
        ? 'Stage 4 must return a valid JSON array of draft items. Its response is saved above; correct it manually before continuing.'
        : code ? `${describePromptError(reason)} (${code})` : describePromptError(reason))
    } finally { setBusy(false) }
  }

  async function startNewRun() {
    setBusy(true); setError('')
    try {
      const created = await apiCall<{ runId: string; asOfDate: string; createdAt: string; updatedAt: string; knownOpportunities: string }>('/api/admin/research-workflow/runs', { method: 'POST', body: '{}' })
      const nextPrompts: Record<StageId, string> = {
        discover: initialPrompt('discover', '', created.knownOpportunities, created.asOfDate, activeTaxonomy), qualify: initialPrompt('qualify', '', '', created.asOfDate, activeTaxonomy),
        classify: initialPrompt('classify', '', '', created.asOfDate, activeTaxonomy), format: initialPrompt('format', '', '', created.asOfDate, activeTaxonomy), enrich: initialPrompt('enrich', '', '', created.asOfDate, activeTaxonomy),
      }
      setRunId(created.runId); setKnownOpportunities(created.knownOpportunities); setActiveStage('discover'); setResults({}); setApprovedItems(''); setApprovalPersisted(false); setReviewItems([]); setManualOutput(''); setManualSourceLabel(''); setEnrichmentStatus(''); setWorkflowProgress(''); setPrompts(nextPrompts)
      setFullWorkflowPrompt(''); setFullWorkflowPromptRunId('')
      setRunAsOfDate(created.asOfDate)
      setWorkflowRuns(current => [{ ...created, completedStages: [] }, ...current])
    } catch { setError('Oppserve could not start a saved research run.') }
    finally { setBusy(false) }
  }

  async function loadRun(selectedRunId: string) {
    if (!selectedRunId || busy) return
    setBusy(true); setError(''); setEnrichmentStatus('')
    try {
      const { run, approvedItems: savedApprovals, approvedItemsInitialized, knownOpportunities: known, reviewItems: savedReviewItems, stages: savedStages } = await apiCall<{ run: { run_id: string; as_of_date: string; last_error_code?: string | null }; approvedItems: Array<{ title: string; sourceUrl: string }>; approvedItemsInitialized: boolean; knownOpportunities: string; reviewItems: SavedReviewItem[]; stages: Array<{ stageId: StageId } & PromptWorkflowResult & { prompt: string }> }>(`/api/admin/research-workflow/runs/${selectedRunId}`)
      const nextResults: Partial<Record<StageId, PromptWorkflowResult>> = {}
      const nextPrompts: Partial<Record<StageId, string>> = {}
      for (const saved of savedStages) {
        nextResults[saved.stageId] = { provider: saved.provider, requestedModel: saved.requestedModel, servedModel: saved.servedModel, webSearchRequested: saved.webSearchRequested, response: saved.response, citations: saved.citations, usage: saved.usage }
        nextPrompts[saved.stageId] = saved.prompt
      }
      const savedFullWorkflowPrompt = savedStages.find(saved => saved.stageId === 'format' && saved.provider === 'manual' && isFullWorkflowImportPrompt(saved.prompt))?.prompt ?? ''
      let effectiveReviewItems = savedReviewItems
      let reviewQueueRecoveryFailed = false
      if (nextResults.format?.response) {
        const savedQueueError = run.last_error_code
        if (savedQueueError && !['database_error', 'database_unavailable', 'invalid_taxonomy'].includes(savedQueueError)) {
          reviewQueueRecoveryFailed = true
          setActiveStage('format')
          setError(describePromptError(new Error(savedQueueError)))
        } else {
          try { effectiveReviewItems = await persistReviewItems(selectedRunId, nextResults.format.response) }
          catch (reason) { reviewQueueRecoveryFailed = true; setActiveStage('format'); setError(describePromptError(reason)) }
        }
      }
      const formatted = parseReviewItems(nextResults.format?.response ?? '')
      const hydratedApprovals = compactApprovedItems(savedApprovals.flatMap(approved => {
        const reviewItem = effectiveReviewItems.find(candidate => candidate.status === 'accepted' && candidate.title === approved.title && candidate.sourceUrl === approved.sourceUrl)
        const item = formatted.find(candidate => candidate.title === approved.title && candidate.sourceUrl === approved.sourceUrl)
        return reviewItem && item ? [item] : []
      }))
      const serializedApprovals = JSON.stringify(hydratedApprovals, null, 2)
      setRunId(selectedRunId); setRunAsOfDate(run.as_of_date); setKnownOpportunities(known); setResults(nextResults); setFullWorkflowPrompt(savedFullWorkflowPrompt); setFullWorkflowPromptRunId(savedFullWorkflowPrompt ? selectedRunId : ''); setReviewItems(effectiveReviewItems); setApprovedItems(serializedApprovals); setApprovalPersisted(approvedItemsInitialized && hydratedApprovals.length === savedApprovals.length); setPrompts({ discover: initialPrompt('discover', '', known, run.as_of_date, activeTaxonomy), qualify: initialPrompt('qualify', '', '', run.as_of_date, activeTaxonomy), classify: initialPrompt('classify', '', '', run.as_of_date, activeTaxonomy), format: initialPrompt('format', '', '', run.as_of_date, activeTaxonomy), ...nextPrompts, enrich: initialPrompt('enrich', '', serializedApprovals, run.as_of_date, activeTaxonomy) }); if (selectedRunId !== runId) setActiveStage(reviewQueueRecoveryFailed ? 'format' : 'discover')
    } catch { setError('Oppserve could not load that saved research run.') }
    finally { setBusy(false) }
  }

  function clearWorkflow() {
    const date = asOfDate()
    setActiveStage('discover'); setRunId(null); setRunAsOfDate(date); setKnownOpportunities('')
    setPrompts({ discover: initialPrompt('discover', '', '', date, activeTaxonomy), qualify: initialPrompt('qualify', '', '', date, activeTaxonomy), classify: initialPrompt('classify', '', '', date, activeTaxonomy), format: initialPrompt('format', '', '', date, activeTaxonomy), enrich: initialPrompt('enrich', '', '', date, activeTaxonomy) })
    setResults({}); setApprovedItems(''); setApprovalPersisted(false); setReviewItems([]); setManualOutput(''); setManualSourceLabel(''); setEnrichmentStatus(''); setWorkflowProgress(''); setError('')
    setFullWorkflowPrompt(''); setFullWorkflowPromptRunId('')
    try { window.sessionStorage.removeItem(workflowSessionKey) } catch { /* Session storage may be disabled. */ }
  }

  async function runWeeklyTaskPrompt() {
    if (!taskContext?.prompt || busy || taskComplete) return
    setBusy(true); setTaskCompletion('Running the scoped weekly task…')
    try {
      const freshTask = await refreshWeeklyTaskContext()
      const webSearch = !['classify', 'publish'].includes(taskContext.taskType)
      let result: PromptWorkflowResult
      try { result = await callProvider(selectedProvider, freshTask.prompt!, webSearch) }
      catch (error) {
        if (!webSearch && selectedProvider === 'groq') {
          try { result = await callProvider('openrouter', freshTask.prompt!, false) }
          catch { result = await callProvider('cloudflare_workers_ai', freshTask.prompt!, false) }
        } else if (selectedProvider !== 'cloudflare_workers_ai') {
          result = await callProvider('cloudflare_workers_ai', freshTask.prompt!, webSearch)
        } else throw error
      }
      setTaskManualResult(result.response)
      setTaskCitations(result.citations)
      setTaskResultProvider(result.provider)
      setTaskResultModel(result.servedModel ?? result.requestedModel)
      setTaskCompletion('Task result ready. Review it and its cited pages, then apply it below.')
    } catch (reason) {
      setTaskCompletion(`${describePromptError(reason)} You can paste a complete result below.`)
    } finally { setBusy(false) }
  }

  async function completeWeeklyTask(fromWorkflow = false) {
    if (!taskContext || busy && !fromWorkflow || taskComplete) return
    if (!['discover', 'publish'].includes(taskContext.taskType) && !taskManualResult.trim()) {
      setTaskCompletion('Add or run a task result before completing this task.')
      return
    }
    if (!fromWorkflow) setBusy(true)
    setTaskCompletion('Validating and saving the task…')
    try {
      const result = await apiCall<{ status: string; applied: number; mergedDuplicates: number; unresolvedDuplicates: number; unresolvedFindings: number; issues?: Array<{ kind?: string; title?: string; opportunityId?: string; reason?: string }> }>(
        `/api/admin/research-workflow/schedule/tasks/${encodeURIComponent(taskContext.taskId)}/complete`,
        { method: 'POST', body: JSON.stringify({
          ...(taskManualResult.trim() ? { result: taskManualResult } : {}),
          citations: taskCitations, provider: taskResultProvider, requestedModel: taskResultModel || undefined,
        }) },
      )
      setTaskComplete(true)
      const completionSummary = taskContext.taskType === 'publish'
        ? `Publication complete: ${result.applied} eligible draft${result.applied === 1 ? '' : 's'} published; ${result.unresolvedFindings} remain in Drafts.`
        : taskContext.taskType === 'classify'
          ? `Classification task complete: ${result.applied} card${result.applied === 1 ? '' : 's'} updated.`
          : `Task complete: ${result.applied} detail${result.applied === 1 ? '' : 's'} applied${result.mergedDuplicates ? `; ${result.mergedDuplicates} duplicate${result.mergedDuplicates === 1 ? '' : 's'} merged` : ''}.`
      const warnings = result.issues?.slice(0, 6).map(issue =>
        `${issue.title || issue.opportunityId || (issue.kind === 'duplicate' ? 'Duplicate check' : 'Finding')}: ${issue.reason || 'This finding was left unchanged.'}`) ?? []
      setTaskCompletion([completionSummary, ...(warnings.length ? ['Some findings were left unchanged:', ...warnings.map(item => `• ${item}`)] : [])].join('\n'))
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : ''
      const details = typeof reason === 'object' && reason !== null && 'details' in reason
        ? (reason as Error & { details?: { applied?: number; issues?: Array<{ kind?: string; title?: string; opportunityId?: string; reason?: string }> } }).details
        : undefined
      const issueText = details?.issues?.slice(0, 6).map(issue =>
        `${issue.title || issue.opportunityId || (issue.kind === 'duplicate' ? 'Duplicate check' : 'Finding')}: ${issue.reason || 'Could not be verified.'}`)
      setTaskCompletion(code.includes('task_findings_need_review')
        ? [`${details?.applied ? `${details.applied} verified detail${details.applied === 1 ? '' : 's'} saved. ` : ''}Some findings were left unchanged; fix the specific issues and retry.`, ...(issueText ?? [])].join('\n• ')
        : code.includes('invalid_task_result')
          ? ['The result does not match this task’s required JSON format. It is still here; correct the listed items and retry.', ...(issueText ?? [])].join('\n• ')
          : code.includes('discovery_stages_incomplete')
            ? 'Finish the remaining lead-finding stages before completing this weekly task.'
            : code ? `The task could not be completed (${code}). The result is still here; retry after correcting it.`
              : 'The task could not be completed. The result is still here; retry after correcting it.')
    } finally { if (!fromWorkflow) setBusy(false) }
  }

  return <section className="staff-prompt-playground" aria-labelledby="prompt-playground-title">
    <div className="staff-ops-panel-title">
      <div><span className="staff-eyebrow">{taskContext ? 'WEEKLY RESEARCH TASK' : 'PROMPT-LED RESEARCH'}</span><h3 id="prompt-playground-title">{taskContext ? 'Complete scheduled work' : 'Opportunity research workflow'}</h3></div>
      <div className="staff-workflow-title-actions">{taskContext
        ? <a href="#staff-weekly-tasks">Back to Weekly Tasks</a>
        : <><span>Scheduled runs use Groq · openai/gpt-oss-120b</span><button type="button" onClick={clearWorkflow} disabled={busy}>Close current run</button></>}</div>
    </div>
    {dedicatedTaskMode ? <div className="staff-weekly-task-workspace">
      <div className="staff-weekly-task-workspace-head">
        <span className="staff-eyebrow">WEEKLY TASK · {taskContext?.taskType.toUpperCase()}</span>
        <h4>{taskContext?.taskType === 'verify' ? 'Verify opportunity details' : taskContext?.taskType === 'refine' ? 'Research missing details' : taskContext?.taskType === 'classify' ? 'Review card classifications' : taskContext?.taskType === 'update' ? 'Check changes and duplicates' : taskContext?.taskType === 'publish' ? 'Run publication readiness gate' : 'Complete scheduled research'}</h4>
        <p>{taskContext?.scope ?? 'Use the task prompt and its supplied records to complete this focused task.'}</p>
        {taskContext?.status && <span className={`staff-weekly-task-state is-${taskContext.status.replace(/[^a-z0-9_-]/gi, '')}`}>{taskContext.status.replaceAll('_', ' ')}</span>}
      </div>
      {taskContext?.prompt && <details className="staff-weekly-task-prompt"><summary>Task instructions and records</summary><div className="staff-weekly-task-prompt-copy-row"><span>Complete prompt · ready to paste</span><button type="button" className="staff-weekly-task-copy" onClick={() => void copyWeeklyTaskPrompt()} disabled={taskPromptCopyBusy}>{taskPromptCopyBusy ? 'Copying…' : 'Copy prompt'}</button></div><pre>{taskContext.prompt}</pre>{taskPromptCopyStatus && <p className="staff-weekly-task-prompt-copy-status" role="status" aria-live="polite">{taskPromptCopyStatus}</p>}</details>}
      {!taskContext?.prompt && taskContext?.taskType !== 'publish' && <p className="staff-prompt-playground-error" role="status">The scheduled task has not produced its scoped prompt yet. Refresh Weekly Tasks after the task starts.</p>}
      {taskContext?.taskType !== 'publish' && <section className={`staff-weekly-task-manual${taskContext?.manualRequired ? ' is-required' : ''}`} aria-labelledby="staff-weekly-task-manual-title">
        <div><span className="staff-eyebrow">TASK RESULT</span><h5 id="staff-weekly-task-manual-title">{taskContext?.manualRequired ? 'Finish this task with a pasted result' : 'Paste or review an AI result'}</h5><p>{taskContext?.manualRequired ? 'This task needs a manual step. Copy the instructions above, run them in another AI, then paste its complete response here.' : 'You can run the task with AI below, or paste a complete response from another AI here. Review the result before saving.'}</p></div>
        <label htmlFor="staff-weekly-task-manual-result">Complete AI response</label>
        <textarea id="staff-weekly-task-manual-result" value={taskManualResult} onChange={event => { setTaskManualResult(event.target.value); setTaskCitations([]); setTaskResultProvider('manual'); setTaskResultModel('') }} rows={10} placeholder="Paste the complete JSON response from another AI here." disabled={busy || taskComplete} />
        {taskResultProvider === 'manual' && taskManualResult.trim() && <p className="staff-prompt-no-citations">Pasted citations are unverified. The server will leave factual changes untouched unless its linked-source checks confirm them.</p>}
        <button type="button" className="staff-weekly-task-apply" onClick={() => void completeWeeklyTask()} disabled={busy || taskComplete || !taskManualResult.trim()}>
          {taskComplete ? 'Task complete' : taskResultProvider === 'manual' ? 'Save manual result and complete' : taskContext?.taskType === 'classify' ? 'Apply reviewed classifications' : 'Apply result and complete task'}
        </button>
      </section>}
      {taskContext?.taskType !== 'publish' && <>
        <label htmlFor="staff-weekly-task-provider">AI model for this task</label>
        <select id="staff-weekly-task-provider" value={selectedProvider} onChange={event => setSelectedProvider(event.target.value as typeof selectedProvider)} disabled={busy || taskComplete}>
          <option value="groq">Groq · openai/gpt-oss-120b</option><option value="openrouter">OpenRouter · openrouter/free</option><option value="gemini">Gemini · gemini-3.5-flash-lite</option><option value="cloudflare_workers_ai">Cloudflare Workers AI · Qwen 3.8 27B</option>
        </select>
        <p className="staff-prompt-playground-cost-note">{taskContext?.taskType === 'classify' ? 'Text-only classification review; source facts are not searched or changed.' : 'This task uses live search. Cloudflare inference uses its free daily neuron allocation; Cloudflare Web Search uses AI Gateway billing and must be enabled for this account. Only findings with citations and quotes confirmed on the linked official source can change a card.'}</p>
        <button type="button" className="staff-weekly-task-run" onClick={() => void runWeeklyTaskPrompt()} disabled={busy || taskComplete || !taskContext?.prompt}>
          <svg aria-hidden="true" viewBox="0 0 20 20" focusable="false"><path d="M10 2.5 11.8 8.2 17.5 10l-5.7 1.8L10 17.5l-1.8-5.7L2.5 10l5.7-1.8L10 2.5Z"/><path d="m15.4 2 .8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2Z"/></svg>
          {busy && taskCompletion.startsWith('Running') ? 'Running task…' : taskContext?.manualRequired ? 'Retry task with AI' : 'Run this task with AI'}
        </button>
        {taskCitations.length > 0 && <div className="staff-weekly-task-citations"><strong>Search citations attached</strong><ul>{taskCitations.map(item => <li key={item.url}><a href={item.url} target="_blank" rel="noreferrer">{item.title || item.url}</a></li>)}</ul></div>}
      </>}
      <div className="staff-weekly-task-workspace-actions">
        {taskContext?.taskType === 'publish' && <button type="button" className="staff-weekly-task-apply" onClick={() => void completeWeeklyTask()} disabled={busy || taskComplete}>
          {taskComplete ? <svg aria-hidden="true" viewBox="0 0 20 20" focusable="false"><path d="m4.5 10.3 3.6 3.6 7.4-7.5"/></svg> : null}
          {taskComplete ? 'Publication complete' : 'Publish eligible drafts'}
        </button>}
        <a href="#staff-drafts" className="staff-weekly-task-drafts-link">Open Drafts <span aria-hidden="true">→</span></a>
      </div>
      {taskCompletion && <p className="staff-weekly-task-feedback" role="status">{taskCompletion}</p>}
    </div> : <>
    {taskContext?.taskType === 'discover' && <div className="staff-prompt-task-context" role="status"><strong>{taskContext.manualRequired ? 'Resume this lead-finding task' : 'Weekly lead finding'}</strong><span>{taskContext.scope ?? `Continue at ${taskContext.stage}`}</span>{taskContext.prompt && <details><summary>Current scheduled-stage instructions</summary><pre>{taskContext.prompt}</pre></details>}{taskCompletion && <span>{taskCompletion}</span>}</div>}
    <p className="staff-prompt-playground-intro">Run all four preparation stages with one click, or run a stage separately. Each completed stage is saved before the next begins. Stage 4 sends prepared items directly to Drafts; nothing is published automatically.</p>
    <div className="staff-workflow-run-controls">
      <div><label htmlFor="staff-workflow-run">Saved research run</label>
        <select id="staff-workflow-run" value={runId ?? ''} onChange={event => void loadRun(event.target.value)} disabled={busy}>
          <option value="">Choose a saved run…</option>
          {workflowRuns.map(run => <option key={run.runId} value={run.runId}>{run.asOfDate} · {run.trigger_type === 'scheduled' ? `Automatic · ${run.workflow_status}` : 'Manual'} · {run.completedStages.length}/{run.trigger_type === 'scheduled' ? 4 : 5} stages · {run.runId.slice(0, 8)}</option>)}
        </select>
      </div>
      <button type="button" onClick={() => void startNewRun()} disabled={busy}>{busy && !runId ? 'Starting…' : 'Start new run'}</button>
    </div>
    <div className="staff-workflow-automation-controls">
      <button type="button" onClick={() => void runAllPromptStages()} disabled={busy || !runId || !prompts.discover.trim()}>{autoRunning ? 'Running prompt workflow…' : 'Run all four prompt stages'}</button>
      {autoRunning && <button type="button" className="staff-workflow-stop" onClick={stopAfterCurrentStage} disabled={stopRequested}>Stop after this stage</button>}
      {workflowProgress && <p role="status" aria-live="polite">{workflowProgress}</p>}
    </div>
    {!runId && <p className="staff-prompt-playground-cost-note">Start a saved run before sending the first prompt. Responses are saved with the run and can be resumed later.</p>}
    <nav className="staff-workflow-steps" aria-label="Research workflow stages">
      {stages.map(item => <button type="button" key={item.id} className={item.id === activeStage ? 'active' : ''} onClick={() => selectStage(item.id)} disabled={busy}>
        <span>{item.title}</span><small>{results[item.id] ? results[item.id]?.provider === 'manual' ? 'Manual result' : 'Complete' : item.searches ? 'Live search' : 'Text inference'}</small>
      </button>)}
    </nav>
    <div className="staff-workflow-stage-summary"><strong>{stage.title}</strong><p>{stage.description}</p></div>
    {activeStage === 'enrich' && <>
      <label htmlFor="staff-workflow-approved-items">Drafts selected for follow-up</label>
      <textarea id="staff-workflow-approved-items" value={approvedItems} readOnly rows={4} placeholder="Draft items will appear here after a staff decision…" />
      <button type="button" className="staff-workflow-refresh" disabled={busy || !runId} onClick={() => runId && void loadRun(runId)}>Refresh review status</button>
      {selectedApprovedItems.length === 0 && <div className="staff-workflow-handoff-note"><p>Stage 4 saves each prepared item directly to Drafts. Open a draft and use <strong>Fill with AI</strong> for focused research on missing details. There is no separate review-queue step.</p><a href="#staff-drafts">Open Drafts</a></div>}
    </>}
    <form onSubmit={event => void submit(event)}>
      <label htmlFor="staff-workflow-provider">Model for this run</label>
      <select id="staff-workflow-provider" value={selectedProvider} onChange={event => setSelectedProvider(event.target.value as typeof selectedProvider)} disabled={busy}>
        <option value="groq">Groq · openai/gpt-oss-120b</option>
        <option value="openrouter">OpenRouter · openrouter/free</option>
        <option value="gemini">Gemini · gemini-3.5-flash-lite</option>
        <option value="cloudflare_workers_ai">Cloudflare Workers AI · Qwen 3.8 27B</option>
      </select>
      {selectedProvider === 'gemini' && <p className="staff-prompt-playground-cost-note">Gemini uses Google Search when this stage searches. Google may charge for grounding according to the project’s billing and quota.</p>}
      {selectedProvider === 'cloudflare_workers_ai' && <p className="staff-prompt-playground-cost-note">Cloudflare Workers AI inference uses the account’s free daily neuron allocation. Live search uses Cloudflare Web Search through AI Gateway, which is billed separately and must be enabled for this account.</p>}
      <div className="staff-workflow-prompt-label"><label htmlFor="staff-workflow-prompt">Stage prompt · editable</label><div className="staff-workflow-prompt-actions">
        <button type="button" onClick={() => void copyCurrentPrompt()}>Copy prompt</button>
        {activeStage === 'discover' && <button type="button" onClick={() => void copyFullAgentPrompt()} disabled={agentPromptBusy || !runId}>{agentPromptBusy ? 'Preparing…' : 'Copy full agent prompt'}</button>}
      </div></div>
      <textarea id="staff-workflow-prompt" value={prompts[activeStage]} onChange={event => setPrompts(current => ({ ...current, [activeStage]: event.target.value }))}
        rows={10} required />
      {copyStatus && <p className="staff-prompt-playground-cost-note" role="status">{copyStatus}</p>}
      {agentPromptCopyStatus && <p className="staff-prompt-playground-cost-note" role="status">{agentPromptCopyStatus}</p>}
      {!priorReady && !fullWorkflowImportAvailable && <p className="staff-prompt-playground-error" role="status">Run the previous stage first so its result can be checked here.</p>}
      {stage.searches && <p className="staff-prompt-playground-cost-note">Live search is required for this stage. Cloudflare search is available only when its AI Gateway billing route is enabled; if the selected provider fails, Oppserve also tries Cloudflare when configured.</p>}
      {!stage.searches && <p className="staff-prompt-playground-cost-note">If the selected provider cannot complete this text-only stage, Oppserve retries with Cloudflare Workers AI using its free daily inference allocation.</p>}
      <div className="staff-prompt-playground-controls">
        <span>{stage.searches ? `${selectedProvider === 'gemini' ? 'Gemini Google Search' : selectedProvider === 'groq' ? 'Groq browser search' : selectedProvider === 'openrouter' ? 'OpenRouter native search' : 'Cloudflare Web Search'} required` : `${selectedProvider === 'gemini' ? 'Gemini' : selectedProvider === 'groq' ? 'Groq' : selectedProvider === 'openrouter' ? 'OpenRouter' : 'Cloudflare Workers AI'} selected`}</span>
        <button type="submit" disabled={busy || !runId || !prompts[activeStage].trim() || !priorReady || !enrichmentReady}>{busy ? 'Waiting for provider…' : results[activeStage] ? 'Run stage again' : 'Run stage'}</button>
      </div>
    </form>
    <details className="staff-workflow-manual-entry">
      <summary>Enter result from another AI manually</summary>
      <p>{activeStage === 'format' && fullWorkflowImportAvailable
        ? 'Paste the final JSON array from the full-workflow prompt and use “Save full-workflow result” below. You do not need to copy the prompt again in this tab or recreate intermediate stage outputs. Oppserve will still run its usual Drafts checks; pasted citations remain unverified text.'
        : 'Copy the prompt above, run it in another AI, then paste its complete response here. Saving it replaces this stage’s result and enables the next stage. Pasted citations remain unverified text.'}</p>
      <label htmlFor="staff-workflow-manual-source">Model or source label <span>(optional)</span></label>
      <input id="staff-workflow-manual-source" value={manualSourceLabel} maxLength={160} onChange={event => setManualSourceLabel(event.target.value)} placeholder="For example, Gemini Advanced" />
      <label htmlFor="staff-workflow-manual-output">Pasted AI response</label>
      <textarea id="staff-workflow-manual-output" value={manualOutput} onChange={event => setManualOutput(event.target.value)} rows={8} placeholder={fullWorkflowImportAvailable && activeStage === 'format' ? 'Paste the final JSON array from the full workflow…' : 'Paste the output for this stage…'} />
      <div className="staff-prompt-playground-controls"><span>Saved as a manual result · no API call</span><button type="button" onClick={() => void saveManualResult()} disabled={busy || !runId || !manualOutput.trim() || !prompts[activeStage].trim() || !priorReady || !enrichmentReady}>{busy ? 'Saving…' : 'Save manual result'}</button></div>
      {activeStage === 'format' && <>
        <p className="staff-prompt-playground-cost-note">Use this action for the final JSON array produced by the full external workflow prompt. It works even when the external prompt was copied from another tab or session. Draft validation and duplicate checks still apply; internal AI runs still require the preceding stages.</p>
        <div className="staff-prompt-playground-controls"><span>{runId ? 'External full-workflow result' : 'Choose or start a saved run first'}</span><button type="button" onClick={() => void saveManualResult(true)} disabled={busy || !runId || !manualOutput.trim() || !enrichmentReady}>{busy ? 'Saving…' : 'Save full-workflow result'}</button></div>
      </>}
    </details>
    {error && <p className="staff-prompt-playground-error" role="alert">{error}</p>}
    {results[activeStage] && <div className="staff-prompt-playground-result" aria-live="polite">
      <div className="staff-prompt-result-meta">
        <span>{activeResultProviderLabel} · {activeResultModelLabel}</span>
        {results[activeStage]?.usage && <span>{results[activeStage]?.usage?.totalTokens === null ? 'Token usage not reported' : `${results[activeStage]?.usage?.totalTokens?.toLocaleString()} tokens`}{results[activeStage]?.usage?.costUsd === null ? '' : ` · $${results[activeStage]?.usage?.costUsd?.toFixed(6)} reported`}</span>}
      </div>
      <pre>{results[activeStage]?.response}</pre>
      {activeResult?.provider === 'manual' && <p className="staff-prompt-no-citations">This response was pasted manually. Any citations in its text have not been separated or independently checked by Oppserve.</p>}
      {activeStage === 'format' && <div className="staff-workflow-review-items">
        <div><h4>Private drafts</h4><p>Every prepared lead is sent directly to Drafts. Open a card there to use its focused “Fill with AI” search for missing information. Drafts stay private until staff publishes them.</p><a href="#staff-drafts">Open Drafts</a></div>
        {reviewItems.length === 0 && <p>No drafts have been created from this stage yet. Save the stage again to retry any incomplete handoff.</p>}
        {reviewItems.map(item => <div key={item.itemId}><strong>{item.title}</strong><small>{item.sourceUrl} · private draft</small></div>)}
        {enrichmentStatus && <p role="status">{enrichmentStatus}</p>}
      </div>}
      {results[activeStage]?.webSearchRequested && results[activeStage]?.citations.length === 0 && <p className="staff-prompt-no-citations">No structured source citations were returned with this response. Treat its claims as unverified.</p>}
      {!!results[activeStage]?.citations.length && <div className="staff-prompt-citations"><h4>Sources returned by the provider</h4>
        <ol>{results[activeStage]?.citations.map(citation => <li key={citation.url}><a href={citation.url} target="_blank" rel="noreferrer">{citation.title || citation.url}</a>{citation.excerpt && <p>{citation.excerpt}</p>}</li>)}</ol>
      </div>}
      {activeStage === 'format' && <p className="staff-prompt-playground-cost-note">The AI research action is available inside each draft, where its search can focus on one opportunity and its missing details.</p>}
    </div>}
    </>}
  </section>
}
