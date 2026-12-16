import { z } from 'zod'
import { configuredStaffIdentityVerifier, type AccessIdentityContext } from './cloudflare-access.js'
import { authorizeStaffRequest } from './staff-access.js'
import { applyResearchFollowUpUpdates } from '../editorial/opportunity-draft-store.js'
import { acceptPromptWorkflowReviewItem, dismissPromptWorkflowReviewItem, draftPendingPromptWorkflowItems, draftPromptWorkflowItems, listPromptWorkflowReviewItems } from './prompt-workflow-review-store.js'
import { compactOrganizerLabel } from '../../src/domain/organizer.js'
import { researchWorkflowPrompt, threeCalendarMonthsBefore } from '../../src/domain/research-workflow-prompts.js'
import { canonicalizeTaxonomyValue, loadActiveTaxonomy } from './taxonomy-registry.js'
import { captureTaxonomySuggestions } from './taxonomy-route.js'
import { buildCurrentWeeklyTaskPrompt, completeManualWeeklyResearchTask, type WeeklyTaskType } from './scheduled-prompt-workflow.js'

export interface AdminResearchWorkflowEnv {
  CATALOGUE_DB?: D1Database
  GOOGLE_OAUTH_CLIENT_ID?: string
  GEMINI_URL_CONTEXT_MODEL?: string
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

const externalFullWorkflowImportMarker = 'OPPSERVE_EXTERNAL_FULL_WORKFLOW_IMPORT\n'

function hasFullAgentWorkflowSignature(prompt: string): boolean {
  return prompt.includes('Complete the Oppserve research workflow as of ') &&
    prompt.includes('## Stage 1 — Discover') && prompt.includes('## Stage 2 — Verify') &&
    prompt.includes('## Stage 3 — Classify') && prompt.includes('## Stage 4 — Prepare private drafts')
}

function isFullAgentWorkflowPrompt(prompt: string): boolean {
  const asOfDate = prompt.match(/^Complete the Oppserve research workflow as of (\d{4}-\d{2}-\d{2})\./)?.[1]
  return Boolean(asOfDate && dateOnly.safeParse(asOfDate).success && hasFullAgentWorkflowSignature(prompt))
}

function isFullWorkflowImportPrompt(prompt: string): boolean {
  return prompt.startsWith(externalFullWorkflowImportMarker) || isFullAgentWorkflowPrompt(prompt)
}

async function knownOpportunityContext(db: D1Database, asOfDate: string): Promise<string> {
  const windowStart = threeCalendarMonthsBefore(asOfDate)
  const rows = await db.prepare(`SELECT o.title, o.organizer, COALESCE(o.opportunity_type_custom, o.opportunity_type) AS opportunity_type,
      (SELECT starts_on FROM opportunity_claims c WHERE c.opportunity_id = o.opportunity_id AND c.claim_kind = 'deadline') AS deadline,
      (SELECT starts_on FROM opportunity_claims c WHERE c.opportunity_id = o.opportunity_id AND c.claim_kind = 'event_date') AS event_date,
      COALESCE((SELECT MAX(e.observed_at) FROM evidence_observations e WHERE e.opportunity_id = o.opportunity_id), o.created_at) AS known_since
    FROM opportunities o
    WHERE o.editorial_state IN ('published', 'draft', 'in_review', 'archived')
      AND date(COALESCE((SELECT MAX(e.observed_at) FROM evidence_observations e WHERE e.opportunity_id = o.opportunity_id), o.created_at)) >= date(?)
      AND date(COALESCE((SELECT MAX(e.observed_at) FROM evidence_observations e WHERE e.opportunity_id = o.opportunity_id), o.created_at)) <= date(?)
    ORDER BY known_since DESC, o.opportunity_id`).bind(windowStart, asOfDate).all<{
      title: string; organizer: string; opportunity_type: string; deadline: string | null; event_date: string | null; known_since: string
    }>()
  return JSON.stringify((rows.results ?? []).map(item => ({
    title: item.title, organizer: item.organizer, type: item.opportunity_type,
    deadline: item.deadline, eventDate: item.event_date, knownSince: item.known_since,
  })))
}

async function recordReviewQueueError(env: AdminResearchWorkflowEnv, runId: string, code: string | null): Promise<void> {
  if (!env.CATALOGUE_DB) return
  try {
    await env.CATALOGUE_DB.prepare('UPDATE prompt_workflow_runs SET last_error_code = ?, updated_at = ? WHERE run_id = ?')
      .bind(code, new Date().toISOString(), runId).run()
  } catch { /* A later run-open retry can still repair transient failures. */ }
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
  const write = method === 'POST' || method === 'PATCH'
  if (!['GET', 'POST', 'PATCH'].includes(method)) return json({ error: 'method_not_allowed' }, 405)
  if (write && !sameOrigin(request)) return json({ error: 'invalid_request' }, 400)
  const editorialReviewRequest = url.pathname === `${basePath}/review-items` ||
    /^\/api\/admin\/research-workflow\/runs\/[a-f0-9-]{36}\/review-items$/i.test(url.pathname) ||
    /^\/api\/admin\/research-workflow\/review-items\/workflow-review-[a-f0-9-]{36}\/(?:accept|dismiss)$/i.test(url.pathname)
  const auth = await authorizeStaffRequest(request, env, configuredStaffIdentityVerifier(access, env), editorialReviewRequest ? 'candidates.review' : write ? 'operations.control' : 'operations.view')
  if (!auth.ok) {
    const status = auth.reason === 'unauthenticated' ? 401 : auth.reason === 'forbidden' ? 403 : 503
    return json({ error: auth.reason === 'unauthenticated' ? 'authentication_required' : auth.reason }, status)
  }

  if (url.pathname === `${basePath}/schedule`) {
    if (method === 'PATCH') {
      const payload = await readJson(request, 8_000)
      const updates = z.object({ schedule: z.array(z.object({ weekday: z.number().int().min(0).max(6), taskType: z.enum(['discover', 'verify', 'refine', 'classify', 'update', 'publish']), secondaryTaskType: z.enum(['discover', 'verify', 'refine', 'classify', 'update', 'publish']).nullable().optional() }).strict()).length(7) }).strict().safeParse(payload)
      if (!updates.success || new Set(updates.data.schedule.map(item => item.weekday)).size !== 7) return json({ error: 'invalid_schedule' }, 400)
      const now = new Date().toISOString()
      try {
        await env.CATALOGUE_DB.batch(updates.data.schedule.map(item => env.CATALOGUE_DB!.prepare(`
          INSERT INTO weekly_research_schedule(weekday, task_type, secondary_task_type, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(weekday) DO UPDATE SET task_type = excluded.task_type, secondary_task_type = excluded.secondary_task_type, updated_at = excluded.updated_at
        `).bind(item.weekday, item.taskType, item.secondaryTaskType ?? null, now)))
      } catch { return json({ error: 'database_error' }, 500) }
    }
    if (method !== 'GET' && method !== 'PATCH') return json({ error: 'method_not_allowed' }, 405)
    try {
      const [schedule, taskRows] = await Promise.all([
        env.CATALOGUE_DB.prepare('SELECT weekday, task_type, secondary_task_type FROM weekly_research_schedule ORDER BY weekday').all<{ weekday: number; task_type: string; secondary_task_type: string | null }>(),
        env.CATALOGUE_DB.prepare(`SELECT task_id, task_date, weekday, task_order, task_type, status, run_id, last_error, retry_attempts, playground_path,
          task_stage_id, task_prompt, task_result, task_citations_json, provider_id, requested_model_id, next_retry_date FROM weekly_research_tasks ORDER BY task_date DESC LIMIT 14`).all<{
            task_id: string; task_date: string; weekday: number; task_order: number; task_type: string; status: string; run_id: string | null;
            last_error: string | null; retry_attempts: number; playground_path: string; task_stage_id: string | null; task_prompt: string | null;
            task_result: string | null; task_citations_json: string; provider_id: string | null; requested_model_id: string | null; next_retry_date: string | null
          }>(),
      ])
      const taskNames: Record<string, string> = { discover: 'discover', verify: 'verify', refine: 'refine', classify: 'classify', update: 'update', publish: 'publish' }
      const taskStageOrder = ['discover', 'qualify', 'classify', 'format']
      const discoverRunIds = [...new Set((taskRows.results ?? []).flatMap(task => task.task_type === 'discover' && task.run_id ? [task.run_id] : []))]
      const completedByRun = new Map<string, Set<string>>()
      if (discoverRunIds.length) {
        const marks = discoverRunIds.map(() => '?').join(', ')
        const completed = await env.CATALOGUE_DB.prepare(`SELECT s.run_id, s.stage_id, s.provider_id, s.prompt_text, r.as_of_date FROM prompt_workflow_stage_results s
          JOIN prompt_workflow_runs r ON r.run_id = s.run_id WHERE s.run_id IN (${marks})`).bind(...discoverRunIds)
          .all<{ run_id: string; stage_id: string; provider_id: string; prompt_text: string; as_of_date: string }>()
        for (const item of completed.results ?? []) {
          const stages = completedByRun.get(item.run_id) ?? new Set<string>()
          stages.add(item.stage_id)
          if (item.stage_id === 'format' && item.provider_id === 'manual' && isFullWorkflowImportPrompt(item.prompt_text)) {
            for (const stageId of taskStageOrder) stages.add(stageId)
          }
          completedByRun.set(item.run_id, stages)
        }
      }
      const tasks = (taskRows.results ?? []).map(task => {
        const completedStages = task.run_id ? completedByRun.get(task.run_id) ?? new Set<string>() : new Set<string>()
        const nextDiscoverStage = taskStageOrder.find(stage => !completedStages.has(stage)) ?? 'format'
        const stage = task.task_type === 'discover' ? nextDiscoverStage : task.task_type
        return { taskId: task.task_id, day: task.weekday, date: task.task_date, taskOrder: task.task_order, taskType: taskNames[task.task_type] ?? task.task_type, status: task.status, runId: task.run_id, leadTitle: null, lastError: task.last_error, attempts: task.retry_attempts, playgroundPath: task.playground_path, taskStageId: task.task_stage_id, storedPrompt: task.task_prompt, stage, manualRequired: task.status === 'manual_required' || task.status === 'waiting_quota' || task.status === 'failed', scope: task.task_type === 'discover' ? `Resume the saved lead-finding stages at ${stage}` : `Complete the ${task.task_type} task using its scoped research prompt`, prompt: task.task_prompt, result: task.task_result, citations: JSON.parse(task.task_citations_json || '[]') as unknown, providerId: task.provider_id, requestedModelId: task.requested_model_id, nextRetryDate: task.next_retry_date }
      })
      for (const task of tasks) {
        if (task.taskType !== 'discover') {
          if (task.status !== 'complete' && ['verify', 'refine', 'classify', 'update', 'publish'].includes(task.taskType)) {
            task.prompt = await buildCurrentWeeklyTaskPrompt(env.CATALOGUE_DB, task.taskType as WeeklyTaskType, currentDateCairo(), task.taskId)
          }
          continue
        }
        if (!task.runId) continue
        const run = await env.CATALOGUE_DB.prepare('SELECT as_of_date FROM prompt_workflow_runs WHERE run_id = ?').bind(task.runId).first<{ as_of_date: string }>()
        if (!run) continue
        const previousStage = task.stage === 'discover' ? null : taskStageOrder[Math.max(0, taskStageOrder.indexOf(task.stage) - 1)]
        const previous = previousStage
          ? (await env.CATALOGUE_DB.prepare('SELECT response_text FROM prompt_workflow_stage_results WHERE run_id = ? AND stage_id = ?').bind(task.runId, previousStage).first<{ response_text: string }>())?.response_text ?? ''
          : ''
        const storedPromptMatches = task.taskStageId === task.stage
        const known = task.stage === 'discover' ? await knownOpportunityContext(env.CATALOGUE_DB, run.as_of_date) : ''
        task.prompt = storedPromptMatches && task.storedPrompt
          ? task.storedPrompt
          : researchWorkflowPrompt(task.stage as 'discover' | 'qualify' | 'classify' | 'format', previous, known, run.as_of_date,
            await loadActiveTaxonomy(env.CATALOGUE_DB))
      }
      return json({ schedule: (schedule.results ?? []).map(item => ({ weekday: item.weekday, taskType: taskNames[item.task_type] ?? item.task_type, secondaryTaskType: item.secondary_task_type ? taskNames[item.secondary_task_type] ?? item.secondary_task_type : null })), tasks })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  const taskCompleteMatch = url.pathname.match(/^\/api\/admin\/research-workflow\/schedule\/tasks\/([a-z0-9:_-]{1,120})\/complete$/i)
  if (taskCompleteMatch && method === 'POST') {
    const payload = await readJson(request, 1_010_000)
    const parsed = z.object({
      result: z.string().max(1_000_000).optional(),
      citations: z.array(z.object({ url: z.string().url().max(2_048), title: z.string().max(300).nullable(), excerpt: z.string().max(1_000).nullable() }).strict()).max(40).optional(),
      provider: z.enum(['groq', 'openrouter', 'gemini', 'cloudflare_workers_ai', 'manual', 'system']).optional(),
      requestedModel: z.string().max(160).optional(),
    }).strict().safeParse(payload ?? {})
    if (!parsed.success) return json({ error: 'invalid_request' }, 400)
    const citations = parsed.data.citations ?? []
    if (citations.some(item => { try { return new URL(item.url).protocol !== 'https:' } catch { return true } })) return json({ error: 'invalid_request' }, 400)
    const now = new Date().toISOString()
    try {
      const task = await env.CATALOGUE_DB.prepare(`SELECT task_type, run_id, task_result, task_citations_json, provider_id, requested_model_id
        FROM weekly_research_tasks WHERE task_id = ? AND status IN ('manual_required', 'waiting_quota', 'failed', 'queued') LIMIT 1`)
        .bind(taskCompleteMatch[1]).first<{ task_type: string; run_id: string | null; task_result: string | null; task_citations_json: string; provider_id: string | null; requested_model_id: string | null }>()
      if (!task) return json({ error: 'task_not_ready_for_completion' }, 409)
      const response = parsed.data.result ?? task.task_result ?? ''
      const storedCitations = JSON.parse(task.task_citations_json || '[]') as Array<{ url: string; title: string | null; excerpt: string | null }>
      const effectiveCitations = parsed.data.result !== undefined ? citations : parsed.data.citations ?? storedCitations
      let completion: { ok: boolean; reason?: string; applied: number; mergedDuplicates: number; unresolvedDuplicates: number; unresolvedFindings: number; issues?: Array<{ kind: 'update' | 'duplicate' | 'format'; opportunityId?: string; title?: string; reason: string }> }
      if (task.task_type === 'discover') {
        if (!task.run_id) return json({ error: 'task_run_required' }, 409)
        const stages = await env.CATALOGUE_DB.prepare(`SELECT s.stage_id, s.provider_id, s.prompt_text, r.as_of_date FROM prompt_workflow_stage_results s
          JOIN prompt_workflow_runs r ON r.run_id = s.run_id WHERE s.run_id = ? AND s.stage_id IN ('discover', 'qualify', 'classify', 'format')`)
          .bind(task.run_id).all<{ stage_id: string; provider_id: string; prompt_text: string; as_of_date: string }>()
        const completedStages = new Set((stages.results ?? []).map(item => item.stage_id))
        const externalFullWorkflowResult = (stages.results ?? []).some(item => item.stage_id === 'format' && item.provider_id === 'manual' && isFullWorkflowImportPrompt(item.prompt_text))
        completion = externalFullWorkflowResult || ['discover', 'qualify', 'classify', 'format'].every(stage => completedStages.has(stage))
          ? { ok: true, applied: 0, mergedDuplicates: 0, unresolvedDuplicates: 0, unresolvedFindings: 0 }
          : { ok: false, reason: 'discovery_stages_incomplete', applied: 0, mergedDuplicates: 0, unresolvedDuplicates: 0, unresolvedFindings: 0 }
      } else {
        if (task.task_type !== 'publish' && !response.trim()) return json({ error: 'task_result_required' }, 400)
        completion = await completeManualWeeklyResearchTask(env, {
          taskId: taskCompleteMatch[1], editorId: auth.principalId, response, citations: effectiveCitations,
        })
      }
      const status = completion.ok ? 'complete' : 'manual_required'
      await env.CATALOGUE_DB.prepare(`UPDATE weekly_research_tasks SET status = ?, task_result = ?, task_citations_json = ?,
        provider_id = COALESCE(?, provider_id), requested_model_id = COALESCE(?, requested_model_id), completed_at = ?,
        lease_until = NULL, next_retry_date = NULL, last_error = ?, updated_at = ? WHERE task_id = ?`)
        .bind(status, response, JSON.stringify(effectiveCitations), parsed.data.provider ?? null, parsed.data.requestedModel ?? null,
          completion.ok ? now : null, completion.ok ? null : completion.reason ?? 'task_findings_need_review', now, taskCompleteMatch[1]).run()
      if (!completion.ok) return json({ error: completion.reason ?? 'task_findings_need_review', applied: completion.applied,
        mergedDuplicates: completion.mergedDuplicates, unresolvedDuplicates: completion.unresolvedDuplicates,
        unresolvedFindings: completion.unresolvedFindings, issues: completion.issues ?? [] }, 409)
      await env.CATALOGUE_DB.prepare(`UPDATE prompt_workflow_runs SET workflow_status = 'complete', lease_until = NULL, last_error_code = NULL, updated_at = ?
        WHERE run_id = (SELECT run_id FROM weekly_research_tasks WHERE task_id = ?)`)
        .bind(now, taskCompleteMatch[1]).run()
      return json({ taskId: taskCompleteMatch[1], status, completedAt: now, ...completion })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  if (url.pathname === `${basePath}/runs` && method === 'GET') {
    try {
      const result = await env.CATALOGUE_DB.prepare(`
        SELECT r.run_id, r.as_of_date, r.created_at, r.updated_at, r.trigger_type, r.workflow_status, r.last_error_code,
          (SELECT json_group_array(stage_id) FROM prompt_workflow_stage_results s WHERE s.run_id = r.run_id) AS completed_stages
        FROM prompt_workflow_runs r ORDER BY r.updated_at DESC LIMIT 20
      `).all<{ run_id: string; as_of_date: string; created_at: string; updated_at: string; trigger_type: 'manual' | 'scheduled'; workflow_status: string; last_error_code: string | null; completed_stages: string }>()
      return json({ runs: (result.results ?? []).map(run => ({ ...run, completedStages: JSON.parse(run.completed_stages || '[]') as string[] })) })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  if (url.pathname === `${basePath}/review-items` && method === 'GET') {
    const result = await listPromptWorkflowReviewItems(env)
    return result.ok ? json({ items: result.items }) : json({ error: result.reason }, result.reason === 'database_unavailable' ? 503 : 500)
  }

  if (url.pathname === `${basePath}/review-items/draft-pending` && method === 'POST') {
    const payload = await readJson(request, 1_024)
    if (payload !== null && (typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length !== 0)) return json({ error: 'invalid_request' }, 400)
    const result = await draftPendingPromptWorkflowItems(env)
    return result.ok ? json(result) : json({ error: result.reason }, result.reason === 'database_unavailable' ? 503 : 500)
  }

  const reviewDecisionMatch = url.pathname.match(/^\/api\/admin\/research-workflow\/review-items\/(workflow-review-[a-f0-9-]{36})\/(accept|dismiss)$/i)
  if (reviewDecisionMatch && method === 'POST') {
    const itemId = reviewDecisionMatch[1]
    const payload = await readJson(request, 1_000)
    if (payload !== null && (typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length !== 0)) return json({ error: 'invalid_request' }, 400)
    const result = reviewDecisionMatch[2] === 'accept'
      ? await acceptPromptWorkflowReviewItem(env, { itemId, editorId: auth.principalId })
      : await dismissPromptWorkflowReviewItem(env, { itemId, editorId: auth.principalId })
    if (!result.ok) return json({ error: result.reason }, result.reason === 'database_unavailable' ? 503 : result.reason === 'acceptance_in_progress' ? 409 : 400)
    return json(result)
  }

  if (url.pathname === `${basePath}/runs` && method === 'POST') {
    const now = new Date().toISOString()
    const runId = crypto.randomUUID()
    try {
      const asOfDate = currentDateCairo()
      const knownOpportunities = await knownOpportunityContext(env.CATALOGUE_DB, asOfDate)
      await env.CATALOGUE_DB.prepare('INSERT INTO prompt_workflow_runs (run_id, as_of_date, created_at, updated_at) VALUES (?, ?, ?, ?)')
        .bind(runId, asOfDate, now, now).run()
      return json({ runId, asOfDate, createdAt: now, updatedAt: now, knownOpportunities }, 201)
    } catch { return json({ error: 'database_error' }, 500) }
  }

  if (url.pathname === `${basePath}/agent-prompt-context` && method === 'GET') {
    try {
      const asOfDate = currentDateCairo()
      const [knownOpportunities, taxonomy] = await Promise.all([knownOpportunityContext(env.CATALOGUE_DB, asOfDate), loadActiveTaxonomy(env.CATALOGUE_DB)])
      return json({ asOfDate, knownOpportunities, taxonomy })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  const runMatch = url.pathname.match(/^\/api\/admin\/research-workflow\/runs\/([a-f0-9-]{36})$/i)
  if (runMatch && method === 'GET') {
    const runId = runMatch[1]
    try {
      const [run, stages, reviewItems] = await Promise.all([
        env.CATALOGUE_DB.prepare('SELECT run_id, as_of_date, created_at, updated_at, approved_items_json, approved_items_initialized FROM prompt_workflow_runs WHERE run_id = ?').bind(runId).first<Record<string, unknown>>(),
        env.CATALOGUE_DB.prepare('SELECT stage_id, prompt_version, prompt_text, provider_id, requested_model_id, served_model_id, web_search_requested, response_text, citations_json, usage_json, completed_at FROM prompt_workflow_stage_results WHERE run_id = ? ORDER BY completed_at')
          .bind(runId).all<Record<string, unknown>>(),
        env.CATALOGUE_DB.prepare('SELECT item_id, title, source_url, status, opportunity_id FROM prompt_workflow_review_items WHERE run_id = ? ORDER BY created_at')
          .bind(runId).all<{ item_id: string; title: string; source_url: string; status: string; opportunity_id: string | null }>(),
      ])
      if (!run) return json({ error: 'run_not_found' }, 404)
      const knownOpportunities = await knownOpportunityContext(env.CATALOGUE_DB, String(run.as_of_date))
      let approvedItems: unknown = []
      try { approvedItems = JSON.parse(String(run.approved_items_json ?? '[]')) } catch { return json({ error: 'invalid_saved_approvals' }, 500) }
      return json({ run, approvedItems, approvedItemsInitialized: run.approved_items_initialized === 1, knownOpportunities,
        reviewItems: (reviewItems.results ?? []).map(item => ({ itemId: item.item_id, title: item.title, sourceUrl: item.source_url, status: item.status, opportunityId: item.opportunity_id })),
        stages: (stages.results ?? []).map(stage => ({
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
    const payload = await readJson(request, 262_144)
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
      for (const item of parsed.data.items) {
        const accepted = await env.CATALOGUE_DB.prepare(`SELECT 1 FROM prompt_workflow_review_items
          WHERE run_id = ? AND title = ? AND source_url = ? AND status = 'accepted' LIMIT 1`)
          .bind(runId, item.title, item.sourceUrl).first()
        if (!accepted) return json({ error: 'approved_item_not_accepted' }, 409)
      }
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
      env.CATALOGUE_DB.prepare("SELECT provider_id, response_text, citations_json FROM prompt_workflow_stage_results WHERE run_id = ? AND stage_id = 'enrich'").bind(runId).first<{ provider_id: string; response_text: string; citations_json: string }>(),
    ])
    if (!run) return json({ error: 'run_not_found' }, 404)
    if (!stage) return json({ error: 'enrichment_stage_required' }, 409)
    let approved: Array<{ title: string; sourceUrl: string }>
    try { approved = z.array(z.object({ title: z.string(), sourceUrl: z.string().url() }).strict()).max(20).parse(JSON.parse(run.approved_items_json)) }
    catch { return json({ error: 'invalid_saved_approvals' }, 409) }
    if (!approved.length) return json({ error: 'approved_items_required' }, 409)
    for (const item of approved) {
      const acceptedDraft = await env.CATALOGUE_DB.prepare(`SELECT 1 FROM prompt_workflow_review_items r
        JOIN opportunities o ON o.opportunity_id = r.opportunity_id
        WHERE r.run_id = ? AND r.title = ? AND r.source_url = ? AND r.status = 'accepted' AND o.editorial_state = 'draft' LIMIT 1`)
        .bind(runId, item.title, item.sourceUrl).first()
      if (!acceptedDraft) return json({ error: 'approved_draft_required' }, 409)
    }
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
    let citedUrls = new Set<string>()
    if (stage.provider_id !== 'manual') {
      try {
        const citations = validateCitations(JSON.parse(stage.citations_json))
        if (!citations) return json({ error: 'invalid_enrichment_citations' }, 422)
        citedUrls = new Set(citations.map(citation => new URL(citation.url).href))
      } catch { return json({ error: 'invalid_enrichment_citations' }, 422) }
    }
    const approvedKeys = new Set(approved.map(item => JSON.stringify([item.title, item.sourceUrl])))
    if (output.some(item => !approvedKeys.has(JSON.stringify([item.title, item.sourceUrl])))) return json({ error: 'unapproved_item_in_enrichment' }, 400)
    // The accepted lead's exact source URL is already attached to its private draft and
    // was checked when the lead entered the review queue. Groq's browser-search chat
    // response can return source references inline without a structured annotations
    // array, so allow same-page follow-up evidence while still requiring provider
    // citations for every newly introduced URL.
    for (const item of approved) citedUrls.add(item.sourceUrl)
    if (stage.provider_id !== 'manual' && output.some(item => item.updates.some(update => !citedUrls.has(update.evidenceUrl)))) return json({ error: 'enrichment_evidence_not_cited' }, 422)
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

  const editorialDraftsMatch = url.pathname.match(/^\/api\/admin\/research-workflow\/runs\/([a-f0-9-]{36})\/review-items$/i)
  if (editorialDraftsMatch && method === 'POST') {
    const runId = editorialDraftsMatch[1]
    const payload = await readJson(request, 4_500_000)
    const parsed = z.object({
      items: z.array(z.object({
        title: z.string().trim().min(4).max(240),
        organizer: z.string().trim().min(2).max(240),
        opportunityType: z.string().trim().min(2).max(100).optional(),
        summary: z.string().trim().min(30).max(1_200),
        locationMode: z.enum(['in_person', 'online', 'hybrid', 'unknown']).optional(),
        locationLabel: z.string().trim().min(1).max(160).nullable().optional(),
        openState: z.enum(['open', 'closed', 'unknown']).optional(),
        leadStatus: z.enum(['open_now', 'opening_later', 'status_unconfirmed']).optional(),
        eventDate: dateOnly.nullable().optional(),
        deadline: dateOnly.nullable().optional(),
        costSupport: z.object({
          state: z.enum(['confirmed', 'unknown', 'not_found', 'unclear', 'conflicting', 'not_applicable']),
          coverage: z.enum(['full', 'partial', 'unknown']),
          summary: z.string().trim().min(1).max(1_000),
        }).strict().optional(),
        fields: z.array(z.string().trim().min(2).max(100)).max(50).optional(),
        topics: z.array(z.string().trim().min(2).max(100)).max(36).optional(),
        formats: z.array(z.string().trim().min(2).max(100)).max(12).optional(),
        taxonomySuggestions: z.array(z.object({
          kind: z.enum(['field', 'interest', 'opportunity_type', 'participation_format']),
          label: z.string().trim().min(2).max(100), parentFieldId: z.string().trim().min(2).max(100).nullable().optional(),
          quote: z.string().trim().min(1).max(2_000),
        }).strict()).max(20).optional(),
        sourceUrl: z.string().url().max(2_048),
        excerpt: z.string().trim().min(1).max(2_000),
        evidence: z.array(z.object({
          field: z.string().trim().min(1).max(80),
          quote: z.string().trim().min(1).max(2_000),
          url: z.string().url().max(2_048),
          authorityRole: z.enum(['primary', 'discovery', 'unknown']).optional(),
        }).strict()).max(20).optional(),
        followUps: z.array(z.object({
          field: z.enum(['eventDate', 'deadline', 'eligibility', 'fee', 'funding', 'location', 'applicationStatus', 'other']),
          expectedDate: dateOnly.nullable(),
          sourceUrl: z.string().url().max(2_048),
          quote: z.string().trim().min(1).max(2_000),
        }).strict()).max(12).optional(),
        sourceAuthority: z.enum(['official', 'aggregator', 'unknown']).optional(),
        reviewReason: z.string().trim().min(1).max(1_200).optional(),
      }).strict()).min(1).max(30),
    }).strict().safeParse(payload)
    if (!parsed.success) {
      await recordReviewQueueError(env, runId, 'invalid_request')
      return json({
        error: 'invalid_request',
        issues: parsed.error.issues.slice(0, 5).map(issue => ({ path: issue.path.map(String).join('.'), code: issue.code,
          ...(issue.code === 'unrecognized_keys' ? { keys: issue.keys } : {}) })),
      }, 400)
    }
    for (const item of parsed.data.items) {
      if (item.leadStatus && item.openState !== (item.leadStatus === 'open_now' ? 'open' : 'unknown')) {
        await recordReviewQueueError(env, runId, 'invalid_lead_status')
        return json({ error: 'invalid_lead_status' }, 400)
      }
    }
    const taxonomy = await loadActiveTaxonomy(env.CATALOGUE_DB)
    const taxonomyWarnings: Array<{ title: string; suggestedFields: string[]; suggestedTopics: string[]; suggestedFormats: string[]; suggestedOpportunityType?: string; captureFailed?: boolean }> = []
    const taxonomyCaptureItems: Array<{ title: string; organizer: string; sourceUrl: string; excerpt: string; fields: string[]; topics: string[]; formats: string[]; opportunityType?: string; classificationReason?: string; taxonomySuggestions?: Array<{ kind: 'field' | 'interest' | 'opportunity_type' | 'participation_format'; label: string; parentFieldId?: string | null; quote: string }> }> = []
    const organizerWarnings: Array<{ title: string; originalOrganizer: string; savedOrganizer: string }> = []
    let organizerTooLong: string | null = null
    const normalizedItems = await Promise.all(parsed.data.items.map(async item => {
      const organizer = compactOrganizerLabel(item.organizer)
      if (!organizer) organizerTooLong ??= item.title
      if (organizer?.changed) organizerWarnings.push({ title: item.title, originalOrganizer: item.organizer, savedOrganizer: organizer.value })
      const normalizedFields: string[] = []
      const unknownFields: string[] = []
      for (const value of item.fields ?? []) {
        const field = await canonicalizeTaxonomyValue(env.CATALOGUE_DB!, taxonomy, 'field', value)
        if (field) normalizedFields.push(field)
        else unknownFields.push(value)
      }
      const selectedFields = item.fields?.length
        ? taxonomy.fields.filter(field => normalizedFields.includes(field.id))
        : taxonomy.fields
      const allowedTopics = new Set<string>(selectedFields.flatMap(field => field.interests))
      const normalizedTopics: string[] = []
      for (const topic of item.topics ?? []) {
        for (const field of selectedFields) {
          const active = await canonicalizeTaxonomyValue(env.CATALOGUE_DB!, taxonomy, 'interest', topic, field.id)
          if (active) { normalizedTopics.push(active); break }
        }
      }
      const knownInterests = new Set(selectedFields.flatMap(field => field.interests.map(value => value.toLocaleLowerCase())))
      const unknownTopics = (item.topics ?? []).filter(topic => !knownInterests.has(topic.toLocaleLowerCase()) &&
        !taxonomy.crossDisciplinaryInterests.some(value => value.toLocaleLowerCase() === topic.toLocaleLowerCase()))
      const normalizedFormats: string[] = []
      const unknownFormats: string[] = []
      for (const format of item.formats ?? []) {
        const active = await canonicalizeTaxonomyValue(env.CATALOGUE_DB!, taxonomy, 'participation_format', format)
        if (active) normalizedFormats.push(active)
        else unknownFormats.push(format)
      }
      const type = item.opportunityType ? await canonicalizeTaxonomyValue(env.CATALOGUE_DB!, taxonomy, 'opportunity_type', item.opportunityType) : undefined
      if (unknownFields.length || unknownTopics.length || unknownFormats.length || (item.opportunityType && !type) || (item.taxonomySuggestions?.length ?? 0) > 0) {
        const suggestedFields = [...new Set([...unknownFields, ...(item.taxonomySuggestions ?? []).filter(value => value.kind === 'field').map(value => value.label)])]
        const suggestedTopics = [...new Set([...unknownTopics, ...(item.taxonomySuggestions ?? []).filter(value => value.kind === 'interest').map(value => value.label)])]
        const suggestedFormats = [...new Set([...unknownFormats, ...(item.taxonomySuggestions ?? []).filter(value => value.kind === 'participation_format').map(value => value.label)])]
        taxonomyCaptureItems.push({ title: item.title, organizer: item.organizer, sourceUrl: item.sourceUrl, excerpt: item.excerpt,
          fields: unknownFields, topics: unknownTopics, formats: unknownFormats,
          taxonomySuggestions: item.taxonomySuggestions, opportunityType: item.opportunityType && !type ? item.opportunityType : undefined,
          classificationReason: item.reviewReason })
        taxonomyWarnings.push({ title: item.title, suggestedFields, suggestedTopics, suggestedFormats,
          ...((item.opportunityType && !type) || item.taxonomySuggestions?.some(value => value.kind === 'opportunity_type')
            ? { suggestedOpportunityType: item.opportunityType && !type ? item.opportunityType : item.taxonomySuggestions!.find(value => value.kind === 'opportunity_type')!.label } : {}) })
      }
      return { ...item, opportunityType: type ?? undefined, organizer: organizer?.value ?? item.organizer, fields: [...new Set(normalizedFields)], topics: [...new Set(normalizedTopics.filter(value => allowedTopics.has(value)))], formats: [...new Set(normalizedFormats)] }
    }))
    if (organizerTooLong) return json({ error: 'organizer_too_long', title: organizerTooLong, maxLength: 180 }, 422)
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
    if (normalizedItems.some(item => !allowedItems.has(JSON.stringify([item.title, item.sourceUrl])))) {
      await recordReviewQueueError(env, runId, 'item_not_in_saved_format_output')
      return json({ error: 'item_not_in_saved_format_output' }, 400)
    }

    for (const item of normalizedItems) {
      try {
        const cited = new URL(item.sourceUrl)
        if (cited.protocol !== 'https:' || cited.username || cited.password || (cited.port && cited.port !== '443') || !publicHostname.test(cited.hostname.toLowerCase())) return json({ error: 'invalid_source_url' }, 400)
      } catch { return json({ error: 'invalid_source_url' }, 400) }
      const quotes = savedItems.data.find(saved => saved.title === item.title && saved.sourceUrl === item.sourceUrl)
      const evidence = quotes && Array.isArray(quotes.evidence) ? quotes.evidence : []
      const hasExactPageQuote = evidence.some(entry => typeof entry === 'object' && entry !== null &&
        ((entry as Record<string, unknown>).url ?? (entry as Record<string, unknown>).URL) === item.sourceUrl &&
        (!(entry as Record<string, unknown>).url || !(entry as Record<string, unknown>).URL || (entry as Record<string, unknown>).url === (entry as Record<string, unknown>).URL) &&
        typeof (entry as Record<string, unknown>).quote === 'string' &&
        ((entry as Record<string, unknown>).quote as string).trim() === item.excerpt)
      if (!hasExactPageQuote) {
        await recordReviewQueueError(env, runId, 'source_evidence_required')
        return json({ error: 'source_evidence_required' }, 400)
      }
    }
    for (const candidate of taxonomyCaptureItems) {
      const saved = savedItems.data.find(item => item.title === candidate.title && item.sourceUrl === candidate.sourceUrl)
      const evidence = saved && Array.isArray(saved.evidence) ? saved.evidence : []
      const validQuotes = new Set(evidence.flatMap(entry => {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return []
        const record = entry as Record<string, unknown>
        return (record.url ?? record.URL) === candidate.sourceUrl && typeof record.quote === 'string' ? [record.quote] : []
      }))
      const taxonomySuggestions = (candidate.taxonomySuggestions ?? []).filter(item => validQuotes.has(item.quote))
      const captured = await captureTaxonomySuggestions(env.CATALOGUE_DB!, { sourceWorkflow: 'discovery_format', items: [{ ...candidate, taxonomySuggestions }] })
      if (captured.failed) {
        const warning = taxonomyWarnings.find(item => item.title === candidate.title)
        if (warning) warning.captureFailed = true
      }
    }
    const drafted = await draftPromptWorkflowItems(env, { runId, items: normalizedItems })
    await recordReviewQueueError(env, runId, drafted.ok ? drafted.failed.length ? 'draft_creation_incomplete' : null : drafted.reason)
    return drafted.ok ? json({ ...drafted, taxonomyWarnings, organizerWarnings }) : json({ error: drafted.reason }, drafted.reason === 'database_unavailable' ? 503 : drafted.reason === 'review_item_storage_rejected' ? 422 : 500)


  }

  const stageMatch = url.pathname.match(/^\/api\/admin\/research-workflow\/runs\/([a-f0-9-]{36})\/stages\/([a-z]+)$/i)
  if (stageMatch && method === 'POST') {
    const runId = stageMatch[1]
    const stageId = stageMatch[2] as StageId
    if (!stageOrder.includes(stageId)) return json({ error: 'invalid_stage' }, 400)
    const payload = await readJson(request, 4_500_000)
    const parsed = z.object({
      prompt: z.string().trim().min(1).max(1_000_000),
      provider: z.enum(['groq', 'openrouter', 'gemini', 'cloudflare_workers_ai', 'manual']),
      requestedModel: z.string().trim().min(1).max(160),
      servedModel: z.string().trim().max(160).nullable(),
      webSearchRequested: z.boolean(),
      response: z.string().trim().min(1).max(1_000_000),
      citations: z.unknown(),
      usage: z.object({ promptTokens: z.number().int().nonnegative().nullable(), completionTokens: z.number().int().nonnegative().nullable(), totalTokens: z.number().int().nonnegative().nullable(), costUsd: z.number().nonnegative().nullable() }).strict().nullable(),
    }).strict().safeParse(payload)
    if (!parsed.success) return json({ error: 'invalid_request' }, 400)
    const data = parsed.data
    const citations = validateCitations(data.citations)
    if (!citations) return json({ error: 'invalid_citations' }, 400)
    const expectedModel = data.provider === 'groq' ? 'openai/gpt-oss-120b'
      : data.provider === 'openrouter' ? 'openrouter/free'
        : data.provider === 'gemini' ? env.GEMINI_URL_CONTEXT_MODEL?.trim() || 'gemini-3.5-flash-lite'
          : data.provider === 'cloudflare_workers_ai' ? '@cf/qwen/qwen3.8-27b' : 'manual'
    if (data.requestedModel !== expectedModel) return json({ error: 'invalid_provider_model' }, 400)
    if (data.provider === 'manual') {
      if (data.webSearchRequested || citations.length) return json({ error: 'invalid_manual_result' }, 400)
    } else {
      if (['discover', 'qualify', 'enrich'].includes(stageId) !== data.webSearchRequested) return json({ error: 'invalid_search_capability' }, 400)
    }
    const stageIndex = stageOrder.indexOf(stageId)
    const now = new Date().toISOString()
    const db = env.CATALOGUE_DB
    try {
      const run = await db.prepare('SELECT run_id, as_of_date FROM prompt_workflow_runs WHERE run_id = ?').bind(runId).first<{ run_id: string; as_of_date: string }>()
      if (!run) return json({ error: 'run_not_found' }, 404)
      const externalFullWorkflowImport = stageId === 'format' && data.provider === 'manual' && isFullWorkflowImportPrompt(data.prompt)
      if (stageIndex > 0) {
        const previous = stageOrder[stageIndex - 1]
        const hasPrevious = await db.prepare('SELECT 1 AS found FROM prompt_workflow_stage_results WHERE run_id = ? AND stage_id = ?')
          .bind(runId, previous).first()
        if (!hasPrevious && !externalFullWorkflowImport) return json({ error: 'previous_stage_required' }, 409)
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
        db.prepare(`UPDATE prompt_workflow_runs SET updated_at = ?, last_error_code = NULL, approved_items_json = CASE WHEN ? < 4 THEN '[]' ELSE approved_items_json END,
          approved_items_initialized = CASE WHEN ? < 4 THEN 0 ELSE approved_items_initialized END WHERE run_id = ?`)
          .bind(now, stageIndex, stageIndex, runId),
      ])
      return json({ runId, stageId, completedAt: now })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  return json({ error: 'not_found' }, 404)
}
