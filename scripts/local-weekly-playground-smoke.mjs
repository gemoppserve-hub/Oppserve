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
const testStateDirectory = resolve(runtimeTemp, `weekly-playground-smoke-${crypto.randomUUID()}`)
const baseUrl = 'https://local.test'
const adminSubject = '00000000-0000-4000-8000-000000000702'
const adminPrincipal = '00000000-0000-4000-8000-000000000703'
const sourceId = 'weekly-playground-source'
const now = new Date().toISOString()
const log = message => console.log(`[local weekly playground smoke] ${message}`)

function request(path, { method = 'GET', body } = {}) {
  const headers = new Headers({ origin: baseUrl })
  if (body !== undefined) headers.set('content-type', 'application/json')
  return new Request(new URL(path, baseUrl), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

async function main() {
  assert.ok(testStateDirectory.startsWith(`${runtimeTemp}${sep}`), 'test D1 is contained in ignored runtime storage')
  let platform
  let vite
  try {
    const migration = spawnSync(process.execPath, [
      resolve(projectRoot, 'scripts', 'run-local-runtime.mjs'), 'wrangler',
      'd1', 'migrations', 'apply', 'oppserve-local', '--local', '--persist-to', testStateDirectory, '--config', 'wrangler.local.jsonc',
    ], { cwd: projectRoot, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    if (migration.error) throw migration.error
    if (migration.status !== 0) throw new Error(`Migrations failed: ${migration.stderr || migration.stdout}`)

    platform = await getPlatformProxy({
      configPath: resolve(projectRoot, 'wrangler.local.jsonc'), envFiles: [],
      persist: { path: resolve(testStateDirectory, 'v3') }, remoteBindings: false,
    })
    vite = await createServer({ configFile: false, root: projectRoot, logLevel: 'error', server: { middlewareMode: true }, appType: 'custom' })
    const db = platform.env.CATALOGUE_DB
    assert.ok(db, 'local D1 binding is available')
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM d1_migrations').first()).count, localMigrationCount(projectRoot))
    const { handleAdminResearchWorkflowRequest } = await vite.ssrLoadModule('/worker/identity/research-workflow-route.ts')
    const access = { getIdentity: async () => ({ user_uuid: adminSubject }) }
    const env = { CATALOGUE_DB: db }

    await db.prepare(`INSERT INTO staff_access(staff_principal_id, identity_provider, provider_subject, role, active, created_at)
      VALUES (?, 'cloudflare.access', ?, 'administrator', 1, ?)`).bind(adminPrincipal, adminSubject, now).run()

    const classifyRun = '00000000-0000-4000-8000-000000000711'
    const classifyTask = 'weekly-playground-classify-smoke'
    const opportunityId = 'weekly-playground-classification-record'
    await db.batch([
      db.prepare(`INSERT INTO prompt_workflow_runs(run_id, as_of_date, created_at, updated_at, workflow_status)
        VALUES (?, '2026-12-14', ?, ?, 'queued')`).bind(classifyRun, now, now),
      db.prepare(`INSERT INTO weekly_research_tasks(task_id, task_date, weekday, task_order, task_type, status, run_id, playground_path, created_at, updated_at)
        VALUES (?, '2099-12-31', 4, 0, 'classify', 'manual_required', ?, '#staff-playground', ?, ?)`)
        .bind(classifyTask, classifyRun, now, now),
      db.prepare(`INSERT INTO opportunities(opportunity_id, title, organizer, opportunity_type, summary, location_mode, location_label,
        open_state, editorial_state, record_mode, featured, created_at, updated_at)
        VALUES (?, 'Synthetic taxonomy review call', 'Synthetic research organizer', 'conference',
          'A synthetic opportunity used only for local task workflow validation.', 'unknown', 'Not available', 'unknown', 'draft', 'illustrative', 0, ?, ?)`)
        .bind(opportunityId, now, now),
      db.prepare(`INSERT INTO sources(source_id, name, homepage_url, source_category, trust_state, added_by, enabled, created_at)
        VALUES (?, 'Weekly playground synthetic source', 'https://source.example.test/', 'other', 'trusted', 'editor', 1, ?)`)
        .bind(sourceId, now),
      db.prepare('INSERT INTO source_opportunities(source_id, opportunity_id) VALUES (?, ?)').bind(sourceId, opportunityId),
      ...[
        ['event_date', 'unclear', 'Needs editor review'], ['deadline', 'unclear', 'Needs editor review'],
        ['eligibility', 'not_stated', 'Needs editor review'], ['fee', 'unclear', 'Needs editor review'], ['funding', 'unclear', 'Not established'],
      ].map(([kind, state, label]) => db.prepare(`INSERT INTO opportunity_claims(claim_id, opportunity_id, claim_kind, state, display_label, summary)
        VALUES (?, ?, ?, ?, ?, 'Not reviewed yet.')`).bind(`claim-${opportunityId}-${kind}`, opportunityId, kind, state, label)),
    ])
    const classificationResult = { updates: [{ opportunityId, fields: ['archaeology'], topics: ['Ancient Egypt'], formats: ['paper'], classificationReason: 'The supplied summary describes research on ancient Egypt.' }], followUpChecks: [], duplicateChecks: [] }
    const classifyResponse = await handleAdminResearchWorkflowRequest(request(`/api/admin/research-workflow/schedule/tasks/${classifyTask}/complete`, { method: 'POST', body: { result: JSON.stringify(classificationResult), citations: [], provider: 'manual' } }), env, access)
    assert.equal(classifyResponse.status, 200, `manual classification applies: ${JSON.stringify(await classifyResponse.clone().json())}`)
    assert.deepEqual((await db.prepare('SELECT specialty_id FROM opportunity_specialties WHERE opportunity_id = ?').bind(opportunityId).all()).results.map(row => row.specialty_id), ['archaeology'])
    assert.deepEqual((await db.prepare('SELECT topic FROM opportunity_topics WHERE opportunity_id = ?').bind(opportunityId).all()).results.map(row => row.topic), ['Ancient Egypt'])
    assert.deepEqual((await db.prepare('SELECT format_id FROM opportunity_formats WHERE opportunity_id = ?').bind(opportunityId).all()).results.map(row => row.format_id), ['paper'])
    assert.equal((await db.prepare('SELECT status FROM weekly_research_tasks WHERE task_id = ?').bind(classifyTask).first()).status, 'complete')
    log('classification proposals apply canonical fields, interests and formats only through the explicit task action')

    const verifyRun = '00000000-0000-4000-8000-000000000712'
    const verifyTask = 'weekly-playground-verify-smoke'
    await db.batch([
      db.prepare(`INSERT INTO prompt_workflow_runs(run_id, as_of_date, created_at, updated_at, workflow_status)
        VALUES (?, '2026-12-14', ?, ?, 'queued')`).bind(verifyRun, now, now),
      db.prepare(`INSERT INTO weekly_research_tasks(task_id, task_date, weekday, task_order, task_type, status, run_id, playground_path, created_at, updated_at)
        VALUES (?, '2099-12-30', 3, 0, 'verify', 'manual_required', ?, '#staff-playground', ?, ?)`)
        .bind(verifyTask, verifyRun, now, now),
    ])
    const sourceUrl = 'https://source.example.test/opportunities/research-call'
    const unsupportedUpdate = { updates: [{ opportunityId, sourceUrl, sourceAuthority: 'official', eligibility: 'Applicants must be doctoral students.', fee: { state: 'confirmed', displayLabel: 'USD 25 application fee', summary: 'Application fee: USD 25.', amount: 25, currency: 'USD' }, evidence: [] }], followUpChecks: [], duplicateChecks: [] }
    const verifyResponse = await handleAdminResearchWorkflowRequest(request(`/api/admin/research-workflow/schedule/tasks/${verifyTask}/complete`, { method: 'POST', body: { result: JSON.stringify(unsupportedUpdate), citations: [], provider: 'manual' } }), env, access)
    assert.equal(verifyResponse.status, 409, 'a factual update without a provider citation and primary quote remains unresolved')
    assert.equal((await verifyResponse.json()).error, 'task_findings_need_review')
    assert.equal((await db.prepare("SELECT state FROM opportunity_claims WHERE opportunity_id = ? AND claim_kind = 'eligibility'").bind(opportunityId).first()).state, 'not_stated')
    assert.equal((await db.prepare("SELECT state FROM opportunity_claims WHERE opportunity_id = ? AND claim_kind = 'fee'").bind(opportunityId).first()).state, 'unclear')
    assert.equal((await db.prepare('SELECT status FROM weekly_research_tasks WHERE task_id = ?').bind(verifyTask).first()).status, 'manual_required')
    log('uncited facts remain unchanged and the task stays available for correction')

    const verifiedUpdate = { updates: [{ opportunityId, sourceUrl, sourceAuthority: 'official',
      eligibility: 'Applicants must be doctoral students.',
      fee: { state: 'confirmed', displayLabel: 'USD 25 application fee', summary: 'Application fee: USD 25.', amount: 25, currency: 'USD' },
      evidence: [
        { field: 'eligibility', url: sourceUrl, quote: 'Applicants must be doctoral students.', authorityRole: 'primary' },
        { field: 'fee', url: sourceUrl, quote: 'The application fee is USD 25.', authorityRole: 'primary' },
      ] }], followUpChecks: [], duplicateChecks: [] }
    const originalFetch = globalThis.fetch
    globalThis.fetch = async input => String(input).endsWith('/robots.txt')
      ? new Response('User-agent: *\nAllow: /', { status: 200, headers: { 'Content-Type': 'text/plain' } })
      : new Response('<html><body><p>Applicants must be doctoral students.</p><p>The application fee is USD 25.</p></body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
    let verifiedResponse
    try {
      verifiedResponse = await handleAdminResearchWorkflowRequest(request(`/api/admin/research-workflow/schedule/tasks/${verifyTask}/complete`, { method: 'POST', body: {
        result: JSON.stringify(verifiedUpdate), citations: [{ url: sourceUrl, title: 'Synthetic official announcement', excerpt: null }], provider: 'manual',
      } }), env, access)
    } finally { globalThis.fetch = originalFetch }
    assert.equal(verifiedResponse.status, 200, `official eligibility and fee evidence apply: ${JSON.stringify(await verifiedResponse.clone().json())}`)
    assert.equal((await db.prepare("SELECT state, display_label FROM opportunity_claims WHERE opportunity_id = ? AND claim_kind = 'eligibility'").bind(opportunityId).first()).display_label, 'Applicants must be doctoral students.')
    assert.equal((await db.prepare("SELECT state, amount, currency FROM opportunity_claims WHERE opportunity_id = ? AND claim_kind = 'fee'").bind(opportunityId).first()).amount, 25)
    assert.equal((await db.prepare('SELECT status FROM weekly_research_tasks WHERE task_id = ?').bind(verifyTask).first()).status, 'complete')
    log('official linked-page quotes update eligibility and fee claims, retain evidence, and complete the verification task')

    const discoveryRun = '00000000-0000-4000-8000-000000000713'
    const discoveryTask = 'weekly-playground-discovery-smoke'
    await db.batch([
      db.prepare(`INSERT INTO prompt_workflow_runs(run_id, as_of_date, created_at, updated_at, workflow_status)
        VALUES (?, '2026-12-14', ?, ?, 'queued')`).bind(discoveryRun, now, now),
      db.prepare(`INSERT INTO prompt_workflow_stage_results(run_id, stage_id, prompt_version, prompt_text, provider_id, requested_model_id,
        web_search_requested, response_text, citations_json, completed_at)
        VALUES (?, 'discover', 'v1', 'stage 1 prompt', 'groq', 'synthetic-model', 1, 'discovery leads', '[]', ?),
          (?, 'qualify', 'v1', 'stage 2 prompt', 'groq', 'synthetic-model', 1, 'verified lead evidence', '[]', ?)`)
        .bind(discoveryRun, now, discoveryRun, now),
      db.prepare(`INSERT INTO weekly_research_tasks(task_id, task_date, weekday, task_order, task_type, status, run_id, playground_path,
        created_at, updated_at, task_stage_id, task_prompt)
        VALUES (?, '2099-12-29', 2, 0, 'discover', 'waiting_quota', ?, '#staff-playground', ?, ?, 'qualify', 'stale qualify prompt')`)
        .bind(discoveryTask, discoveryRun, now, now),
    ])
    const scheduleResponse = await handleAdminResearchWorkflowRequest(request('/api/admin/research-workflow/schedule'), env, access)
    assert.equal(scheduleResponse.status, 200)
    const schedule = await scheduleResponse.json()
    const resumed = schedule.tasks.find(task => task.taskId === discoveryTask)
    assert.equal(resumed.stage, 'classify', 'the task points to the first stage without a saved result')
    assert.match(resumed.prompt, /Classify only leads/)
    assert.match(resumed.prompt, /verified lead evidence/)
    assert.doesNotMatch(resumed.prompt, /stale qualify prompt/)
    log('the monitor and Playground receive the next incomplete stage with its prior saved result')
  } finally {
    if (vite) await vite.close()
    if (platform) await platform.dispose()
    assert.ok(testStateDirectory.startsWith(`${runtimeTemp}${sep}`), 'cleanup target remains inside ignored runtime storage')
    rmSync(testStateDirectory, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
