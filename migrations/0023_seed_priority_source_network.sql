-- Seed the first reviewed source network from the project discovery plan.
-- Source trust and collection permission are separate: every source below is
-- trusted for editorial triage, while automated collection stays disabled until
-- a bounded collection policy and robots review are explicitly configured.

INSERT OR IGNORE INTO sources (
  source_id, name, homepage_url, source_category, trust_state, added_by,
  enabled, created_at, trust_rating
)
VALUES
  ('icom', 'International Council of Museums (ICOM)', 'https://icom.museum/en/',
    'professional_association', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5),
  ('cipeg', 'ICOM International Committee for Egyptology (CIPEG)', 'https://cipeg.mini.icom.museum/',
    'professional_association', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5),
  ('aic', 'American Institute for Conservation (AIC)', 'https://www.culturalheritage.org/events/annual-meeting',
    'professional_association', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5),
  ('iic', 'International Institute for Conservation (IIC)', 'https://www.iiconservation.org/',
    'professional_association', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5),
  ('cre', 'Current Research in Egyptology (CRE)', 'https://cregyptology.org.uk/',
    'professional_association', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5),
  ('e-rihs', 'European Research Infrastructure for Heritage Science (E-RIHS)', 'https://www.e-rihs.eu/',
    'museum_university_research', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 5),
  ('eef-news', 'Egyptologists’ Electronic Forum (EEF NEWS)', 'https://www.egyptologyforum.org/EEFNEWS.html',
    'aggregator_newsletter', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 4),
  ('heritage-research-hub', 'Heritage Research Hub', 'https://www.heritageresearch-hub.eu/',
    'aggregator_newsletter', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 4),
  ('aha-calls', 'American Historical Association · Calls for Opportunities', 'https://www.historians.org/community-careers/calls-for-opportunities/',
    'aggregator_newsletter', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 4);

-- Preserve the different research audiences of the seeded sources.
WITH seed(source_id, specialty_id) AS (VALUES
      ('icom', 'museum'), ('icom', 'collections'), ('icom', 'conservation'),
      ('cipeg', 'archaeology'), ('cipeg', 'collections'), ('cipeg', 'museum'), ('cipeg', 'history'),
      ('aic', 'conservation'), ('aic', 'collections'),
      ('iic', 'conservation'), ('iic', 'collections'),
      ('cre', 'archaeology'), ('cre', 'history'), ('cre', 'publishing'),
      ('e-rihs', 'conservation'), ('e-rihs', 'digital'), ('e-rihs', 'archaeology'),
      ('eef-news', 'archaeology'), ('eef-news', 'history'), ('eef-news', 'publishing'),
      ('heritage-research-hub', 'conservation'), ('heritage-research-hub', 'archaeology'), ('heritage-research-hub', 'museum'),
      ('aha-calls', 'history'), ('aha-calls', 'publishing')
    )
INSERT OR IGNORE INTO source_specialties (source_id, specialty_id)
SELECT seed.source_id, specialty.specialty_id
FROM seed
JOIN specialties AS specialty ON specialty.specialty_id = seed.specialty_id
WHERE EXISTS (SELECT 1 FROM sources WHERE source_id = seed.source_id);

-- Apply ICOM fields by canonical homepage too, in case an earlier manual entry
-- used a different source ID and therefore won the unique-homepage constraint.
INSERT OR IGNORE INTO source_specialties (source_id, specialty_id)
SELECT s.source_id, specialty.specialty_id
FROM sources AS s JOIN specialties AS specialty ON specialty.specialty_id IN ('museum', 'collections', 'conservation')
WHERE lower(s.homepage_url) = 'https://icom.museum/en/';

-- Repair the ICOM feed bootstrap from migrations 0020-0021 for databases where
-- the original source row did not exist when those migrations were applied.
INSERT OR IGNORE INTO source_collection_policies (
  source_id, collection_url, fetch_kind, cadence_minutes, timeout_ms,
  max_response_bytes, max_redirects, enabled, robots_reviewed_at, policy_reviewed_at
)
SELECT source_id, 'https://icom.museum/en/feed/', 'rss', 1440, 10000,
  524288, 0, 1, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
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

UPDATE sources SET enabled = 1
WHERE lower(homepage_url) = 'https://icom.museum/en/' AND trust_state = 'trusted'
  AND EXISTS (
    SELECT 1 FROM source_collection_policies
    WHERE source_id = sources.source_id AND enabled = 1
  );
