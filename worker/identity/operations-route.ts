import { configuredStaffIdentityVerifier, type AccessIdentityContext } from './cloudflare-access.js'
import { authorizeStaffRequest } from './staff-access.js'
import { isAiExtractionProviderConfigured } from '../ingestion/ai-provider-config.js'
import { checkProviderConnectivity } from '../ingestion/provider-connectivity.js'
import { z } from 'zod'
import type { Ai } from '@cloudflare/workers-types'
import { requestCloudflarePrompt } from './cloudflare-prompt-provider.js'

export interface OperationsRouteEnv {
  CATALOGUE_DB?: D1Database
  GOOGLE_OAUTH_CLIENT_ID?: string
  STAFF_IDENTITY_HMAC_KEY?: string
  SOURCE_COLLECTION_ENABLED?: string
  SHARED_INTEREST_DAILY_MARK_BUDGET?: string
  TELEGRAM_ALERTS_ENABLED?: string
  TELEGRAM_RETENTION_POLICY_VERSION?: string
  TELEGRAM_BOT_TOKEN?: string
  TELEGRAM_ENCRYPTION_KEY_V1?: string
  TELEGRAM_LOOKUP_KEY_V1?: string
  PUBLIC_APP_URL?: string
  TELEGRAM_DELIVERY_DAILY_BUDGET?: string
  TELEGRAM_LINK_DAILY_BUDGET?: string
  TELEGRAM_LINK_ACTIVE_CHALLENGE_CAP?: string
  AI_EXTRACTION_ENABLED?: string
  AI?: Ai
  CLOUDFLARE_WEB_SEARCH_ENABLED?: string
  CLOUDFLARE_WEB_SEARCH_GATEWAY_ID?: string
  CLOUDFLARE_WEB_SEARCH_PROVIDER?: string
  GEMINI_URL_CONTEXT_ENABLED?: string
  GEMINI_URL_CONTEXT_MODEL?: string
  GEMINI_API_KEY?: string
  OPENROUTER_API_KEY?: string
  GROQ_API_KEY?: string
}

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers })
}

function readSharedInterestBudget(value: string | undefined): number {
  if (value === undefined) return 1_000
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= 10 && parsed <= 10_000 ? parsed : 1_000
}

function readDeliveryBudget(value: string | undefined): number {
  if (value === undefined) return 30
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 10_000 ? parsed : 30
}

function readLinkBudget(value: string | undefined): number {
  if (value === undefined) return 50
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= 2 && parsed <= 10_000 ? parsed : 50
}

function readActiveChallengeCap(value: string | undefined): number {
  if (value === undefined) return 12
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 1_000 ? parsed : 12
}

function resourceMode(percent: number): 'normal' | 'notice' | 'protect' | 'cooldown' | 'core_only' {
  return percent >= 95 ? 'core_only'
    : percent >= 85 ? 'cooldown'
      : percent >= 70 ? 'protect'
        : percent >= 50 ? 'notice' : 'normal'
}

function usage(used: number, reserved: number, budget: number, now = new Date()) {
  const total = used + reserved
  const percent = budget > 0 ? Math.min(100, Math.round(total / budget * 100)) : 0
  const utcDayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const elapsedMs = Math.max(60 * 60 * 1_000, now.getTime() - utcDayStart)
  const projectedTotal = total === 0 ? 0 : Math.ceil(total * 24 * 60 * 60 * 1_000 / elapsedMs)
  const projectedPercent = budget > 0 ? Math.round(projectedTotal / budget * 100) : 0
  return {
    used, reserved, total, budget, percent, mode: resourceMode(percent),
    projectedTotal, projectedPercent, projectedMode: resourceMode(projectedPercent),
  }
}

async function readJson(request: Request): Promise<unknown | null> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return null
  const contentLength = Number(request.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > 1_024) return null
  if (!request.body) return null
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      size += value.byteLength
      if (size > 1_024) { await reader.cancel(); return null }
      chunks.push(value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown
  } catch { return null }
}

async function readPromptTestJson(request: Request): Promise<unknown | null> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return null
  const contentLength = Number(request.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > 4_500_000) return null
  if (!request.body) return null
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      size += value.byteLength
      if (size > 4_500_000) { await reader.cancel(); return null }
      chunks.push(value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown
  } catch { return null }
}

async function readProviderJson(response: Response): Promise<unknown | null> {
  if (!response.body) return null
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      size += value.byteLength
      if (size > 256_000) { await reader.cancel(); return null }
      chunks.push(value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown
  } catch { return null }
}

