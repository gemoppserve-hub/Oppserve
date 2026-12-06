ALTER TABLE sources ADD COLUMN logo_url TEXT
  CHECK (logo_url IS NULL OR logo_url LIKE 'https://%');

ALTER TABLE sources ADD COLUMN logo_media_type TEXT
  CHECK (logo_media_type IS NULL OR logo_media_type IN ('image/png', 'image/jpeg', 'image/webp'));

ALTER TABLE sources ADD COLUMN logo_data BLOB
  CHECK (logo_data IS NULL OR length(logo_data) <= 65536);
