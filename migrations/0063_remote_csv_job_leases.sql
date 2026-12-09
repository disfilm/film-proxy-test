-- Prevent concurrent Vercel invocations from advancing the same remote CSV job.
-- A stopped job can be resumed by re-inspecting the same immutable source URL/version.
ALTER TABLE remote_csv_import_jobs ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
ALTER TABLE remote_csv_import_jobs ADD COLUMN lease_token TEXT;
ALTER TABLE remote_csv_import_jobs ADD COLUMN lease_until INTEGER;
CREATE INDEX IF NOT EXISTS idx_remote_csv_import_jobs_lease
  ON remote_csv_import_jobs(status, paused, lease_until);
