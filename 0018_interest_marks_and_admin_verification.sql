ALTER TABLE opportunities ADD COLUMN admin_verified INTEGER NOT NULL DEFAULT 0 CHECK (admin_verified IN (0, 1));
ALTER TABLE opportunities ADD COLUMN admin_verified_at TEXT;
ALTER TABLE opportunities ADD COLUMN admin_verified_by TEXT REFERENCES staff_access(staff_principal_id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS opportunity_interest_marks (
  opportunity_id TEXT NOT NULL REFERENCES opportunities(opportunity_id) ON DELETE CASCADE,
  browser_digest TEXT NOT NULL CHECK (length(browser_digest) = 64 AND browser_digest NOT GLOB '*[^0-9a-f]*'),
  PRIMARY KEY (opportunity_id, browser_digest)
);

CREATE INDEX IF NOT EXISTS idx_opportunity_interest_marks_opportunity
  ON opportunity_interest_marks(opportunity_id);
