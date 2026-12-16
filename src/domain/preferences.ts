import { z } from 'zod'
import { defaultPreferences, displayOpportunityKinds, type AlertCategory, type FieldId, type Preferences } from './taxonomy'

const fieldIdSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const alertCategorySchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const preferencesSchema = z.object({
  fields: z.array(fieldIdSchema).max(50),
  interests: z.array(z.string().trim().min(1).max(100)).max(40),
  types: z.array(z.enum(displayOpportunityKinds)).max(displayOpportunityKinds.length),
  alertCategories: z.array(alertCategorySchema).max(50).default([]),
  completed: z.boolean(),
}).strict()
const savedIdsSchema = z.array(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)).max(2_000)

export function readLocalPreferences(serialized: string | null): Preferences {
  if (!serialized) return defaultPreferences
  try {
    const result = preferencesSchema.safeParse(JSON.parse(serialized))
    if (!result.success) return defaultPreferences
    return {
      fields: result.data.fields as FieldId[],
      interests: [...new Set(result.data.interests)],
      types: [...new Set(result.data.types)],
      alertCategories: [...new Set(result.data.alertCategories)] as AlertCategory[],
      completed: result.data.completed,
    }
  } catch { return defaultPreferences }
}

export function readLocalSavedIds(serialized: string | null): string[] {
  if (!serialized) return []
  try {
    const result = savedIdsSchema.safeParse(JSON.parse(serialized))
    return result.success ? [...new Set(result.data)] : []
  } catch { return [] }
}
