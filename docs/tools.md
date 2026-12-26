# Tools

The agent's built-in tools are grouped in namespaces. Models receive each
as a plain function tool named `<namespace>_<tool>`, since not every
provider accepts namespaced or dotted tool names. A built-in tool's
schema admits only the arguments it names; a call with any other
argument, such as a `shell` argument to `shell_command`, fails
without running.

| Tool | Permission | Subjects |
| --- | --- | --- |
| `file_read` | `read` (or `memory` for `memory/...`) | each host file read, resolved; or `read:<name>` for `memory/<name>.md` |
| `file_patch` | `edit` (or `memory` for `memory/...`) | each host path written, updated, or removed, resolved; or `write:<name>` / `delete:<name>` for `memory/<name>.md` |
| `shell_command` | `shell` | the command text, `cmd` |
| `shell_write_stdin` | none | covered by the check of the command that started the process |
| `web_search` | `web` | the query |
| `web_fetch` | `web` | each URL |
| `maps_search` | `maps` | the query |
| `youtube_search` | `youtube` | the query |
| `youtube_inspect` | `youtube` | the URL |
| `browser_*` | `browser` | the target URL for `browser_navigate`; otherwise the tool name |
| `skill` | `skill` | the skill's name; [titles and skills](titles-and-skills.md) describes it |
| `execute` | `execute` | `*`; [code mode](code-mode.md) describes the calls a program makes |
| `session_message` | `session` | the target session id, or `new`, and a requested title |
| `session_fork` | `session` | the calling session id |
| `session_subscription` | `session` | the source session id, or the calling session id for `list` |
| `session_list` | `session` | the calling session id |
| `session_set_title` | `session` | the target session id, or the calling session id |
| `artifact_create` | `artifact` (plus `artifact_network` per origin) | `create`, plus each canonical origin in `networkAllowlist` |
| `artifact_update` | `artifact` (plus `artifact_network` per origin) | `update:<artifactId>`, plus each canonical origin in `networkAllowlist` |
| `artifact_get` | `artifact` | `get:<artifactId>` |
| `artifact_list` | `artifact` | `list` |
| `artifact_link` | `artifact` | `link:<artifactId>` |
| `artifact_window` | `artifact` | `window` |
| `artifact_interact` | `artifact` | `interact:<artifactId>` |
| `artifact_delete` | `artifact` | `delete:<artifactId>` |
| `chess_create_game` | `chess` | `create_game` (scoped to toolset `chess`) |
| `chess_play_move` | `chess` | `play_move:<gameId>` (scoped to toolset `chess`) |
| `chess_analyze` | `chess` | `analyze` or `analyze:<gameId>` (scoped to toolset `chess`) |
| `chess_annotate` | `chess` | `annotate:<gameId>` (scoped to toolset `chess`) |
| `chess_render_snapshot` | `chess` | `render_snapshot` or `render_snapshot:<gameId>` (scoped to toolset `chess`) |
| `chess_history` | `chess` | `history` (scoped to toolset `chess`) |
| `db_list` | `db` | `list` |
| `db_schema` | `db` | `read:<name>` |
| `db_query` | `db` | `read:<name>` |
| `db_execute` | `db` | `write:<name>` |
| `db_delete` | `db` | `delete:<name>` |
| `context_append` | none, never checked | none |
| `context_get_open_items` | none, never checked | none |
| `context_ask_question` | `context_ask_question` | `*` |
| `<server>_<tool>` | its registered name | `*` |
| `<namespace>_<name>` (Harness-Client tool) | declared `permission` (plus any `extraPermissions`) | `<name>` or `<name>:<args[subjectField]>` |

