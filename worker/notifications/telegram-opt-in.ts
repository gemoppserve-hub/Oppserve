import { z } from 'zod'
import { loadActiveTaxonomy } from '../identity/taxonomy-registry.js'
import {
  importTelegramRoutingKeys,
  protectTelegramChatId,
  telegramChatLookupDigest,
} from './telegram-routing-crypto.js'
import { createTelegramBotApi } from './telegram-bot-api.js'

const maxLinkBodyBytes = 2_048
const maxWebhookBodyBytes = 16_384
const pairingLifetimeMs = 15 * 60 * 1_000
const sharedHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }

const linkRequestSchema = z.object({
  categories: z.array(z.string().min(1).max(40)).min(1).max(12),
}).strict().superRefine((value, context) => {
  if (new Set(value.categories).size !== value.categories.length) {
    context.addIssue({ code: 'custom', path: ['categories'], message: 'Alert categories must be unique' })
  }
})

export interface TelegramOptInEnv {
  CATALOGUE_DB?: D1Database
  TELEGRAM_ALERTS_ENABLED?: string
  TELEGRAM_RETENTION_POLICY_VERSION?: string
  TELEGRAM_BOT_USERNAME?: string
  TELEGRAM_BOT_TOKEN?: string
  TELEGRAM_WEBHOOK_SECRET?: string
  TELEGRAM_ENCRYPTION_KEY_V1?: string
  TELEGRAM_LOOKUP_KEY_V1?: string
  TELEGRAM_LINK_DAILY_BUDGET?: string
  TELEGRAM_LINK_ACTIVE_CHALLENGE_CAP?: string
}

type ChallengeRow = {
  subscription_id: string
  alert_categories_json: string
  consent_policy_version: string
}

type TelegramUpdate = {
  message?: {
    text?: unknown
    chat?: { id?: unknown; type?: unknown }
  }
}

function response(body: unknown, status = 200, additionalHeaders: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...sharedHeaders, ...additionalHeaders } })
}

function boundedBudget(value: string | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= maximum ? parsed : fallback
}

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10)
}

function nextUtcDay(now: Date): string {
  const next = new Date(now)
  next.setUTCHours(24, 0, 0, 0)
  return next.toISOString()
}

function gateIsOpen(env: TelegramOptInEnv): boolean {
  return env.TELEGRAM_ALERTS_ENABLED === 'enabled' &&
    typeof env.TELEGRAM_RETENTION_POLICY_VERSION === 'string' &&
    /^[a-zA-Z0-9._-]{1,80}$/.test(env.TELEGRAM_RETENTION_POLICY_VERSION)
}

function secretsArePresent(env: TelegramOptInEnv): boolean {
  return Boolean(env.TELEGRAM_BOT_USERNAME && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_WEBHOOK_SECRET &&
    env.TELEGRAM_ENCRYPTION_KEY_V1 && env.TELEGRAM_LOOKUP_KEY_V1)
}

async function telegramLinkingIsEnabled(env: TelegramOptInEnv): Promise<boolean> {
  if (!env.CATALOGUE_DB) return false
  try {
    const row = await env.CATALOGUE_DB.prepare(`
      SELECT enabled FROM operational_feature_controls WHERE feature_key = 'telegram_linking' LIMIT 1
    `).first<{ enabled: number }>()
    return row?.enabled === 1
  } catch {
    return false
  }
}

async function readBoundedJson(request: Request, maxBytes: number): Promise<unknown | null> {
  const contentLength = Number(request.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > maxBytes) return null
  if (!request.body) return null
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown
  } catch {
    return null
  }
}

function validBotUsername(value: string | undefined): value is string {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(value)
}

function validWebhookSecret(value: string | undefined): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(value)
}

function equalSecret(first: string, second: string): boolean {
  if (first.length !== second.length) return false
  let difference = 0
  for (let index = 0; index < first.length; index += 1) difference |= first.charCodeAt(index) ^ second.charCodeAt(index)
  return difference === 0
}

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))
  return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

function base64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

async function expireChallenges(db: D1Database, now: string): Promise<void> {
  await db.prepare('DELETE FROM telegram_link_challenges WHERE expires_at <= ?').bind(now).run()
}

