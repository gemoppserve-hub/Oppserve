import { z } from 'zod'
import { configuredStaffIdentityVerifier, type AccessIdentityContext } from './cloudflare-access.js'
import { authorizeStaffRequest } from './staff-access.js'
import { applyResearchFollowUpUpdates, createManualEditorialDraft } from '../editorial/opportunity-draft-store.js'
import { fields, opportunityTypes, participationFormats } from '../../src/domain/taxonomy.js'

export interface AdminResearchWorkflowEnv {
  CATALOGUE_DB?: D1Database
  GOOGLE_OAUTH_CLIENT_ID?: string
  STAFF_IDENTITY_HMAC_KEY?: string
}

const basePath = '/api/admin/research-workflow'
const stageOrder = ['discover', 'qualify', 'classify', 'format', 'enrich'] as const
type StageId = (typeof stageOrder)[number]
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
const publicHostname = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const dateOnly = z.string().refine(value => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
})

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers })
}

function sameOrigin(request: Request): boolean {
  return request.headers.get('origin') === new URL(request.url).origin
}

function currentDateCairo(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
}

async function readJson(request: Request, maxBytes: number): Promise<unknown | null> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return null
  const contentLength = Number(request.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > maxBytes) return null
  if (!request.body) return null
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      size += value.byteLength
      if (size > maxBytes) { await reader.cancel(); return null }
      chunks.push(value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown
  } catch { return null }
}

function validateCitations(value: unknown): Array<{ url: string; title: string | null; excerpt: string | null }> | null {
  const parsed = z.array(z.object({ url: z.string().url().max(2048), title: z.string().max(300).nullable(), excerpt: z.string().max(1000).nullable() }).strict()).max(40).safeParse(value)
  if (!parsed.success) return null
  for (const item of parsed.data) {
    try { if (new URL(item.url).protocol !== 'https:') return null } catch { return null }
  }
  return parsed.data
}

