-- Durable administrator-triggered discovery runs. The minute Cron Trigger advances
-- one source or one Gemini batch per invocation, even if the admin closes the page.
CREATE TABLE IF NOT EXISTS manual_discovery_runs (
  run_id TEXT PRIMARY KEY,
  requested_by TEXT NOT NULL REFERENCES staff_access(staff_principal_id) ON DELETE RESTRICT,
  state TEXT NOT NULL CHECK (state IN ('queued', 'collecting', 'extracting', 'completed', 'partial', 'failed')),
  sources_total INTEGER NOT NULL DEFAULT 0 CHECK (sources_total BETWEEN 0 AND 100),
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

CREATE UNIQUE INDEX IF NOT EXISTS idx_manual_discovery_one_active
  ON manual_discovery_runs((1))
  WHERE state IN ('queued', 'collecting', 'extracting');

CREATE INDEX IF NOT EXISTS idx_manual_discovery_latest
  ON manual_discovery_runs(created_at DESC);

CREATE TABLE IF NOT EXISTS manual_discovery_run_sources (
  run_id TEXT NOT NULL REFERENCES manual_discovery_runs(run_id) ON DELETE CASCADE,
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

CREATE INDEX IF NOT EXISTS idx_manual_discovery_run_source_queue
  ON manual_discovery_run_sources(run_id, state, source_id);
