# Trust model

The agent acts with its owner's reach on the server's machine. This doc
states how far that reach goes and what limits it.

- Shell commands run as the server's own OS user, with that user's full
  rights and without a sandbox. MCP servers over stdio run the same way.
- [Permission rules](permissions.md) are the only limit on what a tool call
  does. A call that no rule matches runs.
- Input that `shell_write_stdin` sends to a running process is not checked
  again; the check of the command that started the process covers it.
- `web_search` sends its queries, and `web_fetch` the URLs it fetches, to
  Exa.
- PDF page slicing, fallback PDF page rendering, and bounded image optimization
  run locally in separate short-lived workers under util-linux `prlimit` data,
  stack, CPU, wall, input, and output limits. Each worker verifies its own
  resource limits before reading input and fails closed without an in-process
  fallback. These are allocation and resource limits, not a security sandbox
  and not a full resident-memory ceiling: code running as the server user
  remains reachable within that user's OS permissions.
- Upload staging and attachment originals stay on this host. A model call
  sends only the representation selected for that model: a bounded native
  PDF window, rendered page images, or a bounded image representation.
- Retained tool output and derived attachment representations are readable by
  the server's user and by processes with that user's rights; their modes do
  not protect them from those processes.
- Owner-original downloads use authenticated, session-scoped references
  (`/v1/content/<sessionId>/<contentId>/<referenceId>`) or owner-scoped staged
  upload references (`/v1/uploads/<uploadId>/content`). Every response is an
  attachment with `nosniff`, `Cache-Control: no-store`, and a sandbox CSP, so
  even active-looking or unknown content is not served as a privileged inline
  application document. Downloading the bytes grants the same reach the owner
  credential has over them.
- `upload.stagePath` and `fs.complete` run under the authenticated owner's
  reach on the server's machine: `upload.stagePath` reads only supported
  non-text regular files (refusing device streams and directories) and
  `fs.complete` lists host or session-workspace paths without reading file
  contents. Agent-embedded Markdown local images snapshot only regular raster
  files that are not denied by static `read` permission rules.
- `context_append` and `context_get_open_items` are never
  permission-checked; they only record and read the session's timeline
  entries. The user's answers to `context_ask_question` are recorded as
  entries in the timelines, so they reach later checkpoint windows and
  `timelines/`.
- Rewind and fork restore a session's research and secondary timeline files to the
  turn they return to, and change nothing else: other files the removed
  turns wrote, `scratch/`, shared `memory/`, `<state-dir>/agent-dbs/`, commands
  they ran, and every other effect stay as they are. A forked session's history
  may still name its source's paths.
- Shared `memory/` is stored canonically in `ashe-agent.db` and materialized
  per session as a read-only (`0555`/`0444`) symlinked view under
  `<state-dir>/shared-memory-views/`. `file_read` and `file_patch` route
  `memory/...` through the dedicated `memory` permission and refuse direct
  access to internal view paths, while background coherence runs offer only
  `memory/`-scoped `file_read` and `file_patch`. Like other state files,
  published views and the database remain readable by processes running as the
  server's OS user.
- Named agent SQLite databases under `<state-dir>/agent-dbs/<name>.db` are
  isolated from `<state-dir>/database/ashe-agent.db` through strict naming,
  symlink refusal, single-statement SQL containment (blocking `ATTACH`,
  `DETACH`, `VACUUM`, `PRAGMA`, transaction control, `EXPLAIN`, and
  `load_extension`), read-only `{ readonly: true }` + `PRAGMA query_only = ON`
  reads, per-database `PRAGMA max_page_count` ceilings, and per-database `"db"`
  permission rules ([storage](storage.md#agent-databases)). Like other state
  files, they remain readable by processes running as the server's OS user.
- A timelines generation is read-only by file mode alone, which processes
  of the server's user can change. The timelines check at each turn start
  and step boundary republishes the generation when its symlink, a mode,
  a file's metadata and content, or the set of files differs; a change
  that keeps a file's metadata goes undetected. On server start, if both
  `<session-dir>/timelines` and its recorded generation directory are absent,
  startup republishes that generation silently from stored database contents
  without incrementing `timelinesRestore` or queuing `# Timelines Restored`.
- Any active API token grants full owner reach over the harness: every
  session, every tool, and every permission answer. Loopback endpoints reject
  any request carrying an `Origin` header with `403` to block cross-origin
  browser access.
- When outbound remote connections are configured, each paired remote client
  holds full owner reach over every session, tool, and allowlisted virtual HTTP
  endpoint (`/v1/auth/identity`, `/v1/content/*`, `/v1/uploads/*`) for the
  duration of its connection. Connector tokens are delivered strictly through
  owner-only (`0600`) files and transmitted only in the `Authorization` header
  over TLS (`wss://` is required on every non-loopback host; `ws://` is
  permitted strictly on loopback hosts). Revoking the harness on the remote
  server stops reconnects for that connection while leaving other connections
  and local loopback API-token access operational.
