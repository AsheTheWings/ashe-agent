-- Extend session_grants with an action column supporting allow, ask, and deny overrides.
-- Existing rows default to 'allow' to preserve persisted always-approval grants.
ALTER TABLE session_grants
  ADD COLUMN action TEXT NOT NULL DEFAULT 'allow' CHECK (action IN ('allow', 'ask', 'deny'));
