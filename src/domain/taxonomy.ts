export const fields = [
  { id: 'archaeology', label: 'Archaeology & Egyptology', icon: '⌁', interests: ['Archaeological fieldwork', 'Ancient Egypt', 'Material culture', 'Archaeological science'] },
  { id: 'conservation', label: 'Conservation & heritage science', icon: '◌', interests: ['Preventive conservation', 'Conservation science', 'Materials analysis', 'Climate & collections'] },
  { id: 'collections', label: 'Collections & curatorial practice', icon: '▧', interests: ['Collections research', 'Exhibitions', 'Documentation', 'Loans & provenance'] },
  { id: 'museum', label: 'Museum studies & cultural heritage', icon: '⌂', interests: ['Museum practice', 'Heritage interpretation', 'Cultural policy', 'Community heritage'] },
  { id: 'history', label: 'History, anthropology & material culture', icon: '◫', interests: ['Social history', 'Anthropology', 'Material culture', 'Heritage & identity'] },
  { id: 'architecture', label: 'Architecture & built heritage', icon: '⌗', interests: ['Historic buildings', 'Site management', 'Architectural history', 'Landscape heritage'] },
  { id: 'digital', label: 'Digital heritage & documentation', icon: '◈', interests: ['Digital collections', 'Imaging & 3D', 'Data & archives', 'Digital storytelling'] },
  { id: 'learning', label: 'Education & public engagement', icon: '✳', interests: ['Museum learning', 'Public programmes', 'Audience research', 'Accessible interpretation'] },
  { id: 'publishing', label: 'Research, archives & publishing', icon: '▤', interests: ['Academic publishing', 'Research methods', 'Archives', 'Open scholarship'] },
] as const

export const crossDisciplinaryInterests = [
  'Conservation science',
  'Collections research',
  'Exhibitions',
  'Digital collections',
  'Academic publishing',
  'Research methods',
  'Open scholarship',
  'Funding & fellowships',
] as const

// Runtime additions are administrator-approved D1 registry entries. The
// canonical built-ins below remain the fallback and seed vocabulary.
export type FieldId = string
export type Field = { id: FieldId; label: string; icon: string; interests: readonly string[] }

export const opportunityTypes = ['conference', 'journal_call', 'call_for_papers', 'fellowship', 'grant', 'workshop', 'training', 'poster_session', 'other'] as const
export type OpportunityType = string

export const participationFormats = ['paper', 'poster', 'panel', 'article', 'review', 'fellowship_application', 'grant_application', 'workshop', 'short_talk', 'training', 'other'] as const
export type ParticipationFormat = string

export const displayOpportunityKinds = ['Conference', 'Journal', 'Grant', 'Workshop', 'Calls', 'Other'] as const
export type DisplayOpportunityKind = typeof displayOpportunityKinds[number]

/**
 * Opportunity type describes what is being offered. Participation format
 * describes how someone takes part; never use format to derive this group.
 */
const builtInOpportunityBrowseGroups: Record<(typeof opportunityTypes)[number], DisplayOpportunityKind> = {
  conference: 'Conference',
  journal_call: 'Journal',
  call_for_papers: 'Calls',
  fellowship: 'Grant',
  grant: 'Grant',
  workshop: 'Workshop',
  training: 'Workshop',
  poster_session: 'Conference',
  other: 'Other',
}

export function opportunityBrowseGroup(type: string): DisplayOpportunityKind {
  return Object.hasOwn(builtInOpportunityBrowseGroups, type)
    ? builtInOpportunityBrowseGroups[type as keyof typeof builtInOpportunityBrowseGroups]
    : 'Other'
}

export function isOpportunityTypeBrowseMapped(type: string): boolean {
  return Object.hasOwn(builtInOpportunityBrowseGroups, type)
}

export function opportunityTypesForBrowseGroup(group: DisplayOpportunityKind, activeTypes: readonly string[] = opportunityTypes): string[] {
  return activeTypes.filter(type => opportunityBrowseGroup(type) === group)
}

export const opportunityTypeClassificationGuidance = `Classify opportunityType by the kind of opportunity, not the submission route. Use conference for an event such as a conference, congress, or symposium even when it invites papers or posters. Use journal_call only for a call to publish in a journal or special issue. Use call_for_papers for a genuinely generic call when the source does not establish whether it is an event or journal. Use formats separately for paper, poster, article, review, and other participation routes. Do not infer type from format or title keywords alone; use the source-supported destination.`

export const alertCategories = [
  ...fields.map(field => field.id),
  'new_opportunities',
  'upcoming_deadlines',
  'funding_support',
] as const
export type AlertCategory = string

export type Preferences = { fields: FieldId[]; interests: string[]; types: string[]; alertCategories: AlertCategory[]; completed: boolean }
export const defaultPreferences: Preferences = { fields: [], interests: [], types: [...displayOpportunityKinds], alertCategories: [], completed: false }
