import { z } from 'zod'
import { fields, opportunityTypes, participationFormats } from '../../src/domain/taxonomy.js'
import { compactOrganizerLabel } from '../../src/domain/organizer.js'
import { researchWorkflowPrompt } from '../../src/domain/research-workflow-prompts.js'
import { draftPromptWorkflowItems } from './prompt-workflow-review-store.js'

type ScheduledStage = 'discover' | 'qualify' | 'classify' | 'format'
type WorkflowEnv = {
  CATALOGUE_DB?: D1Database
  GROQ_API_KEY?: string
  OPENROUTER_API_KEY?: string
  GEMINI_API_KEY?: string
  GEMINI_URL_CONTEXT_MODEL?: string
  AI?: Ai
}
type ProviderResult = {
  provider: 'groq' | 'gemini' | 'openrouter' | 'cloudflare_workers_ai'
  requestedModel: string
  servedModel: string | null
  webSearchRequested: boolean
  response: string
  citations: Array<{ url: string; title: string | null; excerpt: string | null }>
  usage: { promptTokens: number | null; completionTokens: number | null; totalTokens: number | null; costUsd: number | null } | null
}

const stageOrder: ScheduledStage[] = ['discover', 'qualify', 'classify', 'format']
const modelByProvider = { groq: 'openai/gpt-oss-120b' } as const
const OPENROUTER_FREE_MODEL = 'openrouter/free'
const CLOUDFLARE_FREE_QUOTA_MODEL = '@cf/qwen/qwen3.8-27b'
const CLOUDFLARE_MAX_PROMPT_BYTES = 20_000

function dateInCairo(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
}

function promptFor(stage: ScheduledStage, previous: string, date: string): string {
  return researchWorkflowPrompt(stage, previous, '', date)
}

function citationsFrom(message: Record<string, unknown>): ProviderResult['citations'] {
  if (!Array.isArray(message.annotations)) return []
  return message.annotations.flatMap(annotation => {
    if (typeof annotation !== 'object' || annotation === null) return []
    const item = annotation as Record<string, unknown>
    const citation = typeof item.url_citation === 'object' && item.url_citation !== null ? item.url_citation as Record<string, unknown> : item
    if (typeof citation.url !== 'string') return []
    try {
      const url = new URL(citation.url)
      if (url.protocol !== 'https:') return []
      return [{ url: url.toString(), title: typeof citation.title === 'string' ? citation.title.slice(0, 300) : null, excerpt: null }]
    } catch { return [] }
  }).slice(0, 40)
}

