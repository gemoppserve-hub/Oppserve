-- App-level source collection guardrail. Stores only daily aggregate usage and
-- short-lived scan reservations; no reader, preference, or source-page data.

CREATE TABLE IF NOT EXISTS source_scan_budget_windows (
  window_start TEXT PRIMARY KEY CHECK (window_start GLOB '????-??-??'),
  daily_budget_scans INTEGER NOT NULL CHECK (daily_budget_scans > 0 AND daily_budget_scans <= 10000),
  used_scans INTEGER NOT NULL DEFAULT 0 CHECK (used_scans >= 0),
  reserved_scans INTEGER NOT NULL DEFAULT 0 CHECK (reserved_scans >= 0),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS source_scan_budget_reservations (
  reservation_id TEXT PRIMARY KEY,
  window_start TEXT NOT NULL REFERENCES source_scan_budget_windows(window_start) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('reserved', 'settled', 'released')),
  created_at TEXT NOT NULL,
  completed_at TEXT,
  CHECK (
    (state = 'reserved' AND completed_at IS NULL) OR
    (state IN ('settled', 'released') AND completed_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_source_scan_reservations_stale
  ON source_scan_budget_reservations(state, created_at);

-- Source collection is optional work. Do not reserve a slot that would push
-- usage to or beyond 70% of the app-owned daily ceiling.
CREATE TRIGGER IF NOT EXISTS trg_source_scan_budget_gate
BEFORE INSERT ON source_scan_budget_reservations
WHEN NOT EXISTS (
  SELECT 1 FROM source_scan_budget_windows w
  WHERE w.window_start = NEW.window_start
    AND (w.used_scans + w.reserved_scans + 1) * 100 < w.daily_budget_scans * 70
)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER IF NOT EXISTS trg_source_scan_reservation_added
AFTER INSERT ON source_scan_budget_reservations
BEGIN
  UPDATE source_scan_budget_windows
  SET reserved_scans = reserved_scans + 1,
      updated_at = NEW.created_at
  WHERE window_start = NEW.window_start;
END;

CREATE TRIGGER IF NOT EXISTS trg_source_scan_reservation_settled
AFTER UPDATE OF state ON source_scan_budget_reservations
WHEN OLD.state = 'reserved' AND NEW.state = 'settled'
BEGIN
  UPDATE source_scan_budget_windows
  SET reserved_scans = reserved_scans - 1,
      used_scans = used_scans + 1,
      updated_at = NEW.completed_at
  WHERE window_start = OLD.window_start;
END;

CREATE TRIGGER IF NOT EXISTS trg_source_scan_reservation_released
AFTER UPDATE OF state ON source_scan_budget_reservations
WHEN OLD.state = 'reserved' AND NEW.state = 'released'
BEGIN
  UPDATE source_scan_budget_windows
  SET reserved_scans = reserved_scans - 1,
      updated_at = NEW.completed_at
  WHERE window_start = OLD.window_start;
END;
