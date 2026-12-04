import { useState, type FormEvent } from 'react'
import './PromptPlayground.css'

type PromptPlaygroundResult = {
  provider: 'openrouter'
  requestedModel: 'openrouter/free'
  servedModel: string | null
  webSearchRequested: boolean
  response: string
  citations: Array<{ url: string; title: string | null; excerpt: string | null }>
  usage: { promptTokens: number | null; completionTokens: number | null; totalTokens: number | null; costUsd: number | null } | null
}

type ApiCall = <T>(path: string, init?: RequestInit) => Promise<T>

function describePromptError(error: unknown): string {
  const code = error instanceof Error ? error.message : ''
  const details = typeof error === 'object' && error !== null && 'details' in error && typeof error.details === 'object' && error.details !== null
    ? error.details as Record<string, unknown>
    : null
  const diagnostic = details && typeof details.diagnostics === 'object' && details.diagnostics !== null
    ? details.diagnostics as Record<string, unknown>
    : null
  const elapsedSeconds = typeof diagnostic?.elapsedMs === 'number'
    ? `${(diagnostic.elapsedMs / 1_000).toFixed(1)}s`
    : 'unknown duration'
  const safeErrorName = typeof diagnostic?.errorName === 'string' ? diagnostic.errorName : 'unknown error'
  if (code === 'openrouter_not_configured') return 'OpenRouter is not configured in this deployment.'
  if (code === 'provider_timeout') {
    const timeoutSeconds = typeof diagnostic?.timeoutMs === 'number' ? diagnostic.timeoutMs / 1_000 : 120
    return `OpenRouter did not return a response within ${timeoutSeconds} seconds (${elapsedSeconds}; ${safeErrorName}). The request timed out.`
  }
  if (code === 'provider_connection_failure') return `Oppserve received no HTTP response from OpenRouter (${safeErrorName}; ${elapsedSeconds}). This points to a network or TLS failure before an HTTP response.`
  if (code === 'provider_authentication_failure') return 'OpenRouter rejected the configured API key.'
  if (code === 'provider_rate_limited') return 'OpenRouter returned a rate limit. Try again later.'
  if (code === 'provider_payment_required') return 'OpenRouter rejected this request because the account or selected search route requires available credits.'
  if (code === 'provider_no_text') {
    const fields = [
      `HTTP ${typeof diagnostic?.httpStatus === 'number' ? diagnostic.httpStatus : 'unknown'}`,
      `model ${typeof diagnostic?.servedModel === 'string' ? diagnostic.servedModel : 'not reported'}`,
      `finish ${typeof diagnostic?.finishReason === 'string' ? diagnostic.finishReason : 'not reported'}`,
      `content ${typeof diagnostic?.contentKind === 'string' ? diagnostic.contentKind : 'not reported'}`,
      `${typeof diagnostic?.toolCallCount === 'number' ? diagnostic.toolCallCount : 0} tool calls`,
      `${typeof diagnostic?.citationCount === 'number' ? diagnostic.citationCount : 0} citations`,
      diagnostic?.refusalPresent === true ? 'refusal present' : null,
    ].filter(Boolean)
    return `OpenRouter responded but Oppserve found no text to display (${fields.join(' · ')}).`
  }
  if (code === 'provider_invalid_response') return `OpenRouter returned a response Oppserve could not read (HTTP ${typeof diagnostic?.httpStatus === 'number' ? diagnostic.httpStatus : 'unknown'}; ${diagnostic?.responseParsed === false ? 'response was not valid JSON or exceeded the response limit' : 'unexpected response shape'}).`
  if (code === 'provider_request_failure') {
    const status = typeof diagnostic?.httpStatus === 'number'
      ? diagnostic.httpStatus
      : typeof details?.statusCode === 'number' ? details.statusCode : 'unknown'
    return `OpenRouter rejected or could not complete this request (HTTP ${status}).`
  }
  return 'The prompt request could not be completed.'
}

export default function PromptPlayground({ apiCall }: { apiCall: ApiCall }) {
  const [prompt, setPrompt] = useState('')
  const [webSearch, setWebSearch] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<PromptPlaygroundResult | null>(null)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!prompt.trim() || busy) return
    setBusy(true)
    setError('')
    setResult(null)
    try {
      const response = await apiCall<PromptPlaygroundResult>('/api/admin/operations/prompt-test', {
        method: 'POST',
        body: JSON.stringify({ prompt, webSearch }),
      })
      setResult(response)
    } catch (reason) {
      setError(describePromptError(reason))
    } finally {
      setBusy(false)
    }
  }

  return <section className="staff-prompt-playground" aria-labelledby="prompt-playground-title">
    <div className="staff-ops-panel-title">
      <div><span className="staff-eyebrow">PRIVATE ADMIN TEST</span><h3 id="prompt-playground-title">OpenRouter prompt playground</h3></div>
      <span>Fixed model · openrouter/free</span>
    </div>
    <p className="staff-prompt-playground-intro">Send your own prompt through Oppserve’s configured OpenRouter API. This does not read from or write to the catalogue, and the prompt and response are not saved by Oppserve.</p>
    <form onSubmit={event => void submit(event)}>
      <label htmlFor="staff-prompt-playground-input">Prompt</label>
      <textarea id="staff-prompt-playground-input" value={prompt} onChange={event => setPrompt(event.target.value)}
        maxLength={12_000} rows={8} required placeholder="Write the prompt you want to try…" />
      <div className="staff-prompt-playground-controls">
        <label className="staff-prompt-search-toggle">
          <input type="checkbox" checked={webSearch} onChange={event => setWebSearch(event.target.checked)} />
          <span>Allow model-directed web search</span>
        </label>
        <button type="submit" disabled={busy || !prompt.trim()}>{busy ? 'Waiting for OpenRouter…' : 'Send prompt'}</button>
      </div>
      {webSearch && <p className="staff-prompt-playground-cost-note">Model-directed search uses provider-native search only, with up to 3 searches. No third-party search-engine fallback is enabled. If the free model route selects an endpoint without native search, the request may fail.</p>}
    </form>
    {error && <p className="staff-prompt-playground-error" role="alert">{error}</p>}
    {result && <div className="staff-prompt-playground-result" aria-live="polite">
      <div className="staff-prompt-result-meta">
        <span>Served by {result.servedModel ?? 'OpenRouter model not reported'}</span>
        {result.usage && <span>{result.usage.totalTokens === null ? 'Token usage not reported' : `${result.usage.totalTokens.toLocaleString()} tokens`}{result.usage.costUsd === null ? '' : ` · $${result.usage.costUsd.toFixed(6)} reported`}</span>}
      </div>
      <pre>{result.response}</pre>
      {result.webSearchRequested && result.citations.length === 0 && <p className="staff-prompt-no-citations">No structured source citations were returned with this response.</p>}
      {result.citations.length > 0 && <div className="staff-prompt-citations">
        <h4>Sources returned by the provider</h4>
        <ol>{result.citations.map(citation => <li key={citation.url}>
          <a href={citation.url} target="_blank" rel="noreferrer">{citation.title || citation.url}</a>
          {citation.excerpt && <p>{citation.excerpt}</p>}
        </li>)}</ol>
      </div>}
    </div>}
  </section>
}
