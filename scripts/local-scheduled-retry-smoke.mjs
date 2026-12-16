import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { getPlatformProxy } from 'wrangler'
import { localMigrationCount } from './local-smoke-utils.mjs'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const runtimeTemp = resolve(projectRoot, '.wrangler', 'runtime-tmp')
mkdirSync(runtimeTemp, { recursive: true })
for (const key of ['TEMP', 'TMP', 'TMPDIR', 'LOCALAPPDATA']) process.env[key] = runtimeTemp
const testStateDirectory = resolve(runtimeTemp, `scheduled-retry-smoke-${crypto.randomUUID()}`)
const log = message => console.log(`[local scheduled retry smoke] ${message}`)

function cairoDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}

function nextDate(date) {
  const value = new Date(`${date}T00:00:00Z`)
  value.setUTCDate(value.getUTCDate() + 1)
  return value.toISOString().slice(0, 10)
}

async function main() {
  assert.ok(testStateDirectory.startsWith(`${runtimeTemp}${sep}`), 'disposable D1 data remains under ignored local runtime storage')
  let platform
  let vite
  const originalFetch = globalThis.fetch
  let providerRequests = 0

  try {
    const migration = spawnSync(process.execPath, [
      resolve(projectRoot, 'scripts', 'run-local-runtime.mjs'), 'wrangler',
      'd1', 'migrations', 'apply', 'oppserve-local', '--local',
      '--persist-to', testStateDirectory, '--config', 'wrangler.local.jsonc',
    ], { cwd: projectRoot, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    if (migration.error) throw migration.error
    if (migration.status !== 0) throw new Error(`Migrations failed: ${migration.stderr || migration.stdout}`)

    platform = await getPlatformProxy({
      configPath: resolve(projectRoot, 'wrangler.local.jsonc'),
      envFiles: [],
      persist: { path: resolve(testStateDirectory, 'v3') },
      remoteBindings: false,
    })
    vite = await createServer({
      configFile: false,
      root: projectRoot,
      logLevel: 'error',
      server: { middlewareMode: true },
      appType: 'custom',
    })
    const db = platform.env.CATALOGUE_DB
    assert.ok(db, 'local D1 binding is available')
    const migrationCount = await db.prepare('SELECT COUNT(*) AS count FROM d1_migrations').first()
    assert.equal(migrationCount.count, localMigrationCount(projectRoot), 'all migrations applied to the disposable local database')
    const scheduleDefaults = await db.prepare('SELECT weekday, task_type, secondary_task_type FROM weekly_research_schedule ORDER BY weekday').all()
    assert.deepEqual((scheduleDefaults.results ?? []).map(row => [row.task_type, row.secondary_task_type]), [
      ['discover', 'classify'], ['refine', 'classify'], ['verify', 'classify'], ['update', 'classify'],
      ['discover', 'classify'], ['refine', 'classify'], ['publish', 'classify'],
    ], 'the initial schedule gives discovery two days, refinement two days, and a text-only classification follow-up daily')

    const { createScheduledPromptWorkflowRun, advanceScheduledPromptWorkflow } = await vite.ssrLoadModule('/worker/identity/scheduled-prompt-workflow.ts')
    const { createManualEditorialDraft } = await vite.ssrLoadModule('/worker/editorial/opportunity-draft-store.ts')
    const today = cairoDate()
    const weekday = new Date(`${today}T00:00:00Z`).getUTCDay()
    const now = new Date().toISOString()
    await db.prepare(`INSERT INTO weekly_research_schedule(weekday, task_type, secondary_task_type, updated_at) VALUES (?, 'discover', NULL, ?)
      ON CONFLICT(weekday) DO UPDATE SET task_type = 'discover', secondary_task_type = NULL, updated_at = excluded.updated_at`).bind(weekday, now).run()

    // Provider calls are fully synthetic. Both scheduled live-search routes return
    // quota errors, matching the failure mode this retry cap is meant to contain.
    globalThis.fetch = async () => {
      providerRequests++
      return Response.json({ error: { message: 'synthetic quota exhaustion' } }, { status: 429 })
    }
    const env = { CATALOGUE_DB: db, GROQ_API_KEY: 'synthetic', OPENROUTER_API_KEY: 'synthetic' }
    await createScheduledPromptWorkflowRun(env)
    const task = await db.prepare('SELECT task_id, run_id FROM weekly_research_tasks WHERE task_date = ?').bind(today).first()
    assert.ok(task?.run_id, 'discovery task is linked to its persisted workflow run')

    const runState = async () => db.prepare('SELECT workflow_status, retry_days_used, next_retry_date FROM prompt_workflow_runs WHERE run_id = ?').bind(task.run_id).first()
    const taskState = async () => db.prepare('SELECT status, retry_attempts FROM weekly_research_tasks WHERE task_id = ?').bind(task.task_id).first()

    await advanceScheduledPromptWorkflow(env)
    let run = await runState()
    let row = await taskState()
    assert.equal(run.retry_days_used, 0, 'initial quota block does not consume one of the three retry days')
    assert.equal(run.next_retry_date, nextDate(today), 'the retry is scheduled for the next Cairo date')
    assert.equal(run.workflow_status, 'queued')
    assert.equal(row.status, 'waiting_quota')
    assert.equal(row.retry_attempts, 0)

    for (let retry = 1; retry <= 3; retry++) {
      // Advance the persisted calendar date without waiting overnight. This changes
      // only the retry schedule in the disposable D1 database.
      await db.prepare('UPDATE prompt_workflow_runs SET next_retry_date = ? WHERE run_id = ?')
        .bind(today, task.run_id).run()
      await advanceScheduledPromptWorkflow(env)
      run = await runState()
      row = await taskState()
      assert.equal(run.retry_days_used, retry, `retry day ${retry} is counted when it begins`)
      assert.equal(row.retry_attempts, retry, `task retry attempt ${retry} is persisted`)
      if (retry < 3) {
        assert.equal(run.workflow_status, 'queued', `retry day ${retry} schedules one more retry`)
        assert.equal(run.next_retry_date, nextDate(today), `retry day ${retry} persists the next Cairo date`)
        assert.equal(row.status, 'waiting_quota')
      } else {
        assert.equal(run.workflow_status, 'failed', 'the run fails after the third additional retry day')
        assert.equal(run.next_retry_date, null, 'an exhausted run has no further retry date')
        assert.equal(row.status, 'failed')
      }
    }

    const requestCountAtExhaustion = providerRequests
    await advanceScheduledPromptWorkflow(env)
    assert.equal(providerRequests, requestCountAtExhaustion, 'an exhausted run is not called a fifth time')
    assert.equal(providerRequests, 8, 'each of four total days attempted Groq and OpenRouter once')
    log('quota-blocked discovery runs receive exactly three additional retry days, with retry dates and counters persisted')

    await db.prepare('DELETE FROM weekly_research_tasks WHERE task_date = ?').bind(today).run()
    await db.prepare(`INSERT INTO weekly_research_schedule(weekday, task_type, secondary_task_type, updated_at) VALUES (?, 'discover', 'classify', ?)
      ON CONFLICT(weekday) DO UPDATE SET task_type = 'discover', secondary_task_type = 'classify', updated_at = excluded.updated_at`).bind(weekday, now).run()
    globalThis.fetch = async (_input, init) => {
      providerRequests++
      const requestBody = JSON.parse(String(init?.body ?? '{}'))
      if (requestBody.tools || requestBody.plugins) return Response.json({ error: { message: 'synthetic search quota exhaustion' } }, { status: 429 })
      return Response.json({ model: 'openai/gpt-oss-120b', choices: [{ finish_reason: 'stop', message: { content: '[]' } }],
        usage: { prompt_tokens: 50, completion_tokens: 2, total_tokens: 52 } })
    }
    await createScheduledPromptWorkflowRun(env)
    const fallbackTasks = await db.prepare('SELECT task_id, task_order, task_type FROM weekly_research_tasks WHERE task_date = ? ORDER BY task_order').bind(today).all()
    const fallbackCore = fallbackTasks.results?.find(row => row.task_order === 0)
    const fallbackClassify = fallbackTasks.results?.find(row => row.task_order === 1)
    assert.ok(fallbackCore && fallbackClassify, 'the scheduled discovery day includes an optional classification follow-up')
    await advanceScheduledPromptWorkflow(env)
    const blockedCore = await db.prepare('SELECT status, next_retry_date FROM weekly_research_tasks WHERE task_id = ?').bind(fallbackCore.task_id).first()
    assert.equal(blockedCore.status, 'waiting_quota', 'the core search task records its quota block before the fallback task is selected')
    await advanceScheduledPromptWorkflow(env)
    const textFallback = await db.prepare('SELECT status, provider_id, requested_model_id FROM weekly_research_tasks WHERE task_id = ?').bind(fallbackClassify.task_id).first()
    assert.equal(textFallback.provider_id, 'groq', 'classification uses a text-only provider route after search quota is exhausted')
    assert.equal(textFallback.status, 'manual_required', 'the text-only fallback result is retained for Playground completion')
    assert.ok(blockedCore.next_retry_date > today, 'the discovery core remains scheduled for next-day retry')
    log('a text-only classification follow-up runs after search quota exhaustion while discovery remains queued for retry')

    await db.prepare('DELETE FROM weekly_research_tasks WHERE task_date = ?').bind(today).run()
    await db.prepare(`INSERT INTO weekly_research_schedule(weekday, task_type, secondary_task_type, updated_at) VALUES (?, 'verify', NULL, ?)
      ON CONFLICT(weekday) DO UPDATE SET task_type = 'verify', secondary_task_type = NULL, updated_at = excluded.updated_at`).bind(weekday, now).run()
    globalThis.fetch = async () => Response.json({
      model: 'openai/gpt-oss-120b',
      choices: [{ finish_reason: 'stop', message: { content: '[]', annotations: [] } }],
      usage: { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102 },
    })
    await createScheduledPromptWorkflowRun(env)
    const editorialTask = await db.prepare('SELECT task_id, run_id FROM weekly_research_tasks WHERE task_date = ?').bind(today).first()
    assert.ok(editorialTask?.run_id, 'non-discovery scheduled task is linked to its own resumable workflow run')
    await advanceScheduledPromptWorkflow(env)
    const savedTask = await db.prepare('SELECT status, task_prompt, task_result, provider_id, task_citations_json FROM weekly_research_tasks WHERE task_id = ?')
      .bind(editorialTask.task_id).first()
    assert.equal(savedTask.status, 'manual_required', 'successful research is persisted for the Playground handoff')
    assert.match(savedTask.task_prompt, /Task: verify/)
    assert.equal(savedTask.task_result, '[]')
    assert.equal(savedTask.provider_id, 'groq')
    assert.equal(savedTask.task_citations_json, '[]')
    log('non-discovery tasks execute with search, persist prompt/result/provider metadata, and enter the Playground review state')

    await db.prepare('DELETE FROM weekly_research_tasks WHERE task_date = ?').bind(today).run()
    const sourceUrl = 'https://scheduled.example.test/opportunities/research-call'
    const sourceId = 'scheduled-test-source'
    const { prepareHighConfidenceCandidateDraft } = await vite.ssrLoadModule('/worker/ingestion/auto-publish-opportunity.ts')
    await db.prepare(`INSERT INTO sources (source_id, name, homepage_url, source_category, trust_state, added_by, enabled, created_at)
      VALUES (?, 'Scheduled test source', 'https://scheduled.example.test/', 'funding_organization', 'trusted', 'editor', 1, ?)`)
      .bind(sourceId, now).run()

    const monitoredCandidateId = `candidate-${'a'.repeat(64)}`
    const monitoredFetchId = `scheduled-fetch-${crypto.randomUUID()}`
    const monitoredUrl = 'https://scheduled.example.test/opportunities/monitored-grant'
    const monitoredTitle = 'Local monitored-source grant opportunity'
    const monitoredOrganizer = 'Scheduled Test Source'
    const monitoredSummary = 'A synthetic monitored-source grant for testing the shared weekly draft and publication path.'
    const monitoredDeadline = '2027-01-15'
    const openRouteQuote = 'Applications are now open for the research grant.'
    await db.prepare(`INSERT INTO source_fetch_runs (run_id, source_id, started_at, finished_at, state, items_seen, candidates_added, items_skipped)
      VALUES (?, ?, ?, ?, 'succeeded', 1, 1, 0)`).bind(monitoredFetchId, sourceId, now, now).run()
    await db.prepare(`INSERT INTO source_candidates (candidate_id, fingerprint, source_id, run_id, source_page_url, item_url,
      title, summary, excerpt, parser_kind, observed_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'rss', ?, ?)`)
      .bind(monitoredCandidateId, 'b'.repeat(64), sourceId, monitoredFetchId, sourceUrl, monitoredUrl,
        monitoredTitle, monitoredSummary, openRouteQuote, now, now).run()
    await db.prepare(`INSERT INTO source_candidate_ai_jobs (candidate_id, state, provider_id, model_id, result_json, next_attempt_at, created_at, updated_at)
      VALUES (?, 'ready_for_review', 'gemini', 'synthetic-model', '{}', ?, ?, ?)`)
      .bind(monitoredCandidateId, now, now, now).run()
    const supported = (text, quote) => ({ state: 'supported', values: [{ text, quote }] })
    const unknown = { state: 'unknown', values: [] }
    const monitoredSuggestion = {
      title: supported(monitoredTitle, monitoredTitle),
      organizer: supported(monitoredOrganizer, monitoredOrganizer),
      opportunityType: supported('grant', 'Research grants are available.'),
      actionability: supported('actionable_opportunity', openRouteQuote),
      fundingStatus: unknown,
      fields: { state: 'supported', values: [{ text: 'archaeology', quote: 'The grant supports archaeological fieldwork.' }] },
      interestTags: unknown,
      eventScope: unknown,
      summary: supported(monitoredSummary, monitoredSummary),
      participationFormat: supported('grant_application', 'Submit a grant application.'),
      location: unknown,
      eventDate: unknown,
      deadline: supported(monitoredDeadline, `The application deadline is ${monitoredDeadline}.`),
      eligibility: unknown,
      fee: unknown,
      participationCosts: unknown,
      funding: unknown,
    }
    const monitoredPrepared = await prepareHighConfidenceCandidateDraft({ env: { CATALOGUE_DB: db },
      candidateId: monitoredCandidateId, sourceTrustRating: 5, now: new Date(now),
      decision: { candidateId: monitoredCandidateId, disposition: 'auto_publish', relevanceScore: 0.99, confidence: 0.99, reasonCode: 'strong_fit' },
      result: { candidateId: monitoredCandidateId, suggestion: monitoredSuggestion, retrievedUrl: monitoredUrl,
        retrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS', dates: { eventDate: 'unknown', deadline: 'iso_date' },
        needsHumanReview: true, evidenceCheck: 'all_quotes_matched' },
    })
    assert.equal(monitoredPrepared.outcome, 'draft_created', `a high-confidence monitored-source result is staged as a private draft: ${JSON.stringify(monitoredPrepared)}`)
    const monitoredDraft = await db.prepare('SELECT editorial_state, record_mode, open_state, published_at FROM opportunities WHERE opportunity_id = ?')
      .bind(monitoredPrepared.opportunityId).first()
    assert.deepEqual({ state: monitoredDraft.editorial_state, mode: monitoredDraft.record_mode, open: monitoredDraft.open_state, publishedAt: monitoredDraft.published_at },
      { state: 'draft', mode: 'illustrative', open: 'open', publishedAt: null }, 'the monitored candidate is not public before the common schedule gate')
    const { publishScheduledEligibleDrafts } = await vite.ssrLoadModule('/worker/editorial/opportunity-draft-store.ts')
    const monitoredPublication = await publishScheduledEligibleDrafts({ CATALOGUE_DB: db }, { asOfDate: today })
    assert.equal(monitoredPublication.ok, true)
    assert.ok(monitoredPublication.published.includes(monitoredPrepared.opportunityId), 'the shared scheduled gate publishes an eligible monitored-source draft')
    log('monitored-source candidates enter private Drafts and use the same scheduled publication gate')

    const created = await createManualEditorialDraft({ CATALOGUE_DB: db }, { editorId: 'system:prompt-workflow', payload: {
      sourceId, title: 'Local scheduled update test opportunity', organizer: 'Scheduled Test Source', type: 'grant',
      summary: 'A synthetic opportunity used to verify scheduled evidence updates and promised-detail tracking. The deadline was previously 10 January 2027.',
      locationMode: 'unknown', locationLabel: 'Needs editor review', openState: 'open', eventDate: null, deadline: '2027-01-10', fields: ['archaeology'],
      topics: ['Archaeological fieldwork'], formats: ['grant_application'], pageUrl: sourceUrl,
      excerpt: 'The deadline was previously 10 January 2027.',
      evidence: [
        { id: `ev-${crypto.randomUUID().replaceAll('-', '')}`, sourceId, fieldPath: 'deadline', authorityRole: 'primary',
          pageUrl: sourceUrl, excerpt: 'The deadline was previously 10 January 2027.', confidence: 0.7 },
        { id: `ev-${crypto.randomUUID().replaceAll('-', '')}`, sourceId, fieldPath: 'other', authorityRole: 'primary',
          pageUrl: sourceUrl, excerpt: 'Applications are currently open.', confidence: 0.7 },
      ],
    } })
    assert.equal(created.ok, true, 'synthetic existing opportunity draft is created')
    // Seed a legacy duplicate directly: current creation paths correctly reject
    // duplicates, while this update task must still consolidate older records.
    const duplicateOpportunityId = `opp-${crypto.randomUUID().replaceAll('-', '')}`
    const duplicateEvidenceId = `ev-${crypto.randomUUID().replaceAll('-', '')}`
    await db.batch([
      db.prepare(`INSERT INTO opportunities(opportunity_id, title, organizer, opportunity_type, summary, location_mode, location_label,
        open_state, editorial_state, record_mode, featured, created_at, updated_at, checked_at, published_at)
        VALUES (?, 'Local scheduled update test opportunity', 'Scheduled Test Source', 'grant',
          'An additional synthetic note explaining that this same research opportunity offers a defined project period and archive access.',
          'unknown', 'Needs editor review', 'unknown', 'draft', 'illustrative', 0, ?, ?, NULL, NULL)`)
        .bind(duplicateOpportunityId, now, now),
      db.prepare('INSERT INTO source_opportunities(source_id, opportunity_id) VALUES (?, ?)').bind(sourceId, duplicateOpportunityId),
      db.prepare(`INSERT INTO opportunity_claims(claim_id, opportunity_id, claim_kind, state, display_label, starts_on, summary)
        VALUES (?, ?, 'deadline', 'estimated', 'AI proposed 2027-01-15; verify source', '2027-01-15', 'Synthetic duplicate deadline.')`)
        .bind(`claim-${duplicateOpportunityId}-deadline`, duplicateOpportunityId),
      db.prepare(`INSERT INTO opportunity_claims(claim_id, opportunity_id, claim_kind, state, display_label, summary)
        VALUES (?, ?, 'event_date', 'unclear', 'Needs editor review', 'Not reviewed yet.')`)
        .bind(`claim-${duplicateOpportunityId}-event_date`, duplicateOpportunityId),
      db.prepare(`INSERT INTO opportunity_claims(claim_id, opportunity_id, claim_kind, state, display_label, summary)
        VALUES (?, ?, 'eligibility', 'not_stated', 'Needs editor review', 'Not reviewed yet.')`)
        .bind(`claim-${duplicateOpportunityId}-eligibility`, duplicateOpportunityId),
      db.prepare(`INSERT INTO opportunity_claims(claim_id, opportunity_id, claim_kind, state, display_label, summary)
        VALUES (?, ?, 'fee', 'unclear', 'Needs editor review', 'Not reviewed yet.')`)
        .bind(`claim-${duplicateOpportunityId}-fee`, duplicateOpportunityId),
      db.prepare(`INSERT INTO opportunity_claims(claim_id, opportunity_id, claim_kind, state, display_label, summary)
        VALUES (?, ?, 'funding', 'not_found', 'Not available', 'No funding information found.')`)
        .bind(`claim-${duplicateOpportunityId}-funding`, duplicateOpportunityId),
      db.prepare(`INSERT INTO evidence_observations(evidence_id, opportunity_id, source_id, field_path, authority_role, page_url, excerpt,
        observed_at, extraction_method, confidence, review_state)
        VALUES (?, ?, ?, 'other', 'primary', ?, 'Archive access is available for this project.', ?, 'ai', 0.7, 'unreviewed')`)
        .bind(duplicateEvidenceId, duplicateOpportunityId, sourceId, sourceUrl, now),
      db.prepare('INSERT INTO opportunity_specialties(opportunity_id, specialty_id) VALUES (?, ?)').bind(duplicateOpportunityId, 'conservation'),
      db.prepare('INSERT INTO opportunity_topics(opportunity_id, topic) VALUES (?, ?)').bind(duplicateOpportunityId, 'Conservation science'),
      db.prepare('INSERT INTO opportunity_formats(opportunity_id, format_id) VALUES (?, ?)').bind(duplicateOpportunityId, 'grant_application'),
    ])
    const duplicateCreated = { ok: true, opportunityId: duplicateOpportunityId }
    for (const opportunityId of [created.opportunityId, duplicateCreated.opportunityId]) {
      await db.prepare(`UPDATE opportunities SET editorial_state = 'published', record_mode = 'verified', published_at = ?, checked_at = ? WHERE opportunity_id = ?`)
        .bind(now, now, opportunityId).run()
      await db.prepare(`UPDATE evidence_observations SET review_state = 'accepted' WHERE opportunity_id = ?`).bind(opportunityId).run()
    }
    const createdVersion = (await db.prepare('SELECT updated_at FROM opportunities WHERE opportunity_id = ?').bind(created.opportunityId).first()).updated_at
    const recheckId = `recheck-${crypto.randomUUID()}`
    await db.prepare(`INSERT INTO opportunity_rechecks (recheck_id, opportunity_id, field_name, source_url, source_quote, expected_on, next_check_on, status, created_at, updated_at)
      VALUES (?, ?, 'deadline', ?, 'The deadline update will be announced later.', ?, ?, 'waiting', ?, ?)`)
      .bind(recheckId, created.opportunityId, sourceUrl, today, today, now, now).run()
    await db.prepare(`INSERT INTO weekly_research_schedule(weekday, task_type, secondary_task_type, updated_at) VALUES (?, 'update', NULL, ?)
      ON CONFLICT(weekday) DO UPDATE SET task_type = 'update', secondary_task_type = NULL, updated_at = excluded.updated_at`).bind(weekday, now).run()
    const exactQuote = 'The application deadline is 15 January 2027.'
    const statusQuote = 'The application route is now closed.'
    const duplicateQuote = 'This research opportunity is described on the official page.'
    globalThis.fetch = async input => {
      const url = new URL(String(input))
      if (url.hostname === 'scheduled.example.test') {
        if (url.pathname === '/robots.txt') return new Response('Not found', { status: 404 })
        return new Response(`<html><body><p>${exactQuote}</p><p>${statusQuote}</p><p>${duplicateQuote}</p></body></html>`, {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      }
      return Response.json({
        model: 'openai/gpt-oss-120b',
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ checkedOpportunityIds: [created.opportunityId, duplicateCreated.opportunityId], updates: [{ opportunityId: created.opportunityId, recordVersion: createdVersion, recordTitle: 'Local scheduled update test opportunity', recordOrganizer: 'Scheduled Test Source', sourceUrl,
          sourceAuthority: 'official', deadline: '2027-01-15', openState: 'closed', evidence: [
            { field: 'deadline', url: sourceUrl, quote: exactQuote, authorityRole: 'primary' },
            { field: 'openState', url: sourceUrl, quote: statusQuote, authorityRole: 'primary' },
          ] }],
          followUpChecks: [{ recheckId, resolved: true, value: '2027-01-15', evidenceUrl: sourceUrl, quote: exactQuote }],
          duplicateChecks: [{ firstOpportunityId: created.opportunityId, secondOpportunityId: duplicateCreated.opportunityId,
            decision: 'confirmed_same', sourceAuthority: 'official', reason: 'The official page identifies the same title and application round.', sourceUrl, quote: duplicateQuote }] }),
          annotations: [{ url_citation: { url: sourceUrl, title: 'Research call' } }] } }],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      })
    }
    const { quotesAppearOnLinkedOfficialPage } = await vite.ssrLoadModule('/worker/ingestion/official-source-verification.ts')
    const verifiedTestQuotes = await quotesAppearOnLinkedOfficialPage({ CATALOGUE_DB: db }, created.opportunityId, sourceUrl, [exactQuote, statusQuote, duplicateQuote])
    assert.deepEqual([...verifiedTestQuotes].sort(), [exactQuote, statusQuote, duplicateQuote].sort(), 'exact AI evidence quotes are confirmed against the fetched linked source page')
    assert.equal((await quotesAppearOnLinkedOfficialPage({ CATALOGUE_DB: db }, created.opportunityId, sourceUrl, ['This quote does not appear on the official page.'])).size, 0,
      'claims whose exact quote is absent from the linked page fail closed')
    await createScheduledPromptWorkflowRun(env)
    const updateTask = await db.prepare('SELECT task_id FROM weekly_research_tasks WHERE task_date = ? AND task_order = 0').bind(today).first()
    assert.ok(updateTask?.task_id, 'update task is scheduled for the current calendar day')
    await advanceScheduledPromptWorkflow(env)
    const updatedTask = await db.prepare('SELECT status FROM weekly_research_tasks WHERE task_id = ?').bind(updateTask.task_id).first()
    const updatedClaim = await db.prepare(`SELECT state, starts_on FROM opportunity_claims WHERE opportunity_id = ? AND claim_kind = 'deadline'`)
      .bind(created.opportunityId).first()
    const resolvedRecheck = await db.prepare('SELECT status, resolution_quote FROM opportunity_rechecks WHERE recheck_id = ?').bind(recheckId).first()
    const duplicateRow = await db.prepare('SELECT editorial_state, keep_private FROM opportunities WHERE opportunity_id = ?').bind(duplicateCreated.opportunityId).first()
    const mergedPrimary = await db.prepare('SELECT summary, editorial_state, checked_at, open_state FROM opportunities WHERE opportunity_id = ?').bind(created.opportunityId).first()
    assert.equal(updatedTask.status, 'complete', 'valid, source-cited official findings complete the automated update task')
    assert.deepEqual({ state: updatedClaim.state, startsOn: updatedClaim.starts_on }, { state: 'confirmed', startsOn: '2027-01-15' }, 'an exact official quote automatically updates a published deadline and keeps it confirmed')
    assert.equal(mergedPrimary.open_state, 'closed', 'an exact official status quote updates a previously published open status')
    assert.deepEqual({ status: resolvedRecheck.status, quote: resolvedRecheck.resolution_quote }, { status: 'resolved', quote: exactQuote }, 'a promised-later detail is resolved only after its supported field is updated')
    assert.deepEqual({ state: duplicateRow.editorial_state, keepPrivate: duplicateRow.keep_private }, { state: 'archived', keepPrivate: 1 }, 'an officially confirmed deterministic duplicate is archived after consolidation')
    assert.match(mergedPrimary.summary, /archive access/i, 'duplicate-only summary information is retained on the canonical card')
    assert.equal(mergedPrimary.editorial_state, 'published', 'the surviving canonical card remains public')
    assert.ok(Date.parse(mergedPrimary.checked_at) >= Date.parse(now), 'automated findings refresh the published card check timestamp')
    log('scheduled official-source findings update published cards, resolve promised-later rechecks, and merge confirmed duplicates')

    await db.prepare('DELETE FROM weekly_research_tasks WHERE task_date = ?').bind(today).run()
    const urgentId = 'weekly-scheduler-urgent-publication-smoke'
    const urgentDeadline = new Date(`${today}T00:00:00Z`)
    urgentDeadline.setUTCDate(urgentDeadline.getUTCDate() + 5)
    await db.batch([
      db.prepare(`INSERT INTO opportunities(opportunity_id, title, organizer, opportunity_type, summary, location_mode, location_label,
        open_state, editorial_state, record_mode, featured, created_at, updated_at)
        VALUES (?, 'Synthetic urgent publication candidate', 'Synthetic organizer', 'grant', 'A synthetic deadline candidate.', 'unknown',
          'Not available', 'open', 'draft', 'illustrative', 0, ?, ?)`)
        .bind(urgentId, now, now),
      db.prepare(`INSERT INTO opportunity_claims(claim_id, opportunity_id, claim_kind, state, display_label, starts_on, summary)
        VALUES (?, ?, 'deadline', 'confirmed', ?, ?, 'Synthetic near-term deadline.')`)
        .bind(`claim-${urgentId}-deadline`, urgentId, `Deadline ${urgentDeadline.toISOString().slice(0, 10)}`, urgentDeadline.toISOString().slice(0, 10)),
    ])
    await createScheduledPromptWorkflowRun(env)
    const urgentTask = await db.prepare('SELECT task_id, task_order FROM weekly_research_tasks WHERE task_date = ? AND task_type = \'publish\'').bind(today).first()
    assert.deepEqual({ taskId: urgentTask?.task_id, order: urgentTask?.task_order }, { taskId: `scheduled-${today}-urgent-publish`, order: 2 },
      'a draft deadline within seven days creates an additional urgent publication task')
    await advanceScheduledPromptWorkflow(env)
    const urgentResult = await db.prepare('SELECT status, provider_id, requested_model_id FROM weekly_research_tasks WHERE task_id = ?').bind(urgentTask.task_id).first()
    assert.deepEqual(urgentResult, { status: 'complete', provider_id: 'system', requested_model_id: 'deterministic-publication-gate' },
      'urgent publication is handled by the deterministic gate without an AI provider call')
    log('a seven-day deadline exception creates and runs a deterministic publication task')
  } finally {
    globalThis.fetch = originalFetch
    if (vite) await vite.close()
    if (platform) await platform.dispose()
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
