import { fields as builtInFields, opportunityTypes as builtInOpportunityTypes, participationFormats as builtInParticipationFormats, crossDisciplinaryInterests } from '../../src/domain/taxonomy.js'
import type { D1Database } from '@cloudflare/workers-types'

export type TaxonomyKind = 'field' | 'interest' | 'opportunity_type' | 'participation_format'
export type TaxonomyField = { id: string; label: string; icon: string; interests: string[] }
export type ActiveTaxonomy = {
  version: number
  fields: TaxonomyField[]
  opportunityTypes: string[]
  opportunityTypeLabels: Record<string, string>
  participationFormats: string[]
  participationFormatLabels: Record<string, string>
  crossDisciplinaryInterests: string[]
}

type RegistryRow = { entry_id: string; kind: TaxonomyKind; label: string; parent_field_id: string | null; icon: string }

export function normalizeTaxonomyLabel(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US')
}

export function taxonomyIdFromLabel(value: string): string {
  const id = value.normalize('NFKD').toLocaleLowerCase('en-US').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80)
  return id || `taxonomy-${crypto.randomUUID().slice(0, 8)}`
}

export async function loadActiveTaxonomy(db?: D1Database): Promise<ActiveTaxonomy> {
  const readable = (value: string) => value.replace(/[-_]+/g, ' ').replace(/\b\p{L}/gu, letter => letter.toLocaleUpperCase('en-US'))
  const result: ActiveTaxonomy = {
    version: 1,
    fields: builtInFields.map(field => ({ ...field, interests: [...field.interests] })),
    opportunityTypes: [...builtInOpportunityTypes],
    opportunityTypeLabels: Object.fromEntries(builtInOpportunityTypes.map(value => [value, readable(value)])),
    participationFormats: [...builtInParticipationFormats],
    participationFormatLabels: Object.fromEntries(builtInParticipationFormats.map(value => [value, readable(value)])),
    crossDisciplinaryInterests: [...crossDisciplinaryInterests],
  }
  if (!db) return result
  try {
    const [versionRow, entries] = await Promise.all([
      db.prepare('SELECT version FROM taxonomy_registry_version WHERE singleton_id = 1').first<{ version: number }>(),
      db.prepare(`SELECT entry_id, kind, label, parent_field_id, icon FROM taxonomy_registry_entries WHERE active = 1 ORDER BY sort_order, label`).all<RegistryRow>(),
    ])
    result.version = Number(versionRow?.version ?? 1)
    for (const entry of entries.results ?? []) {
      if (entry.kind === 'field') {
        if (!result.fields.some(field => field.id === entry.entry_id || normalizeTaxonomyLabel(field.label) === normalizeTaxonomyLabel(entry.label))) {
          result.fields.push({ id: entry.entry_id, label: entry.label, icon: entry.icon || '✳', interests: [] })
        }
      } else if (entry.kind === 'interest' && entry.parent_field_id) {
        const field = result.fields.find(item => item.id === entry.parent_field_id)
        if (field && !field.interests.some(label => normalizeTaxonomyLabel(label) === normalizeTaxonomyLabel(entry.label))) field.interests.push(entry.label)
      } else if (entry.kind === 'opportunity_type' && !result.opportunityTypes.includes(entry.entry_id)) {
        result.opportunityTypes.push(entry.entry_id)
        result.opportunityTypeLabels[entry.entry_id] = entry.label
      } else if (entry.kind === 'participation_format' && !result.participationFormats.includes(entry.entry_id)) {
        result.participationFormats.push(entry.entry_id)
        result.participationFormatLabels[entry.entry_id] = entry.label
      }
    }
  } catch {
    // Keep the built-in taxonomy available if an old local database has not run
    // the registry migration yet. Production migrations remain explicit.
  }
  return result
}

export async function taxonomyLabelExists(db: D1Database, kind: TaxonomyKind, label: string, parentFieldId: string | null): Promise<boolean> {
  const normalized = normalizeTaxonomyLabel(label)
  const active = await loadActiveTaxonomy(db)
  if (kind === 'field' && active.fields.some(field => normalizeTaxonomyLabel(field.label) === normalized)) return true
  if (kind === 'interest' && active.fields.some(field => (!parentFieldId || field.id === parentFieldId) && field.interests.some(value => normalizeTaxonomyLabel(value) === normalized))) return true
  if (kind === 'opportunity_type' && active.opportunityTypes.some(value => normalizeTaxonomyLabel(value) === normalized || normalizeTaxonomyLabel(value.replaceAll('_', ' ')) === normalized)) return true
  if (kind === 'participation_format' && active.participationFormats.some(value => normalizeTaxonomyLabel(value) === normalized || normalizeTaxonomyLabel(value.replaceAll('_', ' ')) === normalized)) return true
  const alias = await db.prepare(`SELECT alias_id FROM taxonomy_aliases
    WHERE kind = ? AND IFNULL(parent_field_id, '') = IFNULL(?, '') AND normalized_label = ? LIMIT 1`)
    .bind(kind, kind === 'interest' ? parentFieldId : null, normalized).first<{ alias_id: string }>()
  return Boolean(alias)
}

