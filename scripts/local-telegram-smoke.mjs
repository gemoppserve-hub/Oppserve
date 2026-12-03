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
const stateDirectory = resolve(runtimeTemp, `telegram-smoke-${crypto.randomUUID()}`)
const webhookSecret = 'LOCAL_ONLY_WEBHOOK_SECRET_0123456789'
const fakeToken = '123456789:LOCAL_FAKE_TOKEN'
const chatId = 987654321
const apiCalls = []
const log = message => console.log(`[local Telegram smoke] ${message}`)

function keyMaterial(seed) {
  return btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, index) => (seed + index) % 256)))
}

function request(path, { body, secret = webhookSecret } = {}) {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (secret !== null) headers.set('x-telegram-bot-api-secret-token', secret)
  return new Request(`https://local.test${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
}

async function main() {
  assert.ok(stateDirectory.startsWith(`${runtimeTemp}${sep}`), 'temporary D1 stays in ignored runtime folder')
  const originalFetch = globalThis.fetch
  let platform
  let vite
  try {
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      assert.equal(url.hostname, 'api.telegram.org', 'only the mocked Telegram API may be called')
      const payload = JSON.parse(String(init?.body ?? '{}'))
      apiCalls.push(payload)
      return Response.json({ ok: true, result: { message_id: apiCalls.length } })
    }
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
      configPath: resolve(projectRoot, 'wrangler.local.jsonc'), envFiles: [],
      persist: { path: resolve(stateDirectory, 'v3') }, remoteBindings: false,
    })
    vite = await createServer({ configFile: false, root: projectRoot, logLevel: 'error', server: { middlewareMode: true }, appType: 'custom' })
    const { handleTelegramOptInRequest, handleTelegramWebhookRequest } = await vite.ssrLoadModule('/worker/notifications/telegram-opt-in.ts')
    const db = platform.env.CATALOGUE_DB
    assert.ok(db, 'local D1 binding is available')
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM d1_migrations').first()).count, localMigrationCount(projectRoot))
    const seededAt = new Date().toISOString()
    await db.batch([
      db.prepare(`INSERT INTO staff_access
        (staff_principal_id, identity_provider, provider_subject, role, active, created_at)
        VALUES ('local-telegram-admin', 'local.synthetic', 'local-telegram-subject', 'administrator', 1, ?)`)
        .bind(seededAt),
      db.prepare(`INSERT INTO operational_feature_controls (feature_key, enabled, updated_by, updated_at)
        VALUES ('telegram_linking', 1, 'local-telegram-admin', ?)`)
        .bind(seededAt),
    ])
    const env = {
      CATALOGUE_DB: db,
      TELEGRAM_ALERTS_ENABLED: 'enabled',
      TELEGRAM_RETENTION_POLICY_VERSION: 'LOCAL-TEST-RETENTION-1',
      TELEGRAM_BOT_USERNAME: 'LocalOppserveBot',
      TELEGRAM_BOT_TOKEN: fakeToken,
      TELEGRAM_WEBHOOK_SECRET: webhookSecret,
      TELEGRAM_ENCRYPTION_KEY_V1: keyMaterial(10),
      TELEGRAM_LOOKUP_KEY_V1: keyMaterial(90),
      TELEGRAM_LINK_DAILY_BUDGET: '20',
      TELEGRAM_LINK_ACTIVE_CHALLENGE_CAP: '50',
    }

    const failClosed = await handleTelegramOptInRequest(request('/api/alerts/telegram/link', { body: { categories: ['funding_support'] } }), {
      ...env, TELEGRAM_ALERTS_ENABLED: undefined,
    })
    assert.equal(failClosed.status, 503, 'deployment gate stays fail-closed')
    assert.equal(apiCalls.length, 0)
    log('deployment gate prevents link creation while the service is paused')

    const linked = await handleTelegramOptInRequest(new Request('https://local.test/api/alerts/telegram/link', {
      method: 'POST', headers: { origin: 'https://local.test', 'content-type': 'application/json' },
      body: JSON.stringify({ categories: ['funding_support'] }),
    }), env)
    assert.equal(linked.status, 201)
    const link = await linked.json()
    const token = new URL(link.link).searchParams.get('start')
    assert.ok(token && token.length >= 40, 'pairing challenge is random and short lived')
    const challenge = await db.prepare('SELECT alert_categories_json, consent_policy_version FROM telegram_link_challenges').first()
    assert.deepEqual(JSON.parse(challenge.alert_categories_json), ['funding_support'])
    assert.equal(challenge.consent_policy_version, 'LOCAL-TEST-RETENTION-1')
    assert.equal((await db.prepare('SELECT used_links FROM telegram_link_budget_windows').first()).used_links, 1)
    const concurrentLinkAttempts = await Promise.all(Array.from({ length: 20 }, () =>
      handleTelegramOptInRequest(new Request('https://local.test/api/alerts/telegram/link', {
        method: 'POST', headers: { origin: 'https://local.test', 'content-type': 'application/json' },
        body: JSON.stringify({ categories: ['upcoming_deadlines'] }),
      }), env)))
    assert.equal(concurrentLinkAttempts.filter(response => response.status === 201).length, 12)
    assert.equal(concurrentLinkAttempts.filter(response => response.status === 429).length, 8,
      'concurrent link requests stop at the below-70% daily guardrail')
    const cooledDownLink = concurrentLinkAttempts.find(response => response.status === 429)
    assert.ok(cooledDownLink)
    const cooldownBody = await cooledDownLink.json()
    assert.equal(cooldownBody.reason, 'daily_link_budget')
    assert.ok(Number(cooledDownLink.headers.get('retry-after')) > 0)
    assert.equal((await db.prepare('SELECT used_links FROM telegram_link_budget_windows').first()).used_links, 13,
      'concurrent requests cannot exceed the below-70% limit for a cap of 20')
    log('concurrent pairing-link requests stop at the daily guardrail and return a retry time')

    const invalidSecret = await handleTelegramWebhookRequest(request('/api/telegram/webhook', {
      secret: 'wrong-secret', body: { message: { text: `/start ${token}`, chat: { id: chatId, type: 'private' } } },
    }), env)
    assert.equal(invalidSecret.status, 401)
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM telegram_subscriptions').first()).count, 0)

    const groupMessage = await handleTelegramWebhookRequest(request('/api/telegram/webhook', {
      body: { message: { text: `/start ${token}`, chat: { id: -100123, type: 'group' } } },
    }), env)
    assert.equal(groupMessage.status, 200)
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM telegram_subscriptions').first()).count, 0)
    log('webhook rejects a bad secret and ignores group chats')

    const linkedWebhook = await handleTelegramWebhookRequest(request('/api/telegram/webhook', {
      body: { message: { text: `/start ${token}`, chat: { id: chatId, type: 'private' } } },
    }), env)
    assert.equal(linkedWebhook.status, 200)
    const stored = await db.prepare('SELECT * FROM telegram_subscriptions').first()
    assert.ok(stored)
    assert.equal(stored.alert_categories_json, '["funding_support"]')
    assert.equal(stored.consent_policy_version, 'LOCAL-TEST-RETENTION-1')
    assert.equal(stored.chat_id_ciphertext.includes(String(chatId)), false)
    assert.equal(stored.chat_id_lookup_digest.includes(String(chatId)), false)
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM telegram_link_challenges').first()).count, 12,
      'the successfully completed challenge is consumed while concurrent cooldown fixtures remain unlinked')
    await db.prepare('DELETE FROM telegram_link_challenges').run()
    assert.equal(apiCalls.length, 1, 'only the mock Telegram API receives the private confirmation')
    assert.equal(apiCalls[0].chat_id, String(chatId))
    log('private pairing stores encrypted routing data and removes the one-time challenge')

    const stopped = await handleTelegramWebhookRequest(request('/api/telegram/webhook', {
      body: { message: { text: '/stop', chat: { id: chatId, type: 'private' } } },
    }), { ...env, TELEGRAM_ALERTS_ENABLED: undefined })
    assert.equal(stopped.status, 200, '/stop remains available when linking is paused')
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM telegram_subscriptions').first()).count, 0)
    assert.equal(apiCalls.length, 2)
    assert.match(apiCalls[1].text, /unsubscribed/i)
    log('opt-out deletes the subscription even while alerts are paused')

    const { importTelegramRoutingKeys, protectTelegramChatId } = await vite.ssrLoadModule('/worker/notifications/telegram-routing-crypto.ts')
    const { runScheduledTelegramDigests } = await vite.ssrLoadModule('/worker/notifications/telegram-delivery.ts')
    const keys = await importTelegramRoutingKeys('v1', 'v1', env.TELEGRAM_ENCRYPTION_KEY_V1, env.TELEGRAM_LOOKUP_KEY_V1)
    const deliverySubscriptionId = crypto.randomUUID()
    const protectedChat = await protectTelegramChatId(String(chatId), deliverySubscriptionId, keys)
    const deliveredAt = new Date('2026-12-02T08:00:00.000Z')
    await db.prepare(`INSERT INTO telegram_subscriptions (
      subscription_id, chat_id_ciphertext, chat_id_iv, encryption_key_version, lookup_key_version,
      chat_id_lookup_digest, alert_categories_json, consented_at, updated_at, consent_policy_version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(deliverySubscriptionId, protectedChat.ciphertext, protectedChat.iv, protectedChat.encryptionKeyVersion,
        protectedChat.lookupKeyVersion, protectedChat.lookupDigest, '["funding_support"]',
        new Date(deliveredAt.getTime() - 60_000).toISOString(), deliveredAt.toISOString(), 'LOCAL-TEST-RETENTION-1').run()
    const sourceId = 'local-telegram-delivery-source'
    const opportunityId = 'local-telegram-delivery-opportunity'
    const claimId = 'local-telegram-funding-claim'
    const evidenceId = 'local-telegram-funding-evidence'
    await db.batch([
      db.prepare(`INSERT INTO operational_feature_controls (feature_key, enabled, updated_by, updated_at)
        VALUES ('telegram_delivery', 1, 'local-telegram-admin', ?)`)
        .bind(deliveredAt.toISOString()),
      db.prepare(`INSERT INTO sources
        (source_id, name, homepage_url, trust_state, added_by, enabled, created_at, last_checked_at, source_category)
        VALUES (?, 'Synthetic delivery source', 'https://example.org', 'trusted', 'editor', 1, ?, ?, 'public_institution')`)
        .bind(sourceId, deliveredAt.toISOString(), deliveredAt.toISOString()),
      db.prepare(`INSERT INTO opportunities
        (opportunity_id, title, organizer, opportunity_type, summary, location_mode, location_label,
         open_state, editorial_state, record_mode, featured, created_at, updated_at, checked_at, published_at)
        VALUES (?, 'Local synthetic funded symposium', 'Synthetic organizer', 'conference',
          'LOCAL FIXTURE ONLY. This synthetic opportunity exists only to validate Telegram delivery.',
          'unknown', 'To be confirmed', 'open', 'published', 'verified', 0, ?, ?, ?, ?)`)
        .bind(opportunityId, deliveredAt.toISOString(), deliveredAt.toISOString(), deliveredAt.toISOString(), deliveredAt.toISOString()),
      db.prepare(`INSERT INTO opportunity_claims
        (claim_id, opportunity_id, claim_kind, state, display_label, summary)
        VALUES (?, ?, 'funding', 'confirmed', 'Funding confirmed', 'Synthetic support details for local validation.')`)
        .bind(claimId, opportunityId),
      db.prepare(`INSERT INTO evidence_observations
        (evidence_id, opportunity_id, source_id, field_path, page_url, excerpt, observed_at, extraction_method, confidence, review_state)
        VALUES (?, ?, ?, 'funding', 'https://example.org/local-fixture',
          'LOCAL FIXTURE ONLY. Funding support is available in this synthetic announcement.', ?, 'editor', 1, 'accepted')`)
        .bind(evidenceId, opportunityId, sourceId, deliveredAt.toISOString()),
      db.prepare('INSERT INTO claim_evidence (claim_id, opportunity_id, evidence_id) VALUES (?, ?, ?)')
        .bind(claimId, opportunityId, evidenceId),
      db.prepare(`INSERT INTO telegram_delivery_budget_windows (window_start, daily_budget_messages, updated_at)
        VALUES ('2026-12-02', 30, ?)`)
        .bind(deliveredAt.toISOString()),
      db.prepare(`INSERT INTO telegram_delivery_budget_reservations
        (reservation_id, window_start, priority, state, created_at)
        VALUES ('local-stale-telegram-reservation', '2026-12-02', 'standard', 'reserved', ?)`)
        .bind(deliveredAt.toISOString()),
    ])
    const deliveryEnv = { ...env, PUBLIC_APP_URL: 'https://oppserve.example.org', TELEGRAM_DELIVERY_DAILY_BUDGET: '3' }
    await db.prepare("UPDATE operational_feature_controls SET enabled = 0 WHERE feature_key = 'telegram_delivery'").run()
    const deliveryPaused = await runScheduledTelegramDigests(deliveryEnv, deliveredAt)
    assert.deepEqual(deliveryPaused, { state: 'disabled' })
    assert.equal(apiCalls.length, 2, 'delivery pause prevents a provider request')
    await db.prepare("UPDATE operational_feature_controls SET enabled = 1 WHERE feature_key = 'telegram_delivery'").run()
    const beforeDigestTime = await runScheduledTelegramDigests(deliveryEnv, deliveredAt)
    assert.equal(beforeDigestTime.state, 'completed')
    assert.equal(beforeDigestTime.eventsQueued, 1)
    assert.equal(beforeDigestTime.digestsSent, 0)
    const afterDigestTime = await runScheduledTelegramDigests(deliveryEnv, new Date('2026-12-02T09:01:00.000Z'))
    assert.equal(afterDigestTime.state, 'completed')
    assert.equal(afterDigestTime.digestsSent, 1)
    assert.equal(apiCalls.length, 3, 'one mock send occurs for the eligible funding digest')
    assert.equal(apiCalls[2].chat_id, String(chatId))
    assert.match(apiCalls[2].text, /LOCAL synthetic funded symposium/i)
    assert.match(apiCalls[2].text, /Synthetic support details/i)
    assert.match(apiCalls[2].text, /oppserve\.example\.org/)
    const sentJob = await db.prepare('SELECT digest_id, subscription_id, state, sent_at FROM telegram_digest_jobs').first()
    assert.equal(sentJob.state, 'sent')
    const budgetRow = await db.prepare('SELECT used_messages, reserved_messages FROM telegram_delivery_budget_windows').first()
    assert.deepEqual(budgetRow, { used_messages: 2, reserved_messages: 0 }, 'the stale reservation is conservatively settled before the real mock send')
    const staleReservation = await db.prepare(`SELECT state, completed_at FROM telegram_delivery_budget_reservations
      WHERE reservation_id = 'local-stale-telegram-reservation'`).first()
    assert.equal(staleReservation.state, 'settled')
    assert.equal(staleReservation.completed_at, '2026-12-02T09:01:00.000Z')
    await db.prepare(`UPDATE telegram_alert_events SET state = 'pending' WHERE subscription_id = ? AND state = 'sent'`)
      .bind(sentJob.subscription_id).run()
    await db.prepare(`UPDATE telegram_digest_jobs SET state = 'queued', sent_at = NULL, lease_until = NULL,
      due_at = '2026-12-02T09:02:00.000Z', next_attempt_at = '2026-12-02T09:02:00.000Z' WHERE digest_id = ?`)
      .bind(sentJob.digest_id).run()
    await db.prepare(`UPDATE telegram_subscriptions SET last_delivery_at = '2026-12-02T09:01:00.000Z' WHERE subscription_id = ?`)
      .bind(sentJob.subscription_id).run()
    const budgetSweep = await runScheduledTelegramDigests(deliveryEnv, new Date('2026-12-02T09:02:00.000Z'))
    assert.equal(budgetSweep.digestsSent, 0)
    assert.equal(budgetSweep.budgetProtected, 1, 'standard digest is deferred before the 70% guardrail is crossed')
    assert.equal(apiCalls.length, 3, 'the budget-protected digest makes no provider request')
    const protectedJob = await db.prepare('SELECT state, failure_code FROM telegram_digest_jobs WHERE digest_id = ?')
      .bind(sentJob.digest_id).first()
    assert.deepEqual(protectedJob, { state: 'queued', failure_code: 'budget_protected' })
    assert.deepEqual(await db.prepare('SELECT used_messages, reserved_messages FROM telegram_delivery_budget_windows').first(),
      { used_messages: 2, reserved_messages: 0 })
    log('delivery pauses at its daily guardrail before contacting Telegram and keeps the digest queued')
    await db.prepare(`UPDATE telegram_alert_events SET state = 'pending' WHERE subscription_id = ? AND state = 'sent'`)
      .bind(sentJob.subscription_id).run()
    await db.prepare(`UPDATE telegram_digest_jobs SET state = 'leased', sent_at = NULL, lease_until = '2026-12-02T08:00:00.000Z' WHERE digest_id = ?`)
      .bind(sentJob.digest_id).run()
    const duplicateSweep = await runScheduledTelegramDigests(deliveryEnv, new Date('2026-12-02T09:03:00.000Z'))
    assert.equal(duplicateSweep.digestsSent, 0)
    assert.equal(apiCalls.length, 3, 'a repeated scheduler pass does not resend the digest')
    const uncertainJob = await db.prepare('SELECT state, failure_code FROM telegram_digest_jobs WHERE digest_id = ?')
      .bind(sentJob.digest_id).first()
    const uncertainEvent = await db.prepare('SELECT state FROM telegram_alert_events WHERE subscription_id = ?').bind(sentJob.subscription_id).first()
    assert.deepEqual(uncertainJob, { state: 'uncertain', failure_code: 'outcome_uncertain' })
    assert.equal(uncertainEvent.state, 'uncertain')
    log('scheduled digest sends once; expired lease becomes outcome-uncertain and is not resent')
  } finally {
    globalThis.fetch = originalFetch
    if (vite) await vite.close()
    if (platform) await platform.dispose()
    rmSync(stateDirectory, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
