-- Authority is assessed per citation, independent of the source's trust state or category.
ALTER TABLE evidence_observations ADD COLUMN authority_role TEXT NOT NULL DEFAULT 'unknown'
  CHECK (authority_role IN ('primary', 'discovery', 'unknown'));