export async function recordTaxonomyProposal(db: D1Database, input: {
  kind: TaxonomyKind; label: string; parentFieldId?: string | null; rationale: string; evidenceQuote?: string | null
  evidenceUrl?: string | null; opportunityId?: string | null; opportunityTitle?: string | null; sourceWorkflow: string
}): Promise<void> {
  const label = input.label.trim().replace(/\s+/g, ' ')
  if (label.length < 2 || label.length > 100) return
  const normalized = normalizeTaxonomyLabel(label)
  const parent = input.kind === 'interest' ? input.parentFieldId ?? null : null
  const taxonomy = await loadActiveTaxonomy(db)
  if (await taxonomyLabelExists(db, input.kind, label, parent)) return
  const current = await db.prepare(`SELECT proposal_id FROM taxonomy_proposals
    WHERE kind = ? AND IFNULL(parent_field_id, '') = IFNULL(?, '') AND normalized_label = ? AND status = 'pending'`)
    .bind(input.kind, parent, normalized).first<{ proposal_id: string }>()
  const now = new Date().toISOString()
  const quote = input.evidenceQuote?.trim().slice(0, 2000) || null
  const evidenceUrl = input.evidenceUrl && /^https:\/\//i.test(input.evidenceUrl) ? input.evidenceUrl.slice(0, 2048) : null
  const rationale = input.rationale.trim().slice(0, 1000) || 'An unregistered classification label was returned.'
  if (current) {
    await db.prepare(`UPDATE taxonomy_proposals SET occurrences = MIN(1000000, occurrences + 1), last_seen_at = ?,
      rationale = CASE WHEN length(?) > length(rationale) THEN ? ELSE rationale END,
      evidence_quote = COALESCE(?, evidence_quote), evidence_url = COALESCE(?, evidence_url),
      opportunity_id = COALESCE(?, opportunity_id), opportunity_title = COALESCE(?, opportunity_title)
      WHERE proposal_id = ? AND status = 'pending'`)
      .bind(now, rationale, rationale, quote, evidenceUrl, input.opportunityId ?? null, input.opportunityTitle?.slice(0, 240) ?? null, current.proposal_id).run()
    return
  }
  try {
    await db.prepare(`INSERT INTO taxonomy_proposals (proposal_id, kind, proposed_label, normalized_label, parent_field_id,
      rationale, evidence_quote, evidence_url, opportunity_id, opportunity_title, source_workflow, taxonomy_version,
      occurrences, status, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'pending', ?, ?)`)
      .bind(crypto.randomUUID(), input.kind, label, normalized, parent, rationale,
        quote, evidenceUrl, input.opportunityId ?? null, input.opportunityTitle?.slice(0, 240) ?? null,
        input.sourceWorkflow.slice(0, 80), taxonomy.version, now, now).run()
  } catch (error) {
    // Concurrent stages may propose the same term. The partial unique index is
    // the final arbiter; fold a racing insert into the pending proposal.
    const raced = await db.prepare(`UPDATE taxonomy_proposals SET occurrences = MIN(1000000, occurrences + 1), last_seen_at = ?,
      evidence_quote = COALESCE(?, evidence_quote), evidence_url = COALESCE(?, evidence_url),
      opportunity_id = COALESCE(?, opportunity_id), opportunity_title = COALESCE(?, opportunity_title)
      WHERE kind = ? AND IFNULL(parent_field_id, '') = IFNULL(?, '') AND normalized_label = ? AND status = 'pending'`)
      .bind(now, quote, evidenceUrl, input.opportunityId ?? null, input.opportunityTitle?.slice(0, 240) ?? null,
        input.kind, parent, normalized).run()
    if (!raced.meta.changes) throw error
  }
}

export function resolveTaxonomyTarget(taxonomy: ActiveTaxonomy, kind: TaxonomyKind, id: string): { id: string; label: string; parentFieldId: string | null } | null {
  if (kind === 'field') {
    const field = taxonomy.fields.find(item => item.id === id || normalizeTaxonomyLabel(item.label) === normalizeTaxonomyLabel(id))
    return field ? { id: field.id, label: field.label, parentFieldId: null } : null
  }
  if (kind === 'interest') {
    for (const field of taxonomy.fields) {
      const interest = field.interests.find(item => normalizeTaxonomyLabel(item) === normalizeTaxonomyLabel(id))
      if (interest) return { id: interest, label: interest, parentFieldId: field.id }
    }
    return null
  }
  const values = kind === 'opportunity_type' ? taxonomy.opportunityTypes : taxonomy.participationFormats
  const value = values.find(item => item === id || normalizeTaxonomyLabel(item) === normalizeTaxonomyLabel(id))
  return value ? { id: value, label: value.replaceAll('_', ' '), parentFieldId: null } : null
}

export async function canonicalizeTaxonomyValue(db: D1Database, taxonomy: ActiveTaxonomy, kind: TaxonomyKind, value: string, parentFieldId?: string): Promise<string | null> {
  const direct = resolveTaxonomyTarget(taxonomy, kind, value)
  if (direct && (kind !== 'interest' || !parentFieldId || direct.parentFieldId === parentFieldId)) return direct.id
  const normalized = normalizeTaxonomyLabel(value)
  const alias = await db.prepare(`SELECT target_id, parent_field_id FROM taxonomy_aliases
    WHERE kind = ? AND normalized_label = ? AND (? IS NULL OR parent_field_id IS ?)
    ORDER BY alias_id LIMIT 2`)
    .bind(kind, normalized, kind === 'interest' ? parentFieldId ?? null : null, kind === 'interest' ? parentFieldId ?? null : null)
    .all<{ target_id: string; parent_field_id: string | null }>()
  const aliases = alias.results ?? []
  if (aliases.length !== 1) return null
  const [entry] = aliases
  if (!entry || (kind === 'interest' && parentFieldId && entry.parent_field_id !== parentFieldId)) return null
  const target = resolveTaxonomyTarget(taxonomy, kind, entry.target_id)
  return target && (kind !== 'interest' || !parentFieldId || target.parentFieldId === parentFieldId) ? target.id : null
}
