import { useEffect, useState, type FormEvent } from 'react'
import { fields as builtInFields, type AlertCategory } from '../domain/taxonomy'
import { Glyph } from '../ui/Glyph'
import { useModalFocus } from '../ui/useModalFocus'
import './TelegramAlerts.css'

const generalTopics: Array<{ id: AlertCategory; label: string; detail: string }> = [
  { id: 'new_opportunities', label: 'New opportunities', detail: 'New calls and openings across the catalogue' },
  { id: 'upcoming_deadlines', label: 'Upcoming deadlines', detail: 'A reminder before a published closing date' },
  { id: 'funding_support', label: 'Funding and fee support', detail: 'New or updated participation support' },
]

export default function TelegramAlerts({ selected, onChange, onClose, fields = builtInFields }: {
  selected: AlertCategory[]
  fields?: ReadonlyArray<{ id: string; label: string }>
  onChange: (value: AlertCategory[]) => void
  onClose: () => void
}) {
  const dialogRef = useModalFocus(onClose)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [link, setLink] = useState('')
  const [expiresAt, setExpiresAt] = useState('')

  useEffect(() => {
    const previousBodyOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = previousBodyOverflow }
  }, [])

  function toggle(category: AlertCategory) {
    onChange(selected.includes(category)
      ? selected.filter(item => item !== category)
      : [...selected, category].slice(0, 12))
    setLink('')
    setMessage('')
  }

  async function createLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selected.length || busy) return
    setBusy(true)
    setLink('')
    setMessage('')
    try {
      const response = await fetch('/api/alerts/telegram/link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ categories: selected }),
      })
      const body = await response.json() as { link?: unknown; expiresAt?: unknown; error?: unknown; reason?: unknown; resetAt?: unknown }
      if (!response.ok || typeof body.link !== 'string' || !body.link.startsWith('https://t.me/')) {
        if (response.status === 429 && typeof body.resetAt === 'string') {
          const reset = new Date(body.resetAt)
          const resetLabel = Number.isNaN(reset.getTime()) ? '' : ` Try again after ${reset.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.`
          const reason = body.reason === 'daily_link_budget'
            ? "Today's setup link allowance is used."
            : 'There are already several active setup links awaiting confirmation.'
          setMessage(`${reason}${resetLabel} Your selected topics remain on this device.`)
        } else setMessage(response.status === 503
          ? 'Telegram setup is not enabled yet. Your selected topics remain on this device; no Telegram account or link was created.'
          : 'We could not create a setup link. Your selected topics are still saved on this device.')
        return
      }
      setLink(body.link)
      setExpiresAt(typeof body.expiresAt === 'string' ? body.expiresAt : '')
      setMessage('Your one-time setup link is ready. It expires after 15 minutes.')
    } catch {
      setMessage('The alert service is not reachable. Your selected topics are still saved on this device.')
    } finally { setBusy(false) }
  }

  const selectedCount = selected.filter(category => fields.some(field => field.id === category) || ['new_opportunities', 'upcoming_deadlines', 'funding_support'].includes(category)).length

  return <div className="telegram-alert-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
    <section ref={dialogRef} className="telegram-alert-panel" role="dialog" tabIndex={-1} aria-modal="true" aria-labelledby="telegram-alert-title">
      <header className="telegram-alert-header"><div><span className="telegram-alert-eyebrow">OPTIONAL · PRIVATE MESSAGES</span><h2 id="telegram-alert-title">Bring the right updates <em>to you.</em></h2></div><button type="button" onClick={onClose} aria-label="Close Telegram alert settings"><Glyph className="glyph-compact">×</Glyph></button></header>
      <p className="telegram-alert-intro">Choose topics for private Telegram messages. Alerts are a separate, optional connection.</p>
      <form onSubmit={event => void createLink(event)}>
        <div className="telegram-topic-heading"><span id="telegram-fields-heading">Your research fields</span><small aria-live="polite">{selectedCount} selected</small></div>
        <div className="telegram-topic-list" role="group" aria-labelledby="telegram-fields-heading">{fields.map(field => <label className="telegram-topic" key={field.id}>
          <input type="checkbox" checked={selected.includes(field.id)} onChange={() => toggle(field.id)} />
          <span><b>{field.label}</b></span><i aria-hidden="true">✓</i>
        </label>)}</div>
        <div className="telegram-topic-heading telegram-general-heading"><span id="telegram-general-heading">Also include</span><small>Optional</small></div>
        <div className="telegram-topic-list" role="group" aria-labelledby="telegram-general-heading">{generalTopics.map(topic => <label className="telegram-topic" key={topic.id}>
          <input type="checkbox" checked={selected.includes(topic.id)} onChange={() => toggle(topic.id)} />
          <span><b>{topic.label}</b><small>{topic.detail}</small></span><i aria-hidden="true">✓</i>
        </label>)}</div>
        <details className="telegram-update-note"><summary>Already connected?</summary><p>Create a new setup link to replace the topics used by your Telegram chat.</p></details>
        <details className="telegram-data-note"><summary>What is shared if you continue?</summary><p>Your selected topics and a one-time link code are sent to this app to prepare the connection. The bot receives your Telegram chat ID only after you open it and press Start. That ID is stored encrypted; the app does not ask for your phone number, name, email, or username. Send <code>/stop</code> to delete the alert routing record.</p></details>
        <div className="telegram-alert-actions"><button className="telegram-cancel" type="button" onClick={onClose}>Not now</button><button className="telegram-connect" type="submit" disabled={!selected.length || busy}>{busy ? 'Preparing link…' : 'Continue to Telegram'} <Glyph className="glyph-compact">↗</Glyph></button></div>
        {message && <div className="telegram-alert-message" role="status" aria-live="polite">{message}</div>}
        {link && <a className="telegram-ready-link" href={link} target="_blank" rel="noopener noreferrer">Open private Telegram setup <Glyph className="glyph-compact">↗</Glyph></a>}
        {expiresAt && <small className="telegram-expires">Setup link expires {new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(expiresAt))}.</small>}
      </form>
      <p className="telegram-alert-footer">No app account needed · No messages are sent until you complete Telegram setup.</p>
    </section>
  </div>
}