function readProviderErrorDetails(
  payload: unknown,
  apiKey: string,
  prompt: string,
): { type: string | null; code: string | null; param: string | null; message: string | null } {
  if (typeof payload !== 'object' || payload === null) return { type: null, code: null, param: null, message: null }
  const error = (payload as Record<string, unknown>).error
  if (typeof error !== 'object' || error === null) return { type: null, code: null, param: null, message: null }
  const details = error as Record<string, unknown>
  const safeIdentifier = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(value) ? value : null
  // eslint-disable-next-line no-control-regex -- sanitize control characters from remote provider errors before returning them.
  let message = typeof details.message === 'string' ? details.message.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() : ''
  for (const sensitiveValue of [apiKey, prompt]) {
    if (sensitiveValue) message = message.replaceAll(sensitiveValue, '[redacted]')
  }
  message = message
    .replace(/gsk_[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .slice(0, 240)
  return {
    type: safeIdentifier(details.type),
    code: safeIdentifier(details.code),
    param: safeIdentifier(details.param),
    message: message || null,
  }
}

function readOpenRouterCitations(value: unknown): Array<{ url: string; title: string | null; excerpt: string | null }> {
  if (!Array.isArray(value)) return []
  const citations: Array<{ url: string; title: string | null; excerpt: string | null }> = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const annotation = entry as Record<string, unknown>
    const data = typeof annotation.url_citation === 'object' && annotation.url_citation !== null
      ? annotation.url_citation as Record<string, unknown>
      : annotation
    const rawUrl = typeof data.url === 'string' ? data.url : null
    if (!rawUrl) continue
    try {
      const url = new URL(rawUrl)
      if (url.protocol !== 'https:' || citations.some(item => item.url === url.toString())) continue
      citations.push({
        url: url.toString(),
        title: typeof data.title === 'string' ? data.title.slice(0, 300) : null,
        excerpt: typeof data.content === 'string' ? data.content.slice(0, 1_000) : null,
      })
    } catch { /* Ignore provider citation values that are not valid HTTPS URLs. */ }
  }
  return citations.slice(0, 40)
}

function sameOrigin(request: Request): boolean {
  return request.headers.get('origin') === new URL(request.url).origin
}

async function readOpenRouterKeyStatus(apiKey: string | undefined): Promise<Record<string, unknown>> {
  if (!apiKey || apiKey.length < 10) return { state: 'not_configured' }
  try {
    const response = await fetch('https://openrouter.ai/api/v1/key', {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5_000),
    })
    if (!response.ok) return { state: 'status_unavailable', httpStatus: response.status }
    const payload = await response.json() as { data?: Record<string, unknown> }
    const data = payload.data
    if (!data || typeof data !== 'object') return { state: 'status_unavailable', reason: 'invalid_provider_response' }
    const numberOrNull = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null
    return {
      state: 'reported',
      usageUsd: numberOrNull(data.usage),
      limitUsd: numberOrNull(data.limit),
      remainingUsd: numberOrNull(data.limit_remaining),
      resetsAt: typeof data.limit_reset === 'string' ? data.limit_reset : null,
      freeTierKey: typeof data.is_free_tier === 'boolean' ? data.is_free_tier : null,
    }
  } catch {
    return { state: 'status_unavailable' }
  }
}

