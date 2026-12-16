import { configuredStaffIdentityVerifier, type AccessIdentityContext } from '../identity/cloudflare-access.js'
import { authorizeStaffRequest } from '../identity/staff-access.js'
import { listEditorialDrafts, listSourceCandidatesForReview, promoteSourceCandidateToDraft, reviewSourceCandidate } from './candidate-review-store.js'
import { archiveEditorialDraft, archivePublishedOpportunity, createManualEditorialDraft, getEditorialDraft, linkTrustedSourceToEditorialDraft, listArchivedOpportunities, listPublishedOpportunities, publishEditorialDraft, reopenArchivedOpportunity, saveEditorialDraft, unlinkSourceFromEditorialDraft } from './opportunity-draft-store.js'
import type { Ai } from '@cloudflare/workers-types'
import { WorkersAiExtractionAdapter, type WorkersAiExtractionCandidate } from '../ingestion/workers-ai-adapter.js'
import { runReviewExtraction } from '../ingestion/run-extraction.js'
import { claimManualGeminiBatch, releaseManualGeminiBatch, runGeminiUrlBatch, storeGeminiUrlBatchResults } from '../ingestion/gemini-url-batch-service.js'
import { triageGeminiResults } from '../ingestion/gemini-triage-service.js'
import { canonicalizeTaxonomyValue, loadActiveTaxonomy, type TaxonomyKind } from '../identity/taxonomy-registry.js'
import { captureTaxonomySuggestions } from '../identity/taxonomy-route.js'

const responseHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }

export interface EditorialRouteEnv {
  CATALOGUE_DB?: D1Database
  AI?: Ai
  AI_EXTRACTION_ENABLED?: string
  GOOGLE_OAUTH_CLIENT_ID?: string
  STAFF_IDENTITY_HMAC_KEY?: string
  GEMINI_URL_CONTEXT_ENABLED?: string
  GEMINI_API_KEY?: string
  GEMINI_URL_CONTEXT_MODEL?: string
  GEMINI_TRIAGE_MODEL?: string
  OPENROUTER_API_KEY?: string
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: responseHeaders })
}

function authFailure(reason: 'unauthenticated' | 'forbidden' | 'unavailable'): Response {
  if (reason === 'unauthenticated') return json({ error: 'authentication_required' }, 401)
  if (reason === 'forbidden') return json({ error: 'forbidden' }, 403)
  return json({ error: 'service_unavailable' }, 503)
}

function decodeCursor(value: string | null): { trustRating: number; observedAt: string; candidateId: string } | null | false {
  if (!value) return null
  if (value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) return false
  try {
    const decoded = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4))
    const parsed = JSON.parse(decoded) as Record<string, unknown>
    if (!Number.isInteger(parsed.trustRating) || (parsed.trustRating as number) < 1 || (parsed.trustRating as number) > 5 ||
      typeof parsed.observedAt !== 'string' || typeof parsed.candidateId !== 'string') return false
    return { trustRating: parsed.trustRating as number, observedAt: parsed.observedAt, candidateId: parsed.candidateId }
  } catch {
    return false
  }
}

async function readReviewBody(request: Request): Promise<unknown | null> {
  const contentLength = Number(request.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > 2_048) return null
  if (!request.body || !request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return null
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    size += value.byteLength
    if (size > 2_048) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown
  } catch {
    return null
  }
}

async function readEditorialBody(request: Request): Promise<unknown | null> {
  const contentLength = Number(request.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > 40_000) return null
  if (!request.body || !request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return null
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    size += value.byteLength
    if (size > 40_000) { await reader.cancel(); return null }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown }
  catch { return null }
}

