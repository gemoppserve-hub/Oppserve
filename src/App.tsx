import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { catalogueBundleSchema, crossDisciplinaryInterests, defaultPreferences, displayOpportunityKinds, fields, filterAndSortCatalogue, illustrativeCatalogue, readLocalPreferences, readLocalSavedIds, toOpportunityView, validateCatalogueBundle, type AlertCategory, type CatalogueBundle, type CatalogueFilters, type FieldId, type Opportunity, type Preferences } from './domain'
import { readShareableView, writeShareableView } from './domain/shareUrl'
import { evidenceFieldLabel, evidencePageTypeLabel } from './domain/evidence-language'
import { Glyph } from './ui/Glyph'
import { BrandMark } from './ui/BrandMark'
import { SourceLogo } from './ui/SourceLogo'
import { useModalFocus } from './ui/useModalFocus'
import './App.css'

const OperationsPreview = lazy(() => import('./admin/OperationsPreview').then(module => ({ default: module.OperationsPreview })))
const TelegramAlerts = lazy(() => import('./alerts/TelegramAlerts'))

const preferenceKey = 'oppserve.preferences.v1'
const interestConsentKey = 'oppserve.shared-count-consent.v1'
const interestTokenKey = 'oppserve.shared-count-device.v1'
const upcomingDeadlineWindowDays = 30
const emptyCatalogue: CatalogueBundle = { sources: [], evidence: [], opportunities: [] }
const allKindsLabel = 'All opportunities'

type CatalogueMode = 'loading' | 'live' | 'cached' | 'illustrative' | 'unavailable'

const publicSnapshotCacheName = 'oppserve.public-snapshots.v1'
const legacyStorageKeys: Record<string, string> = {
  [preferenceKey]: 'gem-oppserve.preferences.v1',
  [interestConsentKey]: 'gem-oppserve.shared-count-consent.v1',
  [interestTokenKey]: 'gem-oppserve.shared-count-device.v1',
  'oppserve.saved.v1': 'gem-oppserve.saved.v1',
}
const catalogueSnapshotUrl = '/api/catalogue?limit=50&offset=0'
const discoverySnapshotUrl = '/api/discovery'
const navigationItems = [
  { screen: 'Explore', label: 'Discover', icon: '✳' },
  { screen: 'Browse', label: 'All opportunities', icon: '⌕' },
  { screen: 'Saved', label: 'Saved', icon: '♡' },
] as const

type CachedSnapshot<T> = { cachedAt: string; payload: T }

async function cachePublicSnapshot<T>(url: string, payload: T): Promise<void> {
  try {
    if (!('caches' in window)) return
    const cache = await window.caches.open(publicSnapshotCacheName)
    await cache.put(url, new Response(JSON.stringify({ version: 1, cachedAt: new Date().toISOString(), payload }), {
      headers: { 'Content-Type': 'application/json' },
    }))
  } catch {
    // Public snapshots are an optional resilience feature; storage limits must not affect the app.
  }
}

async function readPublicSnapshot<T>(url: string, validate: (payload: unknown) => T): Promise<CachedSnapshot<T> | null> {
  try {
    if (!('caches' in window)) return null
    const cache = await window.caches.open(publicSnapshotCacheName)
    const response = await cache.match(url)
    if (!response) return null
    const snapshot: unknown = await response.json()
    if (!snapshot || typeof snapshot !== 'object' || !('version' in snapshot) || snapshot.version !== 1 ||
      !('cachedAt' in snapshot) || typeof snapshot.cachedAt !== 'string' || !Number.isFinite(Date.parse(snapshot.cachedAt)) ||
      !('payload' in snapshot)) return null
    return { cachedAt: snapshot.cachedAt, payload: validate(snapshot.payload) }
  } catch {
    return null
  }
}

type DiscoverySnapshot = { bundle: CatalogueBundle; sections: { deadlines: Opportunity[]; support: Opportunity[]; recentlyChecked: Opportunity[]; newlyAdded: Opportunity[] } }

function validateDiscoverySnapshot(payload: unknown): DiscoverySnapshot {
  if (!payload || typeof payload !== 'object' || !('data' in payload) || !('sections' in payload)) throw new Error('Invalid discovery response')
  const bundle = validateCatalogueBundle(catalogueBundleSchema.parse(payload.data))
  const sectionPayload = payload.sections
  if (!sectionPayload || typeof sectionPayload !== 'object') throw new Error('Invalid discovery sections')
  const sectionObject = sectionPayload as Record<string, unknown>
  const toItems = (key: string) => {
    const ids = sectionObject[key]
    if (!Array.isArray(ids) || ids.length > 3 || ids.some(id => typeof id !== 'string')) throw new Error('Invalid discovery section')
    return ids.map(id => {
      const record = bundle.opportunities.find(item => item.id === id)
      if (!record) throw new Error('Discovery section references a missing opportunity')
      return toOpportunityView(record, bundle)
    })
  }
  return { bundle, sections: { deadlines: toItems('deadlines'), support: toItems('support'), recentlyChecked: toItems('recentlyChecked'), newlyAdded: toItems('newlyAdded') } }
}

function localCatalogueFallback(): CatalogueBundle {
  return import.meta.env.DEV ? illustrativeCatalogue : emptyCatalogue
}

function readPreferences(): Preferences {
  return readLocalPreferences(readLocalValue(preferenceKey))
}

function readLocalValue(key: string): string | null {
  try {
    const current = window.localStorage.getItem(key)
    if (current !== null) return current
    const legacyKey = legacyStorageKeys[key]
    if (!legacyKey) return null
    const legacyValue = window.localStorage.getItem(legacyKey)
    if (legacyValue === null) return null
    window.localStorage.setItem(key, legacyValue)
    window.localStorage.removeItem(legacyKey)
    return legacyValue
  } catch { return null }
}

function browserStorageAvailable(): boolean {
  try { void window.localStorage.length; return true } catch { return false }
}

function writeLocalValue(key: string, value: string): boolean {
  try { window.localStorage.setItem(key, value); return true } catch { return false }
}

function removeLocalValue(key: string): boolean {
  try {
    window.localStorage.removeItem(key)
    const legacyKey = legacyStorageKeys[key]
    if (legacyKey) window.localStorage.removeItem(legacyKey)
    return true
  } catch { return false }
}

function createInterestToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  let binary = ''
  bytes.forEach(byte => { binary += String.fromCharCode(byte) })
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function readInterestToken(): string {
  const existing = readLocalValue(interestTokenKey)
  if (existing && /^[A-Za-z0-9_-]{43}$/.test(existing)) return existing
  const token = createInterestToken()
  writeLocalValue(interestTokenKey, token)
  return token
}

function buildBrowseApiUrl(filters: {
  query: string
  kind: string
  field: string
  funding: NonNullable<CatalogueFilters['funding']>
  open: NonNullable<CatalogueFilters['openState']>
  location: NonNullable<CatalogueFilters['locationMode']>
  sort: NonNullable<CatalogueFilters['sort']>
}, offset: number): string {
  const params = new URLSearchParams({ limit: '50', offset: String(offset) })
  const query = filters.query.trim()
  if (query.length >= 2) params.set('q', query)
  if (filters.kind !== allKindsLabel) params.set('kind', filters.kind)
  if (filters.field !== 'all') params.set('field', filters.field)
  if (filters.funding !== 'all') params.set('funding', filters.funding)
  if (filters.open !== 'all') params.set('open', filters.open)
  if (filters.location !== 'all') params.set('location', filters.location)
  if (filters.sort !== 'deadline') params.set('sort', filters.sort)
  return `/api/catalogue?${params.toString()}`
}

function mergeCatalogue(current: CatalogueBundle, next: CatalogueBundle): CatalogueBundle {
  return validateCatalogueBundle({
    sources: [...current.sources, ...next.sources.filter(source => !current.sources.some(existing => existing.id === source.id))],
    evidence: [...current.evidence, ...next.evidence.filter(item => !current.evidence.some(existing => existing.id === item.id))],
    opportunities: [...current.opportunities, ...next.opportunities.filter(item => !current.opportunities.some(existing => existing.id === item.id))],
  })
}

function daysUntilDate(date: string | null, now: Date): number | null {
  if (!date) return null
  const dateValue = Date.parse(`${date}T00:00:00Z`)
  if (!Number.isFinite(dateValue)) return null
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  return Math.floor((dateValue - today) / 86_400_000)
}

function hasUnconfirmedOpening(item: Pick<Opportunity, 'openState' | 'summary'>, now: Date): boolean {
  const openingDate = item.summary.match(/^Applications expected to open (\d{4}-\d{2}-\d{2})\b/)?.[1]
  return item.openState === 'unknown' && Boolean(openingDate && openingDate <= now.toISOString().slice(0, 10))
}

function hasUpcomingDeadline(item: Pick<Opportunity, 'openState' | 'deadlineState' | 'deadlineSort' | 'summary'>, now: Date): boolean {
  const days = daysUntilDate(item.deadlineSort, now)
  return !hasUnconfirmedOpening(item, now) && ['open', 'unknown'].includes(item.openState) && ['confirmed', 'estimated'].includes(item.deadlineState) && days !== null && days >= 0 && days <= upcomingDeadlineWindowDays
}

function hasPassedDeadline(item: Pick<Opportunity, 'deadlineState' | 'deadlineSort'>, now: Date): boolean {
  const days = daysUntilDate(item.deadlineSort, now)
  return ['confirmed', 'estimated'].includes(item.deadlineState) && days !== null && days < 0
}

function pastDeadlineCatalogueUrl(now: Date, limit: number, offset: number): string {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const lastPastDay = new Date(today - 86_400_000).toISOString().slice(0, 10)
  const params = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
    sort: 'deadline',
    deadline_after: '0001-01-01',
    deadline_before: lastPastDay,
    include_past_deadlines: '1',
  })
  return `/api/catalogue?${params.toString()}`
}

function formatSnapshotTime(value: string): string {
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'an unknown time'
}

function HeaderIcon({ kind }: { kind: 'device' | 'telegram' | 'interests' }) {
  if (kind === 'device') return <svg className="header-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="5" y="2.5" width="14" height="19" rx="2.5" /><path d="M10 18.1h4" /></svg>
  if (kind === 'telegram') return <svg className="header-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m21 3-7.2 18-3.5-7.3L3 10.2 21 3Z" /><path d="m10.3 13.7 4.2-4.2" /></svg>
  return <svg className="header-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 6h16M4 12h16M4 18h16" /><circle cx="9" cy="6" r="2" /><circle cx="15" cy="12" r="2" /><circle cx="8" cy="18" r="2" /></svg>
}

type RuntimeResearchField = { id: string; label: string; icon: string; interests: string[] }

