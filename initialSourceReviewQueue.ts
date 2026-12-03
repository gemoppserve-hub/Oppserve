/**
 * Initial research leads supplied by the project owner and checked against
 * official organizer pages on 2026-12-02. These are not trusted sources or
 * collection policies. Every item remains disabled until reviewed in the
 * editorial workflow.
 */
export interface SourceReviewLead {
  id: string
  requestedLabel: string
  displayName: string
  sourceUrl: string | null
  sourceTitle: string
  checkedAt: string
  state: 'needs_editor_review' | 'needs_disambiguation'
  note: string
  possibleDuplicateOf?: string
  collectionEnabled: false
}

export const initialSourceReviewQueue: readonly SourceReviewLead[] = [
  {
    id: 'ice-xiv',
    requestedLabel: 'ICE XIV',
    displayName: '14th International Congress of Egyptologists',
    sourceUrl: 'https://ice14.sciencesconf.org/',
    sourceTitle: 'ICE 14 official congress site',
    checkedAt: '2026-12-02T00:00:00Z',
    state: 'needs_editor_review',
    note: 'Official site lists Paris, 18–23 July 2027. Its abstract submission and 1 December 2026 notification dates need a fresh status check.',
    collectionEnabled: false,
  },
  {
    id: 'cre-bonn-annual-meeting',
    requestedLabel: 'CRE Bonn Annual Meeting',
    displayName: '27th Current Research in Egyptology (CRE 2027)',
    sourceUrl: 'https://www.iak.uni-bonn.de/de/institut/abteilungen/aegyptologie/veranstaltungen/workshops/current-research-in-egyptology-2027',
    sourceTitle: 'University of Bonn · Current Research in Egyptology 2027',
    checkedAt: '2026-12-02T00:00:00Z',
    state: 'needs_editor_review',
    note: 'Official host page lists Bonn, 30 August–3 September 2027, and an abstract deadline of 31 December 2026. Eligibility is limited to students and early-career researchers within five years of their highest degree. Funding is not established by this page.',
    collectionEnabled: false,
  },
  {
    id: 'cipeg-annual-meeting',
    requestedLabel: 'CIPEG Annual Meeting',
    displayName: 'ICOM CIPEG Annual Meeting',
    sourceUrl: 'https://cipeg.mini.icom.museum/cipeg-annual-meeting-2026/',
    sourceTitle: 'ICOM CIPEG · 2026 Annual Meeting',
    checkedAt: '2026-12-02T00:00:00Z',
    state: 'needs_editor_review',
    note: 'The 2026 meeting is underway in Alexandria and Cairo. The meeting page lists 30 November–5 December, while CIPEG’s annual-meetings index lists 30 November–6 December. Preserve this date conflict for review.',
    collectionEnabled: false,
  },
  {
    id: 'icom-general-conference-rotterdam',
    requestedLabel: 'ICOM General Conference Rotterdam',
    displayName: '28th ICOM General Conference · Rotterdam 2028',
    sourceUrl: 'https://icom.museum/en/news/rotterdam-to-host-the-28th-icom-general-conference-in-2028/',
    sourceTitle: 'ICOM · Rotterdam to host the 28th General Conference',
    checkedAt: '2026-12-02T00:00:00Z',
    state: 'needs_editor_review',
    note: 'ICOM confirms Rotterdam in 2028; exact event dates and participation calls were not established by the linked announcement.',
    collectionEnabled: false,
  },
  {
    id: 'aic-annual-meeting',
    requestedLabel: 'AIC Annual Meeting',
    displayName: 'American Institute for Conservation Annual Meeting',
    sourceUrl: 'https://www.culturalheritage.org/events/annual-meeting/current-meeting',
    sourceTitle: 'AIC · Upcoming Annual Meeting',
    checkedAt: '2026-12-02T00:00:00Z',
    state: 'needs_editor_review',
    note: 'The official page lists Albuquerque, 3–7 May 2027. The abstract deadline has passed; current registration, travel-support and fee details need checking before any opportunity record is drafted.',
    collectionEnabled: false,
  },
  {
    id: 'cre-annual-meeting',
    requestedLabel: 'CRE Annual Meeting',
    displayName: 'Unresolved CRE event label',
    sourceUrl: null,
    sourceTitle: 'No official page selected',
    checkedAt: '2026-12-02T00:00:00Z',
    state: 'needs_disambiguation',
    note: 'May refer to the Current Research in Egyptology series listed above. Keep as a separate lead until the owner confirms whether it is an alias or a different event.',
    possibleDuplicateOf: 'cre-bonn-annual-meeting',
    collectionEnabled: false,
  },
  {
    id: 'iic-biennial-congress',
    requestedLabel: 'IIC Biennial Congress',
    displayName: 'International Institute for Conservation Congress series',
    sourceUrl: 'https://www.iiconservation.org/',
    sourceTitle: 'International Institute for Conservation · official site',
    checkedAt: '2026-12-02T00:00:00Z',
    state: 'needs_editor_review',
    note: 'The 31st Congress in Ghent took place 8–11 September 2026. IIC invited hosts for the 2028 and 2030 congresses in 2025; verify the current host decision and next call before creating a new opportunity.',
    collectionEnabled: false,
  },
]
