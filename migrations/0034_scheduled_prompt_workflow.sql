ALTER TABLE prompt_workflow_runs
  ADD COLUMN trigger_type TEXT NOT NULL DEFAULT 'manual' CHECK (trigger_type IN ('manual', 'scheduled'));

ALTER TABLE prompt_workflow_runs
  ADD COLUMN workflow_status TEXT NOT NULL DEFAULT 'manual' CHECK (workflow_status IN ('manual', 'queued', 'running', 'complete', 'failed'));

ALTER TABLE prompt_workflow_runs ADD COLUMN lease_until TEXT;
ALTER TABLE prompt_workflow_runs ADD COLUMN last_error_code TEXT;

CREATE UNIQUE INDEX idx_prompt_workflow_scheduled_date
  ON prompt_workflow_runs(as_of_date) WHERE trigger_type = 'scheduled';

CREATE TABLE prompt_workflow_stage_results_new (
  run_id TEXT NOT NULL REFERENCES prompt_workflow_runs(run_id) ON DELETE CASCADE,
  stage_id TEXT NOT NULL CHECK (stage_id IN ('discover', 'qualify', 'classify', 'format', 'enrich')),
  prompt_version TEXT NOT NULL CHECK (length(prompt_version) BETWEEN 1 AND 80),
  prompt_text TEXT NOT NULL CHECK (length(prompt_text) BETWEEN 1 AND 12000),
  provider_id TEXT NOT NULL CHECK (provider_id IN ('groq', 'openrouter', 'gemini', 'manual')),
  requested_model_id TEXT NOT NULL CHECK (length(requested_model_id) BETWEEN 1 AND 160),
  served_model_id TEXT CHECK (served_model_id IS NULL OR length(served_model_id) <= 160),
  web_search_requested INTEGER NOT NULL CHECK (web_search_requested IN (0, 1)),
  response_text TEXT NOT NULL CHECK (length(response_text) BETWEEN 1 AND 40000),
  citations_json TEXT NOT NULL CHECK (json_valid(citations_json) AND length(citations_json) <= 20000),
  usage_json TEXT CHECK (usage_json IS NULL OR (json_valid(usage_json) AND length(usage_json) <= 2000)),
  completed_at TEXT NOT NULL,
  PRIMARY KEY (run_id, stage_id)
);

INSERT INTO prompt_workflow_stage_results_new (
  run_id, stage_id, prompt_version, prompt_text, provider_id, requested_model_id, served_model_id,
  web_search_requested, response_text, citations_json, usage_json, completed_at
)
SELECT run_id, stage_id, prompt_version, prompt_text, provider_id, requested_model_id, served_model_id,
  web_search_requested, response_text, citations_json, usage_json, completed_at
FROM prompt_workflow_stage_results;

DROP TABLE prompt_workflow_stage_results;
ALTER TABLE prompt_workflow_stage_results_new RENAME TO prompt_workflow_stage_results;

CREATE INDEX idx_prompt_workflow_stage_completed
  ON prompt_workflow_stage_results(completed_at DESC);
