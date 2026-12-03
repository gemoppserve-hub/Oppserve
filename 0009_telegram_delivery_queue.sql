-- Durable opt-in Telegram digest queue. It stores only random subscription IDs,
-- public opportunity IDs, and minimal delivery state; no raw chat IDs or text.
ALTER TABLE telegram_subscriptions ADD COLUMN last_delivery_at TEXT;

CREATE TABLE IF NOT EXISTS telegram_delivery_budget_windows (
  window_start TEXT PRIMARY KEY CHECK (length(window_start) = 10 AND date(window_start) = window_start),
  daily_budget_messages INTEGER NOT NULL CHECK (daily_budget_messages BETWEEN 1 AND 10000),
  used_messages INTEGER NOT NULL DEFAULT 0 CHECK (used_messages >= 0),
  reserved_messages INTEGER NOT NULL DEFAULT 0 CHECK (reserved_messages >= 0),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS telegram_delivery_budget_reservations (
  reservation_id TEXT PRIMARY KEY,
  window_start TEXT NOT NULL REFERENCES telegram_delivery_budget_windows(window_start) ON DELETE CASCADE,
  priority TEXT NOT NULL CHECK (priority IN ('standard', 'urgent')),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'settled', 'released')),
  created_at TEXT NOT NULL,
  completed_at TEXT,
  CHECK ((state = 'reserved' AND completed_at IS NULL) OR (state IN ('settled', 'released') AND completed_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_telegram_budget_reservations_stale
  ON telegram_delivery_budget_reservations(state, created_at);

-- Standard digests stop before 70% of the app cap; urgent deadline digests
-- may use the protected reserve, but never reach 85%.
CREATE TRIGGER IF NOT EXISTS trg_telegram_delivery_budget_gate
BEFORE INSERT ON telegram_delivery_budget_reservations
WHEN NOT EXISTS (
  SELECT 1 FROM telegram_delivery_budget_windows w
  WHERE w.window_start = NEW.window_start
    AND CASE NEW.priority
      WHEN 'urgent' THEN (w.used_messages + w.reserved_messages + 1) * 100 < w.daily_budget_messages * 85
      ELSE (w.used_messages + w.reserved_messages + 1) * 100 < w.daily_budget_messages * 70
    END
)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER IF NOT EXISTS trg_telegram_delivery_reservation_added
AFTER INSERT ON telegram_delivery_budget_reservations
BEGIN
  UPDATE telegram_delivery_budget_windows
  SET reserved_messages = reserved_messages + 1, updated_at = NEW.created_at
  WHERE window_start = NEW.window_start;
END;

CREATE TRIGGER IF NOT EXISTS trg_telegram_delivery_reservation_settled
AFTER UPDATE OF state ON telegram_delivery_budget_reservations
WHEN OLD.state = 'reserved' AND NEW.state = 'settled'
BEGIN
  UPDATE telegram_delivery_budget_windows
  SET reserved_messages = reserved_messages - 1,
      used_messages = used_messages + 1,
      updated_at = NEW.completed_at
  WHERE window_start = OLD.window_start;
END;

CREATE TRIGGER IF NOT EXISTS trg_telegram_delivery_reservation_released
AFTER UPDATE OF state ON telegram_delivery_budget_reservations
WHEN OLD.state = 'reserved' AND NEW.state = 'released'
BEGIN
  UPDATE telegram_delivery_budget_windows
  SET reserved_messages = reserved_messages - 1, updated_at = NEW.completed_at
  WHERE window_start = OLD.window_start;
END;

CREATE TABLE IF NOT EXISTS telegram_alert_events (
  event_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES telegram_subscriptions(subscription_id) ON UPDATE CASCADE ON DELETE CASCADE,
  opportunity_id TEXT NOT NULL REFERENCES opportunities(opportunity_id) ON DELETE CASCADE,
  event_kind TEXT NOT NULL CHECK (event_kind IN ('new_opportunity', 'funding_support', 'upcoming_deadline')),
  priority TEXT NOT NULL CHECK (priority IN ('standard', 'urgent')),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'uncertain', 'cancelled')),
  cancel_reason TEXT CHECK (cancel_reason IS NULL OR cancel_reason IN ('stale_opportunity', 'preferences_changed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (subscription_id, opportunity_id, event_kind)
);

CREATE INDEX IF NOT EXISTS idx_telegram_alert_events_pending
  ON telegram_alert_events(state, priority, created_at, subscription_id);

CREATE TABLE IF NOT EXISTS telegram_digest_jobs (
  digest_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES telegram_subscriptions(subscription_id) ON UPDATE CASCADE ON DELETE CASCADE,
  delivery_day TEXT NOT NULL CHECK (length(delivery_day) = 10 AND date(delivery_day) = delivery_day),
  due_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'leased', 'sent', 'retry', 'uncertain', 'blocked', 'cancelled')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0 AND attempt_count <= 20),
  next_attempt_at TEXT NOT NULL,
  lease_until TEXT,
  failure_code TEXT CHECK (failure_code IS NULL OR failure_code IN ('rate_limited', 'recipient_unreachable', 'provider_error', 'provider_unavailable', 'outcome_uncertain', 'routing_unavailable', 'budget_protected', 'stale_opportunity', 'preferences_changed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sent_at TEXT,
  UNIQUE (subscription_id, delivery_day),
  CHECK ((state = 'leased' AND lease_until IS NOT NULL) OR (state != 'leased' AND lease_until IS NULL)),
  CHECK ((state = 'sent' AND sent_at IS NOT NULL) OR (state != 'sent' AND sent_at IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_telegram_digest_jobs_due
  ON telegram_digest_jobs(state, next_attempt_at, due_at, created_at);

CREATE TABLE IF NOT EXISTS telegram_digest_items (
  digest_id TEXT NOT NULL REFERENCES telegram_digest_jobs(digest_id) ON DELETE CASCADE,
  event_id TEXT NOT NULL REFERENCES telegram_alert_events(event_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (digest_id, event_id),
  UNIQUE (event_id)
);
