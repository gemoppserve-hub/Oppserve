import { z } from 'zod'

const positiveUnitsSchema = z.number().int().positive().max(1_000_000_000)
const nonNegativeUnitsSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)

export const inferenceBudgetConfigSchema = z.object({
  /** App-owned ceiling, deliberately lower than the provider's remaining hard allowance. */
  dailyBudgetUnits: positiveUnitsSchema,
  providerHardLimitUnits: positiveUnitsSchema,
}).strict().refine(config => config.dailyBudgetUnits < config.providerHardLimitUnits, {
  message: 'The application budget must leave a reserve below the provider hard limit',
  path: ['dailyBudgetUnits'],
})

export type ResourceMode = 'normal' | 'notice' | 'protect' | 'cooldown' | 'core_only'

export interface InferenceBudgetDecision {
  observedUnits: number
  forecastUnits: number
  budgetUnits: number
  observedMode: ResourceMode
  forecastMode: ResourceMode
  effectiveMode: ResourceMode
  canExtract: boolean
  canRunLowPriorityScans: boolean
  reason: 'allowed' | 'administrator_paused' | 'budget_cooldown' | 'forecast_cooldown'
  deferredCandidatesMustBeRetained: true
}

/**
 * Pure policy decision for the extraction worker. Call with an aggregate usage
 * snapshot and a forecast for the current UTC budget window. No reader data is used.
 */
export function evaluateInferenceBudget(input: {
  config: unknown
  observedUnits: unknown
  forecastUnits?: unknown
  administratorEnabled?: boolean
}): InferenceBudgetDecision {
  const config = inferenceBudgetConfigSchema.parse(input.config)
  const observedUnits = nonNegativeUnitsSchema.parse(input.observedUnits)
  const forecastUnits = nonNegativeUnitsSchema.parse(input.forecastUnits ?? observedUnits)
  const observedMode = modeAt(observedUnits, config.dailyBudgetUnits)
  const forecastMode = modeAt(forecastUnits, config.dailyBudgetUnits)
  const effectiveMode = moreRestrictive(observedMode, forecastMode)
  const administratorEnabled = input.administratorEnabled ?? true
  const canExtract = administratorEnabled && effectiveMode !== 'cooldown' && effectiveMode !== 'core_only'

  return {
    observedUnits,
    forecastUnits,
    budgetUnits: config.dailyBudgetUnits,
    observedMode,
    forecastMode,
    effectiveMode,
    canExtract,
    canRunLowPriorityScans: effectiveMode === 'normal' || effectiveMode === 'notice',
    reason: !administratorEnabled
      ? 'administrator_paused'
      : canExtract
        ? 'allowed'
        : forecastMode === 'cooldown' || forecastMode === 'core_only'
          ? 'forecast_cooldown'
          : 'budget_cooldown',
    deferredCandidatesMustBeRetained: true,
  }
}

function modeAt(units: number, budgetUnits: number): ResourceMode {
  const percent = units / budgetUnits * 100
  if (percent >= 95) return 'core_only'
  if (percent >= 85) return 'cooldown'
  if (percent >= 70) return 'protect'
  if (percent >= 50) return 'notice'
  return 'normal'
}

const modeRank: Record<ResourceMode, number> = {
  normal: 0,
  notice: 1,
  protect: 2,
  cooldown: 3,
  core_only: 4,
}

function moreRestrictive(first: ResourceMode, second: ResourceMode): ResourceMode {
  return modeRank[first] >= modeRank[second] ? first : second
}
