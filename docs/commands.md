# Commands

`ashe-agent` is one command with these subcommands. Each resolves and
validates its inputs, as [configuration](configuration.md) describes, and
exits with status 2 naming every invalid or missing input before doing
anything else. A usage error exits with status 64 and any other failure
with status 1.

## Lifecycle and Remote Commands

| Command | What it does |
| --- | --- |
| `setup` | Runs interactive first-run onboarding on a TTY: prompts for provider, default model, masked API key (stored under `<stateDir>/secrets/`), and opt-in telemetry preference, writes `config.json`, and runs `migrate`. Fails closed on non-TTY invocations. |
| `up` | Auto-runs `setup` on a TTY when no provider is configured, applies pending migrations, validates `serve` inputs, starts a detached background daemon under `<stateDir>/daemon.lock`, waits for readiness over the owner-only control endpoint, and prints the listening WebSocket URL. |
| `down` | Sends `daemon.stop` over the local control endpoint and waits for clean daemon shutdown. |
| `restart` | Stops a running daemon (if active) and starts a fresh instance via `up`. |
| `status` | Reports daemon state, PID, listening URL, build version/revision, and per-connection status. |
| `logs [-n <lines>] [-f\|--follow]` | Prints or follows the bounded rotating daemon lifecycle log at `<stateDir>/daemon.log`. |
| `connect <url> [--name <name>] [--pair-token-file <path>]` | Auto-runs `setup` on a TTY when no provider is configured, validates TLS on `<url>` (loopback `http://`/`ws://` allowed), reads a one-time pairing token via masked stdin prompt (or `--pair-token-file`), exchanges `POST <url>/v1/remote/pair`, stores the connector token under `<stateDir>/secrets/connection-<name>`, writes `connections[name]` in `config.json`, and hot-reloads the running daemon (or starts it via `up`). |
| `disconnect <name>` | Removes `connections[name]` from `config.json`, deletes its app-managed secret file, and hot-detaches the live connection on a running daemon. |
| `serve` | Runs the loopback server, owner-only local control endpoint, and configured outbound remote connections in the foreground, printing its loopback WebSocket URL on standard output once it listens. |
| `check` | Validates `serve`'s inputs, reads its provider API key files, reads its enabled connection token files, and parses its OTLP headers file, then prints the WebSocket URL `serve` would listen on without opening the database or listening. |
| `--version` | Prints `AsheAgent` and the stamped build version/revision (`<version>+<revision>` on release builds, `<revision>` otherwise). |

## Management Subcommand Groups

| Command | What it does |
| --- | --- |
| `provider add --id <id> --base-url <url> --model <model> [--api-key-file <path>] [--context-limit <tokens>]` | Registers a provider in `config.json` with a masked stdin API key (saved under `<stateDir>/secrets/`) or an existing owner-only `--api-key-file`. |
| `provider list` | Lists configured providers, their models, and the active `defaultModel`. |
| `provider remove <id>` | Removes a provider from `config.json` (and deletes its app-managed secret file). |
| `provider set-default <provider>/<model>` | Sets `defaultModel` in `config.json` to a registered model. |
| `connection list` | Lists configured remote connections from `config.json`. |
| `connection status` | Queries live per-connection status from the running daemon (or reports offline state). |
| `token create <name>` | Creates an API token and prints it once. |
| `token list` | Lists active API tokens with their creation and last use. |
| `token revoke <name>` | Revokes an API token and closes its connections. |
| `telemetry status` | Prints operator OTLP exporter state and opt-in vendor telemetry status. |
| `telemetry enable` | Sets `vendorTelemetryOptIn: true` in `config.json`. |
| `telemetry disable` | Sets `vendorTelemetryOptIn: false` in `config.json`. |
| `autostart install` | Installs OS-native login persistence (`systemd --user` unit on Linux, `LaunchAgent` plist on macOS, or logon Scheduled Task `AsheAgentDaemon` on Windows). |
| `autostart remove` | Removes the OS-native autostart registration. |
| `autostart status` | Reports whether OS-native autostart is installed and active. |
| `migrate` | Creates the state directory and database when absent and applies pending migrations. |
| `migrate status` | Lists applied and pending migrations without writing; drift fails it. |
| `db dump <path>` | Writes a consistent copy of the live database to `<path>`. |
| `db dump-agent-dbs <dir>` | Stages consistent copies of every named agent SQLite database into `<dir>` and prunes stale dumps after full success. |

`serve`, `db dump`, and `token` refuse to run until `migrate` has applied every
migration, and `serve` also refuses a ledger that drifted from the migrations
it carries. `up`, `setup`, and `connect` run `migrate` explicitly before
serving. `db dump-agent-dbs` reads `<state-dir>/agent-dbs/` directly and
succeeds as a clean no-op when that directory is absent or empty. See
[storage](storage.md).

