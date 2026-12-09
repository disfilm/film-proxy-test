-- Shared daily Neuron budget and in-flight reservations for Workers AI.
-- Values are stored in milli-Neurons to preserve fractional estimates.
CREATE TABLE IF NOT EXISTS cloudflare_ai_daily_usage (
  day_utc TEXT PRIMARY KEY,
  reserved_millineurons INTEGER NOT NULL DEFAULT 0,
  consumed_millineurons INTEGER NOT NULL DEFAULT 0,
  request_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
