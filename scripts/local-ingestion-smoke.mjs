import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { getPlatformProxy } from 'wrangler'
import { localMigrationCount } from './local-smoke-utils.mjs'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const runtimeTemp = resolve(projectRoot, '.wrangler', 'runtime-tmp')
mkdirSync(runtimeTemp, { recursive: true })
for (const key of ['TEMP', 'TMP', 'TMPDIR', 'LOCALAPPDATA']) process.env[key] = runtimeTemp

const stateDirectory = resolve(runtimeTemp, `ingestion-smoke-${crypto.randomUUID()}`)
const baseUrl = 'https://local.test'
const baseTime = new Date()
const isoTime = baseTime.toISOString().replace(/\.\d{3}Z$/, 'Z')
const syntheticAdminId = '00000000-0000-4000-8000-000000000301'
const syntheticAdminSubject = '00000000-0000-4000-8000-000000000302'
const syntheticEditorId = '00000000-0000-4000-8000-000000000303'
const syntheticEditorSubject = '00000000-0000-4000-8000-000000000304'
const allowSourceId = 'local-ingestion-allow'
const blockedSourceId = 'local-ingestion-blocked'
const redirectSourceId = 'local-ingestion-redirect'
const log = message => console.log(`[local ingestion smoke] ${message}`)

function feedBody() {
  return `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>LOCAL SYNTHETIC FEED</title>
      <item><guid>local-call-001</guid><title>LOCAL TEST — Heritage conservation research call</title>
        <link>https://allowed.example.org/calls/conservation</link>
        <description>LOCAL FIXTURE ONLY. Synthetic feed item used to validate safe collection and review-only persistence.</description>
      </item>
      <item><guid>local-call-002</guid><title>LOCAL TEST — Museum documentation workshop</title>
        <link>https://allowed.example.org/calls/documentation</link>
        <description>LOCAL FIXTURE ONLY. Synthetic feed item used to validate duplicate handling.</description>
      </item>
    </channel></rss>`
}

function syntheticFetcher(calls) {
  return async input => {
    const url = input instanceof URL ? input : new URL(String(input))
    calls.push(url.href)
    if (url.pathname === '/robots.txt') {
      const disallowed = url.hostname === 'blocked.example.org'
      const body = disallowed
        ? 'User-agent: OppserveBot\nDisallow: /feeds/\n'
        : 'User-agent: OppserveBot\nAllow: /feeds/\n'
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
    }
    if (['allowed.example.org', 'workflow.example.org'].includes(url.hostname) && url.pathname === '/feeds/calls.xml') {
      return new Response(feedBody(), { status: 200, headers: { 'Content-Type': 'application/rss+xml; charset=utf-8' } })
    }
    if (url.hostname === 'blocked.example.org' && url.pathname === '/feeds/calls.xml') {
      throw new Error('A robots-disallowed feed must never be requested')
    }
    if (url.hostname === 'redirect.example.org' && url.pathname === '/feeds/calls.xml') {
      return new Response(null, { status: 302, headers: { Location: 'https://outside.example.net/calls.xml' } })
    }
    throw new Error(`Unexpected or unapproved fetch: ${url.href}`)
  }
}

