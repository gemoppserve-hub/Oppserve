-- Public opportunity catalogue, source evidence and minimal staff access mappings.
-- No reader profiles, reader preferences, Telegram identifiers, or activity tracking are stored here.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS sources (
  source_id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 180),
  homepage_url TEXT,
  trust_state TEXT NOT NULL CHECK (trust_state IN ('suggested', 'pending', 'trusted', 'paused', 'rejected')),
  added_by TEXT NOT NULL CHECK (added_by IN ('user_suggestion', 'editor', 'discovery_job')),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  last_checked_at TEXT,
  CHECK (homepage_url IS NULL OR homepage_url LIKE 'https://%'),
  CHECK (enabled = 0 OR trust_state = 'trusted')
);

CREATE TABLE IF NOT EXISTS source_collection_policies (
  source_id TEXT PRIMARY KEY REFERENCES sources(source_id) ON DELETE CASCADE,
  collection_url TEXT NOT NULL CHECK (collection_url LIKE 'https://%'),
  fetch_kind TEXT NOT NULL CHECK (fetch_kind IN ('html', 'rss', 'api', 'manual')),
  cadence_minutes INTEGER NOT NULL CHECK (cadence_minutes BETWEEN 60 AND 43200),
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms BETWEEN 1000 AND 20000),
  max_response_bytes INTEGER NOT NULL CHECK (max_response_bytes BETWEEN 1024 AND 2000000),
  max_redirects INTEGER NOT NULL DEFAULT 0 CHECK (max_redirects BETWEEN 0 AND 3),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  robots_reviewed_at TEXT,
  policy_reviewed_at TEXT,
  CHECK (enabled = 0 OR (policy_reviewed_at IS NOT NULL AND (fetch_kind = 'manual' OR robots_reviewed_at IS NOT NULL)))
);

CREATE TABLE IF NOT EXISTS source_allowed_hosts (
  source_id TEXT NOT NULL REFERENCES source_collection_policies(source_id) ON DELETE CASCADE,
  hostname TEXT NOT NULL CHECK (length(hostname) BETWEEN 4 AND 253 AND hostname = lower(hostname) AND instr(hostname, '*') = 0),
  PRIMARY KEY (source_id, hostname)
);

CREATE TABLE IF NOT EXISTS source_allowed_paths (
  source_id TEXT NOT NULL REFERENCES source_collection_policies(source_id) ON DELETE CASCADE,
  path_prefix TEXT NOT NULL CHECK (length(path_prefix) BETWEEN 1 AND 512 AND substr(path_prefix, 1, 1) = '/' AND instr(path_prefix, '..') = 0 AND instr(path_prefix, '%') = 0 AND instr(path_prefix, char(92)) = 0),
  PRIMARY KEY (source_id, path_prefix)
);

CREATE TABLE IF NOT EXISTS source_robots_allowed_paths (
  source_id TEXT NOT NULL REFERENCES source_collection_policies(source_id) ON DELETE CASCADE,
  path_prefix TEXT NOT NULL CHECK (length(path_prefix) BETWEEN 1 AND 512 AND substr(path_prefix, 1, 1) = '/' AND instr(path_prefix, '..') = 0 AND instr(path_prefix, '%') = 0 AND instr(path_prefix, char(92)) = 0),
  PRIMARY KEY (source_id, path_prefix)
);

