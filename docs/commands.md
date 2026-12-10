# Commands

`ashe-agent` is one command with these subcommands. Each resolves and
validates its inputs, as [configuration](configuration.md) describes, and
exits with status 2 naming every invalid or missing input before doing
anything else. A usage error exits with status 64 and any other failure
with status 1.

| Command | What it does |
| --- | --- |
| `serve` | Runs the server and prints its WebSocket URL on standard output once it listens. |
| `check` | Validates `serve`'s inputs, reads its provider API key files, and parses its OTLP headers file, then prints the WebSocket URL `serve` would listen on, without opening the database or listening. With listen port 0 the URL carries port 0, since `serve` picks the port only when it listens. |
| `migrate` | Creates the state directory and database when absent and applies pending migrations. |
| `migrate status` | Lists applied and pending migrations without writing; drift fails it. |
| `db dump <path>` | Writes a consistent copy of the live database to `<path>`. |
| `db dump-agent-dbs <dir>` | Stages consistent copies of every named agent SQLite database into `<dir>` and prunes stale dumps after full success. |
| `token create <name>` | Creates an API token and prints it once. |
| `token list` | Lists active API tokens with their creation and last use. |
| `token revoke <name>` | Revokes an API token and closes its connections. |
| `--version` | Prints `AsheAgent` and the revision the command was built from. |

