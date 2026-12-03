-- Short-lived pairing challenges. Challenge values are never logged and hold
-- only the alert categories selected before the user starts the Telegram bot.
ALTER TABLE telegram_subscriptions
  ADD COLUMN consent_policy_version TEXT NOT NULL DEFAULT 'unrecorded'
    CHECK (length(consent_policy_version) BETWEEN 1 AND 80);

CREATE TABLE IF NOT EXISTS telegram_link_challenges (
  challenge_digest TEXT PRIMARY KEY CHECK (
    length(challenge_digest) = 64 AND challenge_digest NOT GLOB '*[^0-9a-f]*'
  ),
  subscription_id TEXT NOT NULL UNIQUE CHECK (length(subscription_id) = 36),
  alert_categories_json TEXT NOT NULL CHECK (
    json_valid(alert_categories_json)
    AND json_type(alert_categories_json) = 'array'
    AND json_array_length(alert_categories_json) BETWEEN 1 AND 20
  ),
  consent_policy_version TEXT NOT NULL CHECK (length(consent_policy_version) BETWEEN 1 AND 80),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS idx_telegram_link_challenges_expiry
  ON telegram_link_challenges(expires_at);