/** Durable, staff-only storage for prompt-led research outputs; it never routes to the public catalogue. */
export async function handleAdminResearchWorkflowRequest(
  request: Request,
  env: AdminResearchWorkflowEnv,
  access: AccessIdentityContext | undefined,
): Promise<Response> {
  const url = new URL(request.url)
  if (!url.pathname.startsWith(`${basePath}/`) && url.pathname !== basePath) return json({ error: 'not_found' }, 404)
  if (!env.CATALOGUE_DB) return json({ error: 'database_unavailable' }, 503)
  const method = request.method
  const write = method === 'POST'
  if (!['GET', 'POST'].includes(method)) return json({ error: 'method_not_allowed' }, 405)
  if (write && !sameOrigin(request)) return json({ error: 'invalid_request' }, 400)
  const auth = await authorizeStaffRequest(request, env, configuredStaffIdentityVerifier(access, env), write ? 'operations.control' : 'operations.view')
  if (!auth.ok) {
    const status = auth.reason === 'unauthenticated' ? 401 : auth.reason === 'forbidden' ? 403 : 503
    return json({ error: auth.reason === 'unauthenticated' ? 'authentication_required' : auth.reason }, status)
  }

  if (url.pathname === `${basePath}/runs` && method === 'GET') {
    try {
      const result = await env.CATALOGUE_DB.prepare(`
        SELECT r.run_id, r.as_of_date, r.created_at, r.updated_at,
          (SELECT json_group_array(stage_id) FROM prompt_workflow_stage_results s WHERE s.run_id = r.run_id) AS completed_stages
        FROM prompt_workflow_runs r ORDER BY r.updated_at DESC LIMIT 20
      `).all<{ run_id: string; as_of_date: string; created_at: string; updated_at: string; completed_stages: string }>()
      return json({ runs: (result.results ?? []).map(run => ({ ...run, completedStages: JSON.parse(run.completed_stages || '[]') as string[] })) })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  if (url.pathname === `${basePath}/runs` && method === 'POST') {
    const now = new Date().toISOString()
    const runId = crypto.randomUUID()
    try {
      await env.CATALOGUE_DB.prepare('INSERT INTO prompt_workflow_runs (run_id, as_of_date, created_at, updated_at) VALUES (?, ?, ?, ?)')
        .bind(runId, currentDateCairo(), now, now).run()
      return json({ runId, asOfDate: currentDateCairo(), createdAt: now, updatedAt: now }, 201)
    } catch { return json({ error: 'database_error' }, 500) }
  }

  const runMatch = url.pathname.match(/^\/api\/admin\/research-workflow\/runs\/([a-f0-9-]{36})$/i)
  if (runMatch && method === 'GET') {
    const runId = runMatch[1]
    try {
      const [run, stages] = await Promise.all([
        env.CATALOGUE_DB.prepare('SELECT run_id, as_of_date, created_at, updated_at, approved_items_json, approved_items_initialized FROM prompt_workflow_runs WHERE run_id = ?').bind(runId).first<Record<string, unknown>>(),
        env.CATALOGUE_DB.prepare('SELECT stage_id, prompt_version, prompt_text, provider_id, requested_model_id, served_model_id, web_search_requested, response_text, citations_json, usage_json, completed_at FROM prompt_workflow_stage_results WHERE run_id = ? ORDER BY completed_at')
          .bind(runId).all<Record<string, unknown>>(),
      ])
      if (!run) return json({ error: 'run_not_found' }, 404)
      let approvedItems: unknown = []
      try { approvedItems = JSON.parse(String(run.approved_items_json ?? '[]')) } catch { return json({ error: 'invalid_saved_approvals' }, 500) }
      return json({ run, approvedItems, approvedItemsInitialized: run.approved_items_initialized === 1, stages: (stages.results ?? []).map(stage => ({
        stageId: stage.stage_id, promptVersion: stage.prompt_version, prompt: stage.prompt_text,
        provider: stage.provider_id, requestedModel: stage.requested_model_id, servedModel: stage.served_model_id,
        response: stage.response_text, citations: JSON.parse(String(stage.citations_json)),
        usage: stage.usage_json ? JSON.parse(String(stage.usage_json)) : null,
        webSearchRequested: stage.web_search_requested === 1,
        completedAt: stage.completed_at,
      })) })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  const approvedItemsMatch = url.pathname.match(/^\/api\/admin\/research-workflow\/runs\/([a-f0-9-]{36})\/approved-items$/i)
  if (approvedItemsMatch && method === 'POST') {
    const runId = approvedItemsMatch[1]
    const payload = await readJson(request, 40_000)
    const parsed = z.object({ items: z.array(z.object({ title: z.string().trim().min(4).max(240), sourceUrl: z.string().url().max(2_048) }).strict()).max(20) })
      .strict().safeParse(payload)
    if (!parsed.success || parsed.data.items.some(item => {
      try { return new URL(item.sourceUrl).protocol !== 'https:' } catch { return true }
    })) return json({ error: 'invalid_request' }, 400)
    const identities = parsed.data.items.map(item => JSON.stringify([item.title, item.sourceUrl]))
    if (new Set(identities).size !== identities.length) return json({ error: 'duplicate_approved_item' }, 400)
    const serializedApprovals = JSON.stringify(parsed.data.items)
    if (serializedApprovals.length > 30_000) return json({ error: 'approved_selection_too_large' }, 413)
    try {
      const [run, format] = await Promise.all([
        env.CATALOGUE_DB.prepare('SELECT run_id FROM prompt_workflow_runs WHERE run_id = ?').bind(runId).first(),
        env.CATALOGUE_DB.prepare("SELECT response_text FROM prompt_workflow_stage_results WHERE run_id = ? AND stage_id = 'format'").bind(runId).first<{ response_text: string }>(),
      ])
      if (!run) return json({ error: 'run_not_found' }, 404)
      if (!format) return json({ error: 'format_stage_required' }, 409)
      const formatText = format.response_text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
      const formatted = z.array(z.object({ title: z.string(), sourceUrl: z.string().url() }).passthrough()).safeParse(JSON.parse(formatText))
      if (!formatted.success) return json({ error: 'invalid_saved_format_output' }, 409)
      const available = new Set(formatted.data.map(item => JSON.stringify([item.title, item.sourceUrl])))
      if (identities.some(identity => !available.has(identity))) return json({ error: 'item_not_in_saved_format_output' }, 400)
      const now = new Date().toISOString()
      await env.CATALOGUE_DB.prepare('UPDATE prompt_workflow_runs SET approved_items_json = ?, approved_items_initialized = 1, updated_at = ? WHERE run_id = ?')
        .bind(serializedApprovals, now, runId).run()
      return json({ runId, approvedItems: parsed.data.items })
    } catch { return json({ error: 'invalid_saved_format_output' }, 409) }
  }

  const enrichmentApplyMatch = url.pathname.match(/^\/api\/admin\/research-workflow\/runs\/([a-f0-9-]{36})\/enrichment\/apply$/i)
  if (enrichmentApplyMatch && method === 'POST') {
    const runId = enrichmentApplyMatch[1]
    const [run, stage] = await Promise.all([
      env.CATALOGUE_DB.prepare('SELECT approved_items_json FROM prompt_workflow_runs WHERE run_id = ?').bind(runId).first<{ approved_items_json: string }>(),
      env.CATALOGUE_DB.prepare("SELECT response_text FROM prompt_workflow_stage_results WHERE run_id = ? AND stage_id = 'enrich'").bind(runId).first<{ response_text: string }>(),
    ])
    if (!run) return json({ error: 'run_not_found' }, 404)
    if (!stage) return json({ error: 'enrichment_stage_required' }, 409)
    let approved: Array<{ title: string; sourceUrl: string }>
    try { approved = z.array(z.object({ title: z.string(), sourceUrl: z.string().url() }).strict()).max(20).parse(JSON.parse(run.approved_items_json)) }
    catch { return json({ error: 'invalid_saved_approvals' }, 409) }
    if (!approved.length) return json({ error: 'approved_items_required' }, 409)
    const responseText = stage.response_text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
    const followUpSchema = z.array(z.object({
      title: z.string().trim().min(4).max(240), sourceUrl: z.string().url().max(2_048),
      updates: z.array(z.object({
        field: z.enum(['eventDate', 'deadline', 'eligibility', 'fee', 'funding', 'location', 'openState']),
        value: z.union([z.string().trim().min(1).max(500), z.object({ mode: z.enum(['in_person', 'online', 'hybrid']), label: z.string().trim().min(1).max(160) }).strict()]),
        evidenceUrl: z.string().url().max(2_048), quote: z.string().trim().min(1).max(2_000),
      }).strict()).max(10),
    }).strict()).max(30)
    let output: z.infer<typeof followUpSchema>
    try { output = followUpSchema.parse(JSON.parse(responseText)) } catch { return json({ error: 'invalid_enrichment_output' }, 422) }
    const approvedKeys = new Set(approved.map(item => JSON.stringify([item.title, item.sourceUrl])))
    if (output.some(item => !approvedKeys.has(JSON.stringify([item.title, item.sourceUrl])))) return json({ error: 'unapproved_item_in_enrichment' }, 400)
    const updates = output.flatMap(item => item.updates.map(update => ({ ...item, ...update })))
    if (updates.some(update => {
      if (update.evidenceUrl.startsWith('https:') === false) return true
      if ((update.field === 'eventDate' || update.field === 'deadline') && update.value !== 'rolling') return typeof update.value !== 'string' || !dateOnly.safeParse(update.value).success
      if (update.field === 'deadline' && update.value === 'rolling') return false
      if (update.field === 'location') return typeof update.value !== 'object'
      if (typeof update.value !== 'string') return true
      if (update.field === 'openState') return !['open', 'closed'].includes(update.value)
      return false
    })) return json({ error: 'invalid_enrichment_value' }, 400)
    const result = await applyResearchFollowUpUpdates(env, { editorId: auth.principalId, runId, updates })
    if (!result.ok) return json({ error: result.reason }, result.reason === 'database_unavailable' ? 503 : 500)
    return json(result)
  }

  const editorialDraftsMatch = url.pathname.match(/^\/api\/admin\/research-workflow\/runs\/([a-f0-9-]{36})\/editorial-drafts$/i)
  if (editorialDraftsMatch && method === 'POST') {
    const runId = editorialDraftsMatch[1]
    const payload = await readJson(request, 80_000)
    const parsed = z.object({
      items: z.array(z.object({
        title: z.string().trim().min(4).max(240),
        organizer: z.string().trim().min(2).max(180),
        opportunityType: z.enum(opportunityTypes).optional(),
        summary: z.string().trim().min(30).max(1_200),
        locationMode: z.enum(['in_person', 'online', 'hybrid', 'unknown']).optional(),
        locationLabel: z.string().trim().min(1).max(160).optional(),
        openState: z.enum(['open', 'closed', 'unknown']).optional(),
        eventDate: dateOnly.nullable().optional(),
        deadline: dateOnly.nullable().optional(),
        fields: z.array(z.string().trim().min(2).max(70)).max(fields.length).optional(),
        topics: z.array(z.string().trim().min(2).max(70)).max(12).optional(),
        formats: z.array(z.string().trim().min(2).max(70)).max(12).optional(),
        sourceUrl: z.string().url().max(2_048),
        excerpt: z.string().trim().min(1).max(2_000),
      }).strict()).min(1).max(30),
    }).strict().safeParse(payload)
    if (!parsed.success) return json({ error: 'invalid_request' }, 400)
    for (const item of parsed.data.items) {
      if (item.fields?.some(field => !fields.some(known => known.id === field)) || item.topics && new Set(item.topics).size !== item.topics.length ||
        item.formats?.some(format => !participationFormats.includes(format as typeof participationFormats[number])) || item.formats && new Set(item.formats).size !== item.formats.length) {
        return json({ error: 'invalid_taxonomy' }, 400)
      }
    }
    let runExists = false
    let formattedResponse: string | null = null
    try {
      const [run, formatted] = await Promise.all([
        env.CATALOGUE_DB.prepare('SELECT run_id FROM prompt_workflow_runs WHERE run_id = ?').bind(runId).first(),
        env.CATALOGUE_DB.prepare('SELECT response_text FROM prompt_workflow_stage_results WHERE run_id = ? AND stage_id = \'format\'').bind(runId).first<{ response_text: string }>(),
      ])
      runExists = Boolean(run)
      formattedResponse = formatted?.response_text ?? null
    } catch { return json({ error: 'database_error' }, 500) }
    if (!runExists) return json({ error: 'run_not_found' }, 404)
    if (!formattedResponse) return json({ error: 'format_stage_required' }, 409)
    const formatText = formattedResponse.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
    let savedFormatValue: unknown
    try { savedFormatValue = JSON.parse(formatText) } catch { return json({ error: 'invalid_saved_format_output' }, 409) }
    const savedItems = z.array(z.object({ title: z.string(), sourceUrl: z.string().url() }).passthrough()).safeParse(savedFormatValue)
    if (!savedItems.success) return json({ error: 'invalid_saved_format_output' }, 409)
    const allowedItems = new Set(savedItems.data.map(item => JSON.stringify([item.title, item.sourceUrl])))
    if (parsed.data.items.some(item => !allowedItems.has(JSON.stringify([item.title, item.sourceUrl])))) return json({ error: 'item_not_in_saved_format_output' }, 400)

    const created: Array<{ opportunityId: string; title: string }> = []
    const alreadyPresent: Array<{ opportunityId: string; title: string }> = []
    const rejected: Array<{ title: string; reason: string }> = []
    for (const item of parsed.data.items) {
      let cited: URL
      try {
        cited = new URL(item.sourceUrl)
        if (cited.protocol !== 'https:' || cited.username || cited.password || (cited.port && cited.port !== '443') || !publicHostname.test(cited.hostname.toLowerCase())) throw new Error('unsafe_url')
      } catch { rejected.push({ title: item.title, reason: 'invalid_source_url' }); continue }
      const homepageUrl = `${cited.origin}/`
      const duplicate = await env.CATALOGUE_DB.prepare(`
        SELECT o.opportunity_id FROM opportunities o JOIN evidence_observations e ON e.opportunity_id = o.opportunity_id
        WHERE lower(o.title) = lower(?) AND lower(e.page_url) = lower(?) AND o.editorial_state IN ('draft', 'in_review') LIMIT 1
      `).bind(item.title, item.sourceUrl).first<{ opportunity_id: string }>()
      if (duplicate) { alreadyPresent.push({ opportunityId: duplicate.opportunity_id, title: item.title }); continue }

      let source = await env.CATALOGUE_DB.prepare(`
        SELECT source_id, trust_state, enabled FROM sources
        WHERE lower(homepage_url) = lower(?) OR lower(homepage_url) LIKE lower(?) LIMIT 1
      `).bind(homepageUrl, `${cited.origin}/%`).first<{ source_id: string; trust_state: string; enabled: number }>()
      if (source && !((source.trust_state === 'trusted' && source.enabled === 1) || (source.trust_state === 'suggested' && source.enabled === 0))) {
        rejected.push({ title: item.title, reason: 'source_requires_admin_review' }); continue
      }
      if (!source) {
        const sourceId = `suggested-${crypto.randomUUID().replaceAll('-', '')}`
        const now = new Date().toISOString()
        try {
          const inserted = await env.CATALOGUE_DB.batch([
            env.CATALOGUE_DB.prepare(`INSERT INTO sources (source_id, name, homepage_url, source_category, trust_state, added_by, enabled, created_at)
              VALUES (?, ?, ?, 'other', 'suggested', 'editor', 0, ?)`)
              .bind(sourceId, cited.hostname, homepageUrl, now),
            env.CATALOGUE_DB.prepare(`INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
              SELECT ?, ?, 'source_suggested', 'source', ?, json_object('trust_state', 'suggested', 'reason', 'prompt_research'), ?
              WHERE EXISTS (SELECT 1 FROM sources WHERE source_id = ? AND trust_state = 'suggested')`)
              .bind(crypto.randomUUID(), auth.principalId, sourceId, now, sourceId),
          ])
          if (inserted[0].meta.changes !== 1 || inserted[1].meta.changes !== 1) throw new Error('source_insert_failed')
          source = { source_id: sourceId, trust_state: 'suggested', enabled: 0 }
        } catch { rejected.push({ title: item.title, reason: 'source_suggestion_failed' }); continue }
      }

      const draft = await createManualEditorialDraft(env, {
        editorId: auth.principalId,
        payload: {
          sourceId: source.source_id, title: item.title, organizer: item.organizer, type: item.opportunityType,
          summary: item.summary, locationMode: item.locationMode, locationLabel: item.locationLabel,
          openState: item.openState, eventDate: item.eventDate, deadline: item.deadline,
          fields: item.fields, topics: item.topics, formats: item.formats,
          pageUrl: item.sourceUrl, excerpt: item.excerpt,
        },
      })
      if (draft.ok) created.push({ opportunityId: draft.opportunityId, title: item.title })
      else rejected.push({ title: item.title, reason: draft.reason })
    }
    return json({ created, alreadyPresent, rejected })
  }

  const stageMatch = url.pathname.match(/^\/api\/admin\/research-workflow\/runs\/([a-f0-9-]{36})\/stages\/([a-z]+)$/i)
  if (stageMatch && method === 'POST') {
    const runId = stageMatch[1]
    const stageId = stageMatch[2] as StageId
    if (!stageOrder.includes(stageId)) return json({ error: 'invalid_stage' }, 400)
    const payload = await readJson(request, 80_000)
    const parsed = z.object({
      prompt: z.string().trim().min(1).max(12_000),
      provider: z.enum(['groq', 'openrouter', 'manual']),
      requestedModel: z.string().trim().min(1).max(160),
      servedModel: z.string().trim().max(160).nullable(),
      webSearchRequested: z.boolean(),
      response: z.string().trim().min(1).max(40_000),
      citations: z.unknown(),
      usage: z.object({ promptTokens: z.number().int().nonnegative().nullable(), completionTokens: z.number().int().nonnegative().nullable(), totalTokens: z.number().int().nonnegative().nullable(), costUsd: z.number().nonnegative().nullable() }).strict().nullable(),
    }).strict().safeParse(payload)
    if (!parsed.success) return json({ error: 'invalid_request' }, 400)
    const data = parsed.data
    const citations = validateCitations(data.citations)
    if (!citations) return json({ error: 'invalid_citations' }, 400)
    const expectedModel = data.provider === 'groq' ? 'openai/gpt-oss-120b' : data.provider === 'openrouter' ? 'openrouter/free' : 'manual'
    if (data.requestedModel !== expectedModel) return json({ error: 'invalid_provider_model' }, 400)
    if (data.provider === 'manual') {
      if (data.webSearchRequested || citations.length) return json({ error: 'invalid_manual_result' }, 400)
    } else {
      if (['discover', 'qualify', 'enrich'].includes(stageId) && data.provider !== 'groq') return json({ error: 'search_requires_groq' }, 400)
      if (['discover', 'qualify', 'enrich'].includes(stageId) !== data.webSearchRequested) return json({ error: 'invalid_search_capability' }, 400)
      if (data.provider === 'openrouter' && data.webSearchRequested) return json({ error: 'search_requires_groq' }, 400)
    }
    const stageIndex = stageOrder.indexOf(stageId)
    const now = new Date().toISOString()
    const db = env.CATALOGUE_DB
    try {
      const run = await db.prepare('SELECT run_id FROM prompt_workflow_runs WHERE run_id = ?').bind(runId).first()
      if (!run) return json({ error: 'run_not_found' }, 404)
      if (stageIndex > 0) {
        const previous = stageOrder[stageIndex - 1]
        const hasPrevious = await db.prepare('SELECT 1 AS found FROM prompt_workflow_stage_results WHERE run_id = ? AND stage_id = ?')
          .bind(runId, previous).first()
        if (!hasPrevious) return json({ error: 'previous_stage_required' }, 409)
      }
      const usageJson = data.usage ? JSON.stringify(data.usage) : null
      await db.batch([
        db.prepare(`INSERT INTO prompt_workflow_stage_results
          (run_id, stage_id, prompt_version, prompt_text, provider_id, requested_model_id, served_model_id, web_search_requested, response_text, citations_json, usage_json, completed_at)
          VALUES (?, ?, '2026-12-05.v1', ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(run_id, stage_id) DO UPDATE SET prompt_text = excluded.prompt_text, provider_id = excluded.provider_id,
            requested_model_id = excluded.requested_model_id, served_model_id = excluded.served_model_id,
            web_search_requested = excluded.web_search_requested, response_text = excluded.response_text, citations_json = excluded.citations_json,
            usage_json = excluded.usage_json, completed_at = excluded.completed_at`)
          .bind(runId, stageId, data.prompt, data.provider, expectedModel, data.servedModel, data.webSearchRequested ? 1 : 0, data.response, JSON.stringify(citations), usageJson, now),
        ...stageOrder.slice(stageIndex + 1).map(later => db.prepare('DELETE FROM prompt_workflow_stage_results WHERE run_id = ? AND stage_id = ?').bind(runId, later)),
        db.prepare(`UPDATE prompt_workflow_runs SET updated_at = ?, approved_items_json = CASE WHEN ? < 4 THEN '[]' ELSE approved_items_json END,
          approved_items_initialized = CASE WHEN ? < 4 THEN 0 ELSE approved_items_initialized END WHERE run_id = ?`)
          .bind(now, stageIndex, stageIndex, runId),
      ])
      return json({ runId, stageId, completedAt: now })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  return json({ error: 'not_found' }, 404)
}