function App() {
  const [researchFields, setResearchFields] = useState<RuntimeResearchField[]>(fields.map(field => ({ ...field, interests: [...field.interests] })))
  const [researchInterests, setResearchInterests] = useState<string[]>([...crossDisciplinaryInterests])
  const [opportunityTypeLabels, setOpportunityTypeLabels] = useState<Record<string, string>>({})
  const [discoveryClock, setDiscoveryClock] = useState(() => new Date())
  const [initialShareState] = useState(() => readShareableView(window.location.hash))
  const [preferences, setPreferences] = useState<Preferences>(readPreferences)
  const [localStorageAvailable, setLocalStorageAvailable] = useState(browserStorageAvailable)
  const [catalogue, setCatalogue] = useState<CatalogueBundle>(localCatalogueFallback)
  const [browseCatalogue, setBrowseCatalogue] = useState<CatalogueBundle | null>(null)
  const [pastDeadlineCatalogue, setPastDeadlineCatalogue] = useState<CatalogueBundle | null>(null)
  const [pastDeadlinesAvailable, setPastDeadlinesAvailable] = useState<boolean | null>(null)
  const [pastDeadlinesAvailabilityDate, setPastDeadlinesAvailabilityDate] = useState<string | null>(null)
  const [pastDeadlineCatalogueComplete, setPastDeadlineCatalogueComplete] = useState(false)
  const [pastDeadlineCatalogueDate, setPastDeadlineCatalogueDate] = useState<string | null>(null)
  const [pastDeadlinesOpen, setPastDeadlinesOpen] = useState(false)
  const [pastDeadlinesLoadError, setPastDeadlinesLoadError] = useState(false)
  const [pastDeadlinesTruncated, setPastDeadlinesTruncated] = useState(false)
  const [pastDeadlinesRetry, setPastDeadlinesRetry] = useState(0)
  const [curatedOpportunities, setCuratedOpportunities] = useState<{ deadlines: Opportunity[]; support: Opportunity[]; recentlyChecked: Opportunity[]; newlyAdded: Opportunity[] } | null>(null)
  const [discoveryFailed, setDiscoveryFailed] = useState(false)
  const [catalogueMode, setCatalogueMode] = useState<CatalogueMode>(import.meta.env.DEV ? 'illustrative' : 'loading')
  const [catalogueCachedAt, setCatalogueCachedAt] = useState<string | null>(null)
  const [discoveryCachedAt, setDiscoveryCachedAt] = useState<string | null>(null)
  const [catalogueOffset, setCatalogueOffset] = useState(0)
  const [catalogueHasMore, setCatalogueHasMore] = useState(false)
  const [catalogueLoadingMore, setCatalogueLoadingMore] = useState(false)
  const [browseLoading, setBrowseLoading] = useState(false)
  const [browseFailed, setBrowseFailed] = useState(false)
  const [browseRetry, setBrowseRetry] = useState(0)
  const [loadMoreFailed, setLoadMoreFailed] = useState(false)
  const [clearingLocal, setClearingLocal] = useState(false)
  const [showOperationsPreview, setShowOperationsPreview] = useState(false)
  const [showTelegramAlerts, setShowTelegramAlerts] = useState(false)
  const [showMoreFilters, setShowMoreFilters] = useState(false)
  const [screen, setScreen] = useState<'Explore' | 'Browse' | 'Saved'>(initialShareState.screen)
  const screenHeadingRef = useRef<HTMLHeadingElement>(null)
  const previousScreen = useRef(screen)
  const pendingScreenFocus = useRef(false)
  const [wizardStep, setWizardStep] = useState(1)
  const [query, setQuery] = useState(initialShareState.query)
  const [kindFilter, setKindFilter] = useState(initialShareState.kindFilter)
  const [fieldFilter, setFieldFilter] = useState(initialShareState.fieldFilter)
  const [fundingFilter, setFundingFilter] = useState<NonNullable<CatalogueFilters['funding']>>(initialShareState.fundingFilter)
  const [openFilter, setOpenFilter] = useState<NonNullable<CatalogueFilters['openState']>>(initialShareState.openFilter)
  const [locationFilter, setLocationFilter] = useState<NonNullable<CatalogueFilters['locationMode']>>(initialShareState.locationFilter)
  const [sortFilter, setSortFilter] = useState<NonNullable<CatalogueFilters['sort']>>(initialShareState.sort)
  const [saved, setSaved] = useState<string[]>(() => {
    return readLocalSavedIds(readLocalValue('oppserve.saved.v1'))
  })
  const [interestSharing, setInterestSharing] = useState<boolean | null>(() => {
    const value = readLocalValue(interestConsentKey)
    return value === 'no' ? false : true
  })
  const [pendingInterestSave, setPendingInterestSave] = useState<string | null>(null)
  const [showInterestConsent, setShowInterestConsent] = useState(false)
  const [interestCounts, setInterestCounts] = useState<Map<string, number>>(() => new Map())
  const [interestSyncNotice, setInterestSyncNotice] = useState('')

  useEffect(() => {
    const timer = window.setInterval(() => setDiscoveryClock(new Date()), 60 * 60 * 1000)
    return () => window.clearInterval(timer)
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/taxonomy', { signal: controller.signal, cache: 'no-store' }).then(async response => {
      if (!response.ok) return
      const value = await response.json() as { fields?: Array<{ id: string; label: string; icon: string; interests: string[] }>; crossDisciplinaryInterests?: string[]; opportunityTypeLabels?: Record<string, string> }
      if (Array.isArray(value.fields) && value.fields.every(field => typeof field.id === 'string' && typeof field.label === 'string' && Array.isArray(field.interests))) {
        setResearchFields(value.fields)
      }
      if (Array.isArray(value.crossDisciplinaryInterests)) setResearchInterests(value.crossDisciplinaryInterests)
      if (value.opportunityTypeLabels && typeof value.opportunityTypeLabels === 'object') setOpportunityTypeLabels(value.opportunityTypeLabels)
    }).catch(() => undefined)
    return () => controller.abort()
  }, [])
  const [selected, setSelected] = useState<Opportunity | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(initialShareState.opportunityId)
  const [shareMessage, setShareMessage] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    fetch(catalogueSnapshotUrl, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error('Catalogue API unavailable')
        const payload: unknown = await response.json()
        if (!payload || typeof payload !== 'object' || !('data' in payload)) throw new Error('Invalid catalogue response')
        const bundle = validateCatalogueBundle(catalogueBundleSchema.parse(payload.data))
        void cachePublicSnapshot(catalogueSnapshotUrl, payload)
        const pagination = 'pagination' in payload && payload.pagination && typeof payload.pagination === 'object'
          ? payload.pagination as { limit?: unknown; offset?: unknown; hasMore?: unknown }
          : null
        setCatalogue(bundle)
        setCatalogueMode('live')
        setCatalogueCachedAt(null)
        setCatalogueHasMore(pagination?.hasMore === true)
        setCatalogueOffset(typeof pagination?.offset === 'number' && typeof pagination.limit === 'number' ? pagination.offset + pagination.limit : 50)
      })
      .catch(() => {
        if (controller.signal.aborted) return
        void readPublicSnapshot(catalogueSnapshotUrl, payload => {
          if (!payload || typeof payload !== 'object' || !('data' in payload)) throw new Error('Invalid catalogue snapshot')
          const bundle = validateCatalogueBundle(catalogueBundleSchema.parse(payload.data))
          const pagination = 'pagination' in payload && payload.pagination && typeof payload.pagination === 'object'
            ? payload.pagination as { limit?: unknown; offset?: unknown; hasMore?: unknown }
            : null
          return { bundle, pagination }
        }).then(snapshot => {
          if (controller.signal.aborted) return
          if (snapshot) {
            setCatalogue(snapshot.payload.bundle)
            setCatalogueMode('cached')
            setCatalogueCachedAt(snapshot.cachedAt)
            setCatalogueHasMore(false)
            setCatalogueOffset(0)
          } else {
            setCatalogue(localCatalogueFallback())
            setCatalogueMode(import.meta.env.DEV ? 'illustrative' : 'unavailable')
            setCatalogueHasMore(false)
          }
        })
      })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (catalogueMode === 'cached') {
      void readPublicSnapshot(discoverySnapshotUrl, validateDiscoverySnapshot).then(snapshot => {
        if (snapshot) {
          setCuratedOpportunities(snapshot.payload.sections)
          setCatalogue(current => mergeCatalogue(current, snapshot.payload.bundle))
          setDiscoveryCachedAt(snapshot.cachedAt)
        }
      })
      return
    }
    if (catalogueMode !== 'live') {
      return
    }
    const controller = new AbortController()
    fetch('/api/discovery', { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error('Discovery feed unavailable')
        const payload: unknown = await response.json()
        const snapshot = validateDiscoverySnapshot(payload)
        void cachePublicSnapshot(discoverySnapshotUrl, payload)
        setCatalogue(current => mergeCatalogue(current, snapshot.bundle))
        setCuratedOpportunities(snapshot.sections)
        setDiscoveryFailed(false)
        setDiscoveryCachedAt(null)
      })
      .catch(async () => {
        if (controller.signal.aborted) return
        const snapshot = await readPublicSnapshot(discoverySnapshotUrl, validateDiscoverySnapshot)
        if (controller.signal.aborted) return
        if (snapshot) {
          setCatalogue(current => mergeCatalogue(current, snapshot.payload.bundle))
          setCuratedOpportunities(snapshot.payload.sections)
          setDiscoveryCachedAt(snapshot.cachedAt)
        } else setDiscoveryFailed(true)
      })
    return () => controller.abort()
  }, [catalogueMode])

  useEffect(() => {
    if (catalogueMode === 'cached') {
      return
    }
    if (screen !== 'Browse' || catalogueMode !== 'live') {
      // eslint-disable-next-line react/set-state-in-effect -- clearing request status when leaving the live browse view.
      setBrowseLoading(false)
      return
    }
    const controller = new AbortController()
    const filters = { query, kind: kindFilter, field: fieldFilter, funding: fundingFilter, open: openFilter, location: locationFilter, sort: sortFilter }
    // eslint-disable-next-line react/set-state-in-effect -- mark the new async browse request before its debounce/fetch begins.
    setBrowseLoading(true)
    setBrowseFailed(false)
    setLoadMoreFailed(false)
    setBrowseCatalogue(null)
    setCatalogueHasMore(false)
    setCatalogueOffset(0)
    const delay = query.trim().length > 0 ? 300 : 0
    const timer = window.setTimeout(() => {
      fetch(buildBrowseApiUrl(filters, 0), { signal: controller.signal })
        .then(async response => {
          if (!response.ok) throw new Error('Browse request unavailable')
          const payload: unknown = await response.json()
          if (!payload || typeof payload !== 'object' || !('data' in payload)) throw new Error('Invalid catalogue response')
          const bundle = validateCatalogueBundle(catalogueBundleSchema.parse(payload.data))
          const pagination = 'pagination' in payload && payload.pagination && typeof payload.pagination === 'object'
            ? payload.pagination as { limit?: unknown; offset?: unknown; hasMore?: unknown }
            : null
          setBrowseCatalogue(bundle)
          setCatalogueHasMore(pagination?.hasMore === true)
          setCatalogueOffset(typeof pagination?.offset === 'number' && typeof pagination.limit === 'number' ? pagination.offset + pagination.limit : 50)
        })
        .catch(() => { if (!controller.signal.aborted) setBrowseFailed(true) })
        .finally(() => { if (!controller.signal.aborted) setBrowseLoading(false) })
    }, delay)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [screen, catalogueMode, query, kindFilter, fieldFilter, fundingFilter, openFilter, locationFilter, sortFilter, browseRetry])

  useEffect(() => {
    const syncFromHash = () => {
      const state = readShareableView(window.location.hash)
      setScreen(state.screen)
      setQuery(state.query)
      setKindFilter(state.kindFilter)
      setFieldFilter(state.fieldFilter)
      setFundingFilter(state.fundingFilter)
      setOpenFilter(state.openFilter)
      setLocationFilter(state.locationFilter)
      setSortFilter(state.sort)
      setSelectedId(state.opportunityId)
      setSelected(null)
    }
    window.addEventListener('hashchange', syncFromHash)
    window.addEventListener('popstate', syncFromHash)
    return () => {
      window.removeEventListener('hashchange', syncFromHash)
      window.removeEventListener('popstate', syncFromHash)
    }
  }, [])

  useEffect(() => {
    const screenChanged = previousScreen.current !== screen
    if (screenChanged) previousScreen.current = screen
    if (selected) {
      if (screenChanged) pendingScreenFocus.current = true
      return
    }
    if (!screenChanged && !pendingScreenFocus.current) return
    pendingScreenFocus.current = false
    const heading = screenHeadingRef.current
    if (!heading) return
    heading.focus({ preventScroll: true })
    const behavior: ScrollBehavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
    heading.scrollIntoView({ behavior, block: 'start' })
  }, [screen, selected])

  useEffect(() => {
    const next = writeShareableView({ screen, query, kindFilter, fieldFilter, fundingFilter, openFilter, locationFilter, sort: sortFilter, opportunityId: selectedId }, window.location.href)
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
    if (next !== current) window.history.replaceState(window.history.state, '', next)
  }, [screen, query, kindFilter, fieldFilter, fundingFilter, openFilter, locationFilter, sortFilter, selectedId])

  useEffect(() => {
    if (!selectedId) {
      return
    }
    const existing = catalogue.opportunities.find(record => record.id === selectedId)
    if (existing) {
      // eslint-disable-next-line react/set-state-in-effect -- resolve a hash-linked detail from already loaded catalogue data.
      setSelected(toOpportunityView(existing, catalogue, opportunityTypeLabels))
      return
    }
    const inBrowseResults = browseCatalogue?.opportunities.find(record => record.id === selectedId)
    if (inBrowseResults && browseCatalogue) {
      // eslint-disable-next-line react/set-state-in-effect -- resolve a hash-linked detail from already loaded browse data.
      setSelected(toOpportunityView(inBrowseResults, browseCatalogue, opportunityTypeLabels))
      return
    }
    if (catalogueMode !== 'live' || (screen === 'Browse' && !browseCatalogue && !browseFailed)) return

    const controller = new AbortController()
    fetch(`/api/catalogue?id=${encodeURIComponent(selectedId)}&limit=1`, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error('Shared opportunity unavailable')
        const payload: unknown = await response.json()
        if (!payload || typeof payload !== 'object' || !('data' in payload)) throw new Error('Invalid catalogue response')
        const bundle = validateCatalogueBundle(catalogueBundleSchema.parse(payload.data))
        const record = bundle.opportunities.find(item => item.id === selectedId)
        if (!record) return
        setCatalogue(current => validateCatalogueBundle({
          sources: [...current.sources, ...bundle.sources.filter(source => !current.sources.some(existingSource => existingSource.id === source.id))],
          evidence: [...current.evidence, ...bundle.evidence.filter(item => !current.evidence.some(existingEvidence => existingEvidence.id === item.id))],
          opportunities: [...current.opportunities, ...bundle.opportunities.filter(item => !current.opportunities.some(existingItem => existingItem.id === item.id))],
        }))
        setSelected(toOpportunityView(record, bundle, opportunityTypeLabels))
      })
      .catch(() => { if (!controller.signal.aborted) setSelected(null) })
    return () => controller.abort()
  }, [selectedId, catalogue, browseCatalogue, catalogueMode, screen, browseLoading, browseFailed, opportunityTypeLabels])

  useEffect(() => {
    const preferencesStored = clearingLocal
      ? removeLocalValue(preferenceKey)
      : writeLocalValue(preferenceKey, JSON.stringify(preferences))
    const savedStored = clearingLocal || saved.length === 0
      ? removeLocalValue('oppserve.saved.v1')
      : writeLocalValue('oppserve.saved.v1', JSON.stringify(saved))
    // oxlint-disable-next-line react/set-state-in-effect -- reflect the outcome of synchronous browser storage writes in the persistent-status hint.
    setLocalStorageAvailable(preferencesStored && savedStored)
  }, [preferences, saved, clearingLocal])

  const toggleItem = <T extends string>(list: T[], item: T): T[] => list.includes(item) ? list.filter(value => value !== item) : [...list, item]
  const selectedFields = researchFields.filter(field => preferences.fields.includes(field.id))
  const suggestedInterests = selectedFields.length ? selectedFields.flatMap(field => field.interests) : researchInterests
  const availableTypes = displayOpportunityKinds
  const visibleOpportunities = useMemo(() => {
    const activeCatalogue = screen === 'Browse' && catalogueMode === 'live'
      ? browseCatalogue ?? emptyCatalogue
      : screen === 'Saved' && browseCatalogue
        ? mergeCatalogue(catalogue, browseCatalogue)
        : catalogue
    let records = screen === 'Saved' ? catalogue.opportunities.filter(item => saved.includes(item.id)) : [...activeCatalogue.opportunities]
    if (screen === 'Explore' && preferences.completed) {
      records = records.filter(record => preferences.types.includes(toOpportunityView(record, activeCatalogue, opportunityTypeLabels).kind))
    }
    records = filterAndSortCatalogue(records, {
      fields: screen === 'Browse' && fieldFilter !== 'all' ? [fieldFilter] : undefined,
      kind: screen === 'Browse' && kindFilter !== 'All opportunities' ? kindFilter : 'all',
      query,
      funding: screen === 'Browse' ? fundingFilter : 'all',
      openState: screen === 'Browse' ? openFilter : 'all',
      locationMode: screen === 'Browse' ? locationFilter : 'all',
      sort: sortFilter ?? 'deadline',
    })
    if (screen === 'Explore' || (screen === 'Browse' && (sortFilter ?? 'deadline') === 'deadline')) {
      const relevance = (recordId: string) => {
        if (screen !== 'Explore' || !preferences.completed) return 0
        const record = activeCatalogue.opportunities.find(item => item.id === recordId)
        if (!record) return 0
        const fieldMatch = record.fields.some(field => preferences.fields.includes(field)) ? 2 : 0
        const searchable = [record.title, record.summary, ...record.topics].map(value => value.toLowerCase())
        const interestMatch = preferences.interests.some(interest => searchable.some(value => value.includes(interest.toLowerCase()) || interest.toLowerCase().includes(value))) ? 1 : 0
        return fieldMatch + interestMatch
      }
      const trusted = (record: typeof records[number]) => record.sourceIds.length > 0 && record.sourceIds.every(sourceId =>
        activeCatalogue.sources.find(source => source.id === sourceId)?.trustState === 'trusted')
      const isDeadlinePriority = (record: typeof records[number]) => {
        const days = daysUntilDate(record.deadline.startsOn, discoveryClock)
        return !hasUnconfirmedOpening(record, discoveryClock) && ['open', 'unknown'].includes(record.openState) && ['confirmed', 'estimated'].includes(record.deadline.state) && days !== null && days >= 0 && days <= upcomingDeadlineWindowDays
      }
      const availability = (record: typeof records[number]) => screen === 'Explore' && preferences.completed
        ? record.openState === 'open' ? 0 : record.openState === 'unknown' ? 1 : 2
        : 0
      const isPastDeadlineRecord = (record: typeof records[number]) => {
        const days = daysUntilDate(record.deadline.startsOn, discoveryClock)
        return ['confirmed', 'estimated'].includes(record.deadline.state) && days !== null && days < 0
      }
      records.sort((a, b) => {
        const aHasDeadlinePriority = isDeadlinePriority(a)
        const bHasDeadlinePriority = isDeadlinePriority(b)
        return Number(isPastDeadlineRecord(a)) - Number(isPastDeadlineRecord(b)) ||
          Number(bHasDeadlinePriority) - Number(aHasDeadlinePriority) ||
          (aHasDeadlinePriority && bHasDeadlinePriority ? (a.deadline.startsOn ?? '').localeCompare(b.deadline.startsOn ?? '') : 0) ||
          Number(trusted(b)) - Number(trusted(a)) || availability(a) - availability(b) || relevance(b.id) - relevance(a.id) ||
          (a.deadline.startsOn ?? '9999-12-31').localeCompare(b.deadline.startsOn ?? '9999-12-31') || a.id.localeCompare(b.id)
      })
    }
    return records.map(record => toOpportunityView(record, activeCatalogue, opportunityTypeLabels))
  }, [screen, saved, preferences, kindFilter, fieldFilter, fundingFilter, openFilter, locationFilter, sortFilter, query, catalogue, browseCatalogue, catalogueMode, discoveryClock, opportunityTypeLabels])

  useEffect(() => {
    const today = discoveryClock.toISOString().slice(0, 10)
    if (catalogueMode !== 'live' || pastDeadlinesAvailabilityDate === today) return
    const controller = new AbortController()
    const checkPastDeadlines = async () => {
      try {
        const response = await fetch(pastDeadlineCatalogueUrl(discoveryClock, 1, 0), { signal: controller.signal })
        if (!response.ok) throw new Error('Past deadlines could not be checked')
        const payload: unknown = await response.json()
        if (!payload || typeof payload !== 'object' || !('data' in payload)) throw new Error('Invalid catalogue response')
        const bundle = validateCatalogueBundle(catalogueBundleSchema.parse(payload.data))
        if (!controller.signal.aborted) {
          setPastDeadlinesAvailable(bundle.opportunities.length > 0)
          setPastDeadlinesAvailabilityDate(today)
        }
      } catch {
        // Keep the result unknown so the next hourly date refresh can retry.
      }
    }
    void checkPastDeadlines()
    return () => controller.abort()
  }, [catalogueMode, pastDeadlinesAvailabilityDate, discoveryClock])

  useEffect(() => {
    const today = discoveryClock.toISOString().slice(0, 10)
    if (!pastDeadlinesOpen || (pastDeadlineCatalogueComplete && pastDeadlineCatalogueDate === today) || catalogueMode !== 'live') return
    const controller = new AbortController()
    const loadPastCatalogue = async () => {
      let allRecords = emptyCatalogue
      let offset = 0
      let hasMore = true
      let pages = 0
      try {
        while (hasMore && pages < 101) {
          const response = await fetch(pastDeadlineCatalogueUrl(discoveryClock, 50, offset), { signal: controller.signal })
          if (!response.ok) throw new Error('Past opportunities could not be loaded')
          const payload: unknown = await response.json()
          if (!payload || typeof payload !== 'object' || !('data' in payload)) throw new Error('Invalid catalogue response')
          const bundle = validateCatalogueBundle(catalogueBundleSchema.parse(payload.data))
          allRecords = mergeCatalogue(allRecords, bundle)
          const pagination = 'pagination' in payload && payload.pagination && typeof payload.pagination === 'object'
            ? payload.pagination as { limit?: unknown; offset?: unknown; hasMore?: unknown }
            : null
          hasMore = pagination?.hasMore === true
          offset = typeof pagination?.offset === 'number' && typeof pagination.limit === 'number'
            ? pagination.offset + pagination.limit
            : offset + 50
          pages += 1
        }
        if (controller.signal.aborted) return
        setPastDeadlineCatalogue(allRecords)
        setPastDeadlineCatalogueComplete(true)
        setPastDeadlinesAvailable(allRecords.opportunities.length > 0)
        setPastDeadlinesAvailabilityDate(today)
        setPastDeadlineCatalogueDate(today)
        setPastDeadlinesTruncated(hasMore)
      } catch {
        if (!controller.signal.aborted) setPastDeadlinesLoadError(true)
      }
    }
    void loadPastCatalogue()
    return () => controller.abort()
  }, [pastDeadlinesOpen, pastDeadlineCatalogueComplete, pastDeadlineCatalogueDate, catalogueMode, pastDeadlinesRetry, discoveryClock])

  const currentOpportunities = useMemo(
    () => visibleOpportunities.filter(item => !hasPassedDeadline(item, discoveryClock)),
    [visibleOpportunities, discoveryClock],
  )
  const pastDeadlineOpportunities = useMemo(() => {
    const bundle = pastDeadlineCatalogue ?? catalogue
    return bundle.opportunities
      .map(record => toOpportunityView(record, bundle, opportunityTypeLabels))
      .filter(item => hasPassedDeadline(item, discoveryClock))
      .sort((a, b) => (b.deadlineSort ?? '').localeCompare(a.deadlineSort ?? '') || a.id.localeCompare(b.id))
  }, [pastDeadlineCatalogue, catalogue, discoveryClock, opportunityTypeLabels])
  const todayDate = discoveryClock.toISOString().slice(0, 10)
  const pastCatalogueIsCurrent = pastDeadlineCatalogueComplete && pastDeadlineCatalogueDate === todayDate
  const pastDeadlinesLoading = pastDeadlinesOpen && catalogueMode === 'live' && !pastCatalogueIsCurrent && !pastDeadlinesLoadError
  const showPastDeadlines = catalogueMode === 'live'
    ? pastCatalogueIsCurrent ? pastDeadlineOpportunities.length > 0 : pastDeadlinesAvailabilityDate === todayDate && pastDeadlinesAvailable === true
    : catalogueMode !== 'loading' && pastDeadlineOpportunities.length > 0

  const discoverySections = useMemo(() => {
    if (curatedOpportunities) {
      const rankByField = (item: Opportunity) => item.fields.some(field => preferences.fields.includes(field)) ? 1 : 0
      const applyLocalPreferences = (items: Opportunity[], preserveDeadlineOrder = false) => items
        .filter(item => !hasPassedDeadline(item, discoveryClock))
        .filter(item => preferences.types.includes(item.kind))
        .sort((a, b) => {
          const aHasDeadlinePriority = hasUpcomingDeadline(a, discoveryClock)
          const bHasDeadlinePriority = hasUpcomingDeadline(b, discoveryClock)
          return (preserveDeadlineOrder ? 0 : Number(bHasDeadlinePriority) - Number(aHasDeadlinePriority)) ||
          (preserveDeadlineOrder || !aHasDeadlinePriority || !bHasDeadlinePriority ? 0 : (a.deadlineSort ?? '').localeCompare(b.deadlineSort ?? '')) ||
          (preserveDeadlineOrder ? 0 : Number(b.sourceTrust === 'trusted') - Number(a.sourceTrust === 'trusted')) ||
          rankByField(b) - rankByField(a) || a.id.localeCompare(b.id)
        })
      return {
        deadlines: applyLocalPreferences(curatedOpportunities.deadlines, true),
        support: applyLocalPreferences(curatedOpportunities.support),
        recentlyChecked: applyLocalPreferences(curatedOpportunities.recentlyChecked),
        newlyAdded: applyLocalPreferences(curatedOpportunities.newlyAdded),
      }
    }
    const now = discoveryClock
    const recentCutoff = now.getTime() - 30 * 86_400_000
    const deadlines = currentOpportunities
      .filter(item => item.openState === 'open' && ['confirmed', 'estimated'].includes(item.deadlineState))
      .filter(item => {
        const days = daysUntilDate(item.deadlineSort, now)
        return days !== null && days >= 0 && days <= upcomingDeadlineWindowDays
      })
      .sort((a, b) => (a.deadlineSort ?? '').localeCompare(b.deadlineSort ?? ''))
      .slice(0, 3)
    const support = currentOpportunities
      .filter(item => item.funding === 'Confirmed' && item.openState !== 'closed')
      .slice(0, 3)
    const recentlyChecked = currentOpportunities
      .filter(item => item.recordMode === 'verified' && item.checkedAt !== null)
      .filter(item => {
        const checkedAt = Date.parse(item.checkedAt ?? '')
        return Number.isFinite(checkedAt) && checkedAt <= now.getTime() && checkedAt >= recentCutoff
      })
      .sort((a, b) => (b.checkedAt ?? '').localeCompare(a.checkedAt ?? ''))
      .slice(0, 3)
    return { deadlines, support, recentlyChecked, newlyAdded: [] }
  }, [currentOpportunities, curatedOpportunities, preferences.fields, preferences.types, discoveryClock])

  const loadMoreCatalogue = async () => {
      if (catalogueMode !== 'live' || catalogueLoadingMore || !catalogueHasMore) return
    setCatalogueLoadingMore(true)
    setLoadMoreFailed(false)
    try {
      const response = await fetch(buildBrowseApiUrl({ query, kind: kindFilter, field: fieldFilter, funding: fundingFilter, open: openFilter, location: locationFilter, sort: sortFilter }, catalogueOffset))
      if (!response.ok) throw new Error('Catalogue page unavailable')
      const payload: unknown = await response.json()
      if (!payload || typeof payload !== 'object' || !('data' in payload)) throw new Error('Invalid catalogue response')
      const bundle = validateCatalogueBundle(catalogueBundleSchema.parse(payload.data))
      const pagination = 'pagination' in payload && payload.pagination && typeof payload.pagination === 'object'
        ? payload.pagination as { limit?: unknown; offset?: unknown; hasMore?: unknown }
        : null
      setBrowseCatalogue(current => mergeCatalogue(current ?? emptyCatalogue, bundle))
      setCatalogueHasMore(pagination?.hasMore === true)
      setCatalogueOffset(typeof pagination?.offset === 'number' && typeof pagination.limit === 'number' ? pagination.offset + pagination.limit : catalogueOffset + 50)
    } catch {
      setLoadMoreFailed(true)
    } finally {
      setCatalogueLoadingMore(false)
    }
  }

  const togglePreference = (key: 'fields' | 'interests' | 'types', value: string) => setPreferences(current => {
    if (key === 'fields') return { ...current, fields: toggleItem(current.fields, value as FieldId) }
    if (key === 'interests') return { ...current, interests: toggleItem(current.interests, value) }
    return { ...current, types: toggleItem(current.types, value) }
  })
  const finishOnboarding = () => { setPreferences(current => ({ ...current, completed: true })); setClearingLocal(false); setScreen(current => current === 'Browse' ? 'Browse' : 'Explore') }
  const editPreferences = () => { setPreferences(current => ({ ...current, completed: false })); setWizardStep(1) }
  const updateAlertCategories = (alertCategories: AlertCategory[]) => setPreferences(current => ({ ...current, alertCategories }))
  const setInterestCount = (id: string, count: number) => setInterestCounts(current => new Map(current).set(id, count))
  const sendInterestMark = async (id: string, isSaved: boolean, token = readInterestToken()) => {
    try {
      const response = await fetch('/api/interests', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ opportunityId: id, deviceToken: token, saved: isSaved }),
      })
      if (response.status === 429) {
        setInterestSyncNotice('Shared save counts are paused for today. Your shortlist is still saved on this device.')
        return
      }
      if (!response.ok) return
      const result = await response.json() as { opportunityId?: unknown; interestCount?: unknown }
      if (result.opportunityId === id && typeof result.interestCount === 'number' && Number.isSafeInteger(result.interestCount) && result.interestCount >= 0) {
        setInterestCount(id, result.interestCount)
        setInterestSyncNotice('')
      }
    } catch { /* Saving stays local if the anonymous count service is unavailable. */ }
  }
  const toggleSaved = (id: string) => {
    const willSave = !saved.includes(id)
    setSaved(current => toggleItem(current, id))
    if (interestSharing && catalogueMode === 'live') void sendInterestMark(id, willSave)
  }
  const resolveInterestConsent = (share: boolean) => {
    const id = pendingInterestSave
    const wasSharing = interestSharing === true
    setInterestSharing(share)
    writeLocalValue(interestConsentKey, share ? 'yes' : 'no')
    if (id) setSaved(current => current.includes(id) ? current : [...current, id])
    if (share && catalogueMode === 'live') {
      const token = readInterestToken()
      for (const savedId of [...saved, ...(id && !saved.includes(id) ? [id] : [])]) void sendInterestMark(savedId, true, token)
    }
    if (!share && wasSharing && catalogueMode === 'live') {
      const token = readInterestToken()
      for (const savedId of saved) void sendInterestMark(savedId, false, token)
    }
    setPendingInterestSave(null)
    setShowInterestConsent(false)
  }
  const openOpportunity = (item: Opportunity) => {
    setScreen('Browse')
    setSelectedId(item.id)
    setSelected(item)
  }
  const copyOpportunityLink = async () => {
    if (!selected) return
    const link = writeShareableView({ screen: 'Browse', query, kindFilter, fieldFilter, fundingFilter, openFilter, locationFilter, sort: sortFilter, opportunityId: selected.id }, window.location.href)
    try {
      await navigator.clipboard.writeText(new URL(link, window.location.origin).toString())
      setShareMessage('Link copied')
    } catch {
      setShareMessage('Copy the link from your address bar')
    }
  }
  const matchingReason = (item: Opportunity) => {
    const matchedField = researchFields.find(field => preferences.fields.includes(field.id) && item.fields.includes(field.id))
    if (matchedField) return `Matches ${matchedField.label}`
    const searchable = [item.title, item.summary, ...item.tags].map(value => value.toLowerCase())
    const matchedInterest = preferences.interests.find(interest => searchable.some(value => value.includes(interest.toLowerCase()) || interest.toLowerCase().includes(value)))
    if (matchedInterest) return `Related to ${matchedInterest}`
    return preferences.fields.length ? 'Explore beyond your selected fields' : 'Across heritage research'
  }
  const clearLocalData = () => {
    if (!window.confirm('Clear your saved preferences and shortlist from this browser? This does not affect public opportunity records.')) return
    if (interestSharing && catalogueMode === 'live') {
      const token = readInterestToken()
      for (const savedId of saved) void sendInterestMark(savedId, false, token)
    }
    setClearingLocal(true)
    setPreferences(defaultPreferences)
    setSaved([])
    setInterestSharing(null)
    removeLocalValue(interestConsentKey)
    setWizardStep(1)
    setScreen('Explore')
  }
  const downloadLocalData = () => {
    const exportData = { format: 'oppserve-local-data', version: 1, preferences, savedOpportunityIds: saved }
    const blobUrl = URL.createObjectURL(new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = blobUrl
    link.download = 'oppserve-local-data.json'
    link.hidden = true
    document.body.append(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1000)
  }
  const clearBrowseFilters = () => {
    setQuery('')
    setKindFilter('All opportunities')
    setFieldFilter('all')
    setFundingFilter('all')
    setOpenFilter('all')
    setLocationFilter('all')
    setSortFilter('deadline')
  }
  const togglePastDeadlines = () => {
    const opening = !pastDeadlinesOpen
    setPastDeadlinesOpen(opening)
    const today = discoveryClock.toISOString().slice(0, 10)
    if (!opening || (pastDeadlineCatalogueComplete && (catalogueMode !== 'live' || pastDeadlineCatalogueDate === today))) return
    setPastDeadlinesLoadError(false)
    setPastDeadlinesTruncated(false)
    if (catalogueMode !== 'live' && catalogueMode !== 'loading') {
      setPastDeadlineCatalogue(catalogue)
      setPastDeadlineCatalogueComplete(true)
      setPastDeadlinesAvailable(catalogue.opportunities.some(record => hasPassedDeadline(toOpportunityView(record, catalogue, opportunityTypeLabels), discoveryClock)))
    }
  }
  const browseDeadlines = () => { clearBrowseFilters(); setOpenFilter('open'); setScreen('Browse') }
  const browseSupport = () => { clearBrowseFilters(); setFundingFilter('confirmed'); setScreen('Browse') }
  const deadlineOpportunityIds = new Set(discoverySections.deadlines.map(item => item.id))
  const appearsInDeadlines = (item: Opportunity) => deadlineOpportunityIds.has(item.id) || discoverySections.deadlines.some(deadline => sameHomepageOpportunity(item, deadline))
  const pickedOpportunities = currentOpportunities.filter(item => !appearsInDeadlines(item)).slice(0, 3)
  const supportOpportunities = discoverySections.support.filter(item => !appearsInDeadlines(item))
  const picksAreShownInDeadlines = currentOpportunities.length > 0 && pickedOpportunities.length === 0 && currentOpportunities.some(appearsInDeadlines)
  const appliedFilterCount = [
    Boolean(query.trim()), kindFilter !== 'All opportunities', fieldFilter !== 'all',
    fundingFilter !== 'all', openFilter !== 'all', locationFilter !== 'all', sortFilter !== 'deadline',
  ].filter(Boolean).length
  const advancedFilterCount = [
    fundingFilter !== 'all', openFilter !== 'all', locationFilter !== 'all', sortFilter !== 'deadline',
  ].filter(Boolean).length

  if (import.meta.env.DEV && showOperationsPreview) {
    return <Suspense fallback={<main role="status" aria-live="polite">Loading preview…</main>}><OperationsPreview onBack={() => setShowOperationsPreview(false)} /></Suspense>
  }

  if (!preferences.completed) {
    return <main className="onboarding-shell">
      <header className="onboarding-brand"><Brand /></header>
      <div className="onboarding-layout">
        <section className="onboarding-copy">
          <h1>Make room for <em>good research.</em></h1>
          <div className="onboarding-art" aria-hidden="true"><div className="art-disc" /><div className="art-grid" /><div className="art-column"><i /><i /><i /><i /><b /></div><div className="art-sun" /><div className="art-caption">RESEARCH · EXCHANGE · DISCOVERY</div></div>
        </section>
        <section className="setup-card" aria-live="polite">
          <div className="setup-topline"><span>PERSONALISE YOUR VIEW</span><span>{wizardStep} <b>/</b> 2</span></div>
          <div className="progress-track"><i style={{ width: wizardStep === 1 ? '50%' : '100%' }} /></div>
          {wizardStep === 1 ? <>
            <div className="setup-step">STEP 01 · YOUR FIELD</div><h2>What kind of work<br />do you do?</h2><p className="setup-description">Choose every area that feels relevant. You can change this whenever you like.</p>
            <div className="field-grid">{researchFields.map(field => <button key={field.id} className={`field-choice ${preferences.fields.includes(field.id) ? 'is-selected' : ''}`} onClick={() => togglePreference('fields', field.id)} aria-pressed={preferences.fields.includes(field.id)}><span className="field-symbol"><Glyph>{field.icon}</Glyph></span><span>{field.label}</span><span className="check-dot">✓</span></button>)}</div>
            <div className="setup-actions"><button className="text-button" onClick={() => setWizardStep(2)}>I’m exploring / not sure yet</button><button className="primary-button" onClick={() => setWizardStep(2)}>Continue <Glyph className="glyph-compact">→</Glyph></button></div>
          </> : <>
            <div className="setup-step">STEP 02 · WHAT SPARKS YOUR INTEREST?</div><h2>What would you<br />like to discover?</h2><p className="setup-description">Pick a few themes and formats. We’ll use these to shape your first feed.</p>
            {suggestedInterests.length > 0 && <><div className="chip-label">{selectedFields.length ? 'SUGGESTED FROM YOUR FIELD' : 'CROSS-DISCIPLINARY STARTING POINTS'}</div><div className="choice-chips">{suggestedInterests.map(interest => <button key={interest} onClick={() => togglePreference('interests', interest)} className={preferences.interests.includes(interest) ? 'chip active' : 'chip'} aria-pressed={preferences.interests.includes(interest)}>{interest}<span>{preferences.interests.includes(interest) ? '✓' : '+'}</span></button>)}</div></>}
            <div className="chip-label type-label">SHOW ME</div><div className="choice-chips">{availableTypes.map(type => <button key={type} onClick={() => togglePreference('types', type)} className={preferences.types.includes(type) ? 'chip active' : 'chip'} aria-pressed={preferences.types.includes(type)}>{type}<span>{preferences.types.includes(type) ? '✓' : '+'}</span></button>)}</div>
            <div className="setup-actions"><button className="text-button" onClick={() => setWizardStep(1)}><Glyph className="glyph-compact">←</Glyph> Back</button><button className="primary-button" onClick={finishOnboarding}>Show my picks <Glyph className="glyph-compact">→</Glyph></button></div>
          </>}
        </section>
      </div>
      <footer className="onboarding-footer">
        <div className="onboarding-footer-brand">
          <span>OPPSERVE</span>
          <p>Public opportunities · Independent project</p>
        </div>
        <section className="onboarding-footer-data" aria-labelledby="onboarding-data-heading">
          <h2 id="onboarding-data-heading">Your local data</h2>
          <div className="onboarding-footer-actions">
            <button type="button" className="onboarding-export" onClick={downloadLocalData}>Download settings &amp; shortlist</button>
            <button type="button" className="onboarding-clear" onClick={clearLocalData}>Clear saved data</button>
            <button type="button" className="onboarding-export" onClick={() => { setPendingInterestSave(null); setShowInterestConsent(true) }}>Shared save counts: {interestSharing ? 'On' : 'Off'}</button>
          </div>
          <p className="local-storage-note">{localStorageAvailable ? 'Preferences stay on this device.' : 'Preferences last for this visit.'}</p>
        </section>
      </footer>
    </main>
  }

  return <div className="app-shell">
    <aside className="sidebar"><Brand /><div className="sidebar-label">YOUR SPACE</div><nav className="main-nav" aria-label="Main navigation">
      {navigationItems.map(item => <button key={item.screen} onClick={() => { setScreen(item.screen); setSelected(null); setSelectedId(null); if (item.screen !== 'Browse') clearBrowseFilters() }} className={`nav-item ${screen === item.screen ? 'active' : ''}`} aria-current={screen === item.screen ? 'page' : undefined}><Glyph>{item.icon}</Glyph>{item.label}{item.screen === 'Saved' && saved.length > 0 && <span className="nav-count">{saved.length}</span>}</button>)}
    </nav><div className="sidebar-rule" /><div className="sidebar-label">YOUR FOCUS</div><div className="focus-list">{selectedFields.length ? selectedFields.slice(0, 4).map(field => <span key={field.id}><i />{field.label}</span>) : <p>Explore across all fields</p>}</div><button className="edit-focus" onClick={editPreferences}>Edit my interests <Glyph className="glyph-compact">↗</Glyph></button><div className="sidebar-data"><div className="sidebar-label">YOUR DATA</div><button className="export-local-data" onClick={downloadLocalData}>Download a copy</button><button className="export-local-data" onClick={() => { setPendingInterestSave(null); setShowInterestConsent(true) }}>Shared save counts: {interestSharing ? 'On' : 'Off'}</button><button className="clear-local-data" onClick={clearLocalData}>Clear saved data</button><p className="local-storage-note">{localStorageAvailable ? 'Preferences stay on this device.' : 'Preferences last for this visit.'}</p></div><div className="sidebar-bottom"><div className="source-status"><span className="status-dot" /><div><b>Current opportunities</b><small>Source evidence included</small></div></div><span className="prototype-badge">EARLY PREVIEW</span></div></aside>
    <main className="main-content">
      <header className="topbar"><div className="mobile-brand"><Brand /></div><div className="breadcrumb">Discover <span>/</span> <b>{screen}</b></div><div className="topbar-right">{import.meta.env.DEV && <button className="dev-operations-link" onClick={() => setShowOperationsPreview(true)}>Operations preview</button>}<button className="alerts-open-button" aria-label="Set up personalized Telegram alerts" onClick={() => setShowTelegramAlerts(true)}><HeaderIcon kind="telegram" /><span>Telegram alerts</span></button><button className="avatar-button" aria-label="Edit interests" onClick={editPreferences}><HeaderIcon kind="interests" /></button></div></header>
      {interestSyncNotice && <div className="interest-sync-notice" role="status">{interestSyncNotice}</div>}
      <div className="content-wrap">
        {catalogueMode !== 'live' && catalogueMode !== 'loading' && <div className={`catalogue-notice notice-${catalogueMode}`} role="status" aria-live="polite">
          {catalogueMode === 'cached' ? `Saved public catalogue · last refreshed ${catalogueCachedAt ? formatSnapshotTime(catalogueCachedAt) : 'at an unknown time'}. This view may be out of date and is limited to the saved first page.` :
            catalogueMode === 'illustrative' ? 'Illustrative preview only · these fictional examples are not current opportunities.' : 'The opportunity catalogue is unavailable right now. No example opportunities are shown.'}
        </div>}
        {screen === 'Explore' && catalogueMode === 'live' && discoveryFailed && <div className="discovery-feed-warning" role="status">The curated feed could not be refreshed. These sections use records already loaded in this view.</div>}
        {screen === 'Explore' && catalogueMode === 'cached' && <div className="discovery-feed-warning" role="status">{discoveryCachedAt ? `Saved discovery feed · last refreshed ${formatSnapshotTime(discoveryCachedAt)}.` : 'Showing discovery sections from the saved catalogue page.'}</div>}
        {screen === 'Explore' && <>
          <section className="welcome-hero"><div className="welcome-text"><div className="eyebrow"><span className="eyebrow-line" /> RESEARCH OPPORTUNITIES</div><h1 ref={screenHeadingRef} tabIndex={-1}>Find your next<br /><em>research opportunity.</em></h1><p>Conferences, calls to publish, funding and fee support for heritage research.</p><button className="hero-link" onClick={() => setScreen('Browse')}>View all opportunities <Glyph className="glyph-compact">↗</Glyph></button></div><div className="hero-illustration" aria-hidden="true"><div className="hero-arch"/><div className="hero-orbit orbit-one"/><div className="hero-orbit orbit-two"/><div className="hero-sun"/><div className="hero-pillar p-one"/><div className="hero-pillar p-two"/><div className="hero-pillar p-three"/><div className="hero-stone"/><span className="hero-mark mark-a">✳</span><span className="hero-mark mark-b">◈</span></div></section>
          {discoverySections.deadlines.length > 0 && <DiscoverySection eyebrow="PLAN AHEAD" title="Deadlines coming up" description="Open calls with a confirmed or estimated deadline in the next 30 days." items={discoverySections.deadlines} actionLabel="See open calls" onAction={browseDeadlines} onOpen={openOpportunity} onSave={toggleSaved} savedIds={saved} interestCounts={interestCounts} />}
          <div className={`section-heading${discoverySections.deadlines.length > 0 ? ' section-heading-after-deadlines' : ''}`}><div><div className="eyebrow small-eyebrow"><span className="eyebrow-line" /> {preferences.fields.length ? 'FOR YOUR FIELD' : 'ACROSS HERITAGE RESEARCH'}</div><h2>Picked for you</h2></div><button className="quiet-link" onClick={() => setScreen('Browse')}>All opportunities <Glyph className="glyph-compact">→</Glyph></button></div>
          {preferences.fields.length > 0 && <div className="match-note"><Glyph>✳</Glyph><span>Shaped around <b>{selectedFields.map(field => field.label.split(' &')[0]).join(' · ')}</b> and your interests</span><button onClick={editPreferences}>Adjust</button></div>}
          {pickedOpportunities.length > 0 ? <div className="opportunity-grid">{pickedOpportunities.map((item, index) => <OpportunityCard key={item.id} item={item} index={index} saved={saved.includes(item.id)} interestCount={interestCounts.get(item.id) ?? item.interestCount} onSave={toggleSaved} onOpen={openOpportunity} reason={matchingReason(item)} />)}</div> : catalogueMode !== 'loading' && <div className="explore-empty-state" role="status">
            <span className="explore-empty-mark" aria-hidden="true"><Glyph>✳</Glyph></span>
            <div><h3>{picksAreShownInDeadlines ? 'Upcoming deadlines are listed in their section.' : currentOpportunities.length ? 'Nothing matches your current focus.' : pastDeadlineOpportunities.length ? 'The listed deadlines have passed.' : catalogue.opportunities.length ? 'Nothing matches your current focus.' : catalogueMode === 'live' ? 'More opportunities are coming soon.' : catalogueMode === 'unavailable' ? 'The opportunity catalogue is unavailable.' : 'No listings are available in this saved view.'}</h3>
              <p>{picksAreShownInDeadlines ? 'Each opportunity appears once on this page.' : currentOpportunities.length ? 'Try broadening your opportunity types or interests to see more of the catalogue.' : pastDeadlineOpportunities.length ? 'Past opportunities are kept in the reference section below.' : catalogue.opportunities.length ? 'Try broadening your opportunity types or interests to see more of the catalogue.' : catalogueMode === 'live' ? 'Listings appear here when opportunity details are available.' : catalogueMode === 'unavailable' ? 'Try again when the catalogue is reachable. Fictional examples are kept out of this view.' : 'Refresh the public catalogue when you are online to see current opportunities.'}</p></div>
            <button onClick={picksAreShownInDeadlines ? browseDeadlines : catalogue.opportunities.length ? editPreferences : () => setScreen('Browse')}>{picksAreShownInDeadlines ? 'See upcoming deadlines' : catalogue.opportunities.length ? 'Adjust my focus' : 'Browse the catalogue'} <Glyph className="glyph-compact">→</Glyph></button>
          </div>}
          <DiscoverySection eyebrow="SUPPORT FOR PARTICIPATION" title="Funding and fee support" description="Support is highlighted only when the source provides evidence for it." items={supportOpportunities} actionLabel="See available support" onAction={browseSupport} onOpen={openOpportunity} onSave={toggleSaved} savedIds={saved} interestCounts={interestCounts} />
          {showPastDeadlines && <section className={`past-deadlines-section${pastDeadlinesOpen ? ' is-open' : ''}`} aria-label="Past deadlines reference">
            <button className="past-deadlines-toggle" type="button" aria-expanded={pastDeadlinesOpen} onClick={togglePastDeadlines}>
              <span className="past-deadlines-title">Past deadlines</span>
              <span className="past-deadlines-hint">Reference only</span>
              {pastDeadlineCatalogue && <span className="past-deadlines-count">{pastDeadlineOpportunities.length}</span>}
              <svg className="past-deadlines-chevron" viewBox="0 0 20 20" aria-hidden="true"><path d="m5 7.5 5 5 5-5" /></svg>
            </button>
            {pastDeadlinesOpen && <div className="past-deadlines-content">
              <p className="past-deadlines-description">Earlier opportunities are sorted by the most recently passed deadline.</p>
              {pastDeadlinesLoading && <p className="past-deadlines-status" role="status">Loading past opportunities…</p>}
              {pastDeadlinesLoadError && <div className="past-deadlines-error" role="status"><span>Could not load the full past-deadline list.</span><button type="button" onClick={() => { setPastDeadlinesLoadError(false); setPastDeadlinesTruncated(false); setPastDeadlinesRetry(retry => retry + 1) }}>Try again</button></div>}
              {pastDeadlinesTruncated && <p className="past-deadlines-status" role="status">The list reached its maximum page limit; some older records may not be shown.</p>}
              {pastDeadlineOpportunities.length > 0 ? <div className="opportunity-grid past-deadlines-grid">{pastDeadlineOpportunities.map((item, index) => <OpportunityCard key={item.id} item={item} index={index} saved={saved.includes(item.id)} interestCount={interestCounts.get(item.id) ?? item.interestCount} onSave={toggleSaved} onOpen={openOpportunity} historical />)}</div> : !pastDeadlinesLoading && !pastDeadlinesLoadError && <p className="past-deadlines-status">There are no past deadlines to show yet.</p>}
            </div>}
          </section>}
        </>}
        {screen !== 'Explore' && <>
          <section className="listing-heading"><div className="eyebrow"><span className="eyebrow-line" /> THE OPPORTUNITY CATALOGUE</div><h1 ref={screenHeadingRef} tabIndex={-1}>{screen === 'Saved' ? <>Your saved<br /><em>opportunities.</em></> : <>All opportunities<br /><em>in one place.</em></>}</h1><p>{screen === 'Saved' ? 'Opportunities you’ve kept for later.' : 'Use a quick search or a few filters to narrow the catalogue.'}</p></section>
          <div className="browse-controls">
            <div className="browse-primary-controls">
              <label className="search-field"><Glyph>⌕</Glyph><input value={query} maxLength={100} onChange={event => setQuery(event.target.value)} placeholder="Search opportunities, topics or hosts" aria-label="Search opportunities" />{query && <button onClick={() => setQuery('')} aria-label="Clear search"><Glyph className="glyph-compact">×</Glyph></button>}</label>
              <div className="filter-select-wrap"><label htmlFor="kind-filter">TYPE</label><select id="kind-filter" aria-label="Filter by opportunity type" value={kindFilter} onChange={event => setKindFilter(event.target.value)}><option>All opportunities</option>{availableTypes.map(type => <option key={type}>{type}</option>)}</select></div>
              <div className="filter-select-wrap"><label htmlFor="field-filter">FIELD</label><select id="field-filter" aria-label="Filter by research field" value={fieldFilter} onChange={event => setFieldFilter(event.target.value)}><option value="all">All fields</option>{researchFields.map(field => <option key={field.id} value={field.id}>{field.label}</option>)}</select></div>
              <button className="filter-more-button" type="button" aria-expanded={showMoreFilters} aria-controls="browse-more-filters" onClick={() => setShowMoreFilters(value => !value)}>{showMoreFilters ? 'Fewer filters' : 'More filters'}{advancedFilterCount > 0 && <span className="filter-count-badge">{advancedFilterCount}</span>}<span aria-hidden="true">{showMoreFilters ? '−' : '+'}</span></button>
            </div>
            {showMoreFilters && <div className="browse-refinements" id="browse-more-filters">
              <div className="filter-select-wrap"><label htmlFor="support-filter">FUNDING & FEES</label><select id="support-filter" aria-label="Filter by funding and fee support" value={fundingFilter} onChange={event => setFundingFilter(event.target.value as NonNullable<CatalogueFilters['funding']>)}><option value="all">Any support status</option><option value="confirmed">Confirmed support</option><option value="not_found">No support located</option><option value="unclear">Unclear</option><option value="conflicting">Conflicting details</option><option value="not_applicable">Not applicable</option></select></div>
              <div className="filter-select-wrap"><label htmlFor="open-filter">STATUS</label><select id="open-filter" aria-label="Filter by opportunity status" value={openFilter} onChange={event => setOpenFilter(event.target.value as NonNullable<CatalogueFilters['openState']>)}><option value="all">Any status</option><option value="open">Open</option><option value="closed">Closed</option><option value="unknown">Unclear</option></select></div>
              <div className="filter-select-wrap"><label htmlFor="location-filter">LOCATION</label><select id="location-filter" aria-label="Filter by location format" value={locationFilter} onChange={event => setLocationFilter(event.target.value as NonNullable<CatalogueFilters['locationMode']>)}><option value="all">Any location</option><option value="in_person">In person</option><option value="online">Online</option><option value="hybrid">Hybrid</option><option value="unknown">Unclear</option></select></div>
              <div className="filter-select-wrap"><label htmlFor="sort-filter">SORT BY</label><select id="sort-filter" aria-label="Sort opportunities" value={sortFilter} onChange={event => setSortFilter(event.target.value as NonNullable<CatalogueFilters['sort']>)}><option value="deadline">Deadline</option><option value="freshness">Recently checked</option><option value="newest">Recently added</option><option value="title">Title</option></select></div>
              <span className="active-filter-count" aria-live="polite">{appliedFilterCount ? `${appliedFilterCount} refinements` : 'All opportunities'}</span>
              <button className="clear-filters" onClick={clearBrowseFilters} disabled={appliedFilterCount === 0}>Reset</button>
            </div>}
          </div>
          <div className="results-meta"><span>{browseLoading ? 'Searching the opportunity catalogue…' : `${visibleOpportunities.length} ${visibleOpportunities.length === 1 ? 'opportunity' : 'opportunities'} in this page${catalogueHasMore ? ' · more available below' : ''}`}</span><span>{catalogueMode === 'live' ? 'Current opportunities' : catalogueMode === 'cached' ? 'Saved public snapshot' : catalogueMode === 'illustrative' ? 'Fictional preview records' : 'No catalogue records'}</span></div>
          {browseLoading ? <div className="empty-state browse-state"><Glyph>⌕</Glyph><h2>Looking through the catalogue</h2><p>Applying your refinements to current opportunities.</p></div> : browseFailed ? <div className="empty-state browse-state"><Glyph>!</Glyph><h2>Couldn’t load this catalogue view.</h2><p>Your filters remain in this browser. Try the request again.</p><button className="outline-button" onClick={() => setBrowseRetry(value => value + 1)}>Try again <Glyph className="glyph-compact">↻</Glyph></button></div> : visibleOpportunities.length ? <div className="browse-list">{visibleOpportunities.map((item, index) => <OpportunityCard key={item.id} item={item} index={index} saved={saved.includes(item.id)} interestCount={interestCounts.get(item.id) ?? item.interestCount} onSave={toggleSaved} onOpen={openOpportunity} compact historical={hasPassedDeadline(item, discoveryClock)} />)}</div> : <div className="empty-state"><Glyph>⌕</Glyph><h2>{screen === 'Saved' ? 'Your shortlist is still open.' : 'Nothing in this view yet.'}</h2><p>{screen === 'Saved' ? 'Save an opportunity to keep it close.' : catalogueHasMore ? 'No matches on this page. Load more to continue through the filtered results, or adjust your refinements.' : 'Try a different search or adjust your refinements.'}</p><button className="outline-button" onClick={() => { clearBrowseFilters(); if (screen === 'Saved') setScreen('Explore') }}>Reset refinements <Glyph className="glyph-compact">→</Glyph></button></div>}
          {screen === 'Browse' && catalogueHasMore && !browseLoading && !browseFailed && <div className="catalogue-more"><button className="outline-button" onClick={loadMoreCatalogue} disabled={catalogueLoadingMore}>{catalogueLoadingMore ? 'Loading…' : 'Load more opportunities'} <span>↓</span></button>{loadMoreFailed && <p role="status">Could not load the next page. You can try again.</p>}</div>}
        </>}
        <footer className="page-footer"><span>OPPSERVE <b>·</b> EARLY PREVIEW</span><span>{catalogueMode === 'live' ? 'Listings include source evidence. Confirm current dates and terms with the organizer.' : catalogueMode === 'cached' ? 'Saved catalogue snapshot. Confirm current dates and terms with the organizer.' : catalogueMode === 'illustrative' ? 'Fictional examples; live listings are not connected.' : 'Catalogue records are not available right now.'}</span></footer>
      </div>
    </main>
    {selected && selected.id === selectedId && <OpportunityDetail item={selected} saved={saved.includes(selected.id)} interestCount={interestCounts.get(selected.id) ?? selected.interestCount} onSave={() => toggleSaved(selected.id)} onShare={copyOpportunityLink} shareMessage={shareMessage} onClose={() => { setSelected(null); setSelectedId(null); setShareMessage('') }} />}
    {showInterestConsent && <InterestSharingConsent sharing={interestSharing} hasPendingSave={pendingInterestSave !== null} onChoose={resolveInterestConsent} onClose={() => { setShowInterestConsent(false); setPendingInterestSave(null) }} />}
    {showTelegramAlerts && <Suspense fallback={null}><TelegramAlerts fields={researchFields} selected={preferences.alertCategories} onChange={updateAlertCategories} onClose={() => setShowTelegramAlerts(false)} /></Suspense>}
    <nav className="mobile-nav" aria-label="Main navigation">{navigationItems.map(item => <button key={item.screen} onClick={() => { setScreen(item.screen); setSelected(null); setSelectedId(null); if (item.screen !== 'Browse') clearBrowseFilters() }} className={screen === item.screen ? 'active' : ''} aria-current={screen === item.screen ? 'page' : undefined}><Glyph>{item.icon}</Glyph><span>{item.label}</span></button>)}</nav>
  </div>
}

