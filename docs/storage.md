# Storage

The server keeps its state in one SQLite database,
`database/ashe-agent.db` in the state directory, opened with `bun:sqlite`
in WAL mode with foreign keys enforced; opening fails on a filesystem
where SQLite cannot use WAL. The `database` directory holds only the
database file and SQLite's `ashe-agent.db-wal` and `ashe-agent.db-shm`
beside it, so a backup can leave the live database's directory out and
copy a consistent dump instead.

## Conversation state

A session's canonical history is its ordered `session_entries`:
`system-message`, `developer-message`, `user-message`, `agent-message`,
`agent-thought`, and `agent-tool` entries, each with an immutable content
reference, local or inherited ownership, and the full `Agent` authorship
(`authorship_session_id`, `title`, `model_id`, `model_temperature`, and
`model_reasoning_effort`) that established it. `window_entries` records
which entries each checkpoint window includes. The content store keeps immutable bytes by SHA-256 and content references
retain them while any entry, model call, manifest, attachment, title snapshot,
stored content, shared memory file or revision, session memory view, snapshot,
or baseline needs them.
`window_items`, `developer_components`, and `tool_result_clearings` are
read-only views of that history for the context and timeline paths. They
translate content to the projected text shape and clearing positions to their
numeric entry positions, and omit a tool invocation until it has a result.

The session's applied selection (`title_key`, `model_id`,
`model_temperature`, `reasoning_effort`, and `max_checkpoint_window_size`)
is stored as immutable rows in `session_settings`;
`sessions.current_settings_revision` names the current one.
`session_title_settings` remembers each title's last applied `model_id`,
`model_temperature`, `model_reasoning_effort`, and
`max_checkpoint_window_size` per session so switching titles back and forth
restores per-title preferences. A turn references the applied revision
established at its UserTurn boundary, and `turn_inputs` records its ordered
input membership and which input applied a settings revision. A turn also records its cause,
settlement, first event, and context workflow association.
`context_workflows` keeps one workflow's trigger, participating turn, start
position, clearing and validation counts, clearing allowance, and
construction state across turn aggregates. Every row a turn makes names
that turn and references its `turns` row with a cascading foreign key; rows
made at session creation, such as the first window and its seed, name no
turn.

`model_calls` records each request's ordinal, checkpoint window, offered
tool definitions, lifecycle outcome, provider replay payload, and nullable
provider usage counts (`input`, `output`, `total`, `reasoning`, `cached`).
`session_rewound_usage` accumulates provider usage counts
(`input_tokens`, `output_tokens`, `reasoning_tokens`, `cached_tokens`,
`cache_measured_input_tokens`, `model_calls`) and `rewind_count` folded from
removed turns on rewind.
`request_manifests` freezes the request's wire payload (`providerInput` and
fixed `instructions`) alongside its ordered semantic `CheckpointWindowSnapshot`
items and offered tools before a request; only session calls with a successful
outcome are exposed as a `CheckpointWindowSnapshot`. Successful compaction,
research, and handoff requests record wire manifests internally without
appearing in client-facing checkpoint window snapshots. `agent_tools`
holds one lifecycle row per owned tool invocation, with its provider call id,
structured arguments, start and settlement times, result, and outcome. Its
model call and parent invocation have session-scoped foreign keys; rows
without a recorded call carry an explicit unavailable marker.
`request_manifest_rendered` retains the immutable rendered provider input and
retained system-instruction or media content referenced by
`CheckpointWindowSnapshot` items.
`context_result_replacements` records a clearing as a replacement over the
retained result.

