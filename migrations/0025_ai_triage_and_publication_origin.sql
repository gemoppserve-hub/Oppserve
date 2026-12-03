-- Persist the triage recommendation separately from extraction and identify AI-created listings.
CREATE TABLE IF NOT EXISTS source_candidate_ai_triage (
  candidate_id TEXT PRIMARY KEY REFERENCES source_candidate_ai_jobs(candidate_id) ON DELETE CASCADE,
  outcome TEXT NOT NULL CHECK (outcome IN ('auto_published', 'staff_review', 'suppressed')),
  decision_json TEXT NOT NULL CHECK (json_valid(decision_json)),
  opportunity_id TEXT REFERENCES opportunities(opportunity_id),
  model_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    (outcome = 'auto_published' AND opportunity_id IS NOT NULL) OR
    (outcome != 'auto_published' AND opportunity_id IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_source_candidate_ai_triage_outcome_updated
  ON source_candidate_ai_triage(outcome, updated_at DESC);

ALTER TABLE opportunities ADD COLUMN publication_origin TEXT NOT NULL DEFAULT 'staff'
  CHECK (publication_origin IN ('staff', 'ai'));