function Brand() { return <div className="brand"><BrandMark className="brand-mark" /><span className="brand-name">OPP<b>SERVE</b></span></div> }

function DiscoverySection({ eyebrow, title, description, items, actionLabel, onAction, onOpen, onSave, savedIds, interestCounts }: {
  eyebrow: string
  title: string
  description: string
  items: Opportunity[]
  actionLabel: string
  onAction: () => void
  onOpen: (item: Opportunity) => void
  onSave: (id: string) => void
  savedIds: string[]
  interestCounts: Map<string, number>
}) {
  if (!items.length) return null
  return <>
    {eyebrow === 'SUPPORT FOR PARTICIPATION' && <div className="discovery-purpose-divider" aria-hidden="true"><span /><i /><span /></div>}
    <section className={`discovery-section ${eyebrow === 'SUPPORT FOR PARTICIPATION' ? 'discovery-section-support' : ''}`}>
      <header className="discovery-section-heading">
        <div><span className="strip-kicker">{eyebrow}</span><h2>{title}</h2><p>{description}</p></div>
        <button className="quiet-link" onClick={onAction}>{actionLabel} <Glyph className="glyph-compact">→</Glyph></button>
      </header>
      <div className="opportunity-grid">{items.map((item, index) => <OpportunityCard key={item.id} item={item} index={index} saved={savedIds.includes(item.id)} interestCount={interestCounts.get(item.id) ?? item.interestCount} onSave={onSave} onOpen={onOpen} />)}</div>
    </section>
  </>
}

