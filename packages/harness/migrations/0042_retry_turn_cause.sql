-- foreign-keys-off
-- Allow retry turns in turns.cause without injecting synthetic continuation components.

CREATE TABLE turns_new (
  session_id TEXT NOT NULL REFERENCES sessions (id),
  run_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  settings_revision TEXT NOT NULL,
  cause TEXT NOT NULL CHECK (cause IN ('user', 'continuation', 'notification', 'retry')),
  user_message_ids TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('running', 'finished', 'cancelled', 'failed', 'interrupted')),
  first_seq INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  context_workflow_id TEXT,
  context_start_item INTEGER,
  PRIMARY KEY (session_id, run_id),
  UNIQUE (session_id, position),
  FOREIGN KEY (session_id, settings_revision) REFERENCES session_settings (session_id, revision)
) STRICT;

INSERT INTO turns_new
  (session_id, run_id, position, settings_revision, cause, user_message_ids, status, first_seq,
   started_at, ended_at, context_workflow_id, context_start_item)
SELECT session_id, run_id, position, settings_revision, cause, user_message_ids, status,
  first_seq, started_at, ended_at, context_workflow_id, context_start_item
FROM turns;

DROP TABLE turns;
ALTER TABLE turns_new RENAME TO turns;
