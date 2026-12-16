import { useEffect, useState, type FormEvent } from 'react'
import { fields, type FieldId } from '../domain/taxonomy.js'
import { sourceCategories, sourceCategoryLabels, type SourceCategory } from '../domain/source.js'

type SourceProfileEditorProps = {
  sourceId: string
  sourceCategory: SourceCategory
  sourceSpecialties: FieldId[]
  profileVersion: number
  onSaved: () => void
}

export default function SourceProfileEditor({ sourceId, sourceCategory: initialCategory, sourceSpecialties: initialSpecialties, profileVersion: initialVersion, onSaved }: SourceProfileEditorProps) {
  const [activeFields, setActiveFields] = useState<Array<{ id: string; label: string }>>(fields.map(field => ({ id: field.id, label: field.label })))
  const [sourceCategory, setSourceCategory] = useState(initialCategory)
  const [sourceSpecialties, setSourceSpecialties] = useState(initialSpecialties)
  const [profileVersion, setProfileVersion] = useState(initialVersion)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/taxonomy', { signal: controller.signal, cache: 'no-store' }).then(async response => {
      if (!response.ok) return
      const payload = await response.json() as { fields?: Array<{ id: string; label: string }> }
      if (Array.isArray(payload.fields)) setActiveFields(payload.fields)
    }).catch(() => undefined)
    return () => controller.abort()
  }, [])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true); setError(''); setNotice('')
    try {
      const response = await fetch(`/api/editorial/sources/${encodeURIComponent(sourceId)}/profile`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ expectedVersion: profileVersion, sourceCategory, sourceSpecialties }),
      })
      const body = await response.json() as { error?: string; sourceProfileVersion?: number }
      if (!response.ok) throw new Error(body.error || 'request_failed')
      if (typeof body.sourceProfileVersion !== 'number') throw new Error('invalid_response')
      setProfileVersion(body.sourceProfileVersion)
      setNotice('Source classification saved. Trust and collection settings were not changed.')
      onSaved()
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : ''
      setError(code === 'stale_source_profile' ? 'This source changed elsewhere. Refresh the registry before editing it again.' : 'The source classification could not be saved.')
    } finally { setBusy(false) }
  }

  return <form className="source-profile-editor" onSubmit={event => void save(event)}>
    <p>These labels describe coverage only. Saving does not change trust, approved hosts, or collection.</p>
    {error && <div className="source-profile-message error" role="alert">{error}</div>}
    {notice && <div className="source-profile-message" role="status">{notice}</div>}
    <label>Source type<select value={sourceCategory} onChange={event => setSourceCategory(event.target.value as SourceCategory)}>{sourceCategories.map(category => <option key={category} value={category}>{sourceCategoryLabels[category]}</option>)}</select></label>
    <fieldset className="source-profile-fields"><legend>Relevant fields</legend><div>{activeFields.map(field => <label key={field.id}><input type="checkbox" checked={sourceSpecialties.includes(field.id)} onChange={() => setSourceSpecialties(current => current.includes(field.id) ? current.filter(id => id !== field.id) : [...current, field.id])} />{field.label}</label>)}</div></fieldset>
    <button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save source classification'}</button>
  </form>
}
