CREATE INDEX IF NOT EXISTS idx_source_candidates_promoted_opportunity
  ON source_candidates(promoted_opportunity_id)
  WHERE promoted_opportunity_id IS NOT NULL;
