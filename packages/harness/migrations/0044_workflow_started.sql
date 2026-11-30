-- Normalize persisted session event records for the ContextManagement workflow
-- and checkpointWindow event fields.
UPDATE events
SET body = json_set(
  json_replace(body, '$.type', 'WORKFLOW_STARTED'),
  '$.workflow', 'context_management'
)
WHERE json_extract(body, '$.type') = 'CONTEXT_TURN_STARTED';

UPDATE events
SET body = json_remove(
  json_set(body, '$.checkpointWindow', json_extract(body, '$.window')),
  '$.window'
)
WHERE json_extract(body, '$.type') = 'CHECKPOINT_WINDOW_SEEDED'
  AND json_extract(body, '$.window') IS NOT NULL;
