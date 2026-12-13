ALTER TABLE prompt_workflow_runs ADD COLUMN retry_days_used INTEGER NOT NULL DEFAULT 0 CHECK (retry_days_used BETWEEN 0 AND 3);
ALTER TABLE prompt_workflow_runs ADD COLUMN next_retry_date TEXT;

CREATE TABLE weekly_research_schedule (
  weekday INTEGER PRIMARY KEY CHECK (weekday BETWEEN 0 AND 6),
  task_type TEXT NOT NULL CHECK (task_type IN ('discover', 'verify', 'refine', 'classify', 'update', 'publish')),
  updated_at TEXT NOT NULL
);

INSERT INTO weekly_research_schedule(weekday, task_type, updated_at) VALUES
  (0, 'discover', '2026-12-13T00:00:00Z'),
  (1, 'verify', '2026-12-13T00:00:00Z'),
  (2, 'refine', '2026-12-13T00:00:00Z'),
  (3, 'classify', '2026-12-13T00:00:00Z'),
  (4, 'discover', '2026-12-13T00:00:00Z'),
  (5, 'update', '2026-12-13T00:00:00Z'),
  (6, 'publish', '2026-12-13T00:00:00Z');
