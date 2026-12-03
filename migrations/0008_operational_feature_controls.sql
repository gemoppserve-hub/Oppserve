-- Runtime pause switches are deliberately fail-closed until an administrator
-- explicitly enables a feature and the deployment-level gate is also open.
CREATE TABLE IF NOT EXISTS operational_feature_controls (
  feature_key TEXT PRIMARY KEY CHECK (feature_key IN ('source_collection', 'telegram_linking', 'telegram_delivery', 'ai_extraction')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_by TEXT NOT NULL REFERENCES staff_access(staff_principal_id) ON DELETE RESTRICT,
  updated_at TEXT NOT NULL
);
