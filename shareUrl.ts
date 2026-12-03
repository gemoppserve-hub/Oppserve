import { displayOpportunityKinds, fields } from './taxonomy.js'
import type { CatalogueFilters } from './catalogue.js'

export type PublicView = 'Explore' | 'Browse' | 'Saved'

export interface ShareableViewState {
  screen: PublicView
  query: string
  kindFilter: string
  fieldFilter: string
  fundingFilter: NonNullable<CatalogueFilters['funding']>
  openFilter: NonNullable<CatalogueFilters['openState']>
  locationFilter: NonNullable<CatalogueFilters['locationMode']>
  sort: NonNullable<CatalogueFilters['sort']>
  opportunityId: string | null
}

const opportunityIdPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const validKinds = new Set<string>(displayOpportunityKinds)
const validFields = new Set<string>(fields.map(field => field.id))
const validFunding = new Set(['all', 'confirmed', 'not_found', 'unclear', 'conflicting', 'not_applicable'])
const validOpen = new Set(['all', 'open', 'closed', 'unknown'])
const validLocations = new Set(['all', 'in_person', 'online', 'hybrid', 'unknown'])
const validSorts = new Set(['deadline', 'freshness', 'newest', 'title'])
const allKindsLabel = 'All opportunities'

/** Read only public view state from the fragment, which is not sent in HTTP requests. */
export function readShareableView(hash: string): ShareableViewState {
  const params = new URLSearchParams(hash.replace(/^#\??/, ''))
  const query = (params.get('q') ?? '').trim().slice(0, 100)
  const requestedKind = params.get('kind') ?? allKindsLabel
  const kindFilter = validKinds.has(requestedKind) ? requestedKind : allKindsLabel
  const requestedField = params.get('field') ?? 'all'
  const fieldFilter = validFields.has(requestedField) ? requestedField : 'all'
  const requestedFunding = params.get('funding') ?? 'all'
  const fundingFilter = validFunding.has(requestedFunding) ? requestedFunding as ShareableViewState['fundingFilter'] : 'all'
  const requestedOpen = params.get('open') ?? 'all'
  const openFilter = validOpen.has(requestedOpen) ? requestedOpen as ShareableViewState['openFilter'] : 'all'
  const requestedLocation = params.get('location') ?? 'all'
  const locationFilter = validLocations.has(requestedLocation) ? requestedLocation as ShareableViewState['locationFilter'] : 'all'
  const requestedSort = params.get('sort') ?? 'deadline'
  const sort = validSorts.has(requestedSort) ? requestedSort as ShareableViewState['sort'] : 'deadline'
  const rawOpportunityId = params.get('opportunity')
  const opportunityId = rawOpportunityId && opportunityIdPattern.test(rawOpportunityId) ? rawOpportunityId : null
  const hasBrowseState = Boolean(query || kindFilter !== allKindsLabel || fieldFilter !== 'all' || fundingFilter !== 'all' || openFilter !== 'all' || locationFilter !== 'all' || sort !== 'deadline' || opportunityId)
  const screen: PublicView = params.get('view') === 'browse' || hasBrowseState ? 'Browse' : 'Explore'
  return { screen, query, kindFilter, fieldFilter, fundingFilter, openFilter, locationFilter, sort, opportunityId }
}

export function writeShareableView(state: ShareableViewState, currentUrl: string): string {
  const url = new URL(currentUrl)
  const params = new URLSearchParams()
  if (state.screen === 'Browse' || state.opportunityId) params.set('view', 'browse')
  const query = state.query.trim().slice(0, 100)
  if (query) params.set('q', query)
  if (state.kindFilter !== allKindsLabel && validKinds.has(state.kindFilter)) params.set('kind', state.kindFilter)
  if (validFields.has(state.fieldFilter)) params.set('field', state.fieldFilter)
  if (state.fundingFilter !== 'all') params.set('funding', state.fundingFilter)
  if (state.openFilter !== 'all') params.set('open', state.openFilter)
  if (state.locationFilter !== 'all') params.set('location', state.locationFilter)
  if (state.sort !== 'deadline') params.set('sort', state.sort)
  if (state.opportunityId && opportunityIdPattern.test(state.opportunityId)) params.set('opportunity', state.opportunityId)
  url.hash = params.toString()
  return `${url.pathname}${url.search}${url.hash}`
}