/** Protected source-candidate queue and dismiss/duplicate actions. */
export async function handleEditorialCandidatesRequest(
  request: Request,
  env: EditorialRouteEnv,
  access: AccessIdentityContext | undefined,
): Promise<Response> {
  const url = new URL(request.url)
  const isDraftRoute = url.pathname === '/api/editorial/drafts' || url.pathname.startsWith('/api/editorial/drafts/') ||
    url.pathname === '/api/editorial/published' || url.pathname.startsWith('/api/editorial/published/') ||
    url.pathname === '/api/editorial/archived' || url.pathname.startsWith('/api/editorial/archived/') ||
    url.pathname.startsWith('/api/editorial/candidates/') && url.pathname.endsWith('/promote')
  const auth = await authorizeStaffRequest(request, env, configuredStaffIdentityVerifier(access, env), isDraftRoute ? 'opportunities.publish' : 'candidates.review')
  if (!auth.ok) {
    if (request.method === 'GET' && url.pathname === '/api/editorial/session' && auth.reason === 'forbidden' && auth.identity) {
      return json({ error: 'staff_access_not_provisioned', accountReference: auth.identity.subject }, 403)
    }
    return authFailure(auth.reason)
  }

  if (request.method === 'GET' && url.pathname === '/api/editorial/session') {
    return json({ staffPrincipalId: auth.principalId, role: auth.role, identityProvider: auth.identityProvider })
  }

  if (request.method === 'POST' && url.pathname === '/api/editorial/extract-url-batch') {
    if (request.headers.get('origin') !== url.origin) return json({ error: 'invalid_request' }, 400)
    const body = await readReviewBody(request)
    const ids = typeof body === 'object' && body !== null && !Array.isArray(body) &&
      Object.keys(body).length === 1 && Array.isArray((body as Record<string, unknown>).candidateIds)
      ? (body as { candidateIds: unknown[] }).candidateIds
      : null
    if (!ids || ids.length < 1 || ids.length > 10 || ids.some(id => typeof id !== 'string' || !/^candidate-[a-f0-9]{64}$/.test(id)) || new Set(ids).size !== ids.length) {
      return json({ error: 'invalid_request' }, 400)
    }
    if (!env.CATALOGUE_DB || env.AI_EXTRACTION_ENABLED !== 'enabled' || env.GEMINI_URL_CONTEXT_ENABLED !== 'enabled' || !env.GEMINI_API_KEY || !env.GEMINI_URL_CONTEXT_MODEL) {
      return json({ error: 'ai_unavailable' }, 503)
    }
    const aiControl = await env.CATALOGUE_DB.prepare(`SELECT enabled FROM operational_feature_controls WHERE feature_key = 'ai_extraction' LIMIT 1`).first<{ enabled: number }>().catch(() => null)
    if (aiControl?.enabled !== 1) return json({ error: 'ai_paused' }, 409)
    const claim = await claimManualGeminiBatch(env, ids as string[])
    if (!claim.ok) return json({ error: 'candidate_already_queued_or_processing' }, 409)
    const result = await runGeminiUrlBatch(env, ids as string[])
    if (!result.ok) {
      if (result.state === 'deferred') {
        const now = new Date()
        const reportedDelay = Number(result.reason?.match(/_retry_after_(\d+)s$/)?.[1])
        const retryAt = new Date(now.getTime() + (Number.isFinite(reportedDelay) && reportedDelay > 0 ? reportedDelay : 5 * 60) * 1_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
        await releaseManualGeminiBatch(env, claim.leaseToken, result.reason ?? 'provider_deferred', now, retryAt)
        return json({ state: result.state, reason: result.reason, provider: 'gemini-url-context' })
      }
      await releaseManualGeminiBatch(env, claim.leaseToken, result.error)
      return json({ error: result.error }, result.status)
    }
    if (!await storeGeminiUrlBatchResults(env, result)) {
      await releaseManualGeminiBatch(env, claim.leaseToken, 'result_persistence_failed')
      return json({ error: 'extraction_storage_failed' }, 503)
    }
    const triage = await triageGeminiResults(env, result.results)
    return json({
      state: 'ready_for_review',
      provider: result.provider,
      model: result.model,
      triage: triage.state === 'completed'
        ? { state: triage.state, draftCreated: triage.draftCreated, autoPublished: triage.autoPublished, staffReview: triage.staffReview, suppressed: triage.suppressed }
        : { state: triage.state, reason: triage.reason },
      results: result.results,
    })
  }

  if (request.method === 'GET' && url.pathname === '/api/editorial/candidates') {
    const rawLimit = url.searchParams.get('limit')
    const limit = rawLimit === null ? 25 : Number(rawLimit)
    const cursor = decodeCursor(url.searchParams.get('cursor'))
    if (!Number.isInteger(limit) || limit < 1 || limit > 50 || cursor === false) return json({ error: 'invalid_request' }, 400)
    const includeOlder = url.searchParams.get('include_older') === '1'
    const result = await listSourceCandidatesForReview(env, { limit, cursor, includeOlder, now: new Date().toISOString() })
    if (!result.ok) {
      const status = result.reason === 'invalid_cursor' ? 400
        : result.reason === 'database_unavailable' ? 503 : 500
      return json({ error: result.reason }, status)
    }
    return json(result)
  }

  if (request.method === 'GET' && url.pathname === '/api/editorial/drafts') {
    const result = await listEditorialDrafts(env, 50)
    if (!result.ok) return json({ error: result.reason }, result.reason === 'database_unavailable' ? 503 : 500)
    return json(result)
  }

  if (request.method === 'POST' && url.pathname === '/api/editorial/drafts') {
    if (request.headers.get('origin') !== url.origin) return json({ error: 'invalid_request' }, 400)
    const body = await readEditorialBody(request)
    if (body === null) return json({ error: 'invalid_request' }, 400)
    const result = await createManualEditorialDraft(env, { editorId: auth.principalId, payload: body })
    if (!result.ok) return json({ error: result.reason }, result.reason === 'invalid_record' ? 422 : result.reason === 'database_unavailable' ? 503 : ['source_not_trusted', 'possible_duplicate'].includes(result.reason) ? 409 : 500)
    return json(result, 201)
  }

  const taxonomySuggestionsMatch = url.pathname.match(/^\/api\/editorial\/drafts\/(opp-[a-f0-9]{32})\/taxonomy-suggestions$/)
  if (request.method === 'POST' && taxonomySuggestionsMatch) {
    if (request.headers.get('origin') !== url.origin) return json({ error: 'invalid_request' }, 400)
    if (!env.CATALOGUE_DB) return json({ error: 'database_unavailable' }, 503)
    const body = await readEditorialBody(request)
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return json({ error: 'invalid_request' }, 400)
    const raw = (body as Record<string, unknown>).suggestions
    if (Object.keys(body).length !== 1 || !Array.isArray(raw) || raw.length > 50) return json({ error: 'invalid_request' }, 400)
    const detail = await getEditorialDraft(env, taxonomySuggestionsMatch[1])
    if (!detail.ok) return json({ error: detail.reason }, detail.reason === 'not_found' ? 404 : detail.reason === 'database_unavailable' ? 503 : 500)
    const taxonomy = await loadActiveTaxonomy(env.CATALOGUE_DB)
    const validKinds = new Set<TaxonomyKind>(['field', 'interest', 'opportunity_type', 'participation_format'])
    const proposals = raw.flatMap(value => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return []
      const item = value as Record<string, unknown>
      if (Object.keys(item).some(key => !['kind', 'label', 'parentFieldId', 'evidenceId', 'quote'].includes(key)) ||
        typeof item.kind !== 'string' || !validKinds.has(item.kind as TaxonomyKind) ||
        typeof item.label !== 'string' || item.label.trim().length < 2 || item.label.trim().length > 100 ||
        typeof item.evidenceId !== 'string' || typeof item.quote !== 'string' || item.quote.trim().length < 2 || item.quote.length > 2000 ||
        (item.parentFieldId !== undefined && item.parentFieldId !== null && typeof item.parentFieldId !== 'string')) return []
      const evidence = detail.value.data.evidence.find(row => row.id === item.evidenceId && row.excerpt === item.quote)
      if (!evidence || !/^https:\/\//i.test(evidence.pageUrl)) return []
      const kind = item.kind as TaxonomyKind
      const selectedParent = typeof item.parentFieldId === 'string' ? item.parentFieldId : detail.value.data.fields[0]
      const parentFieldId = kind === 'interest' && taxonomy.fields.some(field => field.id === selectedParent) ? selectedParent : null
      if (kind === 'interest' && !parentFieldId) return []
      return [{ kind, label: item.label.trim(), parentFieldId, quote: evidence.excerpt, url: evidence.pageUrl }]
    })
    const captured = await captureTaxonomySuggestions(env.CATALOGUE_DB, { sourceWorkflow: 'editor_ai_fill', items: [{
      title: detail.value.data.title, organizer: detail.value.data.organizer,
      taxonomySuggestions: proposals.map(item => ({ kind: item.kind, label: item.label, parentFieldId: item.parentFieldId, quote: item.quote, sourceUrl: item.url })),
      classificationReason: 'A source-supported term was not present in the active taxonomy when this draft was researched.',
    }] })
    return json({ saved: captured.saved, failed: captured.failed })
  }

  const draftSourcesMatch = url.pathname.match(/^\/api\/editorial\/drafts\/(opp-[a-f0-9]{32})\/sources$/)
  if (request.method === 'POST' && draftSourcesMatch) {
    if (request.headers.get('origin') !== url.origin) return json({ error: 'invalid_request' }, 400)
    const body = await readEditorialBody(request)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'invalid_request' }, 400)
    const value = body as Record<string, unknown>
    if (Object.keys(value).length !== 1 || typeof value.sourceId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.sourceId)) {
      return json({ error: 'invalid_request' }, 400)
    }
    const result = await linkTrustedSourceToEditorialDraft(env, {
      editorId: auth.principalId, opportunityId: draftSourcesMatch[1], sourceId: value.sourceId,
    })
    if (!result.ok) return json({ error: result.reason }, result.reason === 'invalid_record' ? 400 : result.reason === 'source_not_trusted' || result.reason === 'stale_draft' ? 409 : result.reason === 'not_found' ? 404 : result.reason === 'database_unavailable' ? 503 : 500)
    return json(result)
  }
  if (request.method === 'DELETE' && draftSourcesMatch) {
    if (request.headers.get('origin') !== url.origin) return json({ error: 'invalid_request' }, 400)
    const body = await readEditorialBody(request)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'invalid_request' }, 400)
    const value = body as Record<string, unknown>
    if (Object.keys(value).length !== 1 || typeof value.sourceId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.sourceId)) {
      return json({ error: 'invalid_request' }, 400)
    }
    const result = await unlinkSourceFromEditorialDraft(env, {
      editorId: auth.principalId, opportunityId: draftSourcesMatch[1], sourceId: value.sourceId,
    })
    if (!result.ok) return json({ error: result.reason }, result.reason === 'invalid_record' ? 400 : result.reason === 'source_in_use' || result.reason === 'last_source' || result.reason === 'stale_draft' ? 409 : result.reason === 'not_found' ? 404 : result.reason === 'database_unavailable' ? 503 : 500)
    return json(result)
  }

  if (request.method === 'GET' && url.pathname === '/api/editorial/published') {
    const result = await listPublishedOpportunities(env, 100)
    if (!result.ok) return json({ error: result.reason }, result.reason === 'database_unavailable' ? 503 : 500)
    return json(result)
  }

  if (request.method === 'GET' && url.pathname === '/api/editorial/archived') {
    const result = await listArchivedOpportunities(env, 100)
    if (!result.ok) return json({ error: result.reason }, result.reason === 'database_unavailable' ? 503 : 500)
    return json(result)
  }

  const draftMatch = url.pathname.match(/^\/api\/editorial\/drafts\/(opp-[a-f0-9]{32})$/)
  if (draftMatch && request.method === 'GET') {
    const result = await getEditorialDraft(env, draftMatch[1])
    if (!result.ok) return json({ error: result.reason }, result.reason === 'not_found' ? 404 : result.reason === 'database_unavailable' ? 503 : 500)
    return json(result.value)
  }
  if (draftMatch && request.method === 'PUT') {
    if (request.headers.get('origin') !== url.origin) return json({ error: 'invalid_request' }, 400)
    const body = await readEditorialBody(request)
    if (body === null) return json({ error: 'invalid_request' }, 400)
    const result = await saveEditorialDraft(env, { opportunityId: draftMatch[1], editorId: auth.principalId, payload: body })
    if (!result.ok) return json({ error: result.reason, details: result.details }, result.reason === 'invalid_record' ? 422 : result.reason === 'not_found' ? 404 : result.reason === 'database_unavailable' ? 503 : result.reason === 'stale_draft' ? 409 : 500)
    return json(result.value)
  }
  const publishMatch = url.pathname.match(/^\/api\/editorial\/drafts\/(opp-[a-f0-9]{32})\/publish$/)
  if (publishMatch && request.method === 'POST') {
    if (request.headers.get('origin') !== url.origin) return json({ error: 'invalid_request' }, 400)
    const body = await readEditorialBody(request)
    if (typeof body !== 'object' || body === null || Array.isArray(body) || typeof (body as Record<string, unknown>).expectedUpdatedAt !== 'string' || Object.keys(body).some(key => key !== 'expectedUpdatedAt')) return json({ error: 'invalid_request' }, 400)
    const result = await publishEditorialDraft(env, { opportunityId: publishMatch[1], editorId: auth.principalId, expectedUpdatedAt: (body as { expectedUpdatedAt: string }).expectedUpdatedAt })
    if (!result.ok) return json({ error: result.reason, details: result.details }, result.reason === 'invalid_record' ? 422 : result.reason === 'not_found' ? 404 : result.reason === 'database_unavailable' ? 503 : result.reason === 'stale_draft' ? 409 : 500)
    return json(result.value)
  }

  const archiveDraftMatch = url.pathname.match(/^\/api\/editorial\/drafts\/(opp-[a-f0-9]{32})\/archive$/)
  if (archiveDraftMatch && request.method === 'POST') {
    if (request.headers.get('origin') !== url.origin) return json({ error: 'invalid_request' }, 400)
    const body = await readEditorialBody(request)
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof (body as Record<string, unknown>).expectedUpdatedAt !== 'string' ||
      Object.keys(body).length !== 1 || Object.keys(body)[0] !== 'expectedUpdatedAt') return json({ error: 'invalid_request' }, 400)
    const result = await archiveEditorialDraft(env, {
      opportunityId: archiveDraftMatch[1],
      editorId: auth.principalId,
      expectedUpdatedAt: (body as { expectedUpdatedAt: string }).expectedUpdatedAt,
    })
    if (!result.ok) return json({ error: result.reason }, result.reason === 'invalid_record' ? 400 : result.reason === 'not_found' ? 404 : result.reason === 'database_unavailable' ? 503 : result.reason === 'stale_draft' ? 409 : 500)
    return json(result.value)
  }

  const archiveMatch = url.pathname.match(/^\/api\/editorial\/published\/(opp-[a-f0-9]{32})\/archive$/)
  if (archiveMatch && request.method === 'POST') {
    if (request.headers.get('origin') !== url.origin) return json({ error: 'invalid_request' }, 400)
    const body = await readEditorialBody(request)
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof (body as Record<string, unknown>).expectedUpdatedAt !== 'string' ||
      Object.keys(body).length !== 1 || Object.keys(body)[0] !== 'expectedUpdatedAt') return json({ error: 'invalid_request' }, 400)
    const result = await archivePublishedOpportunity(env, {
      opportunityId: archiveMatch[1],
      editorId: auth.principalId,
      expectedUpdatedAt: (body as { expectedUpdatedAt: string }).expectedUpdatedAt,
    })
    if (!result.ok) return json({ error: result.reason }, result.reason === 'invalid_record' ? 400 : result.reason === 'not_found' ? 404 : result.reason === 'database_unavailable' ? 503 : result.reason === 'stale_draft' ? 409 : 500)
    return json(result.value)
  }

  const reopenMatch = url.pathname.match(/^\/api\/editorial\/archived\/(opp-[a-f0-9]{32})\/reopen$/)
  if (reopenMatch && request.method === 'POST') {
    if (request.headers.get('origin') !== url.origin) return json({ error: 'invalid_request' }, 400)
    const body = await readEditorialBody(request)
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof (body as Record<string, unknown>).expectedUpdatedAt !== 'string' ||
      Object.keys(body).length !== 1 || Object.keys(body)[0] !== 'expectedUpdatedAt') return json({ error: 'invalid_request' }, 400)
    const result = await reopenArchivedOpportunity(env, {
      opportunityId: reopenMatch[1],
      editorId: auth.principalId,
      expectedUpdatedAt: (body as { expectedUpdatedAt: string }).expectedUpdatedAt,
    })
    if (!result.ok) return json({ error: result.reason }, result.reason === 'invalid_record' ? 400 : result.reason === 'not_found' ? 404 : result.reason === 'database_unavailable' ? 503 : result.reason === 'stale_draft' ? 409 : 500)
    return json(result.value)
  }

  const promoteMatch = url.pathname.match(/^\/api\/editorial\/candidates\/(candidate-[a-f0-9]{64})\/promote$/)
  if (request.method === 'POST' && promoteMatch) {
    if (request.headers.get('origin') !== url.origin) return json({ error: 'invalid_request' }, 400)
    const opportunityHex = crypto.randomUUID().replaceAll('-', '')
    const evidenceHex = crypto.randomUUID().replaceAll('-', '')
    const result = await promoteSourceCandidateToDraft(env, {
      candidateId: promoteMatch[1],
      reviewerStaffPrincipalId: auth.principalId,
      opportunityId: `opp-${opportunityHex}`,
      evidenceId: `evidence-${evidenceHex}`,
      claimPrefix: `claim-opp-${opportunityHex}`,
      createdAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    })
    if (!result.ok) {
      const status = result.reason === 'invalid_candidate' ? 400
        : result.reason === 'database_unavailable' ? 503
          : result.reason === 'candidate_not_promotable' ? 409 : 500
      return json({ error: result.reason }, status)
    }
    return json({ ok: true, opportunityId: result.opportunityId }, 201)
  }

  const extractionMatch = url.pathname.match(/^\/api\/editorial\/candidates\/(candidate-[a-f0-9]{64})\/extract$/)
  if (request.method === 'POST' && extractionMatch) {
    if (request.headers.get('origin') !== url.origin) return json({ error: 'invalid_request' }, 400)
    const body = await readReviewBody(request)
    if (typeof body !== 'object' || body === null || Array.isArray(body) || Object.keys(body).length !== 1 ||
      !['glm47Flash', 'gemma4'].includes(String((body as Record<string, unknown>).model))) return json({ error: 'invalid_request' }, 400)
    if (!env.CATALOGUE_DB || !env.AI || env.AI_EXTRACTION_ENABLED !== 'enabled') return json({ error: 'ai_unavailable' }, 503)
    const model = (body as { model: WorkersAiExtractionCandidate }).model
    try {
      const [control, candidate] = await Promise.all([
        env.CATALOGUE_DB.prepare(`SELECT enabled FROM operational_feature_controls WHERE feature_key = 'ai_extraction' LIMIT 1`).first<{ enabled: number }>(),
        env.CATALOGUE_DB.prepare(`SELECT c.source_id, c.source_page_url, c.title, c.summary, c.excerpt, c.observed_at FROM source_candidates c JOIN sources s ON s.source_id = c.source_id WHERE c.candidate_id = ? AND c.review_state = 'needs_review' AND s.trust_state = 'trusted' AND s.enabled = 1 LIMIT 1`)
          .bind(extractionMatch[1]).first<{ source_id: string; source_page_url: string; title: string; summary: string | null; excerpt: string; observed_at: string }>(),
      ])
      if (control?.enabled !== 1) return json({ error: 'ai_paused' }, 409)
      if (!candidate) return json({ error: 'candidate_not_reviewable' }, 409)
      const sourceText = [...new Set([candidate.title, candidate.summary, candidate.excerpt].filter((value): value is string => Boolean(value)).map(value => value.trim()).filter(Boolean))].join('\n\n').slice(0, 20_000)
      const taxonomy = await loadActiveTaxonomy(env.CATALOGUE_DB)
      const result = await runReviewExtraction({
        env,
        provider: new WorkersAiExtractionAdapter(env.AI, model, taxonomy),
        administratorEnabled: true,
        sourceId: candidate.source_id,
        sourcePageUrl: candidate.source_page_url,
        observedAt: candidate.observed_at,
        sourceText,
      })
      if (result.state === 'ready_for_review') {
        const claims = result.extraction.claims
        const selectedFieldIds = await Promise.all(claims.fields.values.map(value => canonicalizeTaxonomyValue(env.CATALOGUE_DB!, taxonomy, 'field', value.text)))
        const parentFieldId = selectedFieldIds.find((value): value is string => Boolean(value)) ?? null
        const taxonomySuggestions: Array<{ kind: TaxonomyKind; label: string; parentFieldId?: string | null; quote: string }> = []
        const collectUnknown = async (kind: TaxonomyKind, values: Array<{ text: string; quote: string }>) => {
          for (const value of values) {
            if (!await canonicalizeTaxonomyValue(env.CATALOGUE_DB!, taxonomy, kind, value.text, kind === 'interest' ? parentFieldId ?? undefined : undefined)) {
              taxonomySuggestions.push({ kind, label: value.text, parentFieldId: kind === 'interest' ? parentFieldId : null, quote: value.quote })
            }
          }
        }
        await collectUnknown('field', claims.fields.values)
        await collectUnknown('interest', claims.interestTags.values)
        await collectUnknown('opportunity_type', claims.opportunityType.values)
        await collectUnknown('participation_format', claims.participationFormat.values)
        if (taxonomySuggestions.length) {
          try {
            await captureTaxonomySuggestions(env.CATALOGUE_DB!, { sourceWorkflow: 'workers_ai_candidate_extraction', items: [{
              title: claims.title.values[0]?.text ?? candidate.title,
              organizer: claims.organizer.values[0]?.text,
              sourceUrl: candidate.source_page_url,
              excerpt: candidate.excerpt,
              fields: claims.fields.values.map(value => value.text),
              taxonomySuggestions,
            }] })
          } catch (error) {
            console.error('oppserve.taxonomy.capture_failed', { workflow: 'workers_ai_candidate_extraction', error: error instanceof Error ? error.name : typeof error })
          }
        }
      }
      return json({ ...result, providerId: 'cloudflare_workers_ai', modelId: new WorkersAiExtractionAdapter(env.AI, model).modelId, model })
    } catch { return json({ error: 'ai_processing_failed' }, 503) }
  }

  const reviewMatch = url.pathname.match(/^\/api\/editorial\/candidates\/(candidate-[a-f0-9]{64})\/review$/)
  if (request.method !== 'POST' || !reviewMatch) return json({ error: 'not_found' }, 404)
  if (request.headers.get('origin') !== url.origin) return json({ error: 'invalid_request' }, 400)

  const body = await readReviewBody(request)
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return json({ error: 'invalid_request' }, 400)
  const payload = body as Record<string, unknown>
  if ((payload.decision !== 'dismissed' && payload.decision !== 'duplicate') ||
    Object.keys(payload).some(key => key !== 'decision' && key !== 'duplicateOf') ||
    (payload.duplicateOf !== undefined && typeof payload.duplicateOf !== 'string') ||
    (payload.decision === 'dismissed' && payload.duplicateOf !== undefined)) {
    return json({ error: 'invalid_request' }, 400)
  }

  const result = await reviewSourceCandidate(env, {
    candidateId: reviewMatch[1],
    reviewerStaffPrincipalId: auth.principalId,
    decision: payload.decision,
    duplicateOf: payload.duplicateOf as string | undefined,
    reviewedAt: new Date().toISOString(),
  })
  if (!result.ok) {
    const status = result.reason === 'invalid_review' ? 400
      : result.reason === 'candidate_not_reviewable_or_unauthorized' ? 409
      : result.reason === 'database_unavailable' ? 503 : 500
    return json({ error: result.reason }, status)
  }
  return json({ ok: true })
}