`ashe-agent-web` is the built-in backend's separate command. It has
`serve`, `migrate`, `migrate status`, `db dump <path>`, and `--version`
with the same exit and validation rules. `serve` starts its observer and
HTTP/WebSocket listener only after every web migration is current; it
never synchronizes the schema. `migrate status` opens the web database
read-only and writes nothing. See [web client](web-client.md) and
[storage](storage.md#web-database).

`serve`, `db dump`, and the `token` commands refuse
to run until `migrate` has applied every migration, and `serve` also
refuses a ledger that drifted from the migrations it carries.
`db dump-agent-dbs` reads `<state-dir>/agent-dbs/` directly and succeeds as a
clean no-op when that directory is absent or empty. See
[storage](storage.md).

The owner signs in with GitHub through the [web client](web-client.md);
[authentication](authentication.md) describes logins and API tokens.

The agent's read-only session discovery workflow requires the official
`sqlite3` executable. Bounded PDF/image conversion and custom React/TSX
artifact compilation both require util-linux `prlimit`. Startup reports
unavailable paths through the affected operation and never installs either
prerequisite. Bundle qualification exercises both when they are available,
as [testing](testing.md#bundle-and-release-gate) describes.

Media conversion (`conversion-worker`) and custom app compilation
(`artifact-bundle-worker`) are internal child-process entry points launched
by the server under its configured limits. Neither is an operator subcommand
or a general-purpose execution interface; see [artifacts](artifacts.md) and
[content](content.md).

## `aa`

`aa` is the stateless CLI client for AsheAgent. It resolves its inputs
through the shared schema described in [configuration](configuration.md)
(without requiring a server profile), honors `ASHE_AGENT_HOME` via the
environment or `--home <dir>`, and uses the same exit codes as
`ashe-agent`: `0` on success, `1` on runtime or RPC failure, `2` on
invalid inputs, and `64` on usage errors.

Global options accepted before or after the subcommand (until `--`):

- `--home <dir>`: scope config and state under `<dir>` (`ASHE_AGENT_HOME`).
- `--config <path>`: explicit CLI config file path (`ASHE_AGENT_CLI_CONFIG_FILE`).
- `--server <url>`: server WebSocket or HTTP URL (HTTP/HTTPS URLs normalize to `/v1/ws`).
- `--origin <url>`: `Origin` header for development-password sign-in.
- `--token-file <path>`: owner-only (`0600`) file holding an API token.
- `--json`: emit machine-readable JSON (or NDJSON for streaming commands).
- `--version`, `-h`/`--help`: print `aa <revision>` or usage help.

| Command | What it does |
| --- | --- |
| `exec [opts] [prompt...]` | Creates a session (or continues an existing one with `--session <sessionId>` and optional `--mode steer\|queue`), submits a prompt (positional, `--file`, `--stdin`, and repeatable `--attach`), handles live actions (`--auto-approve once\|always\|reject`, defaulting to `reject`; `--on-question skip\|fail`, defaulting to `skip`), retries abnormally ended turns with bounded exponential backoff (`--max-retries`, defaulting to `4` consecutive failures and resetting after committed model calls), streams output until idle, and optionally writes session artifacts to `--out <dir>`. Passing `--local` (with optional `--harness-bin <abs-path>`) migrates, mints an ephemeral API token, starts a loopback API-token-only `ashe-agent serve` on port `0` scoped to the active home and config, runs the turn, stops the server, and revokes the token. |
| `acp [opts]` | Runs a stable Agent Client Protocol (ACP v1, `protocolVersion: 1`) server over stdio newline-delimited JSON-RPC 2.0, supporting `initialize`, `session/new`, `session/load`, `session/resume`, `session/list`, `session/close`, `session/prompt`, and `session/cancel`. Connects to a configured server or spawns a loopback `--local` server for the ACP connection lifetime, forwards or auto-handles permissions (`--auto-approve ask\|once\|always\|reject`, defaulting to `ask`), surfaces or settles clarifying questions (`--on-question surface\|skip\|fail`, defaulting to `surface`), retries transient abnormal turn failures (`--max-retries`, defaulting to `4`), and optionally writes session artifacts to `--out <dir>`. |
| `login --password-file <path>` | Exchanges a development password from an owner-only file over PKCE and saves `0600` credentials under the CLI state directory. |
| `logout` | Deletes stored development sign-in credentials from the CLI state directory. |
| `check` | Validates CLI inputs and prints the resolved config path, state directory, and server URL. |
| `models` | Lists configured models and the default model. |
| `titles` | Lists configured titles and the default title. |
| `sessions` | Lists sessions with activity, sequence number, model, and title. |
| `create [opts]` | Creates a session with optional `--title`, `--model`, `--effort`, `--temperature`, `--max-window`, and `--name`. |
| `observe <sessionId>` | Prints session activity, checkpoint window size, lifetime provider usage (with cache hit percentage, call count, and rewind count), pending inputs, and pending actions. |
| `set-title <sessionId> <title\|--clear>` | Sets or clears a session's user title. |
| `send <sessionId> [opts] [text...]` | Sends text and/or `--attach <path>` files (`--mode steer\|queue`), returning immediately or streaming to idle with `--wait`. |
| `watch <sessionId> [opts]` | Streams live events and handles live actions via flags or interactive TTY prompts. |
| `wait <sessionId> [--until list] [--timeout s]` | Blocks until a condition (`idle`, `action`, `workflow`, `window_seeded`, `error`, `any`) or timeout. |
| `actions <sessionId>` | Lists live session-owned pending actions (`permission.decide`, `questions.answer`). |
| `decide <sessionId> <actionId> once\|always\|reject` | Completes a pending `permission.decide` action statelessly (optional `--message <text>`). |
| `answer <sessionId> <actionId> [opts]` | Completes a pending `questions.answer` action statelessly (`--answer <id>=<choice>`, `--note <id>=<text>`, `--skip <id>`, `--answers-json <json>`, or `--reply-by-message`). |
| `fork <sessionId> [--turn <runId>]` | Forks a session through `<runId>` or its latest settled point. |
| `rewind <sessionId> --turn <runId> [text...]` | Rewinds a session to `<runId>` and reruns its user input or replacement text. |
| `cancel <sessionId> [--turn <runId>]` | Cancels the active or specified turn. |
| `retry <sessionId> [opts]` | Retries the latest abnormally ended turn on an idle session. |
| `history <sessionId> [--turns\|--entries] [--revision <rev> --cursor <id>]` | Pages immutable turns or typed semantic entries (`--cursor` requires `--revision`). |
| `timelines <sessionId>` | Shows the primary and secondary timelines visible to the agent. |
| `windows <sessionId>` | Lists checkpoint windows and snapshot summaries. |
| `snapshot <sessionId> <snapshotId>` | Prints one full immutable checkpoint window snapshot as JSON. |
| `usage <sessionId>` | Prints per-model-call token usage across snapshots. |
| `log <sessionId> [--replay compact\|tail\|events] [--follow]` | Replays and optionally follows session events. |
| `grants <sessionId> [list\|revoke <title> <pos>\|clear <title>]` | Inspects, revokes, or clears persisted session permission grants. |
| `rpc <method> [jsonParams]` | Invokes any declared JSON-RPC v1 protocol method directly and prints the JSON result. |