/** Hourly maintenance removes abandoned pairing data after its short expiry window. */
export async function cleanupExpiredTelegramLinkChallenges(env: TelegramOptInEnv, now = new Date()): Promise<void> {
  if (!env.CATALOGUE_DB || !Number.isFinite(now.getTime())) return
  try {
    await env.CATALOGUE_DB.batch([
      env.CATALOGUE_DB.prepare('DELETE FROM telegram_link_challenges WHERE expires_at <= ?').bind(now.toISOString()),
      env.CATALOGUE_DB.prepare('DELETE FROM telegram_link_budget_windows WHERE window_start < ?').bind(utcDay(now)),
    ])
  } catch {
    // Cleanup failure does not activate alerts; the feature remains gated.
  }
}

/** Creates only a short-lived, unlinked challenge. The endpoint is inert until both privacy gates are configured. */
export async function handleTelegramOptInRequest(request: Request, env: TelegramOptInEnv): Promise<Response> {
  if (request.method !== 'POST') return response({ error: 'method_not_allowed' }, 405)
  if (!gateIsOpen(env)) return response({ error: 'alerts_unavailable' }, 503)
  if (!secretsArePresent(env) || !validBotUsername(env.TELEGRAM_BOT_USERNAME)) return response({ error: 'alerts_unavailable' }, 503)
  if (!env.CATALOGUE_DB) return response({ error: 'alerts_unavailable' }, 503)
  if (!await telegramLinkingIsEnabled(env)) return response({ error: 'alerts_unavailable' }, 503)

  const origin = request.headers.get('origin')
  if (!origin || origin !== new URL(request.url).origin || !request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    return response({ error: 'invalid_request' }, 400)
  }
  const body = await readBoundedJson(request, maxLinkBodyBytes)
  const parsed = linkRequestSchema.safeParse(body)
  if (!parsed.success) return response({ error: 'invalid_request' }, 400)
  const activeTaxonomy = await loadActiveTaxonomy(env.CATALOGUE_DB)
  const allowedAlertCategories = new Set([...activeTaxonomy.fields.map(field => field.id), 'new_opportunities', 'upcoming_deadlines', 'funding_support'])
  if (parsed.data.categories.some(category => !allowedAlertCategories.has(category))) return response({ error: 'invalid_request' }, 400)

  const now = new Date()
  const createdAt = now.toISOString()
  const expiresAt = new Date(now.getTime() + pairingLifetimeMs).toISOString()
  const windowStart = utcDay(now)
  const dailyBudget = Math.max(2, boundedBudget(env.TELEGRAM_LINK_DAILY_BUDGET, 50, 10_000))
  const activeChallengeCap = boundedBudget(env.TELEGRAM_LINK_ACTIVE_CHALLENGE_CAP, 12, 1_000)
  const pairingCode = base64Url(crypto.getRandomValues(new Uint8Array(32)))
  const challengeDigest = await sha256Hex(pairingCode)
  const subscriptionId = crypto.randomUUID()

  try {
    const db = env.CATALOGUE_DB
    const results = await db.batch([
      db.prepare('DELETE FROM telegram_link_challenges WHERE expires_at <= ?').bind(createdAt),
      db.prepare('DELETE FROM telegram_link_budget_windows WHERE window_start < ?').bind(windowStart),
      db.prepare(`
        INSERT OR IGNORE INTO telegram_link_budget_windows (
          window_start, daily_budget_links, used_links, active_link_cap, updated_at
        ) VALUES (?, ?, 0, ?, ?)
      `).bind(windowStart, dailyBudget, activeChallengeCap, createdAt),
      db.prepare(`
        UPDATE telegram_link_budget_windows
        SET daily_budget_links = MIN(daily_budget_links, ?),
            active_link_cap = MIN(active_link_cap, ?), updated_at = ?
        WHERE window_start = ?
      `).bind(dailyBudget, activeChallengeCap, createdAt, windowStart),
      db.prepare(`
        INSERT INTO telegram_link_challenges (
          challenge_digest, subscription_id, alert_categories_json,
          consent_policy_version, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).bind(
        challengeDigest,
        subscriptionId,
        JSON.stringify(parsed.data.categories),
        env.TELEGRAM_RETENTION_POLICY_VERSION,
        createdAt,
        expiresAt,
      ),
    ])
    // D1 includes the AFTER INSERT budget-counter update in meta.changes; zero means the trigger blocked creation.
    if (results[4].meta.changes < 1) {
      const budget = await db.prepare(`
        SELECT used_links, daily_budget_links, active_link_cap,
          (SELECT COUNT(*) FROM telegram_link_challenges WHERE expires_at > ?) AS active_links,
          (SELECT MIN(expires_at) FROM telegram_link_challenges WHERE expires_at > ?) AS next_expiry
        FROM telegram_link_budget_windows WHERE window_start = ? LIMIT 1
      `).bind(createdAt, createdAt, windowStart).first<{
        used_links: number
        daily_budget_links: number
        active_link_cap: number
        active_links: number
        next_expiry: string | null
      }>()
      const dailyLimitReached = !budget || (budget.used_links + 1) * 100 >= budget.daily_budget_links * 70
      const resetAt = dailyLimitReached ? nextUtcDay(now) : budget.next_expiry ?? nextUtcDay(now)
      const retryAfterSeconds = Math.max(1, Math.ceil((Date.parse(resetAt) - now.getTime()) / 1_000))
      return response({
        error: 'rate_limited',
        reason: dailyLimitReached ? 'daily_link_budget' : 'active_link_limit',
        resetAt,
        retryAfterSeconds,
      }, 429, { 'Retry-After': String(retryAfterSeconds) })
    }
  } catch {
    return response({ error: 'alerts_unavailable' }, 503)
  }

  return response({
    link: `https://t.me/${env.TELEGRAM_BOT_USERNAME}?start=${pairingCode}`,
    expiresAt,
    selectedCategories: parsed.data.categories,
  }, 201)
}

/** The webhook accepts only Telegram's configured secret header and private-chat commands. */
export async function handleTelegramWebhookRequest(request: Request, env: TelegramOptInEnv): Promise<Response> {
  if (request.method !== 'POST') return response({ error: 'method_not_allowed' }, 405)
  if (!env.CATALOGUE_DB || !validWebhookSecret(env.TELEGRAM_WEBHOOK_SECRET) ||
    !env.TELEGRAM_ENCRYPTION_KEY_V1 || !env.TELEGRAM_LOOKUP_KEY_V1) {
    return response({ error: 'webhook_unavailable' }, 503)
  }
  const suppliedSecret = request.headers.get('x-telegram-bot-api-secret-token') ?? ''
  if (!equalSecret(suppliedSecret, env.TELEGRAM_WEBHOOK_SECRET)) return response({ error: 'unauthorized' }, 401)

  const update = await readBoundedJson(request, maxWebhookBodyBytes) as TelegramUpdate | null
  const message = update?.message
  if (!message || message.chat?.type !== 'private' || typeof message.chat.id !== 'number' ||
    !Number.isSafeInteger(message.chat.id) || message.chat.id <= 0 || typeof message.text !== 'string' || message.text.length > 256) {
    return response({ ok: true })
  }

  const chatId = String(message.chat.id)
  const command = message.text.trim()
  try {
    const keys = await importTelegramRoutingKeys(
      'v1', 'v1', env.TELEGRAM_ENCRYPTION_KEY_V1!, env.TELEGRAM_LOOKUP_KEY_V1!,
    )
    const bot = env.TELEGRAM_BOT_TOKEN ? createTelegramBotApi(env.TELEGRAM_BOT_TOKEN) : null

    if (command === '/stop' || command.startsWith('/stop@')) {
      const digest = await telegramChatLookupDigest(chatId, keys.lookupKeyVersion, keys.lookup)
      await env.CATALOGUE_DB.prepare(`
        DELETE FROM telegram_subscriptions
        WHERE chat_id_lookup_digest = ? AND lookup_key_version = ?
      `).bind(digest, keys.lookupKeyVersion).run()
      if (bot) await bot.sendText(chatId, 'You are unsubscribed from Oppserve alerts. Your routing record has been deleted. You can opt in again any time.')
      return response({ ok: true })
    }

    const startMatch = command.match(/^\/start(?:@[A-Za-z0-9_]+)?\s+([A-Za-z0-9_-]{40,48})$/)
    if (!startMatch) return response({ ok: true })
    if (!gateIsOpen(env) || !secretsArePresent(env) || !validBotUsername(env.TELEGRAM_BOT_USERNAME) ||
      !bot || !await telegramLinkingIsEnabled(env)) {
      if (bot) await bot.sendText(chatId, 'Telegram setup is currently paused. Please return to Oppserve later.')
      return response({ ok: true })
    }

    const challengeDigest = await sha256Hex(startMatch[1])
    const now = new Date().toISOString()
    const challenge = await env.CATALOGUE_DB.prepare(`
      SELECT subscription_id, alert_categories_json, consent_policy_version
      FROM telegram_link_challenges
      WHERE challenge_digest = ? AND expires_at > ?
      LIMIT 1
    `).bind(challengeDigest, now).first<ChallengeRow>()
    if (!challenge) {
      await expireChallenges(env.CATALOGUE_DB, now)
      await bot.sendText(chatId, 'This setup link has expired. Return to Oppserve to create a fresh one.')
      return response({ ok: true })
    }

    const categories = z.array(z.string().min(1).max(40)).min(1).max(12).parse(JSON.parse(challenge.alert_categories_json))
    const activeTaxonomy = await loadActiveTaxonomy(env.CATALOGUE_DB)
    const allowedAlertCategories = new Set([...activeTaxonomy.fields.map(field => field.id), 'new_opportunities', 'upcoming_deadlines', 'funding_support'])
    if (categories.some(category => !allowedAlertCategories.has(category))) throw new Error('invalid_alert_categories')
    const protectedChat = await protectTelegramChatId(chatId, challenge.subscription_id, keys)
    const results = await env.CATALOGUE_DB.batch([
      env.CATALOGUE_DB.prepare(`
        INSERT INTO telegram_subscriptions (
          subscription_id, chat_id_ciphertext, chat_id_iv,
          encryption_key_version, lookup_key_version, chat_id_lookup_digest,
          alert_categories_json, consented_at, updated_at, consent_policy_version
        )
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM telegram_link_challenges
          WHERE challenge_digest = ? AND expires_at > ?
        )
        ON CONFLICT(chat_id_lookup_digest) DO UPDATE SET
          subscription_id = excluded.subscription_id,
          chat_id_ciphertext = excluded.chat_id_ciphertext,
          chat_id_iv = excluded.chat_id_iv,
          encryption_key_version = excluded.encryption_key_version,
          lookup_key_version = excluded.lookup_key_version,
          alert_categories_json = excluded.alert_categories_json,
          consented_at = excluded.consented_at,
          updated_at = excluded.updated_at,
          consent_policy_version = excluded.consent_policy_version
      `).bind(
        challenge.subscription_id,
        protectedChat.ciphertext,
        protectedChat.iv,
        protectedChat.encryptionKeyVersion,
        protectedChat.lookupKeyVersion,
        protectedChat.lookupDigest,
        JSON.stringify(categories),
        now,
        now,
        challenge.consent_policy_version,
        challengeDigest,
        now,
      ),
      env.CATALOGUE_DB.prepare(`DELETE FROM telegram_link_challenges WHERE challenge_digest = ? AND expires_at > ?`).bind(challengeDigest, now),
    ])
    if (results[0].meta.changes !== 1 || results[1].meta.changes !== 1) {
      await bot.sendText(chatId, 'This setup link is no longer available. Return to Oppserve to create a fresh one.')
      return response({ ok: true })
    }

    await bot.sendText(chatId, 'Your Telegram chat is securely linked for private Oppserve updates. Alert delivery follows the service and operator settings. Send /stop at any time to delete your routing record. To change topics, choose them in Oppserve and complete a fresh setup link; the new selection replaces your previous topics.')
    return response({ ok: true })
  } catch {
    // Provider payloads, chat IDs, categories, and secrets are deliberately not logged.
    return response({ error: 'webhook_processing_failed' }, 503)
  }
}
