-- Rename persisted event fields to selectionRevision and snapshotId.

UPDATE events
SET body = json_remove(
  json_set(body, '$.selectionRevision', json_extract(body, '$.settingsRevision')),
  '$.settingsRevision'
)
WHERE json_extract(body, '$.type') = 'RUN_STARTED'
  AND json_type(body, '$.settingsRevision') IS NOT NULL
  AND json_type(body, '$.selectionRevision') IS NULL;

UPDATE events
SET body = json_remove(
  json_set(body, '$.selectionRevision', json_extract(body, '$.settingsRevisionId')),
  '$.settingsRevisionId'
)
WHERE json_extract(body, '$.type') = 'SELECTION_CHANGED'
  AND json_type(body, '$.settingsRevisionId') IS NOT NULL
  AND json_type(body, '$.selectionRevision') IS NULL;

UPDATE events
SET body = json_remove(
  json_set(body, '$.snapshotId', json_extract(body, '$.inputBoundaryId')),
  '$.inputBoundaryId'
)
WHERE json_extract(body, '$.type') = 'MODEL_CALL_COMMITTED'
  AND json_type(body, '$.inputBoundaryId') IS NOT NULL
  AND json_type(body, '$.snapshotId') IS NULL;
