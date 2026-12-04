CREATE TABLE IF NOT EXISTS ai_provider_usage_events (
  event_id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL CHECK (provider_id IN ('gemini', 'openrouter', 'cloudflare_workers_ai')),
  task TEXT NOT NULL CHECK (task IN ('url_extraction', 'triage', 'candidate_review')),
  model_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'rate_limited', 'unavailable', 'failed')),
  observed_at TEXT NOT NULL,
  status_code INTEGER,
  provider_status TEXT,
  quota_metric TEXT,
  quota_id TEXT,
  retry_after_seconds INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER
);

CREATE INDEX IF NOT EXISTS ai_provider_usage_events_provider_time
  ON ai_provider_usage_events (provider_id, observed_at DESC);

CREATE INDEX IF NOT EXISTS ai_provider_usage_events_time
  ON ai_provider_usage_events (observed_at DESC);
