import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { getPlatformProxy } from 'wrangler'
import { localMigrationCount } from './local-smoke-utils.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const tempRoot = resolve(root, '.wrangler', 'runtime-tmp')
mkdirSync(tempRoot, { recursive: true })
for (const key of ['TEMP', 'TMP', 'TMPDIR', 'LOCALAPPDATA']) process.env[key] = tempRoot
const state = resolve(tempRoot, `interest-verification-${crypto.randomUUID()}`)
const baseUrl = 'https://local.test'
const opportunityId = 'opp-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const adminSubject = '00000000-0000-4000-8000-000000000101'
const editorSubject = '00000000-0000-4000-8000-000000000102'
const adminPrincipal = '00000000-0000-4000-8000-000000000201'
const editorPrincipal = '00000000-0000-4000-8000-000000000202'

function request(path, { method = 'GET', body, origin = baseUrl } = {}) {
  const headers = new Headers({ origin })
  if (body !== undefined) headers.set('content-type', 'application/json')
  return new Request(new URL(path, baseUrl), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

async function expectStatus(response, status, label) {
  const body = await response.json()
  assert.equal(response.status, status, `${label}: expected ${status}, received ${response.status}: ${JSON.stringify(body)}`)
  return body
}

let platform
let vite
try {
  assert.ok(state.startsWith(`${tempRoot}${sep}`), 'test D1 state stays inside ignored runtime folder')
  const migration = spawnSync(process.execPath, [
    resolve(root, 'scripts', 'run-local-runtime.mjs'), 'wrangler', 'd1', 'migrations', 'apply', 'oppserve-local', '--local',
    '--persist-to', state, '--config', 'wrangler.local.jsonc',
  ], { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  if (migration.error) throw migration.error
  if (migration.status !== 0) throw new Error(`Disposable D1 migration failed: ${migration.stderr || migration.stdout}`)

  platform = await getPlatformProxy({
    configPath: resolve(root, 'wrangler.local.jsonc'), envFiles: [],
    persist: { path: resolve(state, 'v3') }, remoteBindings: false,
  })
  vite = await createServer({ configFile: false, root, logLevel: 'error', server: { middlewareMode: true }, appType: 'custom' })
  const db = platform.env.CATALOGUE_DB
  assert.ok(db)
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM d1_migrations').first()).count, localMigrationCount(root))
  const seededAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  await db.batch([
    db.prepare(`INSERT INTO sources (source_id, name, homepage_url, trust_state, added_by, enabled, created_at, last_checked_at)
      VALUES ('local-interest-source', 'Local synthetic source', 'https://example.org', 'trusted', 'editor', 1, ?, ?)`)
      .bind(seededAt, seededAt),
    db.prepare(`INSERT INTO opportunities (opportunity_id, title, organizer, opportunity_type, summary, location_mode, location_label,
      open_state, editorial_state, record_mode, featured, created_at, updated_at, checked_at, published_at)
      VALUES (?, 'Synthetic interest-count opportunity', 'Synthetic test organizer', 'conference',
      'This fabricated local listing exists only to exercise anonymous interest counts and administrator verification.',
      'online', 'Test only', 'open', 'published', 'verified', 0, ?, ?, ?, ?)`)
      .bind(opportunityId, seededAt, seededAt, seededAt, seededAt),
    db.prepare(`INSERT INTO source_opportunities (source_id, opportunity_id) VALUES ('local-interest-source', ?)`)
      .bind(opportunityId),
    db.prepare(`INSERT INTO evidence_observations (evidence_id, opportunity_id, source_id, field_path, authority_role, page_url,
      excerpt, observed_at, extraction_method, confidence, review_state)
      VALUES ('local-interest-evidence', ?, 'local-interest-source', 'title', 'primary', 'https://example.org/test',
      'Synthetic evidence excerpt for local test only.', ?, 'editor', 1, 'accepted')`)
      .bind(opportunityId, seededAt),
    db.prepare(`INSERT INTO evidence_observations (evidence_id, opportunity_id, source_id, field_path, authority_role, page_url,
      excerpt, observed_at, extraction_method, confidence, review_state) VALUES
      ('local-interest-organizer-evidence', ?, 'local-interest-source', 'organizer', 'primary', 'https://example.org/test', 'Synthetic organizer evidence.', ?, 'editor', 1, 'accepted'),
      ('local-interest-event-evidence', ?, 'local-interest-source', 'eventDate', 'primary', 'https://example.org/test', 'Synthetic event date evidence.', ?, 'editor', 1, 'accepted'),
      ('local-interest-deadline-evidence', ?, 'local-interest-source', 'deadline', 'primary', 'https://example.org/test', 'Synthetic deadline evidence.', ?, 'editor', 1, 'accepted'),
      ('local-interest-eligibility-evidence', ?, 'local-interest-source', 'eligibility', 'primary', 'https://example.org/test', 'Synthetic eligibility evidence.', ?, 'editor', 1, 'accepted')`)
      .bind(opportunityId, seededAt, opportunityId, seededAt, opportunityId, seededAt, opportunityId, seededAt),
    db.prepare(`INSERT INTO opportunity_specialties (opportunity_id, specialty_id) VALUES (?, 'archaeology')`).bind(opportunityId),
    db.prepare(`INSERT INTO opportunity_formats (opportunity_id, format_id) VALUES (?, 'paper')`).bind(opportunityId),
    db.prepare(`INSERT INTO staff_access (staff_principal_id, identity_provider, provider_subject, role, active, created_at)
      VALUES (?, 'cloudflare.access', ?, 'administrator', 1, ?), (?, 'cloudflare.access', ?, 'editor', 1, ?)`)
      .bind(adminPrincipal, adminSubject, seededAt, editorPrincipal, editorSubject, seededAt),
  ])

  const { default: worker } = await vite.ssrLoadModule('/worker/index.ts')
  const env = { CATALOGUE_DB: db }
  const platformContext = subject => ({ access: { getIdentity: async () => ({ user_uuid: subject }) } })
  const tokenA = 'A'.repeat(43)
  const tokenB = 'B'.repeat(43)
  const save = (token, saved) => request('/api/interests', { method: 'PUT', body: { opportunityId, deviceToken: token, saved } })

  await expectStatus(await worker.fetch(save(tokenA, true), env, {}), 200, 'first anonymous save')
  assert.equal((await (await worker.fetch(save(tokenA, true), env, {})).json()).interestCount, 1, 'same device retries do not double-count')
  assert.equal((await (await worker.fetch(save(tokenB, true), env, {})).json()).interestCount, 2, 'second anonymous device is counted')
  await expectStatus(await worker.fetch(save(tokenA, false), env, {}), 200, 'unsave removes the active mark')
  assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM opportunity_interest_marks WHERE opportunity_id = ?').bind(opportunityId).first()).count, 1)
  await expectStatus(await worker.fetch(save(tokenA, true), { ...env }, { ...platformContext(adminSubject) }), 200, 'restore mark for public count check')

  const catalogue = await expectStatus(await worker.fetch(request('/api/catalogue?limit=5'), env, {}), 200, 'public catalogue')
  const publicRecord = catalogue.data.opportunities.find(item => item.id === opportunityId)
  assert.ok(publicRecord)
  assert.equal(publicRecord.interestCount, 2)
  assert.equal(publicRecord.adminVerified, false)

  const verifyPath = `/api/admin/opportunities/${opportunityId}/verification`
  await expectStatus(await worker.fetch(request(verifyPath, { method: 'PUT', body: { verified: true } }), env, platformContext(editorSubject)), 403, 'editor cannot verify')
  await expectStatus(await worker.fetch(request(verifyPath, { method: 'PUT', body: { verified: true }, origin: 'https://other.test' }), env, platformContext(adminSubject)), 400, 'cross-origin admin verification')
  const verified = await expectStatus(await worker.fetch(request(verifyPath, { method: 'PUT', body: { verified: true } }), env, platformContext(adminSubject)), 200, 'administrator marks listing')
  assert.equal(verified.adminVerified, true)
  assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM administrative_audit WHERE action = 'opportunity_admin_verified' AND target_id = ?`).bind(opportunityId).first()).count, 1)
  const afterVerify = await expectStatus(await worker.fetch(request('/api/catalogue?limit=5'), env, {}), 200, 'public verified listing')
  assert.equal(afterVerify.data.opportunities.find(item => item.id === opportunityId).adminVerified, true)
  await expectStatus(await worker.fetch(request(verifyPath, { method: 'PUT', body: { verified: false } }), env, platformContext(adminSubject)), 200, 'administrator removes mark')
  assert.equal((await db.prepare('SELECT admin_verified FROM opportunities WHERE opportunity_id = ?').bind(opportunityId).first()).admin_verified, 0)

  await expectStatus(await worker.fetch(request('/api/interests', { method: 'PUT', body: { opportunityId, deviceToken: 'bad', saved: true } }), env, {}), 400, 'invalid token rejected')
  await expectStatus(await worker.fetch(request('/api/interests', { method: 'PUT', body: { opportunityId, deviceToken: tokenA, saved: true }, origin: 'https://other.test' }), env, {}), 400, 'cross-origin vote rejected')
  const limitedEnv = { ...env, SHARED_INTEREST_DAILY_MARK_BUDGET: '10' }
  for (const token of ['C', 'D', 'E']) {
    await expectStatus(await worker.fetch(save(`${token}`.repeat(43), true), limitedEnv, {}), 200, `shared mark ${token} stays within daily cap`)
  }
  await expectStatus(await worker.fetch(save('F'.repeat(43), true), limitedEnv, {}), 200, 'shared marks are allowed through the 70% protection threshold')
  const limited = await worker.fetch(save('G'.repeat(43), true), limitedEnv, {})
  await expectStatus(limited, 429, 'new shared marks pause at the daily protection threshold')
  assert.ok(Number(limited.headers.get('retry-after')) > 0, 'daily cooldown supplies Retry-After')
  await expectStatus(await worker.fetch(save(tokenB, false), limitedEnv, {}), 200, 'unsave remains available during the write cooldown')
  await expectStatus(await worker.fetch(save('C'.repeat(43), true), limitedEnv, {}), 200, 'an existing shared mark remains idempotent during the cooldown')
  await db.prepare('DELETE FROM opportunity_interest_budget WHERE singleton = 1').run()
  await db.prepare('INSERT INTO opportunity_interest_marks (opportunity_id, browser_digest) VALUES (?, ?)')
    .bind(opportunityId, 'e'.repeat(64)).run()
  const compatBudget = await db.prepare('SELECT daily_budget_marks, used_marks FROM opportunity_interest_budget WHERE singleton = 1').first()
  assert.deepEqual(compatBudget, { daily_budget_marks: 1000, used_marks: 1 }, 'migration-first insert remains compatible and initializes aggregate usage')
  await db.prepare('DELETE FROM opportunity_interest_marks WHERE opportunity_id = ? AND browser_digest = ?')
    .bind(opportunityId, 'e'.repeat(64)).run()
  console.log('[local interest/verification smoke] idempotent anonymous saves, daily cooldown, public counts, editor denial, admin verification/audit, and same-origin checks passed')
} finally {
  await vite?.close()
  await platform?.dispose()
  if (state.startsWith(`${tempRoot}${sep}`)) rmSync(state, { recursive: true, force: true })
}
