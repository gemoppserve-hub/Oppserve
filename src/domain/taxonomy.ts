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

export const displayOpportunityKinds = ['Conference', 'Journal', 'Grant', 'Workshop'] as const

export const alertCategories = [
  ...fields.map(field => field.id),
  'new_opportunities',
  'upcoming_deadlines',
  'funding_support',
] as const
export type AlertCategory = string

export type Preferences = { fields: FieldId[]; interests: string[]; types: string[]; alertCategories: AlertCategory[]; completed: boolean }
export const defaultPreferences: Preferences = { fields: [], interests: [], types: [...displayOpportunityKinds], alertCategories: [], completed: false }
