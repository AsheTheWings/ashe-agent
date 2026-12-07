-- Durable Harness-Client state: snapshotted client-registered titles per session,
-- idempotent developer notification receipts, and session-scoped stored content references.

CREATE TABLE session_title_snapshots (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  title_key TEXT NOT NULL,
  display_title TEXT NOT NULL,
  description TEXT,
  provider_id TEXT NOT NULL,
  toolsets_json TEXT NOT NULL,
  content_sha256 TEXT NOT NULL REFERENCES contents(sha256),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, title_key)
) STRICT;

CREATE TABLE session_notifications (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  notification_id TEXT NOT NULL,
  input_id TEXT NOT NULL,
  source TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, notification_id)
) STRICT;

CREATE TABLE session_stored_contents (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  stored_content_id TEXT NOT NULL,
  content_sha256 TEXT NOT NULL REFERENCES contents(sha256),
  media_type TEXT NOT NULL,
  name TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, stored_content_id)
) STRICT;

CREATE INDEX session_stored_contents_session_idx
  ON session_stored_contents (session_id, created_at);
