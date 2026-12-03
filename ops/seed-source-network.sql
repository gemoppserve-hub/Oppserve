-- Initial Oppserve source network. Run once against the production D1 database
-- from Cloudflare's D1 Console. This records trusted sources from the approved
-- plan, but only enables scheduled collection for reviewed feeds supported by
-- the current RSS collector and permitted by each site's robots policy.
-- The script is idempotent and stores no user or preference data.

PRAGMA foreign_keys = ON;

INSERT OR IGNORE INTO sources (
  source_id, name, homepage_url, trust_state, added_by, enabled, created_at,
  source_category, source_profile_version
) VALUES
  ('eef-news', 'EEF NEWS', 'https://egyptologyforum.org/EEFNEWS.html', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'aggregator_newsletter', 1),
  ('heritage-research-hub', 'Heritage Research Hub', 'https://www.heritageresearch-hub.eu/', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'aggregator_newsletter', 1),
  ('e-rihs', 'E-RIHS', 'https://www.e-rihs.eu/', 'trusted', 'editor', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'museum_university_research', 1),
  ('icom', 'ICOM', 'https://icom.museum/en/', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'professional_association', 1),
  ('cipeg', 'CIPEG', 'https://cipeg.fr/cipeg/', 'trusted', 'editor', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'professional_association', 1),
  ('aic', 'American Institute for Conservation (AIC)', 'https://www.culturalheritage.org/', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'professional_association', 1),
  ('iic', 'International Institute for Conservation (IIC)', 'https://www.iiconservation.org/', 'trusted', 'editor', 0, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'professional_association', 1);

INSERT OR IGNORE INTO source_specialties (source_id, specialty_id)
VALUES
  ('eef-news', 'archaeology'), ('eef-news', 'history'), ('eef-news', 'publishing'),
  ('heritage-research-hub', 'conservation'), ('heritage-research-hub', 'museum'),
  ('heritage-research-hub', 'architecture'), ('heritage-research-hub', 'digital'), ('heritage-research-hub', 'publishing'),
  ('e-rihs', 'conservation'), ('e-rihs', 'collections'), ('e-rihs', 'digital'), ('e-rihs', 'publishing'),
  ('icom', 'collections'), ('icom', 'museum'), ('icom', 'learning'), ('icom', 'publishing'),
  ('cipeg', 'archaeology'), ('cipeg', 'collections'), ('cipeg', 'history'), ('cipeg', 'museum'), ('cipeg', 'publishing'),
  ('aic', 'conservation'), ('aic', 'collections'), ('aic', 'publishing'),
  ('iic', 'conservation'), ('iic', 'collections'), ('iic', 'architecture'), ('iic', 'publishing');

-- E-RIHS and CIPEG expose public RSS feeds. Both were checked against their
-- current robots.txt behavior; the fetch path is restricted to /feed/ only.
INSERT OR IGNORE INTO source_collection_policies (
  source_id, collection_url, fetch_kind, cadence_minutes, timeout_ms,
  max_response_bytes, max_redirects, enabled, robots_reviewed_at, policy_reviewed_at
) VALUES
  ('e-rihs', 'https://www.e-rihs.eu/feed/', 'rss', 1440, 15000, 250000, 0, 1,
   strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('cipeg', 'https://cipeg.fr/feed/', 'rss', 1440, 15000, 250000, 0, 1,
   strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'));

INSERT OR IGNORE INTO source_allowed_hosts (source_id, hostname)
VALUES ('e-rihs', 'www.e-rihs.eu'), ('cipeg', 'cipeg.fr');

INSERT OR IGNORE INTO source_allowed_paths (source_id, path_prefix)
VALUES ('e-rihs', '/feed/'), ('cipeg', '/feed/');

INSERT OR IGNORE INTO source_robots_allowed_paths (source_id, path_prefix)
VALUES ('e-rihs', '/'), ('cipeg', '/');

INSERT OR IGNORE INTO administrative_audit (
  event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at
)
SELECT 'oppserve-source-network-seed-' || s.source_id,
  (SELECT staff_principal_id FROM staff_access WHERE active = 1 AND role = 'administrator' ORDER BY created_at LIMIT 1),
  'source_registry_seeded', 'source', s.source_id,
  json_object('trust_state', s.trust_state, 'collection_configured', CASE WHEN p.source_id IS NULL THEN json('false') ELSE json('true') END),
  strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM sources s LEFT JOIN source_collection_policies p ON p.source_id = s.source_id
WHERE s.source_id IN ('eef-news','heritage-research-hub','e-rihs','icom','cipeg','aic','iic');

INSERT OR IGNORE INTO administrative_audit (
  event_id, actor_staff_principal_id, action, target_type, target_id, details_json, occurred_at
)
SELECT 'oppserve-source-policy-seed-' || p.source_id,
  (SELECT staff_principal_id FROM staff_access WHERE active = 1 AND role = 'administrator' ORDER BY created_at LIMIT 1),
  'source_collection_policy_changed', 'source', p.source_id,
  json_object('enabled', p.enabled, 'fetch_kind', p.fetch_kind, 'cadence_minutes', p.cadence_minutes),
  strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM source_collection_policies p WHERE p.source_id IN ('e-rihs','cipeg');
