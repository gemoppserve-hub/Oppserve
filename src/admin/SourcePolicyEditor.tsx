import { useCallback, useEffect, useState, type FormEvent } from 'react'
import './SourcePolicyEditor.css'

type FetchKind = 'rss' | 'html' | 'api' | 'manual'
type Policy = {
  collectionUrl: string
  fetchKind: FetchKind
  cadenceMinutes: number
  timeoutMs: number
  maxResponseBytes: number
  maxRedirects: number
  enabled: boolean
  approvedHosts: string[]
  allowedPathPrefixes: string[]
  robotsAllowedPathPrefixes: string[]
  policyReviewedAt: string | null
  robotsReviewedAt: string | null
}
type DiscoveredEndpoint = {
  url: string
  fetchKind: 'rss' | 'api' | 'html'
  discoveredFrom: 'robots_sitemap' | 'html_alternate' | 'common_path_probe'
  robotsAllowed: boolean | null
}

type Draft = Omit<Policy, 'approvedHosts' | 'allowedPathPrefixes' | 'robotsAllowedPathPrefixes' | 'policyReviewedAt' | 'robotsReviewedAt' | 'cadenceMinutes' | 'timeoutMs' | 'maxResponseBytes' | 'maxRedirects'> & {
  approvedHostsText: string
  allowedPathsText: string
  robotsPathsText: string
  cadenceMinutes: string
  timeoutMs: string
  maxResponseBytes: string
  maxRedirects: string
  confirmPolicyReview: boolean
  confirmRobotsReview: boolean
}

function initialDraft(homepageUrl: string | null): Draft {
  let host = ''
  try { if (homepageUrl) host = new URL(homepageUrl).hostname } catch { /* Leave it blank for manual entry. */ }
  return {
    collectionUrl: homepageUrl ?? '', fetchKind: 'rss', cadenceMinutes: '1440', timeoutMs: '10000',
    maxResponseBytes: '500000', maxRedirects: '2', enabled: false,
    approvedHostsText: host, allowedPathsText: '/', robotsPathsText: '/',
    confirmPolicyReview: false, confirmRobotsReview: false,
  }
}

function lines(value: string): string[] {
  return [...new Set(value.split(/\r?\n/).map(item => item.trim()).filter(Boolean))]
}

