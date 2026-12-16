import { z } from 'zod'
import { configuredStaffIdentityVerifier, type AccessIdentityContext } from '../identity/cloudflare-access.js'
import { authorizeStaffRequest } from '../identity/staff-access.js'
import { type FieldId } from '../../src/domain/taxonomy.js'
import { loadActiveTaxonomy } from '../identity/taxonomy-registry.js'
import { sourceCategories } from '../../src/domain/source.js'

const responseHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
// eslint-disable-next-line no-control-regex -- reject control characters in user-submitted source names.
const sourceName = z.string().trim().min(2).max(180).refine(value => !/[\u0000-\u001f\u007f]/.test(value))
const hostname = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const sourceSpecialtiesSchema = z.array(z.string().trim().min(2).max(100)).max(50)
  .refine(ids => new Set(ids).size === ids.length, 'Source fields must be unique')
const createSchema = z.object({
  name: sourceName,
  homepageUrl: z.string().trim().url().max(2_048),
  sourceCategory: z.enum(sourceCategories).optional().default('other'),
  sourceSpecialties: sourceSpecialtiesSchema.optional().default([]),
}).strict()
const trustSchema = z.object({ trustState: z.enum(['pending', 'trusted', 'paused', 'rejected']) }).strict()
const trustRatingSchema = z.object({ trustRating: z.number().int().min(1).max(5) }).strict()
const sourceProfileSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2_147_483_646),
  sourceCategory: z.enum(sourceCategories),
  sourceSpecialties: sourceSpecialtiesSchema,
}).strict()

export interface SourceRegistryEnv {
  CATALOGUE_DB?: D1Database
  GOOGLE_OAUTH_CLIENT_ID?: string
  STAFF_IDENTITY_HMAC_KEY?: string
}

const sourceLogoMaxBytes = 64 * 1024
const sourceLogoTypes = new Set(['image/png', 'image/jpeg', 'image/webp'])

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: responseHeaders })
}

function validHomepage(value: string): string | null {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') ||
      !hostname.test(url.hostname) || url.hostname === 'localhost' || url.hostname.endsWith('.local')) return null
    url.hash = ''
    return url.toString()
  } catch { return null }
}

async function readJson(request: Request): Promise<unknown | null> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return null
  const length = Number(request.headers.get('content-length'))
  if (Number.isFinite(length) && length > 2_048) return null
  if (!request.body) return null
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      size += value.byteLength
      if (size > 2_048) { await reader.cancel(); return null }
      chunks.push(value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown
  } catch { return null }
}

function originMatches(request: Request): boolean {
  return request.headers.get('origin') === new URL(request.url).origin
}