async function requestProvider(env: WorkflowEnv, provider: 'groq' | 'gemini', prompt: string, webSearch: boolean): Promise<ProviderResult> {
  if (provider === 'gemini') {
    if (webSearch) throw new Error('gemini_search_not_allowed_for_scheduled_stage')
    const apiKey = env.GEMINI_API_KEY?.trim()
    if (!apiKey) throw new Error('gemini_not_configured')
    const model = env.GEMINI_URL_CONTEXT_MODEL?.trim() || 'gemini-3.5-flash-lite'
    let response: Response
    try {
      response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 8_192 } }),
        signal: AbortSignal.timeout(120_000),
      })
    } catch (error) {
      throw new Error(error instanceof Error && error.name === 'TimeoutError' ? 'provider_timeout' : 'provider_connection_failure')
    }
    let payload: unknown
    try { payload = await response.json() as unknown } catch { payload = null }
    if (!response.ok) throw new Error(`provider_http_${response.status}`)
    if (typeof payload !== 'object' || payload === null) throw new Error('provider_invalid_response')
    const body = payload as Record<string, unknown>
    const candidates = Array.isArray(body.candidates) ? body.candidates : []
    const candidate = typeof candidates[0] === 'object' && candidates[0] !== null ? candidates[0] as Record<string, unknown> : null
    if (candidate?.finishReason === 'MAX_TOKENS') throw new Error('provider_output_truncated')
    const content = typeof candidate?.content === 'object' && candidate.content !== null ? candidate.content as Record<string, unknown> : null
    const parts = Array.isArray(content?.parts) ? content.parts : []
    const text = parts.flatMap(part => typeof part === 'object' && part !== null && typeof (part as Record<string, unknown>).text === 'string'
      ? [(part as Record<string, unknown>).text as string] : []).join('')
    if (!text.trim()) throw new Error('provider_no_text')
    const usage = typeof body.usageMetadata === 'object' && body.usageMetadata !== null ? body.usageMetadata as Record<string, unknown> : null
    return {
      provider, requestedModel: model, servedModel: model, webSearchRequested: false,
      response: text, citations: [],
      usage: usage ? {
        promptTokens: Number.isSafeInteger(usage.promptTokenCount) ? usage.promptTokenCount as number : null,
        completionTokens: Number.isSafeInteger(usage.candidatesTokenCount) ? usage.candidatesTokenCount as number : null,
        totalTokens: Number.isSafeInteger(usage.totalTokenCount) ? usage.totalTokenCount as number : null,
        costUsd: null,
      } : null,
    }
  }
  const apiKey = env.GROQ_API_KEY
  if (!apiKey) throw new Error(`${provider}_not_configured`)
  const model = modelByProvider.groq
  let response: Response
  try {
    response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        max_completion_tokens: 8_192,
        ...(webSearch ? { reasoning_effort: 'low', tools: [{ type: 'browser_search' }], tool_choice: 'required' } : {}),
      }),
      signal: AbortSignal.timeout(120_000),
    })
  } catch (error) {
    throw new Error(error instanceof Error && error.name === 'TimeoutError' ? 'provider_timeout' : 'provider_connection_failure')
  }
  let payload: unknown
  try { payload = await response.json() as unknown } catch { payload = null }
  if (!response.ok) throw new Error(`provider_http_${response.status}`)
  if (typeof payload !== 'object' || payload === null) throw new Error('provider_invalid_response')
  const body = payload as Record<string, unknown>
  const choices = Array.isArray(body.choices) ? body.choices : []
  const first = typeof choices[0] === 'object' && choices[0] !== null ? choices[0] as Record<string, unknown> : null
  if (first?.finish_reason === 'length') throw new Error('provider_output_truncated')
  const message = typeof first?.message === 'object' && first.message !== null ? first.message as Record<string, unknown> : null
  const rawContent = message?.content
  const content = typeof rawContent === 'string' ? rawContent : Array.isArray(rawContent)
    ? rawContent.flatMap(part => typeof part === 'object' && part !== null && typeof (part as Record<string, unknown>).text === 'string' ? [(part as Record<string, unknown>).text as string] : []).join('') : ''
  if (!content.trim()) throw new Error('provider_no_text')
  const usage = typeof body.usage === 'object' && body.usage !== null ? body.usage as Record<string, unknown> : null
  return {
    provider, requestedModel: model, servedModel: typeof body.model === 'string' ? body.model.slice(0, 160) : null,
    webSearchRequested: webSearch, response: content, citations: citationsFrom(message ?? {}),
    usage: usage ? {
      promptTokens: Number.isSafeInteger(usage.prompt_tokens) ? usage.prompt_tokens as number : null,
      completionTokens: Number.isSafeInteger(usage.completion_tokens) ? usage.completion_tokens as number : null,
      totalTokens: Number.isSafeInteger(usage.total_tokens) ? usage.total_tokens as number : null,
      costUsd: typeof usage.cost === 'number' && Number.isFinite(usage.cost) ? usage.cost : null,
    } : null,
  }
}

