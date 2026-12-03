import { z } from 'zod'

const scanCountSchema = z.number().int().positive().max(10_000)
const observedCountSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)

export const sourceScanBudgetConfigSchema = z.object({
  /** App-owned daily ceiling, separate from Cloudflare's account-wide request limit. */
  dailyBudgetScans: scanCountSchema,
}).strict()

export type ScanResourceMode = 'normal' | 'notice' | 'protect' | 'cooldown' | 'core_only'

export interface SourceScanBudgetDecision {
  usedScans: number
  reservedScans: number
  budgetScans: number
  mode: ScanResourceMode
  canRunLowPriorityScans: boolean
  /** Source collection is optional work; at 70% the scheduler pauses it. */
  deferredCandidatesMustBeRetained: true
}

export function evaluateSourceScanBudget(input: {
  config: unknown
  usedScans: unknown
  reservedScans: unknown
}): SourceScanBudgetDecision {
  const config = sourceScanBudgetConfigSchema.parse(input.config)
  const usedScans = observedCountSchema.parse(input.usedScans)
  const reservedScans = observedCountSchema.parse(input.reservedScans)
  const total = usedScans + reservedScans
  const percent = total / config.dailyBudgetScans * 100
  const mode: ScanResourceMode = percent >= 95 ? 'core_only'
    : percent >= 85 ? 'cooldown'
      : percent >= 70 ? 'protect'
        : percent >= 50 ? 'notice' : 'normal'

  return {
    usedScans,
    reservedScans,
    budgetScans: config.dailyBudgetScans,
    mode,
    canRunLowPriorityScans: mode === 'normal' || mode === 'notice',
    deferredCandidatesMustBeRetained: true,
  }
}

export interface SourceScanBudgetStoreEnv {
  CATALOGUE_DB?: D1Database
}

export type SourceScanReservationResult =
  | { ok: true; reservationId: string; decision: SourceScanBudgetDecision }
  | { ok: false; reason: 'database_unavailable' | 'budget_protect' | 'database_error'; decision?: SourceScanBudgetDecision }

const RESERVATION_STALE_AFTER_MS = 15 * 60_000

/**
 * Reserve one global source-scan slot before fetching. The SQL trigger enforces
 * the 70% low-priority-work stop atomically across concurrent scheduled runs.
 */
export async function reserveSourceScan(
  env: SourceScanBudgetStoreEnv,
  input: { config: unknown; now?: Date },
): Promise<SourceScanReservationResult> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  const config = sourceScanBudgetConfigSchema.parse(input.config)
  const now = input.now ?? new Date()
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid source scan budget window time')
  const windowStart = now.toISOString().slice(0, 10)
  const nowIso = now.toISOString()
  const staleBefore = new Date(now.getTime() - RESERVATION_STALE_AFTER_MS).toISOString()
  const reservationId = crypto.randomUUID()

  try {
    const db = env.CATALOGUE_DB
    const results = await db.batch([
      db.prepare(`
        UPDATE source_scan_budget_reservations
        SET state = 'released', completed_at = ?
        WHERE state = 'reserved' AND created_at <= ?
      `).bind(nowIso, staleBefore),
      db.prepare(`
        DELETE FROM source_scan_budget_reservations
        WHERE state != 'reserved' AND window_start < ?
      `).bind(windowStart),
      db.prepare(`
        INSERT OR IGNORE INTO source_scan_budget_windows (
          window_start, daily_budget_scans, used_scans, reserved_scans, updated_at
        ) VALUES (?, ?, 0, 0, ?)
      `).bind(windowStart, config.dailyBudgetScans, nowIso),
      db.prepare(`
        UPDATE source_scan_budget_windows
        SET daily_budget_scans = MIN(daily_budget_scans, ?), updated_at = ?
        WHERE window_start = ?
      `).bind(config.dailyBudgetScans, nowIso, windowStart),
      db.prepare(`
        INSERT INTO source_scan_budget_reservations (
          reservation_id, window_start, state, created_at
        ) VALUES (?, ?, 'reserved', ?)
      `).bind(reservationId, windowStart, nowIso),
    ])

    // D1 includes the AFTER INSERT counter update in meta.changes; zero means the budget trigger ignored it.
    if (results[4].meta.changes < 1) {
      const decision = await getSourceScanBudgetDecision(env, { config, now })
      return decision
        ? { ok: false, reason: 'budget_protect', decision }
        : { ok: false, reason: 'database_error' }
    }
    const decision = await getSourceScanBudgetDecision(env, { config, now })
    if (!decision) {
      await releaseSourceScan(env, reservationId, now)
      return { ok: false, reason: 'database_error' }
    }
    return { ok: true, reservationId, decision }
  } catch {
    return { ok: false, reason: 'database_error' }
  }
}

export async function getSourceScanBudgetDecision(
  env: SourceScanBudgetStoreEnv,
  input: { config: unknown; now?: Date },
): Promise<SourceScanBudgetDecision | null> {
  if (!env.CATALOGUE_DB) return null
  const config = sourceScanBudgetConfigSchema.parse(input.config)
  const now = input.now ?? new Date()
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid source scan budget window time')
  const windowStart = now.toISOString().slice(0, 10)
  try {
    const row = await env.CATALOGUE_DB.prepare(`
      SELECT daily_budget_scans, used_scans, reserved_scans
      FROM source_scan_budget_windows
      WHERE window_start = ?
      LIMIT 1
    `).bind(windowStart).first<{
      daily_budget_scans: number
      used_scans: number
      reserved_scans: number
    }>()
    return evaluateSourceScanBudget({
      config: { dailyBudgetScans: Math.min(config.dailyBudgetScans, row?.daily_budget_scans ?? config.dailyBudgetScans) },
      usedScans: row?.used_scans ?? 0,
      reservedScans: row?.reserved_scans ?? 0,
    })
  } catch {
    return null
  }
}

/** A finished or failed scan consumes its reserved slot; uncertain work is not refunded. */
export async function settleSourceScan(
  env: SourceScanBudgetStoreEnv,
  reservationId: string,
  now = new Date(),
): Promise<boolean> {
  if (!env.CATALOGUE_DB || !isUuid(reservationId) || !Number.isFinite(now.getTime())) return false
  try {
    const result = await env.CATALOGUE_DB.prepare(`
      UPDATE source_scan_budget_reservations
      SET state = 'settled', completed_at = ?
      WHERE reservation_id = ? AND state = 'reserved'
    `).bind(now.toISOString(), reservationId).run()
    // D1 includes the AFTER UPDATE budget-counter change in meta.changes.
    return result.meta.changes > 0
  } catch {
    return false
  }
}

/** Release only if the collector confirms no source fetch began. */
export async function releaseSourceScan(
  env: SourceScanBudgetStoreEnv,
  reservationId: string,
  now = new Date(),
): Promise<boolean> {
  if (!env.CATALOGUE_DB || !isUuid(reservationId) || !Number.isFinite(now.getTime())) return false
  try {
    const result = await env.CATALOGUE_DB.prepare(`
      UPDATE source_scan_budget_reservations
      SET state = 'released', completed_at = ?
      WHERE reservation_id = ? AND state = 'reserved'
    `).bind(now.toISOString(), reservationId).run()
    // D1 includes the AFTER UPDATE budget-counter change in meta.changes.
    return result.meta.changes > 0
  } catch {
    return false
  }
}

function isUuid(value: string): boolean {
  return /^[0-9a-f-]{36}$/i.test(value)
}
