-- Title-scoped model/window settings, model temperature and checkpoint window size
-- on session settings, and full Agent authorship fields on session entries.

ALTER TABLE session_settings RENAME COLUMN agent_title TO title_key;
ALTER TABLE session_settings ADD COLUMN model_temperature REAL;
ALTER TABLE session_settings ADD COLUMN max_checkpoint_window_size INTEGER;

ALTER TABLE session_entries RENAME COLUMN agent_title TO title;
ALTER TABLE session_entries ADD COLUMN model_temperature REAL;
ALTER TABLE session_entries ADD COLUMN model_reasoning_effort TEXT;

ALTER TABLE waiting_input RENAME COLUMN agent_title_change TO title_change;
ALTER TABLE waiting_input RENAME COLUMN model_settings_change TO selection_change;

ALTER TABLE sessions DROP COLUMN model_overrides;

CREATE TABLE session_title_settings (
  session_id TEXT NOT NULL REFERENCES sessions (id),
  title_key TEXT NOT NULL,
  model_id TEXT,
  model_temperature REAL,
  model_reasoning_effort TEXT,
  max_checkpoint_window_size INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, title_key)
) STRICT;

INSERT INTO session_title_settings
  (session_id, title_key, model_id, model_temperature, model_reasoning_effort, max_checkpoint_window_size, updated_at)
SELECT s.id, ss.title_key, ss.model_id, ss.model_temperature, ss.reasoning_effort, ss.max_checkpoint_window_size, ss.applied_at
FROM sessions s
JOIN session_settings ss ON ss.session_id = s.id AND ss.revision = s.current_settings_revision;

-- Normalize persisted event selections (SESSION_CREATED, SELECTION_CHANGED, RUN_STARTED).
UPDATE events
SET body = json_set(
  body,
  '$.selection',
  json_object(
    'title', COALESCE(json_extract(body, '$.selection.title'), json_extract(body, '$.selection.agentTitle'), 'untitled'),
    'model', json_object(
      'id', COALESCE(json_extract(body, '$.selection.model.id'), json_extract(body, '$.selection.modelSettings.modelId')),
      'temperature', json_extract(body, '$.selection.model.temperature'),
      'reasoningEffort', COALESCE(json_extract(body, '$.selection.model.reasoningEffort'), json_extract(body, '$.selection.modelSettings.reasoningEffort'))
    ),
    'maxCheckpointWindowSize', json_extract(body, '$.selection.maxCheckpointWindowSize')
  )
)
WHERE json_extract(body, '$.type') IN ('SESSION_CREATED', 'SELECTION_CHANGED', 'RUN_STARTED')
  AND (
    json_type(body, '$.selection.agentTitle') IS NOT NULL
    OR json_type(body, '$.selection.modelSettings') IS NOT NULL
  );

-- Normalize persisted event selection patches on INPUT_WAITING_UPDATED.
UPDATE events
SET body = json_set(
  body,
  '$.selection',
  CASE
    WHEN json_type(body, '$.selection.modelSettings') IS NOT NULL THEN
      json_set(
        CASE
          WHEN json_type(body, '$.selection.agentTitle') IS NOT NULL
            THEN json_object('title', json_extract(body, '$.selection.agentTitle'))
          ELSE json('{}')
        END,
        '$.model',
        CASE
          WHEN json_type(body, '$.selection.modelSettings.modelId') IS NOT NULL
            AND json_type(body, '$.selection.modelSettings.reasoningEffort') IS NOT NULL
            THEN json_object(
              'id', json_extract(body, '$.selection.modelSettings.modelId'),
              'reasoningEffort', json_extract(body, '$.selection.modelSettings.reasoningEffort')
            )
          WHEN json_type(body, '$.selection.modelSettings.modelId') IS NOT NULL
            THEN json_object('id', json_extract(body, '$.selection.modelSettings.modelId'))
          WHEN json_type(body, '$.selection.modelSettings.reasoningEffort') IS NOT NULL
            THEN json_object('reasoningEffort', json_extract(body, '$.selection.modelSettings.reasoningEffort'))
          ELSE json('{}')
        END
      )
    ELSE json_object('title', json_extract(body, '$.selection.agentTitle'))
  END
)
WHERE json_extract(body, '$.type') = 'INPUT_WAITING_UPDATED'
  AND (
    json_type(body, '$.selection.agentTitle') IS NOT NULL
    OR json_type(body, '$.selection.modelSettings') IS NOT NULL
  );

