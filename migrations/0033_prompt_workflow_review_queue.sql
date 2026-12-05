CREATE TABLE IF NOT EXISTS prompt_workflow_review_items (
  item_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES prompt_workflow_runs(run_id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 4 AND 240),
  organizer TEXT NOT NULL CHECK (length(trim(organizer)) BETWEEN 2 AND 180),
  source_url TEXT NOT NULL CHECK (length(source_url) BETWEEN 1 AND 2048),
  item_json TEXT NOT NULL CHECK (json_valid(item_json) AND length(item_json) <= 10000),
  status TEXT NOT NULL DEFAULT 'needs_review' CHECK (status IN ('needs_review', 'accepting', 'accepted', 'dismissed')),
  opportunity_id TEXT,
  reviewed_by TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (run_id, source_url)
);

CREATE INDEX IF NOT EXISTS idx_prompt_workflow_review_queue
  ON prompt_workflow_review_items(status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_prompt_workflow_review_run
  ON prompt_workflow_review_items(run_id, created_at);
