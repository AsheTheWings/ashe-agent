-- Normalize persisted browser-login sender objects across events, contents, and waiting_input
-- into protocol v2 relay senders, then drop the unused browser login tables.

UPDATE events
SET body = json_set(
  body,
  '$.sender',
  json_object(
    'kind', 'relay',
    'relayId', json_extract(body, '$.sender.loginId'),
    'label', 'browser'
  )
)
WHERE json_extract(body, '$.sender.kind') = 'login';

UPDATE contents
SET data = CAST(
  json_set(
    CAST(data AS TEXT),
    '$.sender',
    json_object(
      'kind', 'relay',
      'relayId', json_extract(CAST(data AS TEXT), '$.sender.loginId'),
      'label', 'browser'
    )
  ) AS BLOB
)
WHERE format = 'application/json'
  AND json_valid(CAST(data AS TEXT))
  AND json_extract(CAST(data AS TEXT), '$.kind') = 'user'
  AND json_extract(CAST(data AS TEXT), '$.sender.kind') = 'login';

UPDATE waiting_input
SET body = json_set(
  body,
  '$.sender',
  json_object(
    'kind', 'relay',
    'relayId', json_extract(body, '$.sender.loginId'),
    'label', 'browser'
  )
)
WHERE kind = 'user'
  AND json_extract(body, '$.sender.kind') = 'login';

DROP TABLE access_tokens;
DROP TABLE refresh_tokens;
DROP TABLE logins;
