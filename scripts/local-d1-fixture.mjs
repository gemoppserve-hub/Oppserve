import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const [mode] = process.argv.slice(2)

if (mode !== 'seed' && mode !== 'clear') {
  console.error('Choose either seed or clear. This helper only targets local D1.')
  process.exit(2)
}

const fixtureId = 'local-smoke-heritage-methods'
const sourceId = 'local-smoke-source'
const now = '2026-12-02T00:00:00Z'
const seedSql = `
PRAGMA foreign_keys = ON;
INSERT OR IGNORE INTO sources
  (source_id, name, homepage_url, trust_state, added_by, enabled, created_at, last_checked_at, source_category)
VALUES
  ('${sourceId}', 'Synthetic local validation source', 'https://example.org', 'trusted', 'editor', 1, '${now}', '${now}', 'other');

INSERT OR IGNORE INTO opportunities
  (opportunity_id, title, organizer, opportunity_type, summary, location_mode, location_label, open_state,
   editorial_state, record_mode, featured, created_at, updated_at, checked_at, published_at)
VALUES
  ('${fixtureId}', 'SYNTHETIC TEST — Heritage research methods symposium', 'Synthetic local test organization',
   'conference', 'LOCAL FIXTURE ONLY. This opportunity, organizer, dates, evidence, and source are invented to exercise the catalogue API. They are not a real call or verified event.',
   'online', 'Local test record', 'unknown', 'published', 'verified', 0, '${now}', '${now}', '${now}', '${now}');

INSERT OR IGNORE INTO opportunities
  (opportunity_id, title, organizer, opportunity_type, summary, location_mode, location_label, open_state,
   editorial_state, record_mode, featured, created_at, updated_at)
VALUES
  ('local-smoke-private-draft', 'PRIVATE SYNTHETIC DRAFT — must never appear publicly', 'Synthetic local test organization',
   'conference', 'LOCAL FIXTURE ONLY. This private draft exists only to confirm that public catalogue reads exclude unpublished records.',
   'unknown', 'Local test record', 'unknown', 'draft', 'illustrative', 0, '${now}', '${now}');

INSERT OR IGNORE INTO source_opportunities (source_id, opportunity_id) VALUES ('${sourceId}', '${fixtureId}');
INSERT OR IGNORE INTO opportunity_specialties (opportunity_id, specialty_id) VALUES ('${fixtureId}', 'archaeology');
INSERT OR IGNORE INTO opportunity_formats (opportunity_id, format_id) VALUES ('${fixtureId}', 'paper');
INSERT OR IGNORE INTO opportunity_topics (opportunity_id, topic) VALUES ('${fixtureId}', 'LOCAL SYNTHETIC FIXTURE');

INSERT OR IGNORE INTO evidence_observations
  (evidence_id, opportunity_id, source_id, field_path, page_url, excerpt, observed_at, extraction_method, confidence, review_state, authority_role)
VALUES
  ('local-smoke-evidence', '${fixtureId}', '${sourceId}', 'title', 'https://example.org/local-smoke-fixture',
   'LOCAL FIXTURE ONLY. This evidence text is invented and must never be treated as an organizer statement.', '${now}', 'editor', 1, 'accepted', 'unknown'),
  ('local-smoke-organizer-evidence', '${fixtureId}', '${sourceId}', 'organizer', 'https://example.org/local-smoke-fixture',
   'LOCAL FIXTURE ONLY. Synthetic organizer used to exercise evidence checks.', '${now}', 'editor', 1, 'accepted', 'unknown'),
  ('local-smoke-event-date-evidence', '${fixtureId}', '${sourceId}', 'eventDate', 'https://example.org/local-smoke-fixture',
   'LOCAL FIXTURE ONLY. No event date was announced in this synthetic fixture.', '${now}', 'editor', 1, 'accepted', 'unknown'),
  ('local-smoke-deadline-evidence', '${fixtureId}', '${sourceId}', 'deadline', 'https://example.org/local-smoke-fixture',
   'LOCAL FIXTURE ONLY. No submission deadline was announced in this synthetic fixture.', '${now}', 'editor', 1, 'accepted', 'unknown'),
  ('local-smoke-eligibility-evidence', '${fixtureId}', '${sourceId}', 'eligibility', 'https://example.org/local-smoke-fixture',
   'LOCAL FIXTURE ONLY. Eligibility was not stated in this synthetic fixture.', '${now}', 'editor', 1, 'accepted', 'unknown'),
  ('local-smoke-funding-evidence', '${fixtureId}', '${sourceId}', 'funding', 'https://example.org/local-smoke-fixture',
   'LOCAL FIXTURE ONLY. This synthetic source has no funding statement.', '${now}', 'editor', 1, 'accepted', 'unknown');

INSERT OR IGNORE INTO opportunity_claims
  (claim_id, opportunity_id, claim_kind, state, display_label, starts_on, ends_on, amount, currency, summary)
VALUES
  ('local-smoke-event-date-claim', '${fixtureId}', 'event_date', 'not_announced', 'No event date announced — synthetic fixture', NULL, NULL, NULL, NULL, NULL),
  ('local-smoke-deadline-claim', '${fixtureId}', 'deadline', 'not_announced', 'No submission deadline announced — synthetic fixture', NULL, NULL, NULL, NULL, NULL),
  ('local-smoke-eligibility-claim', '${fixtureId}', 'eligibility', 'not_stated', 'Eligibility not stated — synthetic fixture', NULL, NULL, NULL, NULL, NULL),
  ('local-smoke-funding-claim', '${fixtureId}', 'funding', 'not_found', 'Funding not assessed — local synthetic fixture', NULL, NULL, NULL, NULL,
   'This value is synthetic and does not describe a real opportunity.');

INSERT OR IGNORE INTO claim_evidence (claim_id, opportunity_id, evidence_id)
VALUES ('local-smoke-funding-claim', '${fixtureId}', 'local-smoke-funding-evidence');
`
const clearSql = `
PRAGMA foreign_keys = ON;
DELETE FROM claim_evidence WHERE opportunity_id = '${fixtureId}';
DELETE FROM variant_evidence WHERE opportunity_id = '${fixtureId}';
DELETE FROM opportunities WHERE opportunity_id = '${fixtureId}';
DELETE FROM opportunities WHERE opportunity_id = 'local-smoke-private-draft';
DELETE FROM sources WHERE source_id = '${sourceId}';
`

const tempDir = resolve(projectRoot, '.wrangler', 'runtime-tmp')
mkdirSync(tempDir, { recursive: true })
const sqlFile = resolve(tempDir, `local-catalogue-fixture-${mode}.sql`)
writeFileSync(sqlFile, mode === 'seed' ? seedSql : clearSql, { encoding: 'utf8' })

const result = spawnSync(process.execPath, [
  resolve(projectRoot, 'scripts', 'run-local-runtime.mjs'),
  'wrangler',
  'd1', 'execute', 'oppserve-local',
  '--local', '--persist-to', '.wrangler/local-d1', '--config', 'wrangler.local.jsonc',
  '--file', sqlFile,
], { cwd: projectRoot, stdio: 'inherit' })

if (result.error) {
  console.error(result.error.message)
  process.exit(1)
}
process.exit(result.status ?? 1)
