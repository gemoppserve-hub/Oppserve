-- Optimistic versioning for administrator edits to descriptive source profile fields.
ALTER TABLE sources ADD COLUMN source_profile_version INTEGER NOT NULL DEFAULT 1
  CHECK (source_profile_version >= 1);