/** Admin-only service status. Provider usage and limits are reported separately. */
export async function handleAdminOperationsRequest(
  request: Request,
  env: OperationsRouteEnv,
  access: AccessIdentityContext | undefined,
): Promise<Response> {
  const url = new URL(request.url)
  if (url.pathname === '/api/admin/operations/prompt-test') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
    if (!sameOrigin(request)) return json({ error: 'invalid_request' }, 400)
    const auth = await authorizeStaffRequest(request, env, configuredStaffIdentityVerifier(access, env), 'operations.control')
    if (!auth.ok) {
      const status = auth.reason === 'unauthenticated' ? 401 : auth.reason === 'forbidden' ? 403 : 503
      return json({ error: auth.reason === 'unauthenticated' ? 'authentication_required' : auth.reason }, status)
    }
    const payload = await readPromptTestJson(request)
    if (typeof payload === 'object' && payload !== null && typeof (payload as Record<string, unknown>).prompt === 'string' && ((payload as Record<string, unknown>).prompt as string).length > 1_000_000) {
      return json({ error: 'provider_prompt_too_large', diagnostics: { maximumCharacters: 1_000_000 } }, 413)
    }
    const parsed = z.object({ provider: z.enum(['openrouter', 'groq', 'gemini', 'cloudflare_workers_ai']).default('groq'), prompt: z.string().trim().min(1).max(1_000_000), webSearch: z.boolean() }).strict().safeParse(payload)
    if (!parsed.success) return json({ error: 'invalid_request' }, 400)
    const provider = parsed.data.provider
    if (provider === 'cloudflare_workers_ai') {
      try {
        const result = await requestCloudflarePrompt(env, parsed.data.prompt, parsed.data.webSearch)
        return json({ provider, ...result, webSearchRequested: parsed.data.webSearch })
      } catch (failure) {
        const error = failure instanceof Error ? failure.message : 'cloudflare_workers_ai_request_failed'
        const status = error === 'cloudflare_workers_ai_not_configured' || error === 'cloudflare_web_search_not_enabled' ? 503
          : error === 'cloudflare_prompt_too_large' ? 413
            : error === 'provider_rate_limited' ? 429 : 502
        return json({ error, diagnostics: { provider, phase: error.startsWith('cloudflare_web_search') ? 'web_search' : 'inference' } }, status)
      }
    }
    const apiKey = provider === 'groq' ? env.GROQ_API_KEY : provider === 'gemini' ? env.GEMINI_API_KEY : env.OPENROUTER_API_KEY
    const model = provider === 'groq' ? 'openai/gpt-oss-120b' : provider === 'gemini' ? env.GEMINI_URL_CONTEXT_MODEL?.trim() || 'gemini-3.5-flash-lite' : 'openrouter/free'
    if (!apiKey?.trim()) return json({ error: `${provider}_not_configured` }, 503)

    let providerResponse: Response
    const providerRequestStartedAt = Date.now()
    const providerRequestTimeoutMs = 120_000
    if (provider === 'gemini') {
      try {
        providerResponse = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: parsed.data.prompt }] }],
            generationConfig: { maxOutputTokens: 8_192 },
            ...(parsed.data.webSearch ? { tools: [{ google_search: {} }] } : {}),
          }),
          signal: AbortSignal.timeout(providerRequestTimeoutMs),
        })
      } catch (failure) {
        const errorName = failure instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(failure.name) ? failure.name : 'unknown'
        const timedOut = errorName === 'TimeoutError'
        return json({ error: timedOut ? 'provider_timeout' : 'provider_connection_failure', diagnostics: {
          provider, phase: 'provider_request', elapsedMs: Math.max(0, Date.now() - providerRequestStartedAt), timeoutMs: providerRequestTimeoutMs, errorName,
        } }, 502)
      }
      const providerPayload = await readProviderJson(providerResponse)
      if (!providerResponse.ok) {
        const error = providerResponse.status === 401 || providerResponse.status === 403 ? 'provider_authentication_failure'
          : providerResponse.status === 429 ? 'provider_rate_limited'
            : providerResponse.status === 402 ? 'provider_payment_required' : 'provider_request_failure'
        const providerError = readProviderErrorDetails(providerPayload, apiKey, parsed.data.prompt)
        return json({ error, statusCode: providerResponse.status, diagnostics: {
          provider, httpStatus: providerResponse.status, providerErrorType: providerError.type,
          providerErrorCode: providerError.code, providerErrorParam: providerError.param, providerErrorMessage: providerError.message,
        } }, providerResponse.status === 429 ? 429 : 502)
      }
      if (typeof providerPayload !== 'object' || providerPayload === null) return json({ error: 'provider_invalid_response', diagnostics: { provider, httpStatus: providerResponse.status, responseParsed: false } }, 502)
      const responseBody = providerPayload as Record<string, unknown>
      const candidates = Array.isArray(responseBody.candidates) ? responseBody.candidates : []
      const firstCandidate = typeof candidates[0] === 'object' && candidates[0] !== null ? candidates[0] as Record<string, unknown> : null
      if (firstCandidate?.finishReason === 'MAX_TOKENS') return json({ error: 'provider_output_truncated', diagnostics: { provider, reason: 'output_token_limit' } }, 502)
      const candidateContent = typeof firstCandidate?.content === 'object' && firstCandidate.content !== null ? firstCandidate.content as Record<string, unknown> : null
      const parts = Array.isArray(candidateContent?.parts) ? candidateContent.parts : []
      const content = parts.flatMap(part => typeof part === 'object' && part !== null && typeof (part as Record<string, unknown>).text === 'string' ? [(part as Record<string, unknown>).text as string] : []).join('')
      const grounding = typeof firstCandidate?.groundingMetadata === 'object' && firstCandidate.groundingMetadata !== null ? firstCandidate.groundingMetadata as Record<string, unknown> : null
      const chunks = Array.isArray(grounding?.groundingChunks) ? grounding.groundingChunks : []
      const citations = chunks.flatMap(chunk => {
        if (typeof chunk !== 'object' || chunk === null) return []
        const record = chunk as Record<string, unknown>
        const web = typeof record.web === 'object' && record.web !== null ? record.web as Record<string, unknown> : null
        if (typeof web?.uri !== 'string') return []
        try {
          const citationUrl = new URL(web.uri)
          if (citationUrl.protocol !== 'https:') return []
          return [{ url: citationUrl.toString(), title: typeof web.title === 'string' ? web.title.slice(0, 300) : null, excerpt: null }]
        } catch { return [] }
      }).slice(0, 40)
      if (!content.trim()) return json({ error: 'provider_no_text', diagnostics: { provider, httpStatus: providerResponse.status, candidateCount: candidates.length, citationCount: citations.length } }, 502)
      const usage = typeof responseBody.usageMetadata === 'object' && responseBody.usageMetadata !== null ? responseBody.usageMetadata as Record<string, unknown> : null
      const promptTokens = Number.isSafeInteger(usage?.promptTokenCount) ? usage?.promptTokenCount as number : null
      const completionTokens = Number.isSafeInteger(usage?.candidatesTokenCount) ? usage?.candidatesTokenCount as number : null
      return json({ provider, requestedModel: model, servedModel: model, webSearchRequested: parsed.data.webSearch, response: content, citations,
        usage: usage ? { promptTokens, completionTokens, totalTokens: Number.isSafeInteger(usage.totalTokenCount) ? usage.totalTokenCount as number : null, costUsd: null } : null })
    }
    try {
      const isGroq = provider === 'groq'
      providerResponse = await fetch(isGroq ? 'https://api.groq.com/openai/v1/chat/completions' : 'https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          ...(!isGroq ? { 'HTTP-Referer': 'https://oppserve.pages.dev', 'X-Title': 'Oppserve Research Workflow' } : {}),
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: parsed.data.prompt }],
          ...(isGroq
            ? { max_completion_tokens: 8_192, ...(parsed.data.webSearch ? { reasoning_effort: 'low' } : {}) }
            : { max_completion_tokens: provider === 'openrouter' ? 8_192 : 3_000 }),
          ...(!isGroq && parsed.data.webSearch ? { max_tool_calls: 3 } : {}),
          ...(parsed.data.webSearch ? isGroq
            ? { tools: [{ type: 'browser_search' }], tool_choice: 'required' }
            : { tools: [{ type: 'openrouter:web_search', parameters: { engine: 'native', max_results: 5, max_uses: 3, max_total_results: 12 } }] }
            : {}),
        }),
        signal: AbortSignal.timeout(providerRequestTimeoutMs),
      })
    } catch (failure) {
      const errorName = failure instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(failure.name)
        ? failure.name
        : 'unknown'
      const timedOut = errorName === 'TimeoutError'
      return json({
        error: timedOut ? 'provider_timeout' : 'provider_connection_failure',
        diagnostics: {
          provider,
          phase: 'provider_request',
          elapsedMs: Math.max(0, Date.now() - providerRequestStartedAt),
          timeoutMs: providerRequestTimeoutMs,
          errorName,
        },
      }, 502)
    }
    const providerPayload = await readProviderJson(providerResponse)
    if (!providerResponse.ok) {
      const error = providerResponse.status === 401 || providerResponse.status === 403 ? 'provider_authentication_failure'
        : providerResponse.status === 429 ? 'provider_rate_limited'
          : providerResponse.status === 402 ? 'provider_payment_required'
            : 'provider_request_failure'
      const providerError = readProviderErrorDetails(providerPayload, apiKey, parsed.data.prompt)
      return json({
        error,
        statusCode: providerResponse.status,
        diagnostics: {
          provider,
          httpStatus: providerResponse.status,
          providerErrorType: providerError.type,
          providerErrorCode: providerError.code,
          providerErrorParam: providerError.param,
          providerErrorMessage: providerError.message,
        },
      }, providerResponse.status === 429 ? 429 : 502)
    }
    if (typeof providerPayload !== 'object' || providerPayload === null) return json({
      error: 'provider_invalid_response',
      diagnostics: { provider, httpStatus: providerResponse.status, contentType: providerResponse.headers.get('Content-Type'), responseParsed: false },
    }, 502)
    const responseBody = providerPayload as Record<string, unknown>
    const choices = Array.isArray(responseBody.choices) ? responseBody.choices : []
    const firstChoice = choices[0]
    const choiceRecord = typeof firstChoice === 'object' && firstChoice !== null ? firstChoice as Record<string, unknown> : null
    if (choiceRecord?.finish_reason === 'length') return json({ error: 'provider_output_truncated', diagnostics: { provider, reason: 'output_token_limit' } }, 502)
    const message = typeof choiceRecord?.message === 'object' && choiceRecord.message !== null
      ? choiceRecord.message as Record<string, unknown>
      : null
    const rawContent = message?.content
    const content = typeof rawContent === 'string' ? rawContent
      : Array.isArray(rawContent) ? rawContent.flatMap(part => typeof part === 'object' && part !== null && typeof (part as Record<string, unknown>).text === 'string' ? [(part as Record<string, unknown>).text as string] : []).join('')
        : ''
    const servedModel = typeof responseBody.model === 'string' ? responseBody.model.slice(0, 160) : null
    const citations = readOpenRouterCitations(message?.annotations)
    if (!content.trim()) return json({
      error: 'provider_no_text',
      diagnostics: {
        provider,
        httpStatus: providerResponse.status,
        responseId: typeof responseBody.id === 'string' ? responseBody.id.slice(0, 120) : null,
        servedModel,
        choiceCount: choices.length,
        finishReason: typeof choiceRecord?.finish_reason === 'string' ? choiceRecord.finish_reason.slice(0, 80) : null,
        contentKind: rawContent === null ? 'null' : Array.isArray(rawContent) ? 'array' : typeof rawContent,
        toolCallCount: Array.isArray(message?.tool_calls) ? message.tool_calls.length : 0,
        citationCount: citations.length,
        refusalPresent: typeof message?.refusal === 'string' && message.refusal.length > 0,
      },
    }, 502)
    const usage = typeof responseBody.usage === 'object' && responseBody.usage !== null ? responseBody.usage as Record<string, unknown> : null
    return json({
      provider,
      requestedModel: model,
      servedModel,
      webSearchRequested: parsed.data.webSearch,
      response: content,
      citations,
      usage: usage ? {
        promptTokens: Number.isSafeInteger(usage.prompt_tokens) ? usage.prompt_tokens : null,
        completionTokens: Number.isSafeInteger(usage.completion_tokens) ? usage.completion_tokens : null,
        totalTokens: Number.isSafeInteger(usage.total_tokens) ? usage.total_tokens : null,
        costUsd: typeof usage.cost === 'number' && Number.isFinite(usage.cost) ? usage.cost : null,
      } : null,
    })
  }
  if (url.pathname === '/api/admin/operations/provider-connectivity') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
    if (!sameOrigin(request)) return json({ error: 'invalid_request' }, 400)
    const auth = await authorizeStaffRequest(request, env, configuredStaffIdentityVerifier(access, env), 'operations.control')
    if (!auth.ok) {
      const status = auth.reason === 'unauthenticated' ? 401 : auth.reason === 'forbidden' ? 403 : 503
      return json({ error: auth.reason === 'unauthenticated' ? 'authentication_required' : auth.reason }, status)
    }
    const payload = await readJson(request)
    const parsed = z.object({ provider: z.enum(['gemini', 'openrouter', 'groq']) }).strict().safeParse(payload)
    if (!parsed.success) return json({ error: 'invalid_request' }, 400)
    return json({ result: await checkProviderConnectivity(parsed.data.provider, env) })
  }
  const featureKey = url.pathname === '/api/admin/operations/source-collection' ? 'source_collection'
    : url.pathname === '/api/admin/operations/telegram-linking' ? 'telegram_linking'
      : url.pathname === '/api/admin/operations/telegram-delivery' ? 'telegram_delivery'
        : url.pathname === '/api/admin/operations/ai-extraction' ? 'ai_extraction' : null
  const controlAction = featureKey === 'source_collection' ? 'source_collection_control_changed'
    : featureKey === 'telegram_linking' ? 'telegram_linking_control_changed'
      : featureKey === 'telegram_delivery' ? 'telegram_delivery_control_changed' : 'ai_extraction_control_changed'
  const controlLabel = featureKey === 'source_collection' ? 'Source collection'
    : featureKey === 'telegram_linking' ? 'Telegram opt-ins'
      : featureKey === 'telegram_delivery' ? 'Telegram delivery' : 'AI extraction'
  const isFeatureControl = featureKey !== null
  if (isFeatureControl && request.method === 'PUT') {
    if (!sameOrigin(request)) return json({ error: 'invalid_request' }, 400)
    const payload = await readJson(request)
    const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(payload)
    if (!parsed.success) return json({ error: 'invalid_request' }, 400)
    const auth = await authorizeStaffRequest(request, env, configuredStaffIdentityVerifier(access, env), 'operations.control')
    if (!auth.ok) {
      const status = auth.reason === 'unauthenticated' ? 401 : auth.reason === 'forbidden' ? 403 : 503
      return json({ error: auth.reason === 'unauthenticated' ? 'authentication_required' : auth.reason }, status)
    }
    if (!env.CATALOGUE_DB) return json({ error: 'service_unavailable' }, 503)
    const now = new Date().toISOString()
    const eventId = crypto.randomUUID()
    try {
      const results = await env.CATALOGUE_DB.batch([
        env.CATALOGUE_DB.prepare(`
          INSERT INTO operational_feature_controls (feature_key, enabled, updated_by, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(feature_key) DO UPDATE SET
            enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at
        `).bind(featureKey, Number(parsed.data.enabled), auth.principalId, now),
        env.CATALOGUE_DB.prepare(`
          INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
          VALUES (?, ?, ?, 'feature_control', ?, json_object('enabled', ?), ?)
        `).bind(eventId, auth.principalId, controlAction, featureKey, Number(parsed.data.enabled), now),
      ])
      if (results[0].meta.changes !== 1 || results[1].meta.changes !== 1) return json({ error: 'database_error' }, 500)
      const telegramConfigured = env.TELEGRAM_ALERTS_ENABLED === 'enabled' &&
        typeof env.TELEGRAM_RETENTION_POLICY_VERSION === 'string' && /^[a-zA-Z0-9._-]{1,80}$/.test(env.TELEGRAM_RETENTION_POLICY_VERSION)
      const masterGateEnabled = featureKey === 'source_collection' ? env.SOURCE_COLLECTION_ENABLED === 'enabled'
        : featureKey === 'telegram_linking' ? telegramConfigured
          : featureKey === 'ai_extraction' ? isAiExtractionProviderConfigured({
            masterEnabled: env.AI_EXTRACTION_ENABLED,
            workersAiBinding: env.AI,
            geminiEnabled: env.GEMINI_URL_CONTEXT_ENABLED,
            geminiApiKey: env.GEMINI_API_KEY,
            geminiModel: env.GEMINI_URL_CONTEXT_MODEL,
          })
            : telegramConfigured && typeof env.TELEGRAM_BOT_TOKEN === 'string' && env.TELEGRAM_BOT_TOKEN.length >= 10 &&
            env.TELEGRAM_BOT_TOKEN.length <= 256 && env.TELEGRAM_BOT_TOKEN.includes(':') && /^[A-Za-z0-9:_-]+$/.test(env.TELEGRAM_BOT_TOKEN) &&
            typeof env.TELEGRAM_ENCRYPTION_KEY_V1 === 'string' && typeof env.TELEGRAM_LOOKUP_KEY_V1 === 'string' &&
            typeof env.PUBLIC_APP_URL === 'string' && (() => {
              try { const appUrl = new URL(env.PUBLIC_APP_URL); return appUrl.protocol === 'https:' && !appUrl.username && !appUrl.password && !appUrl.search && !appUrl.hash }
              catch { return false }
            })()
      return json({ feature: controlLabel, configuredEnabled: parsed.data.enabled, enabled: parsed.data.enabled && masterGateEnabled })
    } catch { return json({ error: 'database_error' }, 500) }
  }
  if (isFeatureControl) return json({ error: 'method_not_allowed' }, 405)
  if (url.pathname !== '/api/admin/operations') return json({ error: 'not_found' }, 404)
  if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405)
  const auth = await authorizeStaffRequest(request, env, configuredStaffIdentityVerifier(access, env), 'operations.view')
  if (!auth.ok) {
    const status = auth.reason === 'unauthenticated' ? 401 : auth.reason === 'forbidden' ? 403 : 503
    return json({ error: auth.reason === 'unauthenticated' ? 'authentication_required' : auth.reason }, status)
  }
  if (!env.CATALOGUE_DB) return json({ error: 'service_unavailable' }, 503)

  const now = new Date()
  const nowIso = now.toISOString()
  const today = nowIso.slice(0, 10)
  const dayStart = `${today}T00:00:00.000Z`
  const sharedInterestBudget = readSharedInterestBudget(env.SHARED_INTEREST_DAILY_MARK_BUDGET)

  try {
    const activitySince = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString()
    const [summaryResult, runResult, sourcesResult, controlResult, telegramControlResult, deliveryControlResult, aiControlResult, deliveryResult, linkBudgetResult, interestBudgetResult, activityResult] = await env.CATALOGUE_DB.batch([
      env.CATALOGUE_DB.prepare(`
        SELECT
          (SELECT COUNT(*) FROM sources WHERE trust_state = 'trusted' AND enabled = 1) AS trusted_enabled_sources,
          (SELECT COUNT(*) FROM sources WHERE trust_state NOT IN ('rejected')) AS tracked_sources,
          (SELECT COUNT(*) FROM sources s JOIN source_collection_policies p ON p.source_id = s.source_id
            WHERE s.trust_state = 'trusted' AND s.enabled = 1 AND p.enabled = 1
              AND (s.last_checked_at IS NULL OR datetime(s.last_checked_at) <= datetime(?, '-' || p.cadence_minutes || ' minutes'))
          ) AS overdue_sources,
          (SELECT COUNT(*) FROM source_candidates WHERE review_state = 'needs_review') AS pending_candidates,
          (SELECT COUNT(*) FROM opportunities WHERE editorial_state = 'published') AS published_opportunities,
          (SELECT COUNT(*) FROM opportunities WHERE editorial_state IN ('draft', 'in_review')) AS unpublished_opportunities
      `).bind(nowIso),
      env.CATALOGUE_DB.prepare(`
        SELECT COUNT(*) AS total,
          SUM(CASE WHEN state = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
          SUM(CASE WHEN state = 'blocked' THEN 1 ELSE 0 END) AS blocked,
          SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END) AS failed,
          SUM(CASE WHEN state = 'running' THEN 1 ELSE 0 END) AS running
        FROM source_fetch_runs WHERE started_at >= ?
      `).bind(dayStart),
      env.CATALOGUE_DB.prepare(`
        SELECT s.source_id, s.name, s.trust_state, s.enabled AS source_enabled,
          s.last_checked_at, p.enabled AS collection_enabled, p.cadence_minutes,
          (SELECT r.state FROM source_fetch_runs r WHERE r.source_id = s.source_id ORDER BY r.started_at DESC LIMIT 1) AS latest_run_state,
          (SELECT r.failure_code FROM source_fetch_runs r WHERE r.source_id = s.source_id ORDER BY r.started_at DESC LIMIT 1) AS latest_failure_code,
          (SELECT r.finished_at FROM source_fetch_runs r WHERE r.source_id = s.source_id ORDER BY r.started_at DESC LIMIT 1) AS latest_run_at
        FROM sources s LEFT JOIN source_collection_policies p ON p.source_id = s.source_id
        WHERE s.trust_state != 'rejected'
        ORDER BY CASE WHEN s.enabled = 1 AND p.enabled = 1 THEN 0 ELSE 1 END,
          s.last_checked_at IS NULL DESC, s.last_checked_at ASC, s.name ASC
        LIMIT 50
      `),
      env.CATALOGUE_DB.prepare(`
        SELECT enabled FROM operational_feature_controls WHERE feature_key = 'source_collection' LIMIT 1
      `),
      env.CATALOGUE_DB.prepare(`
        SELECT enabled FROM operational_feature_controls WHERE feature_key = 'telegram_linking' LIMIT 1
      `),
      env.CATALOGUE_DB.prepare(`
        SELECT enabled FROM operational_feature_controls WHERE feature_key = 'telegram_delivery' LIMIT 1
      `),
      env.CATALOGUE_DB.prepare(`
        SELECT enabled FROM operational_feature_controls WHERE feature_key = 'ai_extraction' LIMIT 1
      `),
      env.CATALOGUE_DB.prepare(`
        SELECT
          (SELECT COUNT(*) FROM telegram_alert_events WHERE state = 'pending') AS pending_events,
          (SELECT COUNT(*) FROM telegram_digest_jobs WHERE state = 'queued') AS queued_digests,
          (SELECT COUNT(*) FROM telegram_digest_jobs WHERE state = 'retry') AS retry_digests,
          (SELECT COUNT(*) FROM telegram_digest_jobs WHERE state = 'uncertain') AS uncertain_digests,
          (SELECT COUNT(*) FROM telegram_digest_jobs WHERE state = 'blocked') AS blocked_digests,
          (SELECT COUNT(*) FROM telegram_digest_jobs WHERE state = 'sent' AND sent_at >= ?) AS sent_today,
          (SELECT used_messages FROM telegram_delivery_budget_windows WHERE window_start = ? LIMIT 1) AS used_messages,
          (SELECT reserved_messages FROM telegram_delivery_budget_windows WHERE window_start = ? LIMIT 1) AS reserved_messages,
          (SELECT daily_budget_messages FROM telegram_delivery_budget_windows WHERE window_start = ? LIMIT 1) AS daily_budget_messages
      `).bind(dayStart, today, today, today),
      env.CATALOGUE_DB.prepare(`
        SELECT
          (SELECT daily_budget_links FROM telegram_link_budget_windows WHERE window_start = ? LIMIT 1) AS daily_budget_links,
          (SELECT used_links FROM telegram_link_budget_windows WHERE window_start = ? LIMIT 1) AS used_links,
          (SELECT active_link_cap FROM telegram_link_budget_windows WHERE window_start = ? LIMIT 1) AS active_link_cap,
          (SELECT COUNT(*) FROM telegram_link_challenges WHERE expires_at > ?) AS active_links
      `).bind(today, today, today, nowIso),
      env.CATALOGUE_DB.prepare(`
        SELECT daily_budget_marks, used_marks, updated_at
        FROM opportunity_interest_budget WHERE singleton = 1 AND utc_day = ? LIMIT 1
      `).bind(today),
      env.CATALOGUE_DB.prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN action = 'opportunity_published' THEN 1 ELSE 0 END) AS published,
          SUM(CASE WHEN action = 'opportunity_archived' THEN 1 ELSE 0 END) AS archived,
          SUM(CASE WHEN action = 'opportunity_reopened_for_review' THEN 1 ELSE 0 END) AS reopened_for_review,
          SUM(CASE WHEN action = 'editorial_draft_saved' THEN 1 ELSE 0 END) AS drafts_saved,
          SUM(CASE WHEN action IN ('candidate_dismissed', 'candidate_marked_duplicate', 'candidate_promoted_to_draft') THEN 1 ELSE 0 END) AS candidate_reviews,
          SUM(CASE WHEN action IN ('source_suggested', 'source_trust_changed', 'source_collection_policy_changed') THEN 1 ELSE 0 END) AS source_changes,
          SUM(CASE WHEN action = 'source_collection_manually_triggered' THEN 1 ELSE 0 END) AS manual_source_checks,
          SUM(CASE WHEN action IN ('staff_access_upserted', 'staff_access_updated') THEN 1 ELSE 0 END) AS staff_changes,
          SUM(CASE WHEN action IN ('source_collection_control_changed', 'telegram_linking_control_changed', 'telegram_delivery_control_changed', 'ai_extraction_control_changed') THEN 1 ELSE 0 END) AS control_changes
        FROM administrative_audit WHERE occurred_at >= ?
      `).bind(activitySince),
    ])

    const summary = summaryResult.results?.[0] as {
      trusted_enabled_sources: number
      tracked_sources: number
      overdue_sources: number
      pending_candidates: number
      published_opportunities: number
      unpublished_opportunities: number
    } | undefined
    const runs = runResult.results?.[0] as {
      total: number
      succeeded: number | null
      blocked: number | null
      failed: number | null
      running: number | null
    } | undefined
    const control = controlResult.results?.[0] as { enabled: number } | undefined
    const telegramControl = telegramControlResult.results?.[0] as { enabled: number } | undefined
    const deliveryControl = deliveryControlResult.results?.[0] as { enabled: number } | undefined
    const aiControl = aiControlResult.results?.[0] as { enabled: number } | undefined
    const delivery = deliveryResult.results?.[0] as {
      pending_events: number; queued_digests: number; retry_digests: number; uncertain_digests: number
      blocked_digests: number; sent_today: number; used_messages: number | null
      reserved_messages: number | null; daily_budget_messages: number | null
    } | undefined
    const linkBudget = linkBudgetResult.results?.[0] as {
      daily_budget_links: number | null
      used_links: number | null
      active_link_cap: number | null
      active_links: number
    } | undefined
    const interestBudget = interestBudgetResult.results?.[0] as {
      daily_budget_marks: number
      used_marks: number
      updated_at: string
    } | undefined
    const activity = activityResult.results?.[0] as {
      total: number; published: number | null; archived: number | null; reopened_for_review: number | null
      drafts_saved: number | null; candidate_reviews: number | null
      source_changes: number | null; manual_source_checks: number | null; staff_changes: number | null; control_changes: number | null
    } | undefined
    if (!summary || !runs || !activity) return json({ error: 'database_error' }, 500)

    const [providerEventsResult, openRouterStatus] = await Promise.all([
      env.CATALOGUE_DB.prepare(`
        SELECT provider_id, outcome, status_code, provider_status, quota_metric, quota_id,
          retry_after_seconds, model_id, observed_at, input_tokens, output_tokens, total_tokens,
          (SELECT COUNT(*) FROM ai_provider_usage_events e2 WHERE e2.provider_id = e.provider_id AND e2.observed_at >= ?) AS requests_today,
          (SELECT SUM(total_tokens) FROM ai_provider_usage_events e2 WHERE e2.provider_id = e.provider_id AND e2.observed_at >= ?) AS tokens_today,
          (SELECT COUNT(*) FROM ai_provider_usage_events e2 WHERE e2.provider_id = e.provider_id AND e2.outcome = 'rate_limited' AND e2.observed_at >= ?) AS rate_limits_today,
          (SELECT observed_at FROM ai_provider_usage_events e2 WHERE e2.provider_id = e.provider_id AND e2.outcome = 'rate_limited' ORDER BY observed_at DESC LIMIT 1) AS latest_rate_limit_at,
          (SELECT status_code FROM ai_provider_usage_events e2 WHERE e2.provider_id = e.provider_id AND e2.outcome = 'rate_limited' ORDER BY observed_at DESC LIMIT 1) AS latest_rate_limit_status,
          (SELECT quota_metric FROM ai_provider_usage_events e2 WHERE e2.provider_id = e.provider_id AND e2.outcome = 'rate_limited' ORDER BY observed_at DESC LIMIT 1) AS latest_rate_limit_metric,
          (SELECT quota_id FROM ai_provider_usage_events e2 WHERE e2.provider_id = e.provider_id AND e2.outcome = 'rate_limited' ORDER BY observed_at DESC LIMIT 1) AS latest_rate_limit_id,
          (SELECT retry_after_seconds FROM ai_provider_usage_events e2 WHERE e2.provider_id = e.provider_id AND e2.outcome = 'rate_limited' ORDER BY observed_at DESC LIMIT 1) AS latest_rate_limit_retry_after
        FROM ai_provider_usage_events e
        WHERE event_id = (SELECT event_id FROM ai_provider_usage_events latest WHERE latest.provider_id = e.provider_id ORDER BY observed_at DESC LIMIT 1)
      `).bind(dayStart, dayStart, dayStart).all(),
      readOpenRouterKeyStatus(env.OPENROUTER_API_KEY),
    ])
    const providerEvents = new Map((providerEventsResult.results ?? []).map(row => [String((row as { provider_id: string }).provider_id), row as Record<string, unknown>]))
    const providerStatus = (providerId: 'gemini' | 'openrouter' | 'cloudflare_workers_ai', configured: boolean) => {
      const row = providerEvents.get(providerId)
      return {
        configured,
        requestsToday: Number(row?.requests_today ?? 0),
        reportedTokensToday: typeof row?.tokens_today === 'number' ? row.tokens_today : null,
        rateLimitResponsesToday: Number(row?.rate_limits_today ?? 0),
        lastRateLimit: row?.latest_rate_limit_at ? {
          at: row.latest_rate_limit_at, statusCode: row.latest_rate_limit_status,
          quotaMetric: row.latest_rate_limit_metric, quotaId: row.latest_rate_limit_id,
          retryAfterSeconds: row.latest_rate_limit_retry_after,
        } : null,
        lastObserved: row ? {
          outcome: row.outcome, statusCode: row.status_code, providerStatus: row.provider_status,
          quotaMetric: row.quota_metric, quotaId: row.quota_id, retryAfterSeconds: row.retry_after_seconds,
          model: row.model_id, at: row.observed_at,
          inputTokens: row.input_tokens, outputTokens: row.output_tokens, totalTokens: row.total_tokens,
        } : null,
        limitState: row?.outcome === 'rate_limited' ? 'provider_reported_rate_limit'
          : row?.outcome === 'unavailable' ? 'provider_reported_unavailable'
            : 'no_provider_limit_response_recorded',
      }
    }
    return json({
      asOf: nowIso,
      windowStartUtc: today,
      sourceCollectionConfiguredEnabled: control?.enabled === 1,
      sourceCollectionEnabled: control?.enabled === 1 && env.SOURCE_COLLECTION_ENABLED === 'enabled',
      telegramLinkingConfiguredEnabled: telegramControl?.enabled === 1,
      telegramLinkingEnabled: telegramControl?.enabled === 1 && env.TELEGRAM_ALERTS_ENABLED === 'enabled' &&
        typeof env.TELEGRAM_RETENTION_POLICY_VERSION === 'string' && /^[a-zA-Z0-9._-]{1,80}$/.test(env.TELEGRAM_RETENTION_POLICY_VERSION),
      telegramDeliveryConfiguredEnabled: deliveryControl?.enabled === 1,
      telegramDeliveryEnabled: deliveryControl?.enabled === 1 && env.TELEGRAM_ALERTS_ENABLED === 'enabled' &&
        typeof env.TELEGRAM_RETENTION_POLICY_VERSION === 'string' && /^[a-zA-Z0-9._-]{1,80}$/.test(env.TELEGRAM_RETENTION_POLICY_VERSION) &&
        typeof env.TELEGRAM_BOT_TOKEN === 'string' && env.TELEGRAM_BOT_TOKEN.length >= 10 &&
        env.TELEGRAM_BOT_TOKEN.length <= 256 && env.TELEGRAM_BOT_TOKEN.includes(':') && /^[A-Za-z0-9:_-]+$/.test(env.TELEGRAM_BOT_TOKEN) &&
        typeof env.TELEGRAM_ENCRYPTION_KEY_V1 === 'string' && typeof env.TELEGRAM_LOOKUP_KEY_V1 === 'string' &&
        typeof env.PUBLIC_APP_URL === 'string' && (() => {
          try { const appUrl = new URL(env.PUBLIC_APP_URL); return appUrl.protocol === 'https:' && !appUrl.username && !appUrl.password && !appUrl.search && !appUrl.hash }
          catch { return false }
        })(),
      aiExtractionConfiguredEnabled: aiControl?.enabled === 1,
      openRouterFallbackConfigured: typeof env.OPENROUTER_API_KEY === 'string' && env.OPENROUTER_API_KEY.length > 10,
      aiExtractionEnabled: aiControl?.enabled === 1 && isAiExtractionProviderConfigured({
        masterEnabled: env.AI_EXTRACTION_ENABLED,
        workersAiBinding: env.AI,
        geminiEnabled: env.GEMINI_URL_CONTEXT_ENABLED,
        geminiApiKey: env.GEMINI_API_KEY,
        geminiModel: env.GEMINI_URL_CONTEXT_MODEL,
      }),
      telegramDelivery: {
        queue: {
          pendingEvents: delivery?.pending_events ?? 0,
          queuedDigests: delivery?.queued_digests ?? 0,
          retryDigests: delivery?.retry_digests ?? 0,
          uncertainDigests: delivery?.uncertain_digests ?? 0,
          blockedDigests: delivery?.blocked_digests ?? 0,
          sentToday: delivery?.sent_today ?? 0,
        },
        budget: usage(delivery?.used_messages ?? 0, delivery?.reserved_messages ?? 0,
          Math.min(readDeliveryBudget(env.TELEGRAM_DELIVERY_DAILY_BUDGET), delivery?.daily_budget_messages ?? readDeliveryBudget(env.TELEGRAM_DELIVERY_DAILY_BUDGET))),
        budgetWindowInitialized: delivery?.daily_budget_messages !== null && delivery?.daily_budget_messages !== undefined,
      },
      telegramLinkSetup: {
        budget: usage(linkBudget?.used_links ?? 0, 0,
          Math.min(readLinkBudget(env.TELEGRAM_LINK_DAILY_BUDGET), linkBudget?.daily_budget_links ?? readLinkBudget(env.TELEGRAM_LINK_DAILY_BUDGET))),
        activeChallenges: linkBudget?.active_links ?? 0,
        activeChallengeCap: Math.min(readActiveChallengeCap(env.TELEGRAM_LINK_ACTIVE_CHALLENGE_CAP), linkBudget?.active_link_cap ?? readActiveChallengeCap(env.TELEGRAM_LINK_ACTIVE_CHALLENGE_CAP)),
        budgetWindowInitialized: linkBudget?.daily_budget_links !== null && linkBudget?.daily_budget_links !== undefined,
        resetsAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString(),
      },
      catalogue: {
        trackedSources: summary.tracked_sources,
        trustedEnabledSources: summary.trusted_enabled_sources,
        overdueSources: summary.overdue_sources,
        pendingCandidates: summary.pending_candidates,
        publishedOpportunities: summary.published_opportunities,
        unpublishedOpportunities: summary.unpublished_opportunities,
      },
      activity: {
        since: activitySince,
        total: activity.total,
        published: activity.published ?? 0,
        archived: activity.archived ?? 0,
        reopenedForReview: activity.reopened_for_review ?? 0,
        draftsSaved: activity.drafts_saved ?? 0,
        candidateReviews: activity.candidate_reviews ?? 0,
        sourceChanges: activity.source_changes ?? 0,
        manualSourceChecks: activity.manual_source_checks ?? 0,
        staffChanges: activity.staff_changes ?? 0,
        controlChanges: activity.control_changes ?? 0,
      },
      sharedInterestMarks: usage(interestBudget?.used_marks ?? 0, 0,
        Math.min(sharedInterestBudget, interestBudget?.daily_budget_marks ?? sharedInterestBudget)),
      sharedInterestMarkWindowInitialized: Boolean(interestBudget),
      aiProviders: {
        gemini: providerStatus('gemini', typeof env.GEMINI_API_KEY === 'string' && env.GEMINI_API_KEY.length > 10),
        openrouter: { ...providerStatus('openrouter', typeof env.OPENROUTER_API_KEY === 'string' && env.OPENROUTER_API_KEY.length > 10), account: openRouterStatus },
        cloudflareWorkersAi: providerStatus('cloudflare_workers_ai', Boolean(env.AI)),
      },
      sourceRunsToday: {
        total: runs.total ?? 0,
        succeeded: runs.succeeded ?? 0,
        blocked: runs.blocked ?? 0,
        failed: runs.failed ?? 0,
        running: runs.running ?? 0,
      },
      sources: (sourcesResult.results ?? []).map(row => {
        const source = row as {
          source_id: string
          name: string
          trust_state: string
          source_enabled: number
          last_checked_at: string | null
          collection_enabled: number | null
          cadence_minutes: number | null
          latest_run_state: string | null
          latest_failure_code: string | null
          latest_run_at: string | null
        }
        return {
          sourceId: source.source_id,
          name: source.name,
          trustState: source.trust_state,
          sourceEnabled: source.source_enabled === 1,
          collectionEnabled: source.collection_enabled === 1,
          cadenceMinutes: source.cadence_minutes,
          lastCheckedAt: source.last_checked_at,
          latestRunState: source.latest_run_state,
          latestFailureCode: source.latest_failure_code,
          latestRunAt: source.latest_run_at,
        }
      }),
    })
  } catch {
    return json({ error: 'database_error' }, 500)
  }
}
