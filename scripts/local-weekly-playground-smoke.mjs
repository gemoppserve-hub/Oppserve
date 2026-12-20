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
const opportunityTitle = 'Synthetic taxonomy review call'
const opportunityOrganizer = 'Synthetic research organizer'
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
        VALUES (?, ?, ?, 'conference',
          'A synthetic opportunity used only for local task workflow validation.', 'unknown', 'Not available', 'unknown', 'draft', 'illustrative', 0, ?, ?)`)
        .bind(opportunityId, opportunityTitle, opportunityOrganizer, now, now),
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
    await db.prepare("INSERT INTO specialties(specialty_id, label, active) VALUES ('collections', 'Collections & curatorial practice', 1) ON CONFLICT(specialty_id) DO UPDATE SET label = excluded.label, active = excluded.active").run()
    await db.batch([
      db.prepare('INSERT INTO opportunity_specialties(opportunity_id, specialty_id) VALUES (?, ?)').bind(opportunityId, 'collections'),
      db.prepare('INSERT INTO opportunity_topics(opportunity_id, topic) VALUES (?, ?)').bind(opportunityId, 'Collections research'),
      db.prepare('INSERT INTO opportunity_formats(opportunity_id, format_id) VALUES (?, ?)').bind(opportunityId, 'review'),
    ])
    let recordVersion = now
    const classificationResult = { checkedOpportunityIds: [opportunityId], updates: [{ opportunityId, recordVersion, addFields: ['archaeology'], addTopics: ['Ancient Egypt'], addFormats: ['paper'], removeFields: [], removeTopics: [], removeFormats: [], classificationReason: 'The supplied summary describes research on ancient Egypt.' }], followUpChecks: [], duplicateChecks: [] }
    const classifyResponse = await handleAdminResearchWorkflowRequest(request(`/api/admin/research-workflow/schedule/tasks/${classifyTask}/complete`, { method: 'POST', body: { result: JSON.stringify(classificationResult), citations: [], provider: 'manual' } }), env, access)
    assert.equal(classifyResponse.status, 200, `manual classification applies: ${JSON.stringify(await classifyResponse.clone().json())}`)
    assert.deepEqual((await db.prepare('SELECT specialty_id FROM opportunity_specialties WHERE opportunity_id = ? ORDER BY specialty_id').bind(opportunityId).all()).results.map(row => row.specialty_id), ['archaeology', 'collections'])
    assert.deepEqual((await db.prepare('SELECT topic FROM opportunity_topics WHERE opportunity_id = ? ORDER BY topic').bind(opportunityId).all()).results.map(row => row.topic), ['Ancient Egypt', 'Collections research'])
    assert.deepEqual((await db.prepare('SELECT format_id FROM opportunity_formats WHERE opportunity_id = ? ORDER BY format_id').bind(opportunityId).all()).results.map(row => row.format_id), ['paper', 'review'])
    assert.equal((await db.prepare('SELECT status FROM weekly_research_tasks WHERE task_id = ?').bind(classifyTask).first()).status, 'complete')
    recordVersion = (await db.prepare('SELECT updated_at FROM opportunities WHERE opportunity_id = ?').bind(opportunityId).first()).updated_at
    log('classification proposals apply reviewed deltas and preserve existing fields, interests and formats')

    const primaryTypeQuote = 'The annual symposium brings researchers together for the organizer’s conference in 2027.'
    const primaryTypeUrl = 'https://source.example.test/opportunities/research-call'
    const typeEvidenceId = 'weekly-playground-primary-type-evidence'
    await db.prepare("UPDATE opportunities SET opportunity_type = 'call_for_papers', updated_at = ? WHERE opportunity_id = ?")
      .bind(new Date(Date.now() - 1_000).toISOString(), opportunityId).run()
    await db.prepare(`INSERT INTO evidence_observations(evidence_id, opportunity_id, source_id, field_path, page_url, excerpt,
      observed_at, extraction_method, confidence, review_state, authority_role)
      VALUES (?, ?, ?, 'other', ?, ?, ?, 'editor', 0.95, 'accepted', 'primary')`)
      .bind(typeEvidenceId, opportunityId, sourceId, primaryTypeUrl, primaryTypeQuote, new Date().toISOString()).run()
    const typeCorrectionTask = 'weekly-playground-type-correction'
    const typeCorrectionRun = '00000000-0000-4000-8000-000000000724'
    await db.batch([
      db.prepare(`INSERT INTO prompt_workflow_runs(run_id, as_of_date, created_at, updated_at, workflow_status)
        VALUES (?, '2026-12-14', ?, ?, 'queued')`).bind(typeCorrectionRun, now, now),
      db.prepare(`INSERT INTO weekly_research_tasks(task_id, task_date, weekday, task_order, task_type, status, run_id, playground_path, created_at, updated_at)
        VALUES (?, '2099-12-22', 2, 0, 'classify', 'manual_required', ?, '#staff-playground', ?, ?)`)
        .bind(typeCorrectionTask, typeCorrectionRun, now, now),
    ])
    recordVersion = (await db.prepare('SELECT updated_at FROM opportunities WHERE opportunity_id = ?').bind(opportunityId).first()).updated_at
    const typeCorrection = { checkedOpportunityIds: [opportunityId], updates: [{ opportunityId, recordVersion,
      addFields: [], removeFields: [], addTopics: [], removeTopics: [], addFormats: [], removeFormats: [],
      opportunityType: 'conference', typeEvidence: { url: primaryTypeUrl, quote: primaryTypeQuote },
      classificationReason: 'Accepted primary evidence identifies this as an organizer conference.' }], followUpChecks: [], duplicateChecks: [] }
    const typeCorrectionResponse = await handleAdminResearchWorkflowRequest(request(`/api/admin/research-workflow/schedule/tasks/${typeCorrectionTask}/complete`, {
      method: 'POST', body: { result: JSON.stringify(typeCorrection), citations: [], provider: 'manual' },
    }), env, access)
    assert.equal(typeCorrectionResponse.status, 200, `evidence-backed type correction applies: ${JSON.stringify(await typeCorrectionResponse.clone().json())}`)
    assert.equal((await db.prepare('SELECT opportunity_type FROM opportunities WHERE opportunity_id = ?').bind(opportunityId).first()).opportunity_type, 'conference')
    log('classification corrects a type only when an exact accepted primary quote supports it')

    const unsupportedTypeTask = 'weekly-playground-unsupported-type-correction'
    const unsupportedTypeRun = '00000000-0000-4000-8000-000000000725'
    await db.batch([
      db.prepare(`INSERT INTO prompt_workflow_runs(run_id, as_of_date, created_at, updated_at, workflow_status)
        VALUES (?, '2026-12-14', ?, ?, 'queued')`).bind(unsupportedTypeRun, now, now),
      db.prepare(`INSERT INTO weekly_research_tasks(task_id, task_date, weekday, task_order, task_type, status, run_id, playground_path, created_at, updated_at)
        VALUES (?, '2099-12-22', 2, 1, 'classify', 'manual_required', ?, '#staff-playground', ?, ?)`)
        .bind(unsupportedTypeTask, unsupportedTypeRun, now, now),
    ])
    recordVersion = (await db.prepare('SELECT updated_at FROM opportunities WHERE opportunity_id = ?').bind(opportunityId).first()).updated_at
    const unsupportedTypeCorrection = { checkedOpportunityIds: [opportunityId], updates: [{ opportunityId, recordVersion,
      addFields: [], removeFields: [], addTopics: [], removeTopics: [], addFormats: [], removeFormats: [],
      opportunityType: 'journal_call', typeEvidence: { url: primaryTypeUrl, quote: 'This quote is not stored as accepted evidence.' },
      classificationReason: 'Synthetic unsupported type change.' }], followUpChecks: [], duplicateChecks: [] }
    const unsupportedTypeResponse = await handleAdminResearchWorkflowRequest(request(`/api/admin/research-workflow/schedule/tasks/${unsupportedTypeTask}/complete`, {
      method: 'POST', body: { result: JSON.stringify(unsupportedTypeCorrection), citations: [], provider: 'manual' },
    }), env, access)
    assert.equal(unsupportedTypeResponse.status, 409, `unsupported type evidence is flagged for review: ${JSON.stringify(await unsupportedTypeResponse.clone().json())}`)
    assert.equal((await unsupportedTypeResponse.json()).applied, 0, 'rejected type-only corrections do not write a no-op record update')
    assert.equal((await db.prepare('SELECT opportunity_type FROM opportunities WHERE opportunity_id = ?').bind(opportunityId).first()).opportunity_type, 'conference')
    log('a type proposal without an exact accepted primary quote is left unchanged')

    const mismatchedTypeTask = 'weekly-playground-mismatched-type-correction'
    const mismatchedTypeRun = '00000000-0000-4000-8000-000000000729'
    await db.batch([
      db.prepare(`INSERT INTO prompt_workflow_runs(run_id, as_of_date, created_at, updated_at, workflow_status)
        VALUES (?, '2026-12-14', ?, ?, 'queued')`).bind(mismatchedTypeRun, now, now),
      db.prepare(`INSERT INTO weekly_research_tasks(task_id, task_date, weekday, task_order, task_type, status, run_id, playground_path, created_at, updated_at)
        VALUES (?, '2099-12-22', 2, 2, 'classify', 'manual_required', ?, '#staff-playground', ?, ?)`)
        .bind(mismatchedTypeTask, mismatchedTypeRun, now, now),
    ])
    recordVersion = (await db.prepare('SELECT updated_at FROM opportunities WHERE opportunity_id = ?').bind(opportunityId).first()).updated_at
    const mismatchedTypeCorrection = { checkedOpportunityIds: [opportunityId], updates: [{ opportunityId, recordVersion,
      addFields: [], removeFields: [], addTopics: [], removeTopics: [], addFormats: [], removeFormats: [],
      opportunityType: 'journal_call', typeEvidence: { url: primaryTypeUrl, quote: primaryTypeQuote },
      classificationReason: 'The accepted evidence says conference, not a journal publication call.' }], followUpChecks: [], duplicateChecks: [] }
    const mismatchedTypeResponse = await handleAdminResearchWorkflowRequest(request(`/api/admin/research-workflow/schedule/tasks/${mismatchedTypeTask}/complete`, {
      method: 'POST', body: { result: JSON.stringify(mismatchedTypeCorrection), citations: [], provider: 'manual' },
    }), env, access)
    assert.equal(mismatchedTypeResponse.status, 409, `evidence must support the proposed destination type: ${JSON.stringify(await mismatchedTypeResponse.clone().json())}`)
    assert.equal((await mismatchedTypeResponse.json()).applied, 0, 'mismatched type evidence does not apply')
    assert.equal((await db.prepare('SELECT opportunity_type FROM opportunities WHERE opportunity_id = ?').bind(opportunityId).first()).opportunity_type, 'conference')
    log('accepted primary evidence must directly support the destination opportunity type')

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
    const unsupportedUpdate = { checkedOpportunityIds: [opportunityId], updates: [{ opportunityId, recordVersion, recordTitle: opportunityTitle, recordOrganizer: opportunityOrganizer, sourceUrl, sourceAuthority: 'official', eligibility: 'Applicants must be doctoral students.', fee: { state: 'confirmed', displayLabel: 'USD 25 application fee', summary: 'Application fee: USD 25.', amount: 25, currency: 'USD' }, evidence: [] }], followUpChecks: [], duplicateChecks: [] }
    const verifyResponse = await handleAdminResearchWorkflowRequest(request(`/api/admin/research-workflow/schedule/tasks/${verifyTask}/complete`, { method: 'POST', body: { result: JSON.stringify(unsupportedUpdate), citations: [], provider: 'manual' } }), env, access)
    assert.equal(verifyResponse.status, 200, 'a factual update without a provider citation and primary quote is skipped with a warning instead of blocking the whole task')
    assert.equal((await verifyResponse.json()).issues.length, 1)
    assert.equal((await db.prepare("SELECT state FROM opportunity_claims WHERE opportunity_id = ? AND claim_kind = 'eligibility'").bind(opportunityId).first()).state, 'not_stated')
    assert.equal((await db.prepare("SELECT state FROM opportunity_claims WHERE opportunity_id = ? AND claim_kind = 'fee'").bind(opportunityId).first()).state, 'unclear')
    assert.equal((await db.prepare('SELECT status FROM weekly_research_tasks WHERE task_id = ?').bind(verifyTask).first()).status, 'complete')
    log('uncited facts remain unchanged while the checked task completes with a specific warning')

    const verifiedTask = 'weekly-playground-verified-update-smoke'
    const verifiedRun = '00000000-0000-4000-8000-000000000717'
    await db.batch([
      db.prepare(`INSERT INTO prompt_workflow_runs(run_id, as_of_date, created_at, updated_at, workflow_status)
        VALUES (?, '2026-12-14', ?, ?, 'queued')`).bind(verifiedRun, now, now),
      db.prepare(`INSERT INTO weekly_research_tasks(task_id, task_date, weekday, task_order, task_type, status, run_id, playground_path, created_at, updated_at)
        VALUES (?, '2099-12-28', 1, 0, 'verify', 'manual_required', ?, '#staff-playground', ?, ?)`)
        .bind(verifiedTask, verifiedRun, now, now),
    ])

    const verifiedUpdate = { checkedOpportunityIds: [opportunityId], updates: [{ opportunityId, recordVersion, recordTitle: opportunityTitle, recordOrganizer: opportunityOrganizer, sourceUrl, sourceAuthority: 'official',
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
      verifiedResponse = await handleAdminResearchWorkflowRequest(request(`/api/admin/research-workflow/schedule/tasks/${verifiedTask}/complete`, { method: 'POST', body: {
        result: JSON.stringify(verifiedUpdate), citations: [{ url: sourceUrl, title: 'Synthetic official announcement', excerpt: null }], provider: 'manual',
      } }), env, access)
    } finally { globalThis.fetch = originalFetch }
    assert.equal(verifiedResponse.status, 200, `official eligibility and fee evidence apply: ${JSON.stringify(await verifiedResponse.clone().json())}`)
    assert.equal((await db.prepare("SELECT state, display_label FROM opportunity_claims WHERE opportunity_id = ? AND claim_kind = 'eligibility'").bind(opportunityId).first()).display_label, 'Applicants must be doctoral students.')
    assert.equal((await db.prepare("SELECT state, amount, currency FROM opportunity_claims WHERE opportunity_id = ? AND claim_kind = 'fee'").bind(opportunityId).first()).amount, 25)
    assert.equal((await db.prepare('SELECT status FROM weekly_research_tasks WHERE task_id = ?').bind(verifiedTask).first()).status, 'complete')
    recordVersion = (await db.prepare('SELECT updated_at FROM opportunities WHERE opportunity_id = ?').bind(opportunityId).first()).updated_at
    log('official linked-page quotes update eligibility and fee claims, retain evidence, and complete the verification task')

    const diagnosticsRun = '00000000-0000-4000-8000-000000000714'
    const diagnosticsTask = 'weekly-playground-diagnostics-smoke'
    await db.batch([
      db.prepare(`INSERT INTO prompt_workflow_runs(run_id, as_of_date, created_at, updated_at, workflow_status)
        VALUES (?, '2026-12-14', ?, ?, 'queued')`).bind(diagnosticsRun, now, now),
      db.prepare(`INSERT INTO weekly_research_tasks(task_id, task_date, weekday, task_order, task_type, status, run_id, playground_path, created_at, updated_at)
        VALUES (?, '2099-12-27', 0, 0, 'refine', 'manual_required', ?, '#staff-playground', ?, ?)`)
        .bind(diagnosticsTask, diagnosticsRun, now, now),
    ])
    const unlinkedUrl = 'https://external.example.test/application'
    const unlinkedResult = { checkedOpportunityIds: [opportunityId], updates: [{ opportunityId, recordVersion, recordTitle: opportunityTitle, recordOrganizer: opportunityOrganizer, sourceUrl: unlinkedUrl, sourceAuthority: 'official',
      eligibility: 'Applicants must be doctoral students.', evidence: [{ field: 'eligibility', url: unlinkedUrl, quote: 'Applicants must be doctoral students.', authorityRole: 'primary' }] }], followUpChecks: [], duplicateChecks: [] }
    const unlinkedResponse = await handleAdminResearchWorkflowRequest(request(`/api/admin/research-workflow/schedule/tasks/${diagnosticsTask}/complete`, { method: 'POST', body: { result: JSON.stringify(unlinkedResult), citations: [], provider: 'manual' } }), env, access)
    assert.equal(unlinkedResponse.status, 200)
    const unlinkedBody = await unlinkedResponse.json()
    assert.match(unlinkedBody.issues[0].reason, /host that is not linked to this card/)
    assert.equal((await db.prepare('SELECT status FROM weekly_research_tasks WHERE task_id = ?').bind(diagnosticsTask).first()).status, 'complete')
    log('an unlinked evidence host is explained and skipped without blocking other work')

    const identityTask = 'weekly-playground-identity-diagnostics-smoke'
    const identityRun = '00000000-0000-4000-8000-000000000726'
    await db.batch([
      db.prepare(`INSERT INTO prompt_workflow_runs(run_id, as_of_date, created_at, updated_at, workflow_status)
        VALUES (?, '2026-12-14', ?, ?, 'queued')`).bind(identityRun, now, now),
      db.prepare(`INSERT INTO weekly_research_tasks(task_id, task_date, weekday, task_order, task_type, status, run_id, playground_path, created_at, updated_at)
        VALUES (?, '2099-12-24', 4, 0, 'refine', 'manual_required', ?, '#staff-playground', ?, ?)`)
        .bind(identityTask, identityRun, now, now),
    ])
    const wrongIdentity = { checkedOpportunityIds: [opportunityId], updates: [{ opportunityId, recordVersion, recordTitle: 'A different opportunity', recordOrganizer: opportunityOrganizer, sourceUrl,
      sourceAuthority: 'official', eligibility: 'Applicants must be doctoral students.', evidence: [{ field: 'eligibility', url: sourceUrl,
        quote: 'Applicants must be doctoral students.', authorityRole: 'primary' }] }], followUpChecks: [], duplicateChecks: [] }
    const identityResponse = await handleAdminResearchWorkflowRequest(request(`/api/admin/research-workflow/schedule/tasks/${identityTask}/complete`, { method: 'POST', body: { result: JSON.stringify(wrongIdentity), citations: [], provider: 'manual' } }), env, access)
    assert.equal(identityResponse.status, 200)
    assert.match((await identityResponse.json()).issues[0].reason, /title or organizer does not match this card ID/)
    log('the server identifies and skips facts assigned to a different card ID')

    const pdfTask = 'weekly-playground-pdf-diagnostics-smoke'
    const pdfRun = '00000000-0000-4000-8000-000000000727'
    await db.batch([
      db.prepare(`INSERT INTO prompt_workflow_runs(run_id, as_of_date, created_at, updated_at, workflow_status)
        VALUES (?, '2026-12-14', ?, ?, 'queued')`).bind(pdfRun, now, now),
      db.prepare(`INSERT INTO weekly_research_tasks(task_id, task_date, weekday, task_order, task_type, status, run_id, playground_path, created_at, updated_at)
        VALUES (?, '2099-12-23', 3, 0, 'refine', 'manual_required', ?, '#staff-playground', ?, ?)`)
        .bind(pdfTask, pdfRun, now, now),
    ])
    const pdfUrl = 'https://source.example.test/call.pdf'
    const pdfResult = { checkedOpportunityIds: [opportunityId], updates: [{ opportunityId, recordVersion, recordTitle: opportunityTitle, recordOrganizer: opportunityOrganizer, sourceUrl: pdfUrl,
      sourceAuthority: 'official', eligibility: 'Applicants must be doctoral students.', evidence: [{ field: 'eligibility', url: pdfUrl,
        quote: 'Applicants must be doctoral students.', authorityRole: 'primary' }] }], followUpChecks: [], duplicateChecks: [] }
    const pdfResponse = await handleAdminResearchWorkflowRequest(request(`/api/admin/research-workflow/schedule/tasks/${pdfTask}/complete`, { method: 'POST', body: { result: JSON.stringify(pdfResult), citations: [], provider: 'manual' } }), env, access)
    assert.equal(pdfResponse.status, 200)
    assert.match((await pdfResponse.json()).issues[0].reason, /PDF.*HTML pages only/)
    log('PDF evidence gets a specific supported-format explanation instead of a generic verification failure')

    const noOpRun = '00000000-0000-4000-8000-000000000715'
    const noOpTask = 'weekly-playground-noop-smoke'
    await db.batch([
      db.prepare(`INSERT INTO prompt_workflow_runs(run_id, as_of_date, created_at, updated_at, workflow_status)
        VALUES (?, '2026-12-14', ?, ?, 'queued')`).bind(noOpRun, now, now),
      db.prepare(`INSERT INTO weekly_research_tasks(task_id, task_date, weekday, task_order, task_type, status, run_id, playground_path, created_at, updated_at)
        VALUES (?, '2099-12-26', 6, 0, 'refine', 'manual_required', ?, '#staff-playground', ?, ?)`)
        .bind(noOpTask, noOpRun, now, now),
    ])
    const alreadyKnown = 'Applicants must be doctoral students.'
    const noOpResult = { checkedOpportunityIds: [opportunityId], updates: [{ opportunityId, recordVersion, recordTitle: opportunityTitle, recordOrganizer: opportunityOrganizer, sourceUrl, sourceAuthority: 'official', eligibility: alreadyKnown,
      evidence: [{ field: 'eligibility', url: sourceUrl, quote: alreadyKnown, authorityRole: 'primary' }] }], followUpChecks: [], duplicateChecks: [] }
    globalThis.fetch = async input => String(input).endsWith('/robots.txt')
      ? new Response('User-agent: *\nAllow: /', { status: 200, headers: { 'Content-Type': 'text/plain' } })
      : new Response('<html><body>Applicants must be doctoral students.</body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
    let noOpResponse
    try {
      noOpResponse = await handleAdminResearchWorkflowRequest(request(`/api/admin/research-workflow/schedule/tasks/${noOpTask}/complete`, { method: 'POST', body: { result: JSON.stringify(noOpResult), citations: [], provider: 'manual' } }), env, access)
    } finally { globalThis.fetch = originalFetch }
    assert.equal(noOpResponse.status, 200, `verified no-change facts do not block task completion: ${JSON.stringify(await noOpResponse.clone().json())}`)
    assert.equal((await noOpResponse.json()).applied, 0)
    log('a verified result that confirms already-saved data completes cleanly without inventing a change')

    const naturalDateRun = '00000000-0000-4000-8000-000000000716'
    const naturalDateTask = 'weekly-playground-natural-date-smoke'
    await db.batch([
      db.prepare(`INSERT INTO prompt_workflow_runs(run_id, as_of_date, created_at, updated_at, workflow_status)
        VALUES (?, '2026-12-14', ?, ?, 'queued')`).bind(naturalDateRun, now, now),
      db.prepare(`INSERT INTO weekly_research_tasks(task_id, task_date, weekday, task_order, task_type, status, run_id, playground_path, created_at, updated_at)
        VALUES (?, '2099-12-25', 5, 0, 'verify', 'manual_required', ?, '#staff-playground', ?, ?)`)
        .bind(naturalDateTask, naturalDateRun, now, now),
    ])
    const naturalDateQuote = 'Deadline: November 1, 2026'
    const naturalDateResult = { checkedOpportunityIds: [opportunityId], updates: [{ opportunityId, recordVersion, recordTitle: opportunityTitle, recordOrganizer: opportunityOrganizer,
      sourceUrl, sourceAuthority: 'official', deadline: '2026-11-01', openState: 'closed', eventDate: '2027-08-30', locationMode: 'online',
      evidence: [{ field: 'deadline', url: sourceUrl, quote: naturalDateQuote, authorityRole: 'primary' }] }], followUpChecks: [], duplicateChecks: [] }
    globalThis.fetch = async input => String(input).endsWith('/robots.txt')
      ? new Response('User-agent: *\\nAllow: /', { status: 200, headers: { 'Content-Type': 'text/plain' } })
      : new Response(`<html><body>${naturalDateQuote}</body></html>`, { status: 200, headers: { 'Content-Type': 'text/html' } })
    let naturalDateResponse
    try {
      naturalDateResponse = await handleAdminResearchWorkflowRequest(request(`/api/admin/research-workflow/schedule/tasks/${naturalDateTask}/complete`, { method: 'POST', body: {
        result: JSON.stringify(naturalDateResult), citations: [], provider: 'manual',
      } }), env, access)
    } finally { globalThis.fetch = originalFetch }
    assert.equal(naturalDateResponse.status, 200, `a dated past deadline is accepted while unsupported sibling fields are skipped: ${JSON.stringify(await naturalDateResponse.clone().json())}`)
    const naturalDateBody = await naturalDateResponse.json()
    assert.equal(naturalDateBody.status, 'complete')
    assert.equal(naturalDateBody.issues.length, 2, 'unsupported event-date and location claims are disclosed as warnings')
    assert.equal((await db.prepare('SELECT open_state FROM opportunities WHERE opportunity_id = ?').bind(opportunityId).first()).open_state, 'closed')
    assert.equal((await db.prepare('SELECT starts_on FROM opportunity_claims WHERE opportunity_id = ? AND claim_kind = \'deadline\'').bind(opportunityId).first()).starts_on, '2026-11-01')
    assert.equal((await db.prepare('SELECT status FROM weekly_research_tasks WHERE task_id = ?').bind(naturalDateTask).first()).status, 'complete')
    log('month-name deadline evidence correctly marks an expired call closed; unsupported date/location claims are skipped with diagnostics rather than blocking verified work')

    const scopeRun = '00000000-0000-4000-8000-000000000720'
    const scopeTask = 'weekly-playground-scope-smoke'
    const scopeIds = Array.from({ length: 35 }, (_, index) => `weekly-scope-opportunity-${String(index).padStart(2, '0')}`)
    await db.batch([
      db.prepare(`INSERT INTO prompt_workflow_runs(run_id, as_of_date, created_at, updated_at, workflow_status)
        VALUES (?, '2026-12-16', ?, ?, 'queued')`).bind(scopeRun, now, now),
      db.prepare(`INSERT INTO weekly_research_tasks(task_id, task_date, weekday, task_order, task_type, status, run_id, playground_path, created_at, updated_at)
        VALUES (?, '2099-12-20', 0, 0, 'verify', 'manual_required', ?, '#staff-playground', ?, ?)`)
        .bind(scopeTask, scopeRun, now, now),
      ...scopeIds.map((id, index) => db.prepare(`INSERT INTO opportunities(opportunity_id, title, organizer, opportunity_type, summary, location_mode,
        location_label, open_state, editorial_state, record_mode, featured, created_at, updated_at)
        VALUES (?, ?, 'Synthetic scope organizer', 'conference', 'Synthetic record for weekly scope rotation.', 'unknown', 'Not available',
          'unknown', 'draft', 'illustrative', 0, ?, ?)`)
        .bind(id, `Synthetic scope opportunity ${String(index).padStart(2, '0')}`, now, now)),
    ])
    const { buildCurrentWeeklyTaskPrompt } = await vite.ssrLoadModule('/worker/identity/scheduled-prompt-workflow.ts')
    const promptRecords = async taskId => {
      const prompt = await buildCurrentWeeklyTaskPrompt(db, 'verify', '2026-12-16', taskId)
      return JSON.parse(prompt.slice(prompt.lastIndexOf('Catalogue records:\n') + 'Catalogue records:\n'.length))
    }
    const firstScope = await promptRecords(scopeTask)
    const persistedScope = JSON.parse((await db.prepare('SELECT selected_opportunity_ids_json FROM weekly_research_tasks WHERE task_id = ?').bind(scopeTask).first()).selected_opportunity_ids_json)
    assert.equal(firstScope.opportunities.length, 30, 'task scope stays within the prompt size cap')
    assert.deepEqual(new Set(firstScope.opportunities.map(item => item.opportunityId)), new Set(persistedScope))
    await db.batch(persistedScope.map(id => db.prepare(`INSERT INTO weekly_research_task_review_state(task_type, opportunity_id, last_checked_on, last_task_id)
      VALUES ('verify', ?, '2026-12-16', ?) ON CONFLICT(task_type, opportunity_id) DO UPDATE SET last_checked_on = excluded.last_checked_on, last_task_id = excluded.last_task_id`).bind(id, scopeTask)))
    const retryScope = await promptRecords(scopeTask)
    assert.deepEqual(retryScope.opportunities.map(item => item.opportunityId), firstScope.opportunities.map(item => item.opportunityId), 'retry retains the original task IDs')
    const nextTask = 'weekly-playground-scope-next-smoke'
    await db.prepare(`INSERT INTO weekly_research_tasks(task_id, task_date, weekday, task_order, task_type, status, run_id, playground_path, created_at, updated_at)
      VALUES (?, '2099-12-21', 1, 0, 'verify', 'manual_required', ?, '#staff-playground', ?, ?)`)
      .bind(nextTask, scopeRun, now, now).run()
    const nextScope = await promptRecords(nextTask)
    assert.ok(scopeIds.slice(30).every(id => nextScope.opportunities.some(item => item.opportunityId === id)), 'the next task reaches records outside the previous 30-card scope')
    log('weekly task scopes remain stable across retries, cap at 30 records, and rotate to untouched records on the next task')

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

    const externalFormatRun = '00000000-0000-4000-8000-000000000723'
    const externalSourceUrl = 'https://updates.example.test/aef-2027'
    const promisedQuote = 'Further eligibility details will be announced in February 2027.'
    const externalItem = {
      title: 'Synthetic 2027 heritage research grant', organizer: 'Synthetic heritage institute', opportunityType: 'grant',
      summary: 'A synthetic grant record used to verify the external full-workflow Drafts import contract.',
      locationMode: 'unknown', locationLabel: null, openState: 'open', leadStatus: 'open_now',
      fields: ['archaeology'], topics: ['Ancient Egypt'], formats: ['grant_application'], deadline: '2027-03-01', eventDate: null,
      costSupport: { state: 'not_applicable', coverage: 'unknown', summary: 'Participant cost support is not applicable.' },
      sourceUrl: externalSourceUrl, excerpt: 'Applications are open for the synthetic 2027 heritage research grant.',
      evidence: [
        { field: 'applicationStatus', quote: 'Applications are open for the synthetic 2027 heritage research grant.', url: externalSourceUrl, authorityRole: 'primary' },
        { field: 'eligibility', quote: promisedQuote, url: externalSourceUrl, authorityRole: 'primary' },
      ],
      followUps: [{ field: 'eligibility', expectedDate: '2027-02-01', sourceUrl: externalSourceUrl, quote: promisedQuote }],
      taxonomySuggestions: [], sourceAuthority: 'official', reviewReason: 'Synthetic local contract verification only.',
    }
    await db.batch([
      db.prepare(`INSERT INTO prompt_workflow_runs(run_id, as_of_date, created_at, updated_at, workflow_status)
        VALUES (?, '2026-12-16', ?, ?, 'queued')`).bind(externalFormatRun, now, now),
      db.prepare(`INSERT INTO prompt_workflow_stage_results(run_id, stage_id, prompt_version, prompt_text, provider_id, requested_model_id,
        web_search_requested, response_text, citations_json, completed_at)
        VALUES (?, 'format', 'v1', 'external full workflow prompt', 'manual', 'external agent', 0, ?, '[]', ?)`)
        .bind(externalFormatRun, JSON.stringify([externalItem]), now),
    ])
    const externalImportResponse = await handleAdminResearchWorkflowRequest(request(`/api/admin/research-workflow/runs/${externalFormatRun}/review-items`, {
      method: 'POST', body: { items: [externalItem] },
    }), env, access)
    assert.equal(externalImportResponse.status, 200, `Stage 4 JSON emitted by the format prompt is accepted: ${JSON.stringify(await externalImportResponse.clone().json())}`)
    const externalImportBody = await externalImportResponse.json()
    assert.equal(externalImportBody.drafts.length, 1, 'a valid full-workflow item reaches Drafts')
    assert.equal(externalImportBody.followUpsQueued, 1, 'a source-supported future detail is scheduled for rechecking')
    const queuedFollowUp = await db.prepare(`SELECT field_name, source_url, source_quote, expected_on, status FROM opportunity_rechecks WHERE opportunity_id = ?`)
      .bind(externalImportBody.drafts[0].opportunityId).first()
    assert.deepEqual(queuedFollowUp, { field_name: 'eligibility', source_url: externalSourceUrl, source_quote: promisedQuote, expected_on: '2027-02-01', status: 'waiting' })
    log('the full Stage 4 output contract accepts followUps, creates the draft, and queues its promised detail for a later check')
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
