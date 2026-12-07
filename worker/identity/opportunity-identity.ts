export type OpportunityIdentity = {
  title: string
  organizer: string
  sourceUrl: string
  opportunityType?: string | null
  deadline?: string | null
  eventDate?: string | null
}

const normalize = (value: string) => value.toLowerCase()
  .replace(/&/g, ' and ')
  .replace(/\b(call for papers|call for abstracts|abstract submissions?|application|opportunity)\b/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim()
  .replace(/\s+/g, ' ')

/** Conservative identity match: a strong shared title core plus corroborating source, organizer, or dates. */
export function likelySameOpportunity(left: OpportunityIdentity, right: OpportunityIdentity) {
  const leftTitle = normalize(left.title)
  const rightTitle = normalize(right.title)
  if (!leftTitle || !rightTitle) return false

  const years = (title: string): string[] => title.match(/\b20\d{2}\b/g) ?? []
  const leftYears = years(left.title)
  const rightYears = years(right.title)
  if (leftYears.length && rightYears.length && leftYears.some(year => !rightYears.includes(year))) return false

  const leftTokens = leftTitle.split(' ').filter(token => token.length > 1)
  const rightTokens = rightTitle.split(' ').filter(token => token.length > 1)
  const sharedTokens = new Set(leftTokens.filter(token => rightTokens.includes(token)))
  const titleMatch = leftTitle === rightTitle || (Math.min(leftTokens.length, rightTokens.length) >= 3 &&
    sharedTokens.size / Math.min(leftTokens.length, rightTokens.length) >= 0.8)
  if (!titleMatch) return false
  const dateConflict = Boolean((left.deadline && right.deadline && left.deadline !== right.deadline) ||
    (left.eventDate && right.eventDate && left.eventDate !== right.eventDate))
  if (dateConflict) return false
  const sameDate = Boolean((left.deadline && right.deadline && left.deadline === right.deadline) ||
    (left.eventDate && right.eventDate && left.eventDate === right.eventDate))
  const sameOrganizer = Boolean(normalize(left.organizer) && normalize(left.organizer) === normalize(right.organizer))
  const sourceParts = (value: string) => {
    try {
      const url = new URL(value)
      return { host: url.hostname.toLowerCase().replace(/^www\./, ''), page: `${url.hostname.toLowerCase().replace(/^www\./, '')}${url.pathname.replace(/\/$/, '')}` }
    } catch { return { host: '', page: '' } }
  }
  const leftSource = sourceParts(left.sourceUrl)
  const rightSource = sourceParts(right.sourceUrl)
  const sameHost = Boolean(leftSource.host && leftSource.host === rightSource.host)
  const samePage = Boolean(leftSource.page && leftSource.page === rightSource.page)
  return sameOrganizer || samePage || (sameHost && sameDate) || (sameDate && sameOrganizer)
}
