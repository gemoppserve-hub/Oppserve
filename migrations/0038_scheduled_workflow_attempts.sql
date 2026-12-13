-- Record scheduled provider attempts independently from successful stage results.
-- Rebuild the stage table so direct Workers AI fallback results can be resumed.
CREATE TABLE prompt_workflow_stage_results_0038 (
  run_id TEXT NOT NULL REFERENCES prompt_workflow_runs(run_id) ON DELETE CASCADE,
  stage_id TEXT NOT NULL CHECK (stage_id IN ('discover', 'qualify', 'classify', 'format', 'enrich')),
  prompt_version TEXT NOT NULL CHECK (length(prompt_version) BETWEEN 1 AND 80),
  prompt_text TEXT NOT NULL CHECK (length(prompt_text) BETWEEN 1 AND 1000000),
  provider_id TEXT NOT NULL CHECK (provider_id IN ('groq', 'openrouter', 'gemini', 'manual', 'cloudflare_workers_ai')),
  requested_model_id TEXT NOT NULL CHECK (length(requested_model_id) BETWEEN 1 AND 160),
  served_model_id TEXT CHECK (served_model_id IS NULL OR length(served_model_id) <= 160),
  web_search_requested INTEGER NOT NULL CHECK (web_search_requested IN (0, 1)),
  response_text TEXT NOT NULL CHECK (length(response_text) BETWEEN 1 AND 1000000),
  citations_json TEXT NOT NULL CHECK (json_valid(citations_json) AND length(citations_json) <= 100000),
  usage_json TEXT CHECK (usage_json IS NULL OR (json_valid(usage_json) AND length(usage_json) <= 2000)),
  completed_at TEXT NOT NULL,
  PRIMARY KEY (run_id, stage_id)
);

INSERT INTO prompt_workflow_stage_results_0038
SELECT run_id, stage_id, prompt_version, prompt_text, provider_id, requested_model_id,
  served_model_id, web_search_requested, response_text, citations_json, usage_json, completed_at
FROM prompt_workflow_stage_results;

DROP TABLE prompt_workflow_stage_results;
ALTER TABLE prompt_workflow_stage_results_0038 RENAME TO prompt_workflow_stage_results;
CREATE INDEX idx_prompt_workflow_stage_completed
  ON prompt_workflow_stage_results(completed_at DESC);

CREATE TABLE scheduled_workflow_provider_attempts (
  attempt_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES prompt_workflow_runs(run_id) ON DELETE CASCADE,
  stage_id TEXT NOT NULL CHECK (stage_id IN ('discover', 'qualify', 'classify', 'format', 'enrich')),
  provider_id TEXT NOT NULL CHECK (provider_id IN ('groq', 'openrouter', 'gemini', 'cloudflare_workers_ai')),
  model_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'rate_limited', 'unavailable', 'failed')),
  error_code TEXT,
  observed_at TEXT NOT NULL,
  retry_after_seconds INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER
);
CREATE INDEX scheduled_workflow_attempts_run_time
  ON scheduled_workflow_provider_attempts(run_id, observed_at DESC);
CREATE INDEX scheduled_workflow_attempts_provider_time
  ON scheduled_workflow_provider_attempts(provider_id, observed_at DESC);
