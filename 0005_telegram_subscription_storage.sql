-- Private opt-in Telegram routing data. No raw chat ID is stored.
-- Do not create subscriptions until retention/deletion rules and secrets are configured.

CREATE TABLE IF NOT EXISTS telegram_subscriptions (
  subscription_id TEXT PRIMARY KEY CHECK (length(subscription_id) = 36),
  chat_id_ciphertext TEXT NOT NULL CHECK (length(chat_id_ciphertext) BETWEEN 20 AND 512),
  chat_id_iv TEXT NOT NULL CHECK (length(chat_id_iv) = 16),
  encryption_key_version TEXT NOT NULL CHECK (
    length(encryption_key_version) BETWEEN 2 AND 4
    AND encryption_key_version GLOB 'v[1-9]*'
    AND encryption_key_version NOT GLOB '*[^v0-9]*'
  ),
  lookup_key_version TEXT NOT NULL CHECK (
    length(lookup_key_version) BETWEEN 2 AND 4
    AND lookup_key_version GLOB 'v[1-9]*'
    AND lookup_key_version NOT GLOB '*[^v0-9]*'
  ),
  chat_id_lookup_digest TEXT NOT NULL UNIQUE CHECK (
    length(chat_id_lookup_digest) = 64 AND chat_id_lookup_digest NOT GLOB '*[^0-9a-f]*'
  ),
  alert_categories_json TEXT NOT NULL CHECK (
    json_valid(alert_categories_json)
    AND json_type(alert_categories_json) = 'array'
    AND json_array_length(alert_categories_json) BETWEEN 1 AND 20
  ),
  consented_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telegram_subscriptions_updated
  ON telegram_subscriptions(updated_at DESC, subscription_id);
