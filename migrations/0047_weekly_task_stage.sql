ALTER TABLE weekly_research_tasks ADD COLUMN task_stage_id TEXT
  CHECK (task_stage_id IS NULL OR task_stage_id IN ('discover', 'qualify', 'classify', 'format', 'enrich'));
