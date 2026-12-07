CREATE TABLE artifact_contents (
  sha256 TEXT PRIMARY KEY,
  data BLOB NOT NULL,
  format TEXT NOT NULL
);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('app')),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  current_revision INTEGER NOT NULL CHECK (current_revision >= 1),
  state_json TEXT NOT NULL,
  state_version INTEGER NOT NULL DEFAULT 0 CHECK (state_version >= 0),
  commands_json TEXT NOT NULL DEFAULT '[]',
  network_allowlist_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE artifact_revisions (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  source_content_sha256 TEXT NOT NULL REFERENCES artifact_contents(sha256),
  bundle_content_sha256 TEXT REFERENCES artifact_contents(sha256),
  entry_format TEXT NOT NULL CHECK (entry_format IN ('tsx')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, revision)
);

CREATE TABLE session_artifacts (
  session_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  linked_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, artifact_id)
);

CREATE INDEX idx_session_artifacts_artifact ON session_artifacts (artifact_id);

CREATE TABLE session_window_state (
  session_id TEXT PRIMARY KEY,
  is_open INTEGER NOT NULL DEFAULT 0 CHECK (is_open IN (0, 1)),
  active_target_json TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  updated_at INTEGER NOT NULL
);