/** Protected source registry. Suggestions are distinct from trust and fetch permission. */
export async function handleSourceRegistryRequest(
  request: Request,
  env: SourceRegistryEnv,
  access: AccessIdentityContext | undefined,
): Promise<Response> {
  const url = new URL(request.url)
  const auth = await authorizeStaffRequest(request, env, configuredStaffIdentityVerifier(access, env), 'sources.manage')
  if (!auth.ok) return json({ error: auth.reason }, auth.reason === 'unauthenticated' ? 401 : auth.reason === 'forbidden' ? 403 : 503)
  if (!env.CATALOGUE_DB) return json({ error: 'service_unavailable' }, 503)

  if (request.method === 'GET' && url.pathname === '/api/editorial/sources') {
    try {
      const result = await env.CATALOGUE_DB.prepare(`
        SELECT s.source_id, s.name, s.homepage_url, s.logo_url, s.logo_data IS NOT NULL AS has_uploaded_logo, s.source_category, s.source_profile_version, s.trust_state, s.trust_rating, s.added_by, s.created_at,
          s.last_checked_at, s.enabled AS source_enabled, p.enabled AS policy_enabled, p.collection_url,
          (SELECT r.state FROM source_fetch_runs r WHERE r.source_id = s.source_id ORDER BY r.started_at DESC LIMIT 1) AS latest_run_state,
          (SELECT r.failure_code FROM source_fetch_runs r WHERE r.source_id = s.source_id ORDER BY r.started_at DESC LIMIT 1) AS latest_failure_code,
          (SELECT r.finished_at FROM source_fetch_runs r WHERE r.source_id = s.source_id ORDER BY r.started_at DESC LIMIT 1) AS latest_run_at
        FROM sources s LEFT JOIN source_collection_policies p ON p.source_id = s.source_id
        ORDER BY CASE s.trust_state WHEN 'suggested' THEN 0 WHEN 'pending' THEN 1 WHEN 'trusted' THEN 2 ELSE 3 END,
          s.created_at DESC, s.source_id ASC
        LIMIT 100
      `).all<{
        source_id: string; name: string; homepage_url: string | null; logo_url: string | null; has_uploaded_logo: number; source_category: typeof sourceCategories[number]; source_profile_version: number; trust_state: string; added_by: string
        trust_rating: number; created_at: string; last_checked_at: string | null; source_enabled: number; policy_enabled: number | null; collection_url: string | null
        latest_run_state: string | null; latest_failure_code: string | null; latest_run_at: string | null
      }>()
      const sourceRows = result.results ?? []
      const sourceIds = sourceRows.map(row => row.source_id)
      const specialtyRows = sourceIds.length ? (await env.CATALOGUE_DB.prepare(`
        SELECT source_id, specialty_id FROM source_specialties
        WHERE source_id IN (${sourceIds.map(() => '?').join(', ')})
        ORDER BY specialty_id
      `).bind(...sourceIds).all<{ source_id: string; specialty_id: FieldId }>()).results ?? [] : []
      const specialtiesBySource = new Map<string, FieldId[]>()
      for (const row of specialtyRows) specialtiesBySource.set(row.source_id, [...(specialtiesBySource.get(row.source_id) ?? []), row.specialty_id])
      return json({ items: sourceRows.map(row => ({
        sourceId: row.source_id,
        name: row.name,
        homepageUrl: row.homepage_url,
        logoUrl: row.trust_state === 'trusted' ? row.logo_url ?? (row.has_uploaded_logo === 1 ? `/api/source-logos/${row.source_id}` : null) : null,
        sourceCategory: row.source_category,
        sourceProfileVersion: row.source_profile_version,
        sourceSpecialties: specialtiesBySource.get(row.source_id) ?? [],
        trustState: row.trust_state,
        trustRating: row.trust_rating,
        sourceEnabled: row.source_enabled === 1,
        addedBy: row.added_by,
        createdAt: row.created_at,
        lastCheckedAt: row.last_checked_at,
        collectionConfigured: row.collection_url !== null,
        policyEnabled: row.policy_enabled === 1,
        collectionEnabled: row.policy_enabled === 1 && row.source_enabled === 1 && row.trust_state === 'trusted',
        latestRunState: row.latest_run_state,
        latestFailureCode: row.latest_failure_code,
        latestRunAt: row.latest_run_at,
      })) })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  const logoMatch = url.pathname.match(/^\/api\/editorial\/sources\/([a-z0-9]+(?:-[a-z0-9]+)*)\/logo$/)
  if (logoMatch && ['PUT', 'POST', 'DELETE'].includes(request.method)) {
    if (!originMatches(request)) return json({ error: 'invalid_request' }, 400)
    const sourceId = logoMatch[1]
    const eventId = crypto.randomUUID()
    const now = new Date().toISOString()
    try {
      if (request.method === 'PUT') {
        const parsed = z.object({ logoUrl: z.string().trim().url().max(2_048) }).strict().safeParse(await readJson(request))
        if (!parsed.success) return json({ error: 'invalid_request' }, 400)
        const logoUrl = validHomepage(parsed.data.logoUrl)
        if (!logoUrl) return json({ error: 'invalid_logo_url' }, 400)
        const result = await env.CATALOGUE_DB.prepare(`
          UPDATE sources SET logo_url = ?, logo_data = NULL, logo_media_type = NULL
          WHERE source_id = ? AND trust_state = 'trusted'
            AND EXISTS (SELECT 1 FROM staff_access a WHERE a.staff_principal_id = ? AND a.active = 1)
        `).bind(logoUrl, sourceId, auth.principalId).run()
        if (result.meta.changes !== 1) return json({ error: 'source_not_trusted' }, 409)
        await env.CATALOGUE_DB.prepare(`
          INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
          VALUES (?, ?, 'source_logo_updated', 'source', ?, json_object('kind', 'url'), ?)
        `).bind(eventId, auth.principalId, sourceId, now).run()
        return json({ ok: true, sourceId, logoUrl })
      }

      if (request.method === 'POST') {
        const contentLength = Number(request.headers.get('content-length') ?? 0)
        if (contentLength > sourceLogoMaxBytes + 8_192) return json({ error: 'logo_too_large' }, 413)
        const form = await request.formData()
        const file = form.get('file')
        if (!(file instanceof File) || !sourceLogoTypes.has(file.type)) return json({ error: 'unsupported_logo_type' }, 415)
        if (file.size < 12 || file.size > sourceLogoMaxBytes) return json({ error: 'logo_too_large' }, 413)
        const buffer = await file.arrayBuffer()
        const bytes = new Uint8Array(buffer)
        const isPng = file.type === 'image/png' && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
        const isJpeg = file.type === 'image/jpeg' && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
        const isWebp = file.type === 'image/webp' && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
        if (!isPng && !isJpeg && !isWebp) return json({ error: 'invalid_logo_file' }, 415)
        const result = await env.CATALOGUE_DB.prepare(`
          UPDATE sources SET logo_url = NULL, logo_data = ?, logo_media_type = ?
          WHERE source_id = ? AND trust_state = 'trusted'
            AND EXISTS (SELECT 1 FROM staff_access a WHERE a.staff_principal_id = ? AND a.active = 1)
        `).bind(buffer, file.type, sourceId, auth.principalId).run()
        if (result.meta.changes !== 1) return json({ error: 'source_not_trusted' }, 409)
        await env.CATALOGUE_DB.prepare(`
          INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
          VALUES (?, ?, 'source_logo_updated', 'source', ?, json_object('kind', 'upload', 'media_type', ?), ?)
        `).bind(eventId, auth.principalId, sourceId, file.type, now).run()
        return json({ ok: true, sourceId, logoUrl: `/api/source-logos/${sourceId}` })
      }

      const result = await env.CATALOGUE_DB.prepare(`
        UPDATE sources SET logo_url = NULL, logo_data = NULL, logo_media_type = NULL
        WHERE source_id = ? AND trust_state = 'trusted'
          AND EXISTS (SELECT 1 FROM staff_access a WHERE a.staff_principal_id = ? AND a.active = 1)
      `).bind(sourceId, auth.principalId).run()
      if (result.meta.changes !== 1) return json({ error: 'source_not_trusted' }, 409)
      await env.CATALOGUE_DB.prepare(`
        INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
        VALUES (?, ?, 'source_logo_removed', 'source', ?, json_object(), ?)
      `).bind(eventId, auth.principalId, sourceId, now).run()
      return json({ ok: true, sourceId, logoUrl: null })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  if (request.method === 'POST' && url.pathname === '/api/editorial/sources') {
    if (!originMatches(request)) return json({ error: 'invalid_request' }, 400)
    const parsed = createSchema.safeParse(await readJson(request))
    if (!parsed.success) return json({ error: 'invalid_request' }, 400)
    const activeFieldIds = new Set((await loadActiveTaxonomy(env.CATALOGUE_DB)).fields.map(field => field.id))
    if (parsed.data.sourceSpecialties.some(field => !activeFieldIds.has(field))) return json({ error: 'invalid_source_fields' }, 422)
    const homepageUrl = validHomepage(parsed.data.homepageUrl)
    if (!homepageUrl) return json({ error: 'invalid_homepage_url' }, 400)
    const sourceId = `suggested-${crypto.randomUUID().replaceAll('-', '')}`
    const eventId = crypto.randomUUID()
    const now = new Date().toISOString()
    try {
      const exists = await env.CATALOGUE_DB.prepare(`SELECT source_id FROM sources WHERE lower(homepage_url) = lower(?) LIMIT 1`)
        .bind(homepageUrl).first<{ source_id: string }>()
      if (exists) return json({ error: 'source_already_exists' }, 409)
      const results = await env.CATALOGUE_DB.batch([
        env.CATALOGUE_DB.prepare(`
          INSERT INTO sources (source_id, name, homepage_url, source_category, trust_state, added_by, enabled, created_at)
          VALUES (?, ?, ?, ?, 'suggested', 'editor', 0, ?)
        `).bind(sourceId, parsed.data.name, homepageUrl, parsed.data.sourceCategory, now),
        ...parsed.data.sourceSpecialties.map(specialtyId => env.CATALOGUE_DB!.prepare(`
          INSERT INTO source_specialties (source_id, specialty_id)
          SELECT ?, ? WHERE EXISTS (SELECT 1 FROM sources WHERE source_id = ? AND trust_state = 'suggested')
        `).bind(sourceId, specialtyId, sourceId)),
        env.CATALOGUE_DB.prepare(`
          INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
          VALUES (?, ?, 'source_suggested', 'source', ?, json_object('trust_state', 'suggested', 'source_category', ?, 'specialty_count', ?), ?)
        `).bind(eventId, auth.principalId, sourceId, parsed.data.sourceCategory, parsed.data.sourceSpecialties.length, now),
      ])
      if (results[0].meta.changes !== 1 || results.slice(1, -1).some(result => result.meta.changes !== 1) || results.at(-1)?.meta.changes !== 1) return json({ error: 'database_error' }, 500)
      return json({ ok: true, sourceId, trustState: 'suggested', collectionEnabled: false }, 201)
    } catch {
      try {
        const exists = await env.CATALOGUE_DB.prepare(`SELECT source_id FROM sources WHERE lower(homepage_url) = lower(?) LIMIT 1`)
          .bind(homepageUrl).first<{ source_id: string }>()
        if (exists) return json({ error: 'source_already_exists' }, 409)
      } catch { /* Keep the original operation failure generic. */ }
      return json({ error: 'database_error' }, 500)
    }
  }

  const profileMatch = url.pathname.match(/^\/api\/editorial\/sources\/([a-z0-9]+(?:-[a-z0-9]+)*)\/profile$/)
  if (request.method === 'PUT' && profileMatch) {
    if (auth.role !== 'administrator') return json({ error: 'forbidden' }, 403)
    if (!originMatches(request)) return json({ error: 'invalid_request' }, 400)
    const parsed = sourceProfileSchema.safeParse(await readJson(request))
    if (!parsed.success) return json({ error: 'invalid_request' }, 400)
    const activeFieldIds = new Set((await loadActiveTaxonomy(env.CATALOGUE_DB)).fields.map(field => field.id))
    if (parsed.data.sourceSpecialties.some(field => !activeFieldIds.has(field))) return json({ error: 'invalid_source_fields' }, 422)
    const sourceId = profileMatch[1]
    const eventId = crypto.randomUUID()
    const now = new Date().toISOString()
    try {
      const current = await env.CATALOGUE_DB.prepare(`
        SELECT source_category, source_profile_version FROM sources WHERE source_id = ? LIMIT 1
      `).bind(sourceId).first<{ source_category: typeof sourceCategories[number]; source_profile_version: number }>()
      if (!current) return json({ error: 'source_not_found' }, 404)
      if (current.source_profile_version !== parsed.data.expectedVersion) return json({ error: 'stale_source_profile' }, 409)
      const previousSpecialties = (await env.CATALOGUE_DB.prepare(`
        SELECT specialty_id FROM source_specialties WHERE source_id = ? ORDER BY specialty_id
      `).bind(sourceId).all<{ specialty_id: FieldId }>()).results ?? []
      const previousIds = previousSpecialties.map(row => row.specialty_id)
      const nextVersion = parsed.data.expectedVersion + 1
      const statements = [
        env.CATALOGUE_DB.prepare(`
          UPDATE sources SET source_category = ?, source_profile_version = source_profile_version + 1
          WHERE source_id = ? AND source_profile_version = ?
            AND EXISTS (SELECT 1 FROM staff_access a WHERE a.staff_principal_id = ? AND a.active = 1 AND a.role = 'administrator')
        `).bind(parsed.data.sourceCategory, sourceId, parsed.data.expectedVersion, auth.principalId),
        env.CATALOGUE_DB.prepare(`
          DELETE FROM source_specialties WHERE source_id = ?
            AND EXISTS (SELECT 1 FROM sources s WHERE s.source_id = ? AND s.source_profile_version = ?)
            AND EXISTS (SELECT 1 FROM staff_access a WHERE a.staff_principal_id = ? AND a.active = 1 AND a.role = 'administrator')
        `).bind(sourceId, sourceId, nextVersion, auth.principalId),
        ...parsed.data.sourceSpecialties.map(specialtyId => env.CATALOGUE_DB!.prepare(`
          INSERT INTO source_specialties (source_id, specialty_id)
          SELECT ?, ? WHERE EXISTS (SELECT 1 FROM sources s WHERE s.source_id = ? AND s.source_profile_version = ?)
            AND EXISTS (SELECT 1 FROM staff_access a WHERE a.staff_principal_id = ? AND a.active = 1 AND a.role = 'administrator')
        `).bind(sourceId, specialtyId, sourceId, nextVersion, auth.principalId)),
        env.CATALOGUE_DB.prepare(`
          INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
          SELECT ?, ?, 'source_profile_updated', 'source', ?, json_object(
            'before_category', ?, 'after_category', ?, 'before_specialties', json(?), 'after_specialties', json(?), 'profile_version', ?
          ), ? WHERE EXISTS (SELECT 1 FROM sources s WHERE s.source_id = ? AND s.source_profile_version = ?)
            AND EXISTS (SELECT 1 FROM staff_access a WHERE a.staff_principal_id = ? AND a.active = 1 AND a.role = 'administrator')
        `).bind(eventId, auth.principalId, sourceId, current.source_category, parsed.data.sourceCategory,
          JSON.stringify(previousIds), JSON.stringify(parsed.data.sourceSpecialties), nextVersion, now,
          sourceId, nextVersion, auth.principalId),
      ]
      const results = await env.CATALOGUE_DB.batch(statements)
      if (results[0].meta.changes !== 1) return json({ error: 'stale_source_profile' }, 409)
      if (results.slice(2, -1).some(result => result.meta.changes !== 1) || results.at(-1)?.meta.changes !== 1) return json({ error: 'database_error' }, 500)
      return json({ ok: true, sourceId, sourceProfileVersion: nextVersion })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  const match = url.pathname.match(/^\/api\/editorial\/sources\/([a-z0-9]+(?:-[a-z0-9]+)*)\/trust$/)
  if (request.method === 'PUT' && match) {
    if (auth.role !== 'administrator') return json({ error: 'forbidden' }, 403)
    if (!originMatches(request)) return json({ error: 'invalid_request' }, 400)
    const parsed = trustSchema.safeParse(await readJson(request))
    if (!parsed.success) return json({ error: 'invalid_request' }, 400)
    const eventId = crypto.randomUUID()
    const now = new Date().toISOString()
    try {
      const results = await env.CATALOGUE_DB.batch([
        env.CATALOGUE_DB.prepare(`
        UPDATE sources SET trust_state = ?, enabled = CASE WHEN ? = 'trusted' THEN 1 ELSE 0 END
          WHERE source_id = ?
            AND EXISTS (SELECT 1 FROM staff_access a WHERE a.staff_principal_id = ? AND a.active = 1 AND a.role = 'administrator')
        `).bind(parsed.data.trustState, parsed.data.trustState, match[1], auth.principalId),
        env.CATALOGUE_DB.prepare(`
          INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
          SELECT ?, ?, 'source_trust_changed', 'source', ?, json_object('trust_state', ?), ? WHERE changes() = 1
        `).bind(eventId, auth.principalId, match[1], parsed.data.trustState, now),
        env.CATALOGUE_DB.prepare(`UPDATE source_collection_policies SET enabled = 0 WHERE source_id = ?`).bind(match[1]),
      ])
      if (results[0].meta.changes !== 1) return json({ error: 'source_not_reviewable' }, 409)
      if (results[1].meta.changes !== 1) return json({ error: 'database_error' }, 500)
      if (results[2].meta.changes > 1) return json({ error: 'database_error' }, 500)
      return json({ ok: true, sourceId: match[1], trustState: parsed.data.trustState, collectionEnabled: false })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  const ratingMatch = url.pathname.match(/^\/api\/editorial\/sources\/([a-z0-9]+(?:-[a-z0-9]+)*)\/trust-rating$/)
  if (request.method === 'PUT' && ratingMatch) {
    if (auth.role !== 'administrator') return json({ error: 'forbidden' }, 403)
    if (!originMatches(request)) return json({ error: 'invalid_request' }, 400)
    const parsed = trustRatingSchema.safeParse(await readJson(request))
    if (!parsed.success) return json({ error: 'invalid_request' }, 400)
    const eventId = crypto.randomUUID()
    const now = new Date().toISOString()
    try {
      const results = await env.CATALOGUE_DB.batch([
        env.CATALOGUE_DB.prepare(`
          UPDATE sources SET trust_rating = ? WHERE source_id = ?
            AND EXISTS (SELECT 1 FROM staff_access a WHERE a.staff_principal_id = ? AND a.active = 1 AND a.role = 'administrator')
        `).bind(parsed.data.trustRating, ratingMatch[1], auth.principalId),
        env.CATALOGUE_DB.prepare(`
          INSERT INTO administrative_audit (event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at)
          SELECT ?, ?, 'source_trust_rating_changed', 'source', ?, json_object('trust_rating', ?), ? WHERE changes() = 1
        `).bind(eventId, auth.principalId, ratingMatch[1], parsed.data.trustRating, now),
      ])
      if (results[0].meta.changes !== 1) return json({ error: 'source_not_reviewable' }, 409)
      if (results[1].meta.changes !== 1) return json({ error: 'database_error' }, 500)
      return json({ ok: true, sourceId: ratingMatch[1], trustRating: parsed.data.trustRating })
    } catch { return json({ error: 'database_error' }, 500) }
  }

  return json({ error: request.method === 'GET' || request.method === 'POST' || request.method === 'PUT' ? 'not_found' : 'method_not_allowed' }, 404)
}

export async function handlePublicSourceLogoRequest(request: Request, db: D1Database | undefined): Promise<Response> {
  if (request.method !== 'GET' || !db) return new Response(null, { status: db ? 405 : 503 })
  const match = new URL(request.url).pathname.match(/^\/api\/source-logos\/([a-z0-9]+(?:-[a-z0-9]+)*)$/)
  if (!match) return new Response(null, { status: 404 })
  try {
    const logo = await db.prepare(`
      SELECT logo_data, logo_media_type FROM sources
      WHERE source_id = ? AND trust_state = 'trusted' AND logo_data IS NOT NULL
      LIMIT 1
    `).bind(match[1]).first<{ logo_data: ArrayBuffer; logo_media_type: string }>()
    if (!logo) return new Response(null, { status: 404 })
    return new Response(logo.logo_data, { headers: {
      'Content-Type': logo.logo_media_type,
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-site',
    } })
  } catch { return new Response(null, { status: 500 }) }
}