/** OpenRouter's free-model router is used only for text-only stages: its search tool can use separately billed engines. */
async function requestOpenRouterFree(env: WorkflowEnv, prompt: string, webSearch = false): Promise<ProviderResult> {
  const apiKey = env.OPENROUTER_API_KEY?.trim()
  if (!apiKey) throw new Error('openrouter_not_configured')
  let response: Response
  try {
    response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'HTTP-Referer': 'https://oppserve.pages.dev',
        'X-Title': 'Oppserve Scheduled Research Workflow',
      },
      body: JSON.stringify({
        model: OPENROUTER_FREE_MODEL,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 8_192,
        ...(webSearch ? {
          max_tool_calls: 3,
          tool_choice: 'required',
          tools: [{ type: 'openrouter:web_search', parameters: { engine: 'native', max_results: 5, max_uses: 3, max_total_results: 12 } }],
        } : {}),
        provider: { allow_fallbacks: false, max_price: { prompt: 0, completion: 0, ...(webSearch ? { request: 0 } : {}) } },
      }),
      signal: AbortSignal.timeout(120_000),
    })
  } catch (error) {
    throw new Error(error instanceof Error && error.name === 'TimeoutError' ? 'provider_timeout' : 'provider_connection_failure')
  }
  let payload: unknown
  try { payload = await response.json() as unknown } catch { payload = null }
  if (!response.ok) throw new Error(`provider_http_${response.status}`)
  if (typeof payload !== 'object' || payload === null) throw new Error('provider_invalid_response')
  const body = payload as Record<string, unknown>
  const choices = Array.isArray(body.choices) ? body.choices : []
  const first = typeof choices[0] === 'object' && choices[0] !== null ? choices[0] as Record<string, unknown> : null
  if (first?.finish_reason === 'length') throw new Error('provider_output_truncated')
  const message = typeof first?.message === 'object' && first.message !== null ? first.message as Record<string, unknown> : null
  const rawContent = message?.content
  const content = typeof rawContent === 'string' ? rawContent : Array.isArray(rawContent)
    ? rawContent.flatMap(part => typeof part === 'object' && part !== null && typeof (part as Record<string, unknown>).text === 'string' ? [(part as Record<string, unknown>).text as string] : []).join('') : ''
  if (!content.trim()) throw new Error('provider_no_text')
  const usage = typeof body.usage === 'object' && body.usage !== null ? body.usage as Record<string, unknown> : null
  return {
    provider: 'openrouter', requestedModel: OPENROUTER_FREE_MODEL,
    servedModel: typeof body.model === 'string' ? body.model.slice(0, 160) : null,
    webSearchRequested: webSearch, response: content, citations: webSearch ? citationsFrom(message ?? {}) : [],
    usage: usage ? {
      promptTokens: Number.isSafeInteger(usage.prompt_tokens) ? usage.prompt_tokens as number : null,
      completionTokens: Number.isSafeInteger(usage.completion_tokens) ? usage.completion_tokens as number : null,
      totalTokens: Number.isSafeInteger(usage.total_tokens) ? usage.total_tokens as number : null,
      costUsd: typeof usage.cost === 'number' && Number.isFinite(usage.cost) ? usage.cost : null,
    } : null,
  }
}

