import { z } from 'zod'
import { configuredStaffIdentityVerifier, type AccessIdentityContext } from './cloudflare-access.js'
import { authorizeStaffRequest } from './staff-access.js'

export interface AdminResearchWorkflowEnv {
  CATALOGUE_DB?: D1Database
  GOOGLE_OAUTH_CLIENT_ID?: string
  STAFF_IDENTITY_HMAC_KEY?: string
}

const basePath = '/api/admin/research-workflow'
const stageOrder = ['discover', 'qualify', 'classify', 'format', 'enrich'] as const
type StageId = (typeof stageOrder)[number]
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }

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
        env.CATALOGUE_DB.prepare('SELECT run_id, as_of_date, created_at, updated_at FROM prompt_workflow_runs WHERE run_id = ?').bind(runId).first<Record<string, unknown>>(),
        env.CATALOGUE_DB.prepare('SELECT stage_id, prompt_version, prompt_text, provider_id, requested_model_id, served_model_id, web_search_requested, response_text, citations_json, usage_json, completed_at FROM prompt_workflow_stage_results WHERE run_id = ? ORDER BY completed_at')
          .bind(runId).all<Record<string, unknown>>(),
      ])
      if (!run) return json({ error: 'run_not_found' }, 404)
      return json({ run, stages: (stages.results ?? []).map(stage => ({
        stageId: stage.stage_id, promptVersion: stage.prompt_version, prompt: stage.prompt_text,
        provider: stage.provider_id, requestedModel: stage.requested_model_id, servedModel: stage.served_model_id,
        response: stage.response_text, citations: JSON.parse(String(stage.citations_json)),
        usage: stage.usage_json ? JSON.parse(String(stage.usage_json)) : null,
        webSearchRequested: stage.web_search_requested === 1,
        completedAt: stage.completed_at,
      })) })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  const stageMatch = url.pathname.match(/^\/api\/admin\/research-workflow\/runs\/([a-f0-9-]{36})\/stages\/([a-z]+)$/i)
  if (stageMatch && method === 'POST') {
    const runId = stageMatch[1]
    const stageId = stageMatch[2] as StageId
    if (!stageOrder.includes(stageId)) return json({ error: 'invalid_stage' }, 400)
    const payload = await readJson(request, 80_000)
    const parsed = z.object({
      prompt: z.string().trim().min(1).max(12_000),
      provider: z.enum(['groq', 'openrouter']),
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
    const expectedModel = data.provider === 'groq' ? 'openai/gpt-oss-120b' : 'openrouter/free'
    if (data.requestedModel !== expectedModel) return json({ error: 'invalid_provider_model' }, 400)
    if (['discover', 'qualify', 'enrich'].includes(stageId) && data.provider !== 'groq') return json({ error: 'search_requires_groq' }, 400)
    if (['discover', 'qualify', 'enrich'].includes(stageId) !== data.webSearchRequested) return json({ error: 'invalid_search_capability' }, 400)
    if (data.provider === 'openrouter' && data.webSearchRequested) return json({ error: 'search_requires_groq' }, 400)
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
          VALUES (?, ?, '2026-12-04.v1', ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(run_id, stage_id) DO UPDATE SET prompt_text = excluded.prompt_text, provider_id = excluded.provider_id,
            requested_model_id = excluded.requested_model_id, served_model_id = excluded.served_model_id,
            web_search_requested = excluded.web_search_requested, response_text = excluded.response_text, citations_json = excluded.citations_json,
            usage_json = excluded.usage_json, completed_at = excluded.completed_at`)
          .bind(runId, stageId, data.prompt, data.provider, expectedModel, data.servedModel, data.webSearchRequested ? 1 : 0, data.response, JSON.stringify(citations), usageJson, now),
        ...stageOrder.slice(stageIndex + 1).map(later => db.prepare('DELETE FROM prompt_workflow_stage_results WHERE run_id = ? AND stage_id = ?').bind(runId, later)),
        db.prepare('UPDATE prompt_workflow_runs SET updated_at = ? WHERE run_id = ?').bind(now, runId),
      ])
      return json({ runId, stageId, completedAt: now })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  return json({ error: 'not_found' }, 404)
}
