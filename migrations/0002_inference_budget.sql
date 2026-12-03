-- Aggregate UTC-day inference metering with pre-call reservations.
-- Reservation rows are transient; completed usage remains as one aggregate row per day.

CREATE TABLE IF NOT EXISTS resource_budget_windows (
  window_start TEXT PRIMARY KEY CHECK (length(window_start) = 10 AND date(window_start) = window_start),
  daily_budget_units INTEGER NOT NULL CHECK (daily_budget_units > 0),
  used_units INTEGER NOT NULL DEFAULT 0 CHECK (used_units >= 0),
  reserved_units INTEGER NOT NULL DEFAULT 0 CHECK (reserved_units >= 0),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS resource_budget_reservations (
  reservation_id TEXT PRIMARY KEY,
  window_start TEXT NOT NULL REFERENCES resource_budget_windows(window_start) ON DELETE CASCADE,
  reserved_units INTEGER NOT NULL CHECK (reserved_units > 0),
  actual_units INTEGER CHECK (actual_units IS NULL OR actual_units >= 0),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'settled', 'released')),
  created_at TEXT NOT NULL,
  completed_at TEXT,
  CHECK (
    (state = 'reserved' AND actual_units IS NULL AND completed_at IS NULL) OR
    (state = 'settled' AND actual_units IS NOT NULL AND completed_at IS NOT NULL) OR
    (state = 'released' AND actual_units IS NULL AND completed_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_resource_reservations_stale
  ON resource_budget_reservations(state, created_at);

-- Ignore a reservation rather than cross the 85% extraction cooldown boundary.
CREATE TRIGGER IF NOT EXISTS trg_inference_reservation_budget_gate
BEFORE INSERT ON resource_budget_reservations
WHEN NOT EXISTS (
  SELECT 1 FROM resource_budget_windows w
  WHERE w.window_start = NEW.window_start
    AND w.used_units + w.reserved_units + NEW.reserved_units
      < ((w.daily_budget_units * 85 + 99) / 100)
)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER IF NOT EXISTS trg_inference_reservation_added
AFTER INSERT ON resource_budget_reservations
BEGIN
  UPDATE resource_budget_windows
  SET reserved_units = reserved_units + NEW.reserved_units,
      updated_at = NEW.created_at
  WHERE window_start = NEW.window_start;
END;

CREATE TRIGGER IF NOT EXISTS trg_inference_reservation_settled
AFTER UPDATE OF state ON resource_budget_reservations
WHEN OLD.state = 'reserved' AND NEW.state = 'settled'
BEGIN
  UPDATE resource_budget_windows
  SET reserved_units = reserved_units - OLD.reserved_units,
      used_units = used_units + NEW.actual_units,
      updated_at = NEW.completed_at
  WHERE window_start = OLD.window_start;
END;

CREATE TRIGGER IF NOT EXISTS trg_inference_reservation_released
AFTER UPDATE OF state ON resource_budget_reservations
WHEN OLD.state = 'reserved' AND NEW.state = 'released'
BEGIN
  UPDATE resource_budget_windows
  SET reserved_units = reserved_units - OLD.reserved_units,
      updated_at = NEW.completed_at
  WHERE window_start = OLD.window_start;
END;
