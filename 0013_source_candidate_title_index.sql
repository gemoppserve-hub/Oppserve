-- Supports bounded exact-title duplicate hints across pending source candidates.
CREATE INDEX IF NOT EXISTS idx_source_candidates_pending_title
  ON source_candidates(lower(trim(title)), observed_at DESC, candidate_id DESC)
  WHERE review_state = 'needs_review';
