-- Aggregate-only guardrails for anonymous Telegram opt-in link creation.
-- No IP address, browser identifier, or preference profile is retained.
CREATE TABLE IF NOT EXISTS telegram_link_budget_windows (
  window_start TEXT PRIMARY KEY CHECK (length(window_start) = 10 AND date(window_start) = window_start),
  daily_budget_links INTEGER NOT NULL CHECK (daily_budget_links BETWEEN 2 AND 10000),
  used_links INTEGER NOT NULL DEFAULT 0 CHECK (used_links >= 0),
  active_link_cap INTEGER NOT NULL CHECK (active_link_cap BETWEEN 1 AND 1000),
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telegram_link_challenges_active
  ON telegram_link_challenges(expires_at, created_at);

-- New link creation pauses at 70% of the app-owned daily cap. A separate
-- active challenge cap limits short-lived D1 storage and reduces burst abuse.
CREATE TRIGGER IF NOT EXISTS trg_telegram_link_creation_budget_gate
BEFORE INSERT ON telegram_link_challenges
WHEN NOT EXISTS (
  SELECT 1 FROM telegram_link_budget_windows w
  WHERE w.window_start = date(NEW.created_at)
    AND (w.used_links + 1) * 100 < w.daily_budget_links * 70
    AND (
      SELECT COUNT(*) FROM telegram_link_challenges c
      WHERE c.expires_at > NEW.created_at
    ) < w.active_link_cap
)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER IF NOT EXISTS trg_telegram_link_creation_budget_count
AFTER INSERT ON telegram_link_challenges
BEGIN
  UPDATE telegram_link_budget_windows
  SET used_links = used_links + 1, updated_at = NEW.created_at
  WHERE window_start = date(NEW.created_at);
END;
