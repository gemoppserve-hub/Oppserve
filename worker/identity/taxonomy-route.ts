import { z } from 'zod'
import { configuredStaffIdentityVerifier, type AccessIdentityContext } from './cloudflare-access.js'
import { authorizeStaffRequest } from './staff-access.js'
import { loadActiveTaxonomy, normalizeTaxonomyLabel, recordTaxonomyProposal, resolveTaxonomyTarget, taxonomyIdFromLabel, taxonomyLabelExists, type TaxonomyKind } from './taxonomy-registry.js'

export interface TaxonomyRouteEnv {
  CATALOGUE_DB?: D1Database
  GOOGLE_OAUTH_CLIENT_ID?: string
  STAFF_IDENTITY_HMAC_KEY?: string
}

const root = '/api/admin/taxonomy'
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }

function json(body: unknown, status = 200): Response { return Response.json(body, { status, headers }) }
function sameOrigin(request: Request): boolean { return request.headers.get('origin') === new URL(request.url).origin }

async function readJson(request: Request): Promise<unknown | null> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return null
  const length = Number(request.headers.get('content-length'))
  if (Number.isFinite(length) && length > 8_000) return null
  if (!request.body) return null
  const reader = request.body.getReader(); const chunks: Uint8Array[] = []; let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      size += value.byteLength
      if (size > 8_000) { await reader.cancel(); return null }
      chunks.push(value)
    }
    const bytes = new Uint8Array(size); let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)) as unknown
  } catch { return null }
}

export async function handlePublicTaxonomyRequest(request: Request, db?: D1Database): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405)
  try {
    const taxonomy = await loadActiveTaxonomy(db)
    return json({ taxonomyVersion: taxonomy.version, fields: taxonomy.fields, opportunityTypes: taxonomy.opportunityTypes,
      opportunityTypeLabels: taxonomy.opportunityTypeLabels, participationFormats: taxonomy.participationFormats,
      participationFormatLabels: taxonomy.participationFormatLabels, crossDisciplinaryInterests: taxonomy.crossDisciplinaryInterests })
  } catch { return json({ error: 'taxonomy_unavailable' }, 503) }
}