-- Normalize peer session sender identity on persisted INPUT_WAITING and INPUT_RECEIVED events.
UPDATE events
SET body = json_set(
  body,
  '$.sender',
  json_object(
    'kind', 'session',
    'sessionId', json_extract(body, '$.sender.sessionId'),
    'title', COALESCE(json_extract(body, '$.sender.title'), json_extract(body, '$.sender.agentTitle'), 'untitled'),
    'model', json_object(
      'id', json_extract(body, '$.sender.modelId'),
      'temperature', NULL,
      'reasoningEffort', NULL
    )
  )
)
WHERE json_extract(body, '$.type') IN ('INPUT_WAITING', 'INPUT_RECEIVED')
  AND json_extract(body, '$.sender.kind') = 'session'
  AND json_type(body, '$.sender.model') IS NULL;

-- Normalize peer session sender identity on persisted user-message entries in contents.
UPDATE contents
SET data = CAST(
  json_set(
    CAST(data AS TEXT),
    '$.sender',
    json_object(
      'kind', 'session',
      'sessionId', json_extract(CAST(data AS TEXT), '$.sender.sessionId'),
      'title', COALESCE(json_extract(CAST(data AS TEXT), '$.sender.title'), json_extract(CAST(data AS TEXT), '$.sender.agentTitle'), 'untitled'),
      'model', json_object(
        'id', json_extract(CAST(data AS TEXT), '$.sender.modelId'),
        'temperature', NULL,
        'reasoningEffort', NULL
      )
    )
  ) AS BLOB
)
WHERE format = 'application/json'
  AND json_valid(CAST(data AS TEXT))
  AND json_extract(CAST(data AS TEXT), '$.kind') = 'user'
  AND json_extract(CAST(data AS TEXT), '$.sender.kind') = 'session'
  AND json_type(CAST(data AS TEXT), '$.sender.model') IS NULL;

-- Normalize peer session sender identity on waiting_input bodies.
UPDATE waiting_input
SET body = json_set(
  body,
  '$.sender',
  json_object(
    'kind', 'session',
    'sessionId', json_extract(body, '$.sender.sessionId'),
    'title', COALESCE(json_extract(body, '$.sender.title'), json_extract(body, '$.sender.agentTitle'), 'untitled'),
    'model', json_object(
      'id', json_extract(body, '$.sender.modelId'),
      'temperature', NULL,
      'reasoningEffort', NULL
    )
  )
)
WHERE kind = 'user'
  AND json_extract(body, '$.sender.kind') = 'session'
  AND json_type(body, '$.sender.model') IS NULL;

-- Normalize waiting_input selection_change from ModelSettingsPatch to SelectionPatch.
UPDATE waiting_input
SET selection_change = json_set(
  CASE
    WHEN title_change IS NOT NULL THEN json_object('title', title_change)
    ELSE json('{}')
  END,
  '$.model',
  CASE
    WHEN json_type(selection_change, '$.modelId') IS NOT NULL
      AND json_type(selection_change, '$.reasoningEffort') IS NOT NULL
      THEN json_object(
        'id', json_extract(selection_change, '$.modelId'),
        'reasoningEffort', json_extract(selection_change, '$.reasoningEffort')
      )
    WHEN json_type(selection_change, '$.modelId') IS NOT NULL
      THEN json_object('id', json_extract(selection_change, '$.modelId'))
    WHEN json_type(selection_change, '$.reasoningEffort') IS NOT NULL
      THEN json_object('reasoningEffort', json_extract(selection_change, '$.reasoningEffort'))
    ELSE json('{}')
  END
)
WHERE selection_change IS NOT NULL
  AND json_type(selection_change, '$.model') IS NULL
  AND (
    json_type(selection_change, '$.modelId') IS NOT NULL
    OR json_type(selection_change, '$.reasoningEffort') IS NOT NULL
  );

-- Normalize subscription publication author identity to Agent.
UPDATE subscription_publications
SET author = json_object(
  'sessionId', json_extract(author, '$.sessionId'),
  'title', COALESCE(json_extract(author, '$.title'), json_extract(author, '$.agentTitle'), 'untitled'),
  'model', json_object(
    'id', json_extract(author, '$.modelId'),
    'temperature', NULL,
    'reasoningEffort', NULL
  )
)
WHERE json_type(author, '$.model') IS NULL;