/** Final text-only fallback. No gateway or third-party provider is configured on this binding. */
async function requestCloudflareFreeQuota(env: WorkflowEnv, prompt: string): Promise<ProviderResult> {
  if (!env.AI) throw new Error('cloudflare_workers_ai_not_configured')
  if (new TextEncoder().encode(prompt).byteLength > CLOUDFLARE_MAX_PROMPT_BYTES) throw new Error('cloudflare_prompt_too_large')
  let raw: unknown
  try {
    const run = env.AI.run as unknown as (model: string, input: Record<string, unknown>) => Promise<unknown>
    raw = await run.call(env.AI, CLOUDFLARE_FREE_QUOTA_MODEL, {
      messages: [{ role: 'user', content: prompt }],
      temperature: 0,
      max_completion_tokens: 8_192,
      reasoning_effort: 'low',
    })
  } catch (error) {
    const details = error && typeof error === 'object' ? error as Record<string, unknown> : {}
    const errorCode = String(details.code ?? details.cause ?? '')
    if (errorCode.includes('3036')) throw new Error('cloudflare_workers_ai_quota_exhausted')
    throw new Error('cloudflare_workers_ai_request_failed')
  }
  if (typeof raw !== 'object' || raw === null) throw new Error('provider_invalid_response')
  const body = raw as Record<string, unknown>
  const choices = Array.isArray(body.choices) ? body.choices : []
  const first = typeof choices[0] === 'object' && choices[0] !== null ? choices[0] as Record<string, unknown> : null
  if (first?.finish_reason === 'length') throw new Error('provider_output_truncated')
  const message = typeof first?.message === 'object' && first.message !== null ? first.message as Record<string, unknown> : null
  const rawContent = message?.content ?? body.response
  const content = typeof rawContent === 'string' ? rawContent : ''
  if (!content.trim()) throw new Error('provider_no_text')
  const usage = typeof body.usage === 'object' && body.usage !== null ? body.usage as Record<string, unknown> : null
  return {
    provider: 'cloudflare_workers_ai', requestedModel: CLOUDFLARE_FREE_QUOTA_MODEL,
    servedModel: CLOUDFLARE_FREE_QUOTA_MODEL, webSearchRequested: false,
    response: content, citations: [],
    usage: usage ? {
      promptTokens: Number.isSafeInteger(usage.prompt_tokens) ? usage.prompt_tokens as number : null,
      completionTokens: Number.isSafeInteger(usage.completion_tokens) ? usage.completion_tokens as number : null,
      totalTokens: Number.isSafeInteger(usage.total_tokens) ? usage.total_tokens as number : null,
      costUsd: null,
    } : null,
  }
}

async function requestTextStageWithFallback(env: WorkflowEnv, prompt: string): Promise<ProviderResult> {
  let lastError: unknown
  for (const request of [
    () => requestProvider(env, 'gemini', prompt, false),
    () => requestProvider(env, 'groq', prompt, false),
    () => requestOpenRouterFree(env, prompt),
    () => requestCloudflareFreeQuota(env, prompt),
  ]) {
    try { return await request() } catch (error) { lastError = error }
  }
  throw lastError instanceof Error ? lastError : new Error('scheduled_stage_failed')
}

const formattedItemSchema = z.object({
  title: z.string().trim().min(4).max(240), organizer: z.string().trim().min(2).max(240),
  opportunityType: z.enum(opportunityTypes).optional(), summary: z.string().trim().min(30).max(1_200),
  locationMode: z.enum(['in_person', 'online', 'hybrid', 'unknown']).optional(), locationLabel: z.string().trim().min(1).max(160).optional(),
  openState: z.enum(['open', 'closed', 'unknown']).optional(), leadStatus: z.enum(['open_now', 'opening_later', 'status_unconfirmed']).optional(), eventDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(), deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  costSupport: z.object({ state: z.enum(['confirmed', 'unknown', 'not_found', 'unclear', 'conflicting', 'not_applicable']), coverage: z.enum(['full', 'partial', 'unknown']), summary: z.string().trim().min(1).max(1_000) }).strict().optional(),
  fields: z.array(z.string().trim().min(2).max(70)).max(fields.length).optional(), topics: z.array(z.string().trim().min(2).max(70)).max(36).optional(),
  formats: z.array(z.string().trim().min(2).max(70)).max(12).optional(), sourceUrl: z.string().url().max(2_048), excerpt: z.string().trim().min(1).max(2_000),
  evidence: z.array(z.object({ field: z.string().max(80), quote: z.string().trim().min(1).max(2_000), url: z.string().url().max(2_048), authorityRole: z.enum(['primary', 'discovery', 'unknown']).optional() }).passthrough()).max(20),
  sourceAuthority: z.enum(['official', 'aggregator', 'unknown']).optional(), reviewReason: z.string().optional(),
}).passthrough()

