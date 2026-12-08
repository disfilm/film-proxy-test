-- Remote CSV imports are fetched and processed by Vercel, never streamed to the browser.
CREATE TABLE IF NOT EXISTS remote_csv_import_jobs (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  source_identity TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  next_byte INTEGER NOT NULL DEFAULT 0,
  carry_text TEXT NOT NULL DEFAULT '',
  utf8_tail TEXT NOT NULL DEFAULT '',
  headers_json TEXT NOT NULL DEFAULT '[]',
  header_consumed INTEGER NOT NULL DEFAULT 0,
  confirm_matching_only INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','completed','failed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(session_id) REFERENCES csv_import_sessions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_remote_csv_import_jobs_owner
  ON remote_csv_import_jobs(owner_id, updated_at DESC);
