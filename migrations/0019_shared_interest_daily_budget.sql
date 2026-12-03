-- Aggregate-only budget for opt-in shared save marks. This table stores one UTC-day row,
-- never a reader identifier. At 70% of the configured ceiling, new marks pause until reset.
CREATE TABLE IF NOT EXISTS opportunity_interest_budget (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  utc_day TEXT NOT NULL CHECK (utc_day GLOB '????-??-??'),
  daily_budget_marks INTEGER NOT NULL CHECK (daily_budget_marks > 0 AND daily_budget_marks <= 10000),
  used_marks INTEGER NOT NULL DEFAULT 0 CHECK (used_marks >= 0),
  updated_at TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_opportunity_interest_budget_gate
BEFORE INSERT ON opportunity_interest_marks
WHEN EXISTS (
  SELECT 1 FROM opportunity_interest_budget
  WHERE singleton = 1
    AND utc_day = strftime('%Y-%m-%d', 'now')
    AND (used_marks + 1) * 100 > daily_budget_marks * 70
)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER IF NOT EXISTS trg_opportunity_interest_budget_count
AFTER INSERT ON opportunity_interest_marks
BEGIN
  INSERT INTO opportunity_interest_budget (singleton, utc_day, daily_budget_marks, used_marks, updated_at)
  VALUES (1, strftime('%Y-%m-%d', 'now'), 1000, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  ON CONFLICT(singleton) DO UPDATE SET
    utc_day = excluded.utc_day,
    daily_budget_marks = CASE
      WHEN opportunity_interest_budget.utc_day = excluded.utc_day
        THEN MIN(opportunity_interest_budget.daily_budget_marks, excluded.daily_budget_marks)
      ELSE excluded.daily_budget_marks
    END,
    used_marks = CASE
      WHEN opportunity_interest_budget.utc_day = excluded.utc_day
        THEN opportunity_interest_budget.used_marks + 1
      ELSE 1
    END,
    updated_at = excluded.updated_at;
END;