The `context` tools record and read the session's timelines and ask the
user questions; [model context](model-context.md#timelines) explains
them.

The `session` tools message, fork, subscribe to, wait on, list, and title
sessions; [sessions](sessions.md#session-tools) explains their inputs,
receipts, and lifecycle. External Harness Clients may register namespaced
tools via `client.registerTools` (scoped globally or to named toolsets
activated by client-registered titles, and routed directly by default or
through Code Mode when `codemode: true` is set); see
[Harness-Client registered tools](#harness-client-registered-tools). The `db`
tools list, inspect schema of, run bounded parameterized read queries against,
execute atomic single or batched parameterized statements on, and delete named
owner-scoped SQLite databases under `<state-dir>/agent-dbs/`;
[storage](storage.md#agent-databases) explains their isolation, SQL containment,
and dump contract. Built-in `web`, `maps`, `youtube`, `browser`, and `db`
tools are offered via Code Mode (`execute`) rather than as direct tools.
The `browser` tools (`browser_open`, `browser_close`, `browser_status`,
`browser_navigate`, `browser_navigate_back`, `browser_snapshot`,
`browser_click`, `browser_type`, `browser_fill_form`, `browser_press_key`,
`browser_hover`, `browser_select_option`, `browser_wait_for`,
`browser_take_screenshot`, `browser_evaluate`, `browser_tabs`,
`browser_console_messages`, `browser_network_requests`) bind at most one
`browserctl` session per `ashe-agent` session when
`ASHE_AGENT_BROWSERCTL_URL` and `ASHE_AGENT_BROWSERCTL_TOKEN_FILE` are
configured; callers never pass raw `browserctl` session IDs. Built-in
`file`, `shell`, `image_gen`, `skill`, `session`, and `context` tools, and
Harness-Client namespaces with `codemode` omitted or `false`, are offered
directly to the model; `session` and `context` are always excluded from
Code Mode discovery, search, and program execution.

The namespaces `web`, `maps`, `youtube`, `browser`, `file`, `shell`, `session`, `context`, and `db` are
reserved for core harness built-in tools. Configuration refuses an MCP server
with one of these names, and `client.registerTools` refuses collisions with
reserved namespaces, configured or active MCP server namespaces, or another
active Harness-Client `providerId`.

[Permissions](permissions.md) explains how subjects are resolved and
decided. A tool resolves its paths once, when the call is checked, and
reads, writes, and removes exactly those paths. When a path resolves
differently by the time the call runs, for example because a symlink
changed while the call waited for an answer, `file_read` does not read
that file and `file_patch` changes nothing. A change between that last
check and the read or write itself is not detected.

## Execution budget

Every direct call and every call made by a code mode program has one
elapsed-time execution budget, measured from before argument validation
through permission collection, execution, and settlement. It does not
pause while a person decides a request. The configured tool-timeout
overrides map exact registered tool names to a positive limit or to
`null`, which removes only that tool's local limit. The schema owns the
global timeout, override names, shapes, and defaults, as
[configuration](configuration.md#finite-execution-budgets) explains.

A code mode child is bounded by the earlier of its own deadline and its
parent's remaining deadline; `null` does not remove an ancestor's limit
or the turn's cancellation. Delegated client actions inherit the calling
tool's remaining budget.

Expiry aborts the invocation and its actions, settles one failed result,
and permits the model's normal next step. The result says whether
execution had started, so the model can distinguish an invocation that
changed nothing from one whose external effects may be partial. It also
reports a known continuation handle, such as a shell `process_id`, when
one exists, and never promises rollback or remote termination. Late
callbacks after settlement change no result or conversation state.

A path a patch deletes, or moves a file away from, is decided as the
directory entry it names, so deleting a symlink removes the link without
reading its target. A move is also decided for the file its content is
read from and for its destination.

## Tool result observations

A tool result whose captured output exceeds the configured preview enters the
next model call as a bounded beginning of the captured text with its line
and byte totals. Full captured text is retained beside the session history under
`references/`, and the result names that path. `file_read` can page the file;
its own result is not windowed again. A tool that cannot retain the capture
keeps its actual outcome and records the loss explicitly. [Content](content.md)
and [storage](storage.md#session-files) own the retention and fork behavior.

## `file_patch`

`file_patch` takes one `patch` string in Codex's `apply_patch` format:
`*** Begin Patch`, then `*** Add File:`, `*** Delete File:`, and
`*** Update File:` hunks, an update optionally followed by
`*** Move to:`, with `@@` context lines and `*** End of File`, then
`*** End Patch`. Relative paths resolve against the session directory.

The whole patch is checked under the `edit` permission before any file
changes, then its hunks are applied in order. Add File replaces an
existing file, and a move replaces an existing destination. A hunk that
fails stops the patch, and the result names the hunks applied before it.
An update's context matches exactly, else ignoring trailing whitespace,
else ignoring surrounding whitespace, else after normalizing Unicode
punctuation and spaces. Unchanged lines keep their line endings, and
inserted lines take the file's first line ending.

Hunks targeting `<session-dir>/memory/...` route through canonical shared
memory under the `memory` permission (`write:<name>` and `delete:<name>`),
cannot be mixed with non-memory paths in the same call, and refuse direct
patches against internal view paths. Every shared-memory patch validates
filenames, frontmatter `description:`, built-in non-deletion (`user.md` and
`memory.md`), character and file-count caps, and per-file compare-and-swap
baselines atomically in `ashe-agent.db`; a concurrent-modification conflict
fails cleanly and instructs calling `file_read` on `memory/<name>.md` before
reapplying ([storage](storage.md#shared-memory)).

The parser and context matching are ported from opencode's patch module,
and the vendored scenarios of Codex's apply-patch crate, under
`packages/harness/test/fixtures/codex-apply-patch/`, check that it behaves
as Codex does.

## `file_read`

`file_read` takes a `path`, either one path or a list of paths and glob
patterns, or an `attachmentId` for a retained attachment in the calling
session. Text reads also accept an optional `offset`, `column`, and `limit`.
Relative paths resolve against the session directory. Nothing records what a
session read on the host filesystem. Reads targeting `<session-dir>/memory/...`
(including `memory/*.md` globs) authorize under the `memory` permission
(`read:<name>`), refuse direct internal view paths, refresh the calling
session's read-only view and compare-and-swap baseline for each read file to
canonical `HEAD`, and return the latest content.

An attachment continuation reads the original by its session-scoped identity,
so it still works after a restart and after the model has moved to a later
checkpoint window. A different session's attachment identity is refused.

Text comes back numbered as `cat -n` numbers it: at most 2,000 lines,
128 KB, and 2,000 characters per line. A negative offset counts from the
end, `-1` being the last line. When a read stops at a ceiling, at an empty
file, or past the end, its result says so and names the offset to
continue from. A line cut at 2,000 characters continues from the offset
and `column`, the line's character to start from, that the result names.
A leading byte order mark is removed and CRLF line endings
become LF.

A list of paths and globs reads each file under a `==> path <==` header,
reports each file's failure inline, and stops at 100 KB of text in total,
naming the files it did not read. One glob reads at most 1,000 files. Base64
media across one multi-file result is limited to 8 MiB; files beyond that total
are named as not read before their bytes are loaded.

`file_read` refuses paths under `/dev` and `/proc/<pid>/fd`, character and
block devices, FIFOs, and sockets before reading them, and binary files
and files over 32 MB.

### Documents

A file of at most 32 MB that anydoc detects as a document, or a `.csv`
file, is converted to Markdown in the server's own process and read
through the same windows as text. Conversion never uses anydoc's hosted
OCR, so no document leaves the host. A failed conversion names anydoc's
error code.

A PDF also accepts `pageOffset` and `pageLimit`, separate from the text
line `offset` and `limit`. The page window defaults from configuration and
`pageLimit` is clamped to at most that configured window size (default 8). A
model declaring native PDF input receives a PDF sliced to the requested page
window as a sanitized `input_file`; a vision-only model receives ordered
bounded page images only (compact PNG or WebP); a text-only model receives an explicit failure because
text-only models do not accept PDFs. A window past the document's last page
reports the total without inventing pages. This route applies equally to a
disk path and a retained `attachmentId`, and a declared type that does not
identify a PDF is overridden by a `%PDF-` prefix. A native PDF tool result
crosses the Responses boundary as an `input_file`, including for historical
projected results. Rendered pages and sliced PDF windows record their
renderer, version, page window, geometry, page and total, and content
identity. [Content](content.md) explains the conversion worker and
representation reuse.

### Images

A PNG, JPEG, GIF, or WebP file of at most 20 MB is returned as an image
when the turn's model is declared to take images, and as a result saying
the model cannot view images otherwise. Text renderings of the
conversation, such as transcripts of another model's work, show the
image as `[image: <path>]`.

## `shell_command` and `shell_write_stdin`

The shell tools follow Codex's `exec_command` and `write_stdin`, so a
model trained on Codex uses them as it knows them. Codex's `session_id` is
named `process_id`, and the arguments choosing a shell, an approval, a
sandbox, or an environment are left out.

`shell_command` runs `cmd` in a new process of the server user's
login shell, as `<shell> -lc <cmd>`, or `-c` when `login` is false. The
shell is the one the user database gives the server's user, through
`getent passwd`, or `/bin/sh` when it gives none or a non-login shell
such as `nologin` or `false`; `SHELL` is not read. It runs on a
pseudo-terminal with open stdin when `tty` is true and on pipes with
stdin closed otherwise, in `workdir` resolved against the session
directory, else in the session directory. The script the
shell-environment input names, when set, is
sourced in each command's own shell, after its login startup.
When the file is missing or unreadable, the command does not run and the
result says why; when sourcing it returns a nonzero status, for example
on a syntax error or because its last command failed, the command does
not run and exits with code 126 after a line saying so. The login shell
must accept POSIX `.`, `||`, and `{ …; }` syntax, as bash, zsh, and sh do.
A command starts with the server's environment, without the server's own
input variables.

A command returns when it exits, with its exit code, or after
`yield_time_ms`, clamped to 250 to 240,000 ms, with the output so far
and a `process_id`. When `yield_time_ms` is omitted, pipe commands use
the configured shell-yield default and TTY commands cap that default at
10,000 ms. The process keeps running, and `shell_write_stdin` writes
`chars` to it and returns the output since the last result. Without
`tty`, stdin is closed: `shell_write_stdin` accepts empty polls and
`\u0003` interrupts, and rejects other writes. After a write it waits
250 ms by default, clamped to 250 to 30,000 ms; with empty `chars` it
defaults to 30,000 ms on pipes or 5,000 ms with a terminal, clamped to
5,000 to 240,000 ms. Writing `\u0003` interrupts the process.
The execution budget covers the invocation and collection of output, not
the lifetime of a process left running after the call yields. A timeout
or cancellation returns the known `process_id`; it does not kill that
process.

A result reads:

```text
Wall time: 1.0021 seconds
Process running with process_id 48213
Output:
…
```

An exited process gives `Process exited with code <n>` instead. A result
holds at most `max_output_tokens` estimated tokens, at four bytes each,
else the configured shell-output default: its head and tail
around a `…<n> tokens truncated…` marker, after a warning and an
`Original token count` line. Output no result has returned yet is kept up
to 1 MiB per process the same way, with a `... <n> bytes omitted ...`
marker.

Processes belong to their session. A command runs in its own process
group, so interrupting or ending it reaches what it started. Starting a
process when the session holds its configured process limit ends the
least recently used one, an exited one first, sparing the eight most
recently used, or all but one under a smaller limit. A cancel ends the
waiting call, whose result gives the `process_id`, and leaves the process
running. A rewind leaves processes running, a fork starts with none, and
stopping the server ends them all, along with what exited commands left
running in their process groups, whenever it was started. Each command's
group holds a holder process, a `sleep` that ignores terminal and
interrupt signals, so the group id stays the command's until the server
ends it; the kernel never gives a live group's id to another process. The
holder is ended once its command has exited and left nothing else in the
group. A group whose holder was killed by someone else is never
signaled. A server killed without the chance to stop, for example by
SIGKILL, leaves them running, as it does a process that moved to a
process group of its own. A write to a `process_id` that is gone says so.

The `shell` permission is decided on the command text, so a rule such as
`"git status*": "allow"` matches by how the command is written, not what
it runs. Input written to a running process is not checked: an allowed
command that reads its input, such as a shell or an interpreter, runs
whatever is written to it.

## `web_search` and `web_fetch`

`web_fetch` is offered when an Exa API key is delivered through its protected
file input. `web_search` is backed by Exa or Vertex AI Express Mode according
to `ASHE_AGENT_WEB_SEARCH_PROVIDER` (`auto`, `exa`, or `vertex`; default `auto`,
which prefers Exa when configured and falls back to Vertex). Explicit `exa`
requires `ASHE_AGENT_EXA_API_KEY_FILE`; explicit `vertex` requires
`ASHE_AGENT_VERTEX_API_KEY_FILE`. Exa tools reach the web only through
Exa's API, so the server never connects to a URL the model names.

`web_search` takes a `query` and an optional `numResults` of 1 to 100,
10 by default, and returns each result's title, URL, published date,
author, and highlights. A `category:company`, `category:publication`,
`category:news`, `category:personal site`, or `category:people` term in
the query is sent as Exa's category instead.

`web_fetch` takes 1 to 100 absolute `http` or `https` URLs and an
optional `maxCharacters` per page, 3,000 by default, and returns each
page's text under its title and URL, then a line for each URL Exa failed
to fetch. A call naming anything else fails before it reaches Exa.

An Exa request, its response body included, times out after 120 seconds.
A failed one gives the model the HTTP status and Exa's error tag, or
`timeout` or `unavailable` when no response arrived whole, never the key,
the query, or the URLs.

## `maps_search`, `youtube_search`, and `youtube_inspect`

The Maps and YouTube tools are offered when a Vertex AI Express Mode API key
is delivered through `ASHE_AGENT_VERTEX_API_KEY_FILE`. Requests send the key
in the `x-goog-api-key` header (never in the URL) to
`ASHE_AGENT_VERTEX_BASE_URL` using `ASHE_AGENT_VERTEX_MODEL` and
`ASHE_AGENT_VERTEX_THINKING_LEVEL`, and time out after 120 seconds. Failures
surface only the HTTP status and Vertex error status tag (or `timeout`,
`unavailable`, or `non-JSON response`), never the key or error message body.

`maps_search` takes a `query`, optional `latitude` and `longitude` (required
together), and optional `include_web_search`, returning grounded text and
deduplicated Google Maps sources. `youtube_search` takes a `query` and optional
`max_results` (1 to 10), unwrapping `grounding-api-redirect` URLs in parallel
with no-follow `HEAD` requests (5-second timeout, no API key header) and
prioritizing YouTube links. `youtube_inspect` takes an HTTPS `youtube.com` or
`youtu.be` URL (without userinfo or explicit port) and a `prompt`, sending
`fileData` with `mimeType: "video/mp4"`.

## Harness-Client registered tools

An authenticated owner Harness Client can register direct-only tools over
`/v1/ws` via `client.registerTools` (`providerId`, `namespace`, `permission`,
`toolset: string | null`, and `tools` with `name`, `description`, JSON Schema
Draft 2020-12 `inputSchema` validated at registration time with Ajv, optional
`subjectField`, and optional `extraPermissions`). Each tool is offered to the
model as `<namespace>_<name>` on every turn when `toolset` is `null`, or only
on turns whose applied title includes `toolset`.

Primary permission subjects derive as `<name>` (when `subjectField` is omitted)
or `<name>:<value>` (when set). Non-string, empty, wildcard-containing (`*`,
`?`), or invalid `public_https_origin` derived values fail before
authorization so `"always"` grants cannot widen into wildcards. Authorized
calls dispatch to the owning connection via `client.tool.invoke`, settle via
`client.tool.respond` (bounded to 1 MiB), and honor turn abort and execution
budgets via `client.tool.cancel`. Provider disconnect unregisters its tools
from future turns and fails in-flight calls with `client_tool_unavailable`.

## MCP tools

Each server under the `mcpServers` input is reached through the MCP
TypeScript SDK, `@modelcontextprotocol/client`: a `stdio` entry runs its
`command` with `args` as a child process of the server, as the server's
user, with the server's environment, minus its own input variables, and
the variables of its `envFile`; an `http` entry speaks Streamable HTTP to
its `url`, sending the headers of its `headersFile`. Both files are
protected files read when the server connects: an env file holds one
`NAME=value` per line and a headers file one `Name: value` per line,
blank lines and `#` comments aside. The server starts no OAuth flow.
The client negotiates MCP revision 2026-07-28 and falls back to the
2025-11-25 handshake for a server that does not support it; for a stdio
server, negotiation runs on a short-lived second copy of its process.

Servers connect in the background when the server starts. Once a server
has listed its tools, each is registered as `<server>_<tool>`, with every
character outside `A-Z`, `a-z`, `0-9`, `_`, and `-` replaced by `_`. When
two tools, of one server or of two, register under the same name,
neither is registered. A server takes only its own tools out of later
model calls when it fails to connect, when its connection closes, or when
a request to it fails and it then does not answer a fresh request for
its tool list within 5 seconds; an answer, even an error response, keeps
its tools. An HTTP server that goes away is noticed at its next request.
Servers do not reconnect. Stopping the server closes every connection,
those still connecting included, and ends stdio server processes. A
server whose entry sets `codemode: false` offers its tools directly to
the model; the tools of every other server are kept for
[code mode](code-mode.md).

An MCP tool call is decided under its registered name as the permission
name, by the subject `*`, so `"docs_search": "ask"` asks before every
call of that tool. A result's text parts come back as text, its images
as images, and other parts as JSON, as is its structured content when it
has no other parts; a result the server marks as an error is a failed
result.
