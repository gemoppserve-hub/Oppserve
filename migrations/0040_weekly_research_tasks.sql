CREATE TABLE weekly_research_tasks (
  task_id TEXT PRIMARY KEY,
  task_date TEXT NOT NULL UNIQUE CHECK (length(task_date) = 10 AND date(task_date) = task_date),
  weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  task_type TEXT NOT NULL CHECK (task_type IN ('discover', 'verify', 'refine', 'classify', 'update', 'publish')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'complete', 'waiting_quota', 'failed', 'manual_required')),
  run_id TEXT REFERENCES prompt_workflow_runs(run_id) ON DELETE SET NULL,
  last_error TEXT,
  retry_attempts INTEGER NOT NULL DEFAULT 0 CHECK (retry_attempts BETWEEN 0 AND 3),
  playground_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX weekly_research_tasks_date_status ON weekly_research_tasks(task_date DESC, status);
