-- Allow multiple coalesced human steer submissions to share one waiting
-- input_id while preserving one durable receipt per (session_id, submission_id).
CREATE TABLE input_receipts_next (
  session_id TEXT NOT NULL REFERENCES sessions (id),
  submission_id TEXT NOT NULL,
  input_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  accepted_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, submission_id)
) STRICT;

INSERT INTO input_receipts_next (session_id, submission_id, input_id, fingerprint, accepted_at)
SELECT session_id, submission_id, input_id, fingerprint, accepted_at FROM input_receipts;

DROP TABLE input_receipts;
ALTER TABLE input_receipts_next RENAME TO input_receipts;
CREATE INDEX input_receipts_input ON input_receipts (session_id, input_id);
