ALTER TABLE prompt_workflow_runs
  ADD COLUMN approved_items_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(approved_items_json) AND length(approved_items_json) <= 30000);
