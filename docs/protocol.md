# Protocol

Clients talk to AsheAgent over one WebSocket path, `/v1/ws`, in JSON-RPC
2.0 messages. `packages/protocol` defines every message once as an Effect
Schema. [`schemas/protocol.schema.json`](../schemas/protocol.schema.json)
is generated from it for clients in other languages, and accepts and
rejects exactly what the Effect decoders do. Each message's fields are
defined there; this page explains how they fit together.

The protocol is at version 1 and may change incompatibly at any revision
before AsheAgent 1.0.

## Messages

A client sends requests, each with an `id` the server's response repeats.
Ids are strings or integers. A method whose params define no fields, such
as `models.list`, may omit `params`; otherwise `params` is an object.
`ClientRequest` in the JSON Schema lists every method with its `params`,
and the `<method>.result` definitions give each method's result. The
server sends responses, replayable `session.event` notifications, and
directed `action.execute` and `action.cancel` notifications, together
`ServerMessage`. A response holds either `result` or `error`, and an
error response to a request whose id could not be read has id `null`.

The generated schema and protocol decoder close request envelopes and method
params that define fields. Unknown fields there are invalid. A method whose
params define no fields accepts any object, including one with fields.

## Versions and authentication

A connection's first request authenticates it and states the client's
protocol version, a positive integer; this package describes version 1.
The request is `auth.exchange` with a one-time sign-in code and verifier, `auth.refresh` with a
refresh token, or `auth.authenticate` with an access token or an API
token. A server that does not support the stated version answers with the
`unsupportedVersion` error, whose `data.supportedVersions` lists the
versions it does support. [Authentication](authentication.md) covers the
rules for a connection's first message.

`GET /v1/auth/identity` returns the authenticated principal, the
credential's actual `credentialExpiresAt` (explicitly null for a
non-expiring API token), and the harness database's durable opaque
`harnessId`. The web backend validates current credentials through this
endpoint before shared reads and mutations; it never trusts a URL, a
session id, or a previously authenticated socket as installation identity.

## HTTP sign-in endpoints

The same listener answers `GET /v1/auth/methods` with `{"github": boolean, "password": boolean}`
for configured origins, `GET /v1/auth/github/start` with the client's
`origin` and S256 `challenge`, `GET /v1/auth/github/callback` with
GitHub's `state` and `code` or `error`, and, in development when a password
file is configured, `POST /v1/auth/password/exchange` with `origin`,
`challenge`, and `password`. GitHub sign-in returns a one-time code in the
client's URL fragment and password sign-in returns it as JSON. The client
removes any fragment before opening `/v1/ws`, then sends `auth.exchange` with
`code`, `verifier`, and `protocolVersion`. Its result is the same token
pair as `auth.refresh`. [Authentication](authentication.md) owns the flow's
validation, time limits, and failures. Every other path receives 404.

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
- `session.semantics.page` returns bounded pages of `turns` or typed `entries`
  in ascending order, paging either `"forward"` (default) or `"backward"` from
  the tail; `revision` and `cursor` must agree, and a stale pair is an explicit
  conflict. `session.semantics.body` reads one omitted entry body.
- `session.checkpointWindows.list` lists the session's checkpoint windows with
  their snapshot counts and latest snapshot ids;
  `session.checkpointWindows.snapshots` pages successful
  `CheckpointWindowSnapshotSummary` entries (optionally filtered by
  `checkpointWindowPosition`); and `session.checkpointWindows.snapshot` reads
  one full immutable `CheckpointWindowSnapshot` by `snapshotId` or generating
  `modelCallId`. `session.modelCalls.usage` returns stored nullable provider
  counts for at most 100 calls.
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
  without closing the pending action. Connection-owned actions
  (`artifact.interact`) accept completion only from their assigned connection
  (`conflict` otherwise), and an invalid result returns `invalidParams` and
  settles the action as `failed`. Stale, duplicate, and cross-session
  completions fail without settling the action.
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
- `session.semantics` returns the session's immutable turns, canonical
  semantic entries (`system-message`, `developer-message`, `user-message`,
  `agent-message`, `agent-thought`, `agent-tool`), and every successful
  `CheckpointWindowSnapshot` under `snapshots`. Each snapshot carries its
  ordered semantic items (including synthesized `transcript` and `attachments`
  developer components, cleared-result state, and projected media), offered
  tool definitions, and measurement, so an owner client can inspect the
  session's checkpoint window snapshots without database access or presentation
  assumptions.
- `session.semantics.page` reads `turns` or typed `entries` in bounded cursor
  pages under one history revision. A stale revision, a cursor without its
  revision, or a cursor of another collection fails explicitly. An entry whose
  retained body exceeds the inline bound carries a body reference;
  `session.semantics.body` reads the full immutable body. The page result also
  names the latest successful snapshot (`latestCheckpointWindowSnapshotId`).
