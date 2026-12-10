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
- PDF page slicing, fallback PDF page rendering, bounded image optimization,
  and custom React/TSX artifact compilation (`artifact-bundle-worker`) run
  locally in separate short-lived workers under util-linux `prlimit` data,
  stack, CPU, wall, input, and output limits. Each worker verifies its own
  resource limits before reading input and fails closed without an
  in-process fallback. Custom artifact compilation additionally blocks
  compile-time macros and refuses every import outside the five curated
  browser runtime modules ([artifacts](artifacts.md)). These are allocation,
  import, and resource limits, not a security sandbox and not a full
  resident-memory ceiling: code running as the server user remains reachable
  within that user's OS permissions.
- Upload staging and attachment originals stay on this host. A model call
  sends only the representation selected for that model: a bounded native
  PDF window, rendered page images, or a bounded image representation.
- Retained tool output and derived attachment representations are readable by
  the server's user and by processes with that user's rights; their modes do
  not protect them from those processes.
- Owner-original downloads use authenticated, session-scoped references
  (`/v1/content/<sessionId>/<contentId>/<referenceId>`), owner-scoped staged
  upload references (`/v1/uploads/<uploadId>/content`), or owner-scoped
  compiled artifact revision bundles served by `web/backend`
  (`/v1/web/artifacts/<artifactId>/revisions/<revision>/bundle.js`). Every
  response is an attachment with `nosniff`, `Cache-Control: no-store`, and a
  sandbox CSP, so even active-looking or unknown content is not served as a
  privileged inline application document. Downloading the bytes grants the
  same reach the owner credential has over them.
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
- Any valid token grants all of this reach: every session, every tool,
  and every permission answer. That covers access tokens and API tokens,
  and refresh tokens too, since `auth.refresh` exchanges a valid one for a
  new access token; the web client keeps its refresh token in the
  browser's `localStorage`.

- The built-in web backend acts as a Full BFF between browsers and the
  loopback harness and as a persistent owner Harness Client
  (`providerId: "ashe-agent-web"`). It is trusted with its configured observer
  credential (an owner API token) and proxies browser `/v1/auth/*` exchanges,
  refresh requests, and `/v1/ws` traffic to the harness in memory without
  persisting browser refresh tokens, development passwords, or execution
  credentials. It validates access credentials online for `/v1/web-state` and
  `/v1/web/*`, stores the verified harness binding, shared organization,
  custom TSX artifacts, and Secondary Window state in `web.sqlite` and Chess
  games, moves, and annotations in `chess.sqlite`, registers the `chess-mentor`
  title plus the `artifact_*` and scoped `chess_*` tools on the harness, runs
  bounded native Stockfish UCI child processes (with concurrency, queue, thread,
  hash, depth, and move-time ceilings plus `SIGKILL` fallback), serves
  catalog-allowlisted Chess assets exclusively over authenticated
  `/v1/web/chess/assets/*` with symlink refusal, extension allowlisting,
  `nosniff`, and a sandbox CSP (excluding `/chess-assets/` from unauthenticated
  static serving), stores deterministic PNG board snapshots via `content.store`,
  and forwards custom-app and Chess wake-up events via `session.notify`.
  Because both its Harness Client credential and
  proxied browser traffic carry owner reach, a compromised web backend holds
  full owner reach over the harness.
- Browser drafts are sensitive local data. They are partitioned by
  verified harness identity and principal, are never synchronized as
  shared authority, and are not silently deleted when a format is
  unsupported or storage fails. Signing out hides them from the current
  authority; another authority never receives them automatically.
- Tool-supplied HTML, SVG and code are data. The native content host never
  executes them with application privileges. External images require an
  explicit Load and then use no application credentials or referrer;
  refusal shows an error or link rather than a backend proxy.
- Custom app artifacts execute exclusively inside an opaque-origin
  `<iframe sandbox="allow-scripts" referrerPolicy="no-referrer">` loaded from
  the same-origin `/v1/web/artifact-sandbox` shell route with a per-request
  random HTTP CSP nonce (`frame-ancestors 'self'`, `connect-src 'none'` by
  default), base64-decoded in-iframe `Blob` module loading over a
  `channelId`-authenticated `postMessage` bridge (preventing `</script` and
  `<!--` breakout), while the parent web shell keeps `script-src 'self'
  'wasm-unsafe-eval'`, `frame-src 'self'`, and `frame-ancestors 'none'`.
  Network access to external public `https://` origins
  requires explicit wildcard-immune `artifact_network` approval (default
  `ask`, exact canonical origin grants only, refusing `localhost`,
  trailing-dot/empty-label, loopback, private, link-local, unspecified, and
  IPv4-mapped IPv6 addresses). Wake-up events are rate-limited on both
  client and server and forward an idempotent developer notification via
  Harness `session.notify` without bypassing permissions or answering open
  permission requests.
- Browser diagnostics contain only catalogued bounded attributes. The
  authenticated intake rejects bodies, unknown names and fields,
  oversized records, excess rates and disallowed origins; the backend
  exports through OTLP without a console or file fallback.