async function saveStage(db: D1Database, runId: string, stage: ScheduledStage, prompt: string, result: ProviderResult): Promise<void> {
  const completedAt = new Date().toISOString()
  await db.prepare(`INSERT INTO prompt_workflow_stage_results
    (run_id, stage_id, prompt_version, prompt_text, provider_id, requested_model_id, served_model_id,
     web_search_requested, response_text, citations_json, usage_json, completed_at)
    VALUES (?, ?, 'prompt-led-v2', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id, stage_id) DO UPDATE SET prompt_version = excluded.prompt_version,
      prompt_text = excluded.prompt_text, provider_id = excluded.provider_id, requested_model_id = excluded.requested_model_id,
      served_model_id = excluded.served_model_id, web_search_requested = excluded.web_search_requested,
      response_text = excluded.response_text, citations_json = excluded.citations_json,
      usage_json = excluded.usage_json, completed_at = excluded.completed_at`)
    .bind(runId, stage, prompt, result.provider, result.requestedModel, result.servedModel,
      Number(result.webSearchRequested), result.response, JSON.stringify(result.citations), result.usage ? JSON.stringify(result.usage) : null, completedAt).run()
}

async function createFormattedDrafts(env: WorkflowEnv, runId: string, response: string): Promise<void> {
  const cleaned = response.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  let raw: unknown
  try { raw = JSON.parse(cleaned) } catch { throw new Error('invalid_review_items_output') }
  const parsed = z.array(formattedItemSchema).min(1).max(30).safeParse(raw)
  if (!parsed.success) throw new Error('invalid_review_items_output')
  const allowedFields = new Set<string>(fields.map(field => field.id))
  const allowedTopics = new Set<string>(fields.flatMap(field => field.interests))
  for (const item of parsed.data) {
    let source: URL
    try { source = new URL(item.sourceUrl) } catch { throw new Error('invalid_review_items_output') }
    if (source.protocol !== 'https:' || source.username || source.password || (source.port && source.port !== '443')) throw new Error('invalid_review_items_output')
    if (item.fields?.some(field => !allowedFields.has(field)) || item.topics?.some(topic => !allowedTopics.has(topic)) || item.formats?.some(format => !participationFormats.includes(format as typeof participationFormats[number]))) throw new Error('invalid_review_items_output')
    if (item.leadStatus && item.openState !== (item.leadStatus === 'open_now' ? 'open' : 'unknown')) throw new Error('invalid_review_items_output')
    if (!item.evidence.some(entry => entry.url === item.sourceUrl && entry.quote.trim() === item.excerpt)) throw new Error('invalid_review_items_output')
  }
  const items = parsed.data.map(item => {
    const organizer = compactOrganizerLabel(item.organizer)
    if (!organizer) throw new Error(`organizer_too_long:${item.title}`)
    return { ...item, organizer: organizer.value }
  })
  const result = await draftPromptWorkflowItems(env, { runId, items })
  if (!result.ok) throw new Error(result.reason)
  if (result.failed.length) {
    const retryable = result.failed.some(item => ['acceptance_in_progress', 'database_error', 'database_unavailable'].includes(item.reason))
    throw new Error(retryable ? 'draft_creation_incomplete' : 'draft_creation_rejected')
  }
}

export async function createScheduledPromptWorkflowRun(env: WorkflowEnv): Promise<void> {
  if (!env.CATALOGUE_DB) return
  const db = env.CATALOGUE_DB
  const date = dateInCairo()
  const now = new Date().toISOString()
  const runId = crypto.randomUUID()
  await db.prepare(`INSERT OR IGNORE INTO prompt_workflow_runs
    (run_id, as_of_date, created_at, updated_at, trigger_type, workflow_status)
    VALUES (?, ?, ?, ?, 'scheduled', 'queued')`).bind(runId, date, now, now).run()
}

