ALTER TABLE weekly_research_schedule ADD COLUMN secondary_task_type TEXT
  CHECK (secondary_task_type IS NULL OR secondary_task_type IN ('discover', 'verify', 'refine', 'classify', 'update', 'publish'));
DROP INDEX IF EXISTS idx_prompt_workflow_scheduled_date;
UPDATE weekly_research_schedule SET secondary_task_type = CASE weekday
  WHEN 0 THEN 'refine'
  WHEN 1 THEN 'classify'
  WHEN 2 THEN 'verify'
  WHEN 3 THEN 'refine'
  WHEN 4 THEN 'classify'
  WHEN 5 THEN 'verify'
  WHEN 6 THEN 'update'
END;

ALTER TABLE weekly_research_tasks RENAME TO weekly_research_tasks_0043_old;
CREATE TABLE weekly_research_tasks (
  task_id TEXT PRIMARY KEY,
  task_date TEXT NOT NULL CHECK (length(task_date) = 10 AND date(task_date) = task_date),
  weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  task_order INTEGER NOT NULL DEFAULT 0 CHECK (task_order BETWEEN 0 AND 2),
  task_type TEXT NOT NULL CHECK (task_type IN ('discover', 'verify', 'refine', 'classify', 'update', 'publish')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'complete', 'waiting_quota', 'failed', 'manual_required')),
  run_id TEXT REFERENCES prompt_workflow_runs(run_id) ON DELETE SET NULL,
  last_error TEXT,
  retry_attempts INTEGER NOT NULL DEFAULT 0 CHECK (retry_attempts BETWEEN 0 AND 3),
  playground_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  task_prompt TEXT,
  task_result TEXT,
  task_citations_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(task_citations_json)),
  provider_id TEXT,
  requested_model_id TEXT,
  lease_until TEXT,
  completed_at TEXT,
  next_retry_date TEXT,
  UNIQUE(task_date, task_order)
);

INSERT INTO weekly_research_tasks (
  task_id, task_date, weekday, task_order, task_type, status, run_id, last_error, retry_attempts,
  playground_path, created_at, updated_at, task_prompt, task_result, task_citations_json,
  provider_id, requested_model_id, lease_until, completed_at, next_retry_date
)
SELECT task_id, task_date, weekday, 0, task_type, status, run_id, last_error, retry_attempts,
  playground_path, created_at, updated_at, task_prompt, task_result, task_citations_json,
  provider_id, requested_model_id, lease_until, completed_at, next_retry_date
FROM weekly_research_tasks_0043_old;
DROP TABLE weekly_research_tasks_0043_old;
CREATE INDEX weekly_research_tasks_date_status ON weekly_research_tasks(task_date DESC, status);
CREATE INDEX weekly_research_tasks_execution ON weekly_research_tasks(status, task_date, task_order, task_type);
