import {
  evaluateInferenceBudget,
  inferenceBudgetConfigSchema,
  type InferenceBudgetDecision,
} from './inference-budget.js'

const positiveUnits = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0
const nonNegativeUnits = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0
const maximumUnits = 1_000_000_000

export interface InferenceBudgetStoreEnv {
  CATALOGUE_DB?: D1Database
}

export interface InferenceBudgetSnapshot {
  windowStart: string
  reservedUnits: number
  decision: InferenceBudgetDecision
}

export type InferenceReservationResult =
  | { ok: true; reservationId: string; snapshot: InferenceBudgetSnapshot }
  | { ok: false; reason: 'database_unavailable' | 'administrator_paused' | 'budget_cooldown' | 'database_error'; snapshot?: InferenceBudgetSnapshot }

const RESERVATION_STALE_AFTER_MS = 15 * 60_000

/** Aggregate day-level usage; does not identify a source item or reader. */
export async function getInferenceBudgetSnapshot(
  env: InferenceBudgetStoreEnv,
  input: {
    config: unknown
    now?: Date
    forecastUnits?: number
    administratorEnabled?: boolean
  },
): Promise<InferenceBudgetSnapshot | null> {
  if (!env.CATALOGUE_DB) return null
  const config = inferenceBudgetConfigSchema.parse(input.config)
  const now = input.now ?? new Date()
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid budget window time')
  const windowStart = utcDay(now)

  try {
    const row = await env.CATALOGUE_DB.prepare(`
      SELECT daily_budget_units, used_units, reserved_units
      FROM resource_budget_windows
      WHERE window_start = ?
      LIMIT 1
    `).bind(windowStart).first<{
      daily_budget_units: number
      used_units: number
      reserved_units: number
    }>()
    const effectiveBudget = Math.min(config.dailyBudgetUnits, row?.daily_budget_units ?? config.dailyBudgetUnits)
    const observedUnits = Number(row?.used_units ?? 0) + Number(row?.reserved_units ?? 0)
    return {
      windowStart,
      reservedUnits: Number(row?.reserved_units ?? 0),
      decision: evaluateInferenceBudget({
        config: { ...config, dailyBudgetUnits: effectiveBudget },
        observedUnits,
        forecastUnits: input.forecastUnits,
        administratorEnabled: input.administratorEnabled,
      }),
    }
  } catch {
    return null
  }
}

/** Atomically reserves a conservative estimate before an inference request. */
export async function reserveInferenceBudget(
  env: InferenceBudgetStoreEnv,
  input: {
    config: unknown
    estimatedUnits: number
    now?: Date
    administratorEnabled: boolean
  },
): Promise<InferenceReservationResult> {
  if (!env.CATALOGUE_DB) return { ok: false, reason: 'database_unavailable' }
  const config = inferenceBudgetConfigSchema.parse(input.config)
  if (!positiveUnits(input.estimatedUnits) || input.estimatedUnits > maximumUnits) throw new Error('Invalid inference reservation estimate')
  const now = input.now ?? new Date()
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid budget window time')
  const windowStart = utcDay(now)
  const nowIso = now.toISOString()
  const staleBefore = new Date(now.getTime() - RESERVATION_STALE_AFTER_MS).toISOString()
  const reservationId = crypto.randomUUID()

  if (!input.administratorEnabled) {
    const snapshot = await getInferenceBudgetSnapshot(env, { config, now, administratorEnabled: false })
    return { ok: false, reason: 'administrator_paused', ...(snapshot ? { snapshot } : {}) }
  }

  try {
    const results = await env.CATALOGUE_DB.batch([
      env.CATALOGUE_DB.prepare(`
        UPDATE resource_budget_reservations
        SET state = 'released', completed_at = ?
        WHERE state = 'reserved' AND created_at <= ?
      `).bind(nowIso, staleBefore),
      env.CATALOGUE_DB.prepare(`
        DELETE FROM resource_budget_reservations
        WHERE state != 'reserved'
      `),
      env.CATALOGUE_DB.prepare(`
        INSERT OR IGNORE INTO resource_budget_windows (
          window_start, daily_budget_units, used_units, reserved_units, updated_at
        ) VALUES (?, ?, 0, 0, ?)
      `).bind(windowStart, config.dailyBudgetUnits, nowIso),
      env.CATALOGUE_DB.prepare(`
        UPDATE resource_budget_windows
        SET daily_budget_units = MIN(daily_budget_units, ?), updated_at = ?
        WHERE window_start = ?
      `).bind(config.dailyBudgetUnits, nowIso, windowStart),
      env.CATALOGUE_DB.prepare(`
        INSERT INTO resource_budget_reservations (
          reservation_id, window_start, reserved_units, state, created_at
        ) VALUES (?, ?, ?, 'reserved', ?)
      `).bind(reservationId, windowStart, input.estimatedUnits, nowIso),
    ])

    // D1 includes the AFTER INSERT counter update in meta.changes; zero means the budget trigger ignored it.
    if (results[4].meta.changes < 1) {
      const snapshot = await getInferenceBudgetSnapshot(env, { config, now })
      return { ok: false, reason: snapshot ? 'budget_cooldown' : 'database_error', ...(snapshot ? { snapshot } : {}) }
    }
    const snapshot = await getInferenceBudgetSnapshot(env, { config, now })
    if (!snapshot) {
      await releaseInferenceReservation(env, reservationId, now)
      return { ok: false, reason: 'database_error' }
    }
    return { ok: true, reservationId, snapshot }
  } catch {
    return { ok: false, reason: 'database_error' }
  }
}

