-- Source classification describes coverage; it does not imply trust or fetch permission.
ALTER TABLE sources ADD COLUMN source_category TEXT NOT NULL DEFAULT 'other'
  CHECK (source_category IN (
    'aggregator_newsletter', 'professional_association', 'journal_publisher',
    'funding_organization', 'museum_university_research', 'research_metadata_service',
    'public_institution', 'other'
  ));

-- Seed the controlled broad fields so source profiles can use the same taxonomy as opportunities.
INSERT OR IGNORE INTO specialties (specialty_id, label, active) VALUES
  ('archaeology', 'Archaeology & Egyptology', 1),
  ('conservation', 'Conservation & heritage science', 1),
  ('collections', 'Collections & curatorial practice', 1),
  ('museum', 'Museum studies & cultural heritage', 1),
  ('history', 'History, anthropology & material culture', 1),
  ('architecture', 'Architecture & built heritage', 1),
  ('digital', 'Digital heritage & documentation', 1),
  ('learning', 'Education & public engagement', 1),
  ('publishing', 'Research, archives & publishing', 1);

CREATE TABLE IF NOT EXISTS source_specialties (
  source_id TEXT NOT NULL REFERENCES sources(source_id) ON DELETE CASCADE,
  specialty_id TEXT NOT NULL REFERENCES specialties(specialty_id) ON DELETE RESTRICT,
  PRIMARY KEY (source_id, specialty_id)
);

CREATE INDEX IF NOT EXISTS idx_source_specialties_specialty
  ON source_specialties(specialty_id, source_id);
