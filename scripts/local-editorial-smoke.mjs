import assert from 'node:assert/strict'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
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

const editorSubject = '00000000-0000-4000-8000-000000000101'
const adminSubject = '00000000-0000-4000-8000-000000000102'
const editorPrincipal = '00000000-0000-4000-8000-000000000201'
const sourceId = 'local-e2e-test-source'
const titlePrefix = 'LOCAL E2E TEST — '
const baseUrl = 'https://local.test'
const testStateDirectory = resolve(runtimeTemp, `editorial-smoke-${crypto.randomUUID()}`)
const timestamp = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
const log = message => console.log(`[local editorial smoke] ${message}`)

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
  assert.ok(testStateDirectory.startsWith(`${runtimeTemp}${sep}`), 'disposable database stays inside the ignored local runtime folder')
  assert.match(testStateDirectory.split(sep).at(-1), /^editorial-smoke-[0-9a-f-]{36}$/)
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
      // Wrangler CLI persists D1 under v3 within the requested directory.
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
    assert.equal(migrationCount.count, localMigrationCount(projectRoot), 'all local migrations applied to the disposable database')
    log(`${localMigrationCount(projectRoot)} migrations applied to a disposable local D1 database`)
    const { handleEditorialCandidatesRequest } = await vite.ssrLoadModule('/worker/editorial/routes.ts')
    const { handleAdminOperationsRequest } = await vite.ssrLoadModule('/worker/identity/operations-route.ts')
    const { handleCatalogueRequest } = await vite.ssrLoadModule('/worker/catalogue-api.ts')
    const { configuredStaffIdentityVerifier } = await vite.ssrLoadModule('/worker/identity/cloudflare-access.ts')
    const { authorizeStaffRequest } = await vite.ssrLoadModule('/worker/identity/staff-access.ts')
    const { savePromptWorkflowReviewItems } = await vite.ssrLoadModule('/worker/identity/prompt-workflow-review-store.ts')
    const { likelySameOpportunity } = await vite.ssrLoadModule('/worker/identity/opportunity-identity.ts')
    const { researchWorkflowPrompt } = await vite.ssrLoadModule('/src/domain/research-workflow-prompts.ts')
    const { opportunityBrowseGroup, opportunityTypesForBrowseGroup } = await vite.ssrLoadModule('/src/domain/taxonomy.ts')
    const workerModule = await vite.ssrLoadModule('/worker/index.ts')
    const env = { CATALOGUE_DB: db }
    const knownRchForPrompt = JSON.stringify([{ title: 'RCH 2027 Joint Transnational Call', organizer: 'European Partnership for Resilient Cultural Heritage', type: 'grant', deadline: '2027-01-11' }])
    const formatPrompt = researchWorkflowPrompt('format', '[candidate]', knownRchForPrompt, '2026-12-07')
    assert.match(formatPrompt, /Known opportunities already in Drafts, Published, In review, or Archived/)
    assert.match(formatPrompt, /RCH 2027 Joint Transnational Call/)
    assert.match(formatPrompt, /Do not create a new draft for an already-listed opportunity/)
    assert.equal(opportunityBrowseGroup('conference'), 'Conference')
    assert.equal(opportunityBrowseGroup('call_for_papers'), 'Calls')
    assert.equal(opportunityBrowseGroup('journal_call'), 'Journal')
    assert.equal(opportunityBrowseGroup('unregistered_custom_type'), 'Other')
    assert.deepEqual(opportunityTypesForBrowseGroup('Calls'), ['call_for_papers'])
    assert.match(formatPrompt, /Use conference for an event such as a conference, congress, or symposium/)
    const duplicateRunId = `local-duplicate-smoke-${crypto.randomUUID()}`
    const duplicateNow = timestamp()
    await db.prepare('INSERT INTO prompt_workflow_runs (run_id, as_of_date, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .bind(duplicateRunId, '2026-12-07', duplicateNow, duplicateNow).run()
    const duplicateLead = (title, organizer, sourceUrl, topic) => ({
      title, organizer, opportunityType: 'grant', summary: `${title} supports collaborative climate heritage research.`,
      openState: 'open', deadline: '2027-01-11', fields: ['conservation'], topics: [topic], formats: ['grant_application'],
      sourceUrl, excerpt: `Applications close 11 January 2027 for ${title}.`,
      evidence: [{ field: 'deadline', quote: 'Applications close 11 January 2027', url: sourceUrl, authorityRole: 'primary' }],
      sourceAuthority: 'official',
    })
    const duplicateSave = await savePromptWorkflowReviewItems(env, { runId: duplicateRunId, items: [
      duplicateLead('LOCAL TEST RCH 2027 Joint Transnational Call', 'European Partnership for Resilient Cultural Heritage', 'https://heritage.example.test/call/rch-2027', 'Climate & collections'),
      duplicateLead('LOCAL TEST RCH 2027 Joint Transnational Call: Foundations for Climate-Resilient Cultural Heritage', 'Heritage Research Hub', 'https://heritage.example.test/call/rch-2027/details', 'Site management'),
    ] })
    assert.equal(duplicateSave.ok, true, `duplicate workflow leads save successfully: ${JSON.stringify(duplicateSave)}`)
    assert.equal(duplicateSave.created.length, 1, 'same opportunity from one run creates only one review item')
    assert.equal(duplicateSave.alreadyPresent.length, 1, 'second title variant is attached to the existing review item')
    const mergedReview = await db.prepare('SELECT title, item_json FROM prompt_workflow_review_items WHERE run_id = ? LIMIT 1')
      .bind(duplicateRunId).first()
    const mergedPayload = JSON.parse(mergedReview.item_json)
    assert.match(mergedReview.title, /Foundations for Climate-Resilient Cultural Heritage/, 'the more descriptive lead title is retained in the merged payload row')
    assert.deepEqual(mergedPayload.topics, ['Climate & collections', 'Site management'], 'taxonomy tags from both duplicate leads are preserved')
    assert.equal(mergedPayload.evidence.length, 2, 'source evidence from both duplicate leads is preserved')
    const sameTitleDifferentYear = likelySameOpportunity(
      { title: 'RCH 2027 Joint Transnational Call', organizer: 'Heritage Research Hub', sourceUrl: 'https://heritage.example.test/call/2027', opportunityType: 'grant', deadline: '2027-01-11' },
      { title: 'RCH 2028 Joint Transnational Call', organizer: 'Heritage Research Hub', sourceUrl: 'https://heritage.example.test/call/2028', opportunityType: 'grant', deadline: '2028-01-11' },
    )
    assert.equal(sameTitleDifferentYear, false, 'different annual cycles are not merged')
    const differentDeadline = likelySameOpportunity(
      { title: 'RCH 2027 Joint Transnational Call', organizer: 'Heritage Research Hub', sourceUrl: 'https://heritage.example.test/call/rch', opportunityType: 'grant', deadline: '2027-01-11' },
      { title: 'RCH 2027 Joint Transnational Call', organizer: 'Heritage Research Hub', sourceUrl: 'https://heritage.example.test/call/rch', opportunityType: 'grant', deadline: '2027-02-11' },
    )
    assert.equal(differentDeadline, true, 'a changed deadline for the same opportunity round is verified as an update, not treated as a separate card')
    assert.equal(likelySameOpportunity(
      { title: 'RCH 2027 Joint Transnational Call', organizer: 'Heritage Research Hub', sourceUrl: 'https://heritage.example.test/call/rch', opportunityType: 'grant', deadline: '2027-01-11' },
      { title: 'RCH 2027 Joint Transnational Call', organizer: 'Heritage Research Hub', sourceUrl: 'https://heritage.example.test/call/rch', opportunityType: 'other', deadline: '2027-01-11' },
    ), true, 'classification differences do not create duplicate cards')
    const crossSourceMarker = `SMOKE${crypto.randomUUID()}`
    const cofundedRchDuplicate = {
      title: `${crossSourceMarker} Foundations for Climate-Resilient Cultural Heritage – RCH 2027 Joint Transnational Call`,
      organizer: 'Resilient Cultural Heritage Partnership; ANR and AEI',
      sourceUrl: 'https://anr-cross.example.test/calls/rch-2027',
      opportunityType: 'grant', deadline: '2027-01-11',
    }
    const knownRchRound = {
      title: `${crossSourceMarker} RCH 2027 Joint Transnational Call – Foundations for Climate-Resilient Cultural Heritage`,
      organizer: 'European Partnership for Resilient Cultural Heritage',
      sourceUrl: 'https://heritage-cross.example.test/call/rch-2027',
      opportunityType: 'grant', deadline: '2027-01-11',
    }
    assert.equal(likelySameOpportunity(knownRchRound, cofundedRchDuplicate), true,
      'same edition with identical identifying title terms, type and deadline is caught across co-funder labels and source hosts')
    assert.equal(likelySameOpportunity(
      { title: 'E-RIHS – Next Call for Access, Spring 2027', organizer: 'European Research Infrastructure for Heritage Science (E-RIHS ERIC)', sourceUrl: 'https://eri.example.test/next-call', opportunityType: 'other' },
      { title: 'E-RIHS Spring 2027 Call for Access', organizer: 'European Research Infrastructure for Heritage Science (E-RIHS)', sourceUrl: 'https://e-rihs.example.test/call-access', opportunityType: 'other' },
    ), true, 'same-year cross-site E-RIHS call variants match despite the organizer legal-form suffix and added “next” wording')
    const crossSourceRunId = `local-cross-source-duplicate-${crypto.randomUUID()}`
    await db.prepare('INSERT INTO prompt_workflow_runs (run_id, as_of_date, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .bind(crossSourceRunId, '2026-12-07', duplicateNow, duplicateNow).run()
    const crossSourceSave = await savePromptWorkflowReviewItems(env, { runId: crossSourceRunId, items: [
      duplicateLead(knownRchRound.title, knownRchRound.organizer, knownRchRound.sourceUrl, 'Climate & collections'),
      duplicateLead(cofundedRchDuplicate.title, cofundedRchDuplicate.organizer, cofundedRchDuplicate.sourceUrl, 'Site management'),
    ] })
    assert.equal(crossSourceSave.created.length, 1, `cross-source duplicate pair creates a single review item: ${JSON.stringify(crossSourceSave)}`)
    assert.equal(crossSourceSave.alreadyPresent.length, 1, 'co-funder/title-order variant is recognized as the existing round')
    assert.equal(likelySameOpportunity(
      { title: 'Museum Research Fellowship 2027', organizer: 'Same Museum', sourceUrl: 'https://museum.example.test/fellowships', opportunityType: 'fellowship', deadline: '2027-01-11' },
      { title: 'Museum Research Fellowship for Early Career Curators 2027', organizer: 'Same Museum', sourceUrl: 'https://museum.example.test/early-career', opportunityType: 'fellowship', deadline: '2027-01-11' },
    ), false, 'a short generic title contained in a longer distinct title is not auto-merged')
    log('near-duplicate leads in one workflow run merge into one item and retain both leads’ taxonomy and evidence')
    const editorAccess = { getIdentity: async () => ({ user_uuid: editorSubject }) }
    const adminAccess = { getIdentity: async () => ({ user_uuid: adminSubject }) }
    const unknownAccess = { getIdentity: async () => ({ user_uuid: '00000000-0000-4000-8000-000000000199' }) }

    const googleClientId = 'local-synthetic-client.apps.googleusercontent.com'
    const googleSubjectKey = 'LOCAL-ONLY synthetic staff subject HMAC key 000000000000000000000000000000000000000000000000'
    const googleKeyId = 'local-synthetic-google-signing-key'
    const nowSeconds = Math.floor(Date.now() / 1000)
    const { publicKey: googlePublicKey, privateKey: googlePrivateKey } = await generateKeyPair('RS256')
    const { privateKey: attackerPrivateKey } = await generateKeyPair('RS256')
    const googlePublicJwk = await exportJWK(googlePublicKey)
    const localGoogleJwks = createLocalJWKSet({ keys: [{
      ...googlePublicJwk,
      kid: googleKeyId,
      alg: 'RS256',
      use: 'sig',
    }] })
    const signGoogleIdToken = ({
      issuer = 'https://accounts.google.com',
      audience = googleClientId,
      subject = 'synthetic-google-subject-001',
      issuedAt = nowSeconds,
      expiresAt = nowSeconds + 300,
      signingKey = googlePrivateKey,
    } = {}) => new SignJWT({ email: 'synthetic@example.invalid', name: 'Synthetic test identity' })
      .setProtectedHeader({ alg: 'RS256', kid: googleKeyId, typ: 'JWT' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject(subject)
      .setIssuedAt(issuedAt)
      .setExpirationTime(expiresAt)
      .sign(signingKey)
    const inaccessibleAccess = { getIdentity: async () => { throw new Error('Google verifier must not call Cloudflare Access') } }
    const googleVerifier = configuredStaffIdentityVerifier(inaccessibleAccess, {
      GOOGLE_OAUTH_CLIENT_ID: googleClientId,
      STAFF_IDENTITY_HMAC_KEY: googleSubjectKey,
    }, localGoogleJwks)
    const googleToken = await signGoogleIdToken()
    const googleRequest = new Request(new URL('/api/editorial/session', baseUrl), {
      headers: { origin: baseUrl, authorization: `Bearer ${googleToken}` },
    })
    const googleVerification = await googleVerifier.verify(googleRequest)
    assert.equal(googleVerification.ok, true, 'synthetic Google ID token verifies against a local JWKS')
    assert.equal(googleVerification.identity.providerKey, 'google')
    assert.match(googleVerification.identity.subject, /^hmac-sha256:v1:[a-f0-9]{64}$/)
    assert.equal(googleVerification.identity.subject.includes('synthetic-google-subject-001'), false)
    assert.deepEqual(Object.keys(googleVerification.identity).sort(), ['providerKey', 'subject'])
    assert.equal((await googleVerifier.verify(new Request(new URL('/api/editorial/session', baseUrl)))).reason, 'unauthenticated')
    const badSignatureToken = await signGoogleIdToken({ signingKey: attackerPrivateKey })
    const wrongIssuerToken = await signGoogleIdToken({ issuer: 'https://attacker.example' })
    const wrongAudienceToken = await signGoogleIdToken({ audience: 'another-client.apps.googleusercontent.com' })
    const expiredToken = await signGoogleIdToken({ issuedAt: nowSeconds - 3600, expiresAt: nowSeconds - 60 })
    const staleToken = await signGoogleIdToken({ issuedAt: nowSeconds - 3700, expiresAt: nowSeconds + 300 })
    for (const [label, token] of [
      ['invalid signature', badSignatureToken],
      ['wrong issuer', wrongIssuerToken],
      ['wrong audience', wrongAudienceToken],
      ['expired token', expiredToken],
      ['token older than one hour', staleToken],
    ]) {
      const result = await googleVerifier.verify(new Request(new URL('/api/editorial/session', baseUrl), {
        headers: { origin: baseUrl, authorization: `Bearer ${token}` },
      }))
      assert.deepEqual(result, { ok: false, reason: 'unauthenticated' }, `reject ${label}`)
    }
    const unavailableGoogleVerifier = configuredStaffIdentityVerifier(undefined, {
      GOOGLE_OAUTH_CLIENT_ID: googleClientId,
      STAFF_IDENTITY_HMAC_KEY: googleSubjectKey,
    }, async () => { throw new TypeError('synthetic JWKS network outage') })
    assert.deepEqual(await unavailableGoogleVerifier.verify(googleRequest), { ok: false, reason: 'provider_unavailable' })
    const unconfiguredGoogleVerifier = configuredStaffIdentityVerifier(undefined, {
      GOOGLE_OAUTH_CLIENT_ID: 'invalid-client-id',
      STAFF_IDENTITY_HMAC_KEY: googleSubjectKey,
    }, localGoogleJwks)
    assert.deepEqual(await unconfiguredGoogleVerifier.verify(googleRequest), { ok: false, reason: 'provider_unavailable' })
    log('Google verifier accepts a locally signed token and rejects bad signature, issuer, audience, expiry, stale token, missing token, and unavailable configuration/JWKS without contacting Google')

    const bootstrapToken = 'LOCAL-SYNTHETIC-BOOTSTRAP-TOKEN-NEVER-USE-OUTSIDE-THIS-TEST-0001'
    const bootstrapEnv = { ...env, INITIAL_ADMIN_BOOTSTRAP_TOKEN: bootstrapToken }
    const bootstrapRequest = token => {
      const headers = { origin: baseUrl, 'content-type': 'application/json' }
      if (token !== undefined) headers['x-initial-admin-token'] = token
      return new Request(new URL('/api/admin/bootstrap', baseUrl), { method: 'POST', headers, body: '{}' })
    }
    await expectStatus(await workerModule.default.fetch(
      bootstrapRequest(bootstrapToken), bootstrapEnv, {},
    ), 401, 'request without the platform-authenticated identity cannot bootstrap')
    await expectStatus(await workerModule.default.fetch(
      bootstrapRequest('wrong-local-token'), bootstrapEnv, { access: adminAccess },
    ), 403, 'incorrect bootstrap token is denied')
    await expectStatus(await workerModule.default.fetch(
      bootstrapRequest(), bootstrapEnv, { access: adminAccess },
    ), 403, 'missing bootstrap token is denied')
    await db.prepare(`
      CREATE TRIGGER fail_initial_bootstrap_audit
      BEFORE INSERT ON administrative_audit
      WHEN NEW.action = 'initial_administrator_bootstrapped'
      BEGIN
        SELECT RAISE(ABORT, 'synthetic audit failure');
      END
    `).run()
    await expectStatus(await workerModule.default.fetch(
      bootstrapRequest(bootstrapToken), bootstrapEnv, { access: adminAccess },
    ), 503, 'bootstrap reports failure when its audit insert fails')
    const failedBootstrapPrincipals = await db.prepare(`
      SELECT COUNT(*) AS count FROM staff_access
      WHERE identity_provider = 'cloudflare.access' AND provider_subject = ?
    `).bind(adminSubject).first()
    assert.equal(failedBootstrapPrincipals.count, 0, 'failed audit leaves no unaudited administrator behind')
    await db.prepare('DROP TRIGGER fail_initial_bootstrap_audit').run()
    await expectStatus(await workerModule.default.fetch(
      bootstrapRequest(bootstrapToken), bootstrapEnv, { access: adminAccess },
    ), 201, 'verified identity and one-time token bootstrap the first administrator')
    const bootstrapReplay = await workerModule.default.fetch(
      bootstrapRequest(bootstrapToken), bootstrapEnv, { access: adminAccess },
    )
    await expectStatus(bootstrapReplay, 409, 'bootstrap cannot be replayed after an administrator exists')
    const bootstrapAudit = await db.prepare(`
      SELECT COUNT(*) AS count FROM administrative_audit
      WHERE action = 'initial_administrator_bootstrapped'
    `).first()
    assert.equal(bootstrapAudit.count, 1, 'successful bootstrap writes one audit event')
    log('first-admin bootstrap rejects missing identity/token, rolls back when audit fails, audits success, and rejects replay')

    const seededAt = timestamp()
    await db.batch([
      db.prepare(`INSERT INTO sources
        (source_id, name, homepage_url, trust_state, added_by, enabled, created_at, last_checked_at, source_category)
        VALUES (?, ?, ?, 'trusted', 'editor', 1, ?, ?, 'other')`)
        .bind(sourceId, 'Synthetic editorial test source', 'https://example.org', seededAt, seededAt),
      db.prepare(`INSERT INTO staff_access
        (staff_principal_id, identity_provider, provider_subject, role, active, created_at)
        VALUES (?, 'cloudflare.access', ?, 'editor', 1, ?)`)
        .bind(editorPrincipal, editorSubject, seededAt),
    ])

    const googlePrincipal = '00000000-0000-4000-8000-000000000202'
    await db.prepare(`INSERT INTO staff_access
      (staff_principal_id, identity_provider, provider_subject, role, active, created_at)
      VALUES (?, 'google', ?, 'editor', 1, ?)`)
      .bind(googlePrincipal, googleVerification.identity.subject, seededAt).run()
    const googleEditorialAccess = await authorizeStaffRequest(googleRequest, env, googleVerifier, 'candidates.review')
    assert.equal(googleEditorialAccess.ok, true, 'verified Google subject maps to its editor capability')
    assert.equal(googleEditorialAccess.role, 'editor')
    assert.equal((await authorizeStaffRequest(googleRequest, env, googleVerifier, 'operations.view')).reason, 'forbidden')
    const unknownGoogleRequest = new Request(new URL('/api/editorial/session', baseUrl), {
      headers: { origin: baseUrl, authorization: `Bearer ${await signGoogleIdToken({ subject: 'unlisted-google-subject' })}` },
    })
    assert.equal((await authorizeStaffRequest(unknownGoogleRequest, env, googleVerifier, 'candidates.review')).reason, 'forbidden')
    await db.prepare('UPDATE staff_access SET active = 0 WHERE staff_principal_id = ?').bind(googlePrincipal).run()
    assert.equal((await authorizeStaffRequest(googleRequest, env, googleVerifier, 'candidates.review')).reason, 'forbidden')
    log('Google HMAC identity maps to an editor; unknown and revoked subjects are denied; editor cannot view operations')

    const spoofedAccessRequest = new Request(new URL('/api/admin/operations', baseUrl), {
      headers: {
        origin: baseUrl,
        'cf-access-authenticated-user-email': 'forged@example.org',
        'cf-access-jwt-assertion': 'LOCAL_INVALID_TOKEN',
      },
    })
    const spoofedAccessResponse = await workerModule.default.fetch(spoofedAccessRequest, env, {})
    await expectStatus(spoofedAccessResponse, 401, 'Worker rejects request-supplied Access headers without verified runtime identity')
    log('Worker route ignores forged Access identity headers and requires the runtime identity context')

    await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest('/api/editorial/session'), env, undefined,
    ), 401, 'anonymous editorial request')
    await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest('/api/editorial/session'), env, unknownAccess,
    ), 403, 'unmapped identity')
    const editorSession = await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest('/api/editorial/session'), env, editorAccess,
    ), 200, 'editor session')
    assert.equal(editorSession.role, 'editor')

    await expectStatus(await handleAdminOperationsRequest(
      makeRequest('/api/admin/operations'), env, editorAccess,
    ), 403, 'editor cannot read administrator operations')
    await expectStatus(await handleAdminOperationsRequest(
      makeRequest('/api/admin/operations'), env, adminAccess,
    ), 200, 'administrator can read aggregate operations')
    log('identity mapping and editor/administrator capability separation passed')

    const created = await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest('/api/editorial/drafts', {
        method: 'POST',
        body: {
          sourceId,
          title: `${titlePrefix}Evidence-backed symposium`,
          pageUrl: 'https://example.org/local-editorial-smoke',
          excerpt: 'LOCAL FIXTURE ONLY. Synthetic announcement excerpt for exercising the private editorial workflow.',
        },
      }), env, editorAccess,
    ), 201, 'manual draft creation')
    const opportunityId = created.opportunityId
    assert.match(opportunityId, /^opp-[a-f0-9]{32}$/)
    await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest('/api/editorial/drafts', {
        method: 'POST',
        body: {
          sourceId,
          title: `${titlePrefix}Evidence-backed symposium`,
          pageUrl: 'https://example.org/local-editorial-smoke',
          excerpt: 'LOCAL FIXTURE ONLY. Repeated announcement excerpt for checking duplicate prevention.',
        },
      }), env, editorAccess,
    ), 409, 'direct staff draft creation rejects an already-listed opportunity')

    const firstPublicRead = await handleCatalogueRequest(makeRequest('/api/catalogue'), env)
    const publicBeforePublication = await expectStatus(firstPublicRead, 200, 'public catalogue before publication')
    assert.equal(publicBeforePublication.data.opportunities.some(item => item.id === opportunityId), false)

    const detail = await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest(`/api/editorial/drafts/${opportunityId}`), env, editorAccess,
    ), 200, 'load private draft')
    const data = detail.data
    const claimEvidence = Object.fromEntries(['organizer', 'eventDate', 'deadline', 'eligibility', 'fee', 'funding'].map(fieldPath => {
      const id = `local-${fieldPath.toLowerCase()}-evidence`
      data.evidence.push({
        id, sourceId, fieldPath, authorityRole: 'unknown', pageUrl: 'https://example.org/local-editorial-smoke',
        excerpt: `LOCAL FIXTURE ONLY. Synthetic ${fieldPath} evidence for local route validation.`, confidence: 1,
      })
      return [fieldPath, id]
    }))
    data.type = 'conference'
    data.formats = ['paper']
    data.eventDate = { state: 'not_announced', displayLabel: 'Not announced — synthetic test', startsOn: null, endsOn: null, evidenceIds: [claimEvidence.eventDate], competingClaims: [] }
    data.deadline = { state: 'not_announced', displayLabel: 'Not announced — synthetic test', startsOn: null, endsOn: null, evidenceIds: [claimEvidence.deadline], competingClaims: [] }
    data.eligibility = { state: 'not_stated', displayLabel: 'Not stated — synthetic test', evidenceIds: [claimEvidence.eligibility], competingClaims: [] }
    data.cost = { state: 'not_found', displayLabel: 'No fee information — synthetic test', summary: 'Synthetic test value only.', amount: null, currency: null, evidenceIds: [claimEvidence.fee], competingClaims: [] }
    data.funding = { state: 'not_found', displayLabel: 'No funding information — synthetic test', summary: 'Synthetic test value only.', amount: null, currency: null, evidenceIds: [claimEvidence.funding], competingClaims: [] }
    data.fields = ['archaeology']
    data.topics = ['Ancient Egypt']
    data.summary = 'LOCAL FIXTURE ONLY. This synthetic opportunity exercises evidence validation, editorial review, and publication through the local Worker routes.'

    const saved = await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest(`/api/editorial/drafts/${opportunityId}`, {
        method: 'PUT', body: { expectedUpdatedAt: detail.updatedAt, editorialState: 'in_review', keepPrivate: true, ...data },
      }), env, editorAccess,
    ), 200, 'save draft for review')
    assert.equal(saved.editorialState, 'in_review')

    await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest(`/api/editorial/drafts/${opportunityId}/publish`, {
        method: 'POST', body: { expectedUpdatedAt: saved.updatedAt },
      }), env, editorAccess,
    ), 422, 'keep-private draft cannot publish')

    const released = await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest(`/api/editorial/drafts/${opportunityId}`, {
        method: 'PUT', body: { expectedUpdatedAt: saved.updatedAt, editorialState: 'in_review', keepPrivate: false, ...data },
      }), env, editorAccess,
    ), 200, 'release private draft')

    await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest(`/api/editorial/drafts/${opportunityId}/publish`, {
        method: 'POST', body: { expectedUpdatedAt: detail.updatedAt },
      }), env, editorAccess,
    ), 409, 'stale publication attempt')

    await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest(`/api/editorial/drafts/${opportunityId}/publish`, {
        method: 'POST', body: { expectedUpdatedAt: released.updatedAt },
      }), env, editorAccess,
    ), 200, 'publish reviewed draft')
    const publicAfterPublication = await expectStatus(
      await handleCatalogueRequest(makeRequest('/api/catalogue'), env), 200, 'public catalogue after publication',
    )
    const published = publicAfterPublication.data.opportunities.find(item => item.id === opportunityId)
    assert.ok(published, 'published record appears in public catalogue')
    assert.equal(published.recordMode, 'verified')
    assert.equal(published.funding.state, 'not_found')
    assert.equal(publicAfterPublication.data.evidence.every(item => item.reviewState === 'accepted'), true)
    const conferenceFilter = await handleCatalogueRequest(makeRequest('/api/catalogue?kind=Conference'), env)
    assert.ok((await expectStatus(conferenceFilter, 200, 'Conference browse filter')).data.opportunities.some(item => item.id === opportunityId))
    const callsFilter = await handleCatalogueRequest(makeRequest('/api/catalogue?kind=Calls'), env)
    assert.equal((await expectStatus(callsFilter, 200, 'Calls browse filter')).data.opportunities.some(item => item.id === opportunityId), false)
    await db.prepare("UPDATE opportunities SET opportunity_type = 'call_for_papers' WHERE opportunity_id = ?").bind(opportunityId).run()
    const reclassifiedCalls = await handleCatalogueRequest(makeRequest('/api/catalogue?kind=Calls'), env)
    assert.ok((await expectStatus(reclassifiedCalls, 200, 'generic calls browse filter')).data.opportunities.some(item => item.id === opportunityId))
    const reclassifiedJournal = await handleCatalogueRequest(makeRequest('/api/catalogue?kind=Journal'), env)
    assert.equal((await expectStatus(reclassifiedJournal, 200, 'journal filter excludes generic calls')).data.opportunities.some(item => item.id === opportunityId), false)
    await db.prepare("UPDATE opportunities SET opportunity_type = 'other', opportunity_type_custom = 'unregistered_custom_type' WHERE opportunity_id = ?").bind(opportunityId).run()
    const otherFilter = await handleCatalogueRequest(makeRequest('/api/catalogue?kind=Other'), env)
    assert.ok((await expectStatus(otherFilter, 200, 'unmapped type fallback')).data.opportunities.some(item => item.id === opportunityId))
    await db.prepare("UPDATE opportunities SET opportunity_type = 'conference', opportunity_type_custom = NULL WHERE opportunity_id = ?").bind(opportunityId).run()
    log('private draft, evidence-backed save, stale-write rejection, publication, and public visibility passed')
    log('Conference, Calls, Journal, and Other API filters respect the canonical opportunity-type mapping')

    const publishedQueue = await expectStatus(
      await handleEditorialCandidatesRequest(makeRequest('/api/editorial/published'), env, editorAccess),
      200,
      'list published opportunities',
    )
    const publishedSummary = publishedQueue.items.find(item => item.opportunityId === opportunityId)
    assert.ok(publishedSummary, 'verified opportunity appears in the staff publication list')
    const archived = await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest(`/api/editorial/published/${opportunityId}/archive`, {
        method: 'POST', body: { expectedUpdatedAt: publishedSummary.updatedAt },
      }), env, editorAccess,
    ), 200, 'archive published opportunity')
    assert.ok(Date.parse(archived.archivedAt) > Date.parse(publishedSummary.updatedAt), 'archive advances the version monotonically')
    const publicAfterArchive = await expectStatus(
      await handleCatalogueRequest(makeRequest('/api/catalogue'), env), 200, 'public catalogue after archive',
    )
    assert.equal(publicAfterArchive.data.opportunities.some(item => item.id === opportunityId), false)
    const archivedQueue = await expectStatus(
      await handleEditorialCandidatesRequest(makeRequest('/api/editorial/archived'), env, editorAccess),
      200,
      'list archived opportunities',
    )
    const archivedSummary = archivedQueue.items.find(item => item.opportunityId === opportunityId)
    assert.ok(archivedSummary, 'archived opportunity remains available to editors')
    assert.equal(archivedSummary.updatedAt, archived.archivedAt)
    await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest(`/api/editorial/archived/${opportunityId}/reopen`, {
        method: 'POST', body: { expectedUpdatedAt: publishedSummary.updatedAt },
      }), env, editorAccess,
    ), 409, 'reject stale archived version')
    const reopenedResult = await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest(`/api/editorial/archived/${opportunityId}/reopen`, {
        method: 'POST', body: { expectedUpdatedAt: archivedSummary.updatedAt },
      }), env, editorAccess,
    ), 200, 'reopen archived opportunity for review')
    assert.ok(Date.parse(reopenedResult.reopenedAt) > Date.parse(archivedSummary.updatedAt), 'reopen advances the version monotonically')
    const publicAfterReopen = await expectStatus(
      await handleCatalogueRequest(makeRequest('/api/catalogue'), env), 200, 'public catalogue after reopen',
    )
    assert.equal(publicAfterReopen.data.opportunities.some(item => item.id === opportunityId), false)
    const reopened = await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest(`/api/editorial/drafts/${opportunityId}`), env, editorAccess,
    ), 200, 'load reopened draft')
    assert.equal(reopened.editorialState, 'in_review')
    const acceptedEvidenceAfterReopen = await db.prepare(`SELECT COUNT(*) AS count FROM evidence_observations
      WHERE opportunity_id = ? AND review_state != 'unreviewed'`).bind(opportunityId).first()
    assert.equal(acceptedEvidenceAfterReopen.count, 0, 'reopening resets evidence approval')
    const auditActions = await db.prepare(`SELECT action FROM administrative_audit
      WHERE target_id = ? AND action IN ('opportunity_archived', 'opportunity_reopened_for_review')
      ORDER BY occurred_at`).bind(opportunityId).all()
    assert.deepEqual(auditActions.results.map(row => row.action), ['opportunity_archived', 'opportunity_reopened_for_review'])
    log('archive removes public visibility; stale reopen is rejected; reopening restores a private draft and resets evidence approval')

    await db.prepare('UPDATE staff_access SET active = 0 WHERE staff_principal_id = ?').bind(editorPrincipal).run()
    await expectStatus(await handleEditorialCandidatesRequest(
      makeRequest('/api/editorial/session'), env, editorAccess,
    ), 403, 'revoked editor identity')
    await expectStatus(await handleAdminOperationsRequest(
      makeRequest('/api/admin/operations'), env, adminAccess,
    ), 200, 'administrator remains authorized after editor revocation')
    log('role revocation takes effect on the next request')
  } finally {
    if (vite) await vite.close()
    if (platform) await platform.dispose()
    if (testStateDirectory.startsWith(`${runtimeTemp}${sep}`)) {
      rmSync(testStateDirectory, { recursive: true, force: true })
    }
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