The agent's read-only session discovery workflow uses the official `sqlite3`
executable. Bounded PDF and image conversion uses util-linux `prlimit` on
Linux, POSIX `ulimit` on macOS, and a Win32 Job Object on Windows. Startup
reports unavailable prerequisites through the affected operation and never
installs them. Bundle qualification exercises both on Linux when available, as
[testing](testing.md#bundle-and-release-gate) describes.

Media conversion (`conversion-worker`) is an internal child-process entry
point launched by `ashe-agent` under its configured limits. It is not an
operator subcommand or a general-purpose execution interface; see
[content](content.md).

## `aa`

`aa` is the stateless CLI client for AsheAgent. In npm installs, `aa` is a thin
Node shim that invokes the unified `ashe-agent` binary with `__cli`; from a
source checkout, run `bun packages/cli/src/main.ts`. It resolves its inputs
through the shared schema described in [configuration](configuration.md),
honors `ASHE_AGENT_HOME` via the environment or `--home <dir>`, and uses the
same exit codes as `ashe-agent`: `0` on success, `1` on runtime or RPC failure,
`2` on invalid inputs, and `64` on usage errors.

Global options accepted before or after the subcommand (until `--`):

- `--home <dir>`: scope config and state under `<dir>` (`ASHE_AGENT_HOME`).
- `--config <path>`: explicit CLI config file path (`ASHE_AGENT_CLI_CONFIG_FILE`).
- `--server <url>`: server WebSocket or HTTP URL (HTTP/HTTPS URLs normalize to `/v1/ws`).
- `--token-file <path>`: owner-only (`0600` on POSIX, owner-only NTFS DACL on Windows) file holding an API token.
- `--json`: emit machine-readable JSON (or NDJSON for streaming commands).
- `--version`, `-h`/`--help`: print `aa <version-or-revision>` or usage help.

| Command | What it does |
| --- | --- |
| `exec [opts] [prompt...]` | Creates a session (or continues an existing one with `--session <sessionId>` and optional `--mode steer\|queue`), submits a prompt (positional, `--file`, `--stdin`, and repeatable `--attach`), handles live actions (`--auto-approve once\|always\|reject`, defaulting to `reject`; `--on-question skip\|fail`, defaulting to `skip`), retries abnormally ended turns with bounded exponential backoff (`--max-retries`, defaulting to `4` consecutive failures and resetting after committed model calls), streams output until idle, and optionally writes session artifacts to `--out <dir>`. Passing `--local` (with optional `--harness-bin <abs-path>`) migrates, mints an ephemeral API token, starts a loopback `ashe-agent serve` on port `0` scoped to the active home and config, runs the turn, stops the server, and revokes the token. |
| `acp [opts]` | Runs a stable Agent Client Protocol (ACP v1, `protocolVersion: 1`) server over stdio newline-delimited JSON-RPC 2.0, supporting `initialize`, `session/new`, `session/load`, `session/resume`, `session/list`, `session/close`, `session/prompt`, and `session/cancel`. Connects to a configured server or spawns a loopback `--local` server for the ACP connection lifetime, forwards or auto-handles permissions (`--auto-approve ask\|once\|always\|reject`, defaulting to `ask`), surfaces or settles clarifying questions (`--on-question surface\|skip\|fail`, defaulting to `surface`), retries transient abnormal turn failures (`--max-retries`, defaulting to `4`), and optionally writes session artifacts to `--out <dir>`. |
| `check` | Validates CLI inputs and prints the resolved config path, token file path, and server URL. |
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
| `history <sessionId> [--turns\|--items] [--include-context] [--revision <rev> --cursor <id>]` | Pages immutable turns or unified `SessionItem` records (`--cursor` requires `--revision`). |
| `timelines <sessionId>` | Shows the primary and secondary timelines visible to the agent. |
| `windows <sessionId>` | Lists checkpoint windows and snapshot summaries via `diagnostics.checkpointWindows.*`. |
| `snapshot <sessionId> <snapshotId>` | Prints one full immutable checkpoint window snapshot via `diagnostics.checkpointWindows.snapshot` as JSON. |
| `usage <sessionId>` | Prints per-model-call token usage across snapshots via `diagnostics.modelCalls.usage`. |
| `log <sessionId> [--replay compact\|tail\|events] [--follow]` | Replays and optionally follows session events. |
| `grants <sessionId> [list\|revoke <title> <pos>\|clear <title>]` | Inspects, revokes, or clears persisted session permission grants. |
| `rpc <method> [jsonParams]` | Invokes any declared Protocol v3 JSON-RPC method directly and prints the JSON result. |
