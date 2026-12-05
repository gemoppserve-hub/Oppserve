ALTER TABLE prompt_workflow_runs
  ADD COLUMN approved_items_initialized INTEGER NOT NULL DEFAULT 0
  CHECK (approved_items_initialized IN (0, 1));
