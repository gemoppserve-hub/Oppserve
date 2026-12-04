CREATE TABLE IF NOT EXISTS prompt_workflow_runs (
  run_id TEXT PRIMARY KEY,
  as_of_date TEXT NOT NULL CHECK (length(as_of_date) = 10 AND date(as_of_date) = as_of_date),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_prompt_workflow_runs_latest
  ON prompt_workflow_runs(updated_at DESC);

CREATE TABLE IF NOT EXISTS prompt_workflow_stage_results (
  run_id TEXT NOT NULL REFERENCES prompt_workflow_runs(run_id) ON DELETE CASCADE,
  stage_id TEXT NOT NULL CHECK (stage_id IN ('discover', 'qualify', 'classify', 'format', 'enrich')),
  prompt_version TEXT NOT NULL CHECK (length(prompt_version) BETWEEN 1 AND 80),
  prompt_text TEXT NOT NULL CHECK (length(prompt_text) BETWEEN 1 AND 12000),
  provider_id TEXT NOT NULL CHECK (provider_id IN ('groq', 'openrouter')),
  requested_model_id TEXT NOT NULL CHECK (length(requested_model_id) BETWEEN 1 AND 160),
  served_model_id TEXT CHECK (served_model_id IS NULL OR length(served_model_id) <= 160),
  web_search_requested INTEGER NOT NULL CHECK (web_search_requested IN (0, 1)),
  response_text TEXT NOT NULL CHECK (length(response_text) BETWEEN 1 AND 40000),
  citations_json TEXT NOT NULL CHECK (json_valid(citations_json) AND length(citations_json) <= 20000),
  usage_json TEXT CHECK (usage_json IS NULL OR (json_valid(usage_json) AND length(usage_json) <= 2000)),
  completed_at TEXT NOT NULL,
  PRIMARY KEY (run_id, stage_id)
);

CREATE INDEX IF NOT EXISTS idx_prompt_workflow_stage_completed
  ON prompt_workflow_stage_results(completed_at DESC);
