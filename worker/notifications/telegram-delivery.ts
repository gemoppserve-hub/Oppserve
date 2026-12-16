import { z } from 'zod'
import { loadActiveTaxonomy } from '../identity/taxonomy-registry.js'
import { createTelegramBotApi } from './telegram-bot-api.js'
import { importTelegramRoutingKeys, revealTelegramChatId } from './telegram-routing-crypto.js'
import type { TelegramOptInEnv } from './telegram-opt-in.js'

const maxQueueInsert = 100
const maxDigestItems = 8
const maxDigestsPerSweep = 3
const leaseMs = 15 * 60_000
const staleReservationMs = 15 * 60_000
const scheduledHourUtc = 9
const budgetSchema = z.number().int().min(1).max(10_000)

export interface TelegramDeliveryEnv extends TelegramOptInEnv {
  PUBLIC_APP_URL?: string
  TELEGRAM_DELIVERY_DAILY_BUDGET?: string
  TELEGRAM_MAX_DIGESTS_PER_SWEEP?: string
}

export type TelegramSweepResult =
  | { state: 'disabled' }
  | { state: 'unavailable' }
  | { state: 'completed'; eventsQueued: number; digestsSent: number; digestsRetried: number; digestsUncertain: number; budgetProtected: number }

type LeasedDigest = { digest_id: string; subscription_id: string; attempt_count: number }
type SubscriptionRow = {
  subscription_id: string
  chat_id_ciphertext: string
  chat_id_iv: string
  encryption_key_version: string
  lookup_key_version: string
  alert_categories_json: string
  last_delivery_at: string | null
}
type DigestItemRow = {
  event_id: string
  event_kind: 'new_opportunity' | 'funding_support' | 'upcoming_deadline'
  priority: 'standard' | 'urgent'
  opportunity_id: string
  title: string
  organizer: string
  summary: string
  editorial_state: string
  record_mode: string
  open_state: string
  checked_at: string | null
  event_date_state: string | null
  event_date_label: string | null
  event_date_starts_on: string | null
  deadline_state: string | null
  deadline_label: string | null
  deadline_starts_on: string | null
  funding_state: string | null
  funding_summary: string | null
  specialties: string | null
  trusted_current_evidence: number
}

function jsonCategories(value: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 12 ||
      parsed.some(item => typeof item !== 'string' || item.length < 1 || item.length > 40)) return null
    return [...new Set(parsed as string[])]
  } catch { return null }
}

function dailyBudget(env: TelegramDeliveryEnv): number {
  const raw = env.TELEGRAM_DELIVERY_DAILY_BUDGET === undefined ? 30 : Number(env.TELEGRAM_DELIVERY_DAILY_BUDGET)
  const parsed = budgetSchema.safeParse(raw)
  return parsed.success ? parsed.data : 30
}

function maxDigests(env: TelegramDeliveryEnv): number {
  const raw = env.TELEGRAM_MAX_DIGESTS_PER_SWEEP === undefined ? maxDigestsPerSweep : Number(env.TELEGRAM_MAX_DIGESTS_PER_SWEEP)
  return Number.isInteger(raw) && raw >= 1 && raw <= 20 ? raw : maxDigestsPerSweep
}

function digestSlot(now: Date): { day: string; dueAt: string } {
  const today = now.toISOString().slice(0, 10)
  const todaySlot = new Date(`${today}T${String(scheduledHourUtc).padStart(2, '0')}:00:00.000Z`)
  const slotDay = now < todaySlot ? today : new Date(todaySlot.getTime() + 86_400_000).toISOString().slice(0, 10)
  return { day: slotDay, dueAt: `${slotDay}T${String(scheduledHourUtc).padStart(2, '0')}:00:00.000Z` }
}

function publicOpportunityUrl(base: string, opportunityId: string): string {
  const url = new URL('/', base)
  const params = new URLSearchParams({ view: 'browse', opportunity: opportunityId })
  url.hash = params.toString()
  return url.toString()
}

