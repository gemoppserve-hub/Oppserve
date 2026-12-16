ALTER TABLE weekly_research_tasks ADD COLUMN selected_opportunity_ids_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(selected_opportunity_ids_json));
ALTER TABLE weekly_research_tasks ADD COLUMN scope_initialized INTEGER NOT NULL DEFAULT 0
  CHECK (scope_initialized IN (0, 1));

CREATE TABLE weekly_research_task_review_state (
  task_type TEXT NOT NULL CHECK (task_type IN ('verify', 'refine', 'classify', 'update')),
  opportunity_id TEXT NOT NULL REFERENCES opportunities(opportunity_id) ON DELETE CASCADE,
  last_checked_on TEXT CHECK (last_checked_on IS NULL OR (length(last_checked_on) = 10 AND date(last_checked_on) = last_checked_on)),
  last_task_id TEXT REFERENCES weekly_research_tasks(task_id) ON DELETE SET NULL,
  PRIMARY KEY (task_type, opportunity_id)
);

CREATE INDEX weekly_research_task_review_order
  ON weekly_research_task_review_state(task_type, last_checked_on, opportunity_id);
