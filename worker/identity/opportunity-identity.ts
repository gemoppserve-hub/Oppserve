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
  // E-RIHS is the official acronym; ERIC is its legal form, not a distinct organizer.
  .replace(/\beric\b/g, ' ')
  .replace(/\b(call for papers|call for abstracts|abstract submissions?|application|opportunity)\b/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim()
  .replace(/\s+/g, ' ')

function normalizedTokens(value: string): string[] {
  return normalize(value).split(' ').filter(token => token.length > 1)
}

function exactTitleTokenSet(left: string[], right: string[]): boolean {
  const leftSet = [...new Set(left)].sort()
  const rightSet = [...new Set(right)].sort()
  return leftSet.length > 0 && leftSet.length === rightSet.length && leftSet.every((token, index) => token === rightSet[index])
}

/** Match the same opportunity round by title plus organizer or announcement page.
 * Deadline and event dates are mutable facts, so a changed date must reach the
 * evidence verifier instead of turning an extension into a new opportunity.
 */
export function likelySameOpportunity(left: OpportunityIdentity, right: OpportunityIdentity) {
  const leftTitle = normalize(left.title)
  const rightTitle = normalize(right.title)
  if (!leftTitle || !rightTitle) return false

  const years = (title: string): string[] => title.match(/\b20\d{2}\b/g) ?? []
  const leftYears = years(left.title)
  const rightYears = years(right.title)
  if (leftYears.length && rightYears.length && leftYears.some(year => !rightYears.includes(year))) return false

  const leftTokens = normalizedTokens(left.title)
  const rightTokens = normalizedTokens(right.title)
  const sharedTokens = new Set(leftTokens.filter(token => rightTokens.includes(token)))
  const exactTokenSet = exactTitleTokenSet(leftTokens, rightTokens)
  // Use a symmetric overlap ratio: a short, generic title contained in a longer
  // title is not enough to identify the same opportunity.
  const titleSimilarity = sharedTokens.size / Math.max(leftTokens.length, rightTokens.length)
  const strongTitleMatch = leftTitle === rightTitle || exactTokenSet ||
    (Math.min(leftTokens.length, rightTokens.length) >= 4 && titleSimilarity >= 0.9)
  // A shared source host and the same exact date provide a stronger secondary
  // signal, allowing a concise title to match its more descriptive variant.
  const sourceDateTitleMatch = Math.min(leftTokens.length, rightTokens.length) >= 5 &&
    sharedTokens.size / Math.min(leftTokens.length, rightTokens.length) >= 0.8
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
  if ((samePage && (strongTitleMatch || sourceDateTitleMatch)) || (sameOrganizer && strongTitleMatch) ||
    (sameHost && sameDate && sourceDateTitleMatch)) return true

  // Source pages and organizer labels often differ across co-funders. When the
  // title contains exactly the same identifying terms and edition, an equal
  // deadline/event date plus matching opportunity type is strong evidence of
  // the same round. Requiring all three prevents a shared generic deadline or
  // event from merging different opportunities.
  const sameType = Boolean(left.opportunityType && right.opportunityType && left.opportunityType === right.opportunityType)
  const sameEdition = leftYears.some(year => rightYears.includes(year))
  const crossSourceStrongTitle = Math.min(leftTokens.length, rightTokens.length) >= 5 &&
    titleSimilarity >= 0.8 && sharedTokens.size / Math.min(leftTokens.length, rightTokens.length) >= 0.9
  return sameType && (exactTokenSet && sameDate || sameOrganizer && sameEdition && crossSourceStrongTitle)
}
