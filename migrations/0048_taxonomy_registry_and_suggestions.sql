-- Approved taxonomy extensions and suggestions remain separate. Built-in values
-- continue to come from the versioned source taxonomy; this table stores only
-- administrator-approved additions and aliases.
CREATE TABLE IF NOT EXISTS taxonomy_registry_entries (
  entry_id TEXT PRIMARY KEY CHECK (length(entry_id) BETWEEN 2 AND 100),
  kind TEXT NOT NULL CHECK (kind IN ('field', 'interest', 'opportunity_type', 'participation_format')),
  label TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 2 AND 100),
  normalized_label TEXT NOT NULL CHECK (length(normalized_label) BETWEEN 2 AND 100),
  parent_field_id TEXT,
  icon TEXT NOT NULL DEFAULT '✳' CHECK (length(icon) BETWEEN 1 AND 8),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 1000,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((kind = 'interest' AND parent_field_id IS NOT NULL) OR (kind != 'interest' AND parent_field_id IS NULL)),
  UNIQUE (kind, parent_field_id, normalized_label)
);

CREATE TABLE IF NOT EXISTS taxonomy_aliases (
  alias_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('field', 'interest', 'opportunity_type', 'participation_format')),
  alias_label TEXT NOT NULL CHECK (length(trim(alias_label)) BETWEEN 2 AND 100),
  normalized_label TEXT NOT NULL CHECK (length(normalized_label) BETWEEN 2 AND 100),
  parent_field_id TEXT,
  target_id TEXT NOT NULL CHECK (length(target_id) BETWEEN 2 AND 100),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  CHECK ((kind = 'interest' AND parent_field_id IS NOT NULL) OR (kind != 'interest' AND parent_field_id IS NULL)),
  UNIQUE (kind, parent_field_id, normalized_label)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_taxonomy_registry_identity
  ON taxonomy_registry_entries(kind, IFNULL(parent_field_id, ''), normalized_label);
CREATE UNIQUE INDEX IF NOT EXISTS idx_taxonomy_alias_identity
  ON taxonomy_aliases(kind, IFNULL(parent_field_id, ''), normalized_label);

CREATE TABLE IF NOT EXISTS taxonomy_proposals (
  proposal_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('field', 'interest', 'opportunity_type', 'participation_format')),
  proposed_label TEXT NOT NULL CHECK (length(trim(proposed_label)) BETWEEN 2 AND 100),
  normalized_label TEXT NOT NULL CHECK (length(normalized_label) BETWEEN 2 AND 100),
  parent_field_id TEXT,
  rationale TEXT NOT NULL CHECK (length(trim(rationale)) BETWEEN 1 AND 1000),
  evidence_quote TEXT CHECK (evidence_quote IS NULL OR length(trim(evidence_quote)) <= 2000),
  evidence_url TEXT CHECK (evidence_url IS NULL OR evidence_url LIKE 'https://%'),
  opportunity_id TEXT REFERENCES opportunities(opportunity_id) ON DELETE SET NULL,
  opportunity_title TEXT CHECK (opportunity_title IS NULL OR length(trim(opportunity_title)) <= 240),
  source_workflow TEXT NOT NULL CHECK (length(source_workflow) BETWEEN 2 AND 80),
  taxonomy_version INTEGER NOT NULL DEFAULT 1,
  occurrences INTEGER NOT NULL DEFAULT 1 CHECK (occurrences BETWEEN 1 AND 1000000),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'added', 'mapped', 'aliased', 'dismissed')),
  resolution_entry_id TEXT,
  resolved_by TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  resolved_at TEXT,
  CHECK ((kind = 'interest' AND (parent_field_id IS NOT NULL OR status = 'pending')) OR (kind != 'interest' AND parent_field_id IS NULL)),
  CHECK ((status = 'pending' AND resolved_by IS NULL AND resolved_at IS NULL) OR (status != 'pending' AND resolved_by IS NOT NULL AND resolved_at IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_taxonomy_proposals_pending_identity
  ON taxonomy_proposals(kind, IFNULL(parent_field_id, ''), normalized_label) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_taxonomy_proposals_status_seen
  ON taxonomy_proposals(status, last_seen_at DESC, proposal_id);
CREATE INDEX IF NOT EXISTS idx_taxonomy_registry_active_sort
  ON taxonomy_registry_entries(kind, active, sort_order, label);

CREATE TABLE IF NOT EXISTS taxonomy_registry_version (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TEXT NOT NULL
);
INSERT OR IGNORE INTO taxonomy_registry_version(singleton_id, version, updated_at)
VALUES (1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- New opportunity types use the compatibility value 'other' in the legacy
-- constrained column and store their active extension in this nullable column.
ALTER TABLE opportunities ADD COLUMN opportunity_type_custom TEXT;

-- Formats are consumed through the taxonomy registry and validated at the
-- application boundary. Remove the legacy hard-coded SQL enum check so approved
-- formats can be used without rebuilding any dependent catalogue tables.
CREATE TABLE opportunity_formats_next (
  opportunity_id TEXT NOT NULL REFERENCES opportunities(opportunity_id) ON DELETE CASCADE,
  format_id TEXT NOT NULL CHECK (length(trim(format_id)) BETWEEN 2 AND 100),
  PRIMARY KEY (opportunity_id, format_id)
);
INSERT INTO opportunity_formats_next(opportunity_id, format_id)
SELECT opportunity_id, format_id FROM opportunity_formats;
DROP TABLE opportunity_formats;
ALTER TABLE opportunity_formats_next RENAME TO opportunity_formats;

-- Registered interests share the same 100-character label limit as taxonomy
-- entries. Widen the legacy topic constraint so approving a valid extension
-- cannot later make an otherwise valid draft fail to save.
CREATE TABLE opportunity_topics_next (
  opportunity_id TEXT NOT NULL REFERENCES opportunities(opportunity_id) ON DELETE CASCADE,
  topic TEXT NOT NULL CHECK (length(trim(topic)) BETWEEN 2 AND 100),
  PRIMARY KEY (opportunity_id, topic)
);
INSERT INTO opportunity_topics_next(opportunity_id, topic)
SELECT opportunity_id, topic FROM opportunity_topics;
DROP TABLE opportunity_topics;
ALTER TABLE opportunity_topics_next RENAME TO opportunity_topics;