function formatOpportunityDate(value: string) {
  const exactDate = value.match(/^(?:AI proposed )?(\d{4}-\d{2}-\d{2})(?:; verify source)?$/)?.[1]
  if (!exactDate) return value
  const parsed = new Date(`${exactDate}T00:00:00Z`)
  return Number.isNaN(parsed.getTime()) ? value : new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(parsed)
}

function sameHomepageOpportunity(left: Opportunity, right: Opportunity) {
  if (left.id === right.id) return true

  const normalize = (value: string) => value.toLowerCase()
    .replace(/\b\d{4}\b/g, ' ')
    .replace(/\b(call for papers|call for abstracts|abstract submissions?|application|opportunity)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
  const leftTitle = normalize(left.title)
  const rightTitle = normalize(right.title)
  if (!leftTitle || !rightTitle) return false
  const leftTokens = leftTitle.split(' ').filter(token => token.length > 1)
  const rightTokens = rightTitle.split(' ').filter(token => token.length > 1)
  const sharedTokens = new Set(leftTokens.filter(token => rightTokens.includes(token)))
  const years = (title: string): string[] => title.match(/\b20\d{2}\b/g) ?? []
  const leftYears = years(left.title)
  const rightYears = years(right.title)
  if (leftYears.length && rightYears.length && leftYears.some(year => !rightYears.includes(year))) return false
  const titlesMatch = leftTitle === rightTitle || (Math.min(leftTokens.length, rightTokens.length) >= 3 &&
    sharedTokens.size / Math.min(leftTokens.length, rightTokens.length) >= 0.8)
  if (!titlesMatch) return false

  const eventDate = (item: Opportunity) => item.date.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0] ?? null
  const leftEventDate = eventDate(left)
  const rightEventDate = eventDate(right)
  const deadlinesConflict = Boolean(left.deadlineSort && right.deadlineSort && left.deadlineSort !== right.deadlineSort)
  const eventsConflict = Boolean(leftEventDate && rightEventDate && leftEventDate !== rightEventDate)
  if (deadlinesConflict || eventsConflict) return false
  const sharedDate = Boolean(left.deadlineSort && left.deadlineSort === right.deadlineSort) ||
    Boolean(leftEventDate && leftEventDate === rightEventDate)
  const pagePaths = (item: Opportunity) => item.evidenceLinks.map(link => {
    try {
      const page = new URL(link.url)
      return `${page.hostname.toLowerCase().replace(/^www\./, '')}${page.pathname.replace(/\/$/, '')}`
    } catch { return '' }
  }).filter(Boolean)
  const leftPages = new Set(pagePaths(left))
  const sharedPage = pagePaths(right).some(path => leftPages.has(path))
  const domains = (item: Opportunity) => new Set(item.evidenceLinks.map(link => {
    try { return new URL(link.url).hostname.toLowerCase().replace(/^www\./, '') } catch { return '' }
  }).filter(Boolean))
  const leftDomains = domains(left)
  const sharedDomain = [...domains(right)].some(domain => leftDomains.has(domain))
  const sameOrganizer = normalize(left.host) === normalize(right.host)
  return sharedDate || sharedPage || (sharedDomain && sameOrganizer)
}

