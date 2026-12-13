CREATE TABLE opportunity_rechecks (
  recheck_id TEXT PRIMARY KEY,
  opportunity_id TEXT NOT NULL REFERENCES opportunities(opportunity_id) ON DELETE CASCADE,
  field_name TEXT NOT NULL CHECK (field_name IN ('eventDate', 'deadline', 'eligibility', 'fee', 'funding', 'location', 'applicationStatus', 'other')),
  source_url TEXT NOT NULL CHECK (length(source_url) BETWEEN 1 AND 2048),
  source_quote TEXT NOT NULL CHECK (length(trim(source_quote)) BETWEEN 1 AND 2000),
  expected_on TEXT CHECK (expected_on IS NULL OR (length(expected_on) = 10 AND date(expected_on) = expected_on)),
  next_check_on TEXT CHECK (next_check_on IS NULL OR (length(next_check_on) = 10 AND date(next_check_on) = next_check_on)),
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'resolved', 'closed')),
  last_checked_on TEXT CHECK (last_checked_on IS NULL OR (length(last_checked_on) = 10 AND date(last_checked_on) = last_checked_on)),
  resolution_quote TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(opportunity_id, field_name, source_url, source_quote)
);
CREATE INDEX opportunity_rechecks_due ON opportunity_rechecks(status, next_check_on, expected_on);
