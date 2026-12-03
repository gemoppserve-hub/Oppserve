-- Add the user's named ICE XIV opportunity and its governing association to
-- the trusted review network. Collection remains disabled pending policy review.
INSERT OR IGNORE INTO sources (
  source_id, name, homepage_url, source_category, trust_state, added_by,
  enabled, created_at, trust_rating
)
VALUES
  ('iae', 'International Association of Egyptologists (IAE)', 'https://www.iae-egyptology.org/',
    'professional_association', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5),
  ('ice-xiv', '14th International Congress of Egyptologists (ICE XIV)', 'https://ice14.sciencesconf.org/',
    'professional_association', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5);

WITH seed(source_id, specialty_id) AS (VALUES
      ('iae', 'archaeology'), ('iae', 'history'), ('iae', 'collections'), ('iae', 'publishing'),
      ('ice-xiv', 'archaeology'), ('ice-xiv', 'history'), ('ice-xiv', 'collections'), ('ice-xiv', 'publishing')
    )
INSERT OR IGNORE INTO source_specialties (source_id, specialty_id)
SELECT seed.source_id, specialty.specialty_id
FROM seed
JOIN specialties AS specialty ON specialty.specialty_id = seed.specialty_id
WHERE EXISTS (SELECT 1 FROM sources WHERE source_id = seed.source_id);

-- Prefill the official event site's published RSS endpoint, but require an
-- administrator to inspect robots.txt, paths, terms, and collection cadence.
INSERT OR IGNORE INTO source_collection_policies (
  source_id, collection_url, fetch_kind, cadence_minutes, timeout_ms,
  max_response_bytes, max_redirects, enabled, robots_reviewed_at, policy_reviewed_at
)
SELECT source_id, 'https://ice14.sciencesconf.org/feeds/rss', 'rss', 720, 10000,
  524288, 2, 0, NULL, NULL
FROM sources
WHERE source_id = 'ice-xiv' AND trust_state = 'trusted';

INSERT OR IGNORE INTO source_allowed_hosts (source_id, hostname)
SELECT source_id, 'ice14.sciencesconf.org'
FROM source_collection_policies WHERE source_id = 'ice-xiv';

INSERT OR IGNORE INTO source_allowed_paths (source_id, path_prefix)
SELECT source_id, '/feeds/rss'
FROM source_collection_policies WHERE source_id = 'ice-xiv';
