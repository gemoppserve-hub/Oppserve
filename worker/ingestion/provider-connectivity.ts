export type ConnectivityProviderId = 'gemini' | 'openrouter' | 'groq'
export type ConnectivityState =
  | 'not_configured'
  | 'connection_failure'
  | 'authentication_failure'
  | 'quota_or_rate_limit'
  | 'model_or_request_failure'
  | 'invalid_response'
  | 'success'

export interface ConnectivityResult {
  provider: ConnectivityProviderId
  state: ConnectivityState
  configuration: 'ready' | 'missing_key' | 'missing_model' | 'invalid_model'
  requestedModel: string | null
  httpStatus: number | null
  checkedAt: string
}

export interface ConnectivityEnv {
  GEMINI_API_KEY?: string
  GEMINI_URL_CONTEXT_MODEL?: string
  OPENROUTER_API_KEY?: string
  GROQ_API_KEY?: string
}

const OPENROUTER_MODEL = 'openrouter/free'
const GROQ_MODEL = 'openai/gpt-oss-120b'
const MARKER = 'OPPSERVE_CONNECTIVITY_OK'
const PROMPT = `Reply with exactly this text and nothing else: ${MARKER}`
const GEMINI_MODEL_PATTERN = /^[a-z0-9.-]{3,100}$/i

function result(
  provider: ConnectivityProviderId,
  state: ConnectivityState,
  configuration: ConnectivityResult['configuration'],
  requestedModel: string | null,
  httpStatus: number | null = null,
): ConnectivityResult {
  return { provider, state, configuration, requestedModel, httpStatus, checkedAt: new Date().toISOString() }
}

function classifyHttpFailure(status: number): ConnectivityState {
  if (status === 401 || status === 403) return 'authentication_failure'
  if (status === 429) return 'quota_or_rate_limit'
  if (status >= 500) return 'connection_failure'
  return 'model_or_request_failure'
}

function hasMarker(value: unknown): boolean {
  return typeof value === 'string' && value.trim() === MARKER
}

/** One isolated, fixed-prompt request. Does not read or write catalogue or usage data. */
export async function checkProviderConnectivity(
  provider: ConnectivityProviderId,
  env: ConnectivityEnv,
): Promise<ConnectivityResult> {
  if (provider === 'gemini') {
    if (typeof env.GEMINI_API_KEY !== 'string' || !env.GEMINI_API_KEY.trim()) {
      return result(provider, 'not_configured', 'missing_key', null)
    }
    if (typeof env.GEMINI_URL_CONTEXT_MODEL !== 'string' || !env.GEMINI_URL_CONTEXT_MODEL.trim()) {
      return result(provider, 'not_configured', 'missing_model', null)
    }
    const model = env.GEMINI_URL_CONTEXT_MODEL.trim()
    if (!GEMINI_MODEL_PATTERN.test(model)) return result(provider, 'not_configured', 'invalid_model', null)

    let response: Response
    try {
      response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ parts: [{ text: PROMPT }] }],
          generationConfig: { maxOutputTokens: 16, temperature: 0 },
        }),
        signal: AbortSignal.timeout(15_000),
      })
    } catch {
      return result(provider, 'connection_failure', 'ready', model)
    }
    if (!response.ok) return result(provider, classifyHttpFailure(response.status), 'ready', model, response.status)

    try {
      const payload = await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }> }
      const text = payload.candidates?.[0]?.content?.parts?.map(part => typeof part.text === 'string' ? part.text : '').join('')
      return result(provider, hasMarker(text) ? 'success' : 'invalid_response', 'ready', model, response.status)
    } catch {
      return result(provider, 'invalid_response', 'ready', model, response.status)
    }
  }

  if (provider === 'groq') {
    if (typeof env.GROQ_API_KEY !== 'string' || !env.GROQ_API_KEY.trim()) {
      return result(provider, 'not_configured', 'missing_key', GROQ_MODEL)
    }

    let response: Response
    try {
      response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.GROQ_API_KEY}` },
        body: JSON.stringify({
          model: GROQ_MODEL,
          messages: [{ role: 'user', content: PROMPT }],
          max_completion_tokens: 256,
          temperature: 1,
          reasoning_effort: 'low',
        }),
        signal: AbortSignal.timeout(15_000),
      })
    } catch {
      return result(provider, 'connection_failure', 'ready', GROQ_MODEL)
    }
    if (!response.ok) return result(provider, classifyHttpFailure(response.status), 'ready', GROQ_MODEL, response.status)

    try {
      const payload = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> }
      const content = payload.choices?.[0]?.message?.content
      return result(provider, hasMarker(content) ? 'success' : 'invalid_response', 'ready', GROQ_MODEL, response.status)
    } catch {
      return result(provider, 'invalid_response', 'ready', GROQ_MODEL, response.status)
    }
  }

  if (typeof env.OPENROUTER_API_KEY !== 'string' || !env.OPENROUTER_API_KEY.trim()) {
    return result(provider, 'not_configured', 'missing_key', OPENROUTER_MODEL)
  }

  let response: Response
  try {
    response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
        'HTTP-Referer': 'https://oppserve.pages.dev',
        'X-Title': 'Oppserve',
      },
      body: JSON.stringify({
        model: OPENROUTER_MODEL,
        messages: [{ role: 'user', content: PROMPT }],
        max_tokens: 16,
        temperature: 0,
      }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    return result(provider, 'connection_failure', 'ready', OPENROUTER_MODEL)
  }
  if (!response.ok) return result(provider, classifyHttpFailure(response.status), 'ready', OPENROUTER_MODEL, response.status)

  try {
    const payload = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> }
    const content = payload.choices?.[0]?.message?.content
    const text = typeof content === 'string' ? content : Array.isArray(content)
      ? content.flatMap(part => typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string' ? [part.text] : []).join('')
      : ''
    return result(provider, hasMarker(text) ? 'success' : 'invalid_response', 'ready', OPENROUTER_MODEL, response.status)
  } catch {
    return result(provider, 'invalid_response', 'ready', OPENROUTER_MODEL, response.status)
  }
}
