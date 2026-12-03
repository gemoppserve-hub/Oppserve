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
const stateDirectory = resolve(runtimeTemp, `ai-smoke-${crypto.randomUUID()}`)
const baseTime = new Date('2026-12-02T12:00:00.000Z')
const budget = { dailyBudgetUnits: 1_000, providerHardLimitUnits: 2_000 }
const sourceText = 'LOCAL FIXTURE ONLY. The symposium takes place on 12 March 2027.'
const log = message => console.log(`[local AI smoke] ${message}`)

function suggestion({ quote = '12 March 2027', text = '2027-03-12' } = {}) {
  const unknown = { state: 'unknown', values: [] }
  return {
    title: { state: 'supported', values: [{ text: 'Local symposium', quote: 'LOCAL FIXTURE ONLY.' }] },
    organizer: unknown,
    opportunityType: unknown,
    actionability: { state: 'unknown', values: [] },
    fields: { state: 'unknown', values: [] },
    summary: unknown,
    participationFormat: unknown,
    location: unknown,
    eventDate: { state: 'supported', values: [{ text, quote }] },
    deadline: unknown,
    eligibility: unknown,
    fee: unknown,
    funding: unknown,
  }
}

async function main() {
  assert.ok(stateDirectory.startsWith(`${runtimeTemp}${sep}`), 'temporary D1 remains in ignored runtime folder')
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
    const { runReviewExtraction } = await vite.ssrLoadModule('/worker/ingestion/run-extraction.ts')
    const { reserveInferenceBudget, settleInferenceReservation } = await vite.ssrLoadModule('/worker/ingestion/inference-budget-store.ts')
    const db = platform.env.CATALOGUE_DB
    assert.ok(db, 'local D1 binding is available')
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM d1_migrations').first()).count, localMigrationCount(projectRoot))
    const env = { CATALOGUE_DB: db }
    const provider = {
      estimateMaximumUnits: () => 100,
      extract: async () => ({ suggestion: suggestion(), usageUnits: 40 }),
    }

    const paused = await runReviewExtraction({
      env, provider, config: budget, administratorEnabled: false, sourceId: 'local-ai-source',
      sourcePageUrl: 'https://example.org/local-fixture', observedAt: baseTime.toISOString(), sourceText, now: baseTime,
    })
    assert.deepEqual(paused, { state: 'deferred', reason: 'administrator_paused', candidateMustBeRetained: true })
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM resource_budget_windows').first()).count, 0)
    log('administrator pause prevents reservation and provider call')

    const completed = await runReviewExtraction({
      env, provider, config: budget, administratorEnabled: true, sourceId: 'local-ai-source',
      sourcePageUrl: 'https://example.org/local-fixture', observedAt: baseTime.toISOString(), sourceText, now: baseTime,
    })
    assert.equal(completed.state, 'ready_for_review')
    if (completed.state !== 'ready_for_review') throw new Error(`Unexpected result: ${JSON.stringify(completed)}`)
    assert.equal(completed.extraction.needsHumanReview, true)
    assert.equal(completed.extraction.evidenceCheck, 'all_quotes_matched')
    assert.equal(completed.extraction.claims.eventDate.state, 'supported')
    assert.equal(completed.extraction.sourceId, 'local-ai-source')
    assert.equal(completed.usageUnits, 40)
    const window = await db.prepare('SELECT used_units, reserved_units FROM resource_budget_windows WHERE window_start = ?').bind('2026-12-02').first()
    assert.deepEqual(window, { used_units: 40, reserved_units: 0 })
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM resource_budget_reservations').first()).count, 0)
    log('matched quote becomes a review-only suggestion; usage settles and reservation clears')

    const mismatch = await runReviewExtraction({
      env,
      provider: { estimateMaximumUnits: () => 100, extract: async () => ({ suggestion: suggestion({ quote: 'FUNDING IS CONFIRMED', text: 'funded' }), usageUnits: 20 }) },
      config: budget, administratorEnabled: true, sourceId: 'local-ai-source',
      sourcePageUrl: 'https://example.org/local-fixture', observedAt: baseTime.toISOString(), sourceText, now: baseTime,
    })
    assert.equal(mismatch.state, 'ready_for_review')
    if (mismatch.state !== 'ready_for_review') throw new Error(`Unexpected result: ${JSON.stringify(mismatch)}`)
    assert.equal(mismatch.extraction.claims.eventDate.state, 'unknown', 'unsupported quote is downgraded to unknown')
    assert.equal(mismatch.extraction.evidenceCheck, 'one_or_more_quotes_missing')
    assert.equal(mismatch.extraction.needsHumanReview, true)
    log('unmatched funding quote is downgraded to unknown and cannot be treated as evidence')

    const blockedAt = new Date('2026-12-03T12:00:00.000Z')
    const cooldown = await runReviewExtraction({
      env, provider: { estimateMaximumUnits: () => 850, extract: async () => { throw new Error('cooldown must prevent provider call') } },
      config: budget, administratorEnabled: true, sourceId: 'local-ai-source',
      sourcePageUrl: 'https://example.org/local-fixture', observedAt: blockedAt.toISOString(), sourceText, now: blockedAt,
    })
    assert.equal(cooldown.state, 'deferred')
    if (cooldown.state !== 'deferred') throw new Error(`Unexpected result: ${JSON.stringify(cooldown)}`)
    assert.equal(cooldown.reason, 'budget_cooldown')
    log('85% reservation boundary pauses before provider invocation')

    const errorAt = new Date('2026-12-04T12:00:00.000Z')
    const providerFailure = await runReviewExtraction({
      env, provider: { estimateMaximumUnits: () => 100, extract: async () => { throw new Error('synthetic provider failure') } },
      config: budget, administratorEnabled: true, sourceId: 'local-ai-source',
      sourcePageUrl: 'https://example.org/local-fixture', observedAt: errorAt.toISOString(), sourceText, now: errorAt,
    })
    assert.deepEqual(providerFailure, { state: 'failed', reason: 'provider_error', candidateMustBeRetained: true })
    const failureWindow = await db.prepare('SELECT used_units, reserved_units FROM resource_budget_windows WHERE window_start = ?').bind('2026-12-04').first()
    assert.deepEqual(failureWindow, { used_units: 100, reserved_units: 0 }, 'provider failure settles estimated usage')
    log('provider failure retains the candidate and settles the conservative reservation')

    const recoveryStart = new Date('2026-12-05T08:00:00.000Z')
    const recoveryAfterTimeout = new Date('2026-12-05T08:16:00.000Z')
    const abandoned = await reserveInferenceBudget(env, {
      config: budget, estimatedUnits: 120, now: recoveryStart, administratorEnabled: true,
    })
    assert.equal(abandoned.ok, true)
    if (!abandoned.ok) throw new Error(`Could not reserve inference fixture: ${abandoned.reason}`)
    const recovered = await reserveInferenceBudget(env, {
      config: budget, estimatedUnits: 150, now: recoveryAfterTimeout, administratorEnabled: true,
    })
    assert.equal(recovered.ok, true, 'a stale reservation is released before another inference request')
    if (!recovered.ok) throw new Error(`Could not reserve recovered inference fixture: ${recovered.reason}`)
    const recoveryRows = await db.prepare(`SELECT state, COUNT(*) AS count FROM resource_budget_reservations
      WHERE window_start = '2026-12-05' GROUP BY state`).all()
    assert.deepEqual(Object.fromEntries(recoveryRows.results.map(row => [row.state, row.count])), { reserved: 1 }, 'settled or released reservation records are cleaned up')
    let recoveryWindow = await db.prepare(`SELECT used_units, reserved_units FROM resource_budget_windows WHERE window_start = '2026-12-05'`).first()
    assert.deepEqual(recoveryWindow, { used_units: 0, reserved_units: 150 })
    assert.equal(await settleInferenceReservation(env, { reservationId: recovered.reservationId, actualUnits: 80, now: recoveryAfterTimeout }), true)
    recoveryWindow = await db.prepare(`SELECT used_units, reserved_units FROM resource_budget_windows WHERE window_start = '2026-12-05'`).first()
    assert.deepEqual(recoveryWindow, { used_units: 80, reserved_units: 0 })
    log('abandoned inference reservation expires, counters recover, and provider usage settles accurately')

    const concurrentAt = new Date('2026-12-06T08:00:00.000Z')
    const concurrentResults = await Promise.all(Array.from({ length: 20 }, () =>
      reserveInferenceBudget(env, { config: budget, estimatedUnits: 100, now: concurrentAt, administratorEnabled: true })))
    const grantedReservations = concurrentResults.filter(result => result.ok)
    assert.equal(grantedReservations.length, 8, 'concurrent reservations cannot cross the 85% inference cooldown boundary')
    const concurrentWindow = await db.prepare(`SELECT used_units, reserved_units FROM resource_budget_windows WHERE window_start = '2026-12-06'`).first()
    assert.deepEqual(concurrentWindow, { used_units: 0, reserved_units: 800 })
    assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM resource_budget_reservations
      WHERE window_start = '2026-12-06' AND state = 'reserved'`).first()).count, 8)
    const settlements = await Promise.all(grantedReservations.map(result =>
      settleInferenceReservation(env, { reservationId: result.reservationId, actualUnits: 50, now: concurrentAt })))
    assert.equal(settlements.every(Boolean), true)
    const settledConcurrentWindow = await db.prepare(`SELECT used_units, reserved_units FROM resource_budget_windows WHERE window_start = '2026-12-06'`).first()
    assert.deepEqual(settledConcurrentWindow, { used_units: 400, reserved_units: 0 })
    log('concurrent inference reservations stay below cooldown and settle without counter drift')
  } finally {
    if (vite) await vite.close()
    if (platform) await platform.dispose()
    rmSync(stateDirectory, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