CREATE TABLE IF NOT EXISTS source_fetch_runs (
  run_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(source_id) ON DELETE RESTRICT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  state TEXT NOT NULL CHECK (state IN ('running', 'succeeded', 'blocked', 'failed')),
  items_seen INTEGER NOT NULL DEFAULT 0 CHECK (items_seen BETWEEN 0 AND 500),
  candidates_added INTEGER NOT NULL DEFAULT 0 CHECK (candidates_added BETWEEN 0 AND 50),
  items_skipped INTEGER NOT NULL DEFAULT 0 CHECK (items_skipped BETWEEN 0 AND 500),
  response_status INTEGER CHECK (response_status IS NULL OR response_status BETWEEN 100 AND 599),
  failure_code TEXT CHECK (failure_code IS NULL OR failure_code IN (
    'policy_disabled', 'source_not_collectable', 'url_rejected', 'redirect_limit', 'redirect_location_missing',
    'http_error', 'response_too_large', 'body_read_failed', 'content_type_rejected',
    'robots_unavailable', 'robots_redirect_rejected', 'robots_disallowed', 'robots_invalid',
    'robots_body_read_failed', 'feed_too_large', 'doctype_forbidden', 'invalid_xml',
    'wrong_feed_format', 'unsupported_fetch_kind', 'database_error', 'stale_run'
  )),
  UNIQUE (run_id, source_id),
  CHECK ((state = 'running' AND finished_at IS NULL) OR (state != 'running' AND finished_at IS NOT NULL)),
  CHECK (state IN ('running', 'succeeded') OR failure_code IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS source_candidates (
  candidate_id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL UNIQUE CHECK (length(fingerprint) = 64),
  source_id TEXT NOT NULL REFERENCES sources(source_id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL,
  source_page_url TEXT NOT NULL CHECK (source_page_url LIKE 'https://%'),
  item_url TEXT CHECK (item_url IS NULL OR item_url LIKE 'https://%'),
  external_identifier TEXT CHECK (external_identifier IS NULL OR length(external_identifier) BETWEEN 1 AND 300),
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 4 AND 240),
  summary TEXT CHECK (summary IS NULL OR length(trim(summary)) <= 1200),
  excerpt TEXT NOT NULL CHECK (length(trim(excerpt)) BETWEEN 1 AND 2000),
  parser_kind TEXT NOT NULL CHECK (parser_kind IN ('rss', 'atom', 'json_api', 'html')),
  observed_at TEXT NOT NULL,
  review_state TEXT NOT NULL DEFAULT 'needs_review' CHECK (review_state IN ('needs_review', 'promoted', 'dismissed', 'duplicate')),
  reviewed_by TEXT,
  reviewed_at TEXT,
  duplicate_of TEXT REFERENCES source_candidates(candidate_id) ON DELETE RESTRICT,
  promoted_opportunity_id TEXT REFERENCES opportunities(opportunity_id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (run_id, source_id) REFERENCES source_fetch_runs(run_id, source_id) ON DELETE CASCADE,
  CHECK (
    (review_state = 'needs_review' AND reviewed_by IS NULL AND reviewed_at IS NULL AND duplicate_of IS NULL AND promoted_opportunity_id IS NULL) OR
    (review_state = 'dismissed' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND duplicate_of IS NULL AND promoted_opportunity_id IS NULL) OR
    (review_state = 'duplicate' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND duplicate_of IS NOT NULL AND promoted_opportunity_id IS NULL) OR
    (review_state = 'promoted' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND duplicate_of IS NULL AND promoted_opportunity_id IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS opportunities (
  opportunity_id TEXT PRIMARY KEY,
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 4 AND 240),
  organizer TEXT NOT NULL CHECK (length(trim(organizer)) BETWEEN 2 AND 180),
  opportunity_type TEXT NOT NULL CHECK (opportunity_type IN ('conference', 'journal_call', 'call_for_papers', 'fellowship', 'grant', 'workshop', 'training', 'poster_session', 'other')),
  summary TEXT NOT NULL CHECK (length(trim(summary)) BETWEEN 30 AND 1200),
  location_mode TEXT NOT NULL CHECK (location_mode IN ('in_person', 'online', 'hybrid', 'unknown')),
  location_label TEXT NOT NULL CHECK (length(trim(location_label)) BETWEEN 1 AND 160),
  open_state TEXT NOT NULL CHECK (open_state IN ('open', 'closed', 'unknown')),
  editorial_state TEXT NOT NULL CHECK (editorial_state IN ('candidate', 'draft', 'in_review', 'published', 'archived', 'rejected')),
  record_mode TEXT NOT NULL CHECK (record_mode IN ('verified', 'illustrative')),
  featured INTEGER NOT NULL DEFAULT 0 CHECK (featured IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  checked_at TEXT,
  published_at TEXT,
  CHECK (record_mode != 'verified' OR editorial_state = 'published'),
  CHECK (editorial_state != 'published' OR (record_mode = 'verified' AND checked_at IS NOT NULL AND published_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS opportunity_claims (
  claim_id TEXT PRIMARY KEY,
  opportunity_id TEXT NOT NULL REFERENCES opportunities(opportunity_id) ON DELETE CASCADE,
  claim_kind TEXT NOT NULL CHECK (claim_kind IN ('event_date', 'deadline', 'eligibility', 'fee', 'funding')),
  state TEXT NOT NULL CHECK (state IN ('confirmed', 'estimated', 'unclear', 'conflicting', 'not_announced', 'rolling', 'not_found', 'not_applicable', 'stated', 'not_stated')),
  display_label TEXT NOT NULL CHECK (length(trim(display_label)) BETWEEN 1 AND 160),
  starts_on TEXT,
  ends_on TEXT,
  amount REAL CHECK (amount IS NULL OR amount >= 0),
  currency TEXT CHECK (currency IS NULL OR (length(currency) = 3 AND currency GLOB '[A-Z][A-Z][A-Z]')),
  summary TEXT,
  UNIQUE (opportunity_id, claim_kind),
  UNIQUE (claim_id, opportunity_id),
  CHECK (starts_on IS NULL OR (length(starts_on) = 10 AND date(starts_on) = starts_on)),
  CHECK (ends_on IS NULL OR (length(ends_on) = 10 AND date(ends_on) = ends_on)),
  CHECK (starts_on IS NULL OR ends_on IS NULL OR ends_on >= starts_on),
  CHECK ((amount IS NULL) = (currency IS NULL)),
  CHECK (claim_kind NOT IN ('event_date', 'deadline') OR state NOT IN ('confirmed', 'estimated') OR starts_on IS NOT NULL),
  CHECK (claim_kind != 'event_date' OR state IN ('confirmed', 'estimated', 'unclear', 'conflicting', 'not_announced')),
  CHECK (claim_kind != 'deadline' OR state IN ('confirmed', 'estimated', 'unclear', 'conflicting', 'not_announced', 'rolling')),
  CHECK (claim_kind != 'eligibility' OR state IN ('stated', 'not_stated', 'unclear', 'conflicting')),
  CHECK (claim_kind != 'fee' OR state IN ('confirmed', 'unclear', 'conflicting', 'not_found', 'not_applicable')),
  CHECK (claim_kind != 'funding' OR state IN ('confirmed', 'unclear', 'conflicting', 'not_found', 'not_applicable')),
  CHECK (amount IS NULL OR (claim_kind IN ('fee', 'funding') AND state = 'confirmed'))
);

CREATE TABLE IF NOT EXISTS evidence_observations (
  evidence_id TEXT PRIMARY KEY,
  opportunity_id TEXT NOT NULL REFERENCES opportunities(opportunity_id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(source_id) ON DELETE RESTRICT,
  field_path TEXT NOT NULL CHECK (field_path IN ('title', 'organizer', 'eventDate', 'deadline', 'eligibility', 'fee', 'funding', 'format', 'location', 'other')),
  page_url TEXT NOT NULL CHECK (page_url LIKE 'https://%'),
  excerpt TEXT NOT NULL CHECK (length(trim(excerpt)) BETWEEN 1 AND 2000),
  observed_at TEXT NOT NULL,
  extraction_method TEXT NOT NULL CHECK (extraction_method IN ('editor', 'structured', 'heuristic', 'ai')),
  confidence REAL NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  review_state TEXT NOT NULL CHECK (review_state IN ('unreviewed', 'accepted', 'rejected')),
  UNIQUE (evidence_id, opportunity_id)
);

CREATE TABLE IF NOT EXISTS claim_evidence (
  claim_id TEXT NOT NULL,
  opportunity_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  PRIMARY KEY (claim_id, evidence_id),
  FOREIGN KEY (claim_id, opportunity_id) REFERENCES opportunity_claims(claim_id, opportunity_id) ON DELETE CASCADE,
  FOREIGN KEY (evidence_id, opportunity_id) REFERENCES evidence_observations(evidence_id, opportunity_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS claim_variants (
  variant_id TEXT PRIMARY KEY,
  claim_id TEXT NOT NULL,
  opportunity_id TEXT NOT NULL,
  display_label TEXT NOT NULL CHECK (length(trim(display_label)) BETWEEN 1 AND 160),
  value_text TEXT,
  UNIQUE (variant_id, opportunity_id),
  FOREIGN KEY (claim_id, opportunity_id) REFERENCES opportunity_claims(claim_id, opportunity_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS variant_evidence (
  variant_id TEXT NOT NULL,
  opportunity_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  PRIMARY KEY (variant_id, evidence_id),
  FOREIGN KEY (variant_id, opportunity_id) REFERENCES claim_variants(variant_id, opportunity_id) ON DELETE CASCADE,
  FOREIGN KEY (evidence_id, opportunity_id) REFERENCES evidence_observations(evidence_id, opportunity_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS specialties (
  specialty_id TEXT PRIMARY KEY,
  label TEXT NOT NULL UNIQUE CHECK (length(trim(label)) BETWEEN 2 AND 100),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);

CREATE TABLE IF NOT EXISTS opportunity_specialties (
  opportunity_id TEXT NOT NULL REFERENCES opportunities(opportunity_id) ON DELETE CASCADE,
  specialty_id TEXT NOT NULL REFERENCES specialties(specialty_id) ON DELETE RESTRICT,
  PRIMARY KEY (opportunity_id, specialty_id)
);

CREATE TABLE IF NOT EXISTS opportunity_formats (
  opportunity_id TEXT NOT NULL REFERENCES opportunities(opportunity_id) ON DELETE CASCADE,
  format_id TEXT NOT NULL CHECK (format_id IN ('paper', 'poster', 'panel', 'article', 'review', 'fellowship_application', 'grant_application', 'workshop', 'short_talk', 'training', 'other')),
  PRIMARY KEY (opportunity_id, format_id)
);

CREATE TABLE IF NOT EXISTS opportunity_topics (
  opportunity_id TEXT NOT NULL REFERENCES opportunities(opportunity_id) ON DELETE CASCADE,
  topic TEXT NOT NULL CHECK (length(trim(topic)) BETWEEN 2 AND 70),
  PRIMARY KEY (opportunity_id, topic)
);

CREATE TABLE IF NOT EXISTS source_opportunities (
  source_id TEXT NOT NULL REFERENCES sources(source_id) ON DELETE RESTRICT,
  opportunity_id TEXT NOT NULL REFERENCES opportunities(opportunity_id) ON DELETE CASCADE,
  PRIMARY KEY (source_id, opportunity_id)
);

CREATE TABLE IF NOT EXISTS staff_access (
  staff_principal_id TEXT PRIMARY KEY,
  identity_provider TEXT NOT NULL CHECK (length(trim(identity_provider)) BETWEEN 2 AND 100),
  provider_subject TEXT NOT NULL CHECK (length(trim(provider_subject)) BETWEEN 1 AND 255),
  role TEXT NOT NULL CHECK (role IN ('editor', 'administrator')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (identity_provider, provider_subject)
);

CREATE TABLE IF NOT EXISTS administrative_audit (
  event_id TEXT PRIMARY KEY,
  actor_staff_principal_id TEXT,
  action TEXT NOT NULL CHECK (length(trim(action)) BETWEEN 2 AND 100),
  target_type TEXT NOT NULL CHECK (length(trim(target_type)) BETWEEN 2 AND 80),
  target_id TEXT,
  details_json TEXT CHECK (details_json IS NULL OR json_valid(details_json)),
  occurred_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_opportunities_public_type_date
  ON opportunities(editorial_state, open_state, opportunity_type, published_at);
CREATE INDEX IF NOT EXISTS idx_claims_deadline
  ON opportunity_claims(claim_kind, starts_on, state);
CREATE INDEX IF NOT EXISTS idx_claims_funding
  ON opportunity_claims(claim_kind, state);
CREATE INDEX IF NOT EXISTS idx_evidence_opportunity_observed
  ON evidence_observations(opportunity_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_sources_trust_enabled
  ON sources(trust_state, enabled);
CREATE INDEX IF NOT EXISTS idx_source_runs_state_time
  ON source_fetch_runs(state, started_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_running_source_run
  ON source_fetch_runs(source_id) WHERE state = 'running';
CREATE INDEX IF NOT EXISTS idx_source_candidates_review_time
  ON source_candidates(review_state, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_occurred_at
  ON administrative_audit(occurred_at DESC);
