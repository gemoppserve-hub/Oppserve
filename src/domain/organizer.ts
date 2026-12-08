export const organizerLabelMaxLength = 180

/** Keep all named organizers while removing redundant wording that exceeds the stored label limit. */
export function compactOrganizerLabel(value: string): { value: string; changed: boolean } | null {
  const original = value.trim()
  if (original.length <= organizerLabelMaxLength) return { value: original, changed: original !== value }

  const compacted = original
    .replace(/\s+as\s+co-organizers?\s*$/i, '')
    .replace(/\s+and\s+/gi, ' & ')
    .trim()
  if (compacted.length > organizerLabelMaxLength) return null
  return { value: compacted, changed: compacted !== value }
}