function clean(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex -- strip control characters from untrusted Telegram/API text.
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

function gateIsOpen(env: TelegramDeliveryEnv): boolean {
  return env.TELEGRAM_ALERTS_ENABLED === 'enabled' &&
    typeof env.TELEGRAM_RETENTION_POLICY_VERSION === 'string' &&
    /^[a-zA-Z0-9._-]{1,80}$/.test(env.TELEGRAM_RETENTION_POLICY_VERSION) &&
    typeof env.TELEGRAM_BOT_TOKEN === 'string' && env.TELEGRAM_BOT_TOKEN.length >= 10 &&
    env.TELEGRAM_BOT_TOKEN.length <= 256 && env.TELEGRAM_BOT_TOKEN.includes(':') && /^[A-Za-z0-9:_-]+$/.test(env.TELEGRAM_BOT_TOKEN) &&
    typeof env.TELEGRAM_ENCRYPTION_KEY_V1 === 'string' && typeof env.TELEGRAM_LOOKUP_KEY_V1 === 'string' &&
    typeof env.PUBLIC_APP_URL === 'string' && (() => {
      try { const url = new URL(env.PUBLIC_APP_URL); return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash }
      catch { return false }
    })()
}

async function deliveryControlEnabled(env: TelegramDeliveryEnv): Promise<boolean> {
  if (!env.CATALOGUE_DB) return false
  try {
    const row = await env.CATALOGUE_DB.prepare(`
      SELECT enabled FROM operational_feature_controls WHERE feature_key = 'telegram_delivery' LIMIT 1
    `).first<{ enabled: number }>()
    return row?.enabled === 1
  } catch { return false }
}

async function queueEligibleEvents(env: TelegramDeliveryEnv, now: Date): Promise<number | null> {
  const db = env.CATALOGUE_DB
  if (!db) return null
  const nowIso = now.toISOString()
  const today = nowIso.slice(0, 10)
  const deadlineEnd = new Date(Date.parse(`${today}T00:00:00.000Z`) + 7 * 86_400_000).toISOString().slice(0, 10)
  try {
    const results = await db.batch([
      db.prepare(`
        INSERT OR IGNORE INTO telegram_alert_events (
          event_id, subscription_id, opportunity_id, event_kind, priority, state, created_at, updated_at
        )
        SELECT lower(hex(randomblob(16))), s.subscription_id, o.opportunity_id,
          'new_opportunity', 'standard', 'pending', ?, ?
        FROM telegram_subscriptions s
        JOIN opportunities o ON o.editorial_state = 'published' AND o.record_mode = 'verified'
          AND o.open_state = 'open' AND o.published_at >= s.consented_at
        WHERE EXISTS (
          SELECT 1 FROM json_each(s.alert_categories_json) c
          WHERE c.value = 'new_opportunities' OR c.value IN (
            SELECT specialty_id FROM opportunity_specialties WHERE opportunity_id = o.opportunity_id
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM telegram_alert_events e
          WHERE e.subscription_id = s.subscription_id AND e.opportunity_id = o.opportunity_id
            AND e.event_kind = 'new_opportunity'
        )
        ORDER BY o.published_at ASC, s.subscription_id ASC
        LIMIT ?
      `).bind(nowIso, nowIso, maxQueueInsert),
      db.prepare(`
        INSERT OR IGNORE INTO telegram_alert_events (
          event_id, subscription_id, opportunity_id, event_kind, priority, state, created_at, updated_at
        )
        SELECT lower(hex(randomblob(16))), s.subscription_id, o.opportunity_id,
          'funding_support', 'standard', 'pending', ?, ?
        FROM telegram_subscriptions s
        JOIN opportunities o ON o.editorial_state = 'published' AND o.record_mode = 'verified'
          AND o.open_state = 'open' AND o.published_at >= s.consented_at
        JOIN opportunity_claims f ON f.opportunity_id = o.opportunity_id
          AND f.claim_kind = 'funding' AND f.state = 'confirmed'
        JOIN claim_evidence ce ON ce.claim_id = f.claim_id AND ce.opportunity_id = o.opportunity_id
        JOIN evidence_observations ev ON ev.evidence_id = ce.evidence_id AND ev.review_state = 'accepted'
        JOIN sources src ON src.source_id = ev.source_id AND src.trust_state = 'trusted' AND src.enabled = 1
        WHERE EXISTS (SELECT 1 FROM json_each(s.alert_categories_json) c WHERE c.value = 'funding_support')
          AND NOT EXISTS (
            SELECT 1 FROM telegram_alert_events e
            WHERE e.subscription_id = s.subscription_id AND e.opportunity_id = o.opportunity_id
              AND e.event_kind = 'funding_support'
          )
        ORDER BY o.published_at ASC, s.subscription_id ASC
        LIMIT ?
      `).bind(nowIso, nowIso, maxQueueInsert),
      db.prepare(`
        INSERT OR IGNORE INTO telegram_alert_events (
          event_id, subscription_id, opportunity_id, event_kind, priority, state, created_at, updated_at
        )
        SELECT lower(hex(randomblob(16))), s.subscription_id, o.opportunity_id,
          'upcoming_deadline', 'urgent', 'pending', ?, ?
        FROM telegram_subscriptions s
        JOIN opportunities o ON o.editorial_state = 'published' AND o.record_mode = 'verified' AND o.open_state = 'open'
        JOIN opportunity_claims d ON d.opportunity_id = o.opportunity_id AND d.claim_kind = 'deadline'
          AND d.state IN ('confirmed', 'estimated') AND d.starts_on BETWEEN ? AND ?
        WHERE EXISTS (
          SELECT 1 FROM json_each(s.alert_categories_json) c
          WHERE c.value = 'upcoming_deadlines' OR c.value IN (
            SELECT specialty_id FROM opportunity_specialties WHERE opportunity_id = o.opportunity_id
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM telegram_alert_events e
          WHERE e.subscription_id = s.subscription_id AND e.opportunity_id = o.opportunity_id
            AND e.event_kind = 'upcoming_deadline'
        )
        ORDER BY d.starts_on ASC, s.subscription_id ASC
        LIMIT ?
      `).bind(nowIso, nowIso, today, deadlineEnd, maxQueueInsert),
    ])
    return results.reduce((sum, result) => sum + result.meta.changes, 0)
  } catch { return null }
}

async function queueDigests(env: TelegramDeliveryEnv, now: Date): Promise<boolean> {
  const db = env.CATALOGUE_DB
  if (!db) return false
  const slot = digestSlot(now)
  const nowIso = now.toISOString()
  try {
    await db.prepare(`
      INSERT OR IGNORE INTO telegram_digest_jobs (
        digest_id, subscription_id, delivery_day, due_at, state,
        attempt_count, next_attempt_at, created_at, updated_at
      )
      SELECT lower(hex(randomblob(16))), s.subscription_id, ?, ?, 'queued', 0, ?, ?, ?
      FROM telegram_subscriptions s
      WHERE EXISTS (
        SELECT 1 FROM telegram_alert_events e WHERE e.subscription_id = s.subscription_id AND e.state = 'pending'
          AND NOT EXISTS (SELECT 1 FROM telegram_digest_items i WHERE i.event_id = e.event_id)
      )
        AND NOT EXISTS (
          SELECT 1 FROM telegram_digest_jobs j
          WHERE j.subscription_id = s.subscription_id AND j.state IN ('queued', 'leased', 'retry', 'uncertain', 'blocked')
        )
      ORDER BY s.consented_at ASC, s.subscription_id ASC
      LIMIT ?
    `).bind(slot.day, slot.dueAt, slot.dueAt, nowIso, nowIso, maxQueueInsert).run()

    await db.prepare(`
      WITH candidates AS (
        SELECT j.digest_id, e.event_id,
          ROW_NUMBER() OVER (PARTITION BY j.digest_id ORDER BY
            CASE e.priority WHEN 'urgent' THEN 0 ELSE 1 END, e.created_at, e.event_id) AS item_rank,
          (SELECT COUNT(*) FROM telegram_digest_items current_items WHERE current_items.digest_id = j.digest_id) AS current_count
        FROM telegram_digest_jobs j
        JOIN telegram_alert_events e ON e.subscription_id = j.subscription_id AND e.state = 'pending'
        WHERE j.state = 'queued'
          AND NOT EXISTS (SELECT 1 FROM telegram_digest_items old_item WHERE old_item.event_id = e.event_id)
      )
      INSERT OR IGNORE INTO telegram_digest_items (digest_id, event_id, created_at)
      SELECT digest_id, event_id, ? FROM candidates
      WHERE item_rank <= ? - current_count
      ORDER BY digest_id, item_rank
      LIMIT ?
    `).bind(nowIso, maxDigestItems, maxQueueInsert).run()
    return true
  } catch { return false }
}

async function reserveSend(env: TelegramDeliveryEnv, priority: 'standard' | 'urgent', now: Date): Promise<string | null> {
  const db = env.CATALOGUE_DB
  if (!db) return null
  const config = dailyBudget(env)
  const day = now.toISOString().slice(0, 10)
  const nowIso = now.toISOString()
  const staleBefore = new Date(now.getTime() - staleReservationMs).toISOString()
  const reservationId = crypto.randomUUID()
  try {
    const results = await db.batch([
      db.prepare(`
        UPDATE telegram_delivery_budget_reservations SET state = 'settled', completed_at = ?
        WHERE state = 'reserved' AND created_at < ?
      `).bind(nowIso, staleBefore),
      db.prepare(`DELETE FROM telegram_delivery_budget_reservations WHERE state IN ('settled', 'released') AND completed_at < ?`)
        .bind(staleBefore),
      db.prepare(`INSERT OR IGNORE INTO telegram_delivery_budget_windows (window_start, daily_budget_messages, updated_at) VALUES (?, ?, ?)`)
        .bind(day, config, nowIso),
      db.prepare(`UPDATE telegram_delivery_budget_windows SET daily_budget_messages = MIN(daily_budget_messages, ?), updated_at = ? WHERE window_start = ?`)
        .bind(config, nowIso, day),
      db.prepare(`
        INSERT OR IGNORE INTO telegram_delivery_budget_reservations (reservation_id, window_start, priority, state, created_at)
        VALUES (?, ?, ?, 'reserved', ?)
      `).bind(reservationId, day, priority, nowIso),
    ])
    // D1 includes the AFTER INSERT counter update in meta.changes; any positive count means it was reserved.
    return results[4].meta.changes > 0 ? reservationId : null
  } catch { return null }
}

async function finishReservation(env: TelegramDeliveryEnv, reservationId: string, consume: boolean, now: Date): Promise<boolean> {
  const db = env.CATALOGUE_DB
  if (!db) return false
  const state = consume ? 'settled' : 'released'
  const nowIso = now.toISOString()
  try {
    const results = await db.batch([
      db.prepare(`UPDATE telegram_delivery_budget_reservations SET state = ?, completed_at = ? WHERE reservation_id = ? AND state = 'reserved'`)
        .bind(state, nowIso, reservationId),
      db.prepare(`DELETE FROM telegram_delivery_budget_reservations WHERE reservation_id = ? AND state = ?`)
        .bind(reservationId, state),
    ])
    // D1 includes the AFTER UPDATE budget-counter change in meta.changes.
    return results[0].meta.changes > 0 && results[1].meta.changes === 1
  } catch { return false }
}

async function recoverExpiredLeases(env: TelegramDeliveryEnv, now: Date): Promise<boolean> {
  const db = env.CATALOGUE_DB
  if (!db) return false
  const nowIso = now.toISOString()
  try {
    await db.batch([
      db.prepare(`
        UPDATE telegram_alert_events SET state = 'uncertain', updated_at = ?
        WHERE event_id IN (
          SELECT i.event_id FROM telegram_digest_items i JOIN telegram_digest_jobs j ON j.digest_id = i.digest_id
          WHERE j.state = 'leased' AND j.lease_until <= ?
        ) AND state = 'pending'
      `).bind(nowIso, nowIso),
      db.prepare(`
        UPDATE telegram_digest_jobs SET state = 'uncertain', failure_code = 'outcome_uncertain',
          lease_until = NULL, updated_at = ?
        WHERE state = 'leased' AND lease_until <= ?
      `).bind(nowIso, nowIso),
    ])
    return true
  } catch { return false }
}

async function claimDigest(env: TelegramDeliveryEnv, now: Date): Promise<LeasedDigest | null> {
  const db = env.CATALOGUE_DB
  if (!db) return null
  const nowIso = now.toISOString()
  const leaseUntil = new Date(now.getTime() + leaseMs).toISOString()
  try {
    return await db.prepare(`
      UPDATE telegram_digest_jobs
      SET state = 'leased', lease_until = ?, attempt_count = attempt_count + 1, updated_at = ?
      WHERE digest_id = (
        SELECT j.digest_id FROM telegram_digest_jobs j
        JOIN telegram_subscriptions s ON s.subscription_id = j.subscription_id
        WHERE j.state IN ('queued', 'retry') AND j.due_at <= ? AND j.next_attempt_at <= ?
          AND (s.last_delivery_at IS NULL OR datetime(s.last_delivery_at) <= datetime(?, '-60 seconds'))
        ORDER BY EXISTS (
          SELECT 1 FROM telegram_digest_items i JOIN telegram_alert_events e ON e.event_id = i.event_id
          WHERE i.digest_id = j.digest_id AND e.priority = 'urgent'
        ) DESC, j.due_at ASC, j.created_at ASC
        LIMIT 1
      ) AND state IN ('queued', 'retry')
      RETURNING digest_id, subscription_id, attempt_count
    `).bind(leaseUntil, nowIso, nowIso, nowIso, nowIso).first<LeasedDigest>()
  } catch { return null }
}

async function loadSubscription(env: TelegramDeliveryEnv, subscriptionId: string): Promise<SubscriptionRow | null> {
  if (!env.CATALOGUE_DB) return null
  try {
    return await env.CATALOGUE_DB.prepare(`
      SELECT subscription_id, chat_id_ciphertext, chat_id_iv, encryption_key_version,
        lookup_key_version, alert_categories_json, last_delivery_at
      FROM telegram_subscriptions WHERE subscription_id = ? LIMIT 1
    `).bind(subscriptionId).first<SubscriptionRow>()
  } catch { return null }
}

async function loadDigestItems(env: TelegramDeliveryEnv, digestId: string, now: Date): Promise<DigestItemRow[] | null> {
  if (!env.CATALOGUE_DB) return null
  const freshAfter = new Date(now.getTime() - 30 * 86_400_000).toISOString()
  try {
    const result = await env.CATALOGUE_DB.prepare(`
      SELECT e.event_id, e.event_kind, e.priority, o.opportunity_id, o.title, o.organizer, o.summary,
        o.editorial_state, o.record_mode, o.open_state, o.checked_at,
        (SELECT c.state FROM opportunity_claims c WHERE c.opportunity_id = o.opportunity_id AND c.claim_kind = 'event_date') AS event_date_state,
        (SELECT c.display_label FROM opportunity_claims c WHERE c.opportunity_id = o.opportunity_id AND c.claim_kind = 'event_date') AS event_date_label,
        (SELECT c.starts_on FROM opportunity_claims c WHERE c.opportunity_id = o.opportunity_id AND c.claim_kind = 'event_date') AS event_date_starts_on,
        (SELECT c.state FROM opportunity_claims c WHERE c.opportunity_id = o.opportunity_id AND c.claim_kind = 'deadline') AS deadline_state,
        (SELECT c.display_label FROM opportunity_claims c WHERE c.opportunity_id = o.opportunity_id AND c.claim_kind = 'deadline') AS deadline_label,
        (SELECT c.starts_on FROM opportunity_claims c WHERE c.opportunity_id = o.opportunity_id AND c.claim_kind = 'deadline') AS deadline_starts_on,
        (SELECT c.state FROM opportunity_claims c WHERE c.opportunity_id = o.opportunity_id AND c.claim_kind = 'funding') AS funding_state,
        (SELECT c.summary FROM opportunity_claims c WHERE c.opportunity_id = o.opportunity_id AND c.claim_kind = 'funding') AS funding_summary,
        (SELECT group_concat(specialty_id, ',') FROM opportunity_specialties WHERE opportunity_id = o.opportunity_id) AS specialties,
        (SELECT COUNT(*) FROM evidence_observations ev JOIN sources src ON src.source_id = ev.source_id
          WHERE ev.opportunity_id = o.opportunity_id AND ev.review_state = 'accepted'
            AND ev.observed_at >= ? AND src.trust_state = 'trusted' AND src.enabled = 1
            AND (e.event_kind != 'funding_support' OR EXISTS (
              SELECT 1 FROM claim_evidence ce JOIN opportunity_claims c ON c.claim_id = ce.claim_id
              WHERE ce.evidence_id = ev.evidence_id AND ce.opportunity_id = o.opportunity_id AND c.claim_kind = 'funding'
            ))) AS trusted_current_evidence
      FROM telegram_digest_items i
      JOIN telegram_alert_events e ON e.event_id = i.event_id AND e.state = 'pending'
      JOIN opportunities o ON o.opportunity_id = e.opportunity_id
      JOIN telegram_digest_jobs j ON j.digest_id = i.digest_id AND j.digest_id = ?
      ORDER BY CASE e.priority WHEN 'urgent' THEN 0 ELSE 1 END, e.created_at, e.event_id
      LIMIT ?
    `).bind(freshAfter, digestId, maxDigestItems).all<DigestItemRow>()
    return result.results ?? []
  } catch { return null }
}

function categoryMatches(item: DigestItemRow, categories: string[], activeFields: Set<string>): boolean {
  const fields = (item.specialties ?? '').split(',').filter(Boolean)
  const selectedFields = categories.filter(category => activeFields.has(category))
  if (item.event_kind === 'new_opportunity') return categories.includes('new_opportunities') || fields.some(field => selectedFields.includes(field))
  if (item.event_kind === 'funding_support') return categories.includes('funding_support')
  return categories.includes('upcoming_deadlines') || fields.some(field => selectedFields.includes(field))
}

function itemIsCurrent(item: DigestItemRow, now: Date): boolean {
  const checkedAt = item.checked_at ? Date.parse(item.checked_at) : Number.NaN
  if (item.editorial_state !== 'published' || item.record_mode !== 'verified' ||
    !Number.isFinite(checkedAt) || checkedAt < now.getTime() - 30 * 86_400_000 ||
    item.trusted_current_evidence < 1 || item.open_state !== 'open') return false
  if (item.deadline_state && ['confirmed', 'estimated'].includes(item.deadline_state) && item.deadline_starts_on &&
    item.deadline_starts_on < now.toISOString().slice(0, 10)) return false
  if (item.event_kind === 'upcoming_deadline') {
    return ['confirmed', 'estimated'].includes(item.deadline_state ?? '') &&
      Boolean(item.deadline_starts_on) && (item.deadline_starts_on as string) >= now.toISOString().slice(0, 10)
  }
  if (item.event_kind === 'funding_support') return item.funding_state === 'confirmed'
  return true
}

function renderDigest(items: DigestItemRow[], baseUrl: string): string {
  const blocks = items.map(item => {
    const title = clean(item.title, 180)
    const organizer = clean(item.organizer, 120)
    const lines = [`• ${title} — ${organizer}`]
    if (item.event_kind === 'upcoming_deadline') lines.push(`Deadline: ${clean(item.deadline_label ?? item.deadline_starts_on ?? 'Date to verify', 100)}`)
    else if (item.deadline_label) lines.push(`Deadline: ${clean(item.deadline_label, 100)}`)
    if (item.event_kind === 'funding_support') lines.push(clean(item.funding_summary ?? 'Funding support reported in the reviewed source.', 180))
    const summary = clean(item.summary, 220)
    if (summary) lines.push(summary)
    lines.push(publicOpportunityUrl(baseUrl, item.opportunity_id))
    return lines.join('\n')
  })
  return `Oppserve · your selected topics\n\n${blocks.join('\n\n')}`.slice(0, 3_900)
}

async function cancelItems(env: TelegramDeliveryEnv, items: DigestItemRow[], reason: 'stale_opportunity' | 'preferences_changed', now: Date): Promise<void> {
  if (!env.CATALOGUE_DB || !items.length) return
  const placeholders = items.map(() => '?').join(',')
  const values = items.map(item => item.event_id)
  await env.CATALOGUE_DB.prepare(`
    UPDATE telegram_alert_events SET state = 'cancelled', cancel_reason = ?, updated_at = ?
    WHERE event_id IN (${placeholders}) AND state = 'pending'
  `).bind(reason, now.toISOString(), ...values).run()
}

async function releaseClaim(env: TelegramDeliveryEnv, digestId: string, nextAttemptAt: string, now: Date, failure: 'budget_protected' | null): Promise<void> {
  if (!env.CATALOGUE_DB) return
  await env.CATALOGUE_DB.prepare(`
    UPDATE telegram_digest_jobs SET state = 'queued', lease_until = NULL, next_attempt_at = ?, failure_code = ?, updated_at = ?
    WHERE digest_id = ? AND state = 'leased'
  `).bind(nextAttemptAt, failure, now.toISOString(), digestId).run()
}

async function recordDeliveryOutcome(
  env: TelegramDeliveryEnv,
  digest: LeasedDigest,
  reservationId: string,
  result: Awaited<ReturnType<ReturnType<typeof createTelegramBotApi>['sendText']>>,
  now: Date,
): Promise<'sent' | 'retry' | 'uncertain' | 'blocked'> {
  const db = env.CATALOGUE_DB
  if (!db) return 'uncertain'
  const nowIso = now.toISOString()
  const isSent = result.ok
  let state: 'sent' | 'retry' | 'uncertain' | 'blocked' = 'blocked'
  let nextAttemptAt = nowIso
  let failureCode: string | null = null
  if (result.ok) state = 'sent'
  else if (result.code === 'outcome_uncertain') { state = 'uncertain'; failureCode = result.code }
  else if (result.retryable && digest.attempt_count < 8) {
    state = 'retry'
    failureCode = result.code
    const exponential = Math.min(6 * 60 * 60, 30 * (2 ** Math.max(0, digest.attempt_count - 1)))
    nextAttemptAt = new Date(now.getTime() + (result.retryAfterSeconds ?? exponential) * 1_000).toISOString()
  } else { state = 'blocked'; failureCode = result.code }

  const reservationStateOk = await finishReservation(env, reservationId, true, now)
  if (!reservationStateOk && !isSent) state = 'uncertain'
  try {
    await db.batch([
      db.prepare(`
        UPDATE telegram_digest_jobs SET state = ?, attempt_count = ?, next_attempt_at = ?,
          lease_until = NULL, failure_code = ?, sent_at = ?, updated_at = ? WHERE digest_id = ? AND state = 'leased'
      `).bind(state, digest.attempt_count, nextAttemptAt, failureCode, isSent ? nowIso : null, nowIso, digest.digest_id),
      ...(isSent ? [db.prepare(`
        UPDATE telegram_alert_events SET state = 'sent', updated_at = ?
        WHERE event_id IN (SELECT event_id FROM telegram_digest_items WHERE digest_id = ?) AND state = 'pending'
      `).bind(nowIso, digest.digest_id)] : state === 'uncertain' ? [db.prepare(`
        UPDATE telegram_alert_events SET state = 'uncertain', updated_at = ?
        WHERE event_id IN (SELECT event_id FROM telegram_digest_items WHERE digest_id = ?) AND state = 'pending'
      `).bind(nowIso, digest.digest_id)] : []),
      ...(isSent ? [db.prepare(`UPDATE telegram_subscriptions SET last_delivery_at = ? WHERE subscription_id = ?`).bind(nowIso, digest.subscription_id)] : []),
    ])
  } catch { return 'uncertain' }
  return state
}

async function deliverOne(env: TelegramDeliveryEnv, digest: LeasedDigest, now: Date): Promise<'sent' | 'retry' | 'uncertain' | 'blocked' | 'budget'> {
  const db = env.CATALOGUE_DB
  if (!db) return 'uncertain'
  const subscription = await loadSubscription(env, digest.subscription_id)
  if (!subscription) {
    await db.prepare(`UPDATE telegram_digest_jobs SET state = 'blocked', failure_code = 'routing_unavailable', lease_until = NULL, updated_at = ? WHERE digest_id = ?`)
      .bind(now.toISOString(), digest.digest_id).run()
    return 'blocked'
  }
  const items = await loadDigestItems(env, digest.digest_id, now)
  if (!items) {
    await releaseClaim(env, digest.digest_id, new Date(now.getTime() + 60_000).toISOString(), now, null)
    return 'retry'
  }
  const activeFields = new Set((await loadActiveTaxonomy(db)).fields.map(field => field.id))
  const categories = jsonCategories(subscription.alert_categories_json)
  if (!categories) {
    await cancelItems(env, items, 'preferences_changed', now)
    return 'blocked'
  }
  const current = items.filter(item => itemIsCurrent(item, now) && categoryMatches(item, categories, activeFields))
  const invalid = items.filter(item => !current.includes(item))
  const stale = invalid.filter(item => !itemIsCurrent(item, now))
  const preferencesChanged = invalid.filter(item => itemIsCurrent(item, now))
  if (stale.length) await cancelItems(env, stale, 'stale_opportunity', now)
  if (preferencesChanged.length) await cancelItems(env, preferencesChanged, 'preferences_changed', now)
  if (!current.length) {
    const failure = stale.length ? 'stale_opportunity' : 'preferences_changed'
    await db.prepare(`UPDATE telegram_digest_jobs SET state = 'cancelled', failure_code = ?, lease_until = NULL, updated_at = ? WHERE digest_id = ?`)
      .bind(failure, now.toISOString(), digest.digest_id).run()
    return 'blocked'
  }

  if (subscription.last_delivery_at && Date.parse(subscription.last_delivery_at) > now.getTime() - 60_000) {
    await releaseClaim(env, digest.digest_id, new Date(Date.parse(subscription.last_delivery_at) + 60_000).toISOString(), now, null)
    return 'retry'
  }

  let chatId: string
  try {
    const keys = await importTelegramRoutingKeys('v1', subscription.lookup_key_version,
      env.TELEGRAM_ENCRYPTION_KEY_V1!, env.TELEGRAM_LOOKUP_KEY_V1!)
    chatId = await revealTelegramChatId({
      subscriptionId: subscription.subscription_id,
      ciphertext: subscription.chat_id_ciphertext,
      iv: subscription.chat_id_iv,
      encryptionKeyVersion: subscription.encryption_key_version,
    }, keys.encryption)
  } catch {
    await db.prepare(`UPDATE telegram_digest_jobs SET state = 'blocked', failure_code = 'routing_unavailable', lease_until = NULL, updated_at = ? WHERE digest_id = ?`)
      .bind(now.toISOString(), digest.digest_id).run()
    return 'blocked'
  }

  const priority = current.some(item => item.priority === 'urgent') ? 'urgent' : 'standard'
  const reservationId = await reserveSend(env, priority, now)
  if (!reservationId) {
    const tomorrow = new Date(Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`) + 86_400_000)
    await releaseClaim(env, digest.digest_id, tomorrow.toISOString(), now, 'budget_protected')
    return 'budget'
  }

  const stamp = now.toISOString()
  try {
    await db.prepare(`UPDATE telegram_subscriptions SET last_delivery_at = ? WHERE subscription_id = ?`)
      .bind(stamp, subscription.subscription_id).run()
  } catch {
    await finishReservation(env, reservationId, false, now)
    await releaseClaim(env, digest.digest_id, new Date(now.getTime() + 60_000).toISOString(), now, null)
    return 'retry'
  }
  const result = await createTelegramBotApi(env.TELEGRAM_BOT_TOKEN!).sendText(
    chatId,
    renderDigest(current, env.PUBLIC_APP_URL!),
  )
  return recordDeliveryOutcome(env, digest, reservationId, result, now)
}

export async function runScheduledTelegramDigests(env: TelegramDeliveryEnv, now = new Date()): Promise<TelegramSweepResult> {
  if (!env.CATALOGUE_DB || !gateIsOpen(env) || !await deliveryControlEnabled(env)) return { state: 'disabled' }
  if (!Number.isFinite(now.getTime())) return { state: 'unavailable' }
  if (!await recoverExpiredLeases(env, now)) return { state: 'unavailable' }
  const eventsQueued = await queueEligibleEvents(env, now)
  if (eventsQueued === null || !await queueDigests(env, now)) return { state: 'unavailable' }
  const result = { state: 'completed' as const, eventsQueued, digestsSent: 0, digestsRetried: 0, digestsUncertain: 0, budgetProtected: 0 }
  const limit = maxDigests(env)
  for (let index = 0; index < limit; index += 1) {
    const digest = await claimDigest(env, now)
    if (!digest) break
    const outcome = await deliverOne(env, digest, now)
    if (outcome === 'sent') result.digestsSent += 1
    else if (outcome === 'retry') result.digestsRetried += 1
    else if (outcome === 'uncertain') result.digestsUncertain += 1
    else if (outcome === 'budget') result.budgetProtected += 1
    if (index + 1 < limit && outcome !== 'budget') await new Promise(resolve => setTimeout(resolve, 1_000))
  }
  return result
}
