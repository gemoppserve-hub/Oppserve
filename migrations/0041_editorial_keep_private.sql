ALTER TABLE opportunities ADD COLUMN keep_private INTEGER NOT NULL DEFAULT 0 CHECK (keep_private IN (0, 1));
