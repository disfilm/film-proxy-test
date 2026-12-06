-- Cached Ekşi Sözlük topic and selected-entry data, keyed by the film's TMDB ID.
CREATE TABLE IF NOT EXISTS eksi_review_cache (
  movie_id TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_eksi_review_cache_expiry
  ON eksi_review_cache(expires_at);
