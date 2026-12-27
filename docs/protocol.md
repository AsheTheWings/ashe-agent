# Protocol

Clients talk to AsheAgent over one WebSocket path, `/v1/ws`, in JSON-RPC
2.0 messages. `packages/protocol` defines every message once as an Effect
Schema. [`schemas/protocol.schema.json`](../schemas/protocol.schema.json)
is generated from it for clients in other languages, and accepts and
rejects exactly what the Effect decoders do. Each message's fields are
defined there; this page explains how they fit together.

The protocol is at version 3 and may change incompatibly at any revision
before AsheAgent 1.0.

## Messages

A client sends requests, each with an `id` the server's response repeats.
Ids are strings or integers. A method whose params define no fields, such
as `models.list`, may omit `params`; otherwise `params` is an object.
`ClientRequest` in the JSON Schema lists every method with its `params`,
and the `<method>.result` definitions give each method's result. The
server sends responses, replayable `session.event` notifications,
directed `action.execute` and `action.cancel` notifications, and directed
`client.tool.invoke` and `client.tool.cancel` notifications, together
`ServerMessage`. A response holds either `result` or `error`, and an
error response to a request whose id could not be read has id `null`.

The generated schema and protocol decoder close request envelopes and method
params that define fields. Unknown fields there are invalid. A method whose
params define no fields accepts any object, including one with fields.

## Versions and authentication

A loopback WebSocket connection's first request authenticates it with
`auth.authenticate` carrying an active API token and `protocolVersion: 3`. A
server that does not support the stated version answers with the
`unsupportedVersion` error, whose `data.supportedVersions` lists the versions
it supports (`[3]`). On success, `auth.authenticate` returns:

- `principal`: `{ kind: "token", tokenId, name }`;
- `protocolVersion` and `supportedVersions`;
- `harnessId`: the durable opaque identity of the harness database;
- `serverRevision`: the commit stamped into the running server;
- `capabilities`: a closed object declaring boolean feature flags
  (`clientPrimitives`, `agentDbs`, `sharedMemory`, `stagePath`, `fsComplete`).

[Authentication](authentication.md) covers the rules for a connection's first
message and `Origin` header rejection.

`GET /v1/auth/identity` returns `{ principal, credentialExpiresAt, harnessId }`
(`credentialExpiresAt` is `null` for API tokens and remote principals). Every
loopback HTTP and WebSocket request carrying an `Origin` header receives `403`,
and every path outside `/v1/ws`, `/v1/auth/identity`,
`/v1/content/<sessionId>/<contentId>/<referenceId>`,
`/v1/uploads/<uploadId>/content`, `/v1/browser/<sessionId>/live`, and
`/v1/browser/<sessionId>/vnc`
receives `404`.

`GET /v1/browser/<sessionId>/live` (optional `?stream=focused|grid`,
forwarded only for `screencast`) proxies the session's bound `browserctl`
live-view stream with `Cache-Control: no-store` and upstream
`Content-Type`, returning `404` with `Cache-Control: no-store` when no
browser session is open or `view === "none"`. Closing the client request
(or sending `remote.http.cancel` over the remote tunnel) aborts the
upstream `fetch`. `SessionSummary` and `SessionObservation`
(`session.observe`) carry optional `browserSession: BrowserSessionInfo | null`,
where `BrowserSessionInfo` includes `id`, `provider`, `source`, `view`,
`takeover`, and `canTakeover`, and `BROWSER_SESSION_CHANGED` events carry
`{ browserSession: BrowserSessionInfo | null }` whenever a bound browser
session opens, updates, or closes.

`WS /v1/browser/<sessionId>/vnc` upgrades an authenticated bearer-token
request (without query, fragment, or `Origin` header) and bridges binary/text
RFB frames bidirectionally to the bound `browserctl` session's
`/v1/sessions/<browserctlId>/live/vnc` WebSocket. It returns `404` when no
browser session is open and `409` when interactive takeover is not active.

