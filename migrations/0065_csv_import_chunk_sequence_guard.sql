-- Enforce one in-order chunk commit per CSV session, including concurrent tabs.
CREATE TRIGGER IF NOT EXISTS trg_csv_import_chunk_sequence
BEFORE INSERT ON csv_import_session_chunks
WHEN NOT EXISTS (
  SELECT 1 FROM csv_import_sessions
  WHERE id = NEW.session_id
    AND status = 'running'
    AND next_row = NEW.start_row
)
BEGIN
  SELECT RAISE(ABORT, 'csv import chunk out of sequence');
END;
