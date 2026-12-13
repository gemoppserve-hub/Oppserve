ALTER TABLE weekly_research_tasks ADD COLUMN task_prompt TEXT;
ALTER TABLE weekly_research_tasks ADD COLUMN task_result TEXT;
ALTER TABLE weekly_research_tasks ADD COLUMN task_citations_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(task_citations_json));
ALTER TABLE weekly_research_tasks ADD COLUMN provider_id TEXT;
ALTER TABLE weekly_research_tasks ADD COLUMN requested_model_id TEXT;
ALTER TABLE weekly_research_tasks ADD COLUMN lease_until TEXT;
ALTER TABLE weekly_research_tasks ADD COLUMN completed_at TEXT;
ALTER TABLE weekly_research_tasks ADD COLUMN next_retry_date TEXT;

CREATE INDEX weekly_research_tasks_execution
  ON weekly_research_tasks(status, task_date, task_type);
