-- Canonical cross-session shared memory backed by content-addressed `contents`,
-- its append-only revision log, singleton coherence cursor, per-session CAS view
-- baselines, and per-window dirty tracking for background coherence triggers.

CREATE TABLE shared_memory_files (
  name TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  content_sha256 TEXT NOT NULL REFERENCES contents (sha256),
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by_session_id TEXT,
  updated_by_kind TEXT NOT NULL CHECK (updated_by_kind IN ('seed', 'agent', 'coherence'))
) STRICT;

CREATE TABLE shared_memory_revisions (
  revision INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('seed', 'create', 'update', 'delete')),
  prev_sha256 TEXT REFERENCES contents (sha256),
  next_sha256 TEXT REFERENCES contents (sha256),
  session_id TEXT,
  window_id INTEGER,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('seed', 'agent', 'coherence')),
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_shared_memory_revisions_name ON shared_memory_revisions (name, revision);

CREATE TABLE shared_memory_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  head_revision INTEGER NOT NULL DEFAULT 0,
  last_verified_revision INTEGER NOT NULL DEFAULT 0,
  last_verified_at INTEGER
) STRICT;

INSERT INTO shared_memory_state (id, head_revision, last_verified_revision, last_verified_at)
VALUES (1, 0, 0, NULL);

CREATE TABLE session_memory_views (
  session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  base_sha256 TEXT REFERENCES contents (sha256),
  base_revision INTEGER NOT NULL,
  PRIMARY KEY (session_id, name)
) STRICT;

ALTER TABLE checkpoint_windows ADD COLUMN memory_dirty INTEGER NOT NULL DEFAULT 0;