function OpportunityCard({ item, index, saved, interestCount, onSave, onOpen, compact = false, reason, historical = false }: { item: Opportunity; index: number; saved: boolean; interestCount: number; onSave: (id: string) => void; onOpen: (item: Opportunity) => void; compact?: boolean; reason?: string; historical?: boolean }) {
  const [summaryExpanded, setSummaryExpanded] = useState(false)
  const cardSummaryLimit = 260
  const needsSummaryToggle = item.summary.length > cardSummaryLimit
  const summaryPreview = needsSummaryToggle
    ? `${item.summary.slice(0, cardSummaryLimit).replace(/\s+\S*$/, '').trimEnd()}…`
    : item.summary
  const openingDate = item.summary.match(/^Applications expected to open (\d{4}-\d{2}-\d{2})\b/)?.[1]
  const [todayLabel] = useState(() => {
    const today = new Date()
    return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  })
  const opensLater = item.openState === 'unknown' && Boolean(openingDate && openingDate > todayLabel)
  const openingUnconfirmed = item.openState === 'unknown' && Boolean(openingDate && openingDate <= todayLabel)
  const availabilityLabel = historical ? 'Deadline passed' : openingUnconfirmed ? 'Opening unconfirmed' : item.openState === 'open' ? 'Open' : item.openState === 'closed' ? 'Closed' : opensLater ? 'Opens later' : null
  const availabilityClass = historical ? 'deadline-passed' : openingUnconfirmed ? 'opening-unconfirmed' : opensLater ? 'opening-later' : item.openState
  const markedDate = item.deadline !== 'Not available'
    ? { value: item.deadline, kind: 'Submission deadline' }
    : item.date !== 'Not available' ? { value: item.date, kind: 'Event date' } : null
  const sourceLogos = item.sources.filter(source => source.logoUrl)
  const checkedDate = item.checkedAt ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(item.checkedAt)) : null
  return <article className={`opportunity-card ${compact ? 'compact-card' : ''} ${historical ? 'past-deadline-card' : ''}`} style={{ animationDelay: `${index * 70}ms` }}>
    <div className="card-top"><div className="card-labels"><span className={`kind-tag kind-${item.kind.toLowerCase()}`}><i />{item.typeLabel}</span>{availabilityLabel && <span className={`availability-tag availability-${availabilityClass}`}>{availabilityLabel}</span>}{item.recordMode === 'verified' && item.sourceTrust === 'trusted' && <span className="source-trust-tag source-trust-trusted">Trusted source</span>}</div><div className="save-control"><button className={`save-button ${saved ? 'saved' : ''}`} aria-label={saved ? 'Remove from saved opportunities' : 'Save opportunity'} aria-pressed={saved} onClick={() => onSave(item.id)}><Glyph>{saved ? '♥' : '♡'}</Glyph></button>{item.recordMode === 'verified' && interestCount > 0 && <span className="interest-count" title={`${interestCount} shared saves`}>{interestCount} saved</span>}</div></div>
    <div className="card-content">
      <button className="card-main" onClick={() => onOpen(item)}><span className="card-host">{item.host}</span><h3>{item.title}{item.adminVerified && <AdminVerifiedBadge />}</h3></button>
      <div className="card-summary-wrap">
        {sourceLogos.length > 0 && <span className="card-source-logos card-source-logo-slot">{sourceLogos.map(source => <SourceLogo key={source.logoUrl} className="card-source-logo" src={source.logoUrl ?? ''} alt="" title={source.name} loading="lazy" referrerPolicy="no-referrer" onError={event => { event.currentTarget.hidden = true }} />)}</span>}
        <p className="card-summary">{summaryExpanded ? item.summary : summaryPreview}{needsSummaryToggle && <> <button className="card-summary-toggle" type="button" aria-expanded={summaryExpanded} onClick={event => { event.stopPropagation(); setSummaryExpanded(value => !value) }}>{summaryExpanded ? 'Show less' : 'Show more'}</button></>}</p>
      </div>
    </div>
    {reason && <div className="card-match"><Glyph>✳</Glyph>{reason}</div>}
    <div className="card-tags">{item.tags.slice(0, compact ? 4 : 3).map(tag => <span key={tag}>{tag}</span>)}</div>
    <div className="card-bottom"><div className="card-date"><span className="date-label">Mark the Date</span><b className="card-date-value">{markedDate && (item.adminVerified ? <span className="date-provenance date-provenance-confirmed" role="img" aria-label="Confirmed" title="Confirmed"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m4.5 10.2 3.4 3.4 7.6-7.6" /></svg></span> : <span className="date-provenance date-provenance-ai" role="img" aria-label="AI" title="AI suggested">AI</span>)}{formatOpportunityDate(markedDate?.value ?? 'Not available')}</b>{markedDate && <small className="card-date-kind">{markedDate.kind}</small>}</div>{(item.costSupportLabel || checkedDate) && <div className="card-bottom-meta">{item.costSupportLabel && <div className="funding-mini cost-support-label"><span className="funding-dot funding-confirmed" />{item.costSupportLabel}</div>}{checkedDate && <small className="card-checked-date">Last checked <time dateTime={item.checkedAt ?? undefined}>{checkedDate}</time></small>}</div>}</div>
  </article>
}

function OpportunityDetail({ item, saved, interestCount, onSave, onShare, shareMessage, onClose }: { item: Opportunity; saved: boolean; interestCount: number; onSave: () => void; onShare: () => void; shareMessage: string; onClose: () => void }) {
  const dialogRef = useModalFocus(onClose)

  useEffect(() => {
    const previousBodyOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = previousBodyOverflow }
  }, [])

  const checkedDate = item.checkedAt ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(item.checkedAt)) : null
  const detailFacts = [
    ['WHEN', item.date],
    ['DEADLINE', item.deadline],
    ['WHERE', item.location],
    ['FORMAT', item.format],
  ].filter(([, value]) => value && value !== 'Not available')
  const hasEligibilityOrCost = item.eligibility !== 'Not available' || item.costLabel !== 'Not available' || item.costSummary !== 'Not available'
  const hasFundingDetails = item.costSupportLabel !== null && item.support !== 'Not available'
  const sourceLogos = item.sources.filter(source => source.logoUrl)
  const mainSourceLink = item.evidenceLinks.find(link => link.fieldPath === 'title' && link.authorityRole === 'primary')
    ?? item.evidenceLinks.find(link => link.authorityRole === 'primary')
    ?? item.evidenceLinks.find(link => link.fieldPath === 'title')
    ?? item.evidenceLinks[0]

  return <div className="detail-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
    <aside ref={dialogRef} className="detail-panel" role="dialog" tabIndex={-1} aria-modal="true" aria-labelledby="detail-title">
      <header className="detail-header">
        <button className="close-button" type="button" onClick={onClose} aria-label="Close opportunity details"><Glyph className="glyph-compact">×</Glyph></button>
        <Brand />
      </header>
      <div className="detail-content">
        <span className={`kind-tag kind-${item.kind.toLowerCase()}`}><i />{item.typeLabel}</span>
        <div className="eyebrow detail-eyebrow"><span className="eyebrow-line" /> OPPORTUNITY DETAILS</div>
        <h2 id="detail-title">{item.title}{item.adminVerified && <AdminVerifiedBadge />}</h2>
        {item.recordMode === 'verified' && item.sourceTrust === 'trusted' && <p className="source-trust-note source-trust-note-trusted">The linked source is on Oppserve’s trusted-source list.</p>}
        <p className="detail-host"><span>{item.host}</span>{sourceLogos.length > 0 && <span className="detail-source-logos">{sourceLogos.map(source => <SourceLogo key={source.logoUrl} className="detail-source-logo" src={source.logoUrl ?? ''} alt="" title={source.name} loading="lazy" referrerPolicy="no-referrer" onError={event => { event.currentTarget.hidden = true }} />)}</span>}</p>
        <p className="detail-summary">{item.summary}</p>
        {detailFacts.length > 0 && <div className="detail-facts">
          {detailFacts.map(([label, value]) => <div key={label}><span>{label}</span><b>{(label === 'WHEN' || label === 'DEADLINE') && value.startsWith('AI proposed ') && <span className="date-provenance date-provenance-ai" role="img" aria-label="AI" title="AI suggested">AI</span>}{formatOpportunityDate(value)}</b></div>)}
        </div>}
        {hasEligibilityOrCost && <section className="participation-panel" aria-label="Eligibility and fees">
          {item.eligibility !== 'Not available' && <div><span>ELIGIBILITY</span><b>{item.eligibility}</b></div>}
          {(item.costLabel !== 'Not available' || item.costSummary !== 'Not available') && <div><span>FEES</span>{item.costLabel !== 'Not available' && <b>{item.costLabel}</b>}{item.costSummary !== 'Not available' && <p>{item.costSummary}</p>}</div>}
        </section>}
        {hasFundingDetails && <section className="funding-panel" aria-label="Funding and participation support">
          <div className="funding-heading">
            <span className={`funding-dot funding-${item.funding.toLowerCase().replace(' ', '-')}`} />
            <div><span>FUNDING & PARTICIPATION</span><b>{item.costSupportLabel}</b></div>
          </div>
          <p>{item.support}</p>
        </section>}
        <section className="evidence-panel" aria-label="Sources and evidence">
          <div className="evidence-title"><Glyph>◉</Glyph><span>SOURCES AND EVIDENCE</span></div>
          <p>{item.evidence}</p>
          <small className="detail-source-check">
            {checkedDate ? <>Source pages last checked: <time dateTime={item.checkedAt ?? undefined}>{checkedDate}</time>.</> : item.recordMode === 'illustrative' ? 'No live source check was made for this example.' : 'No source-check date is available.'}
          </small>
          {item.recordMode === 'illustrative' ? <>
            <a href="#source-note" onClick={event => event.preventDefault()}>{item.source} <Glyph className="glyph-compact">↗</Glyph></a>
            <small id="source-note">Example only. These references are fictional, not live source pages.</small>
          </> : <>
            {mainSourceLink && <a className="source-open-link" href={mainSourceLink.url} target="_blank" rel="noopener noreferrer" aria-label={`Open source link: ${mainSourceLink.sourceName}`} title={mainSourceLink.sourceName}>
              <span>Open Link</span><Glyph className="glyph-compact">↗</Glyph>
            </a>}
            <div className="evidence-link-list">
            {item.evidenceLinks.map(link => <a key={`${link.url}-${link.fieldPath}`} href={link.url} target="_blank" rel="noopener noreferrer">
              <span className="evidence-link-copy"><strong>{evidenceFieldLabel(link.fieldPath)}</strong><small>{link.sourceName} · {evidencePageTypeLabel(link.authorityRole)}</small></span><Glyph className="glyph-compact">↗</Glyph>
            </a>)}
            </div>
          </>}
        </section>
        <div className="detail-tags">{item.tags.map(tag => <span key={tag}>{tag}</span>)}</div>
        <div className="detail-actions">
          <button className={`primary-button detail-save ${saved ? 'is-saved' : ''}`} type="button" onClick={onSave}>
            <span className="detail-save-label">{saved ? 'Saved to your shortlist' : 'Save this opportunity'}</span> {item.recordMode === 'verified' && <span className="detail-interest-count">{interestCount} saved</span>} <Glyph className="glyph-compact">{saved ? '♥' : '♡'}</Glyph>
          </button>
          <button className="share-opportunity-button" type="button" onClick={onShare}><Glyph>↗</Glyph> Copy share link</button>
          <span className="share-message" aria-live="polite">{shareMessage}</span>
        </div>
      </div>
    </aside>
  </div>
}

