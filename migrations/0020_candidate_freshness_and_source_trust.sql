-- Preserve the publisher's timestamp separately from the time Oppserve crawled an item.
ALTER TABLE source_candidates ADD COLUMN published_at TEXT;
ALTER TABLE sources ADD COLUMN trust_rating INTEGER NOT NULL DEFAULT 3
  CHECK (trust_rating BETWEEN 1 AND 5);

CREATE INDEX IF NOT EXISTS idx_source_candidates_published
  ON source_candidates(review_state, published_at DESC);

-- Seed an explicit editorial priority from source authority, while leaving it adjustable by administrators.
UPDATE sources SET trust_rating = 5
WHERE lower(name) LIKE '%american institute for conservation%'
   OR lower(name) LIKE '%cipeg%'
   OR lower(name) LIKE '%icom%'
   OR lower(name) LIKE '%international institute for conservation%'
   OR lower(name) LIKE '%e-rihs%';
UPDATE sources SET trust_rating = 4 WHERE lower(name) LIKE '%eef news%';

-- Add the two explicitly requested 2027 Egyptology event sources. Trust is separate
-- from collection: these records appear in the registry but remain uncollected until
-- an administrator configures a bounded feed policy.
INSERT OR IGNORE INTO sources (
  source_id, name, homepage_url, source_category, trust_state, added_by, enabled, created_at, trust_rating
)
VALUES
  ('ice-xiv-2027', 'International Congress of Egyptologists · ICE XIV 2027', 'https://ice14.sciencesconf.org/',
    'professional_association', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5),
  ('cre-bonn-2027', 'Current Research in Egyptology · CRE Bonn 2027', 'https://www.iak.uni-bonn.de/de/institut/abteilungen/aegyptologie/veranstaltungen/workshops/current-research-in-egyptology-2027',
    'museum_university_research', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5);

INSERT OR IGNORE INTO source_specialties (source_id, specialty_id)
SELECT 'ice-xiv-2027', specialty_id FROM specialties WHERE specialty_id IN ('archaeology', 'history', 'publishing');
INSERT OR IGNORE INTO source_specialties (source_id, specialty_id)
SELECT 'cre-bonn-2027', specialty_id FROM specialties WHERE specialty_id IN ('archaeology', 'history', 'publishing');

-- ICOM publishes a bounded RSS feed. Its robots.txt permits this feed path.
INSERT OR IGNORE INTO source_collection_policies (
  source_id, collection_url, fetch_kind, cadence_minutes, timeout_ms, max_response_bytes,
  max_redirects, enabled, robots_reviewed_at, policy_reviewed_at
)
SELECT source_id, 'https://icom.museum/en/feed/', 'rss', 1440, 10000, 524288,
  0, 1, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
FROM sources
WHERE lower(homepage_url) = 'https://icom.museum/en/' AND trust_state = 'trusted';

INSERT OR IGNORE INTO source_allowed_hosts (source_id, hostname)
SELECT source_id, 'icom.museum' FROM source_collection_policies
WHERE collection_url = 'https://icom.museum/en/feed/';
INSERT OR IGNORE INTO source_allowed_paths (source_id, path_prefix)
SELECT source_id, '/en/feed/' FROM source_collection_policies
WHERE collection_url = 'https://icom.museum/en/feed/';
INSERT OR IGNORE INTO source_robots_allowed_paths (source_id, path_prefix)
SELECT source_id, '/en/feed/' FROM source_collection_policies
WHERE collection_url = 'https://icom.museum/en/feed/';
