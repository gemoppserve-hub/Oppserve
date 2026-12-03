-- Keep staff review/archive lists ordered efficiently as the catalogue grows.
CREATE INDEX IF NOT EXISTS idx_opportunities_editorial_recent
  ON opportunities(editorial_state, updated_at DESC, opportunity_id ASC);

-- The staff list uses the same verified-public predicate as the catalogue API.
CREATE INDEX IF NOT EXISTS idx_opportunities_published_recent
  ON opportunities(published_at DESC, opportunity_id ASC)
  WHERE editorial_state = 'published' AND record_mode = 'verified';