/** Settle with provider-reported usage; actual use may exceed the estimate and will be recorded. */
export async function settleInferenceReservation(
  env: InferenceBudgetStoreEnv,
  input: { reservationId: string; actualUnits: number; now?: Date },
): Promise<boolean> {
  if (!env.CATALOGUE_DB) return false
  if (!/^[0-9a-f-]{36}$/i.test(input.reservationId) || !nonNegativeUnits(input.actualUnits) || input.actualUnits > maximumUnits) return false
  const now = input.now ?? new Date()
  if (!Number.isFinite(now.getTime())) return false
  const nowIso = now.toISOString()
  try {
    const results = await env.CATALOGUE_DB.batch([
      env.CATALOGUE_DB.prepare(`
        UPDATE resource_budget_reservations
        SET state = 'settled', actual_units = ?, completed_at = ?
        WHERE reservation_id = ? AND state = 'reserved'
      `).bind(input.actualUnits, nowIso, input.reservationId),
      env.CATALOGUE_DB.prepare(`
        DELETE FROM resource_budget_reservations
        WHERE reservation_id = ? AND state = 'settled'
      `).bind(input.reservationId),
    ])
    // D1 includes the AFTER UPDATE budget-counter change in meta.changes.
    return results[0].meta.changes > 0
  } catch {
    return false
  }
}

/** Release only when the caller knows no billable inference occurred. */
export async function releaseInferenceReservation(
  env: InferenceBudgetStoreEnv,
  reservationId: string,
  now = new Date(),
): Promise<boolean> {
  if (!env.CATALOGUE_DB || !/^[0-9a-f-]{36}$/i.test(reservationId) || !Number.isFinite(now.getTime())) return false
  const nowIso = now.toISOString()
  try {
    const results = await env.CATALOGUE_DB.batch([
      env.CATALOGUE_DB.prepare(`
        UPDATE resource_budget_reservations
        SET state = 'released', completed_at = ?
        WHERE reservation_id = ? AND state = 'reserved'
      `).bind(nowIso, reservationId),
      env.CATALOGUE_DB.prepare(`
        DELETE FROM resource_budget_reservations
        WHERE reservation_id = ? AND state = 'released'
      `).bind(reservationId),
    ])
    // D1 includes the AFTER UPDATE budget-counter change in meta.changes.
    return results[0].meta.changes > 0
  } catch {
    return false
  }
}

function utcDay(value: Date): string {
  return value.toISOString().slice(0, 10)
}