- `session.checkpointWindows.list`, `session.checkpointWindows.snapshots`, and
  `session.checkpointWindows.snapshot` expose checkpoint windows and their
  retained snapshots (resolving a full snapshot by `snapshotId` or generating
  `modelCallId`).
- `session.modelCalls.usage` returns stored nullable provider input,
  output, total, reasoning, and cached token counts by `modelCallId`,
  separately from the snapshot measurement. Missing counts stay null and are
  never estimated.
- `session.observe` returns a coherent cursor-bound owner snapshot: the
  ordered pending user and developer input with requested selection patches
  and attachment references, active execution (`activeWorkflow`: `"none"` or
  `"context_management"`), retry eligibility (`canRetry` and `retryReason`),
  rewind and fork eligibility, restore state, selection, current
  `checkpointWindow` state (`position`, `checkpointWindowSize`,
  `maxCheckpointWindowSize`, `reserve`, `latestSnapshotId`), aggregated
  session `providerUsage` (`inputTokens`, `outputTokens`,
  `reasoningTokens`, `cachedTokens`, each nullable), live session-owned
  `pendingActions`, and validated live attention hints. `OBSERVATION_CHANGED`
  names its canonical revision; any session event is an invalidation, and the
  snapshot itself creates no model input or agent wakeup.
- `session.grants.list` returns persisted always-approval rules for a
  session across title scopes, `session.grants.revoke` removes one grant
  by `title` and `position`, and `session.grants.clear` removes all of one
  title's rules.
- `fs.complete` returns host or workspace file and directory completions for a
  query (`/` and `~/` list immediate directory children and work without a
  `sessionId`; workspace-relative queries walk the session directory under
  bounded entry/time limits with basename-priority fuzzy ranking).
- `artifact.list`, `artifact.get`, `artifact.state.set`,
  `artifact.event.emit`, `artifact.link`, `artifact.unlink`,
  `artifact.delete`, `session.window.get`, and `session.window.set` manage
  owner-scoped interactive app artifacts, durable JSON state with optimistic
  `stateVersion`, rate-limited wake-up events submitted into session input,
  session links, and monotonically versioned Secondary Window state
  (`{ kind: "app", artifactId }` or `{ kind: "document", contentId,
  referenceId, title, mediaType }`). See [artifacts](artifacts.md).

`GET /v1/auth/identity` accepts an access or API credential in an
`Authorization: Bearer` header. It returns
`{ principal, credentialExpiresAt, harnessId }`; an access token reports its
actual expiry, an API token reports null, and `harnessId` is the durable
opaque identity of the retained harness database. Responses use `Cache-Control:
no-store`, accept no token in the URL, and enforce the configured browser
origins.

`GET /v1/content/<sessionId>/<contentId>/<referenceId>` returns one
retained original after the same bearer validation. A missing identity
returns 404 and an unavailable representation returns 409. Successful
originals always use `Content-Disposition: attachment`,
`X-Content-Type-Options: nosniff`, and
`Content-Security-Policy: default-src 'none'; sandbox`, including unknown
and active-looking MIME types. Browser access follows the configured
origin policy and is never cached.

`GET /v1/uploads/<uploadId>/content` returns one staged upload's original
bytes for the authenticated owner that staged it, using the same bearer
validation, origin policy, `Cache-Control: no-store`, `Content-Disposition:
attachment`, `X-Content-Type-Options: nosniff`, and sandbox CSP headers;
unknown or foreign uploads return 404.

`GET /v1/artifacts/<artifactId>/revisions/<revision>/bundle` (with `OPTIONS`
CORS preflight returning `Access-Control-Allow-Methods: GET`,
`Access-Control-Allow-Headers: Authorization`, and `Vary: Origin,
Authorization` for configured origins) returns one compiled custom app ESM
bundle after the same bearer validation and origin check, with
`Cache-Control: no-store`, `Vary: Origin, Authorization`,
`X-Content-Type-Options: nosniff`, `Content-Disposition: attachment`, and
`Content-Security-Policy: default-src 'none'; sandbox`; unknown artifact or
revision ids return 404.

[Sessions](sessions.md) explains turns, input, fork, and rewind in full.

## Built-in web-state protocol

The built-in web backend has a second WebSocket path, `/v1/web-state`,
separate from the harness execution socket. Its version 1 messages are a
closed shared format in `packages/web/src/shared/web-state.ts`:

- the first message is `web.authenticate` with an access credential and
  protocol version; credential-bearing URLs are not accepted;
- `web.command` carries an `organization.set`, `read.set`, `file.manual`,
  or `undo` command with a caller-owned `operationId`;
