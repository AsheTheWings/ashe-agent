-- Owner-scoped interactive artifacts, immutable compiled revisions,
-- session links, and synced per-session Secondary Window state.

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind = 'app'),
  source TEXT NOT NULL CHECK (source IN ('custom', 'builtin')),
  builtin_type TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  current_revision INTEGER NOT NULL CHECK (current_revision >= 1),
  state_json TEXT NOT NULL DEFAULT '{}',
  state_version INTEGER NOT NULL DEFAULT 0 CHECK (state_version >= 0),
  commands_json TEXT NOT NULL DEFAULT '[]',
  network_allowlist_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE artifact_revisions (
  artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  source_content_sha256 TEXT NOT NULL REFERENCES contents (sha256),
  bundle_content_sha256 TEXT REFERENCES contents (sha256),
  entry_format TEXT NOT NULL CHECK (entry_format IN ('tsx')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, revision)
) STRICT;

CREATE INDEX artifact_revisions_source_content
  ON artifact_revisions (source_content_sha256);

CREATE INDEX artifact_revisions_bundle_content
  ON artifact_revisions (bundle_content_sha256);

CREATE TABLE session_artifacts (
  session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  artifact_id TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
  linked_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, artifact_id)
) STRICT;

CREATE INDEX session_artifacts_artifact
  ON session_artifacts (artifact_id);

CREATE TABLE session_window_state (
  session_id TEXT PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE,
  is_open INTEGER NOT NULL DEFAULT 0 CHECK (is_open IN (0, 1)),
  active_target_json TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  updated_at INTEGER NOT NULL
) STRICT;
