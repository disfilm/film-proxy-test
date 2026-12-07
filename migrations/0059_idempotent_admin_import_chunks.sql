-- Admin HF import: persist header-review approval and make chunk retries idempotent.
ALTER TABLE import_jobs
ADD COLUMN header_confirmed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE import_jobs
ADD COLUMN invalid_fields INTEGER NOT NULL DEFAULT 0;
ALTER TABLE csv_import_sessions
ADD COLUMN invalid_fields INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS import_job_chunks (
  job_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  chunk_hash TEXT NOT NULL,
  row_count INTEGER NOT NULL,
  inserted_rows INTEGER NOT NULL DEFAULT 0,
  skipped_rows INTEGER NOT NULL DEFAULT 0,
  result_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (job_id, chunk_index),
  FOREIGN KEY (job_id) REFERENCES import_jobs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_import_job_chunks_job
  ON import_job_chunks(job_id, created_at DESC);