- `web.snapshot` returns a consistent revision and every organization row;
  `web.update` carries a revision and changed rows; `web.receipt` reports
  `confirmed`, `rejected`, or `uncertain` for one operation;
- `web.operation` reconciles a lost acknowledgement without reapplying it.

`organization.set` patches independent fields; same-field changes follow
server acceptance order, and conditional undo refuses when a later change
replaced the value. `read.set` marks unread with a generation increment and
accepts mark-read only under the current generation. `file.manual` requires
fresh reconciled quiescence. The backend validates the presented access
credential online for every command and sends a replacement access token
through another `web.authenticate` on the same socket only for the same
principal and bound harness.

A revision gap makes the client request a snapshot. Unknown operations
stay explicit; mutations remain disabled until their receipt is
reconciled. A different `harnessId` at the same or reconfigured endpoint
refuses access without rewriting the store's binding.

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
An `agent-message` semantic entry may also carry `media` parts with a `source`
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

Client actions have two ownership modes, declared by the server and
advertised by clients with `client.setActions`:

- **Session-owned owner actions** (`questions.answer`, `permission.decide`):
  When a tool opens one, the server records it on the session, emits
  `ACTION_ASSIGNED` and `ACTION_ATTENTION` (`needsHumanInput: true`),
  exposes it in `session.observe().pendingActions`, and sends
  `action.execute` with the action id, name, session id, and arguments to
  every authenticated connection currently subscribed to the session and
  supporting that name. A capable connection that subscribes or advertises
  the action while it is open receives `action.execute` immediately after
  its `session.subscribe` or `client.setActions` response. Pending actions
  survive client disconnects and remain open inside the running turn until
  settled, cancelled, or bounded by the tool budget. Any authenticated
  owner connection—subscribed or stateless—may settle an open action once
  through `action.complete`; valid settlement completes the action,
  broadcasts `action.cancel` to other capable subscribers, emits
  `ACTION_SETTLED`, and clears `ACTION_ATTENTION`. An invalid result fails
  with `invalidParams` without closing the pending action; duplicate,
  cross-session, or already-settled completions fail with `alreadyResolved`
  or `conflict`.
- **Connection-owned live artifact commands** (`artifact.interact`):
  Clients dynamically advertise `artifact.interact` only while a custom app
  iframe is mounted and ready. For each invocation, the server selects the
  authenticated connection subscribed to the session whose server-recorded
  subscription is newest among those supporting `artifact.interact` and
  sends `action.execute` exclusively to that executor (never broadcast,
  replayed, or exposed in `session.observe().pendingActions`). Only that
  assigned connection may complete or report interaction for it; dropping
  that connection settles the action as `disconnected`.

`ACTION_ASSIGNED` and `ACTION_SETTLED` are ordinary session observations.
Settlement outcomes are `completed`, `canceled`, `timedOut`, `disconnected`
(for connection-owned actions), or `failed`.

Any authenticated owner connection may update a live session-owned action's
human-interaction hint with `action.reportInteraction` and
`needsHumanInput` (connection-owned actions accept reports only from their
assigned executor), publishing `ACTION_ATTENTION` to owner observers.
Terminal settlement and turn cancellation clear the hint. The report creates
no UserTurn, developer notification, model input, or completion.

