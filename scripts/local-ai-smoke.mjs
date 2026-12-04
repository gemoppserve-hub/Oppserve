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
const now = new Date('2026-12-04T12:00:00.000Z')
const sourceText = 'LOCAL FIXTURE ONLY. The symposium takes place on 12 March 2027.'
const log = message => console.log(`[local AI smoke] ${message}`)

function suggestion() {
  const unknown = { state: 'unknown', values: [] }
  return {
    title: { state: 'supported', values: [{ text: 'Local symposium', quote: 'LOCAL FIXTURE ONLY.' }] }, organizer: unknown,
    opportunityType: unknown, actionability: unknown, fields: unknown, summary: unknown, participationFormat: unknown,
    location: unknown, eventDate: { state: 'supported', values: [{ text: '2027-03-12', quote: '12 March 2027' }] },
    deadline: unknown, eligibility: unknown, fee: unknown, funding: unknown,
  }
}

async function main() {
  assert.ok(stateDirectory.startsWith(`${runtimeTemp}${sep}`), 'temporary D1 remains in ignored runtime folder')
  let platform
  let vite
  try {
    const migration = spawnSync(process.execPath, [resolve(projectRoot, 'scripts', 'run-local-runtime.mjs'), 'wrangler', 'd1', 'migrations', 'apply', 'oppserve-local', '--local', '--persist-to', stateDirectory, '--config', 'wrangler.local.jsonc'],
      { cwd: projectRoot, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    if (migration.error) throw migration.error
    if (migration.status !== 0) { console.error(migration.stdout, migration.stderr); throw new Error('Migrations failed on disposable local D1') }
    platform = await getPlatformProxy({ configPath: resolve(projectRoot, 'wrangler.local.jsonc'), envFiles: [], persist: { path: resolve(stateDirectory, 'v3') }, remoteBindings: false })
    vite = await createServer({ configFile: false, root: projectRoot, logLevel: 'error', server: { middlewareMode: true }, appType: 'custom' })
    const { runReviewExtraction } = await vite.ssrLoadModule('/worker/ingestion/run-extraction.ts')
    const db = platform.env.CATALOGUE_DB
    assert.ok(db, 'local D1 binding is available')
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM d1_migrations').first()).count, localMigrationCount(projectRoot))
    const env = { CATALOGUE_DB: db }
    const provider = {
      providerId: 'cloudflare_workers_ai', modelId: '@cf/example/model',
      extract: async () => ({ suggestion: suggestion(), usage: { inputTokens: 125, outputTokens: 24, totalTokens: 149 } }),
    }

    const paused = await runReviewExtraction({ env, provider, administratorEnabled: false, sourceId: 'local-ai-source',
      sourcePageUrl: 'https://example.org/local-fixture', observedAt: now.toISOString(), sourceText, now })
    assert.deepEqual(paused, { state: 'deferred', reason: 'administrator_paused', candidateMustBeRetained: true })

    await db.prepare(`INSERT INTO resource_budget_windows (window_start, daily_budget_units, used_units, reserved_units, updated_at) VALUES ('2026-12-04', 8500, 8500, 0, ?)`)
      .bind(now.toISOString()).run()
    const completed = await runReviewExtraction({ env, provider, administratorEnabled: true, sourceId: 'local-ai-source',
      sourcePageUrl: 'https://example.org/local-fixture', observedAt: now.toISOString(), sourceText, now })
    assert.equal(completed.state, 'ready_for_review', 'a full legacy app counter does not block provider inference')
    if (completed.state !== 'ready_for_review') throw new Error(`Unexpected result: ${JSON.stringify(completed)}`)
    assert.deepEqual(completed.usage, { inputTokens: 125, outputTokens: 24, totalTokens: 149 })
    assert.equal(completed.extraction.needsHumanReview, true)
    const legacyCounter = await db.prepare(`SELECT used_units, reserved_units FROM resource_budget_windows WHERE window_start = '2026-12-04'`).first()
    assert.deepEqual(legacyCounter, { used_units: 8500, reserved_units: 0 }, 'legacy counter is not read or changed by AI inference')
    const usageRecord = await db.prepare(`SELECT provider_id, task, outcome, input_tokens, output_tokens, total_tokens FROM ai_provider_usage_events`).first()
    assert.deepEqual(usageRecord, { provider_id: 'cloudflare_workers_ai', task: 'candidate_review', outcome: 'succeeded', input_tokens: 125, output_tokens: 24, total_tokens: 149 })
    log('administrator pause works; a saturated legacy AI counter does not block inference; Workers AI token usage is stored separately as provider-reported data')

    const limited = await runReviewExtraction({ env, provider: { ...provider, extract: async () => { throw Object.assign(new Error('synthetic'), { statusCode: 429, code: 'rate_limit' }) } }, administratorEnabled: true,
      sourceId: 'local-ai-source', sourcePageUrl: 'https://example.org/local-fixture', observedAt: now.toISOString(), sourceText, now })
    assert.deepEqual(limited, { state: 'failed', reason: 'provider_error', candidateMustBeRetained: true })
    const limitRecord = await db.prepare(`SELECT provider_id, outcome, status_code, provider_status FROM ai_provider_usage_events WHERE outcome = 'rate_limited'`).first()
    assert.deepEqual(limitRecord, { provider_id: 'cloudflare_workers_ai', outcome: 'rate_limited', status_code: 429, provider_status: 'rate_limit' })
    log('only an actual provider HTTP 429 is recorded as a rate limit')
  } finally {
    if (vite) await vite.close()
    if (platform) await platform.dispose()
    rmSync(stateDirectory, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
