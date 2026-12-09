-- Groq free-tier request limits are shared per model/account, not per API key.
CREATE TABLE IF NOT EXISTS groq_model_usage (
  model TEXT PRIMARY KEY,
  minute_bucket INTEGER NOT NULL,
  minute_count INTEGER NOT NULL DEFAULT 0,
  day_utc TEXT NOT NULL,
  day_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
