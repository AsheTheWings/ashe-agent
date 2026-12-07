-- Remove Harness-owned Artifacts and Secondary Window tables now owned by packages/web/backend.

DROP TABLE session_window_state;
DROP TABLE session_artifacts;
DROP TABLE artifact_revisions;
DROP TABLE artifacts;