## Outbound remote protocol

For each enabled entry in `connections`, `ashe-agent serve` opens one
independent outbound WebSocket connection (`wss://`, or `ws://` strictly on
loopback hosts) sending `Authorization: Bearer <connectorToken>`. Every frame
on the connection is a closed Effect schema in `packages/protocol/src/remote.ts`
(exported in [`schemas/protocol.schema.json`](../schemas/protocol.schema.json))
with excess properties rejected:

- **Handshake:** The harness sends `remote.hello` (`remoteVersion: 2`,
  `protocolVersion: 3`, `supportedVersions`, `harnessId`, `serverRevision`,
  `capabilities`). The remote client answers `remote.welcome` (`harnessRecordId`,
  `heartbeatIntervalMs`, `maxFrameBytes >= 65536`) or `remote.rejected`
  (`code: "unauthorized" | "revoked" | "harness_mismatch" |
  "unsupported_version"`, `message`). Effective frame size is the minimum of
  local and remote limits.
- **Liveness:** Peers exchange `remote.ping` and `remote.pong` (`id`, `sentAt`);
  missed pong deadlines tear down half-open connections and trigger bounded
  exponential-backoff reconnects.
- **Single-client JSON-RPC:** Once `remote.welcome` completes, the connection
  binds directly to one `SessionHub` `Connection` and one principal
  `{ kind: "remote", remoteId: welcome.harnessRecordId, label: connectionName,
  connectionName }`. Both peers exchange standard Protocol v3 JSON-RPC 2.0
  messages inside `remote.rpc` (`payload`) frames without stream multiplexing.
  Closing the connection tears down that single client's subscriptions,
  advertised client actions, and `client.registerTitles`/`client.registerTools`
  registrations.
- **Bounded virtual HTTP `GET`:** The remote client sends `remote.http.request`
  (`requestId`, `method: "GET"`, `path` rejecting `#` and rejecting `?`
  except `?stream=focused|grid` on `/v1/browser/<sessionId>/live`), dispatched
  under the same remote principal strictly to `/v1/auth/identity`,
  `/v1/content/<sessionId>/<contentId>/<referenceId>`,
  `/v1/uploads/<uploadId>/content`, and `/v1/browser/<sessionId>/live`
  (returning `404` for every other path and
  `503` beyond `16` concurrent transfers). Each `remote.http.response`
  (`requestId`, `status`, `headers`) streams `remote.http.chunk` (`requestId`,
  `seq`, `dataBase64`, `eof`) frames bounded to
  `min(512 KiB, floor((effectiveMaxFrameBytes - 4096) * 3 / 4))` raw bytes,
  terminating with `eof: true` (including empty and error bodies) unless
  aborted earlier by `remote.http.cancel` (`requestId`, `reason`).
- **Bounded WebSocket tunnel (`remote.ws.*`):** The remote client opens a
  bidirectional VNC tunnel with `remote.ws.open` (`id`, `path` strictly
  matching `/^\/v1\/browser\/[^/?#]+\/vnc$/u`, up to `4` concurrent tunnels).
  The harness connects to the bound session's upstream VNC WebSocket, replies
  with `remote.ws.opened` (`id`) on connect, relays base64 payloads in
  `remote.ws.data` (`id`, `data`, `binary`) chunked to
  `min(256 KiB, floor((effectiveMaxFrameBytes - 4096) * 3 / 4))` raw bytes,
  and closes cleanly with `remote.ws.close` (`id`, optional `code`, `reason`)
  on either side's close, error, or outer tunnel disconnect.
- **Backpressure and pairing:** Total queued outbound bytes on a connection are
  capped at `16 MiB` (closing the connection with `1008` and reconnecting).
  `ashe-agent connect` exchanges `POST <base-url>/v1/remote/pair`
  (`RemotePairRequest` -> `RemotePairResponse`) with a one-time pairing token
  for a connector token, `harnessRecordId`, and `remoteUrl`; see
  [commands](commands.md).

