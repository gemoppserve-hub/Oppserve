import { useCallback, useEffect, useState } from 'react'
import './TaxonomySuggestionsPanel.css'

type ApiCall = <T>(path: string, init?: RequestInit) => Promise<T>
type Field = { id: string; label: string; icon: string; interests: string[] }
type Suggestion = {
  proposalId: string; kind: 'field' | 'interest' | 'opportunity_type' | 'participation_format'; label: string
  parentFieldId: string | null; rationale: string; evidenceQuote: string | null; evidenceUrl: string | null
  opportunityId: string | null; opportunityTitle: string | null; sourceWorkflow: string; occurrences: number
  status: 'pending'; createdAt: string; lastSeenAt: string
}
type Taxonomy = { taxonomyVersion: number; active: { fields: Field[]; opportunityTypes: string[]; opportunityTypeLabels?: Record<string, string>; participationFormats: string[]; participationFormatLabels?: Record<string, string> }; suggestions: Suggestion[] }
type Props = { apiCall: ApiCall; onChanged?: () => void }
type Resolution = 'add' | 'map' | 'dismiss'

const kindNames: Record<Suggestion['kind'], string> = { field: 'Research field', interest: 'Research interest', opportunity_type: 'Opportunity type', participation_format: 'Participation format' }

export default function TaxonomySuggestionsPanel({ apiCall, onChanged }: Props) {
  const [data, setData] = useState<Taxonomy | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [feedback, setFeedback] = useState<Record<string, string>>({})
  const [resolution, setResolution] = useState<Record<string, Resolution>>({})
  const [canonical, setCanonical] = useState<Record<string, string>>({})
  const [labels, setLabels] = useState<Record<string, string>>({})
  const [parents, setParents] = useState<Record<string, string>>({})

  const load = useCallback(async () => {
    setLoading(true)
    try { setData(await apiCall<Taxonomy>('/api/admin/taxonomy')); setError('') }
    catch { setError('Taxonomy suggestions could not be loaded. Refresh to try again.') }
    finally { setLoading(false) }
  }, [apiCall])
  // eslint-disable-next-line react/set-state-in-effect -- load initial staff queue
  useEffect(() => { void load() }, [load])

  const choices = (s: Suggestion): Array<{ id: string; label: string }> => {
    if (!data) return []
    if (s.kind === 'field') return data.active.fields.map(f => ({ id: f.id, label: f.label }))
    if (s.kind === 'interest') return data.active.fields.flatMap(f => f.interests.map(i => ({ id: i, label: `${i} · ${f.label}` })))
    const values = s.kind === 'opportunity_type' ? data.active.opportunityTypes : data.active.participationFormats
    const labels = s.kind === 'opportunity_type' ? data.active.opportunityTypeLabels : data.active.participationFormatLabels
    return values.map(v => ({ id: v, label: labels?.[v] ?? v.replace(/[-_]+/g, ' ') }))
  }

  async function resolve(s: Suggestion, action: Resolution) {
    const id = s.proposalId
    const body: { action: Resolution; canonicalId?: string; label?: string; parentFieldId?: string; icon?: string } = { action }
    if (action === 'add') {
      const label = (labels[id] ?? s.label).trim()
      if (!label) { setFeedback(x => ({ ...x, [id]: 'Enter a label before adding.' })); return }
      body.label = label
      if (s.kind === 'interest') {
        if (!parents[id]) { setFeedback(x => ({ ...x, [id]: 'Choose a parent field before adding this interest.' })); return }
        body.parentFieldId = parents[id]
      }
    }
    if (action === 'map') {
      if (!canonical[id]) { setFeedback(x => ({ ...x, [id]: 'Choose an existing canonical entry first.' })); return }
      body.canonicalId = canonical[id]
    }
    setBusy(id); setFeedback(x => ({ ...x, [id]: '' }))
    try {
      await apiCall<{ ok: true; taxonomyVersion: number }>(`/api/admin/taxonomy/proposals/${encodeURIComponent(id)}/resolve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      setFeedback(x => ({ ...x, [id]: action === 'dismiss' ? 'Suggestion dismissed.' : action === 'add' ? 'Added to the active taxonomy.' : 'Mapped to the selected term for future classification.' }))
      await load(); onChanged?.()
    } catch { setFeedback(x => ({ ...x, [id]: 'Could not resolve this suggestion. Refresh and try again.' })) }
    finally { setBusy('') }
  }

  return <section className="taxonomy-suggestions" aria-labelledby="taxonomy-suggestions-title">
    <div className="taxonomy-suggestions-head"><div><span className="taxonomy-eyebrow">TAXONOMY REVIEW</span><h3 id="taxonomy-suggestions-title">Suggested taxonomy updates</h3></div><div className="taxonomy-head-actions"><span>{loading ? 'Loading…' : `${data?.suggestions.length ?? 0} pending`}</span><button type="button" onClick={() => void load()} disabled={loading}>Refresh</button></div></div>
    <p className="taxonomy-intro">Review terms found in opportunity research. Suggestions stay inactive until staff approves, maps, saves an alias, or dismisses them.</p>
    {data && <p className="taxonomy-version">Active taxonomy version {data.taxonomyVersion}</p>}
    {error && <p className="taxonomy-error" role="alert">{error}</p>}
    {loading ? <div className="taxonomy-empty" role="status">Loading taxonomy suggestions…</div> : data?.suggestions.length === 0
      ? <div className="taxonomy-empty">No taxonomy suggestions are waiting for review.</div>
      : <div className="taxonomy-list">{data?.suggestions.map(s => {
        const action = resolution[s.proposalId] ?? 'add'
        const existing = choices(s)
        return <article className="taxonomy-card" key={s.proposalId}>
          <div className="taxonomy-card-main"><div className="taxonomy-card-title"><span className="taxonomy-kind">{kindNames[s.kind]}</span>{s.occurrences > 1 && <span className="taxonomy-duplicates">Seen {s.occurrences} times</span>}</div>
            <h4>{s.label}</h4>{s.parentFieldId && <p className="taxonomy-parent">Suggested under {data?.active.fields.find(f => f.id === s.parentFieldId)?.label ?? s.parentFieldId}</p>}
            {s.rationale && <p className="taxonomy-rationale">{s.rationale}</p>}
            {(s.evidenceQuote || s.opportunityTitle || s.sourceWorkflow) && <details className="taxonomy-evidence"><summary>Evidence and source</summary>
              {s.evidenceQuote && <blockquote>{s.evidenceQuote}</blockquote>}
              {s.opportunityTitle && <p>Opportunity: <strong>{s.opportunityTitle}</strong></p>}
              <p>Source workflow: {s.sourceWorkflow}</p>
              {s.evidenceUrl && <a href={s.evidenceUrl} target="_blank" rel="noopener noreferrer">Open evidence source ↗</a>}
            </details>}
          </div>
          <div className="taxonomy-resolution">
            <label>Review action<select value={action} onChange={e => setResolution(x => ({ ...x, [s.proposalId]: e.target.value as Resolution }))} disabled={busy === s.proposalId}>
              <option value="add">Add as new term</option><option value="map">Map to existing term</option><option value="dismiss">Dismiss suggestion</option>
            </select></label>
            {action === 'add' && <>
              <label>Active label<input value={labels[s.proposalId] ?? s.label} onChange={e => setLabels(x => ({ ...x, [s.proposalId]: e.target.value }))} disabled={busy === s.proposalId} /></label>
              {s.kind === 'interest' && <label>Parent field<select value={parents[s.proposalId] ?? ''} onChange={e => setParents(x => ({ ...x, [s.proposalId]: e.target.value }))} disabled={busy === s.proposalId}><option value="">Choose a field</option>{data?.active.fields.map(f => <option key={f.id} value={f.id}>{f.label}</option>)}</select></label>}
            </>}
            {action === 'map' && <label>Existing {s.kind === 'interest' ? 'interest' : 'canonical term'}<select value={canonical[s.proposalId] ?? ''} onChange={e => setCanonical(x => ({ ...x, [s.proposalId]: e.target.value }))} disabled={busy === s.proposalId}><option value="">Choose an existing term</option>{existing.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}</select></label>}
            <button className="taxonomy-submit" type="button" disabled={busy === s.proposalId} onClick={() => void resolve(s, action)}>{busy === s.proposalId ? 'Saving…' : action === 'add' ? 'Add to active taxonomy' : action === 'map' ? 'Map suggestion' : 'Dismiss suggestion'}</button>
            {feedback[s.proposalId] && <p role="status" className="taxonomy-feedback">{feedback[s.proposalId]}</p>}
          </div>
        </article>
      })}</div>}
  </section>
}