The database is the harness's persistence boundary. Agents and clients
discover state through harness operations and the documented read-only
query guide; they do not receive a general mutation API. Direct SQL
investigation opens the existing database through the official `sqlite3`
executable with its read-only mode and bounded queries described in
[sessions](sessions.md#database-discovery). Schema changes go only through
the migration runner below, with application startup validating
compatibility.

`uploads` holds draft-owned resumable staging, with fixed one-MiB chunks in
`upload_chunks`, while `attachments` holds finalized originals.
`attachment_references` claims an original for pending or admitted input.
Unclaimed staging expires from its creation time; a claimed original stays
while its input, retained history, request manifest, or fork references it.
Owner clients resolve retained content through `content.get` by session,
content, and attachment id, input id, entry id, or manifest id; a
reference from another session is not found. Tool media resolves through
its semantic entry and retained part bytes. The result reports availability and every
representation's kind, media type, digest, byte length, optional filename,
source page, transformation, and bounded renderer metadata alongside its
bytes. Attachment references resolve their original and derived representations, entry
references resolve the retained entry content, and manifest references resolve
retained provider messages and `CheckpointWindowSnapshot` system/media content.

`content_references` binds a history-owned tool result to the full captured
bytes in the session's `references/` directory. `attachment_representations`
holds immutable derived PDF page windows, PDF page images, and bounded image
representations by the original attachment's identity, shared by every
projection that needs them. [Content](content.md) owns when each is written
and reused.

A rewind first folds the removed turns' `model_calls` usage into
`session_rewound_usage` and increments `rewind_count`, then deletes the removed
turns' rows, and the foreign keys delete
every row they own with them, so the conversation is again what the kept
turns and creation made: a removed context management workflow's checkpoint window,
clearings, trims, timeline entries, model calls, and manifests go, so the
kept results are uncleared and the timelines reflect only kept turns. Original user attachments come from their retained identities, and
the same transaction claims them for the reconstructed input before old
references go, leaving no staging-expiry or restart gap. Applied settings
revisions remain while the session or a surviving turn references them.
A fork copies the rows that no turn owns and those owned by its settled prefix
(including `session_title_settings`, `session_grants`,
`session_title_snapshots`, `session_stored_contents`, and
`session_memory_views`), excluding `session_rewound_usage` and rows
created by the next UserTurn and later work, and preserves inherited
authorship while sharing immutable content. A context workflow's durable state follows its
participating turns without making a later window or auxiliary result part
of an earlier prefix.

## Harness-Client primitive tables

Three tables in `ashe-agent.db` support Harness-Client primitives:

- `session_title_snapshots`: durable per-session snapshots of client-registered
  titles (`display_title`, `description`, `provider_id`, `toolsets_json`, and
  instructions `content_sha256` retained by `deleteUnreferencedContents()` and
  copied on `session.fork`).
- `session_notifications`: durable `(session_id, notification_id)` deduplication
  records for `session.notify`.
- `session_stored_contents`: session-scoped raster image registrations created
  by `content.store` (`stored_content_id`, `session_id`, `content_sha256`,
  `media_type`, `name`, `metadata_json`, capped at 256 per session, retained by
  `deleteUnreferencedContents()`, and copied on `session.fork`).

## Agent databases

Named owner-scoped SQLite databases for long-horizon cross-session state live
under `<state-dir>/agent-dbs/<name>.db` (mode `0700` directory, mode `0600`
database files), completely separate from `<state-dir>/database/ashe-agent.db`.
Database names are 1 to 64 lowercase ASCII letters, digits, or internal hyphens
starting and ending with a letter or digit; symlinks, traversal, and non-regular
files are refused at `<state-dir>/agent-dbs`, `<name>.db`, and `-wal`/`-shm`
sidecars.

Read-write connections configure `PRAGMA journal_mode = WAL`,
`PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout`, and `PRAGMA max_page_count`
(at least 1 page, derived from the configured per-database byte cap of at least
4096 bytes). Read-only connections open `{ readonly: true }` with read-safe
pragmas (`PRAGMA busy_timeout` and `PRAGMA query_only = ON`) without writing
WAL mode, so restored `delete`-mode dumps open cleanly. Every SQL string is
validated by a comment- and literal-aware tokenizer requiring one statement per
string, refusing leading `ATTACH`, `DETACH`, `VACUUM`, `PRAGMA`, `BEGIN`,
`COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`, and `EXPLAIN`, and refusing
`load_extension` outside comments and string literals.

`db_execute` runs one statement or an ordered array atomically inside
`BEGIN IMMEDIATE ... COMMIT` (rolling back on any failure and removing a newly
created file if initial creation fails). `session.fork` and `session.rewind`
never copy, delete, or roll back `<state-dir>/agent-dbs/*.db`. An internal
`AgentDbStore` service held on `SessionHub` exposes the same boundary to both
the `db_*` tools and harness-owned consumers.

## Shared memory

Canonical cross-session shared memory lives in `ashe-agent.db`, backed by the
content-addressed `contents` table so updates are atomic, auditable, and
automatically included in `ashe-agent db dump`:

- `shared_memory_files`: active flat Markdown files under `memory/` (`name`,
  `description`, `content_sha256`, `revision`, `updated_at`,
  `updated_by_session_id`, `updated_by_kind`).
- `shared_memory_revisions`: append-only revision log (`revision`, `name`,
  `op`, `prev_sha256`, `next_sha256`, `session_id`, `window_id`, `actor_kind`,
  `created_at`).
- `shared_memory_state`: singleton row (`id = 1`) holding `head_revision`,
  `last_verified_revision`, and `last_verified_at`.
- `session_memory_views`: per-session compare-and-swap baseline
  (`session_id`, `name`, `base_sha256`, `base_revision`, `ON DELETE CASCADE`
  on `sessions`).

Built-in files `user.md` and `memory.md` are seeded automatically at server
start and cannot be deleted or renamed. Custom domain files use flat lowercase
hyphenated slugs (`<name>.md` directly inside `memory/`). Every file requires
valid YAML frontmatter with a one-line `description:` of 1 to 280 characters
and stays within the configured per-file character limit and maximum file
count. Mutations run atomically inside `BEGIN IMMEDIATE`, verify each touched
file's `content_sha256` against the caller's `session_memory_views` baseline
(returning a conflict error instructing `file_read` before reapplying on
mismatch), append revision rows, advance `head_revision`, refresh the caller's
view, and set `checkpoint_windows.memory_dirty = 1` for agent writes.

Shared memory is cross-session owner state: `session.rewind` never rolls it
back, and `session.fork` copies `session_memory_views` and publishes a
read-only view for the forked session. `deleteUnreferencedContents()` retains
every blob referenced by `shared_memory_files`, `shared_memory_revisions`, or
`session_memory_views`.

## Session files

A session's directory, `<state-dir>/sessions/<session-id>/`, holds:

- `research/`: the research files, the regular Markdown files directly
  inside it. The server reads and writes none of them through a symlink.
- `timelines`: a symlink to the session's current timelines generation,
  `<state-dir>/timelines/<session-id>/<n>/`, a directory of mode 0555 whose
  secondary timeline files have mode 0444. Publishing a generation writes a new
  directory from stored contents, records it as current, renames a new
  symlink over `timelines`, and deletes the session's other generations, so
  a reader of `timelines` sees one whole generation. A server start
  completes a publish a stop interrupted (and republishes any session lacking
  `timelines` from stored contents). Each secondary timeline file's metadata is
  recorded when it is published, so the timelines check hashes only a file
  whose metadata differs; a file whose bytes still hash to the recorded
  digest counts as unchanged.
- `memory`: a symlink to the session's current read-only shared-memory view
  generation under `<state-dir>/shared-memory-views/<session-id>/<gen>/`
  (directory mode `0555`, files mode `0444`). Shell commands can read files
  through `memory/` without mutating them, while `file_read` and `file_patch`
  refresh the view and operate against canonical storage in `ashe-agent.db`.
  Server start ensures every recorded session has a valid `memory` view link.
- `scratch`: a symlink to the session's scratch target,
  `<scratch-root>/<session-id>/`, for disposable files. A missing target
  is recreated empty at the next turn start or step boundary, which tells
  the model with a scratch lost component.
- `references/`: full captured tool output retained by history. Bytes are
  named by their reference id and removed only when no kept entry owns
  them; a fork copies the source's referenced bytes.
- `timelines-draft/`: during a context management workflow, a writable copy of the
  current timelines generation, which replaces it when validation passes. A
  workflow that ends early settles it, and a server start settles the draft of
  a context management workflow a stop left running and removes every other
  draft; [model context](model-context.md#context-management-workflow) explains
  how.

Creating or forking a session records it only after its directory,
first timelines generation, shared-memory view, and scratch target exist; a
failure removes exactly what that attempt created. At start, before serving,
the server removes each entry of the sessions directory, the timelines
directory, the shared-memory views directory, and the scratch root that is
named like a session id without a session row, following no symlink and keeping
every other entry.

Before each admitted UserTurn starts, including a steering-created turn,
the server snapshots the research files and the
current timelines generation's files: their bytes go to the content store
and the turn's snapshot rows name each file and its digest. A rewind
records a pending restore of the removed turn's snapshot in its
transaction, then writes each research file under a temporary name and
renames it into place, deletes the research files the snapshot lacks,
publishes the snapshot's secondary timeline files as the next generation, and drops
the pending restore with the stored contents nothing references any
longer. A restore that fails or that a stop interrupts stays pending: the
session starts no turn and refuses rewinds and forks until a later
request or server start completes it. A fork writes the research and
timelines files of the snapshot of the source's first turn after the selected
pair, or the source's stable current files when no later turn exists, and copies the
source's scratch, keeping symlinks, skipping sockets, FIFOs, and devices,
and refusing a scratch over 2 GiB.

## Web database

The built-in web backend owns a separate SQLite database, `web.sqlite`,
under its configured web state directory. It never reads or joins the
harness's private tables. It stores the bound harness identity, shared
session organization rows, durable operation receipts, observer cursors,
one global revision, and five `STRICT` tables for interactive artifacts and
synced Secondary Window state:

- `artifact_contents`: content-addressed TSX source and compiled browser ESM
  bundle bytes stored by SHA-256 and garbage-collected when unreferenced on
  artifact deletion.
- `artifacts`: owner-scoped custom TSX app definitions (`id`, `kind = 'app'`,
  `title`, `description`, `current_revision`, `state_json`, `state_version`,
  `commands_json`, `network_allowlist_json`, timestamps).
- `artifact_revisions`: immutable per-revision rows referencing `artifacts`
  (`ON DELETE CASCADE`) and `artifact_contents`.
- `session_artifacts`: many-to-many session links (`ON DELETE CASCADE` on
  `artifacts`; no foreign key to `web_sessions`).
- `session_window_state`: per-session Secondary Window visibility (`is_open`),
  JSON active target (`app`, `document`, or `builtin`), and strictly monotonic
  `revision`.

Each accepted semantic organization command, its receipt and its resulting
revision commit in one transaction; an observer event commits its consumed
source cursor with every derived organization change. Replayed source events
are deduplicated by cursor. See [artifacts](artifacts.md).

The binding row records the first online-validated `harnessId` and is not
rewritten. A different identity refuses reads and mutations while leaving
the state untouched. Browser drafts are not in this database: they stay
partitioned in browser storage and are never synchronized as shared
authority.

Alongside `web.sqlite` under the same configured web state directory, the web
backend owns a separate `STRICT` SQLite database, `chess.sqlite` (schema owned
by embedded migrations in `packages/web/chess/migrations` and tracked in its
`chess_schema_migrations` ledger), storing persistent multi-seat Chess games
(`chess_games`), move histories and engine evaluations (`chess_moves`), and
coaching annotations (`chess_annotations`).

The public consistent-dump contract below applies separately to
the web databases; the companion operating docs own their schedule, repair,
and copy boundaries. [Authentication](authentication.md) owns identity
validation.

## Migrations

The schema comes only from the migrations in `packages/harness/migrations`.
Each file is named `NNNN_name.sql`, numbered from `0001` with no gap or
repeat, and is embedded in the server through
`packages/harness/src/store/migration-files.ts`, which a conformance test
keeps equal to the directory.

The ledger table `schema_migrations` records each applied migration's
position, name, and the SHA-256 of its SQL. Migrating first compares the
ledger with the directory and refuses a recorded checksum or name that
differs, a position that repeats or skips, and a recorded migration the
directory lacks. It then applies each pending migration together with its
ledger row in one transaction, so a failing migration leaves neither, and
repeats the comparison inside that transaction, so a ledger another
process changed meanwhile is refused.
Reading the status opens the database read-only and writes nothing.

An applied migration is never edited, renamed, or deleted; a change to the
schema is a new migration.

The web backend has its own ordered migration directory and
`web_schema_migrations` ledger, plus an embedded ordered migration suite for
`chess.sqlite` (`packages/web/chess/migrations`, ledger
`chess_schema_migrations`, checked by a conformance test). Both runners refuse
drift, gaps, duplicates, and unknown recorded migrations, apply each pending
file in one transaction, and read status without writing (`ashe-agent-web
migrate` migrates both databases; `ashe-agent-web migrate status` reports
both). Startup only validates that every migration is current; it never
synchronizes the schema.

## Dumps

A dump writes a consistent copy of the live database with SQLite's
`VACUUM INTO`, which reads one snapshot while the server keeps writing. The
copy goes to a temporary file beside the destination, is flushed to disk,
and is renamed into place, so the destination always holds a complete
copy. A failed dump removes its temporary file and leaves an existing
destination unchanged. Only flushing the directory after the rename can
still fail; its error says the complete copy is in place but the rename
may not survive a crash. The copy is an ordinary SQLite file that opens
without the server.

`ashe-agent db dump-agent-dbs <dest-dir>` applies staged `VACUUM INTO` copies
to every regular valid-named `*.db` file under `<state-dir>/agent-dbs/`. It
validates every source entry upfront, refuses symlinks at either directory or
any entry, creates `<dest-dir>` with mode `0700` when absent, and succeeds as a
clean no-op when `<state-dir>/agent-dbs/` is absent or empty. For non-empty
sets, every database is dumped to a `0600` sibling temporary file and flushed
before all staged files rename into place and `<dest-dir>` is flushed; any
validation or dump failure removes every staged temporary without replacing
existing valid dumps or pruning. Only after all staged dumps rename cleanly are
stale regular `*.db` files in `<dest-dir>` without a matching live source
database removed.

`ashe-agent-web db dump <path>` applies the same temporary-name and rename
contract atomically to `web.sqlite` and, when `chess.sqlite` exists in the web
state directory, stages and fsyncs a sibling `chess.sqlite` dump in the
destination directory before renaming both into place at mode `0600` (refusing
when `<path>` itself has basename `chess.sqlite`). Temporary files live in the
destination's directory and are removed on failure without replacing existing
dumps.
