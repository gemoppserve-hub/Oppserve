import { useState } from 'react'
import { initialSourceReviewQueue } from '../data/initialSourceReviewQueue'
import './OperationsPreview.css'

const resources = [
  { name: 'Workers AI', amount: '1,840 / 8,500 neurons', percent: 22, detail: 'Illustrative app estimate · resets at 00:00 UTC' },
  { name: 'Source checks', amount: '5 / 12 daily scans', percent: 42, detail: 'Illustrative app count · low-priority collection pauses at 70%' },
  { name: 'Worker requests', amount: '12,400 / 80,000 requests', percent: 16, detail: 'Illustrative app estimate · shared account limit is not shown' },
  { name: 'D1 database', amount: '740k / 4.0m rows read', percent: 19, detail: 'Illustrative app estimate · rows written: 8,200 / 80,000' },
]

const candidates = [
  {
    id: 'example-journal-call', title: 'Call for conservation case studies', source: 'Example public journal feed', age: '24 min ago', kind: 'New candidate',
    excerpt: 'Submit a 250-word abstract by 30 September 2027. Limited travel bursaries may be available.',
    claims: [
      { field: 'Deadline', state: 'Quoted', value: '30 September 2027', evidence: ['Submit a 250-word abstract by 30 September 2027.'] },
      { field: 'Funding', state: 'Unclear', value: 'Needs editor review', evidence: ['Limited travel bursaries may be available.'] },
    ],
    canDraft: true,
  },
  {
    id: 'example-date-conflict', title: 'Annual heritage research meeting', source: 'Example heritage society feed', age: '2 hours ago', kind: 'Date conflict',
    excerpt: 'Page header: "Deadline 15 August 2027." Body text: "Submit by 30 September 2027."',
    claims: [
      { field: 'Deadline', state: 'Conflicting', value: 'Two dates found', evidence: ['Deadline 15 August 2027.', 'Submit by 30 September 2027.'] },
      { field: 'Funding', state: 'Unknown', value: 'No evidence found', evidence: [] },
    ],
    canDraft: false,
  },
  {
    id: 'example-support-call', title: 'Early-career presentation support', source: 'Example funding bulletin', age: 'Yesterday', kind: 'Funding evidence',
    excerpt: 'Reduced registration fees may be available to early-career presenters.',
    claims: [
      { field: 'Eligibility', state: 'Quoted', value: 'Early-career presenters', evidence: ['early-career presenters'] },
      { field: 'Funding', state: 'Unclear', value: 'Fee reduction is possible', evidence: ['Reduced registration fees may be available'] },
    ],
    canDraft: true,
  },
]