export async function handleAdminTaxonomyRequest(request: Request, env: TaxonomyRouteEnv, access: AccessIdentityContext | undefined): Promise<Response> {
  const url = new URL(request.url)
  if (url.pathname !== root && !url.pathname.startsWith(`${root}/`)) return json({ error: 'not_found' }, 404)
  if (!env.CATALOGUE_DB) return json({ error: 'database_unavailable' }, 503)
  if (request.method !== 'GET' && request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
  if (request.method === 'POST' && !sameOrigin(request)) return json({ error: 'invalid_request' }, 400)
  const auth = await authorizeStaffRequest(request, env, configuredStaffIdentityVerifier(access, env), 'taxonomy.manage')
  if (!auth.ok) return json({ error: auth.reason === 'unauthenticated' ? 'authentication_required' : auth.reason }, auth.reason === 'unauthenticated' ? 401 : auth.reason === 'forbidden' ? 403 : 503)
  const db = env.CATALOGUE_DB

  if (request.method === 'GET' && url.pathname === root) {
    try {
      const [taxonomy, proposals] = await Promise.all([
        loadActiveTaxonomy(db),
        db.prepare(`SELECT proposal_id, kind, proposed_label, parent_field_id, rationale, evidence_quote, evidence_url,
          opportunity_id, opportunity_title, source_workflow, occurrences, status, created_at, last_seen_at
          FROM taxonomy_proposals WHERE status = 'pending' ORDER BY occurrences DESC, last_seen_at DESC, proposal_id LIMIT 200`)
          .all<{ proposal_id: string; kind: TaxonomyKind; proposed_label: string; parent_field_id: string | null; rationale: string; evidence_quote: string | null; evidence_url: string | null; opportunity_id: string | null; opportunity_title: string | null; source_workflow: string; occurrences: number; status: 'pending'; created_at: string; last_seen_at: string }>(),
      ])
      return json({ taxonomyVersion: taxonomy.version, active: { fields: taxonomy.fields, opportunityTypes: taxonomy.opportunityTypes,
        opportunityTypeLabels: taxonomy.opportunityTypeLabels, participationFormats: taxonomy.participationFormats,
        participationFormatLabels: taxonomy.participationFormatLabels }, suggestions: (proposals.results ?? []).map(item => ({
        proposalId: item.proposal_id, kind: item.kind, label: item.proposed_label, parentFieldId: item.parent_field_id,
        rationale: item.rationale, evidenceQuote: item.evidence_quote, evidenceUrl: item.evidence_url,
        opportunityId: item.opportunity_id, opportunityTitle: item.opportunity_title, sourceWorkflow: item.source_workflow,
        occurrences: item.occurrences, status: item.status, createdAt: item.created_at, lastSeenAt: item.last_seen_at,
      })) })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  const proposalMatch = url.pathname.match(/^\/api\/admin\/taxonomy\/proposals\/([0-9a-f-]{36})\/resolve$/i)
  if (request.method !== 'POST' || !proposalMatch) return json({ error: 'not_found' }, 404)
  const body = await readJson(request)
  const parsed = z.object({
    action: z.enum(['add', 'map', 'alias', 'dismiss']),
    canonicalId: z.string().trim().min(1).max(100).optional(),
    label: z.string().trim().min(2).max(100).optional(),
    parentFieldId: z.string().trim().min(2).max(100).optional(),
    icon: z.string().trim().min(1).max(8).optional(),
  }).strict().safeParse(body)
  if (!parsed.success) return json({ error: 'invalid_request' }, 400)
  const proposal = await db.prepare(`SELECT proposal_id, kind, proposed_label, parent_field_id, rationale, status FROM taxonomy_proposals WHERE proposal_id = ?`)
    .bind(proposalMatch[1]).first<{ proposal_id: string; kind: TaxonomyKind; proposed_label: string; parent_field_id: string | null; rationale: string; status: string }>()
  if (!proposal || proposal.status !== 'pending') return json({ error: 'proposal_not_pending' }, 404)
  const { action } = parsed.data
  const taxonomy = await loadActiveTaxonomy(db)
  let targetId: string | null = null
  let nextVersion = taxonomy.version
  const now = new Date().toISOString()
  const auditId = crypto.randomUUID()
  const statements: D1PreparedStatement[] = []

  if (action === 'dismiss') {
    statements.push(db.prepare(`UPDATE taxonomy_proposals SET status = 'dismissed', resolved_by = ?, resolved_at = ? WHERE proposal_id = ? AND status = 'pending'`)
      .bind(auth.principalId, now, proposal.proposal_id))
  } else if (action === 'map' || action === 'alias') {
    if (!parsed.data.canonicalId) return json({ error: 'canonical_target_required' }, 400)
    const target = resolveTaxonomyTarget(taxonomy, proposal.kind, parsed.data.canonicalId)
    if (!target || (proposal.kind === 'interest' && proposal.parent_field_id && target.parentFieldId !== proposal.parent_field_id)) return json({ error: 'canonical_target_invalid' }, 400)
    targetId = target.id
    {
      const normalized = normalizeTaxonomyLabel(proposal.proposed_label)
      if (await taxonomyLabelExists(db, proposal.kind, proposal.proposed_label, proposal.kind === 'interest' ? proposal.parent_field_id ?? target.parentFieldId : null)) return json({ error: 'taxonomy_label_already_exists' }, 409)
      statements.push(db.prepare(`INSERT INTO taxonomy_aliases(alias_id, kind, alias_label, normalized_label, parent_field_id, target_id, created_at, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(crypto.randomUUID(), proposal.kind, proposal.proposed_label, normalized,
          proposal.kind === 'interest' ? proposal.parent_field_id ?? target.parentFieldId : null, target.id, now, auth.principalId))
      nextVersion += 1
      statements.push(db.prepare('UPDATE taxonomy_registry_version SET version = ?, updated_at = ? WHERE singleton_id = 1').bind(nextVersion, now))
    }
    statements.push(db.prepare(`UPDATE taxonomy_proposals SET status = ?, resolution_entry_id = ?, resolved_by = ?, resolved_at = ? WHERE proposal_id = ? AND status = 'pending'`)
      .bind(action === 'map' ? 'mapped' : 'aliased', target.id, auth.principalId, now, proposal.proposal_id))
  } else {
    const label = parsed.data.label?.trim().replace(/\s+/g, ' ') ?? proposal.proposed_label
    if (await taxonomyLabelExists(db, proposal.kind, label, proposal.kind === 'interest' ? parsed.data.parentFieldId ?? proposal.parent_field_id : null)) return json({ error: 'taxonomy_label_already_exists' }, 409)
    const parentFieldId = proposal.kind === 'interest' ? parsed.data.parentFieldId ?? proposal.parent_field_id : null
    if (proposal.kind === 'interest' && (!parentFieldId || !taxonomy.fields.some(field => field.id === parentFieldId))) return json({ error: 'parent_field_required' }, 400)
    let id = taxonomyIdFromLabel(label)
    const usedIds = new Set([
      ...taxonomy.fields.map(field => field.id), ...taxonomy.opportunityTypes, ...taxonomy.participationFormats,
    ])
    let suffix = 2
    while (usedIds.has(id) || await db.prepare('SELECT entry_id FROM taxonomy_registry_entries WHERE entry_id = ?').bind(id).first()) id = `${taxonomyIdFromLabel(label).slice(0, 76)}-${suffix++}`
    targetId = id
    statements.push(db.prepare(`INSERT INTO taxonomy_registry_entries(entry_id, kind, label, normalized_label, parent_field_id, icon, active, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, 1000, ?, ?)`)
      .bind(id, proposal.kind, label, normalizeTaxonomyLabel(label), parentFieldId, parsed.data.icon ?? '✳', now, now))
    if (proposal.kind === 'field') statements.push(db.prepare(`INSERT INTO specialties(specialty_id, label, active) VALUES (?, ?, 1) ON CONFLICT(specialty_id) DO UPDATE SET label = excluded.label, active = 1`).bind(id, label))
    nextVersion += 1
    statements.push(db.prepare('UPDATE taxonomy_registry_version SET version = ?, updated_at = ? WHERE singleton_id = 1').bind(nextVersion, now))
    statements.push(db.prepare(`UPDATE taxonomy_proposals SET status = 'added', resolution_entry_id = ?, resolved_by = ?, resolved_at = ? WHERE proposal_id = ? AND status = 'pending'`)
      .bind(id, auth.principalId, now, proposal.proposal_id))
  }

  statements.push(db.prepare(`INSERT INTO administrative_audit(event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
    VALUES (?, ?, 'taxonomy_suggestion_resolved', 'taxonomy_proposal', ?, json_object('resolution', ?, 'taxonomyKind', ?, 'entryId', ?), ?)`)
    .bind(auditId, auth.principalId, proposal.proposal_id, action, proposal.kind, targetId, now))
  try {
    const results = await db.batch(statements)
    if (results.some(result => result.error)) return json({ error: 'database_error' }, 500)
    return json({ ok: true, taxonomyVersion: nextVersion })
  } catch { return json({ error: 'database_error' }, 500) }
}

export async function captureTaxonomySuggestions(db: D1Database, input: {
  items: Array<{ title: string; organizer?: string; sourceUrl?: string; excerpt?: string; fields?: string[]; topics?: string[]; formats?: string[]; opportunityType?: string; classificationReason?: string; opportunityId?: string;
    taxonomySuggestions?: Array<{ kind: TaxonomyKind; label: string; parentFieldId?: string | null; quote?: string; sourceUrl?: string }> }>
  sourceWorkflow: string
}): Promise<{ saved: number; failed: number }> {
  const taxonomy = await loadActiveTaxonomy(db)
  const interests = new Map(taxonomy.fields.map(field => [field.id, new Set(field.interests.map(normalizeTaxonomyLabel))]))
  const jobs: Array<Promise<void>> = []
  const scheduled = new Set<string>()
  const propose = (proposal: Parameters<typeof recordTaxonomyProposal>[1]) => {
    const key = `${proposal.opportunityId ?? proposal.opportunityTitle ?? ''}|${proposal.kind}|${proposal.kind === 'interest' ? proposal.parentFieldId ?? '' : ''}|${normalizeTaxonomyLabel(proposal.label)}`
    if (scheduled.has(key)) return
    scheduled.add(key)
    jobs.push(recordTaxonomyProposal(db, proposal))
  }
  for (const item of input.items) {
    const knownFields = (item.fields ?? []).map(value => taxonomy.fields.find(known => known.id === value || normalizeTaxonomyLabel(known.label) === normalizeTaxonomyLabel(value))?.id).filter((value): value is string => Boolean(value))
    const parent = knownFields[0] ?? null
    for (const field of item.fields ?? []) {
      if (taxonomy.fields.some(known => known.id === field || normalizeTaxonomyLabel(known.label) === normalizeTaxonomyLabel(field))) continue
      propose({ kind: 'field', label: field, rationale: item.classificationReason ?? 'This classification used a research field that is not registered.', evidenceQuote: item.excerpt, evidenceUrl: item.sourceUrl, opportunityId: item.opportunityId, opportunityTitle: item.title, sourceWorkflow: input.sourceWorkflow })
    }
    for (const topic of item.topics ?? []) {
      const normalizedTopic = normalizeTaxonomyLabel(topic)
      const known = (knownFields.length
        ? knownFields.some(field => interests.get(field)?.has(normalizedTopic))
        : taxonomy.fields.some(field => interests.get(field.id)?.has(normalizedTopic))) ||
        taxonomy.crossDisciplinaryInterests.some(value => normalizeTaxonomyLabel(value) === normalizedTopic)
      if (known) continue
      propose({ kind: 'interest', label: topic, parentFieldId: parent, rationale: item.classificationReason ?? 'This classification used a research interest that is not registered under the selected fields.', evidenceQuote: item.excerpt, evidenceUrl: item.sourceUrl, opportunityId: item.opportunityId, opportunityTitle: item.title, sourceWorkflow: input.sourceWorkflow })
    }
    for (const format of item.formats ?? []) {
      if (taxonomy.participationFormats.some(value => normalizeTaxonomyLabel(value) === normalizeTaxonomyLabel(format))) continue
      propose({ kind: 'participation_format', label: format, rationale: item.classificationReason ?? 'This classification used a participation format that is not registered.', evidenceQuote: item.excerpt, evidenceUrl: item.sourceUrl, opportunityId: item.opportunityId, opportunityTitle: item.title, sourceWorkflow: input.sourceWorkflow })
    }
    if (item.opportunityType && !taxonomy.opportunityTypes.some(value => value === item.opportunityType || normalizeTaxonomyLabel(value) === normalizeTaxonomyLabel(item.opportunityType!))) {
      propose({ kind: 'opportunity_type', label: item.opportunityType, rationale: item.classificationReason ?? 'This opportunity type is not registered.', evidenceQuote: item.excerpt, evidenceUrl: item.sourceUrl, opportunityId: item.opportunityId, opportunityTitle: item.title, sourceWorkflow: input.sourceWorkflow })
    }
    for (const suggestion of item.taxonomySuggestions ?? []) {
      const parentId = suggestion.kind === 'interest' ? suggestion.parentFieldId ?? parent : null
      propose({ kind: suggestion.kind, label: suggestion.label, parentFieldId: parentId,
        rationale: item.classificationReason ?? 'This source-supported classification is not in the active taxonomy.', evidenceQuote: suggestion.quote ?? item.excerpt,
        evidenceUrl: suggestion.sourceUrl ?? item.sourceUrl, opportunityId: item.opportunityId, opportunityTitle: item.title, sourceWorkflow: input.sourceWorkflow })
    }
  }
  const results = await Promise.allSettled(jobs)
  return { saved: results.filter(result => result.status === 'fulfilled').length, failed: results.filter(result => result.status === 'rejected').length }
}
