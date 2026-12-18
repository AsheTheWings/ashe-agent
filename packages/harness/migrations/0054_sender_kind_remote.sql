-- Normalize persisted Protocol v2 relay sender objects across events, contents, and
-- waiting_input into Protocol v3 remote senders.

UPDATE events
SET body = json_set(
  body,
  '$.sender',
  CASE
    WHEN json_extract(body, '$.sender.connectionName') IS NOT NULL THEN json_object(
      'kind', 'remote',
      'remoteId', json_extract(body, '$.sender.relayId'),
      'connectionName', json_extract(body, '$.sender.connectionName'),
      'label', json_extract(body, '$.sender.label')
    )
    ELSE json_object(
      'kind', 'remote',
      'remoteId', json_extract(body, '$.sender.relayId'),
      'label', json_extract(body, '$.sender.label')
    )
  END
)
WHERE json_extract(body, '$.sender.kind') = 'relay';

UPDATE contents
SET data = CAST(
  json_set(
    CAST(data AS TEXT),
    '$.sender',
    CASE
      WHEN json_extract(CAST(data AS TEXT), '$.sender.connectionName') IS NOT NULL THEN json_object(
        'kind', 'remote',
        'remoteId', json_extract(CAST(data AS TEXT), '$.sender.relayId'),
        'connectionName', json_extract(CAST(data AS TEXT), '$.sender.connectionName'),
        'label', json_extract(CAST(data AS TEXT), '$.sender.label')
      )
      ELSE json_object(
        'kind', 'remote',
        'remoteId', json_extract(CAST(data AS TEXT), '$.sender.relayId'),
        'label', json_extract(CAST(data AS TEXT), '$.sender.label')
      )
    END
  ) AS BLOB
)
WHERE format = 'application/json'
  AND json_valid(CAST(data AS TEXT))
  AND json_extract(CAST(data AS TEXT), '$.kind') = 'user'
  AND json_extract(CAST(data AS TEXT), '$.sender.kind') = 'relay';

UPDATE waiting_input
SET body = json_set(
  body,
  '$.sender',
  CASE
    WHEN json_extract(body, '$.sender.connectionName') IS NOT NULL THEN json_object(
      'kind', 'remote',
      'remoteId', json_extract(body, '$.sender.relayId'),
      'connectionName', json_extract(body, '$.sender.connectionName'),
      'label', json_extract(body, '$.sender.label')
    )
    ELSE json_object(
      'kind', 'remote',
      'remoteId', json_extract(body, '$.sender.relayId'),
      'label', json_extract(body, '$.sender.label')
    )
  END
)
WHERE kind = 'user'
  AND json_extract(body, '$.sender.kind') = 'relay';