/** Advance one stage per cron tick, with a lease so overlapping ticks cannot duplicate a request. */
export async function advanceScheduledPromptWorkflow(env: WorkflowEnv): Promise<void> {
  if (!env.CATALOGUE_DB) return
  const db = env.CATALOGUE_DB
  const now = new Date().toISOString()
  const leaseUntil = new Date(Date.now() + 4 * 60_000).toISOString()
  const claimed = await db.prepare(`UPDATE prompt_workflow_runs
    SET workflow_status = 'running', lease_until = ?, updated_at = ?
    WHERE run_id = (
      SELECT run_id FROM prompt_workflow_runs
      WHERE trigger_type = 'scheduled' AND workflow_status IN ('queued', 'running')
        AND (lease_until IS NULL OR lease_until < ?)
      ORDER BY created_at ASC LIMIT 1
    ) AND (lease_until IS NULL OR lease_until < ?)
    RETURNING run_id, as_of_date`).bind(leaseUntil, now, now, now).first<{ run_id: string; as_of_date: string }>()
  if (!claimed) return
  const runId = claimed.run_id
  let savedFormatResponse: string | null = null
  try {
    const saved = await db.prepare('SELECT stage_id, response_text FROM prompt_workflow_stage_results WHERE run_id = ?').bind(runId).all<{ stage_id: string; response_text: string }>()
    const savedByStage = new Map((saved.results ?? []).map(row => [row.stage_id, row.response_text]))
    const formattedResponse = savedByStage.get('format')
    if (formattedResponse) {
      savedFormatResponse = formattedResponse
      await createFormattedDrafts(env, runId, formattedResponse)
    }
    const nextStage = stageOrder.find(stage => !savedByStage.has(stage))
    if (!nextStage) {
      await db.prepare("UPDATE prompt_workflow_runs SET workflow_status = 'complete', lease_until = NULL, last_error_code = NULL, updated_at = ? WHERE run_id = ?")
        .bind(new Date().toISOString(), runId).run()
      return
    }
    let result: ProviderResult
    const prompt = promptFor(nextStage, nextStage === 'discover' ? '' : savedByStage.get(stageOrder[stageOrder.indexOf(nextStage) - 1]) ?? '', claimed.as_of_date)
    const webSearch = nextStage === 'discover' || nextStage === 'qualify'
    if (webSearch) {
      try { result = await requestProvider(env, 'groq', prompt, true) }
      catch { result = await requestOpenRouterFree(env, prompt, true) }
    }
    else result = await requestTextStageWithFallback(env, prompt)
    await saveStage(db, runId, nextStage, prompt, result)
    if (nextStage === 'format') {
      savedFormatResponse = result.response
      await createFormattedDrafts(env, runId, result.response)
    }
    const nextSaved = new Set([...savedByStage.keys(), nextStage])
    const complete = stageOrder.every(stage => nextSaved.has(stage))
    await db.prepare(`UPDATE prompt_workflow_runs SET workflow_status = ?, lease_until = NULL, last_error_code = NULL, updated_at = ? WHERE run_id = ?`)
      .bind(complete ? 'complete' : 'queued', new Date().toISOString(), runId).run()
  } catch (error) {
    const code = error instanceof Error && /^[a-z0-9_]{1,64}$/.test(error.message) ? error.message : 'scheduled_stage_failed'
    const retrySavedHandoff = Boolean(savedFormatResponse) && ['database_error', 'database_unavailable', 'draft_creation_incomplete'].includes(code)
    await db.prepare('UPDATE prompt_workflow_runs SET workflow_status = ?, lease_until = NULL, last_error_code = ?, updated_at = ? WHERE run_id = ?')
      .bind(retrySavedHandoff ? 'queued' : 'failed', code, new Date().toISOString(), runId).run()
  }
}
