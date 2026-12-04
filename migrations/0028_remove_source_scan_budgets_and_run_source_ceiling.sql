DROP TRIGGER IF EXISTS trg_source_scan_budget_gate;
DROP TRIGGER IF EXISTS trg_source_scan_reservation_added;
DROP TRIGGER IF EXISTS trg_source_scan_reservation_settled;
DROP TRIGGER IF EXISTS trg_source_scan_reservation_released;
DROP TABLE IF EXISTS source_scan_budget_reservations;
DROP TABLE IF EXISTS source_scan_budget_windows;

-- Manual discovery runs have no source-count ceiling. Rebuild the parent and
-- child together so the existing source progress and foreign-key relationship survive.
CREATE TABLE manual_discovery_runs_new (
  run_id TEXT PRIMARY KEY,
  requested_by TEXT NOT NULL REFERENCES staff_access(staff_principal_id) ON DELETE RESTRICT,
  state TEXT NOT NULL CHECK (state IN ('queued', 'collecting', 'extracting', 'completed', 'partial', 'failed')),
  sources_total INTEGER NOT NULL DEFAULT 0 CHECK (sources_total >= 0),
  ai_batches INTEGER NOT NULL DEFAULT 0 CHECK (ai_batches >= 0),
  ai_candidates INTEGER NOT NULL DEFAULT 0 CHECK (ai_candidates >= 0),
  ai_auto_published INTEGER NOT NULL DEFAULT 0 CHECK (ai_auto_published >= 0),
  ai_staff_review INTEGER NOT NULL DEFAULT 0 CHECK (ai_staff_review >= 0),
  ai_suppressed INTEGER NOT NULL DEFAULT 0 CHECK (ai_suppressed >= 0),
  last_error TEXT CHECK (last_error IS NULL OR length(last_error) <= 120),
  lease_token TEXT,
  lease_until TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  CHECK ((state IN ('completed', 'partial', 'failed') AND finished_at IS NOT NULL) OR
    (state IN ('queued', 'collecting', 'extracting') AND finished_at IS NULL)),
  CHECK ((lease_token IS NULL AND lease_until IS NULL) OR (lease_token IS NOT NULL AND lease_until IS NOT NULL))
);

INSERT INTO manual_discovery_runs_new
  (run_id, requested_by, state, sources_total, ai_batches, ai_candidates, ai_auto_published,
   ai_staff_review, ai_suppressed, last_error, lease_token, lease_until, created_at,
   started_at, updated_at, finished_at)
SELECT run_id, requested_by, state, sources_total, ai_batches, ai_candidates, ai_auto_published,
   ai_staff_review, ai_suppressed, last_error, lease_token, lease_until, created_at,
   started_at, updated_at, finished_at
FROM manual_discovery_runs;

CREATE TABLE manual_discovery_run_sources_new (
  run_id TEXT NOT NULL REFERENCES manual_discovery_runs_new(run_id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(source_id) ON DELETE RESTRICT,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'succeeded', 'blocked', 'failed', 'budget_skipped', 'not_run')),
  fetch_run_id TEXT,
  candidates_added INTEGER NOT NULL DEFAULT 0 CHECK (candidates_added BETWEEN 0 AND 50),
  items_skipped INTEGER NOT NULL DEFAULT 0 CHECK (items_skipped BETWEEN 0 AND 500),
  failure_code TEXT CHECK (failure_code IS NULL OR length(failure_code) <= 80),
  started_at TEXT,
  finished_at TEXT,
  PRIMARY KEY (run_id, source_id),
  CHECK (
    (state = 'queued' AND started_at IS NULL AND finished_at IS NULL) OR
    (state = 'running' AND started_at IS NOT NULL AND finished_at IS NULL) OR
    (state NOT IN ('queued', 'running') AND finished_at IS NOT NULL)
  )
);

INSERT INTO manual_discovery_run_sources_new
  (run_id, source_id, state, fetch_run_id, candidates_added, items_skipped, failure_code, started_at, finished_at)
SELECT run_id, source_id, state, fetch_run_id, candidates_added, items_skipped, failure_code, started_at, finished_at
FROM manual_discovery_run_sources;

DROP TABLE manual_discovery_run_sources;
DROP TABLE manual_discovery_runs;
ALTER TABLE manual_discovery_runs_new RENAME TO manual_discovery_runs;
ALTER TABLE manual_discovery_run_sources_new RENAME TO manual_discovery_run_sources;

CREATE UNIQUE INDEX idx_manual_discovery_one_active
  ON manual_discovery_runs((1))
  WHERE state IN ('queued', 'collecting', 'extracting');
CREATE INDEX idx_manual_discovery_latest
  ON manual_discovery_runs(created_at DESC);
CREATE INDEX idx_manual_discovery_run_source_queue
  ON manual_discovery_run_sources(run_id, state, source_id);