function makeRequest(path, { method = 'GET', body } = {}) {
  const url = new URL(path, baseUrl)
  const headers = new Headers({ origin: url.origin })
  if (body !== undefined) headers.set('content-type', 'application/json')
  return new Request(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

async function expectStatus(response, status, label) {
  const body = await response.json()
  assert.equal(response.status, status, `${label}: expected HTTP ${status}; received ${response.status}: ${JSON.stringify(body)}`)
  return body
}

async function main() {
  assert.ok(stateDirectory.startsWith(`${runtimeTemp}${sep}`), 'disposable D1 state stays within the ignored runtime folder')
  assert.match(stateDirectory.split(sep).at(-1), /^ingestion-smoke-[0-9a-f-]{36}$/)
  let platform
  let vite
  try {
    const migration = spawnSync(process.execPath, [
      resolve(projectRoot, 'scripts', 'run-local-runtime.mjs'), 'wrangler',
      'd1', 'migrations', 'apply', 'oppserve-local', '--local',
      '--persist-to', stateDirectory, '--config', 'wrangler.local.jsonc',
    ], { cwd: projectRoot, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    if (migration.error) throw migration.error
    if (migration.status !== 0) {
      console.error(migration.stdout, migration.stderr)
      throw new Error('Migrations failed on disposable local D1')
    }

    platform = await getPlatformProxy({
      configPath: resolve(projectRoot, 'wrangler.local.jsonc'),
      envFiles: [],
      persist: { path: resolve(stateDirectory, 'v3') },
      remoteBindings: false,
    })
    vite = await createServer({ configFile: false, root: projectRoot, logLevel: 'error', server: { middlewareMode: true }, appType: 'custom' })
    const db = platform.env.CATALOGUE_DB
    assert.ok(db, 'local D1 binding is available')
    const migrations = await db.prepare('SELECT COUNT(*) AS count FROM d1_migrations').first()
    assert.equal(migrations.count, localMigrationCount(projectRoot))
    const { collectConfiguredSource } = await vite.ssrLoadModule('/worker/ingestion/collect-source.ts')
    const { runScheduledSourceSweep } = await vite.ssrLoadModule('/worker/ingestion/scheduler.ts')
    const { handleEditorialCandidatesRequest } = await vite.ssrLoadModule('/worker/editorial/routes.ts')
    const { handleSourceRegistryRequest } = await vite.ssrLoadModule('/worker/editorial/source-registry.ts')
    const { handleSourcePolicyRequest } = await vite.ssrLoadModule('/worker/editorial/source-policy-route.ts')
    const { handleManualSourceCollectionRequest } = await vite.ssrLoadModule('/worker/editorial/manual-source-collection-route.ts')
    const { handleCatalogueRequest } = await vite.ssrLoadModule('/worker/catalogue-api.ts')
    const { validateCatalogueBundle } = await vite.ssrLoadModule('/src/domain/opportunity.ts')
    const { reserveSourceScan, settleSourceScan } = await vite.ssrLoadModule('/worker/ingestion/source-scan-budget.ts')
    const env = { CATALOGUE_DB: db, SOURCE_COLLECTION_ENABLED: 'enabled', SOURCE_SCAN_DAILY_BUDGET: '2' }
    const adminAccess = { getIdentity: async () => ({ user_uuid: syntheticAdminSubject }) }
    const editorAccess = { getIdentity: async () => ({ user_uuid: syntheticEditorSubject }) }
    const sources = [
      [allowSourceId, 'allowed.example.org', 'rss', 'aggregator_newsletter'],
      [blockedSourceId, 'blocked.example.org', 'rss', 'professional_association'],
      [redirectSourceId, 'redirect.example.org', 'rss', 'professional_association'],
    ]
    // Migrations seed real review sources; keep this scheduler fixture limited
    // to its three synthetic sources so it never attempts a real network fetch.
    await db.batch([
      db.prepare('UPDATE sources SET enabled = 0'),
      db.prepare('UPDATE source_collection_policies SET enabled = 0'),
    ])
    await db.batch([
      db.prepare(`INSERT INTO staff_access
        (staff_principal_id, identity_provider, provider_subject, role, active, created_at)
        VALUES (?, 'cloudflare.access', ?, 'administrator', 1, ?)`)
        .bind(syntheticAdminId, syntheticAdminSubject, isoTime),
      db.prepare(`INSERT INTO staff_access
        (staff_principal_id, identity_provider, provider_subject, role, active, created_at)
        VALUES (?, 'cloudflare.access', ?, 'editor', 1, ?)`)
        .bind(syntheticEditorId, syntheticEditorSubject, isoTime),
      db.prepare(`INSERT INTO operational_feature_controls (feature_key, enabled, updated_by, updated_at)
        VALUES ('source_collection', 1, ?, ?)`)
        .bind(syntheticAdminId, isoTime),
      ...sources.flatMap(([sourceId, hostname, _fetchKind, sourceCategory]) => [
        db.prepare(`INSERT INTO sources
          (source_id, name, homepage_url, trust_state, added_by, enabled, created_at, source_category)
          VALUES (?, ?, ?, 'trusted', 'editor', 1, ?, ?)`)
          .bind(sourceId, `Synthetic ${hostname} source`, `https://${hostname}`, isoTime, sourceCategory),
        db.prepare(`INSERT INTO source_collection_policies
          (source_id, collection_url, fetch_kind, cadence_minutes, timeout_ms, max_response_bytes, max_redirects,
           enabled, robots_reviewed_at, policy_reviewed_at)
          VALUES (?, ?, ?, 1440, 5000, 100000, 1, 1, ?, ?)`)
          .bind(sourceId, `https://${hostname}/feeds/calls.xml`, 'rss', isoTime, isoTime),
        db.prepare('INSERT INTO source_allowed_hosts (source_id, hostname) VALUES (?, ?)').bind(sourceId, hostname),
        db.prepare('INSERT INTO source_allowed_paths (source_id, path_prefix) VALUES (?, ?)').bind(sourceId, '/feeds/'),
        db.prepare('INSERT INTO source_robots_allowed_paths (source_id, path_prefix) VALUES (?, ?)')
          .bind(sourceId, '/feeds/'),
      ]),
    ])

    const disabledCalls = []
    const disabled = await runScheduledSourceSweep({ ...env, SOURCE_COLLECTION_ENABLED: undefined }, baseTime,
      async (_environment, _sourceId) => { disabledCalls.push('unexpected'); return { ok: true, runId: 'nope', discovered: 0, added: 0, duplicate: 0, skipped: 0 } })
    assert.deepEqual(disabled, { state: 'disabled' })
    assert.equal(disabledCalls.length, 0)

    const calls = []
    const fetcher = syntheticFetcher(calls)
    const sweep = await runScheduledSourceSweep(env, baseTime,
      (environment, sourceId) => collectConfiguredSource(environment, sourceId, fetcher, { allowEarlyRun: true }))
    const budgetSnapshot = await db.prepare('SELECT daily_budget_scans, used_scans, reserved_scans FROM source_scan_budget_windows').first()
    assert.deepEqual(sweep, { state: 'protected', selected: 1, succeeded: 1, failed: 0, deferred: 2 })
    const requestedOutsideHost = calls.some(value => new URL(value).hostname === 'outside.example.net')
    assert.equal(requestedOutsideHost, false, 'external redirect destination is never fetched')
    assert.equal(calls.some(value => value === 'https://blocked.example.org/feeds/calls.xml'), false,
      'robots-disallowed feed path is never fetched')
    assert.equal(calls.some(value => value === 'https://redirect.example.org/feeds/calls.xml'), false,
      'scan budget defers the third source before any request')
    log('deployment/admin gates and 70% scan protection deferred two due sources after one scan')

    const blockedCalls = []
    const blockedResult = await collectConfiguredSource(env, blockedSourceId, syntheticFetcher(blockedCalls), { allowEarlyRun: true })
    assert.equal(blockedResult.ok, false)
    assert.equal(blockedResult.reason, 'robots_disallowed')
    assert.equal(blockedCalls.some(value => value === 'https://blocked.example.org/feeds/calls.xml'), false)

    const redirectCalls = []
    const redirectResult = await collectConfiguredSource(env, redirectSourceId, syntheticFetcher(redirectCalls), { allowEarlyRun: true })
    assert.equal(redirectResult.ok, false)
    assert.equal(redirectResult.reason, 'url_rejected')
    assert.equal(redirectCalls.some(value => new URL(value).hostname === 'outside.example.net'), false)
    log('robots rules block disallowed paths and redirects never escape the approved host list')

    const allowedCandidates = await db.prepare(`SELECT candidate_id, source_id, source_page_url, item_url, title, excerpt, parser_kind, review_state
      FROM source_candidates WHERE source_id = ? ORDER BY title`).bind(allowSourceId).all()
    assert.equal(allowedCandidates.results.length, 2)
    assert.ok(allowedCandidates.results.every(item => item.review_state === 'needs_review' && item.parser_kind === 'rss'))
    assert.ok(allowedCandidates.results.every(item => item.source_page_url === 'https://allowed.example.org/feeds/calls.xml'))
    assert.ok(allowedCandidates.results.every(item => item.excerpt.includes('LOCAL FIXTURE ONLY')))
    const published = await db.prepare("SELECT COUNT(*) AS count FROM opportunities WHERE editorial_state = 'published'").first()
    assert.equal(published.count, 0, 'feed candidates never publish automatically')

    const duplicateCalls = []
    const repeated = await collectConfiguredSource(env, allowSourceId, syntheticFetcher(duplicateCalls), { allowEarlyRun: true })
    assert.deepEqual(repeated.ok && { discovered: repeated.discovered, added: repeated.added, duplicate: repeated.duplicate },
      { discovered: 2, added: 0, duplicate: 2 })
    log('two review-only candidates persisted; identical repeat feed is deduplicated')

    const candidate = allowedCandidates.results[0]
    const reviewQueue = await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest('/api/editorial/candidates?limit=25'), env, adminAccess,
    ), 200, 'editorial queue from collected feed')
    const queuedCandidate = reviewQueue.items.find(item => item.candidateId === candidate.candidate_id)
    assert.ok(queuedCandidate)
    assert.equal(queuedCandidate.sourceCategory, 'aggregator_newsletter', 'review queue retains the administrator-reviewed source category')

    const publicBeforeReview = await expectStatus(await handleCatalogueRequest(makeRequest('/api/catalogue'), env), 200, 'catalogue before candidate review')
    const promoted = await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest(`/api/editorial/candidates/${candidate.candidate_id}/promote`, { method: 'POST' }), env, adminAccess,
    ), 201, 'promote collected candidate to private draft')
    const opportunityId = promoted.opportunityId
    assert.equal(publicBeforeReview.data.opportunities.some(item => item.id === opportunityId), false)

    const detail = await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest(`/api/editorial/drafts/${opportunityId}`), env, adminAccess,
    ), 200, 'load promoted candidate draft')
    assert.equal(detail.candidateItemUrl, candidate.item_url, 'private draft preserves the unverified item link for source checking')
    const data = detail.data
    assert.equal(data.evidence[0].authorityRole, 'discovery', 'aggregator excerpts remain discovery evidence, not original authority')
    const evidenceIds = Object.fromEntries(['title', 'organizer', 'eventDate', 'deadline', 'eligibility', 'fee', 'funding'].map(fieldPath => {
      const id = `local-${fieldPath.toLowerCase()}-evidence`
      data.evidence.push({
        id, sourceId: candidate.source_id, fieldPath, authorityRole: 'unknown',
        pageUrl: candidate.item_url, excerpt: `LOCAL FIXTURE ONLY. Synthetic ${fieldPath} evidence for the candidate-to-catalogue workflow.`, confidence: 1,
      })
      return [fieldPath, id]
    }))
    data.type = 'conference'
    data.formats = ['paper']
    data.eventDate = { state: 'not_announced', displayLabel: 'Not announced — synthetic test', startsOn: null, endsOn: null, evidenceIds: [evidenceIds.eventDate], competingClaims: [] }
    data.deadline = { state: 'not_announced', displayLabel: 'Not announced — synthetic test', startsOn: null, endsOn: null, evidenceIds: [evidenceIds.deadline], competingClaims: [] }
    data.eligibility = { state: 'not_stated', displayLabel: 'Not stated — synthetic test', evidenceIds: [evidenceIds.eligibility], competingClaims: [] }
    data.cost = { state: 'not_found', displayLabel: 'No fee information — synthetic test', summary: 'Synthetic test value only.', amount: null, currency: null, evidenceIds: [evidenceIds.fee], competingClaims: [] }
    data.funding = { state: 'not_found', displayLabel: 'No funding information — synthetic test', summary: 'Synthetic test value only.', amount: null, currency: null, evidenceIds: [evidenceIds.funding], competingClaims: [] }
    data.fields = ['archaeology']
    data.topics = ['Local source-to-catalogue validation']
    data.summary = 'LOCAL FIXTURE ONLY. This opportunity was collected from a synthetic feed, promoted by an editor, and completed with synthetic evidence for a private publication check.'

    try {
      const { evidence: draftEvidence, ...recordData } = data
      validateCatalogueBundle({
        sources: detail.sources,
        evidence: draftEvidence.map(item => ({ ...item, opportunityId, observedAt: detail.updatedAt, extractionMethod: 'editor', reviewState: 'unreviewed' })),
        opportunities: [{
          id: opportunityId, ...recordData, editorialState: 'in_review', recordMode: 'illustrative', sourceIds: detail.sourceIds,
          evidenceIds: draftEvidence.map(item => item.id), createdAt: detail.createdAt, updatedAt: detail.updatedAt, checkedAt: null,
        }],
      })
    } catch (error) { log(`draft domain validation: ${error instanceof Error ? error.message : String(error)}`) }

    const saved = await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest(`/api/editorial/drafts/${opportunityId}`, {
        method: 'PUT', body: { expectedUpdatedAt: detail.updatedAt, editorialState: 'in_review', ...data },
      }), env, adminAccess,
    ), 200, 'save collected candidate for review')
    assert.equal(saved.editorialState, 'in_review')
    const publicBeforePublish = await expectStatus(await handleCatalogueRequest(makeRequest('/api/catalogue'), env), 200, 'catalogue before publication')
    assert.equal(publicBeforePublish.data.opportunities.some(item => item.id === opportunityId), false)

    await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest(`/api/editorial/drafts/${opportunityId}/publish`, {
        method: 'POST', body: { expectedUpdatedAt: detail.updatedAt },
      }), env, adminAccess,
    ), 409, 'stale publication attempt for collected candidate')
    await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest(`/api/editorial/drafts/${opportunityId}/publish`, {
        method: 'POST', body: { expectedUpdatedAt: saved.updatedAt },
      }), env, adminAccess,
    ), 200, 'publish reviewed collected candidate')

    const publicAfterPublish = await expectStatus(await handleCatalogueRequest(makeRequest('/api/catalogue'), env), 200, 'catalogue after publication')
    const publicOpportunity = publicAfterPublish.data.opportunities.find(item => item.id === opportunityId)
    assert.ok(publicOpportunity, 'editorially published feed candidate appears in the public catalogue')
    assert.equal(publicOpportunity.recordMode, 'verified')
    assert.equal(publicOpportunity.funding.state, 'not_found')
    assert.equal(publicAfterPublish.data.evidence.every(item => item.reviewState === 'accepted'), true)
    const finalCandidate = await db.prepare('SELECT review_state, promoted_opportunity_id FROM source_candidates WHERE candidate_id = ?')
      .bind(candidate.candidate_id).first()
    assert.equal(finalCandidate.review_state, 'promoted')
    assert.equal(finalCandidate.promoted_opportunity_id, opportunityId)
    log('mock feed → review queue → private draft → evidence-backed publication → public catalogue passed')

    assert.equal(budgetSnapshot.used_scans, 1)
    assert.equal(budgetSnapshot.reserved_scans, 0)
    const runs = await db.prepare('SELECT state, failure_code FROM source_fetch_runs ORDER BY started_at, source_id').all()
    assert.equal(runs.results.filter(item => item.state === 'succeeded').length, 2)
    assert.equal(runs.results.filter(item => item.state === 'blocked' && item.failure_code === 'robots_disallowed').length, 1)
    assert.equal(runs.results.filter(item => item.state === 'blocked' && item.failure_code === 'url_rejected').length, 1)
    log('repeat candidates were deduplicated; reviewed candidate was published only after editor approval')

    const suggestedSource = await expectStatus(await handleSourceRegistryRequest(makeRequest('/api/editorial/sources', {
      method: 'POST', body: {
        name: 'Synthetic source approval workflow', homepageUrl: 'https://workflow.example.org',
        sourceCategory: 'professional_association', sourceSpecialties: ['archaeology'],
      },
    }), env, editorAccess), 201, 'editor proposes a source')
    const workflowSourceId = suggestedSource.sourceId
    assert.match(workflowSourceId, /^suggested-[0-9a-f]{32}$/)
    assert.equal(suggestedSource.trustState, 'suggested')
    assert.equal(suggestedSource.collectionEnabled, false)
    const registryBeforeApproval = await expectStatus(await handleSourceRegistryRequest(
      makeRequest('/api/editorial/sources'), env, editorAccess,
    ), 200, 'load suggested source registry')
    const proposedRow = registryBeforeApproval.items.find(item => item.sourceId === workflowSourceId)
    assert.ok(proposedRow)
    assert.equal(proposedRow.sourceCategory, 'professional_association')
    assert.deepEqual(proposedRow.sourceSpecialties, ['archaeology'])
    assert.equal(proposedRow.collectionEnabled, false)
    const profiledSource = await expectStatus(await handleSourceRegistryRequest(makeRequest(`/api/editorial/sources/${workflowSourceId}/profile`, {
      method: 'PUT', body: {
        expectedVersion: 1,
        sourceCategory: 'museum_university_research',
        sourceSpecialties: ['archaeology', 'conservation'],
      },
    }), env, adminAccess), 200, 'administrator classifies source coverage')
    assert.equal(profiledSource.sourceProfileVersion, 2)
    await expectStatus(await handleSourceRegistryRequest(makeRequest(`/api/editorial/sources/${workflowSourceId}/profile`, {
      method: 'PUT', body: {
        expectedVersion: 1,
        sourceCategory: 'professional_association',
        sourceSpecialties: ['archaeology'],
      },
    }), env, adminAccess), 409, 'stale source profile edit is rejected')
    const revisedRegistry = await expectStatus(await handleSourceRegistryRequest(
      makeRequest('/api/editorial/sources'), env, adminAccess,
    ), 200, 'read back administrator source classification')
    const revisedSourceRow = revisedRegistry.items.find(item => item.sourceId === workflowSourceId)
    assert.equal(revisedSourceRow.sourceCategory, 'museum_university_research')
    assert.deepEqual(revisedSourceRow.sourceSpecialties, ['archaeology', 'conservation'])
    await expectStatus(await handleSourceRegistryRequest(makeRequest(`/api/editorial/sources/${workflowSourceId}/trust`, {
      method: 'PUT', body: { trustState: 'trusted' },
    }), env, editorAccess), 403, 'editor cannot approve a proposed source')
    const trustedSource = await expectStatus(await handleSourceRegistryRequest(makeRequest(`/api/editorial/sources/${workflowSourceId}/trust`, {
      method: 'PUT', body: { trustState: 'trusted' },
    }), env, adminAccess), 200, 'administrator approves source trust')
    assert.equal(trustedSource.collectionEnabled, false, 'trust approval alone does not enable crawling')

    const policyInput = {
      collectionUrl: 'https://workflow.example.org/feeds/calls.xml',
      approvedHosts: ['workflow.example.org'],
      allowedPathPrefixes: ['/feeds/'],
      robotsAllowedPathPrefixes: ['/feeds/'],
      fetchKind: 'rss',
      cadenceMinutes: 1_440,
      timeoutMs: 5_000,
      maxResponseBytes: 100_000,
      maxRedirects: 1,
      enabled: true,
      confirmPolicyReview: true,
      confirmRobotsReview: true,
    }
    await expectStatus(await handleSourcePolicyRequest(makeRequest(`/api/editorial/sources/${workflowSourceId}/policy`, {
      method: 'PUT', body: policyInput,
    }), env, editorAccess), 403, 'editor cannot enable a collection policy')
    const savedPolicy = await expectStatus(await handleSourcePolicyRequest(makeRequest(`/api/editorial/sources/${workflowSourceId}/policy`, {
      method: 'PUT', body: policyInput,
    }), env, adminAccess), 200, 'administrator saves reviewed collection policy')
    assert.equal(savedPolicy.configuredEnabled, true)
    const policyRoundtrip = await expectStatus(await handleSourcePolicyRequest(
      makeRequest(`/api/editorial/sources/${workflowSourceId}/policy`), env, adminAccess,
    ), 200, 'read back source collection policy')
    assert.equal(policyRoundtrip.policy.enabled, true)
    assert.ok(policyRoundtrip.policy.robotsReviewedAt)
    const registryAfterPolicy = await expectStatus(await handleSourceRegistryRequest(
      makeRequest('/api/editorial/sources'), env, adminAccess,
    ), 200, 'source registry reflects approved collection')
    assert.equal(registryAfterPolicy.items.find(item => item.sourceId === workflowSourceId).collectionEnabled, true)

    const manualCalls = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = syntheticFetcher(manualCalls)
    let manualCollection
    try {
      manualCollection = await expectStatus(await handleManualSourceCollectionRequest(makeRequest(
        `/api/editorial/sources/${workflowSourceId}/collect`, { method: 'POST' },
      ), env, adminAccess, new Date('2026-12-03T12:00:00.000Z')), 200, 'administrator runs reviewed source check')
    } finally {
      globalThis.fetch = originalFetch
    }
    assert.deepEqual({ discovered: manualCollection.discovered, added: manualCollection.added, duplicate: manualCollection.duplicate },
      { discovered: 2, added: 2, duplicate: 0 })
    assert.ok(manualCalls.includes('https://workflow.example.org/robots.txt'))
    assert.ok(manualCalls.includes('https://workflow.example.org/feeds/calls.xml'))
    const workflowCandidateCount = await db.prepare('SELECT COUNT(*) AS count FROM source_candidates WHERE source_id = ? AND review_state = ?')
      .bind(workflowSourceId, 'needs_review').first()
    assert.equal(workflowCandidateCount.count, 2)
    const manualAudit = await db.prepare(`SELECT details_json FROM administrative_audit
      WHERE action = 'source_collection_manually_triggered' AND target_id = ?`).bind(workflowSourceId).first()
    assert.deepEqual(JSON.parse(manualAudit.details_json), { state: 'succeeded', added: 2, skipped: 0, budget_settled: 1 })
    log('editor suggestion → admin trust → reviewed policy → budgeted manual fetch → review queue passed')

    const recoveryStart = new Date('2026-12-07T08:00:00.000Z')
    const recoveryAfterTimeout = new Date('2026-12-07T08:16:00.000Z')
    const recoveryConfig = { dailyBudgetScans: 10 }
    const abandoned = await reserveSourceScan(env, { config: recoveryConfig, now: recoveryStart })
    assert.equal(abandoned.ok, true)
    if (!abandoned.ok) throw new Error(`Could not reserve source scan fixture: ${abandoned.reason}`)
    const recovered = await reserveSourceScan(env, { config: recoveryConfig, now: recoveryAfterTimeout })
    assert.equal(recovered.ok, true, 'a stale reservation is released before the next scan')
    if (!recovered.ok) throw new Error(`Could not reserve recovered source scan fixture: ${recovered.reason}`)
    const recoveryRows = await db.prepare(`SELECT state, COUNT(*) AS count FROM source_scan_budget_reservations
      WHERE window_start = '2026-12-07' GROUP BY state`).all()
    assert.deepEqual(Object.fromEntries(recoveryRows.results.map(row => [row.state, row.count])), { released: 1, reserved: 1 })
    let recoveryWindow = await db.prepare(`SELECT used_scans, reserved_scans FROM source_scan_budget_windows WHERE window_start = '2026-12-07'`).first()
    assert.deepEqual(recoveryWindow, { used_scans: 0, reserved_scans: 1 })
    assert.equal(await settleSourceScan(env, recovered.reservationId, recoveryAfterTimeout), true)
    recoveryWindow = await db.prepare(`SELECT used_scans, reserved_scans FROM source_scan_budget_windows WHERE window_start = '2026-12-07'`).first()
    assert.deepEqual(recoveryWindow, { used_scans: 1, reserved_scans: 0 })
    log('abandoned source-scan reservation expires, counters recover, and completed work settles once')

    const concurrentAt = new Date('2026-12-08T08:00:00.000Z')
    const concurrentResults = await Promise.all(Array.from({ length: 12 }, () =>
      reserveSourceScan(env, { config: recoveryConfig, now: concurrentAt })))
    const grantedReservations = concurrentResults.filter(result => result.ok)
    assert.equal(grantedReservations.length, 6, 'concurrent reservations cannot cross the 70% low-priority-work boundary')
    const concurrentWindow = await db.prepare(`SELECT used_scans, reserved_scans FROM source_scan_budget_windows WHERE window_start = '2026-12-08'`).first()
    assert.deepEqual(concurrentWindow, { used_scans: 0, reserved_scans: 6 })
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM source_scan_budget_reservations
      WHERE window_start = '2026-12-08' AND state = 'reserved'`).first()).count, 6)
    const settlements = await Promise.all(grantedReservations.map(result =>
      settleSourceScan(env, result.reservationId, concurrentAt)))
    assert.equal(settlements.every(Boolean), true)
    const settledConcurrentWindow = await db.prepare(`SELECT used_scans, reserved_scans FROM source_scan_budget_windows WHERE window_start = '2026-12-08'`).first()
    assert.deepEqual(settledConcurrentWindow, { used_scans: 6, reserved_scans: 0 })
    log('concurrent source reservations stay under the database-enforced threshold and settle without counter drift')
  } finally {
    if (vite) await vite.close()
    if (platform) await platform.dispose()
    if (stateDirectory.startsWith(`${runtimeTemp}${sep}`)) rmSync(stateDirectory, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
