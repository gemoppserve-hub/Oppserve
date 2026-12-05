import { useCallback, useEffect, useState } from 'react'
import './PromptWorkflowReviewQueue.css'

type ApiCall = <T>(path: string, init?: RequestInit) => Promise<T>
type ReviewItem = {
  itemId: string
  runId: string
  title: string
  organizer: string
  sourceUrl: string
  status: string
  item: { summary: string; excerpt: string; deadline?: string | null; eventDate?: string | null; fields?: string[]; formats?: string[] }
}

export default function PromptWorkflowReviewQueue({ apiCall, onOpenDraft }: { apiCall: ApiCall; onOpenDraft: (opportunityId: string) => void }) {
  const [items, setItems] = useState<ReviewItem[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const result = await apiCall<{ items: ReviewItem[] }>('/api/admin/research-workflow/review-items')
      setItems(result.items)
    } catch {
      setError('Prompt-led results could not be loaded. Refresh this section to try again.')
    } finally { setLoading(false) }
  }, [apiCall])

  useEffect(() => { void load() }, [load])

  async function decide(item: ReviewItem, decision: 'accept' | 'dismiss') {
    setBusy(item.itemId)
    setError('')
    try {
      const result = await apiCall<{ opportunityId?: string }>(`/api/admin/research-workflow/review-items/${item.itemId}/${decision}`, { method: 'POST', body: '{}' })
      await load()
      if (decision === 'accept' && result.opportunityId) onOpenDraft(result.opportunityId)
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : ''
      setError(code === 'source_requires_admin_review'
        ? 'The cited source needs an administrator decision before this can become a draft.'
        : code === 'acceptance_in_progress'
          ? 'This item is already being accepted. Refresh the review list in a moment.'
          : 'Oppserve could not update this review item. Refresh and try again.')
    } finally { setBusy('') }
  }

  return <section className="workflow-review-queue" aria-labelledby="workflow-review-title">
    <div className="workflow-review-head"><div><span className="staff-eyebrow">PROMPT-LED RESULTS</span><h3 id="workflow-review-title">Research results to review</h3></div><span>{loading ? 'Loading…' : `${items.length} waiting`}</span></div>
    <p>These leads came from the staged research prompts. Review the cited announcement, then accept an item to create a private Draft for completion.</p>
    {error && <p className="workflow-review-error" role="alert">{error}</p>}
    {loading ? <div className="workflow-review-empty" role="status">Loading prompt-led results…</div> : items.length === 0
      ? <div className="workflow-review-empty">No prompt-led results are waiting for review.</div>
      : <div className="workflow-review-list">{items.map(item => <article key={item.itemId} className="workflow-review-item">
        <div className="workflow-review-item-copy"><span className="workflow-review-tag">NEEDS REVIEW · {item.item.fields?.length ?? 0} suggested field{item.item.fields?.length === 1 ? '' : 's'}</span><h4>{item.title}</h4><p className="workflow-review-organizer">{item.organizer}</p><p>{item.item.summary}</p>
          <dl><div><dt>Deadline</dt><dd>{item.item.deadline || 'Not found'}</dd></div><div><dt>Event</dt><dd>{item.item.eventDate || 'Not found'}</dd></div></dl>
          <q>{item.item.excerpt}</q><a href={item.sourceUrl} target="_blank" rel="noopener noreferrer">Open cited announcement ↗</a>
        </div>
        <div className="workflow-review-actions"><button type="button" className="workflow-review-accept" onClick={() => void decide(item, 'accept')} disabled={Boolean(busy)}>{busy === item.itemId ? 'Saving…' : 'Accept and create Draft'}</button><button type="button" onClick={() => void decide(item, 'dismiss')} disabled={Boolean(busy)}>Dismiss</button></div>
      </article>)}</div>}
  </section>
}
