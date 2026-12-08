-- Copy each compaction entry's latest text, window position, and prompt
-- revision onto `timeline_entries` before removing the chat-boundary tables
-- and the retired `TIMELINE_ENTRY_REPLACED` event.

UPDATE timeline_entries
SET
  fields = json_object(
    'Text',
    (
      SELECT c.text
      FROM compaction_texts c
      WHERE c.session_id = timeline_entries.session_id AND c.number = timeline_entries.number
      ORDER BY c.position DESC
      LIMIT 1
    )
  ),
  window_position = (
    SELECT c.window_position
    FROM compaction_texts c
    WHERE c.session_id = timeline_entries.session_id AND c.number = timeline_entries.number
    ORDER BY c.position DESC
    LIMIT 1
  ),
  prompt_revision = (
    SELECT c.prompt_revision
    FROM compaction_texts c
    WHERE c.session_id = timeline_entries.session_id AND c.number = timeline_entries.number
    ORDER BY c.position DESC
    LIMIT 1
  )
WHERE kind = 'compaction'
  AND EXISTS (
    SELECT 1
    FROM compaction_texts c
    WHERE c.session_id = timeline_entries.session_id AND c.number = timeline_entries.number
  );

DELETE FROM events WHERE json_extract(body, '$.type') = 'TIMELINE_ENTRY_REPLACED';

DROP TABLE compaction_texts;
DROP TABLE chat_boundary_closings;
DROP TABLE chat_boundaries;
