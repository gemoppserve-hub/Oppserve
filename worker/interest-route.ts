import type { CatalogueApiEnv } from './catalogue-api.js'

const jsonHeaders = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' }
const opportunityIdPattern = /^opp-[a-f0-9]{32}$/
const tokenPattern = /^[A-Za-z0-9_-]{43}$/
const DEFAULT_DAILY_MARK_BUDGET = 1_000
const MAX_DAILY_MARK_BUDGET = 10_000

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...jsonHeaders, ...headers } })
}

function readDailyMarkBudget(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_DAILY_MARK_BUDGET
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 10 && parsed <= MAX_DAILY_MARK_BUDGET
    ? parsed
    : DEFAULT_DAILY_MARK_BUDGET
}

async function readBody(request: Request): Promise<{ opportunityId: string; deviceToken: string; saved: boolean } | null> {
  const length = Number(request.headers.get('content-length'))
  if (Number.isFinite(length) && length > 512) return null
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return null
  try {
    const value: unknown = await request.json()
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const record = value as Record<string, unknown>
    if (Object.keys(record).length !== 3 || typeof record.opportunityId !== 'string' || !opportunityIdPattern.test(record.opportunityId) ||
      typeof record.deviceToken !== 'string' || !tokenPattern.test(record.deviceToken) || typeof record.saved !== 'boolean') return null
    return { opportunityId: record.opportunityId, deviceToken: record.deviceToken, saved: record.saved }
  } catch { return null }
}

/** Anonymous, opt-in shared save counts. Only a per-opportunity digest is persisted. */
export async function handleInterestRequest(request: Request, env: CatalogueApiEnv & { SHARED_INTEREST_DAILY_MARK_BUDGET?: string }): Promise<Response> {
  if (request.method !== 'PUT' && request.method !== 'DELETE') return json({ error: 'method_not_allowed' }, 405)
  if (request.headers.get('origin') !== new URL(request.url).origin) return json({ error: 'invalid_request' }, 400)
  if (!env.CATALOGUE_DB) return json({ error: 'service_unavailable' }, 503)
  const body = await readBody(request)
  if (!body || (request.method === 'DELETE' && body.saved)) return json({ error: 'invalid_request' }, 400)

  try {
    const digestInput = new TextEncoder().encode(`${body.opportunityId}\u0000${body.deviceToken}`)
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', digestInput))]
      .map(byte => byte.toString(16).padStart(2, '0')).join('')
    const published = await env.CATALOGUE_DB.prepare(`
      SELECT 1 FROM opportunities WHERE opportunity_id = ? AND editorial_state = 'published' AND record_mode = 'verified' LIMIT 1
    `).bind(body.opportunityId).first()
    if (!published) return json({ error: 'opportunity_not_available' }, 404)

    if (body.saved) {
      const now = new Date()
      const utcDay = now.toISOString().slice(0, 10)
      const dailyBudget = readDailyMarkBudget(env.SHARED_INTEREST_DAILY_MARK_BUDGET)
      const timestamp = now.toISOString()
      const results = await env.CATALOGUE_DB.batch([
        env.CATALOGUE_DB.prepare(`
          INSERT INTO opportunity_interest_budget (singleton, utc_day, daily_budget_marks, used_marks, updated_at)
          VALUES (1, ?, ?, 0, ?)
          ON CONFLICT(singleton) DO UPDATE SET
            utc_day = excluded.utc_day,
            daily_budget_marks = CASE
              WHEN opportunity_interest_budget.utc_day = excluded.utc_day
                THEN MIN(opportunity_interest_budget.daily_budget_marks, excluded.daily_budget_marks)
              ELSE excluded.daily_budget_marks
            END,
            used_marks = CASE
              WHEN opportunity_interest_budget.utc_day = excluded.utc_day
                THEN opportunity_interest_budget.used_marks
              ELSE 0
            END,
            updated_at = excluded.updated_at
          WHERE opportunity_interest_budget.utc_day != excluded.utc_day
            OR opportunity_interest_budget.daily_budget_marks > excluded.daily_budget_marks
        `).bind(utcDay, dailyBudget, timestamp),
        env.CATALOGUE_DB.prepare(`
          INSERT INTO opportunity_interest_marks (opportunity_id, browser_digest) VALUES (?, ?)
          ON CONFLICT(opportunity_id, browser_digest) DO NOTHING
        `).bind(body.opportunityId, digest),
      ])
      if (results[1].meta.changes < 1) {
        const existingMark = await env.CATALOGUE_DB.prepare(`
          SELECT 1 FROM opportunity_interest_marks WHERE opportunity_id = ? AND browser_digest = ? LIMIT 1
        `).bind(body.opportunityId, digest).first()
        if (!existingMark) {
          const retryAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
          const retrySeconds = Math.max(1, Math.ceil((retryAt.getTime() - now.getTime()) / 1000))
          return json({ error: 'daily_budget_protection', retryAt: retryAt.toISOString() }, 429, { 'Retry-After': String(retrySeconds) })
        }
      }
    } else {
      await env.CATALOGUE_DB.prepare(`DELETE FROM opportunity_interest_marks WHERE opportunity_id = ? AND browser_digest = ?`)
        .bind(body.opportunityId, digest).run()
    }
    const count = await env.CATALOGUE_DB.prepare(`SELECT COUNT(*) AS count FROM opportunity_interest_marks WHERE opportunity_id = ?`)
      .bind(body.opportunityId).first<{ count: number }>()
    return json({ opportunityId: body.opportunityId, interestCount: count?.count ?? 0 })
  } catch { return json({ error: 'service_unavailable' }, 503) }
}
