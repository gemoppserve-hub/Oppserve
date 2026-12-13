-- Monitored-source triage prepares high-confidence records as drafts. The same
-- weekly publication gate used by prompt discovery decides when they go public.
ALTER TABLE manual_discovery_runs ADD COLUMN ai_draft_created INTEGER NOT NULL DEFAULT 0 CHECK (ai_draft_created >= 0);

DROP INDEX IF EXISTS idx_source_candidate_ai_triage_outcome_updated;
ALTER TABLE source_candidate_ai_triage RENAME TO source_candidate_ai_triage_0045_old;
CREATE TABLE source_candidate_ai_triage (
  candidate_id TEXT PRIMARY KEY REFERENCES source_candidate_ai_jobs(candidate_id) ON DELETE CASCADE,
  outcome TEXT NOT NULL CHECK (outcome IN ('auto_published', 'draft_created', 'staff_review', 'suppressed')),
  decision_json TEXT NOT NULL CHECK (json_valid(decision_json)),
  opportunity_id TEXT REFERENCES opportunities(opportunity_id),
  model_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    (outcome IN ('auto_published', 'draft_created') AND opportunity_id IS NOT NULL) OR
    (outcome IN ('staff_review', 'suppressed') AND opportunity_id IS NULL)
  )
);
INSERT INTO source_candidate_ai_triage
  (candidate_id, outcome, decision_json, opportunity_id, model_id, created_at, updated_at)
SELECT candidate_id, outcome, decision_json, opportunity_id, model_id, created_at, updated_at
FROM source_candidate_ai_triage_0045_old;
DROP TABLE source_candidate_ai_triage_0045_old;
CREATE INDEX idx_source_candidate_ai_triage_outcome_updated
  ON source_candidate_ai_triage(outcome, updated_at DESC);