export function OperationsPreview({ onBack }: { onBack: () => void }) {
  const [view, setView] = useState<'operations' | 'review'>('operations')
  const [decisions, setDecisions] = useState<Record<string, string>>({})
  const pendingCandidates = candidates.filter(candidate => !decisions[candidate.id])
  const decide = (candidateId: string, action: string) => setDecisions(current => ({ ...current, [candidateId]: action }))

  return <main className="ops-page">
    <header className="ops-topbar">
      <div className="ops-brand"><svg className="ops-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4"/></svg><span>OPPSERVE <b>STAFF</b></span></div>
      <button className="ops-back" onClick={onBack}><span>Back to catalogue</span></button>
    </header>

    <div className="ops-content">
      <div className="ops-preview-banner" role="status">
        <span className="ops-preview-dot" /> Local interface preview · figures and candidate records are synthetic. Source leads are researched but unapproved; collection is disabled. Review decisions are temporary.
      </div>

      <nav className="ops-tabs" aria-label="Preview sections">
        <button className={view === 'operations' ? 'active' : ''} aria-current={view === 'operations' ? 'page' : undefined} onClick={() => setView('operations')}>Operations</button>
        <button className={view === 'review' ? 'active' : ''} aria-current={view === 'review' ? 'page' : undefined} onClick={() => setView('review')}>Editorial review <span>{pendingCandidates.length}</span></button>
      </nav>

      {view === 'review' ? <>
        <section className="ops-heading">
          <div><div className="ops-eyebrow">EDITORIAL · DEVELOPMENT PREVIEW</div><h1>Review the evidence <em>before a decision.</em></h1><p>AI suggestions stay separate from source text. Nothing here can be published.</p></div>
          <button className="ops-reset-button" onClick={() => setDecisions({})}>Reset sample decisions</button>
        </section>
        <div className="ops-review-summary"><b>{pendingCandidates.length} sample candidates waiting</b><span>Conflicts and unsupported claims are called out for a person to resolve.</span></div>
        {pendingCandidates.length ? <div className="ops-candidate-list">{pendingCandidates.map(candidate => <article className="ops-candidate" key={candidate.id}>
          <div className="ops-candidate-top"><span className="ops-queue-kind">{candidate.kind}</span><small>{candidate.age}</small></div>
          <h2>{candidate.title}</h2><div className="ops-candidate-source">{candidate.source}</div>
          <div className="ops-candidate-excerpt"><span>SOURCE EXCERPT</span><p>“{candidate.excerpt}”</p></div>
          <div className="ops-claims-heading"><b>AI suggestions · review required</b><small>Quotes are checked against this synthetic source text.</small></div>
          <div className="ops-claims">{candidate.claims.map(claim => <div className="ops-claim" key={claim.field}>
            <span className="ops-claim-field">{claim.field}</span><span className={`ops-claim-state ${claim.state.toLowerCase()}`}>{claim.state}</span><b>{claim.value}</b><small>{claim.evidence.length ? `Evidence: ${claim.evidence.map(quote => `“${quote}”`).join(' · ')}` : 'No matching evidence quote on this source.'}</small>
          </div>)}</div>
          <div className="ops-candidate-actions"><button className="ops-draft-button" disabled={!candidate.canDraft} title={!candidate.canDraft ? 'Resolve the date conflict before marking this for a draft' : undefined} onClick={() => decide(candidate.id, 'Draft marked in this preview')}>Mark for draft</button><button onClick={() => decide(candidate.id, 'Duplicate noted in this preview')}>Mark duplicate</button><button onClick={() => decide(candidate.id, 'Dismissed in this preview')}>Dismiss</button></div>
        </article>)}</div> : <div className="ops-review-empty"><span aria-hidden="true">✓</span><b>Sample queue cleared</b><p>Reset the sample decisions to review the synthetic candidates again.</p></div>}
        <p className="ops-review-safety">These buttons only change this temporary preview. They do not contact the server, save data, or publish opportunities.</p>
      </> : <>

      <section className="ops-heading">
        <div><div className="ops-eyebrow">ADMINISTRATION · DEVELOPMENT PREVIEW</div><h1>System health</h1><p>Check the queues and services that may need action. Open a section for more detail.</p></div>
        <div className="ops-mode"><span className="ops-mode-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m5 12.5 4.5 4L19 7"/></svg></span><div><small>APP MODE · SAMPLE</small><b>Normal</b></div></div>
      </section>

      <section className="ops-overview" aria-label="Operational summary">
        <article className="ops-overview-card needs-attention"><div><span className="ops-eyebrow">EDITORIAL QUEUE</span><strong>{pendingCandidates.length}</strong><p>{pendingCandidates.length === 1 ? 'sample candidate' : 'sample candidates'} waiting · one date conflict needs review</p></div><button onClick={() => setView('review')}>Review candidates</button></article>
        <article className="ops-overview-card needs-attention"><div><span className="ops-eyebrow">SOURCE FRESHNESS</span><strong>2</strong><p>overdue of 14 active trusted sources</p></div><span className="ops-overview-note">12 checked on schedule</span></article>
        <article className="ops-overview-card"><div><span className="ops-eyebrow">RESOURCE BUDGETS</span><strong>42%</strong><p>highest sample usage · source checks</p></div><span className="ops-overview-note">All figures illustrative</span></article>
      </section>

      <div className="ops-disclosure-stack">
        <details className="ops-panel ops-disclosure">
          <summary><span>Resource budgets and forecasts</span><small>Peak sample use: 42%</small></summary>
          <section className="ops-disclosure-content" aria-label="Illustrative daily resource budgets">
            <div className="ops-panel-heading"><div><span className="ops-eyebrow">RESOURCE GUARDRAILS</span><h2>Usage stays inside the reserve</h2></div><span className="ops-reset">Sample reset · 00:00 UTC</span></div>
            <div className="ops-thresholds" aria-label="Illustrative usage modes"><span className="active">Normal <i /></span><span>Notice <i /></span><span>Protect <i /></span><span>Cooldown <i /></span><span>Core-only <i /></span></div>
            <div className="ops-resource-list">{resources.map(resource => <div className="ops-resource" key={resource.name}>
              <div className="ops-resource-label"><b>{resource.name}</b><strong>{resource.amount}</strong></div>
              <div className="ops-meter" role="img" aria-label={`${resource.name}: illustrative usage ${resource.percent}%`}><span style={{ width: `${resource.percent}%` }} /></div>
              <small>{resource.detail}</small>
            </div>)}</div>
            <div className="ops-reserve-note"><p>The app pauses optional work before a provider limit. Cloudflare’s own dashboard remains authoritative for account-wide usage.</p></div>
          </section>
        </details>

        <details className="ops-panel ops-disclosure">
          <summary><span>Automation controls</span><small>Read-only · 4 features</small></summary>
          <section className="ops-disclosure-content" aria-label="Illustrative automation state">
            <div className="ops-panel-heading"><div><span className="ops-eyebrow">FEATURE CONTROLS</span><h2>Protect the essentials</h2></div></div>
            <p className="ops-panel-intro">Controls are preview-only until administrator sign-in and server-side enforcement are connected.</p>
            <div className="ops-switch-list"><FeatureSwitch label="AI extraction" state="Disabled · adapter only" paused /><FeatureSwitch label="Low-priority source checks" state="Disabled · no sources" paused /><FeatureSwitch label="Telegram alerts" state="Not connected" paused /><FeatureSwitch label="Popularity updates" state="Later phase" paused /></div>
            <span className="ops-readonly">READ-ONLY PREVIEW</span>
          </section>
        </details>

        <details className="ops-panel ops-disclosure">
          <summary><span>Potential sources to verify</span><small>{initialSourceReviewQueue.length} unapproved leads</small></summary>
          <section className="ops-disclosure-content" aria-label="Unapproved source leads">
            <p className="ops-panel-intro">These leads are not monitored. Confirm the organization and authority before adding a source to the registry.</p>
            <div className="ops-source-list">{initialSourceReviewQueue.map(source => <div className="ops-source-row" key={source.id}>
              <span className="ops-source-icon review" aria-hidden="true">!</span>
              <div><b>{source.displayName}</b><small>{source.note}</small>{source.sourceUrl && <a href={source.sourceUrl} target="_blank" rel="noopener noreferrer">{source.sourceTitle}</a>}</div><span className="ops-status">{source.state === 'needs_disambiguation' ? 'Clarify' : 'Review'}</span>
            </div>)}</div>
          </section>
        </details>
      </div>
      </>}

      <footer className="ops-footer"><span>PRIVATE DEVELOPMENT PREVIEW</span><span>Reader preferences and identities are not shown here.</span></footer>
    </div>
  </main>
}

function FeatureSwitch({ label, state, paused = false }: { label: string; state: string; paused?: boolean }) {
  return <div className="ops-switch-row"><span>{label}</span><span className={`ops-switch-state ${paused ? 'paused' : ''}`}><i />{state}</span></div>
}