## Methods

A client connects to `/v1/ws`, authenticates with its first request as
the next section explains, and then sends any of these:

- `models.list` gives the configured models, each with its id, display
  name, context limit, max checkpoint window size, declared text, image,
  and native PDF input capabilities, temperature capability and default,
  the reasoning efforts it lists, and its configured effort, plus the
  default model. `titles.list` gives each configured title (plus synthetic
  `untitled`) with its display title, title-file state, `preferredSettings`,
  and `defaultTitle`, as [titles and skills](titles-and-skills.md) explains.
- `session.list` gives every session's summary (including `title`,
  `titleSource`, `agent`, `selection`, `activeSelection`, and remembered
  `titleSettings`), `session.create` starts one from an optional selection,
  and `session.setTitle` sets or clears a session's conversation title with
  source `user`. A selection carries `title`, `model` (`id`, `temperature`,
  `reasoningEffort`), and `maxCheckpointWindowSize`. An omitted model
  applies the title's `preferredSettings` and `defaultModel`; an explicit
  `model: { id: null }` keeps the session durably unconfigured. Explicit
  `null` on `temperature`, `reasoningEffort`, or `maxCheckpointWindowSize`
  uses the model's default.
- `session.subscribe` streams a session's events, as
  [session events](#session-events) explains, and `session.unsubscribe`
  stops them. Passing `replay: "compact"` coalesces persisted streaming deltas
  and elides wholly-discarded provisional model calls, returning the compacted
  events inline in `events` before live notifications begin; `replay: "tail"`
  without `afterSeq` returns only the active or latest abnormal turn inline so
  large idle sessions attach without full event replay.
- `session.input` sends input: without a mode it is steering delivery, and
  with mode `queue` it waits for idle. A caller names the submission with
  `submissionId`; retrying the same identity and payload returns the
  accepted input instead of accepting another, while changing the payload
  is refused. The result carries that receipt. `session.input.receipt`
  resolves an accepted submission's input id and pending, admitted, or
  removed disposition, or reports it not observed.
  [Session input](sessions.md#input) owns admission and lane priority.
  `session.cancel` names the observed `expectedTurnId`; a matching live turn
  is cancelled, while a settled or replaced target reports no-longer-current
  without touching newer execution.
- `session.observe` returns a revision- and cursor-bound snapshot of ordered
  typed pending input, its attachment references and requested selection,
  execution/history eligibility, live session-owned `pendingActions`, and
  validated action-attention facts. Developer pending work is typed, but its
  full content stays in Session.
- `session.items.list` returns bounded pages of canonical `SessionItem` records
  (`user`, `assistant`, `reasoning`, `tool`, `system`, `developer`) in ascending
  order, paging either `"forward"` (default) or `"backward"` from the tail;
  `includeContext` defaults to `false` (omitting `system` and `developer` items)
  and includes them when `true`; `revision` and `cursor` must agree, and a stale
  pair is an explicit conflict. `session.items.get` reads one `SessionItem` by
  `itemId`. `session.turns.list` returns bounded pages of immutable `Turn`
  records under the same revision and cursor rules.
- `diagnostics.checkpointWindows.list` lists the session's checkpoint windows
  with their snapshot counts and latest snapshot ids;
  `diagnostics.checkpointWindows.snapshots` pages successful
  `CheckpointWindowSnapshotSummary` entries (each carrying `byteLength` and
  optionally filtered by `checkpointWindowPosition`); and
  `diagnostics.checkpointWindows.snapshot` reads one full immutable
  `CheckpointWindowSnapshot` by `snapshotId` or generating `modelCallId`.
  `diagnostics.modelCalls.usage` returns stored nullable provider counts for at
  most 100 calls.
- `session.timelines.get` returns the session's exact agent-visible indexed
  secondary timelines and untrimmed primary timeline entries (with
  `createdInCurrentCheckpointWindow`, `resolvedBy`, and `trimmedOpenCount`).
- `session.title.get` returns the active or requested title's display title,
  description, `preferredSettings`, configured instructions (`source`:
  `title`, `global`, `none`, or `refused`), persisted session grants,
  `hasGrants` indicator, and resolved effective permission rules (where
  persisted session grants update matching base rules in place).
- `session.history.inspect` returns a pending-aware mutation scope and target.
  `session.rewind` and `session.fork` require its token and a stable
  `operationId`; `session.history.result` resolves that operation, reports it
  unresolved, or reports it not observed.
- `session.input.update` edits a waiting human input's `text`, optional
  `attachments`, and optional `selection` patch in place;
  `session.input.delete` removes a waiting human input before admission;
  `session.input.reorder` reorders still-waiting human inputs into the given
  `inputIds` admission order (emitting `INPUT_WAITING_REORDERED`);
  and `session.input.sendNow` acts on one waiting human input `inputId`:
  when the session is idle with a frozen pending queue, it starts that
  input immediately (`disposition: "started"`); while a turn runs, it
  promotes a `queue` input to `steer` (`disposition: "promoted"`),
  coalescing it into any existing waiting human `steer` input (updating
  that entry in place, removing the promoted entry, and returning the
  surviving `inputId`).
- `session.retry` retries the latest abnormally ended turn (`failed`,
  `cancelled`, or `interrupted`) on an idle session without injecting a
  continuation developer message, optionally applying a `selection` patch at
  the new turn boundary. It is refused while execution or a context workflow
  is active, or when the latest turn finished normally.
- Selection changes for an existing session travel with `session.input`,
  `session.retry`, or `session.rewind`; there is no picker-only mutation RPC.
  A change applies at the next turn boundary.
- `actions.list` gives each registered action's name, description, and
  argument and result JSON schemas. `client.setActions` replaces the
  authenticated connection's advertised support with a list of declared
  names; disconnecting discards it.
- `action.complete` settles the live client action `actionId` in `sessionId`
  with its declared `result`. Session-owned actions (`questions.answer`,
  `permission.decide`) may be completed by any authenticated owner connection
  (subscribed or stateless), and an invalid result returns `invalidParams`
  without closing the pending action. Stale, duplicate, and cross-session
  completions fail without settling the action.
- `client.registerTitles` registers dynamic titles (`providerId`, `titles` with
  `key`, `title`, `description`, `instructions`, and `toolsets`) for an
  authenticated owner Harness Client, superseding stale registrations on
  reconnect with the same `providerId`, refusing collisions with another active
  `providerId` or `untitled`, and persisting immutable snapshots in
  `session_title_snapshots` so offline providers preserve session continuity
  ([titles and skills](titles-and-skills.md#harness-client-registered-titles)).
- `client.registerTools` registers namespaced tools (`providerId`, `namespace`,
  `permission`, `toolset`, optional `codemode` defaulting to `false`, and
  `tools` with JSON Schema Draft 2020-12 `inputSchema`, optional `subjectField`,
  and optional `extraPermissions`) for an authenticated owner Harness Client.
  When `codemode` is `true`, the namespace is routed through Code Mode
  (`execute`) and scoped by `toolset` in both the Code Mode catalog and
  runtime. Authorized calls dispatch to the owning connection via
  `client.tool.invoke`, settle via `client.tool.respond` (bounded to 1 MiB), and
  honor cancellation and budgets via `client.tool.cancel`
  ([tools](tools.md#harness-client-registered-tools)).
- `session.notify` enqueues a bounded, rate-limited, idempotent developer
  notification component (`sessionId`, `notificationId`, `heading`, `body`,
  optional `source`) into `waiting_input` (`trigger: "notification"`), waking an
  idle session.
- `content.store` validates a raster image (`PNG`, `JPEG`, `GIF`, `WebP`) with
  optional opaque JSON `metadata` (up to 4 KiB) for `sessionId` and returns a
  unique per-store `storedContentId` distinct from the blob SHA-256 for
  session-scoped `![alt](content://<storedContentId>)` Markdown embedding and
  `GET /v1/content/<sessionId>/<contentId>/<storedContentId>` retrieval
  ([content](content.md#agent-rendered-images-and-contentstore)).
- `session.history.inspect` returns the boundary target and a
  harness-issued confirmation scope covering the retained-history
  revision, pending input and current eligibility. `session.fork` copies
  a settled prefix through the fork point `runId`, or the latest settled
  point, and `session.rewind` removes the rewind point `runId` and every
  later turn, then reruns its user messages or the given `text`; both
  require that scope and a caller-owned `operationId`, and refuse a stale
  confirmation. `session.history.result` resolves an operation's durable
  result independently of the transport, reporting an unresolved
  acknowledgement explicitly.
- `session.items.list`, `session.items.get`, and `session.turns.list` expose
  the session's canonical immutable `SessionItem` (`user`, `assistant`,
  `reasoning`, `tool`, `system`, `developer`, each with stable `id`, `turnId`,
  `position`, `createdAt`, `authorship`, `ownership`, and structured parts) and
  `Turn` history in bounded cursor pages under one history revision. A stale
  revision, a cursor without its revision, or a cursor of another collection
  fails explicitly.
- `diagnostics.checkpointWindows.list`, `diagnostics.checkpointWindows.snapshots`,
  and `diagnostics.checkpointWindows.snapshot` expose checkpoint windows and
  their retained `CheckpointWindowSnapshot` forensics (resolving a full snapshot
  by `snapshotId` or generating `modelCallId`, carrying ordered snapshot items,
  offered tool definitions, and measurement).
- `diagnostics.modelCalls.usage` returns stored nullable provider input, output,
  total, reasoning, and cached token counts by `modelCallId`, separately from
  the snapshot measurement. Missing counts stay null and are never estimated.
- `session.observe` returns a coherent cursor-bound owner snapshot: the
  ordered pending user and developer input with requested selection patches
  and attachment references, active execution (`activeWorkflow`: `"none"` or
  `"context_management"`), retry eligibility (`canRetry` and `retryReason`),
  rewind and fork eligibility, restore state, selection, current
  `checkpointWindow` state (`position`, `checkpointWindowSize`,
  `maxCheckpointWindowSize`, `reserve`, `latestSnapshotId`), aggregated
  lifetime session `providerUsage` across retained and rewound model calls
  starting from the copied prefix on fork (`inputTokens`, `outputTokens`,
  `reasoningTokens`, `cachedTokens`, `cacheMeasuredInputTokens`, each nullable,
  plus `modelCalls` and `rewindCount`), live session-owned
  `pendingActions`, and validated live attention hints. `OBSERVATION_CHANGED`
  names its canonical revision; any session event is an invalidation, and the
  snapshot itself creates no model input or agent wakeup.
- `session.grants.list` returns persisted always-approval rules for a
  session across title scopes, `session.grants.revoke` removes one grant
  by `title` and `position`, and `session.grants.clear` removes all of one
  title's rules. `session.access.get` returns the active title's
  `SessionAccessSnapshot` across tool `namespaces` (`direct` or `codemode`,
  permissions, effective action, override flag, optional `subRules`, and
  optional MCP `health`), secondary `capabilities` (respecting `explicitAsk`),
  and discovered `skills`. `session.permission.set` upserts session-scoped
  `allow`/`ask`/`deny` overrides for the active title, emits
  `SESSION_PERMISSIONS_CHANGED`, and returns the updated snapshot.
  `session.permission.reset` removes overrides for the given `permissions` (or
  all overrides for the active title when omitted), emits
  `SESSION_PERMISSIONS_CHANGED`, and returns the updated snapshot.
- `fs.complete` returns host or workspace file and directory completions for a
  query (`/` and `~/` list immediate directory children and work without a
  `sessionId`; workspace-relative queries walk the session directory under
  bounded entry/time limits with basename-priority fuzzy ranking).
- `browser.takeover.start` and `browser.takeover.release` take `{ sessionId }`,
  toggle interactive human takeover on the session's bound `browserctl`
  session via `POST /v1/sessions/<id>/takeover` and
  `POST /v1/sessions/<id>/takeover/release`, update `takeover` state, emit
  `BROWSER_SESSION_CHANGED`, and return `{ browserSession }`.

`GET /v1/auth/identity` accepts an active API token in an
`Authorization: Bearer` header on loopback (or runs under the connection's
remote principal over virtual HTTP). It returns
`{ principal, credentialExpiresAt: null, harnessId }`, where `harnessId` is the
durable opaque identity of the retained harness database. Responses use
`Cache-Control: no-store`, accept no token in the URL, and loopback requests
carrying an `Origin` header receive `403`.

`GET /v1/content/<sessionId>/<contentId>/<referenceId>` returns one
retained original after the same bearer validation (or virtual HTTP dispatch).
A missing identity returns `404` and an unavailable representation returns
`409`. Successful originals always use `Content-Disposition: attachment`,
`X-Content-Type-Options: nosniff`, and
`Content-Security-Policy: default-src 'none'; sandbox`, including unknown
and active-looking MIME types, and are never cached.

`GET /v1/uploads/<uploadId>/content` returns one staged upload's original
bytes for the authenticated owner (`token:<tokenId>` or `remote:<connectionName>:<harnessRecordId>`) that
staged it, using the same `Cache-Control: no-store`,
`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and
sandbox CSP headers; unknown or foreign uploads return `404`.

[Sessions](sessions.md) explains turns, input, fork, and rewind in full.

## Uploads

An authenticated owner stages an attachment with `upload.create`,
`upload.status`, `upload.append`, and `upload.finalize`, or directly from a
host or workspace file path with `upload.stagePath`. Creation records
a draft id, filename, media type, and declared size. Appends carry standard
base64 chunks at explicit offsets; repeating an already stored offset
returns the same progress, while gaps and conflicting chunks fail.
Finalization verifies the declared size and SHA-256 digest. `upload.stagePath`
accepts a `draftId`, optional `sessionId`, and host or workspace path, stages
supported non-text files (raster images, PDFs, and non-text office/ebook
documents) directly on the server with `sourcePath` recorded on the returned
`RetainedAttachmentRef`, and reports `not_attachable` or `rejected` otherwise.
An `assistant` `SessionItem` may also carry `media` parts with a `source`
string naming the local Markdown image destination snapshotted on commit.

The upload id remains stable across disconnects. Unclaimed staging belongs
to its draft and expires after its configured lifetime or owner quota.
Passing a finalized retained-attachment reference to `session.input`,
`session.message`, or rewind claims the original for that input's durable
ownership before staging expiry can remove it.

A large tool observation can also retain a producer capture beside the
session. `content.capture` reads one bounded chunk by session, entry and
content identity; the entry's typed `captures` metadata distinguishes the
retained capture from the model preview and any capture loss. Raw paths,
foreign entries and removed entries are not accepted.

## Client actions

Client actions (`questions.answer`, `permission.decide`) are session-owned
owner actions declared by the server and advertised by clients with
`client.setActions`:

When a tool opens one, the server records it on the session, emits
`ACTION_ASSIGNED` and `ACTION_ATTENTION` (`needsHumanInput: true`), exposes it
in `session.observe().pendingActions`, and sends `action.execute` with the
action id, name, session id, and arguments to every authenticated connection
currently subscribed to the session and supporting that name. A capable
connection that subscribes or advertises the action while it is open receives
`action.execute` immediately after its `session.subscribe` or
`client.setActions` response. Pending actions survive client disconnects and
remain open inside the running turn until settled, cancelled, or bounded by the
tool budget. Any authenticated owner connection—subscribed or stateless—may
settle an open action once through `action.complete`; valid settlement
completes the action, broadcasts `action.cancel` to other capable subscribers,
emits `ACTION_SETTLED`, and clears `ACTION_ATTENTION`. An invalid result fails
with `invalidParams` without closing the pending action; duplicate,
cross-session, or already-settled completions fail with `alreadyResolved` or
`conflict`.

`ACTION_ASSIGNED` and `ACTION_SETTLED` are ordinary session observations.
Settlement outcomes are `completed`, `canceled`, `timedOut`, or `failed`.

Any authenticated owner connection may update a live session-owned action's
human-interaction hint with `action.reportInteraction` and `needsHumanInput`,
publishing `ACTION_ATTENTION` to owner observers. Terminal settlement and turn
cancellation clear the hint. The report creates no UserTurn, developer
notification, model input, or completion.

[Model context](model-context.md#questions) owns question arguments and
results; [permissions](permissions.md) owns permission decisions.

## Session events

A session's history is a sequence of events, numbered by `seq` from 1 and
never reusing a number. `session.subscribe` streams the persisted events
after `afterSeq`, then live events. Each `session.event` notification
carries one event under `event`, inside an envelope of `sessionId`, `seq`,
and `timestamp` in milliseconds since the Unix epoch.

Turn and item lifecycles use canonical Protocol v3 events alongside session
coordination events:

| Event | Meaning |
| --- | --- |
| `SESSION_CREATED` | The session's first event: its `sessionDir`, selection (`title`, `model`, `maxCheckpointWindowSize`), and fork source. |
| `SESSION_TITLE_UPDATED` | The session's `title` (nullable) and `titleSource` (`auto`, `agent`, or `user`) changed. |
| `SELECTION_CHANGED` | A new immutable applied selection revision, with its `title`, `model` (`id`, `temperature`, `reasoningEffort`), `maxCheckpointWindowSize`, and revision id. |
| `CHECKPOINT_WINDOW_SEEDED` | A checkpoint window's construction, with its `checkpointWindow` position and each seed component's type, heading, and text; `runId` is null for the first window and names the workflow run that built a later one. |
| `INPUT_WAITING` | A message stored as waiting input, with its id, text, mode, and sender: the user or the session whose agent submitted it. |
| `INPUT_WAITING_UPDATED` | A waiting human input was edited, coalesced, or promoted, carrying its updated `inputId`, `text`, `mode`, attachments, and selection. |
| `INPUT_WAITING_REMOVED` | A waiting human input was deleted before admission, naming its `inputId`. |
| `INPUT_WAITING_REORDERED` | Waiting human inputs were reordered into the named `inputIds` admission order. |
| `OBSERVATION_CHANGED` | The canonical pending/history/eligibility revision changed; reread `session.observe`. |
| `ACTION_ATTENTION` | A live client action signaled or cleared its human-interaction need, with its action, name, and AgentTurn. |
| `TURN_STARTED` | A turn started, carrying `runId`, immutable `selection`, `selectionRevision`, `cause`, `membership`, and `userMessageIds`. |
| `TURN_FINISHED` | A turn settled cleanly (`outcome: { type: "success" }` or `{ type: "cancelled" }`), carrying `runId` and `outcome`. |
| `TURN_ERROR` | A turn ended in failure, carrying `runId`, `code`, and `message`. |
| `TURN_INTERRUPTED` | A turn the server was still running when it stopped, carrying `runId`. |
| `ITEM_STARTED` | A provisional streaming item opened before SQLite commitment, carrying `item: ProvisionalSessionItem` (`position: null`, stable `id`, `turnId`, and `modelCallId`). |
| `ITEM_DELTA` | An incremental streaming delta for an open provisional item (`itemId`, `modelCallId`, `field: "text" \| "reasoning" \| "tool_args"`, `delta`). |
| `ITEM_COMPLETED` | A committed `SessionItem` (`user`, `assistant`, `reasoning`, `tool`, `system`, `developer`) with non-null `position`, matching `session.items.list` and `session.items.get`. |
| `SESSION_ERROR` | An error that ends nothing, such as unreadable user instructions, with a code, a message, and the run it arose in. |
| `TIMELINE_ENTRY` | A timeline entry recorded in a run: its number, kind, fields, and for a `done` entry the entries it resolves. |
| `WORKFLOW_STARTED` | A session workflow started (`workflow: "context_management"`), with its trigger (`threshold` when the reserve ran short, `limit` at the context limit) and `runId`. |
| `TOOL_RESULTS_CLEARED` | A context management clearing, its attempt from 1 to 3, and the estimated tokens it freed. |
| `VALIDATION_FAILED` | A context management check of `research/` and `timelines-draft/` found violations, with its attempt and each violation. |
| `CHECKPOINT_WINDOW_FAILED` | Context management could not build the next checkpoint window, and the session keeps its current one. |
| `ACTION_ASSIGNED` | A live client action opened on the session (session-owned or assigned to a capable connection), with its action id and name. |
| `ACTION_SETTLED` | That action's one terminal outcome. |
| `QUESTIONS_ASKED` | A `context_ask_question` call's question set, with its id, the tool call, the questions, and `feedback` on the session's previous set. |
| `QUESTIONS_ANSWERED` | The first answer to a question set, with its sender. |
| `MODEL_CALL_STARTED` | A model-call attempt whose streamed content remains provisional. |
| `MODEL_CALL_COMMITTED` | Whole-response success made the attempt's content and checkpoint window snapshot (`snapshotId`) durable. |
| `MODEL_CALL_DISCARDED` | A failed, cancelled, or interrupted attempt whose provisional output clients must discard. |
| `SESSION_REWOUND` | A rewind removed every event from `firstRemovedSeq` on. |
| `TOOL_EXECUTION_STARTED` | The server started running a tool call. |
| `PROGRAM_CALL_FINISHED` | A tool call made by the code mode program of an `execute` call ended. |
| `PERMISSION_REQUESTED`, `PERMISSION_RESOLVED`, `PERMISSION_WITHDRAWN` | A tool call waiting for an answer, and its end. |
| `SESSION_PERMISSIONS_CHANGED` | Session-scoped permission overrides or grants changed or were reset (payload `{}`). |

`TURN_STARTED` carries the turn's `runId`, immutable `selection`,
`selectionRevision`, `cause`, `membership`, and `userMessageIds`.
`membership` is the ordered content identities admitted with the UserTurn,
and `userMessageIds` holds the user messages its starting input carries.
The cause is `continuation` for the turn that starts a checkpoint window
after a context management workflow, `retry` for one started by `session.retry`, `user`
for one whose starting input holds a user message, and `notification` for
one a developer message started on its own, such as a timelines restored
component.

A user message is waiting from its `INPUT_WAITING` until its admitted
`ITEM_COMPLETED` (`kind: "user"`). A context workflow holds the messages that
arrive during it, so they stay waiting until its continuation turn admits them.

A client applying `SESSION_REWOUND` drops its events numbered
`firstRemovedSeq` and later before it applies the events after it. The
server also deletes the `INPUT_WAITING` events of the messages the
removed runs received, so a client drops those too, wherever they are
numbered; the rerun's messages wait again under new ids.
[Sessions](sessions.md) explains how inputs, turns, fork, and rewind
produce these events.

## Errors

Error responses use JSON-RPC 2.0's codes for malformed messages, unknown
methods, and invalid params, and codes from -32000 down for the protocol's
own errors. `ErrorCode` in `packages/protocol/src/jsonrpc.ts` names them.