export default function SourcePolicyEditor({ sourceId, homepageUrl, authorizationToken, onSaved }: {
  sourceId: string
  homepageUrl: string | null
  authorizationToken: string | null
  onSaved: () => void
}) {
  const [draft, setDraft] = useState<Draft>(() => initialDraft(homepageUrl))
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [discovering, setDiscovering] = useState(false)
  const [discoveryError, setDiscoveryError] = useState('')
  const [discoveryNotice, setDiscoveryNotice] = useState('')
  const [endpoints, setEndpoints] = useState<DiscoveredEndpoint[]>([])

  const authHeaders = useCallback((contentType = false) => {
    const headers = new Headers()
    if (contentType) headers.set('Content-Type', 'application/json')
    if (authorizationToken) headers.set('Authorization', `Bearer ${authorizationToken}`)
    return headers
  }, [authorizationToken])

  useEffect(() => {
    let active = true
    void fetch(`/api/editorial/sources/${sourceId}/policy`, { cache: 'no-store', headers: authHeaders() })
      .then(async response => {
        const body = await response.json() as { policy?: Policy | null; error?: string }
        if (!response.ok) throw new Error(body.error ?? 'Could not load this collection policy.')
        if (!active || !body.policy) return
        const policy = body.policy
        setDraft({
          collectionUrl: policy.collectionUrl,
          fetchKind: policy.fetchKind,
          cadenceMinutes: String(policy.cadenceMinutes),
          timeoutMs: String(policy.timeoutMs),
          maxResponseBytes: String(policy.maxResponseBytes),
          maxRedirects: String(policy.maxRedirects),
          enabled: policy.enabled,
          approvedHostsText: policy.approvedHosts.join('\n'),
          allowedPathsText: policy.allowedPathPrefixes.join('\n'),
          robotsPathsText: policy.robotsAllowedPathPrefixes.join('\n'),
          confirmPolicyReview: Boolean(policy.policyReviewedAt),
          confirmRobotsReview: Boolean(policy.robotsReviewedAt),
        })
      })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : 'Could not load this collection policy.') })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [sourceId, authHeaders])

  function update<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft(current => {
      const next = { ...current, [key]: value }
      const policyChanged = ['collectionUrl', 'fetchKind', 'cadenceMinutes', 'timeoutMs', 'maxResponseBytes', 'maxRedirects', 'approvedHostsText', 'allowedPathsText'].includes(key)
      const robotsChanged = policyChanged || key === 'robotsPathsText'
      if (policyChanged && key !== 'confirmPolicyReview') next.confirmPolicyReview = false
      if (robotsChanged && key !== 'confirmRobotsReview') next.confirmRobotsReview = false
      return next
    })
  }

  async function discoverEndpoints() {
    setDiscovering(true)
    setDiscoveryError('')
    setDiscoveryNotice('')
    setEndpoints([])
    try {
      const response = await fetch(`/api/editorial/sources/${sourceId}/discover-policy`, {
        method: 'POST', headers: authHeaders(true), cache: 'no-store', body: '{}',
      })
      const body = await response.json() as { discovery?: { endpoints: DiscoveredEndpoint[]; notice: string | null }; error?: string }
      if (!response.ok) throw new Error(body.error ?? 'Could not check this source homepage.')
      setEndpoints(body.discovery?.endpoints ?? [])
      setDiscoveryNotice(body.discovery?.notice ?? '')
    } catch (reason) {
      setDiscoveryError(reason instanceof Error ? reason.message : 'Could not check this source homepage.')
    } finally { setDiscovering(false) }
  }

  function copyEndpointToDraft(endpoint: DiscoveredEndpoint) {
    const endpointUrl = new URL(endpoint.url)
    setDraft(current => ({
      ...current,
      collectionUrl: endpoint.url,
      fetchKind: endpoint.fetchKind,
      approvedHostsText: endpointUrl.hostname,
      allowedPathsText: endpointUrl.pathname || '/',
      robotsPathsText: endpoint.robotsAllowed ? endpointUrl.pathname || '/' : '',
      enabled: false,
      confirmPolicyReview: false,
      confirmRobotsReview: false,
    }))
    setNotice('Endpoint copied into the form. Add the announcement page paths it links to, then review source terms and robots.txt before saving.')
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(`/api/editorial/sources/${sourceId}/policy`, {
        method: 'PUT',
        headers: authHeaders(true),
        cache: 'no-store',
        body: JSON.stringify({
          collectionUrl: draft.collectionUrl.trim(),
          fetchKind: draft.fetchKind,
          cadenceMinutes: Number(draft.cadenceMinutes),
          timeoutMs: Number(draft.timeoutMs),
          maxResponseBytes: Number(draft.maxResponseBytes),
          maxRedirects: Number(draft.maxRedirects),
          enabled: draft.enabled,
          approvedHosts: lines(draft.approvedHostsText),
          allowedPathPrefixes: lines(draft.allowedPathsText),
          robotsAllowedPathPrefixes: lines(draft.robotsPathsText),
          confirmPolicyReview: draft.confirmPolicyReview,
          confirmRobotsReview: draft.confirmRobotsReview,
        }),
      })
      const body = await response.json() as { error?: string; issues?: Array<{ path: unknown[]; message: string }> }
      if (!response.ok) {
        const details = body.issues?.map(issue => issue.message).filter(Boolean).join(' ')
        const message = body.error === 'collection_url_outside_allowlist' ? 'The collection URL must match an approved hostname and both allowed path lists.'
          : body.error === 'fetch_kind_not_connected' ? 'This collection type is not connected yet.'
            : details || body.error || 'Could not save this collection policy.'
        throw new Error(message)
      }
      setNotice(draft.enabled ? 'Policy saved and enabled. The deployment-wide collection gate still controls scheduled fetching.' : 'Policy saved with fetching off.')
      onSaved()
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not save this collection policy.') }
    finally { setBusy(false) }
  }

  if (loading) return <div className="source-policy-loading" role="status">Loading collection policy…</div>
  return <form className="source-policy-editor" onSubmit={event => void save(event)}>
    {error && <div className="source-policy-message error" role="alert">{error}</div>}
    {notice && <div className="source-policy-message" role="status">{notice}</div>}
    <div className="source-policy-discovery">
      <button type="button" disabled={discovering || !homepageUrl} onClick={() => void discoverEndpoints()}>{discovering ? 'Checking source…' : 'Find feeds and sitemaps'}</button>
      <small>Checks this trusted source’s homepage and robots.txt for declared feeds or sitemaps. It does not enable collection.</small>
      {discoveryError && <div className="source-policy-message error" role="alert">{discoveryError}</div>}
      {discoveryNotice && <div className="source-policy-message" role="status">{discoveryNotice}</div>}
      {endpoints.map(endpoint => <div className="source-policy-endpoint" key={endpoint.url}>
        <div><strong>{endpoint.fetchKind === 'html' ? 'Sitemap' : endpoint.fetchKind === 'api' ? 'JSON feed' : 'RSS / Atom'}</strong>
          <span>{endpoint.discoveredFrom === 'robots_sitemap' ? 'Declared in robots.txt' : endpoint.discoveredFrom === 'html_alternate' ? 'Linked from homepage' : 'Found at a common sitemap path'} · robots {endpoint.robotsAllowed === null ? 'not checked' : endpoint.robotsAllowed ? 'allows path' : 'disallows path'}</span>
          <code>{endpoint.url}</code></div>
        <button type="button" onClick={() => copyEndpointToDraft(endpoint)}>Use this endpoint</button>
      </div>)}
    </div>
    <label>Collection URL<input required type="url" maxLength={2048} value={draft.collectionUrl} onChange={event => update('collectionUrl', event.target.value)} /></label>
    <div className="source-policy-grid">
      <label>Source page type<select value={draft.fetchKind} onChange={event => update('fetchKind', event.target.value as FetchKind)}><option value="rss">RSS / Atom</option><option value="api">JSON Feed</option><option value="html">HTML page or sitemap</option><option value="manual">Manual only</option></select><small>HTML pages contribute linked page titles and URLs; sitemap XML contributes direct page URLs. JSON collection accepts JSON Feed 1.0 or 1.1.</small></label>
      <label>Check interval (minutes)<input required type="number" min="60" max="43200" step="1" value={draft.cadenceMinutes} onChange={event => update('cadenceMinutes', event.target.value)} /></label>
      <label>Timeout (milliseconds)<input required type="number" min="1000" max="20000" step="1000" value={draft.timeoutMs} onChange={event => update('timeoutMs', event.target.value)} /></label>
      <label>Response limit (bytes)<input required type="number" min="1024" max="2000000" step="1024" value={draft.maxResponseBytes} onChange={event => update('maxResponseBytes', event.target.value)} /></label>
      <label>Redirect limit<input required type="number" min="0" max="3" step="1" value={draft.maxRedirects} onChange={event => update('maxRedirects', event.target.value)} /></label>
    </div>
    <label>Approved hostnames <small>One exact hostname per line. No wildcards.</small><textarea required rows={2} value={draft.approvedHostsText} onChange={event => update('approvedHostsText', event.target.value)} /></label>
    <label>Allowed URL paths <small>Include the feed or sitemap path and the announcement page paths it links to. The endpoint finder only identifies collection URLs; it does not guess item-page paths.</small><textarea required rows={2} value={draft.allowedPathsText} onChange={event => update('allowedPathsText', event.target.value)} /></label>
    <label>Robots.txt permitted paths <small>Include the permitted feed/sitemap path and item-page paths after checking current robots.txt rules.</small><textarea rows={2} value={draft.robotsPathsText} onChange={event => update('robotsPathsText', event.target.value)} /></label>
    <label className="source-policy-check"><input type="checkbox" checked={draft.confirmPolicyReview} onChange={event => update('confirmPolicyReview', event.target.checked)} />I reviewed this source's published terms and the host/path limits above.</label>
    {draft.fetchKind !== 'manual' && <label className="source-policy-check"><input type="checkbox" checked={draft.confirmRobotsReview} onChange={event => update('confirmRobotsReview', event.target.checked)} />I checked robots.txt and the permitted paths match its current rules.</label>}
    <label className="source-policy-check"><input type="checkbox" checked={draft.enabled} onChange={event => update('enabled', event.target.checked)} />Enable scheduled collection for this policy</label>
    <p>New domains found through approved sources appear as suggestions for an administrator. Their links remain candidates until reviewed.</p>
    <button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save collection policy'}</button>
  </form>
}
