-- Support the bounded public Explore sections without indexing reader data.
-- These partial indexes contain only published, verified catalogue rows.

CREATE INDEX IF NOT EXISTS idx_opportunities_public_recent_checked
  ON opportunities(checked_at DESC, opportunity_id)
  WHERE editorial_state = 'published'
    AND record_mode = 'verified'
    AND checked_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_opportunities_public_recent_created
  ON opportunities(created_at DESC, opportunity_id)
  WHERE editorial_state = 'published'
    AND record_mode = 'verified';
