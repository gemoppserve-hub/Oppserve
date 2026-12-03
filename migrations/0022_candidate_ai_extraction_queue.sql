-- Durable, bounded AI review queue. Only short structured suggestions are retained;
-- fetched page text remains transient in the Worker.
CREATE TABLE IF NOT EXISTS source_candidate_ai_jobs (
  candidate_id TEXT PRIMARY KEY REFERENCES source_candidates(candidate_id) ON DELETE CASCADE,
  state TEXT NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'processing', 'ready_for_review', 'failed')),
  provider_id TEXT,
  model_id TEXT,
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  usage_units INTEGER CHECK (usage_units IS NULL OR usage_units >= 0),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at TEXT NOT NULL,
  lease_token TEXT,
  lease_expires_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    (state = 'processing' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL) OR
    (state != 'processing' AND lease_token IS NULL AND lease_expires_at IS NULL)
  ),
  CHECK (state != 'ready_for_review' OR (result_json IS NOT NULL AND provider_id IS NOT NULL AND model_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_source_candidate_ai_jobs_queue
  ON source_candidate_ai_jobs(state, next_attempt_at, created_at);
