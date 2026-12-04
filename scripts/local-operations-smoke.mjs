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

const testStateDirectory = resolve(runtimeTemp, `operations-smoke-${crypto.randomUUID()}`)
const baseUrl = 'https://local.test'
const editorSubject = '00000000-0000-4000-8000-000000000301'
const adminSubject = '00000000-0000-4000-8000-000000000302'
const editorPrincipal = '00000000-0000-4000-8000-000000000401'
const adminPrincipal = '00000000-0000-4000-8000-000000000402'
const sourceId = 'local-operations-smoke-source'
const now = new Date()
const today = now.toISOString().slice(0, 10)
const timestamp = now.toISOString()
const log = message => console.log(`[local operations smoke] ${message}`)

function makeRequest(path, { method = 'GET', body, origin = baseUrl } = {}) {
  const headers = new Headers({ origin })
  if (body !== undefined) headers.set('content-type', 'application/json')
  return new Request(new URL(path, baseUrl), {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

async function expectStatus(response, status, label) {
  const body = await response.json()
  assert.equal(response.status, status, `${label}: expected HTTP ${status}; received ${response.status}: ${JSON.stringify(body)}`)
  return body
}

async function main() {
  assert.ok(testStateDirectory.startsWith(`${runtimeTemp}${sep}`), 'disposable database stays inside ignored runtime folder')
  assert.match(testStateDirectory.split(sep).at(-1), /^operations-smoke-[0-9a-f-]{36}$/)
  let platform
  let vite
  try {
    const migration = spawnSync(process.execPath, [
      resolve(projectRoot, 'scripts', 'run-local-runtime.mjs'), 'wrangler',
      'd1', 'migrations', 'apply', 'oppserve-local', '--local',
      '--persist-to', testStateDirectory, '--config', 'wrangler.local.jsonc',
    ], { cwd: projectRoot, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    if (migration.error) throw migration.error
    if (migration.status !== 0) {
      console.error(migration.stdout, migration.stderr)
      throw new Error('Migrations failed on disposable local D1')
    }

    platform = await getPlatformProxy({
      configPath: resolve(projectRoot, 'wrangler.local.jsonc'),
      envFiles: [],
      persist: { path: resolve(testStateDirectory, 'v3') },
      remoteBindings: false,
    })
    vite = await createServer({
      configFile: false, root: projectRoot, logLevel: 'error',
      server: { middlewareMode: true }, appType: 'custom',
    })
    const { handleAdminOperationsRequest } = await vite.ssrLoadModule('/worker/identity/operations-route.ts')
    const { handleCatalogueRequest } = await vite.ssrLoadModule('/worker/catalogue-api.ts')
    const db = platform.env.CATALOGUE_DB
    assert.ok(db, 'local D1 binding is available')
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM d1_migrations').first()).count, localMigrationCount(projectRoot))

    const editorAccess = { getIdentity: async () => ({ user_uuid: editorSubject }) }
    const adminAccess = { getIdentity: async () => ({ user_uuid: adminSubject }) }
    const env = {
      CATALOGUE_DB: db,
      SHARED_INTEREST_DAILY_MARK_BUDGET: '1000',
      TELEGRAM_LINK_DAILY_BUDGET: '50',
      TELEGRAM_DELIVERY_DAILY_BUDGET: '30',
    }

    // The migrations seed the real source registry. Disable those sources for
    // this isolated operations fixture, while still accounting for them in the
    // dashboard's total source count.
    await db.batch([
      db.prepare('UPDATE sources SET enabled = 0'),
      db.prepare('UPDATE source_collection_policies SET enabled = 0'),
    ])
    const migratedSourceCount = (await db.prepare('SELECT COUNT(*) AS count FROM sources').first()).count

    await db.batch([
      db.prepare(`INSERT INTO staff_access
        (staff_principal_id, identity_provider, provider_subject, role, active, created_at)
        VALUES (?, 'cloudflare.access', ?, 'editor', 1, ?)`)
        .bind(editorPrincipal, editorSubject, timestamp),
      db.prepare(`INSERT INTO staff_access
        (staff_principal_id, identity_provider, provider_subject, role, active, created_at)
        VALUES (?, 'cloudflare.access', ?, 'administrator', 1, ?)`)
        .bind(adminPrincipal, adminSubject, timestamp),
      db.prepare(`INSERT INTO sources
        (source_id, name, homepage_url, trust_state, added_by, enabled, created_at, last_checked_at, source_category)
        VALUES (?, 'Synthetic operations source', 'https://example.org', 'trusted', 'editor', 1, ?, NULL, 'other')`)
        .bind(sourceId, timestamp),
      db.prepare(`INSERT INTO source_collection_policies
        (source_id, collection_url, fetch_kind, cadence_minutes, timeout_ms, max_response_bytes, enabled, robots_reviewed_at, policy_reviewed_at)
        VALUES (?, 'https://example.org/feed.xml', 'rss', 1440, 5000, 100000, 1, ?, ?)`)
        .bind(sourceId, timestamp, timestamp),
      db.prepare(`INSERT INTO source_fetch_runs
        (run_id, source_id, started_at, finished_at, state, failure_code)
        VALUES ('local-operations-blocked-run', ?, ?, ?, 'blocked', 'policy_disabled')`)
        .bind(sourceId, timestamp, timestamp),
      db.prepare(`INSERT INTO ai_provider_usage_events
        (event_id, provider_id, task, model_id, outcome, observed_at, status_code, quota_metric, quota_id, retry_after_seconds, input_tokens, output_tokens, total_tokens)
        VALUES ('gemini-limit', 'gemini', 'url_extraction', 'gemini-test', 'rate_limited', ?, 429, 'requests_per_day', 'daily-quota', 3600, NULL, NULL, NULL)`)
        .bind(timestamp),
      db.prepare(`INSERT INTO ai_provider_usage_events
        (event_id, provider_id, task, model_id, outcome, observed_at, input_tokens, output_tokens, total_tokens)
        VALUES ('openrouter-success', 'openrouter', 'triage', 'openrouter/free', 'succeeded', ?, 8, 4, 12)`)
        .bind(timestamp),
      db.prepare(`INSERT INTO ai_provider_usage_events
        (event_id, provider_id, task, model_id, outcome, observed_at, input_tokens, output_tokens, total_tokens)
        VALUES ('workers-ai-success', 'cloudflare_workers_ai', 'candidate_review', '@cf/example/model', 'succeeded', ?, 15, 5, 20)`)
        .bind(timestamp),
      db.prepare(`INSERT INTO telegram_delivery_budget_windows
        (window_start, daily_budget_messages, used_messages, reserved_messages, updated_at)
        VALUES (?, 30, 21, 0, ?)`)
        .bind(today, timestamp),
      db.prepare(`INSERT INTO telegram_link_budget_windows
        (window_start, daily_budget_links, used_links, active_link_cap, updated_at)
        VALUES (?, 50, 35, 12, ?)`)
        .bind(today, timestamp),
      db.prepare(`INSERT INTO opportunity_interest_budget
        (singleton, utc_day, daily_budget_marks, used_marks, updated_at)
        VALUES (1, ?, 1000, 700, ?)`)
        .bind(today, timestamp),
    ])
    await db.prepare(`INSERT INTO manual_discovery_runs
      (run_id, requested_by, state, sources_total, created_at, updated_at, finished_at)
      VALUES ('source-count-over-100', ?, 'completed', 101, ?, ?, ?)`)
      .bind(adminPrincipal, timestamp, timestamp, timestamp).run()
    assert.equal((await db.prepare("SELECT sources_total FROM manual_discovery_runs WHERE run_id = 'source-count-over-100'").first()).sources_total, 101,
      'manual discovery has no Oppserve source-count ceiling')
    await db.prepare("DELETE FROM manual_discovery_runs WHERE run_id = 'source-count-over-100'").run()
    log(`${localMigrationCount(projectRoot)} migrations and synthetic editor, administrator, source, provider, and control records prepared`)

    await expectStatus(await handleAdminOperationsRequest(makeRequest('/api/admin/operations'), {}), 401, 'anonymous dashboard read')
    await expectStatus(await handleAdminOperationsRequest(makeRequest('/api/admin/operations'), env, editorAccess), 403, 'editor dashboard read')
    await expectStatus(await handleAdminOperationsRequest(makeRequest('/api/admin/operations'), {}, adminAccess), 503, 'missing database fails closed')
    const dashboard = await expectStatus(await handleAdminOperationsRequest(makeRequest('/api/admin/operations'), env, adminAccess), 200, 'administrator dashboard read')
    assert.equal(dashboard.catalogue.trackedSources, migratedSourceCount + 1)
    assert.equal(dashboard.catalogue.trustedEnabledSources, 1)
    assert.equal(dashboard.catalogue.overdueSources, 1)
    assert.equal(dashboard.sourceRunsToday.total, 1)
    assert.equal(dashboard.sourceRunsToday.blocked, 1)
    assert.equal(dashboard.sourceScans, undefined, 'source scans are not subject to an Oppserve-owned daily ceiling')
    assert.equal(dashboard.sharedInterestMarks.percent, 70)
    assert.equal(dashboard.sharedInterestMarks.mode, 'protect')
    assert.equal(dashboard.sharedInterestMarkWindowInitialized, true)
    assert.equal(dashboard.inference, undefined, 'no shared AI budget is exposed')
    assert.equal(dashboard.aiProviders.gemini.limitState, 'provider_reported_rate_limit')
    assert.equal(dashboard.aiProviders.gemini.lastObserved.statusCode, 429)
    assert.equal(dashboard.aiProviders.gemini.lastObserved.quotaMetric, 'requests_per_day')
    assert.equal(dashboard.aiProviders.openrouter.reportedTokensToday, 12)
    assert.equal(dashboard.aiProviders.cloudflareWorkersAi.reportedTokensToday, 20)
    assert.equal(dashboard.aiProviders.openrouter.account.state, 'not_configured')
    assert.equal(dashboard.telegramDelivery.budget.percent, 70)
    assert.equal(dashboard.telegramDelivery.budget.mode, 'protect')
    assert.equal(dashboard.telegramLinkSetup.budget.percent, 70)
    assert.equal(dashboard.telegramLinkSetup.budget.mode, 'protect')
    const serializedDashboard = JSON.stringify(dashboard)
    assert.doesNotMatch(serializedDashboard, /staffPrincipalId|providerSubject|userUuid|chatId|phone|email|actor/i)
    log('dashboard role gates, remaining app controls, isolated provider readings, actual Gemini 429 details, and privacy boundary passed')

    await expectStatus(await handleAdminOperationsRequest(
      makeRequest('/api/admin/operations/source-collection', { method: 'PUT', body: { enabled: true }, origin: 'https://other.test' }), env, adminAccess,
    ), 400, 'cross-origin control change')
    await expectStatus(await handleAdminOperationsRequest(
      makeRequest('/api/admin/operations/source-collection', { method: 'PUT', body: { enabled: true, unexpected: 'value' } }), env, adminAccess,
    ), 400, 'strict control payload')
    await expectStatus(await handleAdminOperationsRequest(
      makeRequest('/api/admin/operations/source-collection', { method: 'PUT', body: { enabled: true } }), env, editorAccess,
    ), 403, 'editor control change')
    await expectStatus(await handleAdminOperationsRequest(
      makeRequest('/api/admin/operations/source-collection', { method: 'PUT', body: { enabled: true } }), env,
    ), 401, 'anonymous control change')

    const controls = [
      ['source-collection', 'source_collection', 'sourceCollectionConfiguredEnabled', 'sourceCollectionEnabled'],
      ['telegram-linking', 'telegram_linking', 'telegramLinkingConfiguredEnabled', 'telegramLinkingEnabled'],
      ['telegram-delivery', 'telegram_delivery', 'telegramDeliveryConfiguredEnabled', 'telegramDeliveryEnabled'],
      ['ai-extraction', 'ai_extraction', 'aiExtractionConfiguredEnabled', 'aiExtractionEnabled'],
    ]
    let expectedControlCount = 0
    for (const [route, , configuredField, enabledField] of controls) {
      const result = await expectStatus(await handleAdminOperationsRequest(
        makeRequest(`/api/admin/operations/${route}`, { method: 'PUT', body: { enabled: true } }), env, adminAccess,
      ), 200, `${route} control update`)
      assert.equal(result.configuredEnabled, true, `${route} is configured on`)
      assert.equal(result.enabled, false, `${route} remains gated without deployment configuration`)
      const refreshed = await expectStatus(await handleAdminOperationsRequest(makeRequest('/api/admin/operations'), env, adminAccess), 200, `${route} refreshed dashboard`)
      assert.equal(refreshed[configuredField], true)
      assert.equal(refreshed[enabledField], false)
      expectedControlCount += 1
      assert.equal(refreshed.activity.controlChanges, expectedControlCount)
    }
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM administrative_audit WHERE action LIKE '%_control_changed'`).first()).count, 4)
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM operational_feature_controls WHERE enabled = 1').first()).count, 4)
    log('all four pause switches audit changes and remain disabled without deployment gates')

    const catalogueWhileOptionalFeaturesPaused = await handleCatalogueRequest(makeRequest('/api/catalogue'), env)
    assert.equal(catalogueWhileOptionalFeaturesPaused.status, 200, 'public catalogue remains available while optional subsystems are paused')
    const catalogueBody = await catalogueWhileOptionalFeaturesPaused.json()
    assert.deepEqual(catalogueBody.data.opportunities, [])
    log('public catalogue remains readable with optional collection, AI and Telegram deployment gates closed')

    await expectStatus(await handleAdminOperationsRequest(makeRequest('/api/admin/operations/source-collection'), env, adminAccess), 405, 'feature control rejects GET')
    await expectStatus(await handleAdminOperationsRequest(makeRequest('/api/admin/operations/not-a-route'), env, adminAccess), 404, 'unknown operations route')
    await expectStatus(await handleAdminOperationsRequest(makeRequest('/api/admin/operations', { method: 'POST' }), env, adminAccess), 405, 'dashboard rejects POST')
    log('unsupported methods and paths are rejected')

    const connectivityPath = '/api/admin/operations/provider-connectivity'
    const connectivityRequest = (provider, { access = adminAccess, origin = baseUrl } = {}) =>
      handleAdminOperationsRequest(makeRequest(connectivityPath, { method: 'POST', body: { provider }, origin }), {
        ...env, GEMINI_API_KEY: 'synthetic-gemini-key', GEMINI_URL_CONTEXT_MODEL: 'gemini-test-model', OPENROUTER_API_KEY: 'synthetic-openrouter-key',
      }, access)
    await expectStatus(await connectivityRequest('gemini', { access: null }), 401, 'anonymous provider check')
    await expectStatus(await connectivityRequest('gemini', { access: editorAccess }), 403, 'editor provider check')
    await expectStatus(await connectivityRequest('gemini', { origin: 'https://other.test' }), 400, 'cross-origin provider check')
    const { checkProviderConnectivity } = await vite.ssrLoadModule('/worker/ingestion/provider-connectivity.ts')
    const unconfigured = await checkProviderConnectivity('gemini', {})
    assert.equal(unconfigured.state, 'not_configured')
    assert.equal(unconfigured.configuration, 'missing_key')

    const originalFetch = globalThis.fetch
    let captured = null
    try {
      globalThis.fetch = async (input, init) => {
        captured = { url: String(input), init, body: JSON.parse(String(init?.body ?? '{}')) }
        return Response.json({ candidates: [{ content: { parts: [{ text: 'OPPSERVE_CONNECTIVITY_OK' }] } }] })
      }
      const geminiCheck = await expectStatus(await connectivityRequest('gemini'), 200, 'Gemini connectivity response')
      assert.equal(geminiCheck.result.state, 'success')
      assert.equal(geminiCheck.result.configuration, 'ready')
      assert.equal(captured.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-test-model:generateContent')
      assert.equal(captured.body.contents[0].parts[0].text, 'Reply with exactly this text and nothing else: OPPSERVE_CONNECTIVITY_OK')
      assert.equal(captured.body.generationConfig.maxOutputTokens, 16)

      captured = null
      globalThis.fetch = async (input, init) => {
        captured = { url: String(input), init, body: JSON.parse(String(init?.body ?? '{}')) }
        return Response.json({ choices: [{ message: { content: 'OPPSERVE_CONNECTIVITY_OK' } }] })
      }
      const openRouterSuccess = await expectStatus(await connectivityRequest('openrouter'), 200, 'OpenRouter connectivity success')
      assert.equal(openRouterSuccess.result.state, 'success')
      assert.equal(openRouterSuccess.result.requestedModel, 'openrouter/free')
      assert.equal(captured.body.model, 'openrouter/free')
      assert.equal(captured.body.max_tokens, 16)

      captured = null
      globalThis.fetch = async (input, init) => {
        captured = { url: String(input), init, body: JSON.parse(String(init?.body ?? '{}')) }
        return new Response('rate limited', { status: 429 })
      }
      const openRouterCheck = await expectStatus(await connectivityRequest('openrouter'), 200, 'OpenRouter connectivity response')
      assert.equal(openRouterCheck.result.state, 'quota_or_rate_limit')
      assert.equal(openRouterCheck.result.httpStatus, 429)
      assert.equal(captured.url, 'https://openrouter.ai/api/v1/chat/completions')
      assert.equal(captured.body.model, 'openrouter/free')
      assert.equal(captured.body.messages[0].content, 'Reply with exactly this text and nothing else: OPPSERVE_CONNECTIVITY_OK')
      assert.equal(captured.body.max_tokens, 16)
      assert.doesNotMatch(JSON.stringify(captured.body), /candidate|source|catalogue|preference|staff/i)

      globalThis.fetch = async () => new Response('not-json', { status: 200 })
      const invalid = await checkProviderConnectivity('gemini', { GEMINI_API_KEY: 'synthetic-key', GEMINI_URL_CONTEXT_MODEL: 'gemini-test-model' })
      assert.equal(invalid.state, 'invalid_response')
      globalThis.fetch = async () => new Response('denied', { status: 403 })
      const denied = await checkProviderConnectivity('gemini', { GEMINI_API_KEY: 'synthetic-key', GEMINI_URL_CONTEXT_MODEL: 'gemini-test-model' })
      assert.equal(denied.state, 'authentication_failure')
      globalThis.fetch = async () => { throw new Error('synthetic network failure') }
      const disconnected = await checkProviderConnectivity('openrouter', { OPENROUTER_API_KEY: 'synthetic-key' })
      assert.equal(disconnected.state, 'connection_failure')
      log('provider connectivity route authorization, fixed prompts, openrouter/free pin, and safe status mapping passed with mocked fetch only')
    } finally {
      globalThis.fetch = originalFetch
    }
  } finally {
    if (vite) await vite.close()
    if (platform) await platform.dispose()
    if (testStateDirectory.startsWith(`${runtimeTemp}${sep}`)) rmSync(testStateDirectory, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