[Model context](model-context.md#questions) owns question arguments and
results; [permissions](permissions.md) owns permission decisions;
[artifacts](artifacts.md#sandboxed-iframe-host-and-bridge) owns
`artifact.interact` arguments and its closed `ArtifactInteractActionResult`.

## Session events

A session's history is a sequence of events, numbered by `seq` from 1 and
never reusing a number. `session.subscribe` streams the persisted events
after `afterSeq`, then live events. Each `session.event` notification
carries one event under `event`, inside an envelope of `sessionId`, `seq`,
and `timestamp` in milliseconds since the Unix epoch.

Events for text, reasoning, tool calls, and run lifecycle use the
[AG-UI 1.0](https://docs.ag-ui.com) event types and fields: a run is a
turn, and AG-UI's `threadId` is the session id. The protocol's own events
cover what AG-UI does not:

| Event | Meaning |
| --- | --- |
| `SESSION_CREATED` | The session's first event: its `sessionDir`, selection (`title`, `model`, `maxCheckpointWindowSize`), and fork source. |
| `SESSION_TITLE_UPDATED` | The session's `title` (nullable) and `titleSource` (`auto`, `agent`, or `user`) changed. |
| `SELECTION_CHANGED` | A new immutable applied selection revision, with its `title`, `model` (`id`, `temperature`, `reasoningEffort`), `maxCheckpointWindowSize`, and revision id. |
| `CHECKPOINT_WINDOW_SEEDED` | A checkpoint window's construction, with its `checkpointWindow` position and each seed component's type, heading, and text; `runId` is null for the first window and names the workflow run that built a later one. |
| `INPUT_WAITING` | A message stored as waiting input, with its id, text, mode, and sender: the user or the session whose agent submitted it. |
| `INPUT_WAITING_UPDATED` | A waiting human input was edited, coalesced, or promoted, carrying its updated `inputId`, `text`, `mode`, attachments, and selection. |
| `INPUT_WAITING_REMOVED` | A waiting human input was deleted before admission, naming its `inputId`. |
| `INPUT_RECEIVED` | A user message entering the conversation, with its sender and mode; a session sender records the source session identity and effective title and model. |
| `OBSERVATION_CHANGED` | The canonical pending/history/eligibility revision changed; reread `session.observe`. |
| `ACTION_ATTENTION` | A live client action signaled or cleared its human-interaction need, with its action, name, and AgentTurn. |
| `DEVELOPER_MESSAGE` | A developer message delivered into a run, with each component's type, heading, and text. |
| `SESSION_ERROR` | An error that ends nothing, such as unreadable user instructions, with a code, a message, and the run it arose in. |
| `TIMELINE_ENTRY` | A timeline entry recorded in a run: its number, kind, fields, and for a `done` entry the entries it resolves. |
| `TIMELINE_ENTRY_REPLACED` | A compaction entry's text replaced, keeping its number and place. |
| `WORKFLOW_STARTED` | A session workflow started (`workflow: "context_management"`), with its trigger (`threshold` when the reserve ran short, `limit` at the context limit) and `runId`. |
| `TOOL_RESULTS_CLEARED` | A context management clearing, its attempt from 1 to 3, and the estimated tokens it freed. |
| `VALIDATION_FAILED` | A context management check of `research/` and `memory-draft/` found violations, with its attempt and each violation. |
| `CHECKPOINT_WINDOW_FAILED` | Context management could not build the next checkpoint window, and the session keeps its current one. |
| `ACTION_ASSIGNED` | A live client action opened on the session (session-owned or assigned to a capable connection), with its action id and name. |
| `ACTION_SETTLED` | That action's one terminal outcome. |
| `QUESTIONS_ASKED` | A `context_ask_question` call's question set, with its id, the tool call, the questions, and `feedback` on the session's previous set. |
| `QUESTIONS_ANSWERED` | The first answer to a question set, with its sender. |
| `RUN_INTERRUPTED` | A run the server was still running when it stopped. |
| `MODEL_CALL_STARTED` | A model-call attempt whose streamed content remains provisional. |
| `MODEL_CALL_COMMITTED` | Whole-response success made the attempt's content and checkpoint window snapshot (`snapshotId`) durable. |
| `MODEL_CALL_DISCARDED` | A failed, cancelled, or interrupted attempt whose provisional output clients must discard. |
| `SESSION_REWOUND` | A rewind removed every event from `firstRemovedSeq` on. |
| `TOOL_EXECUTION_STARTED` | The server started running a tool call. |
| `PROGRAM_CALL_FINISHED` | A tool call made by the code mode program of an `execute` call ended. |
| `PERMISSION_REQUESTED`, `PERMISSION_RESOLVED`, `PERMISSION_WITHDRAWN` | A tool call waiting for an answer, and its end. |
| `ARTIFACT_LINKED`, `ARTIFACT_UNLINKED` | An interactive app artifact was linked to or unlinked/deleted from the session. |
| `ARTIFACT_UPDATED` | An artifact's metadata, commands, revision (`revisionChanged`), or network allowlist (`networkAllowlistChanged`) changed. |
| `ARTIFACT_STATE_UPDATED` | An artifact's durable JSON `state` and `stateVersion` updated across every linked session. |
| `SESSION_WINDOW_UPDATED` | The session's Secondary Window `isOpen` flag, `activeTarget` (`app`, `document`, or `null`), and monotonic `revision` changed. |

`RUN_STARTED` adds to AG-UI's fields the run's immutable `selection`,
`selectionRevision`, `cause`, `membership`, and `userMessageIds`.
`membership` is the ordered content identities admitted with the UserTurn,
and `userMessageIds` holds the user messages its starting input carries.
The cause is `continuation` for the run that starts a checkpoint window
after a context management workflow, `retry` for one started by `session.retry`, `user`
for one whose starting input holds a user message, and `notification` for
one a developer message started on its own, such as a memory restored
component.

A user message is waiting from its `INPUT_WAITING` until its
`INPUT_RECEIVED`. A context workflow holds the messages that arrive during
it, so they stay waiting until its continuation run receives them.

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