function AdminVerifiedBadge() {
  return <span className="admin-verified-badge" aria-label="Notable opportunity" title="Highlighted for its research relevance"><svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="9" /><path d="m5.7 10.2 2.8 2.7 5.8-6" /></svg></span>
}

function InterestSharingConsent({ sharing, hasPendingSave, onChoose, onClose }: { sharing: boolean | null; hasPendingSave: boolean; onChoose: (share: boolean) => void; onClose: () => void }) {
  const dialogRef = useModalFocus(onClose)
  return <div className="interest-consent-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
    <section ref={dialogRef} className="interest-consent-panel" tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="interest-consent-title">
      <button type="button" className="interest-consent-close" onClick={onClose} aria-label="Close"><Glyph className="glyph-compact">×</Glyph></button>
      <span className="eyebrow">{hasPendingSave ? 'YOUR SAVE' : 'PRIVACY SETTING'}</span>
      <h2 id="interest-consent-title">{hasPendingSave ? 'Keep it private or count it?' : 'Share saves in public counts?'}</h2>
      <p>Your shortlist stays on this device. If you choose shared counts, Oppserve receives the opportunity ID and a random device token so repeat saves count once. It does not receive your name, account, interests, or full shortlist.</p>
      <div className="interest-consent-actions">
        {hasPendingSave ? <><button type="button" className="outline-button" onClick={() => onChoose(false)}>Save privately</button><button type="button" className="primary-button" onClick={() => onChoose(true)}>Save &amp; count anonymously</button></> : <><button type="button" className="outline-button" onClick={() => onChoose(false)}>{sharing ? 'Turn off shared counts' : 'Keep shared counts off'}</button><button type="button" className="primary-button" onClick={() => onChoose(true)}>{sharing ? 'Keep shared counts on' : 'Turn on shared counts'}</button></>}
      </div>
      <small>Counts represent current shared saves, not verified unique people or endorsement.</small>
    </section>
  </div>
}

export default App
