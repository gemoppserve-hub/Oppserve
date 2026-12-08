import type { EvidenceRecord } from './opportunity'

const fieldLabels: Record<EvidenceRecord['fieldPath'], string> = {
  title: 'Title',
  organizer: 'Organizer',
  eventDate: 'Event date',
  deadline: 'Submission deadline',
  eligibility: 'Eligibility',
  fee: 'Participation costs',
  funding: 'Funding and support',
  format: 'Participation format',
  location: 'Location',
  other: 'Other detail',
}

const pageTypeLabels: Record<EvidenceRecord['authorityRole'], string> = {
  primary: 'Official page',
  discovery: 'Listing or secondary source',
  unknown: 'Source type not confirmed',
}

export function evidenceFieldLabel(fieldPath: string): string {
  return fieldLabels[fieldPath as EvidenceRecord['fieldPath']] ?? 'Other detail'
}

export function evidencePageTypeLabel(role: EvidenceRecord['authorityRole']): string {
  return pageTypeLabels[role]
}
